// A fake RPC stands in for the chain. No network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zeroPadValue, getAddress, keccak256 } from 'ethers';
import { START_BLOCK, TOKEN, TOKEN_CODE_HASH, VAULT_CODE_HASH, abi, httpRpc, readVaults } from '../src/read-vaults.mjs';

// Real runtime code cannot be reproduced from its hash, so the fixtures hold the deployed bytes.
import fixtures from './fixtures/runtime-code.json' with { type: 'json' };
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';

const [FIRST] = Object.keys(VAULTS);
const OTHER = getAddress(`0x${'22'.repeat(20)}`);
const HEAD = START_BLOCK + 25;
const word = (n) => zeroPadValue(`0x${n.toString(16).padStart(64, '0')}`, 32);

function fake({ chain = '0x1', credit = { [FIRST]: 7n }, events = { [FIRST]: 7n }, code = {}, tokenCode = fixtures.token } = {}) {
  const ranges = [];
  const rpc = async (method, [a, b]) => {
    if (method === 'eth_chainId') return chain;
    if (method === 'eth_getBlockByNumber') return { number: `0x${HEAD.toString(16)}`, hash: '0xabc' };
    if (method === 'eth_getBalance') return '0x0';
    if (method === 'eth_getCode') {
      if (a === TOKEN) return tokenCode;
      return code[a] ?? fixtures.vault;
    }
    if (method === 'eth_getLogs') {
      ranges.push([Number(a.fromBlock), Number(a.toBlock), a.topics.length]);
      const isDeposit = a.topics[0] === abi.getEvent('Deposit').topicHash;
      assert.equal(a.topics[isDeposit ? 2 : 1], zeroPadValue(EXPECTED_ETH_ADDRESS, 32));
      if (!isDeposit || Number(a.fromBlock) !== START_BLOCK) return [];
      return Object.entries(events).map(([address, n]) => ({ address, data: word(n) }));
    }
    assert.equal(method, 'eth_call');
    assert.equal(Number(b), HEAD);
    const { name } = abi.parseTransaction({ data: a.data });
    const value = {
      symbol: 'ONE', decimals: 18, governor: OTHER, feeBps: 10_000,
      balanceOf: a.to === TOKEN ? 100n : credit[a.to] ?? 0n,
    }[name];
    return abi.encodeFunctionResult(name, [value]);
  };
  return { rpc, ranges };
}

const run = (options, extra) => readVaults({ rpc: fake(options).rpc, log: () => {}, chunk: 10, ...extra });

test('fixtures are the pinned code', () => {
  assert.equal(keccak256(fixtures.vault), VAULT_CODE_HASH);
  assert.equal(keccak256(fixtures.token), TOKEN_CODE_HASH);
});

test('reports verified credit and covers every block once', async () => {
  const f = fake();
  const result = await readVaults({ rpc: f.rpc, log: () => {}, chunk: 10 });
  assert.equal(result.total, 7n);
  assert.equal(result.vaults.length, Object.keys(VAULTS).length);
  assert.deepEqual(f.ranges.filter((r) => r[2] === 3).map((r) => r.slice(0, 2)), [
    [START_BLOCK, START_BLOCK + 9], [START_BLOCK + 10, START_BLOCK + 19], [START_BLOCK + 20, HEAD]]);
});

test('discovers a verified vault outside the candidates', async () => {
  const result = await run({ credit: { [OTHER]: 5n }, events: { [OTHER]: 5n } });
  assert.equal(result.total, 5n);
  assert.equal(result.vaults.at(-1).address, OTHER);
});

test('rejects an unknown contract and does not count it', async () => {
  const result = await run({ events: { [FIRST]: 7n, [OTHER]: 9n }, code: { [OTHER]: '0x00' } });
  assert.deepEqual(result.rejected, [OTHER]);
  assert.equal(result.total, 7n);
});

test('fails on wrong chain, token code, candidate code or unreconciled credit', async () => {
  await assert.rejects(run({ chain: '0x2' }), /not Ethereum Mainnet/);
  await assert.rejects(run({ tokenCode: '0x00' }), /Token code/);
  await assert.rejects(run({ code: { [FIRST]: '0x' } }), /code does not match/);
  await assert.rejects(run({ events: {} }), /does not reconcile/);
});

test('without discovery no logs are requested', async () => {
  const f = fake({ events: {} });
  const result = await readVaults({ rpc: f.rpc, log: () => {}, discover: false });
  assert.equal(result.total, 7n);
  assert.deepEqual(f.ranges, []);
});

test('requires an https endpoint', () => {
  for (const url of [undefined, '', 'http://example.org']) assert.throws(() => httpRpc(url), /https/);
});

test('a refused request is reported with its HTTP status, never as "no result"', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const reply = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status }); };
  const rpc = httpRpc('https://example.invalid/v3/secret-key');

  reply(429, { code: -32005, message: 'Too Many Requests' });
  await assert.rejects(rpc('eth_call', []), (e) => /HTTP 429 \(rate limit/.test(e.message)
    && !/no result|secret-key|example/.test(e.message));
  reply(401, { message: 'invalid project id' });
  await assert.rejects(rpc('eth_call', []), /failed: HTTP 401$/);
  reply(400, { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method eth_simulateV1 does not exist' } });
  await assert.rejects(rpc('eth_simulateV1', []), /does not exist/);
  globalThis.fetch = async () => new Response('<html>Bad Gateway</html>', { status: 502 });
  await assert.rejects(rpc('eth_call', []), /failed: HTTP 502$/);
  // Only a successful reply with nothing in it means "nothing found".
  reply(200, { jsonrpc: '2.0', id: 1, result: null });
  await assert.rejects(rpc('eth_getTransactionByHash', []), /failed: no result$/);
  reply(200, { jsonrpc: '2.0', id: 1, result: '0x1' });
  assert.equal(await rpc('eth_chainId', []), '0x1');
});
