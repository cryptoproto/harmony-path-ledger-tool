// Runs the real DMK and device commands against a fake USB transport. No hardware is touched.
// The fake device signs with a throwaway random key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import net from 'node:net';
import { Transaction, Wallet, getAddress, parseUnits } from 'ethers';
import { attachSignature, checkWithdrawal, signWithdrawal } from '../src/sign-withdrawal-offline.mjs';
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';
import { TOKEN } from '../src/read-vaults.mjs';

const require = createRequire(import.meta.url);
const { ApduResponse, TransportConnectedDevice } = require('@ledgerhq/device-management-kit');
const { of } = require('rxjs');
const { Right } = require('purify-ts');

const network = [];
globalThis.fetch = async (url) => { network.push(String(url)); throw new Error('network blocked'); };
net.Socket.prototype.connect = function () { network.push('socket'); throw new Error('network blocked'); };

const [VAULT, OTHER_VAULT] = Object.keys(VAULTS);
// Written out by hand, independently of the code that checks it.
const CALLDATA = '0x00f714ce'
  + '0000000000000000000000000000000000000000000000000de0b6b3a7640000'
  + `000000000000000000000000${EXPECTED_ETH_ADDRESS.slice(2)}`;
const FIELDS = {
  type: 2, chainId: 1, nonce: 3, to: VAULT, value: 0n, data: CALLDATA, gasLimit: 54_112n,
  maxFeePerGas: parseUnits('8', 'gwei'), maxPriorityFeePerGas: parseUnits('1', 'gwei'),
};
const documentFor = (over) => {
  const tx = Transaction.from({ ...FIELDS, ...over });
  return { unsignedTransaction: tx.unsignedSerialized, signingHash: tx.unsignedHash };
};
const good = documentFor();
const ask = { vault: VAULT, amount: '1' };

const key = Wallet.createRandom().signingKey;
const signerAddress = new Wallet(key).address;
const signature = key.sign(good.signingHash);

const lv = (text) => [text.length, ...Buffer.from(text)];
const reply = (status, data = []) => Right(new ApduResponse({
  statusCode: Uint8Array.from(Buffer.from(status, 'hex')), data: Uint8Array.from(data),
}));

function fake({ flags = 1, status = '9000', address = EXPECTED_ETH_ADDRESS, sig = signature } = {}) {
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
            return reply('9000', [65, 4, ...new Array(64).fill(1), ...lv(address.slice(2))]);
          }
          if (hex.startsWith('e006')) return reply('9000', [flags, 1, 13, 0]);
          if (hex.startsWith('e004')) {
            if (status !== '9000') return reply(status);
            return reply('9000', [sig.yParity,
              ...Buffer.from(sig.r.slice(2) + sig.s.slice(2), 'hex')]);
          }
          return reply('6d00');
        },
      })),
      disconnect: async () => Right(undefined),
    };
  };
  return {
    factory,
    sent: () => apdus.length,
    signRequests: () => apdus.filter((a) => a.startsWith('e004')),
  };
}

const log = [];
const run = (f, over) => signWithdrawal({
  document: good, ...ask, transportFactory: f.factory, log: (line) => log.push(line), ms: 5000,
  expected: signerAddress, ...over,
});

test('signs exactly the approved bytes, once, and returns a broadcastable transaction', async () => {
  const f = fake();
  const result = await run(f);
  const body = `058000002c800003ff800000000000000000000000${good.unsignedTransaction.slice(2)}`;
  assert.deepEqual(f.signRequests(), [`e0040000${(body.length / 2).toString(16)}${body}`]);

  const signed = Transaction.from(result.signedTransaction);
  assert.equal(signed.from, signerAddress);
  assert.equal(signed.unsignedSerialized, good.unsignedTransaction);
  assert.equal(result.transactionHash, signed.hash);
  assert.equal(result.signingHash, good.signingHash);

  const output = log.join('\n');
  assert.match(output, /Selector   00F714CE/);
  assert.match(output, /Field 1    00:00:00:0DE0B6B3A7640000 /);
  assert.ok(output.includes(getAddress(VAULT)));
  assert.ok(!output.includes(signature.r.slice(2)));
});

test('rejects any altered or mismatched transaction before touching the Ledger', async () => {
  const other = `${CALLDATA.slice(0, -40)}${'22'.repeat(20)}`;
  const cases = [
    [documentFor({ chainId: 5 }), /Mainnet/],
    [documentFor({ to: OTHER_VAULT }), /vault you named/],
    [documentFor({ value: 1n }), /sends ETH/],
    [documentFor({ data: other }), /call is not/],
    [documentFor({ data: `${CALLDATA}00` }), /call is not/],
    [documentFor({ data: `0xa9059cbb${CALLDATA.slice(10)}` }), /call is not/],
    [documentFor({ accessList: [{ address: VAULT, storageKeys: [] }] }), /access list/],
    [documentFor({ gasLimit: 150_001n }), /gas limit/],
    [documentFor({ maxFeePerGas: parseUnits('21', 'gwei') }), /max fee/],
    [documentFor({ maxPriorityFeePerGas: parseUnits('3', 'gwei') }), /priority fee/],
    [{ ...good, signingHash: documentFor({ nonce: 4 }).signingHash }, /signingHash/],
    [{ ...good, unsignedTransaction: `${good.unsignedTransaction}00` }, /./],
    [{}, /unsignedTransaction/],
    [{ unsignedTransaction: Transaction.from({ ...FIELDS, signature }).serialized }, /./],
  ];
  for (const [document, message] of cases) {
    const f = fake();
    await assert.rejects(run(f, { document }), message);
    assert.equal(f.sent(), 0);
  }
  assert.throws(() => checkWithdrawal(good, { ...ask, amount: '2' }), /call is not/);
  assert.throws(() => checkWithdrawal(good, { ...ask, vault: OTHER_VAULT }), /vault you named/);
  assert.throws(() => checkWithdrawal(good, { ...ask, vault: `0x${'22'.repeat(20)}` }), /allowlisted/);
  assert.throws(() => checkWithdrawal(good, { ...ask, maxFeeGwei: '101' }), /Fee cap/);
});

test('never asks to sign with blind signing off or the wrong device address', async () => {
  const off = fake({ flags: 0 });
  await assert.rejects(run(off), /blind signing as disabled/);
  assert.deepEqual(off.signRequests(), []);

  const wrong = fake({ address: `0x${'22'.repeat(20)}` });
  await assert.rejects(run(wrong), /does not match/);
  assert.deepEqual(wrong.signRequests(), []);
});

test('returns nothing on refusal, bad parity or the wrong signer', async () => {
  await assert.rejects(run(fake({ status: '6985' })), /signing failed/);
  await assert.rejects(run(fake(), { expected: EXPECTED_ETH_ADDRESS }), /does not match/);
  assert.throws(() => attachSignature(good.unsignedTransaction, { v: 27, r: signature.r, s: signature.s }),
    /parity/);
});

test('signs an approve and a deposit, showing what the Ledger should display', async () => {
  const amountWord = '0000000000000000000000000000000000000000000000000de0b6b3a7640000';
  const word = (address) => `000000000000000000000000${address.slice(2).toLowerCase()}`;
  const cases = [
    ['approve', TOKEN, `0x095ea7b3${word(VAULT)}${amountWord}`, /Selector   095EA7B3/, /\(the vault\)/],
    ['deposit', VAULT, `0x6e553f65${amountWord}${word(EXPECTED_ETH_ADDRESS)}`, /Selector   6E553F65/, /\(your address\)/],
  ];
  for (const [action, to, data, selector, label] of cases) {
    const document = documentFor({ to, data });
    log.length = 0;
    const result = await run(fake({ sig: key.sign(document.signingHash) }), { document, action });
    assert.equal(Transaction.from(result.signedTransaction).data, data);
    assert.match(log.join('\n'), selector);
    assert.match(log.join('\n'), label);

    // Each action accepts only its own bytes.
    for (const other of ['withdraw', 'approve', 'deposit'].filter((a) => a !== action)) {
      assert.throws(() => checkWithdrawal(document, { ...ask, action: other }), /Rejected/);
    }
    assert.throws(() => checkWithdrawal(document, { ...ask, action, amount: '2' }), /Rejected/);
    assert.throws(() => checkWithdrawal(document, { ...ask, action, vault: OTHER_VAULT }), /Rejected/);
  }
  // An approval naming any other spender is refused.
  const stranger = documentFor({ to: TOKEN, data: `0x095ea7b3${word(`0x${'22'.repeat(20)}`)}${amountWord}` });
  assert.throws(() => checkWithdrawal(stranger, { ...ask, action: 'approve' }), /call is not approve/);
  assert.throws(() => checkWithdrawal(good, { ...ask, action: 'sweep' }), /Action must be/);
});

test('no network access was attempted', () => assert.deepEqual(network, []));
