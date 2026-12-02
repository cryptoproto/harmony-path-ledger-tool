// Prove the Ledger can sign an Ethereum transaction at the Harmony path.
// The transaction can never be included on Ethereum: its nonce is 2^64 - 1 (EIP-2681).
// Nothing is broadcast, saved or printed from the signature. No network, no arguments.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Signature, encodeRlp, getBytes, keccak256, recoverAddress, toBeArray } from 'ethers';
import { checkLedgerAddress, describeError, within } from './check-ledger-address.mjs';
import { EXPECTED_ETH_ADDRESS, DERIVATION_PATH } from '../private/my-config.mjs';

const require = createRequire(import.meta.url);
const { CommandResultStatus } = require('@ledgerhq/device-management-kit');
// One device command only. The signer kit's signTransaction() is not used: it looks up
// metadata and can fall back to blind signing.
const { SignTransactionCommand } = require(
  '@ledgerhq/device-signer-kit-ethereum/internal/app-binder/command/SignTransactionCommand.js');

const CHAIN_ID = 1n;
// Legacy EIP-155 signing payload: [nonce, gasPrice, gasLimit, to, value, data, chainId, 0, 0].
// BigInt throughout: the nonce does not fit in a JavaScript Number.
export const UNSIGNED_TRANSACTION = encodeRlp([
  toBeArray(2n ** 64n - 1n), // nonce
  toBeArray(0n),             // gas price
  toBeArray(21_000n),        // gas limit
  EXPECTED_ETH_ADDRESS,      // recipient: the wallet itself
  toBeArray(0n),             // value
  '0x',                      // calldata
  toBeArray(CHAIN_ID),
  '0x',
  '0x',
]);

/** Path (count, then big-endian indexes) followed by the transaction. Must fit in one APDU. */
export function signingData(transaction = UNSIGNED_TRANSACTION) {
  const indexes = DERIVATION_PATH.split('/').map(
    (part) => (parseInt(part, 10) + (part.endsWith("'") ? 0x80000000 : 0)) >>> 0);
  const path = Buffer.alloc(1 + 4 * indexes.length);
  path.writeUInt8(indexes.length, 0);
  indexes.forEach((index, i) => path.writeUInt32BE(index, 1 + 4 * i));
  const data = Uint8Array.from([...path, ...getBytes(transaction)]);
  if (data.length > 255) throw new Error('Transaction is too long for one command');
  return data;
}

/** Throws unless the signature is bound to chain 1 and recovers to `expected`. */
export function verifySignature({ v, r, s }, expected = EXPECTED_ETH_ADDRESS) {
  const parity = BigInt(v) - (CHAIN_ID * 2n + 35n);
  if (parity !== 0n && parity !== 1n) throw new Error(`Signature is not bound to chain 1 (v=${v})`);
  const signature = Signature.from({ r, s, v: 27 + Number(parity) });
  const signer = recoverAddress(keccak256(UNSIGNED_TRANSACTION), signature);
  if (signer.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`Recovered signer ${signer} does not match the expected address`);
  }
  return signer;
}

/** Verifies the device address, then signs the fixed test transaction and checks the result. */
export async function testLedgerSigning({
  transportFactory, log = console.log, ms = 120_000, expected = EXPECTED_ETH_ADDRESS,
}) {
  let signer;
  await checkLedgerAddress({
    transportFactory,
    log,
    ms,
    afterVerified: async ({ dmk, sessionId }) => {
      log('');
      log('Signing a test transaction that can never be executed:');
      log(`  Chain ID 1, nonce 2^64-1, gas price 0, gas limit 21000`);
      log(`  To ${EXPECTED_ETH_ADDRESS}, value 0, no calldata`);
      log(`  Signing hash ${keccak256(UNSIGNED_TRANSACTION)}`);
      log('Review it on the Ledger, then approve or reject it there.');
      log('If the Ledger asks for blind signing, reject. Do not enable it.');

      const result = await within(
        dmk.sendCommand({
          sessionId,
          command: new SignTransactionCommand({
            serializedTransaction: signingData(), isFirstChunk: true,
          }),
        }),
        ms, 'signing',
      );
      if (result.status !== CommandResultStatus.Success) {
        throw new Error(`Signing failed: ${describeError(result.error)}`);
      }
      const signature = result.data.extract();
      if (!signature) throw new Error('The Ledger returned no signature');
      signer = verifySignature(signature, expected);
      log(`Recovered signer: ${signer}`);
    },
  });
  return signer;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code = 1;
  try {
    const { nodeHidTransportFactory } = require('@ledgerhq/device-transport-kit-node-hid');
    await testLedgerSigning({ transportFactory: nodeHidTransportFactory });
    console.log('Signing test:     PASS (signature discarded, nothing broadcast)');
    code = 0;
  } catch (error) {
    console.error(`Signing test:     FAIL: ${describeError(error)}`);
  }
  // The USB hotplug listeners would otherwise keep Node running.
  process.exit(code);
}
