// A fake RPC stands in for the chain. No network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Transaction, getAddress, parseUnits } from 'ethers';
import { parseAmount, prepareWithdrawal, vaultAbi } from '../src/prepare-withdrawal.mjs';
import { TOKEN, abi } from '../src/read-vaults.mjs';
import fixtures from './fixtures/runtime-code.json' with { type: 'json' };
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';

const [VAULT] = Object.keys(VAULTS);
const WALLET = getAddress(EXPECTED_ETH_ADDRESS);
const ONE = parseUnits('1', 18);
const transfer = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const goodLogs = [
  { address: TOKEN.toLowerCase(), ...transfer.encodeEventLog('Transfer', [VAULT, WALLET, ONE]) },
  { address: VAULT.toLowerCase(), ...vaultAbi.encodeEventLog('Withdraw', [WALLET, WALLET, ONE]) },
];

function fake(over = {}) {
  const o = {
    chain: '0x1', credit: 10n * ONE, liquidity: 100n * ONE, pending: '0x5', baseFee: parseUnits('3', 'gwei'),
    estimate: 50_000, logs: goodLogs, vaultCode: fixtures.vault, tokenCode: fixtures.token, ...over,
  };
  return async (method, [a, b]) => {
    switch (method) {
      case 'eth_chainId': return o.chain;
      case 'eth_getBlockByNumber':
        return { number: '0x10', hash: '0xabc', baseFeePerGas: `0x${o.baseFee.toString(16)}` };
      case 'eth_getCode': return a === TOKEN ? o.tokenCode : o.vaultCode;
      case 'eth_getTransactionCount': return b === 'pending' ? o.pending : '0x5';
      case 'eth_maxPriorityFeePerGas': return `0x${parseUnits('5', 'gwei').toString(16)}`;
      case 'eth_getBalance': return '0x0';
      case 'eth_estimateGas': return `0x${o.estimate.toString(16)}`;
      case 'eth_simulateV1':
        if (o.simulateError) throw new Error(o.simulateError);
        return [{ calls: [{ status: '0x1', logs: o.logs }] }];
      case 'eth_call':
        if (a.data.startsWith(abi.getFunction('balanceOf').selector)) {
          return abi.encodeFunctionResult('balanceOf', [a.to === TOKEN ? o.liquidity : o.credit]);
        }
        if (o.revert) throw new Error('RPC eth_call failed: execution reverted');
        return '0x';
      default: throw new Error(`unexpected ${method}`);
    }
  };
}

const run = (over, options) => prepareWithdrawal({
  rpc: fake(over), vault: VAULT, amount: '1', log: () => {}, ...options,
});

test('builds the exact unsigned withdrawal', async () => {
  const doc = await run();
  const tx = Transaction.from(doc.unsignedTransaction);
  assert.equal(tx.signature, null);
  assert.equal(tx.chainId, 1n);
  assert.equal(tx.to, VAULT);
  assert.equal(tx.value, 0n);
  assert.equal(tx.nonce, 5);
  assert.equal(tx.gasLimit, 60_000n);
  assert.equal(tx.maxPriorityFeePerGas, parseUnits('2', 'gwei'));
  assert.equal(tx.maxFeePerGas, parseUnits('8', 'gwei'));
  assert.equal(tx.data.slice(0, 10), '0x00f714ce');
  assert.deepEqual([...vaultAbi.decodeFunctionData('withdraw', tx.data)], [ONE, WALLET]);
  assert.equal(doc.signingHash, tx.unsignedHash);
  assert.equal(doc.simulation.assetMovementsChecked, true);
});

test('fee cap limits the max fee and refuses expensive conditions', async () => {
  const doc = await run({}, { maxFeeGwei: '6' });
  assert.equal(doc.decoded.maxFeePerGas, parseUnits('6', 'gwei').toString());
  await assert.rejects(run({}, { maxFeeGwei: '4' }), /exceed the cap/);
  await assert.rejects(run({}, { maxFeeGwei: '101' }), /Fee cap/);
});

test('rejects bad input before using the RPC', async () => {
  const rpc = async () => assert.fail('no RPC call expected');
  const other = `0x${'22'.repeat(20)}`;
  await assert.rejects(prepareWithdrawal({ rpc, vault: other, amount: '1' }), /allowlisted/);
  for (const amount of ['0', '-1', '1e3', 'all', '', '1.0000000000000000001']) {
    assert.throws(() => parseAmount(amount), /Amount/);
  }
});

test('fails on any chain, contract, balance, nonce, gas or simulation problem', async () => {
  await assert.rejects(run({ chain: '0x2' }), /Mainnet/);
  await assert.rejects(run({ tokenCode: '0x00' }), /Token code/);
  await assert.rejects(run({ vaultCode: '0x00' }), /Vault code/);
  await assert.rejects(run({ credit: ONE - 1n }), /exceeds your credit/);
  await assert.rejects(run({ liquidity: 0n }), /does not hold enough/);
  await assert.rejects(run({ pending: '0x6' }), /pending/);
  await assert.rejects(run({ revert: true }), /reverted/);
  await assert.rejects(run({ estimate: 200_000 }), /unexpectedly high/);
  await assert.rejects(run({ logs: [goodLogs[0]] }), /asset movements/);
  await assert.rejects(run({ logs: [...goodLogs, goodLogs[0]] }), /asset movements/);
  await assert.rejects(run({ simulateError: 'RPC eth_simulateV1 failed: rate limited' }), /rate limited/);
});

test('records when the RPC cannot trace', async () => {
  const doc = await run({ simulateError: 'RPC eth_simulateV1 failed: the method eth_simulateV1 does not exist' });
  assert.equal(doc.simulation.assetMovementsChecked, false);
});
