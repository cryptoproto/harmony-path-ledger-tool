// Runs the real DMK and sign command against a fake USB transport. No hardware is touched.
// The fake device signs with a throwaway random key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import net from 'node:net';
import { Wallet, decodeRlp, keccak256, toBigInt } from 'ethers';
import { UNSIGNED_TRANSACTION, testLedgerSigning, verifySignature } from '../src/test-ledger-signing.mjs';
import { EXPECTED_ETH_ADDRESS } from './fixtures/my-config.mjs';

const require = createRequire(import.meta.url);
const { ApduResponse, TransportConnectedDevice } = require('@ledgerhq/device-management-kit');
const { of } = require('rxjs');
const { Right } = require('purify-ts');

// Fail the run if anything tries to open a network connection.
const network = [];
globalThis.fetch = async (url) => { network.push(String(url)); throw new Error('network blocked'); };
net.Socket.prototype.connect = function () { network.push('socket'); throw new Error('network blocked'); };

// Written out by hand, independently of the code that builds the payload.
const PAYLOAD = 'e7' // list, 39 bytes
  + '88ffffffffffffffff' // nonce
  + '80' // gas price
  + '825208' // gas limit
  + `94${EXPECTED_ETH_ADDRESS.slice(2)}` // recipient
  + '80' + '80' // value, calldata
  + '01' + '80' + '80'; // chain id, 0, 0
// CLA e0, INS 04 (sign transaction), first chunk, length, path 44'/1023'/0'/0/0, payload.
const SIGN_APDU = `e00400003d058000002c800003ff800000000000000000000000${PAYLOAD}`;

const key = Wallet.createRandom().signingKey;
const signerAddress = new Wallet(key).address;
const good = key.sign(keccak256(`0x${PAYLOAD}`));
const parts = { v: 37 + good.yParity, r: good.r, s: good.s };

const lv = (text) => [text.length, ...Buffer.from(text)];
const reply = (status, data = []) => Right(new ApduResponse({
  statusCode: Uint8Array.from(Buffer.from(status, 'hex')), data: Uint8Array.from(data),
}));

function fake({ address = EXPECTED_ETH_ADDRESS, status = '9000', v = parts.v, empty = false } = {}) {
  const seen = { apdus: [], disconnected: 0 };
  const factory = ({ deviceModelDataSource }) => {
    const deviceModel = deviceModelDataSource.getAllDeviceModels().find((m) => m.id === 'nanoSP');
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
          if (hex.startsWith('b001')) return reply('9000', [1, ...lv('Eth Recovery'), ...lv('1.0.0')]);
          if (hex.startsWith('e002')) {
            return reply('9000', [65, 4, ...new Array(64).fill(1), ...lv(address.slice(2))]);
          }
          if (hex.startsWith('e004')) {
            if (status !== '9000' || empty) return reply(status);
            return reply('9000', [v, ...Buffer.from((parts.r + parts.s.slice(2)).slice(2), 'hex')]);
          }
          return reply('6d00');
        },
      })),
      disconnect: async () => { seen.disconnected++; return Right(undefined); },
    };
  };
  return { factory, seen };
}

const log = [];
const run = (f, options) => testLedgerSigning({
  transportFactory: f.factory, log: (line) => log.push(line), ms: 5000, ...options,
});
const signRequests = (seen) => seen.apdus.filter((a) => a.startsWith('e004'));

test('payload is exactly the non-executable transaction', () => {
  assert.equal(UNSIGNED_TRANSACTION, `0x${PAYLOAD}`);
  const [nonce, gasPrice, gasLimit, to, value, data, chainId, r, s] = decodeRlp(UNSIGNED_TRANSACTION);
  assert.equal(toBigInt(nonce), 18446744073709551615n);
  assert.deepEqual([gasPrice, value, data, r, s], ['0x', '0x', '0x', '0x', '0x']);
  assert.equal(toBigInt(gasLimit), 21000n);
  assert.equal(to, EXPECTED_ETH_ADDRESS);
  assert.equal(toBigInt(chainId), 1n);
});

test('signs once at the Harmony path and recovers the signer', async () => {
  const f = fake();
  assert.equal(await run(f, { expected: signerAddress }), signerAddress);
  assert.deepEqual(signRequests(f.seen), [SIGN_APDU]);
  assert.equal(f.seen.disconnected, 1);
  const output = log.join('\n');
  assert.ok(!output.includes(parts.r.slice(2)) && !output.includes(parts.s.slice(2)));
});

test('by default only the hardcoded wallet address is accepted', async () => {
  await assert.rejects(run(fake()), /Recovered signer .* does not match/);
});

const failures = [
  ['rejection on the device', { status: '6985' }, /Signing failed.*6985/],
  ['invalid data from the device', { status: '6a80' }, /Signing failed.*6a80/],
  ['an empty response', { empty: true }, /no signature/],
  ['a signature without chain binding', { v: 27 }, /not bound to chain 1/],
];
for (const [name, options, error] of failures) {
  test(`fails on ${name}`, async () => {
    const f = fake(options);
    await assert.rejects(run(f, { expected: signerAddress }), error);
    assert.equal(signRequests(f.seen).length, 1);
    assert.equal(f.seen.disconnected, 1);
  });
}

test('never asks to sign if the device address is wrong', async () => {
  const f = fake({ address: `0x${'11'.repeat(20)}` });
  await assert.rejects(run(f), /does not match/);
  assert.equal(signRequests(f.seen).length, 0);
  assert.equal(f.seen.disconnected, 1);
});

test('a flipped recovery bit or wrong chain does not verify', () => {
  assert.equal(verifySignature(parts, signerAddress), signerAddress);
  assert.throws(() => verifySignature({ ...parts, v: 75 - parts.v }, signerAddress), /does not match/);
  for (const v of [0, 1, 27, 28, 36, 39]) {
    assert.throws(() => verifySignature({ ...parts, v }, signerAddress), /chain 1/);
  }
});

test('no network access was attempted', () => assert.deepEqual(network, []));
