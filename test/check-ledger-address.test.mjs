// Runs the real DMK and signer kit against a fake USB transport. No hardware is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import net from 'node:net';
import { checkLedgerAddress } from '../src/check-ledger-address.mjs';
import { EXPECTED_ETH_ADDRESS } from './fixtures/my-config.mjs';

const require = createRequire(import.meta.url);
const { ApduResponse, TransportConnectedDevice } = require('@ledgerhq/device-management-kit');
const { of } = require('rxjs');
const { Right } = require('purify-ts');

// Fail the run if anything tries to open a network connection.
const network = [];
globalThis.fetch = async (url) => { network.push(String(url)); throw new Error('network blocked'); };
net.Socket.prototype.connect = function () { network.push('socket'); throw new Error('network blocked'); };

const lv = (text) => [text.length, ...Buffer.from(text)];
const reply = (status, data = []) => Right(new ApduResponse({
  statusCode: Uint8Array.from(Buffer.from(status, 'hex')), data: Uint8Array.from(data),
}));

function fake({ app = 'Eth Recovery', address = EXPECTED_ETH_ADDRESS, status = '9000', model = 'nanoSP' } = {}) {
  const seen = { apdus: [], disconnected: 0 };
  const factory = ({ deviceModelDataSource }) => {
    const deviceModel = deviceModelDataSource.getAllDeviceModels().find((m) => m.id === model);
    const device = { id: 'fake', deviceModel, transport: 'FAKE' };
    return {
      getIdentifier: () => 'FAKE',
      isSupported: () => true,
      startDiscovering: () => of(device),
      stopDiscovering: () => {},
      listenToAvailableDevices: () => of([device]),
      connect: async () => Right(new TransportConnectedDevice({
        id: 'fake', deviceModel, type: 'USB', transport: 'FAKE',
        sendApdu: async (apdu) => {
          const hex = Buffer.from(apdu).toString('hex');
          seen.apdus.push(hex);
          if (hex.startsWith('b001')) return reply('9000', [1, ...lv(app), ...lv('1.0.0')]);
          if (hex.startsWith('e002')) {
            if (status !== '9000') return reply(status);
            return reply('9000', [65, 4, ...new Array(64).fill(1), ...lv(address.slice(2))]);
          }
          return reply('6d00');
        },
      })),
      disconnect: async () => { seen.disconnected++; return Right(undefined); },
    };
  };
  return { factory, seen };
}

const run = (f) => checkLedgerAddress({ transportFactory: f.factory, log: () => {}, ms: 5000 });
// CLA e0: Ethereum app instructions. INS 02 is "get address"; anything else must never be sent.
const ethereum = (seen) => seen.apdus.filter((a) => a.startsWith('e0') && !a.startsWith('e001'));

test('matching address passes, with on-device confirmation at the Harmony path', async () => {
  const f = fake();
  assert.equal((await run(f)).toLowerCase(), EXPECTED_ETH_ADDRESS);
  // P1=01 display, path 44'/1023'/0'/0/0, then the SDK's default 8-byte chain id 1.
  assert.deepEqual(ethereum(f.seen), [
    'e00201001d058000002c800003ff8000000000000000000000000000000000000001',
  ]);
  assert.equal(f.seen.disconnected, 1);
});

const failures = [
  ['a different address', { address: `0x${'11'.repeat(20)}` }, /does not match/, 1],
  ['rejection on the device', { status: '6985' }, /Address request failed.*6985/, 1],
  ['the standard Ethereum app', { app: 'Ethereum' }, /Open the "Eth Recovery" app/, 0],
  ['the dashboard', { app: 'BOLOS' }, /Open the "Eth Recovery" app/, 0],
  ['another Ledger model', { model: 'nanoX' }, /Nano S Plus/, 0],
];
for (const [name, options, error, requests] of failures) {
  test(`fails on ${name}`, async () => {
    const f = fake(options);
    await assert.rejects(run(f), error);
    assert.equal(ethereum(f.seen).length, requests);
    assert.equal(f.seen.disconnected, options.model ? 0 : 1);
  });
}

test('no network access was attempted', () => assert.deepEqual(network, []));
