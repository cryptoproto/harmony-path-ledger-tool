import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHARSET, polymod, expandHrp, decodeHarmonyAddress, parseEthAddress, toEthHex } from '../src/harmony-address.mjs';
import { HARMONY_ADDRESS, EXPECTED_ETH_ADDRESS } from './fixtures/my-config.mjs';

// Test-only encoder: builds inputs with a *valid* checksum that must still be rejected.
function encode(hrp, words, constant = 1) {
  const mod = polymod([...expandHrp(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ constant;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}
// A 20-byte payload is exactly 32 five-bit words.
const words = [...HARMONY_ADDRESS.slice(4, -6)].map((c) => CHARSET.indexOf(c));

test('configured addresses are the same 20 bytes', () => {
  const decoded = decodeHarmonyAddress(HARMONY_ADDRESS);
  assert.equal(decoded.length, 20);
  assert.deepEqual(decoded, parseEthAddress(EXPECTED_ETH_ADDRESS));
  assert.equal(toEthHex(decoded), EXPECTED_ETH_ADDRESS);
});

test('all-uppercase form is accepted', () => {
  assert.equal(toEthHex(decodeHarmonyAddress(HARMONY_ADDRESS.toUpperCase())), EXPECTED_ETH_ADDRESS);
});

test('test encoder reproduces the real address', () => {
  assert.equal(encode('one', words), HARMONY_ADDRESS);
});

test('every single-character substitution is rejected', () => {
  for (let i = 4; i < HARMONY_ADDRESS.length; i++) {
    for (const c of CHARSET.replace(HARMONY_ADDRESS[i], '')) {
      const altered = HARMONY_ADDRESS.slice(0, i) + c + HARMONY_ADDRESS.slice(i + 1);
      assert.throws(() => decodeHarmonyAddress(altered), /checksum/, altered);
    }
  }
});

const invalid = [
  ['empty string', '', /Invalid characters/],
  ['non-string', undefined, /must be a string/],
  ['hex instead of Bech32', EXPECTED_ETH_ADDRESS, /Prefix/],
  ['leading space', ` ${HARMONY_ADDRESS}`, /Invalid characters/],
  ['trailing newline', `${HARMONY_ADDRESS}\n`, /Invalid characters/],
  ['mixed case', `O${HARMONY_ADDRESS.slice(1)}`, /Mixed case/],
  ['truncated', HARMONY_ADDRESS.slice(0, -1), /checksum/],
  ['character outside charset', `${HARMONY_ADDRESS.slice(0, -1)}b`, /Invalid Bech32 character/],
  ['over 90 characters', `one1${'q'.repeat(90)}`, /too long/],
  ['wrong prefix', encode('two', words), /Prefix/],
  ['Bech32m checksum', encode('one', words, 0x2bc830a3), /checksum/],
  ['19-byte payload', encode('one', [...words.slice(0, 30), 0]), /got 19/],
  ['21-byte payload', encode('one', [...words, 0, 0]), /got 21/],
  ['non-zero padding', encode('one', [...words, 1]), /padding/],
  ['excess padding', encode('one', [...words, 0]), /padding/],
];
for (const [name, input, error] of invalid) {
  test(`rejects ${name}`, () => assert.throws(() => decodeHarmonyAddress(input), error));
}

test('rejects malformed Ethereum addresses', () => {
  for (const bad of ['', EXPECTED_ETH_ADDRESS.slice(2), EXPECTED_ETH_ADDRESS.slice(0, -1),
    `${EXPECTED_ETH_ADDRESS}0`, `${EXPECTED_ETH_ADDRESS.slice(0, -1)}g`]) {
    assert.throws(() => parseEthAddress(bad), /Malformed/);
  }
});

test('script reports PASS and exits zero', () => {
  const script = fileURLToPath(new URL('../src/verify-address.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script], { encoding: 'utf8' });
  assert.match(output, /Verification:\s+PASS/);
});
