// Confirm the Harmony and Ethereum addresses are the same 20 bytes.
// Offline; takes no arguments. Exits non-zero on any failure.
import { decodeHarmonyAddress, parseEthAddress, toEthHex } from './harmony-address.mjs';
import { HARMONY_ADDRESS, EXPECTED_ETH_ADDRESS } from '../private/my-config.mjs';

const decoded = decodeHarmonyAddress(HARMONY_ADDRESS);
const match = Buffer.from(decoded).equals(Buffer.from(parseEthAddress(EXPECTED_ETH_ADDRESS)));

console.log(`Harmony address:  ${HARMONY_ADDRESS}`);
console.log(`Decoded address:  ${toEthHex(decoded)}`);
console.log(`Expected address: ${EXPECTED_ETH_ADDRESS}`);
console.log(`Verification:     ${match ? 'PASS' : 'FAIL'}`);
process.exitCode = match ? 0 : 1;
