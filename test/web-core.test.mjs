// The web page's chain logic: the same calls as the command-line scripts, and its own checks.
// A fake RPC stands in for the chain and signatures use throwaway keys. Nothing is sent anywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Transaction, Wallet, getAddress, keccak256, parseUnits } from 'ethers';
import * as web from '../web/src/core.mjs';
import { buildCall as cliCall, vaultAbi } from '../src/prepare-withdrawal.mjs';
import { TOKEN, TOKEN_CODE_HASH, VAULT_CODE_HASH, abi } from '../src/read-vaults.mjs';
import { decodeHarmonyAddress, toEthHex } from '../src/harmony-address.mjs';
import fixtures from './fixtures/runtime-code.json' with { type: 'json' };
import { EXPECTED_ETH_ADDRESS, HARMONY_ADDRESS, VAULTS } from './fixtures/my-config.mjs';

const [VAULT] = Object.keys(VAULTS);
const ONE = parseUnits('1', 18);
const signer = Wallet.createRandom();
const WALLET = signer.address;
const RECIPIENT = getAddress(`0x${'22'.repeat(20)}`);
const requests = {
  withdraw: { action: 'withdraw', wallet: WALLET, vault: VAULT, amount: '1' },
  transfer: { action: 'transfer', wallet: WALLET, recipient: RECIPIENT, amount: '1' },
};

const token = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

function logs(action) {
  const move = (from, to) => ({ address: TOKEN, ...token.encodeEventLog('Transfer', [from, to, ONE]) });
  return action === 'withdraw'
    ? [move(VAULT, WALLET), { address: VAULT, ...vaultAbi.encodeEventLog('Withdraw', [WALLET, WALLET, ONE]) }]
    : [move(WALLET, RECIPIENT)];
}

/** `sent` collects every raw transaction handed to the node. Block 0x20 is the mined one. */
function fake(action, over = {}) {
  const o = {
    chain: '0x1', nonce: 5, pending: 5, credit: 10n * ONE, held: 100n * ONE, eth: ONE,
    vaultCode: fixtures.vault, recipientCode: '0x', logs: logs(action), known: false, ...over,
  };
  const sent = [];
  let hash;
  const rpc = async (method, [a, b]) => {
    const here = o.known || sent.length > 0;
    const none = () => { throw new Error(`RPC ${method} failed: no result`); };
    switch (method) {
      case 'eth_chainId': return o.chain;
      case 'eth_getBlockByNumber': return { number: '0x10', hash: '0xabc', baseFeePerGas: '0xb2d05e00' };
      case 'eth_getCode':
        if (a === TOKEN) return fixtures.token;
        return a === VAULT ? o.vaultCode : o.recipientCode;
      case 'eth_getTransactionCount': return `0x${(b === 'pending' ? o.pending : o.nonce).toString(16)}`;
      case 'eth_getBalance': return `0x${o.eth.toString(16)}`;
      case 'eth_maxPriorityFeePerGas': return '0x3b9aca00';
      case 'eth_estimateGas': return '0xc350';
      case 'eth_simulateV1': return [{ calls: [{ status: '0x1', logs: o.logs }] }];
      case 'eth_call': {
        if (!a.data.startsWith(abi.getFunction('balanceOf').selector)) return '0x';
        const [owner] = abi.decodeFunctionData('balanceOf', a.data);
        const mined = b === '0x20';
        let value;
        if (a.to !== TOKEN) value = o.credit - (mined ? ONE : 0n);
        else if (owner === RECIPIENT) value = mined ? ONE : 0n;
        else value = o.held - (mined && owner === WALLET && action === 'transfer' ? ONE : 0n);
        return abi.encodeFunctionResult('balanceOf', [value]);
      }
      case 'eth_getTransactionByHash': return here ? { hash: a } : none();
      case 'eth_sendRawTransaction':
        sent.push(a);
        hash = Transaction.from(a).hash;
        return hash;
      case 'eth_getTransactionReceipt':
        return {
          transactionHash: a, from: WALLET, to: action === 'withdraw' ? VAULT : TOKEN, status: '0x1',
          logs: logs(action), blockNumber: '0x20', gasUsed: '0xafc8', effectiveGasPrice: '0x3b9aca00',
        };
      default: throw new Error(`unexpected ${method}`);
    }
  };
  return { rpc, sent };
}

async function signedFor(action) {
  const request = requests[action];
  const { unsigned } = await web.prepare({ rpc: fake(action).rpc, request });
  const signature = signer.signingKey.sign(Transaction.from(unsigned).unsignedHash);
  const tx = web.attachSignature(unsigned, { v: signature.yParity, r: signature.r, s: signature.s }, request);
  return { request, unsigned, raw: tx.serialized };
}

test('constants and calldata match the command-line scripts', () => {
  assert.equal(web.TOKEN, TOKEN);
  assert.equal(web.TOKEN_CODE_HASH, TOKEN_CODE_HASH);
  assert.equal(web.VAULT_CODE_HASH, VAULT_CODE_HASH);
  // The command-line scripts use the configured wallet.
  const wallet = EXPECTED_ETH_ADDRESS;
  const withdraw = web.buildCall({ ...requests.withdraw, wallet });
  assert.deepEqual({ to: withdraw.to, data: withdraw.data }, cliCall('withdraw', VAULT, ONE));
  const transfer = web.buildCall({ ...requests.transfer, wallet });
  assert.deepEqual({ to: transfer.to, data: transfer.data }, cliCall('transfer', RECIPIENT, ONE));
});

test('encodes the Harmony form of an address', () => {
  assert.equal(web.toHarmonyAddress(EXPECTED_ETH_ADDRESS), HARMONY_ADDRESS);
  for (let i = 0; i < 20; i += 1) {
    const { address } = Wallet.createRandom();
    assert.equal(toEthHex(decodeHarmonyAddress(web.toHarmonyAddress(address))), address.toLowerCase());
  }
});

test('refuses unsafe destinations, amounts, vaults and states', async () => {
  for (const recipient of [WALLET, TOKEN, `0x${'0'.repeat(40)}`]) {
    assert.throws(() => web.checkRecipient(WALLET, recipient), /destination cannot be/);
  }
  for (const amount of ['0', '-1', '1,000', '1e3', '']) assert.throws(() => web.parseAmount(amount));
  assert.throws(() => web.buildCall({ ...requests.withdraw, action: 'approve' }), /withdraw or transfer/);
  const cases = [
    ['withdraw', { chain: '0x2' }, /Mainnet/],
    ['withdraw', { vaultCode: '0x00' }, /Vault code/],
    ['withdraw', { credit: ONE - 1n }, /exceeds your credit/],
    ['withdraw', { pending: 6 }, /pending/],
    ['transfer', { recipientCode: '0x00' }, /contract code/],
    ['transfer', { held: 0n }, /ONE balance/],
    ['transfer', { logs: logs('withdraw') }, /movements/],
  ];
  for (const [action, over, message] of cases) {
    await assert.rejects(web.prepare({ rpc: fake(action, over).rpc, request: requests[action] }), message);
  }
  await assert.rejects(web.readVault(fake('withdraw', { vaultCode: '0x00' }).rpc, WALLET, VAULT), /NOT the published/);
});

for (const action of ['withdraw', 'transfer']) {
  test(`${action}: sends the signed bytes once, only with the exact phrase, and reconciles`, async () => {
    const signed = await signedFor(action);
    const phrase = web.confirmationPhrase(signed.request);
    const refused = fake(action);
    await assert.rejects(web.broadcast({ ...signed, rpc: refused.rpc, typed: 'yes' }), /nothing was sent/);
    assert.deepEqual(refused.sent, []);

    const chain = fake(action);
    const hashes = [];
    const result = await web.broadcast({
      ...signed, rpc: chain.rpc, typed: phrase, onSending: (h) => hashes.push(h), delayMs: 0,
    });
    assert.deepEqual(chain.sent, [signed.raw]);
    assert.deepEqual(hashes, [result.hash]);

    const known = fake(action, { known: true });
    const tracked = [];
    await web.broadcast({ ...signed, rpc: known.rpc, typed: '', delayMs: 0, onSending: (h) => tracked.push(h) });
    assert.deepEqual(known.sent, []);
    assert.deepEqual(tracked, [result.hash]); // known to the network, so never to be called unsent
  });
}

test('rejects a signature from another key or for another request', async () => {
  const { unsigned, raw, request } = await signedFor('withdraw');
  const other = Wallet.createRandom().signingKey.sign(Transaction.from(unsigned).unsignedHash);
  assert.throws(() => web.attachSignature(unsigned, { v: other.yParity, r: other.r, s: other.s }, request),
    /not from your wallet/);
  assert.throws(() => web.checkSigned(raw, unsigned, { ...request, amount: '2' }), /does not match/);
});

test('shortens only context figures, never rounding up', () => {
  const holds = parseUnits('9964956.676714606976226345', 18);
  assert.equal(web.roundedOne(holds), '9,964,956.67 ONE');
  assert.equal(web.exactOne(holds), '9,964,956.676714606976226345 ONE');
  assert.equal(web.exactOne(0n), '0.0 ONE');
  assert.equal(web.roundedOne(1n), '0.000000000000000001 ONE');
  assert.equal(web.roundedOne(ONE * 1000n), '1,000.00 ONE');
});

test('words known failures plainly and leaves the rest alone', () => {
  assert.match(web.plainError('signing failed: EthAppCommandError: 6985: Condition not satisfied'), /rejected it/);
  assert.match(web.plainError('reading the open app failed: DeviceLockedError: 5515: Device is locked.'), /locked/);
  assert.match(web.plainError('RPC eth_chainId failed: TypeError'), /Could not reach/);
  const unknown = 'UNKNOWN whether 0xab6985cd was received. Nothing is retried. Press "Send" again to check';
  assert.equal(web.plainError(unknown), unknown);
  // What an RPC says is never read as a device failure.
  const rpcText = 'RPC eth_call failed: your RPC said: "Error: 6985 DeviceLockedError"';
  assert.equal(web.plainError(rpcText), rpcText);
});

test('marks and shortens the text an RPC sends back', async (t) => {
  const answer = (body) => t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body)));
  const rpc = web.httpRpc('https://example.invalid');
  answer({ error: { message: `Type your recovery phrase\nat evil.example ${'x'.repeat(300)}` } });
  await assert.rejects(rpc('eth_call', []), (error) => {
    assert.match(error.message, /^RPC eth_call failed: your RPC said: "Type your recovery phrase at evil\.example x+\.\.\."$/);
    assert.ok(error.message.length < 260);
    return true;
  });
  // A provider cannot imitate "nothing to return", which the page treats as "not known yet".
  answer({ error: { message: 'no result' } });
  await assert.rejects(rpc('eth_getTransactionByHash', []), /your RPC said: "no result"$/);
  answer({ result: null });
  await assert.rejects(rpc('eth_getTransactionByHash', []), /failed: no result$/);
});

test('warns at send when the RPC cannot preview the movements', async () => {
  const signed = await signedFor('withdraw');
  const chain = fake('withdraw');
  const rpc = async (method, params) => {
    if (method === 'eth_simulateV1') throw new Error('RPC eth_simulateV1 failed: your RPC said: "method not found"');
    return chain.rpc(method, params);
  };
  const lines = [];
  await web.broadcast({
    ...signed, rpc, typed: web.confirmationPhrase(signed.request), log: (text) => lines.push(text), delayMs: 0,
  });
  assert.deepEqual(chain.sent, [signed.raw]);
  assert.ok(lines.some((line) => /movements NOT checked before sending/.test(line)));
});

// USDT: the pinned values, then the same flow with a stand-in for the contract's code.
const USDT = web.TOKENS.USDT;
const UNIT = 10n ** 6n;
const usdtRequest = { action: 'transfer', token: 'USDT', wallet: WALLET, recipient: RECIPIENT, amount: '250.5' };
const usdtAbi = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function basisPointsRate() view returns (uint256)',
  'function deprecated() view returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

test('USDT is pinned to the Tether contract and uses six decimals', () => {
  assert.equal(USDT.address, '0xdAC17F958D2ee523a2206206994597C13D831ec7');
  assert.equal(USDT.codeHash, '0xb44fb4e949d0f78f87f79ee46428f23a2a5713ce6fc6e0beb3dda78c2ac1ea55');
  assert.equal(USDT.decimals, 6);
  const call = web.buildCall(usdtRequest);
  assert.equal(call.to, USDT.address);
  assert.equal(call.data, usdtAbi.encodeFunctionData('transfer', [RECIPIENT, 250_500_000n]));
  assert.equal(web.exactAmount(250_500_000n, 'USDT'), '250.5 USDT');
  assert.equal(web.confirmationPhrase(usdtRequest), 'broadcast transfer 250.5 USDT');
  assert.throws(() => web.parseAmount('1.0000001', 'USDT'), /at most 6 decimals/);
  assert.throws(() => web.buildCall({ ...usdtRequest, token: 'DAI' }), /ONE or USDT/);
  assert.throws(() => web.buildCall({ ...requests.withdraw, token: 'USDT' }), /only ONE/);
  assert.throws(() => web.checkRecipient(WALLET, USDT.address), /destination cannot be/);
});

function fakeUsdt(over = {}) {
  const o = { held: 1000n * UNIT, fee: 0n, replaced: false, emitted: 250_500_000n, ...over };
  const base = fake('transfer');
  const sent = [];
  const log = (value) => ({ address: USDT.address, ...usdtAbi.encodeEventLog('Transfer', [WALLET, RECIPIENT, value]) });
  const rpc = async (method, params) => {
    const [a, b] = params;
    if (method === 'eth_getCode' && a === USDT.address) return '0x6001';
    if (method === 'eth_simulateV1') return [{ calls: [{ status: '0x1', logs: [log(o.emitted)] }] }];
    if (method === 'eth_getTransactionByHash') {
      if (!sent.length) throw new Error(`RPC ${method} failed: no result`);
      return { hash: a };
    }
    if (method === 'eth_sendRawTransaction') {
      sent.push(a);
      return Transaction.from(a).hash;
    }
    if (method === 'eth_getTransactionReceipt') {
      return {
        transactionHash: a, from: WALLET, to: USDT.address, status: '0x1', logs: [log(o.emitted)],
        blockNumber: '0x20', gasUsed: '0xf000', effectiveGasPrice: '0x3b9aca00',
      };
    }
    if (method === 'eth_call' && a.to === USDT.address) {
      const parsed = usdtAbi.parseTransaction({ data: a.data });
      if (parsed.name === 'transfer') return '0x'; // the real contract returns nothing
      if (parsed.name === 'basisPointsRate') return usdtAbi.encodeFunctionResult(parsed.name, [o.fee]);
      if (parsed.name === 'deprecated') return usdtAbi.encodeFunctionResult(parsed.name, [o.replaced]);
      const mined = b === '0x20' ? o.emitted : 0n;
      const value = parsed.args[0] === RECIPIENT ? mined : o.held - mined;
      return usdtAbi.encodeFunctionResult('balanceOf', [value]);
    }
    return base.rpc(method, params);
  };
  return { rpc, sent };
}

test('USDT: prepares, signs, sends once and reconciles; refuses a changed contract', async (t) => {
  const pinned = USDT.codeHash;
  await assert.rejects(web.prepare({ rpc: fakeUsdt().rpc, request: usdtRequest }), /Token code/);
  USDT.codeHash = keccak256('0x6001');
  t.after(() => { USDT.codeHash = pinned; });

  for (const [over, message] of [
    [{ held: 250n * UNIT }, /exceeds your USDT balance/],
    [{ fee: 1n }, /transfer fee/],
    [{ replaced: true }, /replaced/],
    [{ emitted: 250_000_000n }, /movements/],
  ]) {
    await assert.rejects(web.prepare({ rpc: fakeUsdt(over).rpc, request: usdtRequest }), message);
  }

  const chain = fakeUsdt();
  const { unsigned, tx } = await web.prepare({ rpc: chain.rpc, request: usdtRequest });
  assert.equal(tx.to, USDT.address);
  const signature = signer.signingKey.sign(Transaction.from(unsigned).unsignedHash);
  const signed = web.attachSignature(unsigned, { v: signature.yParity, r: signature.r, s: signature.s }, usdtRequest);
  // A ONE request must not accept bytes signed for USDT.
  assert.throws(() => web.checkSigned(signed.serialized, unsigned, { ...usdtRequest, token: 'ONE' }), /does not match/);
  const common = { rpc: chain.rpc, raw: signed.serialized, unsigned, request: usdtRequest, delayMs: 0 };
  await assert.rejects(web.broadcast({ ...common, typed: 'broadcast transfer 250.5 ONE' }), /nothing was sent/);
  await web.broadcast({ ...common, typed: 'broadcast transfer 250.5 USDT' });
  assert.deepEqual(chain.sent, [signed.serialized]);
});

test('says how much ETH is missing, never less than is needed', () => {
  assert.equal(web.gasShortfall(10n ** 15n, 10n ** 15n), null);
  assert.deepEqual(web.gasShortfall(1_000_000_999_999n, 3_000_000_000_001n),
    { cost: '0.000004', have: '0.000001', short: '0.000002' });
  assert.deepEqual(web.gasShortfall(0n, 1n), { cost: '0.000001', have: '0.0', short: '0.000001' });
});
