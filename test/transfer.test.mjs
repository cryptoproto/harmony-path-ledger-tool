// Transfer to the one configured address, through prepare, sign checks, verify and broadcast.
// A fake RPC stands in for the chain, the recipient and signing key are throwaway. Nothing is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Transaction, Wallet, getAddress, parseUnits } from 'ethers';
import { broadcastWithdrawal } from '../src/broadcast-withdrawal.mjs';
import { prepareWithdrawal } from '../src/prepare-withdrawal.mjs';
import { TOKEN, abi } from '../src/read-vaults.mjs';
import { checkWithdrawal } from '../src/sign-withdrawal-offline.mjs';
import { verifySigned } from '../src/verify-signed-transaction.mjs';
import { nextStep, plan } from '../src/vault.mjs';
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';
import fixtures from './fixtures/runtime-code.json' with { type: 'json' };

const [VAULT] = Object.keys(VAULTS);
const WALLET = getAddress(EXPECTED_ETH_ADDRESS);
const RECIPIENT = Wallet.createRandom().address;
const OTHER = Wallet.createRandom().address;
const ONE = parseUnits('1', 18);
const events = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const moved = (to, value = ONE) => ({ address: TOKEN, ...events.encodeEventLog('Transfer', [WALLET, to, value]) });

function fake(over = {}) {
  const o = { balance: 10n * ONE, code: '0x', arrives: ONE, logs: [moved(RECIPIENT)], ...over };
  const sent = [];
  const none = (method) => { throw new Error(`RPC ${method} failed: no result`); };
  const rpc = async (method, [a, b]) => {
    switch (method) {
      case 'eth_chainId': return '0x1';
      case 'eth_getBlockByNumber': return { number: '0x10', hash: '0xabc', baseFeePerGas: '0x3b9aca00' };
      case 'eth_getCode': return a === TOKEN ? fixtures.token : o.code;
      case 'eth_getTransactionCount': return '0xb';
      case 'eth_maxPriorityFeePerGas': return '0x3e8';
      case 'eth_getBalance': return `0x${ONE.toString(16)}`;
      case 'eth_estimateGas': return '0xc350';
      case 'eth_simulateV1': return [{ calls: [{ status: '0x1', logs: o.logs }] }];
      case 'eth_call': {
        if (!a.data.startsWith(abi.getFunction('balanceOf').selector)) return '0x';
        const [owner] = abi.decodeFunctionData('balanceOf', a.data);
        const mined = b === '0x20'; // the block the transaction lands in; 0x1f is the one before
        const value = owner === WALLET ? o.balance - (mined ? ONE : 0n) : (mined ? o.arrives : 0n);
        return abi.encodeFunctionResult('balanceOf', [value]);
      }
      case 'eth_getTransactionByHash': return none(method);
      case 'eth_sendRawTransaction': sent.push(a); return Transaction.from(a).hash;
      case 'eth_getTransactionReceipt':
        if (!sent.length) return none(method);
        return {
          transactionHash: Transaction.from(sent[0]).hash, from: WALLET, to: TOKEN, status: '0x1',
          logs: o.logs, blockNumber: '0x20', blockHash: '0xdef', gasUsed: '0x1', effectiveGasPrice: '0x1',
        };
      default: throw new Error(`unexpected ${method}`);
    }
  };
  return { rpc, sent };
}

const ask = { action: 'transfer', amount: '1', recipient: RECIPIENT };
const prepare = (over, extra) => prepareWithdrawal({ ...ask, rpc: fake(over).rpc, log: () => {}, ...extra });

test('prepares exactly a token transfer to the configured address', async () => {
  const document = await prepare();
  const tx = Transaction.from(document.unsignedTransaction);
  assert.equal(tx.to, TOKEN);
  assert.equal(tx.value, 0n);
  assert.equal(tx.data, `0xa9059cbb000000000000000000000000${RECIPIENT.slice(2).toLowerCase()}`
    + '0000000000000000000000000000000000000000000000000de0b6b3a7640000');
  assert.equal(document.decoded.recipient, RECIPIENT);
  assert.ok(!('vault' in document.decoded) && !('delegator' in document.decoded));
});

test('refuses a missing or dangerous destination, a vault argument and a short balance', async () => {
  for (const recipient of [null, RECIPIENT.toLowerCase(), WALLET, TOKEN, VAULT, `0x${'0'.repeat(40)}`]) {
    await assert.rejects(prepare({}, { recipient }), /TRANSFER_RECIPIENT/);
  }
  await assert.rejects(prepare({}, { vault: VAULT }), /takes no vault/);
  await assert.rejects(prepare({ code: fixtures.vault }), /contract/);
  await assert.rejects(prepare({ balance: ONE - 1n }), /balance/);
  await assert.rejects(prepare({ logs: [moved(OTHER)] }), /movements/);
});

test('signing checks and verification bind the recipient and the amount', async () => {
  const approved = await prepare();
  assert.ok(checkWithdrawal(approved, ask));
  const signer = Wallet.createRandom();
  const tx = Transaction.from(approved.unsignedTransaction);
  tx.signature = signer.signingKey.sign(tx.unsignedHash);
  const signed = {
    signedTransaction: tx.serialized, transactionHash: tx.hash, signingHash: approved.signingHash,
    unsignedTransaction: approved.unsignedTransaction,
  };
  const pair = { ...ask, approved, signed, expected: signer.address };
  assert.ok(verifySigned(pair));
  for (const over of [{ recipient: OTHER }, { amount: '2' }, { recipient: null }, { vault: VAULT }]) {
    assert.throws(() => checkWithdrawal(approved, { ...ask, ...over }), /Rejected|TRANSFER_RECIPIENT|vault/);
    assert.throws(() => verifySigned({ ...pair, ...over }), /Rejected/);
  }
  // A transfer is never accepted as an approval, which has the same two arguments.
  assert.throws(() => checkWithdrawal(approved, { action: 'approve', vault: VAULT, amount: '1' }), /Rejected/);
  assert.throws(() => verifySigned({ ...pair, action: 'approve', vault: VAULT }), /Rejected/);

  const run = (over, confirm = async (phrase) => phrase) => {
    const f = fake(over);
    return { f, done: broadcastWithdrawal({ ...pair, rpc: f.rpc, confirm, log: () => {}, delayMs: 0 }) };
  };
  let asked;
  const good = run({}, async (phrase) => { asked = phrase; return phrase; });
  const record = await good.done;
  assert.equal(asked, 'broadcast transfer 1 ONE');
  assert.equal(record.state, 'reconciled');
  assert.equal(record.recipient, RECIPIENT);
  assert.deepEqual(good.f.sent, [signed.signedTransaction]);

  const wrong = run({}, async () => 'broadcast 1 ONE');
  await assert.rejects(wrong.done, /Not confirmed/);
  const contract = run({ code: fixtures.vault });
  await assert.rejects(contract.done, /contract/);
  assert.deepEqual([wrong.f.sent, contract.f.sent], [[], []]);
  await assert.rejects(run({ arrives: 0n }).done, /recipient's rose by 0\.0/);
});

test('the short command takes only an amount', () => {
  const run = plan(['transfer', 'sign', '1', '--blind-signing']);
  assert.deepEqual(run.args, ['--action', 'transfer', '--amount', '1', '--blind-signing']);
  assert.equal(nextStep(run), 'npm run transfer -- verify 1');
  assert.equal(nextStep(plan(['transfer', 'broadcast', '1'])), null);
  for (const args of [[VAULT, '1'], [OTHER, '1'], ['1', '--recipient', OTHER], []]) {
    assert.throws(() => plan(['transfer', 'prepare', ...args]), /Usage|Not accepted/);
  }
});
