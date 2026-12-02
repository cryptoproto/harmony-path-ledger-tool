// Sign ONE prepared withdraw, approve, deposit or transfer on the Ledger. No network, no broadcasting.
// The input file is untrusted: only its bytes are used, and they must be exactly the action
// named on the command line. Eth Recovery signs this call only with blind signing enabled, which is
// the user's own decision: this tool never enables or recommends it.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  Signature, Transaction, concat, formatEther, formatUnits, getAddress, parseUnits, toBeHex, zeroPadValue,
} from 'ethers';
import { checkLedgerAddress, describeError, within } from './check-ledger-address.mjs';
import { signingData } from './test-ledger-signing.mjs';
import { screenParameter } from './test-ledger-withdraw.mjs';
import { parseAmount } from './prepare-withdrawal.mjs';
import { TOKEN } from './read-vaults.mjs';
import { EXPECTED_ETH_ADDRESS, TRANSFER_RECIPIENT, VAULTS } from '../private/my-config.mjs';

const require = createRequire(import.meta.url);
const { CommandResultStatus } = require('@ledgerhq/device-management-kit');
// Single device commands only (internal modules). The signer kit's signTransaction() is not used.
const commands = '@ledgerhq/device-signer-kit-ethereum/internal/app-binder/command';
const { SignTransactionCommand } = require(`${commands}/SignTransactionCommand.js`);
const { GetAppConfiguration } = require(`${commands}/GetAppConfigurationCommand.js`);

export const INPUT_FILE = 'unsigned-transaction.json';
export const OUTPUT_FILE = 'signed-transaction.json';

// Local policy, deliberately not shared with the preparation step.
const SELECTORS = {
  withdraw: '0x00f714ce', // withdraw(uint256,address)
  approve: '0x095ea7b3', // approve(address,uint256)
  deposit: '0x6e553f65', // deposit(uint256,address)
  transfer: '0xa9059cbb', // transfer(address,uint256)
};
const MAX_GAS_LIMIT = 150_000n;
const MAX_PRIORITY_FEE = parseUnits('2', 'gwei');
const FEE_CEILING = parseUnits('100', 'gwei');

/**
 * Throws unless `document` holds exactly the unsigned `action` for `amount` ONE and `vault`, with
 * the expected wallet as recipient (a transfer instead goes to the configured address), within the
 * fee policy. Nothing in the document is believed beyond its bytes.
 */
export function checkWithdrawal(document, {
  vault, amount, maxFeeGwei = '20', action = 'withdraw', recipient = TRANSFER_RECIPIENT,
}) {
  if (!Object.hasOwn(SELECTORS, action)) throw new Error('Action must be withdraw, approve, deposit or transfer');
  const moving = action === 'transfer';
  if (moving) {
    if (vault !== undefined) throw new Error('A transfer takes no vault');
    if (!recipient) throw new Error('Set TRANSFER_RECIPIENT in private/my-config.mjs first');
    if (getAddress(recipient) !== recipient || recipient === TOKEN || Object.hasOwn(VAULTS, recipient)
      || BigInt(recipient) === 0n || recipient.toLowerCase() === EXPECTED_ETH_ADDRESS.toLowerCase()) {
      throw new Error('TRANSFER_RECIPIENT is not an acceptable destination');
    }
  }
  const to = moving ? recipient : getAddress(vault);
  if (!moving && !Object.hasOwn(VAULTS, to)) throw new Error(`${to} is not an allowlisted vault`);
  const addressFirst = moving || action === 'approve';
  const units = parseAmount(amount);
  const maxFee = parseUnits(maxFeeGwei, 'gwei');
  if (maxFee <= 0n || maxFee > FEE_CEILING) throw new Error('Fee cap must be above 0 and at most 100 gwei');

  const bytes = document?.unsignedTransaction;
  if (typeof bytes !== 'string' || !/^0x02(?:[0-9a-f]{2}){1,500}$/.test(bytes)) {
    throw new Error('unsignedTransaction must be lowercase hex of a type 2 transaction');
  }
  const tx = Transaction.from(bytes);
  const words = addressFirst
    ? [zeroPadValue(to, 32), toBeHex(units, 32)]
    : [toBeHex(units, 32), zeroPadValue(EXPECTED_ETH_ADDRESS, 32)];
  const data = concat([SELECTORS[action], ...words]);

  const must = (ok, what) => { if (!ok) throw new Error(`Rejected: ${what}`); };
  must(tx.signature === null, 'already signed');
  must(tx.type === 2 && tx.unsignedSerialized === bytes, 'not a canonical EIP-1559 transaction');
  must(tx.chainId === 1n, 'chain is not Ethereum Mainnet');
  if (addressFirst) must(tx.to === TOKEN, 'destination is not the ONE token');
  else must(tx.to === to, 'destination is not the vault you named');
  must(tx.value === 0n, 'it sends ETH');
  must(tx.data === data, `call is not ${action} of ${amount} ONE with the expected ${
    { approve: 'spender', transfer: 'recipient' }[action] ?? 'wallet'}`);
  must(tx.accessList.length === 0, 'it has an access list');
  must(tx.gasLimit >= 21_000n && tx.gasLimit <= MAX_GAS_LIMIT, 'gas limit is out of range');
  must(tx.maxFeePerGas <= maxFee, `max fee exceeds ${maxFeeGwei} gwei`);
  must(tx.maxPriorityFeePerGas <= tx.maxFeePerGas && tx.maxPriorityFeePerGas <= MAX_PRIORITY_FEE,
    'priority fee is out of range');
  must(document.signingHash === tx.unsignedHash, 'signingHash does not match the bytes');
  return tx;
}

/** The signed transaction, only if the signature over exactly `unsigned` recovers to `expected`. */
export function attachSignature(unsigned, { v, r, s }, expected = EXPECTED_ETH_ADDRESS) {
  if (v !== 0 && v !== 1) throw new Error(`Unexpected parity for a typed transaction (v=${v})`);
  const tx = Transaction.from(unsigned);
  tx.signature = Signature.from({ r, s, v: 27 + v });
  // Decode the result afresh: this is what would be broadcast.
  const signed = Transaction.from(tx.serialized);
  if (signed.from.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`Recovered signer ${signed.from} does not match the expected address`);
  }
  if (signed.unsignedSerialized !== unsigned) throw new Error('Signed bytes differ from the approved ones');
  return signed;
}

/** Validates everything, then has the Ledger sign once. Returns the document to save. */
export async function signWithdrawal({
  document, vault, amount, maxFeeGwei, action = 'withdraw', transportFactory, log = console.log, ms = 600_000,
  expected = EXPECTED_ETH_ADDRESS, recipient = TRANSFER_RECIPIENT,
}) {
  // Before touching the Ledger.
  const tx = checkWithdrawal(document, { vault, amount, maxFeeGwei, action, recipient });
  const target = action === 'transfer' ? recipient : getAddress(vault);
  const unsigned = tx.unsignedSerialized;
  const payload = signingData(unsigned); // throws if too long for one command
  let signed;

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

      const { blindSigningEnabled } = await send(new GetAppConfiguration(), 'reading app settings');
      if (!blindSigningEnabled) throw new Error('The app reports blind signing as disabled; nothing was signed');

      log('');
      log(`THIS IS A REAL ${action === 'withdraw' ? 'WITHDRAWAL' : action.toUpperCase()}. The signed file can be broadcast by anyone who has it.`);
      log(action === 'transfer' ? `  To address   ${target}` : `  Vault        ${VAULTS[target]}  ${target}`);
      const one = formatUnits(parseAmount(amount), 18);
      const wallet = getAddress(EXPECTED_ETH_ADDRESS);
      log({
        withdraw: `  Withdraw     ${one} ONE to ${wallet}`,
        approve: `  Approve      the vault may take exactly ${one} ONE`,
        deposit: `  Deposit      ${one} ONE, credited to ${wallet}`,
        transfer: `  Transfer     ${one} ONE out of your wallet to that address`,
      }[action]);
      log(`  Chain ID 1, nonce ${tx.nonce}, gas limit ${tx.gasLimit}`);
      log(`  Max fee      ${formatUnits(tx.maxFeePerGas, 'gwei')} gwei (tip ${formatUnits(tx.maxPriorityFeePerGas, 'gwei')})`);
      log(`  Signing hash ${tx.unsignedHash}`);
      log('');
      log('With "Debug contracts" on, the Ledger should show (letter case aside):');
      log(`  Selector   ${tx.data.slice(2, 10).toUpperCase()}`);
      const labels = {
        withdraw: ['amount', 'your address'], approve: ['the vault', 'amount'], deposit: ['amount', 'your address'],
        transfer: ['the new address', 'amount'],
      }[action];
      log(`  Field 1    ${screenParameter(tx.data.slice(10, 74))}   (${labels[0]})`);
      log(`  Field 2    ${screenParameter(tx.data.slice(74))}   (${labels[1]})`);
      log(`  then From your wallet, Amount ETH 0, To ${tx.to},`);
      log(`  Max Fees about ETH ${formatEther(tx.gasLimit * tx.maxFeePerGas)} (the device may round)`);
      log('Addresses may be shortened with "...". Compare every character that is shown.');
      if (action === 'approve') log(`"To" is the ONE token here, not the vault; the vault is Field 1.`);
      if (action === 'transfer') log(`"To" is the ONE token here, not the new address; the new address is Field 1.`);
      log('REJECT if anything is different, or if the selector and both fields do not appear.');

      const signature = (await send(new SignTransactionCommand({
        serializedTransaction: payload, isFirstChunk: true,
      }), 'signing')).extract();
      if (!signature) throw new Error('The Ledger returned no signature');
      signed = attachSignature(unsigned, signature, expected);
      log(`Recovered signer: ${signed.from}`);
    },
  });

  return {
    signedTransaction: signed.serialized,
    transactionHash: signed.hash,
    signingHash: signed.unsignedHash,
    unsignedTransaction: unsigned,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code = 1;
  let ledgerUsed = false;
  try {
    const { values } = parseArgs({
      options: {
        vault: { type: 'string' }, amount: { type: 'string' },
        'max-fee-gwei': { type: 'string' }, 'blind-signing': { type: 'boolean' },
        action: { type: 'string', default: 'withdraw' },
      },
    });
    if ((!values.vault && values.action !== 'transfer') || !values.amount || !values['blind-signing']) {
      throw new Error('Usage: sign-withdrawal-offline.mjs --vault 0x... --amount <ONE> --blind-signing '
        + '[--action withdraw|approve|deposit] [--max-fee-gwei 20]; a transfer takes no --vault');
    }
    // Checked first so that an approved signature is never thrown away.
    if (existsSync(OUTPUT_FILE)) throw new Error(`${OUTPUT_FILE} already exists`);
    const document = JSON.parse(readFileSync(INPUT_FILE, 'utf8'));
    const options = {
      vault: values.vault, amount: values.amount, maxFeeGwei: values['max-fee-gwei'], action: values.action,
    };
    checkWithdrawal(document, options);
    const { nodeHidTransportFactory } = require('@ledgerhq/device-transport-kit-node-hid');
    ledgerUsed = true;
    const result = await signWithdrawal({ document, ...options, transportFactory: nodeHidTransportFactory });
    writeFileSync(OUTPUT_FILE, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`Transaction hash: ${result.transactionHash}`);
    console.log(`Saved:            ${OUTPUT_FILE} (signed, NOT broadcast)`);
    console.log('Signing:          PASS');
    code = 0;
  } catch (error) {
    console.error(`Signing:          FAIL: ${describeError(error)}`);
  }
  if (ledgerUsed) console.log('Now turn blind signing and "Debug contracts" off on the Ledger.');
  // The USB hotplug listeners would otherwise keep Node running.
  process.exit(code);
}
