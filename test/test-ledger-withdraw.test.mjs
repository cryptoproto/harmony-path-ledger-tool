// Runs the real DMK and device commands against a fake USB transport. No hardware is touched.
// The fake device signs with a throwaway random key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import net from 'node:net';
import { Wallet, keccak256 } from 'ethers';
import { UNSIGNED_WITHDRAW, screenParameter, testLedgerWithdraw } from '../src/test-ledger-withdraw.mjs';
import { EXPECTED_ADDRESS_SCREEN, EXPECTED_ETH_ADDRESS, TEST_VAULT } from './fixtures/my-config.mjs';

const require = createRequire(import.meta.url);
const { ApduResponse, TransportConnectedDevice } = require('@ledgerhq/device-management-kit');
const { of } = require('rxjs');
const { Right } = require('purify-ts');

const network = [];
globalThis.fetch = async (url) => { network.push(String(url)); throw new Error('network blocked'); };
net.Socket.prototype.connect = function () { network.push('socket'); throw new Error('network blocked'); };

// Written out by hand, independently of the code that builds the payload.
const CALLDATA = '00f714ce' // withdraw(uint256,address)
  + '0000000000000000000000000000000000000000000000000de0b6b3a7640000' // 1e18
  + `000000000000000000000000${EXPECTED_ETH_ADDRESS.slice(2)}`;
const PAYLOAD = '02f86c' // type 2; list of 108 bytes
  + '01' // chain id
  + '88ffffffffffffffff' // nonce
  + '8080' // fees
  + '82d360' // gas limit 54112
  + `94${TEST_VAULT.slice(2).toLowerCase()}` // vault
  + '80' // value
  + `b844${CALLDATA}` // 68 bytes of calldata
  + 'c0'; // access list

const key = Wallet.createRandom().signingKey;
const signerAddress = new Wallet(key).address;
const good = key.sign(keccak256(`0x${PAYLOAD}`));

const lv = (text) => [text.length, ...Buffer.from(text)];
const reply = (status, data = []) => Right(new ApduResponse({
  statusCode: Uint8Array.from(Buffer.from(status, 'hex')), data: Uint8Array.from(data),
}));

function fake({ flags = 0, status = '9000', v = good.yParity } = {}) {
  const apdus = [];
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
          apdus.push(hex);
          if (hex.startsWith('b001')) return reply('9000', [1, ...lv('Eth Recovery'), ...lv('1.13.0')]);
          if (hex.startsWith('e002')) {
            return reply('9000', [65, 4, ...new Array(64).fill(1), ...lv(EXPECTED_ETH_ADDRESS.slice(2))]);
          }
          if (hex.startsWith('e006')) return reply('9000', [flags, 1, 13, 0]);
          if (hex.startsWith('e004')) {
            if (status !== '9000') return reply(status);
            return reply('9000', [v, ...Buffer.from(good.r.slice(2) + good.s.slice(2), 'hex')]);
          }
          return reply('6d00');
        },
      })),
      disconnect: async () => Right(undefined),
    };
  };
  return { factory, signRequests: () => apdus.filter((a) => a.startsWith('e004')) };
}

const log = [];
const run = (f, options) => testLedgerWithdraw({
  transportFactory: f.factory, log: (line) => log.push(line), ms: 5000, expected: signerAddress, ...options,
});

test('signs exactly the non-executable withdraw call, once', async () => {
  assert.equal(UNSIGNED_WITHDRAW, `0x${PAYLOAD}`);
  const f = fake();
  assert.equal(await run(f), signerAddress);
  const body = `058000002c800003ff800000000000000000000000${PAYLOAD}`;
  assert.deepEqual(f.signRequests(), [`e0040000${(body.length / 2).toString(16)}${body}`]);
  assert.ok(!log.join('\n').includes(good.r.slice(2)));
});

test('does not ask to sign when blind signing is enabled', async () => {
  const f = fake({ flags: 1 });
  await assert.rejects(run(f), /Blind signing is enabled/);
  assert.deepEqual(f.signRequests(), []);
});

test('with the blind signing option, requires it on and prints the expected screens', async () => {
  const off = fake();
  await assert.rejects(run(off, { blindSigning: true }), /reports blind signing as disabled/);
  assert.deepEqual(off.signRequests(), []);

  log.length = 0;
  assert.equal(await run(fake({ flags: 1 }), { blindSigning: true }), signerAddress);
  const output = log.join('\n');
  assert.match(output, /Selector   00F714CE/);
  assert.match(output, /Field 1    00:00:00:0DE0B6B3A7640000 /);
  assert.ok(output.includes(`Field 2    ${EXPECTED_ADDRESS_SCREEN} `));
  assert.equal(screenParameter('00'.repeat(32)), '00:00:00:00');
});

test('fails on refusal, bad parity or the wrong signer', async () => {
  await assert.rejects(run(fake({ status: '6a80' })), /signing failed.*6a80/);
  await assert.rejects(run(fake({ v: 27 })), /parity/);
  await assert.rejects(run(fake(), { expected: EXPECTED_ETH_ADDRESS }), /does not match/);
});

test('no network access was attempted', () => assert.deepEqual(network, []));
