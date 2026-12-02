// Build and simulate ONE unsigned transaction, and save it for offline signing: a vault
// withdrawal (default), the approve or deposit that puts ONE into a vault, or a transfer of ONE to
// the one address configured in private/my-config.mjs.
// No Ledger, no signing, no broadcasting. Needs ETH_RPC_URL (https), which is trusted to answer
// honestly and learns the wallet address, vault and amount.
import { realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  Interface, Transaction, formatEther, formatUnits, getAddress, keccak256, parseUnits,
} from 'ethers';
import { TOKEN, TOKEN_CODE_HASH, VAULT_CODE_HASH, abi, httpRpc } from './read-vaults.mjs';
import { EXPECTED_ETH_ADDRESS, TRANSFER_RECIPIENT, VAULTS } from '../private/my-config.mjs';

export const OUTPUT_FILE = 'unsigned-transaction.json';
const WALLET = getAddress(EXPECTED_ETH_ADDRESS);
export const vaultAbi = new Interface([
  'function withdraw(uint256 amount, address delegator)',
  'event Withdraw(address indexed caller, address indexed delegator, uint256 assets)',
  'function deposit(uint256 amount, address delegator)',
  'event Deposit(address indexed caller, address indexed delegator, uint256 assets)',
]);
export const tokenAbi = new Interface([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);

/** The only calls this stage can build. The recipient or spender is never a command-line input. */
const CALLS = {
  withdraw: (vault, amount) => [vault, vaultAbi.encodeFunctionData('withdraw', [amount, WALLET])],
  approve: (vault, amount) => [TOKEN, tokenAbi.encodeFunctionData('approve', [vault, amount])],
  deposit: (vault, amount) => [vault, vaultAbi.encodeFunctionData('deposit', [amount, WALLET])],
  transfer: (recipient, amount) => [TOKEN, tokenAbi.encodeFunctionData('transfer', [recipient, amount])],
};
export function buildCall(action, counterparty, amount) {
  if (!Object.hasOwn(CALLS, action)) throw new Error('Action must be withdraw, approve, deposit or transfer');
  const [to, data] = CALLS[action](counterparty, amount);
  return { to, data };
}

const gwei = (n) => parseUnits(n, 'gwei');
export const DEFAULT_MAX_FEE_GWEI = '20';
const MAX_FEE_CEILING = gwei('100'); // --max-fee-gwei cannot go above this
const MAX_PRIORITY_FEE = gwei('2');
const MAX_GAS_LIMIT = 150_000n;

const hex = (n) => `0x${n.toString(16)}`;
const min = (a, b) => (a < b ? a : b);

/** Decimal ONE (up to 18 places) to base units. Must be positive. */
export function parseAmount(text) {
  if (!/^\d+(\.\d{1,18})?$/.test(text ?? '')) throw new Error('Amount must be a plain decimal number of ONE');
  const amount = parseUnits(text, 18);
  if (amount <= 0n) throw new Error('Amount must be greater than zero');
  return amount;
}

/** The configured transfer destination, or throws. */
function checkRecipient(recipient) {
  if (!recipient) throw new Error('Set TRANSFER_RECIPIENT in private/my-config.mjs first');
  // Exact match with the checksummed form, so that a mistyped character is caught.
  if (getAddress(recipient) !== recipient) throw new Error('TRANSFER_RECIPIENT must be in checksummed (mixed case) form');
  if ([WALLET, TOKEN, `0x${'0'.repeat(40)}`].includes(recipient) || Object.hasOwn(VAULTS, recipient)) {
    throw new Error('TRANSFER_RECIPIENT cannot be this wallet, the token, a vault or the zero address');
  }
  return recipient;
}

/** True only if `logs` are exactly the events the action should cause. */
export function expectedMovements(logs, vault, amount, action = 'withdraw') {
  const token = (name, args) => [TOKEN, tokenAbi.encodeEventLog(name, args)];
  const own = (name) => [vault, vaultAbi.encodeEventLog(name, [WALLET, WALLET, amount])];
  const expected = {
    withdraw: [token('Transfer', [vault, WALLET, amount]), own('Withdraw')],
    approve: [token('Approval', [WALLET, vault, amount])],
    deposit: [token('Transfer', [WALLET, vault, amount]), own('Deposit')],
    transfer: [token('Transfer', [WALLET, vault, amount])], // `vault` is the recipient here
  }[action];
  const key = (address, { topics, data }) => [address, ...topics, data].join().toLowerCase();
  // Some tokens also report the allowance left after spending it; only "nothing left" is accepted.
  const spent = action === 'deposit' ? key(...token('Approval', [WALLET, vault, 0n])) : null;
  const got = logs.map((entry) => key(entry.address, entry)).filter((k) => k !== spent).sort();
  const want = expected.map(([address, entry]) => key(address, entry)).sort();
  return got.join('|') === want.join('|');
}

/**
 * Replays the call and requires exactly the expected events. Returns false if the RPC does not
 * offer eth_simulateV1.
 */
export async function checkMovements(rpc, call, at, amount, action = 'withdraw', vault = call.to) {
  let blocks;
  try {
    blocks = await rpc('eth_simulateV1', [{ blockStateCalls: [{ calls: [call] }] }, at]);
  } catch (error) {
    if (/(method|eth_simulateV1).*(not (found|supported|available|whitelisted)|does not exist|unsupported)/i
      .test(error.message)) return false;
    throw error;
  }
  const result = blocks?.[0]?.calls?.[0];
  if (BigInt(result?.status ?? 0) !== 1n) throw new Error('Traced simulation did not succeed');
  if (!expectedMovements(result.logs, vault, amount, action)) {
    throw new Error('Simulated asset movements are not the expected ones');
  }
  return true;
}

/** Throws unless the serialized transaction is exactly the requested action within policy. */
export function checkUnsigned(serialized, {
  vault, amount, maxFee, action = 'withdraw', recipient = TRANSFER_RECIPIENT,
}) {
  const tx = Transaction.from(serialized);
  const { to, data } = buildCall(action, vault, amount);
  const ok = tx.signature === null && tx.type === 2 && tx.chainId === 1n
    && tx.to === to && (action === 'transfer' ? vault === checkRecipient(recipient) : Object.hasOwn(VAULTS, vault))
    && tx.value === 0n && tx.data === data && tx.accessList.length === 0
    && tx.gasLimit <= MAX_GAS_LIMIT && tx.maxFeePerGas <= maxFee && maxFee <= MAX_FEE_CEILING
    && tx.maxPriorityFeePerGas <= tx.maxFeePerGas && tx.maxPriorityFeePerGas <= MAX_PRIORITY_FEE
    && tx.unsignedSerialized === serialized;
  if (!ok) throw new Error('Built transaction does not match the requested action');
  return tx;
}

/** Returns the document to save, or throws if any check fails. Signs and sends nothing. */
export async function prepareWithdrawal({
  rpc, vault, amount: amountText, maxFeeGwei = DEFAULT_MAX_FEE_GWEI, log = console.log, action = 'withdraw',
  recipient = TRANSFER_RECIPIENT,
}) {
  const moving = action === 'transfer';
  if (moving && vault !== undefined) throw new Error('A transfer takes no vault');
  // `to` is the other party: the vault, or the recipient of a transfer.
  const to = moving ? checkRecipient(recipient) : getAddress(vault);
  if (!moving && !Object.hasOwn(VAULTS, to)) throw new Error(`${to} is not an allowlisted vault`);
  const amount = parseAmount(amountText);
  const { to: target, data } = buildCall(action, to, amount);
  const maxFee = gwei(maxFeeGwei);
  if (maxFee <= 0n || maxFee > MAX_FEE_CEILING) {
    throw new Error(`Fee cap must be above 0 and at most ${formatUnits(MAX_FEE_CEILING, 'gwei')} gwei`);
  }

  if (BigInt(await rpc('eth_chainId', [])) !== 1n) throw new Error('RPC is not Ethereum Mainnet');
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const at = hex(Number(block.number));
  const codeHash = async (address) => keccak256(await rpc('eth_getCode', [address, at]));
  const balanceOf = async (contract, owner) => abi.decodeFunctionResult('balanceOf', await rpc('eth_call',
    [{ to: contract, data: abi.encodeFunctionData('balanceOf', [owner]) }, at]))[0];

  if (await codeHash(TOKEN) !== TOKEN_CODE_HASH) throw new Error('Token code does not match');
  if (moving) {
    if (await rpc('eth_getCode', [to, at]) !== '0x') throw new Error('TRANSFER_RECIPIENT is a contract, not a wallet');
  } else if (await codeHash(to) !== VAULT_CODE_HASH) {
    throw new Error('Vault code does not match the published vault');
  }
  const credit = moving ? 0n : await balanceOf(to, WALLET);
  if (moving) {
    if (amount > await balanceOf(TOKEN, WALLET)) throw new Error('Amount exceeds your ONE balance');
  } else if (action === 'withdraw') {
    if (amount > credit) throw new Error(`Amount exceeds your credit of ${formatUnits(credit, 18)} ONE`);
    if (amount > await balanceOf(TOKEN, to)) throw new Error('The vault does not hold enough ONE');
  } else {
    if (amount > await balanceOf(TOKEN, WALLET)) throw new Error('Amount exceeds your ONE balance');
    const allowance = tokenAbi.decodeFunctionResult('allowance', await rpc('eth_call',
      [{ to: TOKEN, data: tokenAbi.encodeFunctionData('allowance', [WALLET, to]) }, at]))[0];
    if (action === 'approve' && allowance === amount) {
      throw new Error('Exactly this amount is already approved; prepare the deposit');
    }
    // Equal, not merely enough, so that nothing stays approved after the deposit.
    if (action === 'deposit' && allowance !== amount) {
      throw new Error(`Approved amount is ${formatUnits(allowance, 18)} ONE; approve exactly the deposit first`);
    }
  }

  const nonce = BigInt(await rpc('eth_getTransactionCount', [WALLET, at]));
  if (BigInt(await rpc('eth_getTransactionCount', [WALLET, 'pending'])) !== nonce) {
    throw new Error('The wallet has a pending transaction; wait for it to be mined');
  }

  const baseFee = BigInt(block.baseFeePerGas);
  const tip = min(BigInt(await rpc('eth_maxPriorityFeePerGas', [])), MAX_PRIORITY_FEE);
  if (baseFee + tip > maxFee) {
    throw new Error(`Current fees (${formatUnits(baseFee + tip, 'gwei')} gwei) exceed the cap`);
  }
  // Room for the base fee to double while the file is carried offline and back.
  const maxFeePerGas = min(2n * baseFee + tip, maxFee);

  const call = { from: WALLET, to: target, value: '0x0', data };
  await rpc('eth_call', [call, at]); // reverts throw here
  const estimate = BigInt(await rpc('eth_estimateGas', [call, at]));
  const gasLimit = estimate * 12n / 10n;
  if (gasLimit > MAX_GAS_LIMIT) throw new Error(`Gas estimate ${estimate} is unexpectedly high`);
  const traced = await checkMovements(rpc, call, at, amount, action, to);

  if ((await rpc('eth_getBlockByNumber', [at, false])).hash !== block.hash) {
    throw new Error('Block changed while preparing; run again');
  }
  const eth = BigInt(await rpc('eth_getBalance', [WALLET, at]));

  const { unsignedSerialized } = Transaction.from({
    type: 2, chainId: 1, nonce: Number(nonce), to: target, value: 0n, data,
    gasLimit, maxFeePerGas, maxPriorityFeePerGas: min(tip, maxFeePerGas),
  });
  const tx = checkUnsigned(unsignedSerialized, { vault: to, amount, maxFee, action, recipient });
  const maxCost = tx.gasLimit * tx.maxFeePerGas;

  const document = {
    unsignedTransaction: unsignedSerialized,
    signingHash: tx.unsignedHash,
    // For reading only: later stages must decode unsignedTransaction themselves.
    decoded: {
      action, chainId: 1, type: 2, from: WALLET, nonce: tx.nonce, to: target, value: '0',
      ...(moving ? { recipient: to } : { vault: to, vaultName: VAULTS[to] }),
      function: {
        withdraw: 'withdraw(uint256,address)', approve: 'approve(address,uint256)',
        deposit: 'deposit(uint256,address)', transfer: 'transfer(address,uint256)',
      }[action],
      amountONE: formatUnits(amount, 18),
      amountBaseUnits: amount.toString(),
      ...(action === 'approve' && { spender: to }),
      ...((action === 'withdraw' || action === 'deposit') && { delegator: WALLET }),
      gasLimit: tx.gasLimit.toString(), maxFeePerGas: tx.maxFeePerGas.toString(),
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(), maxCostETH: formatEther(maxCost),
    },
    simulation: {
      block: Number(block.number), blockHash: block.hash, gasEstimate: estimate.toString(),
      assetMovementsChecked: traced,
    },
  };

  if (!moving) log(`Vault:         ${VAULTS[to]}  ${to}  (code verified)`);
  if (moving) {
    log(`Transfer:      ${formatUnits(amount, 18)} ONE out of your wallet`);
    log(`To address:    ${to}  (TRANSFER_RECIPIENT; has no contract code)`);
    log(`Sent to:       ${TOKEN} (the ONE token)`);
  } else if (action === 'withdraw') {
    log(`Withdraw:      ${formatUnits(amount, 18)} ONE of ${formatUnits(credit, 18)} credit`);
    log(`Recipient:     ${WALLET} (your wallet)`);
  } else if (action === 'approve') {
    log(`Approve:       the vault may take exactly ${formatUnits(amount, 18)} ONE`);
    log(`Sent to:       ${TOKEN} (the ONE token)`);
  } else {
    log(`Deposit:       ${formatUnits(amount, 18)} ONE (credit now ${formatUnits(credit, 18)})`);
    log(`Credited to:   ${WALLET} (your wallet)`);
  }
  log(`Nonce:         ${tx.nonce}`);
  log(`Gas limit:     ${tx.gasLimit} (estimate ${estimate})`);
  log(`Max fee:       ${formatUnits(tx.maxFeePerGas, 'gwei')} gwei (tip ${formatUnits(tx.maxPriorityFeePerGas, 'gwei')})`);
  log(`Max cost:      ${formatEther(maxCost)} ETH`);
  log(`Simulation:    succeeded at block ${Number(block.number)}`);
  log(traced
    ? 'Movements:     verified (only the expected events)'
    : 'Movements:     NOT CHECKED: this RPC does not offer eth_simulateV1');
  log(`Signing hash:  ${tx.unsignedHash}`);
  if (eth < maxCost) {
    log(`WARNING: wallet holds ${formatEther(eth)} ETH, less than the max cost. Fund it before broadcasting.`);
  }
  return document;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        vault: { type: 'string' }, amount: { type: 'string' }, 'max-fee-gwei': { type: 'string' },
        action: { type: 'string', default: 'withdraw' },
      },
    });
    if ((!values.vault && values.action !== 'transfer') || !values.amount) {
      throw new Error('Usage: prepare-withdrawal.mjs --vault 0x... --amount <ONE> [--action withdraw|approve|deposit] [--max-fee-gwei 20]\n'
        + '       a transfer takes --action transfer --amount <ONE> and no --vault');
    }
    const document = await prepareWithdrawal({
      rpc: httpRpc(process.env.ETH_RPC_URL),
      vault: values.vault,
      amount: values.amount,
      maxFeeGwei: values['max-fee-gwei'],
      action: values.action,
    });
    // 'wx' refuses to overwrite an earlier prepared transaction.
    writeFileSync(OUTPUT_FILE, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
    console.log(`Saved:         ${OUTPUT_FILE} (unsigned)`);
    console.log('Preparation:   PASS');
  } catch (error) {
    console.error(`Preparation:   FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
