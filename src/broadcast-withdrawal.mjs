// Broadcast ONE verified, signed withdraw, approve, deposit or transfer and reconcile it.
// No Ledger, no signing. Needs ETH_RPC_URL (https), which is trusted to answer honestly.
// The signed bytes are sent at most once per run, only after a typed confirmation, and are never
// retried or replaced. If the transaction is already known, nothing is sent: it is only checked.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatEther, formatUnits, getAddress, keccak256, parseUnits } from 'ethers';
import { TOKEN, TOKEN_CODE_HASH, VAULT_CODE_HASH, abi, httpRpc } from './read-vaults.mjs';
import { checkMovements, expectedMovements, tokenAbi } from './prepare-withdrawal.mjs';
import { APPROVED_FILE, SIGNED_FILE, verifySigned } from './verify-signed-transaction.mjs';
import { EXPECTED_ETH_ADDRESS, TRANSFER_RECIPIENT, VAULTS } from '../private/my-config.mjs';

const WALLET = getAddress(EXPECTED_ETH_ADDRESS);
const hex = (n) => `0x${n.toString(16)}`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const must = (ok, what) => { if (!ok) throw new Error(what); };

/** Like rpc(), but null instead of an error when the node has nothing to return. */
async function lookup(rpc, method, params) {
  try {
    return await rpc(method, params);
  } catch (error) {
    if (/failed: no result$/.test(error.message)) return null;
    throw error;
  }
}

async function creditAt(rpc, vault, block) {
  const data = abi.encodeFunctionData('balanceOf', [WALLET]);
  return abi.decodeFunctionResult('balanceOf', await rpc('eth_call', [{ to: vault, data }, hex(block)]))[0];
}

async function allowanceAt(rpc, vault, block) {
  const data = tokenAbi.encodeFunctionData('allowance', [WALLET, vault]);
  return tokenAbi.decodeFunctionResult('allowance', await rpc('eth_call', [{ to: TOKEN, data }, hex(block)]))[0];
}

async function tokenBalanceAt(rpc, owner, block) {
  const data = abi.encodeFunctionData('balanceOf', [owner]);
  return abi.decodeFunctionResult('balanceOf', await rpc('eth_call', [{ to: TOKEN, data }, hex(block)]))[0];
}

/** Everything that must hold right now for `tx` to be worth sending. Sends nothing. */
async function preflight(rpc, tx, amount, action, vault) {
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const at = hex(Number(block.number));
  const codeHash = async (address) => keccak256(await rpc('eth_getCode', [address, at]));
  must(await codeHash(TOKEN) === TOKEN_CODE_HASH, 'Token code does not match');
  if (action === 'transfer') { // `vault` is the recipient here
    must(await rpc('eth_getCode', [vault, at]) === '0x', 'The recipient is a contract, not a wallet');
  } else {
    must(await codeHash(vault) === VAULT_CODE_HASH, 'Vault code does not match the published vault');
  }

  const nonce = Number(await rpc('eth_getTransactionCount', [WALLET, at]));
  must(nonce <= tx.nonce, `Nonce ${tx.nonce} is already used: this signed file is stale; prepare and sign again`);
  must(nonce === tx.nonce, `The wallet's next nonce is ${nonce}, but the file has ${tx.nonce}`);
  must(Number(await rpc('eth_getTransactionCount', [WALLET, 'pending'])) === nonce,
    'The wallet has another pending transaction');

  const balanceOf = async (owner) => abi.decodeFunctionResult('balanceOf', await rpc('eth_call',
    [{ to: TOKEN, data: abi.encodeFunctionData('balanceOf', [owner]) }, at]))[0];
  if (action === 'transfer') {
    must(amount <= await balanceOf(WALLET), 'Amount exceeds your ONE balance');
  } else if (action === 'withdraw') {
    must(amount <= await creditAt(rpc, vault, Number(block.number)), 'Amount exceeds your credit in this vault');
    must(amount <= await balanceOf(vault), 'The vault does not hold enough ONE');
  } else {
    must(amount <= await balanceOf(WALLET), 'Amount exceeds your ONE balance');
    if (action === 'deposit') {
      must(await allowanceAt(rpc, vault, Number(block.number)) === amount,
        'The approved amount is not exactly this deposit');
    }
  }

  const eth = BigInt(await rpc('eth_getBalance', [WALLET, at]));
  const maxCost = tx.gasLimit * tx.maxFeePerGas;
  must(eth >= maxCost, `Wallet holds ${formatEther(eth)} ETH; it needs ${formatEther(maxCost)} ETH for gas`);
  const baseFee = BigInt(block.baseFeePerGas);
  must(baseFee <= tx.maxFeePerGas, `Base fee ${formatUnits(baseFee, 'gwei')} gwei is above the signed max fee `
    + `${formatUnits(tx.maxFeePerGas, 'gwei')} gwei; wait, or prepare and sign again`);

  const call = { from: WALLET, to: tx.to, value: '0x0', data: tx.data };
  await rpc('eth_call', [{ ...call, gas: hex(tx.gasLimit) }, at]); // reverts throw here
  const estimate = BigInt(await rpc('eth_estimateGas', [call, at]));
  must(estimate <= tx.gasLimit, `Gas estimate ${estimate} is above the signed gas limit ${tx.gasLimit}`);
  const traced = await checkMovements(rpc, call, at, amount, action, vault);
  return { block: Number(block.number), eth, baseFee, traced };
}

/** Polls for the receipt. Read errors are tolerated here: reading again sends nothing. */
async function waitForReceipt(rpc, hash, { attempts, delayMs, log }) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const receipt = await lookup(rpc, 'eth_getTransactionReceipt', [hash]);
      if (receipt) return receipt;
    } catch (error) {
      log(`  (${error.message}; still waiting)`);
    }
    await new Promise((resolve) => { setTimeout(resolve, delayMs); });
  }
  return null;
}

/** Throws unless the mined transaction did exactly what was approved. */
async function reconcile(rpc, tx, amount, receipt, action, vault) {
  must(same(receipt.transactionHash, tx.hash) && same(receipt.from, WALLET) && same(receipt.to, tx.to),
    'The receipt is not for this transaction');
  must(BigInt(receipt.status) === 1n, 'The transaction was mined but REVERTED: nothing changed, gas was spent');
  must(expectedMovements(receipt.logs, vault, amount, action),
    'The transaction succeeded but its events are not the expected ones');
  const block = Number(receipt.blockNumber);
  if (action === 'transfer') {
    const change = async (owner) => await tokenBalanceAt(rpc, owner, block) - await tokenBalanceAt(rpc, owner, block - 1);
    const [out, into] = [-await change(WALLET), await change(vault)];
    must(out === amount && into === amount, `The transaction succeeded, but over that block your balance fell by `
      + `${formatUnits(out, 18)} ONE and the recipient's rose by ${formatUnits(into, 18)} ONE; check for other activity`);
    return;
  }
  if (action === 'approve') {
    must(await allowanceAt(rpc, vault, block) === amount, 'The transaction succeeded, but the approved amount differs');
    return;
  }
  const rise = await creditAt(rpc, vault, block) - await creditAt(rpc, vault, block - 1);
  const change = action === 'deposit' ? rise : -rise;
  must(change === amount, `The transaction succeeded, but your vault credit ${action === 'deposit' ? 'rose' : 'fell'} by `
    + `${formatUnits(change, 18)} ONE over that block; check for other activity in the same block`);
}

/**
 * `confirm(phrase)` must resolve to what the user typed. Returns the record of a reconciled
 * withdrawal, or throws. `save` is called with the hash before anything is sent.
 */
export async function broadcastWithdrawal({
  rpc, signed, approved, vault, amount: amountText, maxFeeGwei, expected, confirm,
  save = () => {}, log = console.log, attempts = 60, delayMs = 5000, action = 'withdraw',
  recipient = TRANSFER_RECIPIENT,
}) {
  // All offline checks first, repeated from the files themselves (verification stage).
  const tx = verifySigned({ signed, approved, vault, amount: amountText, maxFeeGwei, expected, action, recipient });
  const moving = action === 'transfer';
  const target = moving ? recipient : getAddress(vault);
  const raw = signed.signedTransaction;
  const amount = parseUnits(amountText, 18);
  const record = {
    transactionHash: tx.hash, action, ...(moving ? { recipient: target } : { vault: target }),
    amountONE: amountText, nonce: tx.nonce,
  };
  must(BigInt(await rpc('eth_chainId', [])) === 1n, 'RPC is not Ethereum Mainnet');

  log(moving ? `To address:    ${target}` : `Vault:         ${VAULTS[target]}  ${target}`);
  const one = formatUnits(amount, 18);
  log({
    withdraw: `Withdraw:      ${one} ONE to ${WALLET}`,
    approve: `Approve:       the vault may take exactly ${one} ONE`,
    deposit: `Deposit:       ${one} ONE, credited to ${WALLET}`,
    transfer: `Transfer:      ${one} ONE out of your wallet to that address`,
  }[action]);
  log(`Nonce:         ${tx.nonce}`);
  log(`Tx hash:       ${tx.hash}`);

  if (await lookup(rpc, 'eth_getTransactionByHash', [tx.hash])) {
    log('Already known to the network: nothing will be sent, only checked.');
    save({ ...record, state: 'known' });
  } else {
    const state = await preflight(rpc, tx, amount, action, target);
    log(`Max cost:      ${formatEther(tx.gasLimit * tx.maxFeePerGas)} ETH (wallet holds ${formatEther(state.eth)})`);
    log(`Fees:          max ${formatUnits(tx.maxFeePerGas, 'gwei')} gwei, base now ${formatUnits(state.baseFee, 'gwei')} gwei`);
    log(`Simulation:    succeeded at block ${state.block}`);
    log(state.traced
      ? 'Movements:     verified (only the expected events)'
      : 'Movements:     NOT CHECKED: this RPC does not offer eth_simulateV1');
    log('');
    log('Broadcasting is public and cannot be undone.');
    const phrase = `broadcast ${action === 'withdraw' ? '' : `${action} `}${amountText} ONE`;
    must(await confirm(phrase) === phrase, 'Not confirmed; nothing was sent');
    await preflight(rpc, tx, amount, action, target); // the chain may have moved while you were reading

    save({ ...record, state: 'sending' });
    try {
      const returned = await rpc('eth_sendRawTransaction', [raw]);
      must(same(returned, tx.hash), `the RPC returned a different hash ${returned}`);
      log('Sent once. Waiting for it to be mined...');
    } catch (error) {
      log(`Send reported an error: ${error.message}`);
      const found = await lookup(rpc, 'eth_getTransactionByHash', [tx.hash]).catch(() => null);
      must(found, `UNKNOWN whether ${tx.hash} was received. Nothing is retried. `
        + 'Look the hash up, or run the same command again to check');
      log('The network has it anyway. Waiting for it to be mined...');
    }
  }

  const receipt = await waitForReceipt(rpc, tx.hash, { attempts, delayMs, log });
  must(receipt, `Still not mined: ${tx.hash}. Do not sign a replacement without checking it; `
    + 'run the same command again to check');
  const mined = { ...record, block: Number(receipt.blockNumber), blockHash: receipt.blockHash };
  save({ ...mined, state: BigInt(receipt.status) === 1n ? 'mined' : 'reverted' });
  await reconcile(rpc, tx, amount, receipt, action, target);
  const done = { ...mined, state: 'reconciled', gasPaidETH: formatEther(
    BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)) };
  save(done);
  log(`Mined:         block ${done.block}, gas paid ${done.gasPaidETH} ETH`);
  log({
    withdraw: `Reconciled:    ${amountText} ONE transferred to you; vault credit reduced by the same`,
    approve: `Reconciled:    exactly ${amountText} ONE is approved for the vault`,
    deposit: `Reconciled:    ${amountText} ONE moved to the vault; your credit rose by the same`,
    transfer: `Reconciled:    ${amountText} ONE left your wallet and arrived at the new address`,
  }[action]);
  log('Note:          one confirmation only; the block is not yet final.');
  return done;
}

async function askTerminal(phrase) {
  must(process.stdin.isTTY && process.stdout.isTTY, 'Confirmation must be typed in a terminal; nothing was sent');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await prompt.question(`Type "${phrase}" to send: `);
  } finally {
    prompt.close();
  }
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
      throw new Error('Usage: broadcast-withdrawal.mjs --vault 0x... --amount <ONE> '
        + `[--action withdraw|approve|deposit] [--max-fee-gwei 20] [--signed ${SIGNED_FILE}] [--approved ${APPROVED_FILE}]; a transfer takes no --vault`);
    }
    const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
    await broadcastWithdrawal({
      rpc: httpRpc(process.env.ETH_RPC_URL),
      signed: read(values.signed), approved: read(values.approved),
      vault: values.vault, amount: values.amount, maxFeeGwei: values['max-fee-gwei'],
      action: values.action,
      confirm: askTerminal,
      save: (record) => writeFileSync(`broadcast-${record.transactionHash}.json`,
        `${JSON.stringify(record, null, 2)}\n`),
    });
    console.log('Broadcast:     PASS');
  } catch (error) {
    console.error(`Broadcast:     FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
