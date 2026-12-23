// The web page's Ledger access, with the real DMK and device commands against a fake transport.
// No hardware is touched. The fake device signs with a throwaway random key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Transaction, Wallet, getAddress, parseUnits } from 'ethers';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCall } from '../web/src/core.mjs';
import { VAULTS } from './fixtures/my-config.mjs';

// Bundled as for the browser: the Device Management Kit's ES modules do not load in Node unbundled.
const folder = mkdtempSync(join(tmpdir(), 'web-ledger-'));
const outfile = join(folder, 'bundle.mjs');
await build({
  stdin: {
    contents: "export * from './web/src/ledger.mjs'; export * from './test/fixtures/fake-ledger.mjs';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  outfile, bundle: true, format: 'esm', platform: 'browser', logLevel: 'error',
});
const {
  RECOVERY, deviceScreens, ethereumPath, parseAccount, readAddress, sign, fakeLedger,
} = await import(pathToFileURL(outfile));
rmSync(folder, { recursive: true });

const [VAULT] = Object.keys(VAULTS);
const wallet = Wallet.createRandom();
const request = { action: 'withdraw', wallet: wallet.address, vault: VAULT, amount: '1' };
const { to, data } = buildCall(request);
const unsigned = Transaction.from({
  type: 2, chainId: 1, nonce: 3, to, value: 0n, data, gasLimit: 60_000n,
  maxFeePerGas: parseUnits('8', 'gwei'), maxPriorityFeePerGas: parseUnits('1', 'gwei'),
}).unsignedSerialized;

const fake = (over) => fakeLedger({ key: wallet.signingKey, address: wallet.address, ...over });
const run = (f) => sign({ transportFactory: f.factory, unsigned, request, ms: 5000 });

test('signs exactly the approved bytes, once, at the Harmony path', async () => {
  const f = fake();
  const tx = await run(f);
  const body = `058000002c800003ff800000000000000000000000${unsigned.slice(2)}`;
  assert.deepEqual(f.signRequests(), [`e0040000${(body.length / 2).toString(16)}${body}`]);
  assert.equal(tx.from, wallet.address);
});

test('never asks to sign with blind signing off, the wrong app, address or model', async () => {
  const cases = [
    [{ blind: false }, /blind signing as disabled/],
    [{ app: 'Ethereum' }, /Open the "Eth Recovery" app/],
    [{ address: getAddress(`0x${'22'.repeat(20)}`) }, /not the one you connected/],
    [{ model: 'nanoX' }, /Nano S Plus/],
  ];
  for (const [over, message] of cases) {
    const f = fake(over);
    await assert.rejects(run(f), message);
    assert.deepEqual(f.signRequests(), []);
  }
});

test('reads the destination from Eth Recovery, confirmed on the device', async () => {
  const f = fake({ app: RECOVERY.app });
  const address = await readAddress({
    transportFactory: f.factory, app: RECOVERY.app, path: ethereumPath(2), ms: 5000,
  });
  assert.equal(address, wallet.address);
  // P1=01 display, path 44'/60'/2'/0/0.
  assert.ok(f.apdus.some((a) => a.startsWith('e00201001d058000002c8000003c800000020000000000000000')));
  assert.throws(() => ethereumPath(-1), /0 to 99/);
  assert.throws(() => ethereumPath(1.5), /0 to 99/);
  // An empty field is refused, not read as account 0.
  for (const text of ['', ' ', '-1', '1.5', '100', '1e1', undefined]) assert.throws(() => parseAccount(text), /0 to 99/);
  assert.equal(parseAccount('0'), 0);
  assert.equal(parseAccount('99'), 99);
});

test('lists the device screens in the order the Ledger shows them', () => {
  const rows = deviceScreens(Transaction.from(unsigned), request);
  assert.deepEqual(rows.map(([name]) => name), ['Selector', 'Field 1 (amount)', 'Field 2 (your address)',
    'From (your address)', 'Amount (ETH)', 'To (the vault)', 'Max Fees (ETH)']);
  assert.equal(rows[3][1], wallet.address);
  assert.equal(rows[6][1], 'about 0.00048 (the device may round)');
});

test('names the USDT contract in the screens for a USDT transfer', () => {
  const usdt = { action: 'transfer', token: 'USDT', wallet: wallet.address, recipient: `0x${'22'.repeat(20)}`, amount: '250.5' };
  const call = buildCall(usdt);
  const rows = deviceScreens(Transaction.from({
    type: 2, chainId: 1, nonce: 3, to: call.to, value: 0n, data: call.data, gasLimit: 80_000n,
    maxFeePerGas: parseUnits('8', 'gwei'), maxPriorityFeePerGas: parseUnits('1', 'gwei'),
  }), usdt);
  assert.deepEqual(rows[0], ['Selector', 'A9059CBB']);
  assert.equal(rows[2][1], '00:00:00:0EEE53A0'); // 250,500,000 units is 0x0EEE53A0
  assert.deepEqual(rows[5], ['To (the USDT token, not the new address)', '0xdAC17F958D2ee523a2206206994597C13D831ec7']);
});

test('hands the page the address before the device asks for approval', async () => {
  const f = fake({ app: RECOVERY.app });
  const seen = [];
  await readAddress({
    transportFactory: f.factory, app: RECOVERY.app, path: ethereumPath(0), ms: 5000,
    onAddress: (address) => seen.push({ address, asked: f.apdus.some((a) => a.startsWith('e00201')) }),
  });
  assert.deepEqual(seen, [{ address: wallet.address, asked: false }]);
  assert.ok(f.apdus.some((a) => a.startsWith('e00200')));
  assert.ok(f.apdus.some((a) => a.startsWith('e00201')));
});

test('takes a destination only from a Ledger that still gives the connected address', async () => {
  const read = (f, address) => readAddress({
    transportFactory: f.factory, app: RECOVERY.app, path: ethereumPath(0), ms: 5000,
    expect: { path: RECOVERY.path, address },
  });
  const other = fake({ app: RECOVERY.app });
  await assert.rejects(read(other, getAddress(`0x${'22'.repeat(20)}`)), /no longer gives the address/);
  assert.ok(!other.apdus.some((a) => a.startsWith('e00201'))); // the device is never asked to approve

  const same = fake({ app: RECOVERY.app });
  assert.equal(await read(same, wallet.address), wallet.address);
  // Read silently at the Harmony path (44'/1023'), before the destination.
  assert.ok(same.apdus.find((a) => a.startsWith('e002')).includes('8000002c800003ff'));
});
