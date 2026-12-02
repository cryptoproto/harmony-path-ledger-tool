// Approve and deposit through prepare, verify and broadcast. A fake RPC stands in for the chain and
// signatures use a throwaway key. Nothing is sent anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Transaction, Wallet, getAddress, parseUnits } from 'ethers';
import { broadcastWithdrawal } from '../src/broadcast-withdrawal.mjs';
import { expectedMovements, prepareWithdrawal } from '../src/prepare-withdrawal.mjs';
import { TOKEN, abi } from '../src/read-vaults.mjs';
import { verifySigned } from '../src/verify-signed-transaction.mjs';
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';
import fixtures from './fixtures/runtime-code.json' with { type: 'json' };

const [VAULT, OTHER] = Object.keys(VAULTS);
const WALLET = getAddress(EXPECTED_ETH_ADDRESS);
const ONE = parseUnits('1', 18);
const events = new Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
  'event Deposit(address indexed caller, address indexed delegator, uint256 assets)',
]);
const allowanceAbi = new Interface(['function allowance(address,address) view returns (uint256)']);
const log = (address, name, args) => ({ address, ...events.encodeEventLog(name, args) });
const LOGS = {
  approve: [log(TOKEN, 'Approval', [WALLET, VAULT, ONE])],
  deposit: [log(TOKEN, 'Transfer', [WALLET, VAULT, ONE]), log(VAULT, 'Deposit', [WALLET, WALLET, ONE])],
};

function fake(action, over = {}) {
  const o = {
    allowance: action === 'deposit' ? ONE : 0n, allowanceAfter: action === 'approve' ? ONE : 0n,
    balance: 10n * ONE, credit: 0n, rise: action === 'deposit' ? ONE : 0n, logs: LOGS[action], ...over,
  };
  const sent = [];
  const none = (method) => { throw new Error(`RPC ${method} failed: no result`); };
  const rpc = async (method, [a, b]) => {
    switch (method) {
      case 'eth_chainId': return '0x1';
      case 'eth_getBlockByNumber': return { number: '0x10', hash: '0xabc', baseFeePerGas: '0x3b9aca00' };
      case 'eth_getCode': return a === TOKEN ? fixtures.token : fixtures.vault;
      case 'eth_getTransactionCount': return '0x8';
      case 'eth_maxPriorityFeePerGas': return '0x3e8';
      case 'eth_getBalance': return `0x${ONE.toString(16)}`;
      case 'eth_estimateGas': return '0xc350';
      case 'eth_simulateV1': return [{ calls: [{ status: '0x1', logs: o.logs }] }];
      case 'eth_call': {
        if (a.data.startsWith(allowanceAbi.getFunction('allowance').selector)) {
          return allowanceAbi.encodeFunctionResult('allowance', [b === '0x20' ? o.allowanceAfter : o.allowance]);
        }
        if (a.data.startsWith(abi.getFunction('balanceOf').selector)) {
          const credit = b === '0x20' ? o.credit + o.rise : o.credit;
          return abi.encodeFunctionResult('balanceOf', [a.to === TOKEN ? o.balance : credit]);
        }
        return '0x';
      }
      case 'eth_getTransactionByHash': return none(method);
      case 'eth_sendRawTransaction': sent.push(a); return Transaction.from(a).hash;
      case 'eth_getTransactionReceipt':
        if (!sent.length) return none(method);
        return {
          transactionHash: Transaction.from(sent[0]).hash, from: WALLET, to: Transaction.from(sent[0]).to,
          status: '0x1', logs: o.receiptLogs ?? o.logs, blockNumber: '0x20', blockHash: '0xdef', gasUsed: '0x1', effectiveGasPrice: '0x1',
        };
      default: throw new Error(`unexpected ${method}`);
    }
  };
  return { rpc, sent };
}

const prepare = (action, over) => prepareWithdrawal({
  rpc: fake(action, over).rpc, action, vault: VAULT, amount: '1', log: () => {},
});

async function signedPair(action) {
  const approved = await prepare(action);
  const signer = Wallet.createRandom();
  const tx = Transaction.from(approved.unsignedTransaction);
  tx.signature = signer.signingKey.sign(tx.unsignedHash);
  const signed = {
    signedTransaction: tx.serialized, transactionHash: tx.hash, signingHash: approved.signingHash,
    unsignedTransaction: approved.unsignedTransaction,
  };
  return { approved, signed, expected: signer.address, action, vault: VAULT, amount: '1' };
}

test('prepares an exact approval on the token and a deposit crediting only the wallet', async () => {
  const approve = Transaction.from((await prepare('approve')).unsignedTransaction);
  assert.equal(approve.to, TOKEN);
  assert.equal(approve.value, 0n);
  assert.equal(approve.data, `0x095ea7b3000000000000000000000000${VAULT.slice(2).toLowerCase()}`
    + '0000000000000000000000000000000000000000000000000de0b6b3a7640000');
  const deposit = Transaction.from((await prepare('deposit')).unsignedTransaction);
  assert.equal(deposit.to, VAULT);
  assert.equal(deposit.data, '0x6e553f65'
    + '0000000000000000000000000000000000000000000000000de0b6b3a7640000'
    + `000000000000000000000000${EXPECTED_ETH_ADDRESS.slice(2)}`);
});

test('refuses to prepare without the balance or the exact approval', async () => {
  await assert.rejects(prepare('approve', { balance: ONE - 1n }), /balance/);
  await assert.rejects(prepare('approve', { allowance: ONE }), /already approved/);
  for (const allowance of [0n, ONE - 1n, ONE + 1n]) {
    await assert.rejects(prepare('deposit', { allowance }), /approve exactly/);
  }
  await assert.rejects(prepare('sweep'), /Action must be/);
});

test('verification binds the action, the vault and the amount', async () => {
  for (const action of ['approve', 'deposit']) {
    const pair = await signedPair(action);
    assert.ok(verifySigned(pair));
    for (const over of [{ action: 'withdraw' }, { amount: '2' }, { vault: OTHER }, { action: 'sweep' }]) {
      assert.throws(() => verifySigned({ ...pair, ...over }), /Rejected/);
    }
  }
});

test('broadcasts once after the action-specific phrase and reconciles', async () => {
  for (const action of ['approve', 'deposit']) {
    const pair = await signedPair(action);
    const run = (over, confirm = async (phrase) => phrase) => {
      const f = fake(action, over);
      return { f, done: broadcastWithdrawal({ ...pair, rpc: f.rpc, confirm, log: () => {}, delayMs: 0 }) };
    };
    const good = run();
    assert.equal((await good.done).state, 'reconciled');
    assert.deepEqual(good.f.sent, [pair.signed.signedTransaction]);

    // The withdrawal phrase does not confirm anything else.
    const wrong = run({}, async () => 'broadcast 1 ONE');
    await assert.rejects(wrong.done, /Not confirmed/);
    assert.deepEqual(wrong.f.sent, []);

    await assert.rejects(run({ receiptLogs: [] }).done, /events/);
  }
  const deposit = await signedPair('deposit');
  const f = fake('deposit', { rise: 2n * ONE });
  await assert.rejects(broadcastWithdrawal({
    ...deposit, rpc: f.rpc, confirm: async (p) => p, log: () => {}, delayMs: 0,
  }), /credit rose by 2\.0/);
});

test('a leftover approval is rejected; a zero allowance report is tolerated', () => {
  const zero = log(TOKEN, 'Approval', [WALLET, VAULT, 0n]);
  assert.ok(expectedMovements([...LOGS.deposit, zero], VAULT, ONE, 'deposit'));
  assert.ok(!expectedMovements([...LOGS.deposit, log(TOKEN, 'Approval', [WALLET, VAULT, 1n])], VAULT, ONE, 'deposit'));
  assert.ok(!expectedMovements([...LOGS.approve, ...LOGS.approve], VAULT, ONE, 'approve'));
});
