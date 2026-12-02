// A fake RPC stands in for the chain and signatures use a throwaway key. Nothing is sent anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Transaction, Wallet, getAddress, parseUnits } from 'ethers';
import { broadcastWithdrawal } from '../src/broadcast-withdrawal.mjs';
import { vaultAbi } from '../src/prepare-withdrawal.mjs';
import { TOKEN, abi } from '../src/read-vaults.mjs';
import fixtures from './fixtures/runtime-code.json' with { type: 'json' };
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';

const [VAULT] = Object.keys(VAULTS);
const WALLET = getAddress(EXPECTED_ETH_ADDRESS);
const ONE = parseUnits('1', 18);
const transfer = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const logs = [
  { address: TOKEN, ...transfer.encodeEventLog('Transfer', [VAULT, WALLET, ONE]) },
  { address: VAULT, ...vaultAbi.encodeEventLog('Withdraw', [WALLET, WALLET, ONE]) },
];

const signer = Wallet.createRandom();
const unsigned = Transaction.from({
  type: 2, chainId: 1, nonce: 5, to: VAULT, value: 0n,
  data: vaultAbi.encodeFunctionData('withdraw', [ONE, WALLET]),
  gasLimit: 60_000n, maxFeePerGas: parseUnits('8', 'gwei'), maxPriorityFeePerGas: parseUnits('1', 'gwei'),
});
const approved = { unsignedTransaction: unsigned.unsignedSerialized, signingHash: unsigned.unsignedHash };
const tx = Transaction.from(unsigned.unsignedSerialized);
tx.signature = signer.signingKey.sign(tx.unsignedHash);
const signed = { ...approved, signedTransaction: tx.serialized, transactionHash: tx.hash };

const none = (method) => { throw new Error(`RPC ${method} failed: no result`); };

/** `sent` collects every raw transaction handed to the node. */
function fake(over = {}) {
  const o = {
    chain: '0x1', nonce: 5, pending: 5, credit: 10n * ONE, liquidity: 100n * ONE, eth: ONE,
    baseFee: parseUnits('3', 'gwei'), estimate: 50_000, status: '0x1', logs, debit: ONE,
    vaultCode: fixtures.vault, tokenCode: fixtures.token, known: false, mined: true, ...over,
  };
  const sent = [];
  const rpc = async (method, [a, b]) => {
    const here = o.known || sent.length > 0;
    switch (method) {
      case 'eth_chainId': return o.chain;
      case 'eth_getBlockByNumber': return { number: '0x10', baseFeePerGas: `0x${o.baseFee.toString(16)}` };
      case 'eth_getCode': return a === TOKEN ? o.tokenCode : o.vaultCode;
      case 'eth_getTransactionCount': return `0x${(b === 'pending' ? o.pending : o.nonce).toString(16)}`;
      case 'eth_getBalance': return `0x${o.eth.toString(16)}`;
      case 'eth_estimateGas': return `0x${o.estimate.toString(16)}`;
      case 'eth_simulateV1': return [{ calls: [{ status: '0x1', logs }] }];
      case 'eth_call': {
        if (a.data.startsWith(abi.getFunction('balanceOf').selector)) {
          // The mined block is 0x20: credit is lower there than in the block before it.
          const credit = b === '0x20' ? o.credit - o.debit : o.credit;
          return abi.encodeFunctionResult('balanceOf', [a.to === TOKEN ? o.liquidity : credit]);
        }
        if (o.revert) throw new Error('RPC eth_call failed: execution reverted');
        return '0x';
      }
      case 'eth_getTransactionByHash': return here && !o.lost ? { hash: a } : none(method);
      case 'eth_sendRawTransaction':
        sent.push(a);
        if (o.sendError) throw new Error('RPC eth_sendRawTransaction failed: TimeoutError');
        return tx.hash;
      case 'eth_getTransactionReceipt':
        if (!here || !o.mined) return none(method);
        return {
          transactionHash: tx.hash, from: WALLET, to: VAULT, status: o.status,
          logs: o.logs, blockNumber: '0x20', blockHash: '0xdef', gasUsed: '0xafc8',
          effectiveGasPrice: '0x3b9aca00',
        };
      default: throw new Error(`unexpected ${method}`);
    }
  };
  return { rpc, sent };
}

async function run(over, options) {
  const { rpc, sent } = fake(over);
  const saved = [];
  const promise = broadcastWithdrawal({
    rpc, signed, approved, vault: VAULT, amount: '1', expected: signer.address,
    confirm: async (phrase) => phrase, save: (r) => saved.push(r.state), log: () => {},
    attempts: 2, delayMs: 0, ...options,
  });
  const [result] = await Promise.allSettled([promise]);
  return { ...result, sent, saved };
}

test('sends exactly the approved bytes once and reconciles', async () => {
  const r = await run();
  assert.equal(r.status, 'fulfilled', r.reason?.message);
  assert.deepEqual(r.sent, [signed.signedTransaction]);
  assert.deepEqual(r.saved, ['sending', 'mined', 'reconciled']);
  assert.equal(r.value.transactionHash, tx.hash);
});

test('sends nothing without the exact typed phrase', async () => {
  for (const typed of ['', 'y', 'yes', 'broadcast 2 ONE', 'BROADCAST 1 ONE']) {
    const r = await run({}, { confirm: async () => typed });
    assert.match(r.reason.message, /Not confirmed/);
    assert.deepEqual(r.sent, []);
    assert.deepEqual(r.saved, []);
  }
});

test('sends nothing if the files or the chain fail any check', async () => {
  const cases = [
    [{ chain: '0x2' }, /Mainnet/],
    [{ tokenCode: '0x00' }, /Token code/],
    [{ vaultCode: '0x00' }, /Vault code/],
    [{ nonce: 6 }, /already used/],
    [{ nonce: 4 }, /next nonce/],
    [{ pending: 6 }, /pending/],
    [{ credit: ONE - 1n }, /exceeds your credit/],
    [{ liquidity: 0n }, /does not hold/],
    [{ eth: 0n }, /needs .* ETH/],
    [{ baseFee: parseUnits('9', 'gwei') }, /Base fee/],
    [{ revert: true }, /reverted/],
    [{ estimate: 60_001 }, /gas limit/],
  ];
  for (const [over, message] of cases) {
    const r = await run(over, { confirm: async () => assert.fail('must not ask') });
    assert.match(r.reason.message, message);
    assert.deepEqual(r.sent, []);
  }
  const r = await run({}, { amount: '2' });
  assert.match(r.reason.message, /amount is not/);
  assert.deepEqual(r.sent, []);
});

test('checks again after the confirmation', async () => {
  let over;
  const { rpc, sent } = fake();
  await assert.rejects(broadcastWithdrawal({
    rpc: (method, params) => (over && method === 'eth_getBalance' ? '0x0' : rpc(method, params)),
    signed, approved, vault: VAULT, amount: '1', expected: signer.address, log: () => {},
    confirm: async (phrase) => { over = true; return phrase; },
  }), /needs .* ETH/);
  assert.deepEqual(sent, []);
});

test('a known transaction is only checked, never sent again', async () => {
  const r = await run({ known: true, nonce: 6 }, { confirm: async () => assert.fail('must not ask') });
  assert.equal(r.status, 'fulfilled', r.reason?.message);
  assert.deepEqual(r.sent, []);
});

test('never retries a failed or unmined send', async () => {
  const lost = await run({ sendError: true, lost: true });
  assert.match(lost.reason.message, /UNKNOWN/);
  assert.equal(lost.sent.length, 1);
  const arrived = await run({ sendError: true });
  assert.equal(arrived.status, 'fulfilled', arrived.reason?.message);
  assert.equal(arrived.sent.length, 1);
  const stuck = await run({ mined: false });
  assert.match(stuck.reason.message, /Still not mined/);
  assert.equal(stuck.sent.length, 1);
});

test('fails when the receipt or balance does not reconcile', async () => {
  const reverted = await run({ status: '0x0' });
  assert.match(reverted.reason.message, /REVERTED/);
  assert.deepEqual(reverted.saved, ['sending', 'reverted']);
  assert.match((await run({ logs: [logs[0]] })).reason.message, /events/);
  assert.match((await run({ logs: [...logs, logs[0]] })).reason.message, /events/);
  assert.match((await run({ debit: 2n * ONE })).reason.message, /credit fell by 2\.0/);
});
