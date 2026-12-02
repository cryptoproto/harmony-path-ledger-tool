// Signs with throwaway random keys. No Ledger, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transaction, Wallet, concat, decodeRlp, encodeRlp, keccak256, parseUnits, toBeHex } from 'ethers';
import { verifySigned } from '../src/verify-signed-transaction.mjs';
import { EXPECTED_ETH_ADDRESS, VAULTS } from './fixtures/my-config.mjs';

const [VAULT, OTHER_VAULT] = Object.keys(VAULTS);
// Written out by hand, independently of the code that checks it.
const CALLDATA = '0x00f714ce'
  + '0000000000000000000000000000000000000000000000000de0b6b3a7640000'
  + `000000000000000000000000${EXPECTED_ETH_ADDRESS.slice(2)}`;
const FIELDS = {
  type: 2, chainId: 1, nonce: 3, to: VAULT, value: 0n, data: CALLDATA, gasLimit: 54_112n,
  maxFeePerGas: parseUnits('8', 'gwei'), maxPriorityFeePerGas: parseUnits('1', 'gwei'),
};
const wallet = Wallet.createRandom();

/** A matching pair of documents, signed by `signer`. */
function pair(over, signer = wallet) {
  const tx = Transaction.from({ ...FIELDS, ...over });
  const approved = { unsignedTransaction: tx.unsignedSerialized, signingHash: tx.unsignedHash };
  tx.signature = signer.signingKey.sign(tx.unsignedHash);
  const signed = { ...approved, signedTransaction: tx.serialized, transactionHash: tx.hash };
  return { approved, signed };
}
const good = pair();
const check = (over) => verifySigned({
  ...good, vault: VAULT, amount: '1', expected: wallet.address, ...over,
});
const withBytes = (signedTransaction) => ({
  ...good.signed, signedTransaction, transactionHash: keccak256(signedTransaction),
});

test('accepts the approved withdrawal signed by the wallet', () => {
  const tx = check();
  assert.equal(tx.from, wallet.address);
  assert.equal(tx.hash, good.signed.transactionHash);
});

test('rejects a policy violation even when approved and signed agree', () => {
  const cases = [
    [{ chainId: 5 }, /Mainnet/],
    [{ to: OTHER_VAULT }, /vault you named/],
    [{ value: 1n }, /sends ETH/],
    [{ data: `0xa9059cbb${CALLDATA.slice(10)}` }, /not withdraw/],
    [{ data: `${CALLDATA}00` }, /not withdraw/],
    [{ data: `${CALLDATA.slice(0, -40)}${'22'.repeat(20)}` }, /recipient/],
    [{ accessList: [{ address: VAULT, storageKeys: [] }] }, /access list/],
    [{ gasLimit: 150_001n }, /gas limit/],
    [{ maxFeePerGas: parseUnits('21', 'gwei') }, /max fee/],
    [{ maxPriorityFeePerGas: parseUnits('3', 'gwei') }, /priority fee/],
  ];
  for (const [over, message] of cases) assert.throws(() => check(pair(over)), message);
  assert.throws(() => check({ amount: '2' }), /amount is not/);
  assert.throws(() => check({ vault: OTHER_VAULT }), /vault you named/);
  assert.throws(() => check({ vault: `0x${'22'.repeat(20)}` }), /allowlisted/);
  assert.throws(() => check({ maxFeeGwei: '101' }), /fee cap/);
});

test('rejects anything that differs from the retained approved payload', () => {
  for (const over of [{ nonce: 4 }, { gasLimit: 54_113n }, { maxFeePerGas: parseUnits('9', 'gwei') }]) {
    assert.throws(() => check({ signed: pair(over).signed }), /differs from the approved/);
  }
});

test('rejects another signer, including the default of the real wallet', () => {
  assert.throws(() => check({ signed: pair({}, Wallet.createRandom()).signed }), /not your wallet/);
  assert.throws(() => check({ expected: undefined }), /not your wallet/);
});

test('rejects every single-byte alteration of the signed bytes', () => {
  const bytes = good.signed.signedTransaction;
  for (let i = 2; i < bytes.length; i += 2) {
    const flipped = toBeHex(parseInt(bytes.slice(i, i + 2), 16) ^ 1, 1).slice(2);
    const altered = bytes.slice(0, i) + flipped + bytes.slice(i + 2);
    assert.throws(() => check({ signed: withBytes(altered) }), undefined, `byte ${(i - 2) / 2}`);
  }
  assert.throws(() => check({ signed: withBytes(`${bytes}00`) }));
  assert.throws(() => check({ signed: withBytes(good.approved.unsignedTransaction) }), /no signature/);
});

test('rejects the high-s twin of a valid signature', () => {
  const fields = decodeRlp(`0x${good.signed.signedTransaction.slice(4)}`);
  const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const parity = BigInt(fields[9] === '0x' ? 0 : fields[9]);
  fields[9] = parity === 0n ? '0x01' : '0x';
  fields[11] = toBeHex(order - BigInt(fields[11]));
  assert.throws(() => check({ signed: withBytes(concat(['0x02', encodeRlp(fields)])) }));
});

test('rejects inconsistent hashes and payload copies in either file', () => {
  const other = pair({ nonce: 4 });
  for (const field of ['signingHash', 'transactionHash', 'unsignedTransaction', 'signedTransaction']) {
    assert.throws(() => check({ signed: { ...good.signed, [field]: other.signed[field] } }), undefined, field);
    assert.throws(() => check({ signed: { ...good.signed, [field]: undefined } }), undefined, field);
  }
  assert.throws(() => check({ approved: { ...good.approved, signingHash: other.approved.signingHash } }),
    /approved signingHash/);
  assert.throws(() => check({ approved: good.signed.signedTransaction }), /approved payload/);
});

test('the script fails with a non-zero exit for a signer other than the wallet', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, 'signed-transaction.json'), JSON.stringify(good.signed));
  writeFileSync(join(dir, 'unsigned-transaction.json'), JSON.stringify(good.approved));
  const script = fileURLToPath(new URL('../src/verify-signed-transaction.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--vault', VAULT, '--amount', '1'],
    { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL: .*not your wallet/);
  assert.doesNotMatch(result.stdout, /PASS/);
});
