// Harmony "one1..." address decoding (Bech32, BIP-173). No dependencies, no I/O.

export const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

export function polymod(values) {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    GENERATOR.forEach((g, i) => { if ((top >>> i) & 1) chk ^= g; });
  }
  return chk;
}

export function expandHrp(hrp) {
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  return [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
}

/** Returns the 20 address bytes, or throws if anything at all is wrong. */
export function decodeHarmonyAddress(address) {
  if (typeof address !== 'string') throw new Error('Address must be a string');
  if (address.length > 90) throw new Error('Address is too long');
  // Printable ASCII only, checked before lowercasing so no Unicode folds into ASCII.
  if (!/^[\x21-\x7e]+$/.test(address)) throw new Error('Invalid characters');
  const lower = address.toLowerCase();
  if (address !== lower && address !== address.toUpperCase()) throw new Error('Mixed case');

  const separator = lower.lastIndexOf('1');
  if (lower.slice(0, separator) !== 'one' || separator !== 3) throw new Error('Prefix must be "one1"');

  const words = [...lower.slice(separator + 1)].map((c) => CHARSET.indexOf(c));
  if (words.includes(-1)) throw new Error('Invalid Bech32 character');
  // Constant 1 is Bech32. This deliberately rejects Bech32m.
  if (words.length < 6 || polymod([...expandHrp('one'), ...words]) !== 1) {
    throw new Error('Invalid Bech32 checksum');
  }

  // Regroup the 5-bit words (without the 6 checksum words) into bytes.
  let buffer = 0;
  let bits = 0;
  const bytes = [];
  for (const word of words.slice(0, -6)) {
    buffer = ((buffer << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  if (bits >= 5 || (buffer & ((1 << bits) - 1)) !== 0) throw new Error('Invalid padding');
  if (bytes.length !== 20) throw new Error(`Expected 20 bytes, got ${bytes.length}`);
  return Uint8Array.from(bytes);
}

export function parseEthAddress(address) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('Malformed Ethereum address');
  return Uint8Array.from(Buffer.from(address.slice(2), 'hex'));
}

export function toEthHex(bytes) {
  return `0x${Buffer.from(bytes).toString('hex')}`;
}
