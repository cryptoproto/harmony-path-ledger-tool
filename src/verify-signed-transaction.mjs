// Independently verify a signed withdraw, approve, deposit or transfer before broadcast.
// No Ledger, no network, no writing, no broadcasting. Shares no checking code with the earlier
// stages. Both files are untrusted: only their bytes and hashes are read, the bytes must be the
// action named on the command line, and the signature must be the wallet's over exactly the
// retained approved payload.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  Transaction, dataSlice, formatEther, formatUnits, getAddress, id, keccak256, parseUnits,
  recoverAddress, toBeHex, zeroPadValue,
} from 'ethers';
import { EXPECTED_ETH_ADDRESS, TRANSFER_RECIPIENT, VAULTS } from '../private/my-config.mjs';
import { TOKEN } from './read-vaults.mjs';

export const SIGNED_FILE = 'signed-transaction.json';
export const APPROVED_FILE = 'unsigned-transaction.json';

const SIGNATURES = {
  withdraw: 'withdraw(uint256,address)',
  approve: 'approve(address,uint256)',
  deposit: 'deposit(uint256,address)',
  transfer: 'transfer(address,uint256)',
};
const MAX_GAS_LIMIT = 150_000n;
const MAX_PRIORITY_FEE = parseUnits('2', 'gwei');
const FEE_CEILING = parseUnits('100', 'gwei');

const must = (ok, what) => { if (!ok) throw new Error(`Rejected: ${what}`); };

/** Lowercase hex of a canonically encoded EIP-1559 transaction, decoded. */
function decode(bytes, name) {
  must(typeof bytes === 'string' && /^0x02(?:[0-9a-f]{2}){1,500}$/.test(bytes),
    `${name} is not lowercase hex of a type 2 transaction`);
  const tx = Transaction.from(bytes);
  must((tx.signature ? tx.serialized : tx.unsignedSerialized) === bytes, `${name} is not canonically encoded`);
  return tx;
}

/**
 * Returns the decoded signed transaction, or throws. `signed` is the signed document, `approved`
 * the unsigned document retained from preparation.
 */
export function verifySigned({
  signed, approved, vault, amount, maxFeeGwei = '20', expected = EXPECTED_ETH_ADDRESS, action = 'withdraw',
  recipient = TRANSFER_RECIPIENT,
}) {
  must(Object.hasOwn(SIGNATURES, action), 'action must be withdraw, approve, deposit or transfer');
  const moving = action === 'transfer';
  let to;
  if (moving) {
    must(vault === undefined, 'a transfer takes no vault');
    must(Boolean(recipient), 'TRANSFER_RECIPIENT is not set in private/my-config.mjs');
    to = getAddress(recipient);
    must(to === recipient, 'TRANSFER_RECIPIENT is not in checksummed form');
    must(to !== TOKEN && !Object.hasOwn(VAULTS, to) && BigInt(to) !== 0n
      && to.toLowerCase() !== EXPECTED_ETH_ADDRESS.toLowerCase(), 'TRANSFER_RECIPIENT is not an acceptable destination');
  } else {
    to = getAddress(vault);
    must(Object.hasOwn(VAULTS, to), `${to} is not an allowlisted vault`);
  }
  const addressFirst = moving || action === 'approve';
  must(/^\d+(\.\d{1,18})?$/.test(amount ?? ''), 'amount must be a plain decimal number of ONE');
  const units = parseUnits(amount, 18);
  must(units > 0n, 'amount must be greater than zero');
  const maxFee = parseUnits(maxFeeGwei, 'gwei');
  must(maxFee > 0n && maxFee <= FEE_CEILING, 'fee cap must be above 0 and at most 100 gwei');

  const payload = decode(approved?.unsignedTransaction, 'the approved payload');
  must(payload.signature === null, 'the approved payload is already signed');
  const tx = decode(signed?.signedTransaction, 'signedTransaction');
  must(tx.signature !== null, 'signedTransaction has no signature');

  // The signature, recovered over the APPROVED bytes, not over whatever the signed file claims.
  const signer = recoverAddress(keccak256(approved.unsignedTransaction), tx.signature);
  must(tx.unsignedSerialized === approved.unsignedTransaction, 'signed payload differs from the approved one');
  must(signer.toLowerCase() === expected.toLowerCase(), `signer ${signer} is not your wallet`);

  must(tx.chainId === 1n, 'chain is not Ethereum Mainnet');
  if (addressFirst) must(tx.to === TOKEN, 'destination is not the ONE token');
  else must(tx.to === to, 'destination is not the vault you named');
  must(tx.value === 0n, 'it sends ETH');
  must(tx.data.length === 2 + 2 * 68 && dataSlice(tx.data, 0, 4) === id(SIGNATURES[action]).slice(0, 10),
    `call is not ${action}`);
  const [first, second] = [dataSlice(tx.data, 4, 36), dataSlice(tx.data, 36)];
  if (addressFirst) {
    must(first === zeroPadValue(to, 32), moving ? 'recipient is not TRANSFER_RECIPIENT' : 'spender is not the vault you named');
    must(second === toBeHex(units, 32), `amount is not ${amount} ONE`);
  } else {
    must(first === toBeHex(units, 32), `amount is not ${amount} ONE`);
    must(second === zeroPadValue(EXPECTED_ETH_ADDRESS, 32), 'recipient is not your wallet');
  }
  must(tx.accessList.length === 0, 'it has an access list');
  must(tx.gasLimit >= 21_000n && tx.gasLimit <= MAX_GAS_LIMIT, 'gas limit is out of range');
  must(tx.maxFeePerGas <= maxFee, `max fee exceeds ${maxFeeGwei} gwei`);
  must(tx.maxPriorityFeePerGas <= tx.maxFeePerGas && tx.maxPriorityFeePerGas <= MAX_PRIORITY_FEE,
    'priority fee is out of range');

  must(approved.signingHash === payload.unsignedHash, 'approved signingHash does not match its bytes');
  must(signed.signingHash === payload.unsignedHash, 'signingHash does not match the approved payload');
  must(signed.transactionHash === keccak256(signed.signedTransaction), 'transactionHash does not match the bytes');
  must(signed.unsignedTransaction === approved.unsignedTransaction,
    'unsignedTransaction in the signed file differs from the approved one');
  return tx;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        vault: { type: 'string' }, amount: { type: 'string' }, 'max-fee-gwei': { type: 'string' },
        signed: { type: 'string', default: SIGNED_FILE }, approved: { type: 'string', default: APPROVED_FILE },
        action: { type: 'string', default: 'withdraw' },
      },
    });
    if ((!values.vault && values.action !== 'transfer') || !values.amount) {
      throw new Error('Usage: verify-signed-transaction.mjs --vault 0x... --amount <ONE> '
        + `[--action withdraw|approve|deposit] [--max-fee-gwei 20] [--signed ${SIGNED_FILE}] [--approved ${APPROVED_FILE}]; a transfer takes no --vault`);
    }
    const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
    const tx = verifySigned({
      signed: read(values.signed), approved: read(values.approved),
      vault: values.vault, amount: values.amount, maxFeeGwei: values['max-fee-gwei'], action: values.action,
    });
    console.log(`Signer:           ${tx.from} (your wallet)`);
    console.log(`Chain ID:         ${tx.chainId}`);
    console.log(`Nonce:            ${tx.nonce}`);
    const approving = values.action === 'approve';
    const moving = values.action === 'transfer';
    const word = (from, to) => BigInt(dataSlice(tx.data, from, to));
    if (!moving) console.log(`Vault:            ${VAULTS[getAddress(values.vault)]}  ${getAddress(values.vault)}`);
    console.log(`To:               ${tx.to}${approving || moving ? ' (the ONE token)' : ''}`);
    console.log(`Value:            ${formatEther(tx.value)} ETH`);
    console.log(`Selector:         ${dataSlice(tx.data, 0, 4)} ${SIGNATURES[values.action]}`);
    console.log(`Amount:           ${formatUnits(approving || moving ? word(36) : word(4, 36), 18)} ONE`);
    const addressAt = approving || moving ? dataSlice(tx.data, 16, 36) : dataSlice(tx.data, 48);
    console.log(`${approving ? 'Spender:          ' : 'Recipient:        '}${getAddress(addressAt)}`);
    console.log(`Gas limit:        ${tx.gasLimit}`);
    console.log(`Max fee:          ${formatUnits(tx.maxFeePerGas, 'gwei')} gwei (tip ${formatUnits(tx.maxPriorityFeePerGas, 'gwei')})`);
    console.log(`Max cost:         ${formatEther(tx.gasLimit * tx.maxFeePerGas)} ETH`);
    console.log(`Signing hash:     ${tx.unsignedHash}`);
    console.log(`Transaction hash: ${tx.hash}`);
    console.log('Verification:     PASS (nothing broadcast)');
  } catch (error) {
    console.error(`Verification:     FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
