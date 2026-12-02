// Can Eth Recovery sign the vault withdraw call, and what does it display?
// The transaction can never be included on Ethereum: its nonce is 2^64 - 1 (EIP-2681).
// Nothing is broadcast, saved or printed from the signature. No network.
// Default: blind signing must be off. With --blind-signing (the user's choice, never enabled or
// recommended by this tool) it must be on, to check what the "Debug contracts" setting displays.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Signature, concat, encodeRlp, keccak256, recoverAddress, toBeArray } from 'ethers';
import { checkLedgerAddress, describeError, within } from './check-ledger-address.mjs';
import { signingData } from './test-ledger-signing.mjs';
import { vaultAbi } from './prepare-withdrawal.mjs';
import { EXPECTED_ETH_ADDRESS, VAULTS, TEST_VAULT } from '../private/my-config.mjs';

const require = createRequire(import.meta.url);
const { CommandResultStatus } = require('@ledgerhq/device-management-kit');
// Single device commands only (internal modules). The signer kit's signTransaction() is not used.
const commands = '@ledgerhq/device-signer-kit-ethereum/internal/app-binder/command';
const { SignTransactionCommand } = require(`${commands}/SignTransactionCommand.js`);
const { GetAppConfiguration } = require(`${commands}/GetAppConfigurationCommand.js`);

export const VAULT = TEST_VAULT;
const DATA = vaultAbi.encodeFunctionData('withdraw', [10n ** 18n, EXPECTED_ETH_ADDRESS]); // 1 ONE
const GAS_LIMIT = 54_112n;

// EIP-1559: 0x02 || rlp([chainId, nonce, tip, maxFee, gasLimit, to, value, data, accessList]).
// Built by hand because the nonce does not fit in a JavaScript Number.
export const UNSIGNED_WITHDRAW = concat(['0x02', encodeRlp([
  toBeArray(1n),             // chain id
  toBeArray(2n ** 64n - 1n), // nonce
  toBeArray(0n),             // priority fee
  toBeArray(0n),             // max fee
  toBeArray(GAS_LIMIT),
  VAULT,
  toBeArray(0n),             // value
  DATA,
  [],                        // access list
])]);

/** Throws unless the signature over the test transaction recovers to `expected`. */
export function verifyWithdrawSignature({ v, r, s }, expected = EXPECTED_ETH_ADDRESS) {
  if (v !== 0 && v !== 1) throw new Error(`Unexpected parity for a typed transaction (v=${v})`);
  const signer = recoverAddress(keccak256(UNSIGNED_WITHDRAW), Signature.from({ r, s, v: 27 + v }));
  if (signer.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`Recovered signer ${signer} does not match the expected address`);
  }
  return signer;
}

/**
 * The text Eth Recovery's "Debug contracts" screens show for one 32-byte argument, from the app's
 * source: four 8-byte groups joined by ':', each without leading zero bytes ('00' if all zero).
 */
export function screenParameter(word) {
  return word.match(/.{16}/g).map((group) => group.replace(/^(00)+/, '') || '00').join(':').toUpperCase();
}

export async function testLedgerWithdraw({
  transportFactory, log = console.log, ms = 120_000, expected = EXPECTED_ETH_ADDRESS,
  blindSigning = false,
}) {
  let signer;
  await checkLedgerAddress({
    transportFactory,
    log,
    ms,
    afterVerified: async ({ dmk, sessionId }) => {
      const send = async (command, what) => {
        const result = await within(dmk.sendCommand({ sessionId, command }), ms, what);
        if (result.status !== CommandResultStatus.Success) {
          throw new Error(`${what} failed: ${describeError(result.error)}`);
        }
        return result.data;
      };

      // A signature made with blind signing enabled would prove nothing, so refuse to ask.
      const { blindSigningEnabled } = await send(new GetAppConfiguration(), 'reading app settings');
      if (blindSigningEnabled !== blindSigning) {
        throw new Error(blindSigning
          ? '--blind-signing was given, but the app reports blind signing as disabled'
          : 'Blind signing is enabled in the app. Disable it and run again');
      }
      log(`Blind signing:    ${blindSigning ? 'ENABLED' : 'disabled'} (as reported by the app)`);
      log('');
      log('Signing a test withdrawal that can never be executed:');
      log(`  Chain ID 1, nonce 2^64-1, fees 0, gas limit ${GAS_LIMIT}`);
      log(`  To vault ${VAULT} (${VAULTS[VAULT]}), value 0`);
      log(`  withdraw(1 ONE, ${EXPECTED_ETH_ADDRESS})`);
      log(`  Calldata     ${DATA}`);
      log(`  Signing hash ${keccak256(UNSIGNED_WITHDRAW)}`);
      if (blindSigning) {
        log('');
        log('With "Debug contracts" on, the Ledger should show (letter case aside):');
        log(`  Selector   ${DATA.slice(2, 10).toUpperCase()}`);
        log(`  Field 1    ${screenParameter(DATA.slice(10, 74))}   (amount)`);
        log(`  Field 2    ${screenParameter(DATA.slice(74))}   (your address)`);
        log(`  then Amount 0, Address ${VAULT}, Max Fees 0`);
        log('REJECT if any of these is missing or different. Reject, too, if the selector and');
        log('both fields do not appear: "Debug contracts" is then off or does not work.');
      } else {
        log('Note everything the Ledger shows. Approve or reject it there.');
        log('If the Ledger asks for blind signing, reject. Do not enable it.');
      }

      const signature = (await send(new SignTransactionCommand({
        serializedTransaction: signingData(UNSIGNED_WITHDRAW), isFirstChunk: true,
      }), 'signing')).extract();
      if (!signature) throw new Error('The Ledger returned no signature');
      signer = verifyWithdrawSignature(signature, expected);
      log(`Recovered signer: ${signer}`);
    },
  });
  return signer;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code = 1;
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && args[0] !== '--blind-signing')) {
      throw new Error('Usage: test-ledger-withdraw.mjs [--blind-signing]');
    }
    const blindSigning = args.length === 1;
    const { nodeHidTransportFactory } = require('@ledgerhq/device-transport-kit-node-hid');
    // Reading raw hexadecimal on the device takes time.
    await testLedgerWithdraw({
      transportFactory: nodeHidTransportFactory, blindSigning, ms: blindSigning ? 600_000 : 120_000,
    });
    console.log('Withdraw signing: PASS (signature discarded, nothing broadcast)');
    if (blindSigning) console.log('Now turn blind signing and "Debug contracts" off on the Ledger.');
    code = 0;
  } catch (error) {
    console.error(`Withdraw signing: FAIL: ${describeError(error)}`);
  }
  // The USB hotplug listeners would otherwise keep Node running.
  process.exit(code);
}
