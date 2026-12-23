// Chain logic for the web page: vault withdrawal, and ONE or USDT transfer only. No DOM, no device, no
// settings file. The command-line scripts in src/ read private/my-config.mjs, which a public page
// cannot have, so the checks are repeated here; test/web-core.test.mjs holds the two together.
import {
  Interface, Signature, Transaction, formatEther, formatUnits, getAddress, keccak256, parseUnits,
} from 'ethers';
import { CHARSET, expandHrp, polymod } from '../../src/harmony-address.mjs';

export const TOKEN = '0xFf74317E948695297acb79Cb2De06111F5Cc16b3';
export const TOKEN_CODE_HASH = '0x277f937d07613df41830d132315454a36da1eb96d4b07e65998141ebc32613ba';
export const VAULT_CODE_HASH = '0xc1f4cf5c480968601dde8f0e72521acfa7948d4d6b668dfa8f446f81375a47e6';

/** The only tokens this page can transfer. USDT is the contract listed by Tether for Ethereum. */
export const TOKENS = {
  ONE: { symbol: 'ONE', address: TOKEN, codeHash: TOKEN_CODE_HASH, decimals: 18 },
  USDT: {
    symbol: 'USDT',
    address: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    codeHash: '0xb44fb4e949d0f78f87f79ee46428f23a2a5713ce6fc6e0beb3dda78c2ac1ea55',
    decimals: 6,
  },
};
export const DEFAULT_MAX_FEE_GWEI = '20';
const MAX_FEE_CEILING = parseUnits('100', 'gwei');
const MAX_PRIORITY_FEE = parseUnits('2', 'gwei');
const MAX_GAS_LIMIT = 150_000n;

const abi = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function basisPointsRate() view returns (uint256)',
  'function deprecated() view returns (bool)',
  'function withdraw(uint256 amount, address delegator)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'event Withdraw(address indexed caller, address indexed delegator, uint256 assets)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const hex = (n) => `0x${n.toString(16)}`;
const min = (a, b) => (a < b ? a : b);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const must = (ok, what) => { if (!ok) throw new Error(what); };

/** The "one1..." (Bech32) form of an Ethereum address. */
export function toHarmonyAddress(address) {
  const words = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 2; i < 42; i += 2) {
    buffer = ((buffer << 8) | parseInt(getAddress(address).slice(i, i + 2), 16)) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >> bits) & 31);
    }
  }
  const mod = polymod([...expandHrp('one'), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  for (let i = 0; i < 6; i += 1) words.push((mod >>> (5 * (5 - i))) & 31);
  return `one1${words.map((w) => CHARSET[w]).join('')}`;
}

const grouped = (whole) => whole.replace(/\B(?=(\d{3})+$)/g, ',');

/** Every decimal, with thousands separators. For the user's own balances and credit. */
export function exactAmount(units, symbol) {
  const [whole, fraction] = formatUnits(units, TOKENS[symbol].decimals).split('.');
  return `${grouped(whole)}.${fraction} ${symbol}`;
}
export const exactOne = (units) => exactAmount(units, 'ONE');

const STEP = 10n ** 12n; // six decimals of ETH

/**
 * Null if `eth` covers `maxCost`. Otherwise the three figures in ETH to six decimals, the cost and the
 * shortfall rounded up and the balance down, so that adding the shortfall shown is always enough.
 */
export function gasShortfall(eth, maxCost) {
  if (eth >= maxCost) return null;
  const up = (wei) => formatEther(((wei + STEP - 1n) / STEP) * STEP);
  return { cost: up(maxCost), have: formatEther((eth / STEP) * STEP), short: up(maxCost - eth) };
}

/** Cut (never rounded up) to two decimals, for figures only shown for context. */
export function roundedOne(units) {
  const cents = units / 10n ** 16n;
  if (cents === 0n) return exactOne(units);
  return `${grouped(String(cents / 100n))}.${String(cents % 100n).padStart(2, '0')} ONE`;
}

// Known failures in everyday words. Anything else is shown as it is.
const DEVICE = [
  [/Error: (6985|6982|5501)\b/, 'You rejected it on the device.'],
  [/Error: 5515\b|\bDeviceLockedError\b/, 'The Ledger is locked. Unlock it and try again.'],
  [/Error: 6a80\b/, 'The app refused the data. Check that Blind signing and Debug contracts are on.'],
  [/\bNoAccessibleDeviceError\b/, 'No Ledger was chosen. Connect and unlock it, then pick it in the browser window.'],
  [/\b(ConnectionOpeningError|OpeningConnectionError)\b/,
    'Could not open the Ledger. Close Ledger Wallet and other tabs using it, then try again.'],
  [/\bDeviceDisconnected\w*\b/, 'The Ledger was disconnected. Reconnect it, unlock it and try again.'],
  [/^(invalid address|bad address checksum)\b/, 'That is not a valid address. Copy it again, in full.'],
];
const NETWORK = [
  [/^RPC \w+ failed: TypeError$/, 'Could not reach the RPC provider. Check your connection and the RPC URL.'],
  [/^RPC \w+ failed: (TimeoutError|AbortError)$/, 'The RPC provider did not answer in time. Try again.'],
  [/^RPC \w+ failed: SyntaxError$/, 'The RPC URL did not answer like an Ethereum node. Check it.'],
];

/** An RPC failure may quote the provider's own text, so it is never read as a device failure. */
export const plainError = (text) => (/^RPC /.test(text) ? NETWORK : DEVICE)
  .find(([pattern]) => pattern.test(text))?.[1] ?? text;

/** The provider's own words, on one line, cut short and marked as theirs: they are not this page's. */
const quoted = (text) => {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return `your RPC said: "${line.length > 200 ? `${line.slice(0, 200)}...` : line}"`;
};

/** Never includes the URL in errors: it may contain an API key. */
export function httpRpc(url) {
  must(/^https:\/\//.test(url ?? ''), 'The RPC URL must start with https://');
  return async (method, params) => {
    let body;
    let status;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(30_000),
      });
      body = await response.json().catch((error) => { if (response.ok) throw error; });
      if (!response.ok && !body?.error?.message) status = response.status;
    } catch (error) {
      throw new Error(`RPC ${method} failed: ${error.name}`);
    }
    if (status) {
      throw new Error(`RPC ${method} failed: HTTP ${status}${status === 429
        ? ' (rate limit: wait a minute, or use another provider)' : ''}`);
    }
    if (body.error || body.result === undefined || body.result === null) {
      const said = body.error?.message;
      throw new Error(`RPC ${method} failed: ${said === undefined ? 'no result' : quoted(said)}`);
    }
    return body.result;
  };
}

/** Like rpc(), but null instead of an error when the node has nothing to return. */
async function lookup(rpc, method, params) {
  try {
    return await rpc(method, params);
  } catch (error) {
    if (/failed: no result$/.test(error.message)) return null;
    throw error;
  }
}

/** A decimal amount of the token (no more places than it has) to base units. Must be positive. */
export function parseAmount(text, symbol = 'ONE') {
  const { decimals } = TOKENS[symbol];
  must(new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`).test(text ?? ''),
    `Amount must be a plain decimal number of ${symbol} (no commas, at most ${decimals} decimals)`);
  const amount = parseUnits(text, decimals);
  must(amount > 0n, 'Amount must be greater than zero');
  return amount;
}

const balanceOf = async (rpc, contract, owner, at) => abi.decodeFunctionResult('balanceOf',
  await rpc('eth_call', [{ to: contract, data: abi.encodeFunctionData('balanceOf', [owner]) }, at]))[0];

const codeHash = async (rpc, address, at) => keccak256(await rpc('eth_getCode', [address, at]));

async function latestBlock(rpc) {
  must(BigInt(await rpc('eth_chainId', [])) === 1n, 'RPC is not Ethereum Mainnet');
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  return { block, at: hex(Number(block.number)) };
}

/** The wallet's ONE, USDT and ETH balances. */
export async function readWallet(rpc, wallet) {
  const { at } = await latestBlock(rpc);
  return {
    one: await balanceOf(rpc, TOKEN, wallet, at),
    usdt: await balanceOf(rpc, TOKENS.USDT.address, wallet, at),
    eth: BigInt(await rpc('eth_getBalance', [wallet, at])),
  };
}

/** Credit in a vault, only if the contract is exactly the published vault code. */
export async function readVault(rpc, wallet, vaultText) {
  const vault = getAddress(vaultText);
  const { at } = await latestBlock(rpc);
  must(await codeHash(rpc, TOKEN, at) === TOKEN_CODE_HASH, 'Token code does not match');
  must(await codeHash(rpc, vault, at) === VAULT_CODE_HASH,
    'This contract is NOT the published vault code. Do not use it');
  return {
    vault,
    credit: await balanceOf(rpc, vault, wallet, at),
    liquidity: await balanceOf(rpc, TOKEN, vault, at),
  };
}

/** Throws unless `address` may receive a transfer. Returns it checksummed. */
export function checkRecipient(wallet, address) {
  const recipient = getAddress(address);
  const contracts = Object.values(TOKENS).map((token) => token.address);
  must(![getAddress(wallet), ...contracts, `0x${'0'.repeat(40)}`].includes(recipient),
    'The destination cannot be this wallet, the token or the zero address');
  return recipient;
}

/**
 * The only calls this page can build. `request` is { action: 'withdraw', wallet, vault, amount }
 * or { action: 'transfer', wallet, recipient, amount, token }, with `amount` in decimal units of the
 * token: 'ONE' (the default) or, for a transfer only, 'USDT'.
 */
const symbolOf = (request) => {
  const symbol = request.token ?? 'ONE';
  must(Object.hasOwn(TOKENS, symbol), 'Token must be ONE or USDT');
  must(request.action === 'transfer' || symbol === 'ONE', 'A vault holds only ONE');
  return symbol;
};

export function buildCall(request) {
  const wallet = getAddress(request.wallet);
  const symbol = symbolOf(request);
  const token = TOKENS[symbol];
  const amount = parseAmount(request.amount, symbol);
  if (request.action === 'withdraw') {
    const vault = getAddress(request.vault);
    return {
      wallet, amount, token, counterparty: vault, to: vault,
      data: abi.encodeFunctionData('withdraw', [amount, wallet]),
    };
  }
  must(request.action === 'transfer', 'Action must be withdraw or transfer');
  const recipient = checkRecipient(wallet, request.recipient);
  return {
    wallet, amount, token, counterparty: recipient, to: token.address,
    data: abi.encodeFunctionData('transfer', [recipient, amount]),
  };
}

/** Throws unless the unsigned bytes are exactly the requested call within the fee and gas limits. */
export function checkUnsigned(serialized, request, maxFee) {
  const tx = Transaction.from(serialized);
  const { to, data } = buildCall(request);
  must(tx.signature === null && tx.type === 2 && tx.chainId === 1n && tx.to === to && tx.value === 0n
    && tx.data === data && tx.accessList.length === 0 && tx.gasLimit >= 21_000n
    && tx.gasLimit <= MAX_GAS_LIMIT && maxFee <= MAX_FEE_CEILING && tx.maxFeePerGas <= maxFee
    && tx.maxPriorityFeePerGas <= tx.maxFeePerGas && tx.maxPriorityFeePerGas <= MAX_PRIORITY_FEE
    && tx.unsignedSerialized === serialized, 'The transaction does not match the requested action');
  return tx;
}

function expectedEvents(request) {
  const { wallet, amount, counterparty, token } = buildCall(request);
  const event = (address, name, args) => ({ address, ...abi.encodeEventLog(name, args) });
  return request.action === 'withdraw'
    ? [event(TOKEN, 'Transfer', [counterparty, wallet, amount]),
      event(counterparty, 'Withdraw', [wallet, wallet, amount])]
    : [event(token.address, 'Transfer', [wallet, counterparty, amount])];
}

/** True only if `logs` are exactly the events the action should cause. */
export function expectedMovements(logs, request) {
  const key = ({ address, topics, data }) => [address, ...topics, data].join().toLowerCase();
  const sorted = (list) => list.map(key).sort().join('|');
  return sorted(logs) === sorted(expectedEvents(request));
}

/** Replays the call and requires exactly the expected events. False if the RPC cannot do this. */
async function checkMovements(rpc, call, at, request) {
  let blocks;
  try {
    blocks = await rpc('eth_simulateV1', [{ blockStateCalls: [{ calls: [call] }] }, at]);
  } catch (error) {
    if (/(method|eth_simulateV1).*(not (found|supported|available|whitelisted)|does not exist|unsupported)/i
      .test(error.message)) return false;
    throw error;
  }
  const result = blocks?.[0]?.calls?.[0];
  must(BigInt(result?.status ?? 0) === 1n, 'Traced simulation did not succeed');
  must(expectedMovements(result.logs, request), 'Simulated asset movements are not the expected ones');
  return true;
}

/** Contract and balance checks that must hold at block `at` for the request to make sense. */
async function checkState(rpc, request, at) {
  const { wallet, amount, counterparty, token } = buildCall(request);
  must(await codeHash(rpc, token.address, at) === token.codeHash, 'Token code does not match');
  if (token.symbol === 'USDT') {
    // The contract's owner can switch these on; either would change what a transfer does.
    const read = async (name) => abi.decodeFunctionResult(name,
      await rpc('eth_call', [{ to: token.address, data: abi.encodeFunctionData(name) }, at]))[0];
    must(await read('basisPointsRate') === 0n, 'USDT now charges a transfer fee; this page does not handle it');
    must(!await read('deprecated'), 'This USDT contract is now marked as replaced; do not use this page for it');
  }
  if (request.action === 'transfer') {
    must(await rpc('eth_getCode', [counterparty, at]) === '0x',
      'The destination has contract code, so it is refused');
    must(amount <= await balanceOf(rpc, token.address, wallet, at), `Amount exceeds your ${token.symbol} balance`);
  } else {
    must(await codeHash(rpc, counterparty, at) === VAULT_CODE_HASH, 'Vault code does not match the published vault');
    must(amount <= await balanceOf(rpc, counterparty, wallet, at), 'Amount exceeds your credit in this vault');
    must(amount <= await balanceOf(rpc, TOKEN, counterparty, at), 'The vault does not hold enough ONE');
  }
}

/** Builds and simulates the unsigned transaction. Signs and sends nothing. */
export async function prepare({ rpc, request, maxFeeGwei = DEFAULT_MAX_FEE_GWEI }) {
  const { wallet, to, data } = buildCall(request);
  const maxFee = parseUnits(maxFeeGwei, 'gwei');
  must(maxFee > 0n && maxFee <= MAX_FEE_CEILING, 'Fee cap must be above 0 and at most 100 gwei');
  const { block, at } = await latestBlock(rpc);
  await checkState(rpc, request, at);

  const nonce = BigInt(await rpc('eth_getTransactionCount', [wallet, at]));
  must(BigInt(await rpc('eth_getTransactionCount', [wallet, 'pending'])) === nonce,
    'The wallet has a pending transaction; wait for it to be mined');

  const baseFee = BigInt(block.baseFeePerGas);
  const tip = min(BigInt(await rpc('eth_maxPriorityFeePerGas', [])), MAX_PRIORITY_FEE);
  must(baseFee + tip <= maxFee, `Current fees (${formatUnits(baseFee + tip, 'gwei')} gwei) exceed the cap`);
  const maxFeePerGas = min(2n * baseFee + tip, maxFee);

  const call = { from: wallet, to, value: '0x0', data };
  await rpc('eth_call', [call, at]); // reverts throw here
  const estimate = BigInt(await rpc('eth_estimateGas', [call, at]));
  const gasLimit = estimate * 12n / 10n;
  must(gasLimit <= MAX_GAS_LIMIT, `Gas estimate ${estimate} is unexpectedly high`);
  const traced = await checkMovements(rpc, call, at, request);
  must((await rpc('eth_getBlockByNumber', [at, false])).hash === block.hash,
    'Block changed while preparing; try again');
  const eth = BigInt(await rpc('eth_getBalance', [wallet, at]));

  const { unsignedSerialized } = Transaction.from({
    type: 2, chainId: 1, nonce: Number(nonce), to, value: 0n, data,
    gasLimit, maxFeePerGas, maxPriorityFeePerGas: min(tip, maxFeePerGas),
  });
  const tx = checkUnsigned(unsignedSerialized, request, maxFee);
  return {
    unsigned: unsignedSerialized, tx, maxFee, traced, maxCost: tx.gasLimit * tx.maxFeePerGas, eth,
  };
}

/**
 * The signed transaction, only if the signature over exactly `unsigned` recovers to the wallet and
 * the bytes are still the requested action.
 */
export function attachSignature(unsigned, { v, r, s }, request) {
  must(v === 0 || v === 1, `Unexpected parity for a typed transaction (v=${v})`);
  const tx = Transaction.from(unsigned);
  tx.signature = Signature.from({ r, s, v: 27 + v });
  return checkSigned(tx.serialized, unsigned, request);
}

export function checkSigned(raw, unsigned, request) {
  const signed = Transaction.from(raw);
  must(signed.signature !== null && same(signed.from, request.wallet), 'The signature is not from your wallet');
  must(signed.unsignedSerialized === unsigned, 'Signed bytes differ from the approved ones');
  checkUnsigned(unsigned, request, MAX_FEE_CEILING);
  return signed;
}

/**
 * Everything that must hold right now for `tx` to be worth sending. Sends nothing. False if the RPC
 * could not preview the movements.
 */
async function preflight(rpc, tx, request) {
  const { wallet } = buildCall(request);
  const { block, at } = await latestBlock(rpc);
  await checkState(rpc, request, at);
  const nonce = Number(await rpc('eth_getTransactionCount', [wallet, at]));
  must(nonce === tx.nonce, `The wallet's next nonce is ${nonce}, but the signed transaction has ${tx.nonce}`);
  must(Number(await rpc('eth_getTransactionCount', [wallet, 'pending'])) === nonce,
    'The wallet has another pending transaction');
  const eth = BigInt(await rpc('eth_getBalance', [wallet, at]));
  const maxCost = tx.gasLimit * tx.maxFeePerGas;
  must(eth >= maxCost, `Wallet holds ${formatEther(eth)} ETH; it needs ${formatEther(maxCost)} ETH for gas`);
  must(BigInt(block.baseFeePerGas) <= tx.maxFeePerGas,
    'The base fee is now above the signed max fee; wait, or prepare and sign again');
  const call = { from: wallet, to: tx.to, value: '0x0', data: tx.data };
  await rpc('eth_call', [{ ...call, gas: hex(tx.gasLimit) }, at]);
  must(BigInt(await rpc('eth_estimateGas', [call, at])) <= tx.gasLimit,
    'The gas estimate is now above the signed gas limit');
  return checkMovements(rpc, call, at, request);
}

/** Throws unless the mined transaction did exactly what was approved. */
async function reconcile(rpc, tx, request, receipt) {
  const { wallet, amount, counterparty, token } = buildCall(request);
  must(same(receipt.transactionHash, tx.hash) && same(receipt.from, wallet) && same(receipt.to, tx.to),
    'The receipt is not for this transaction');
  must(BigInt(receipt.status) === 1n, 'The transaction was mined but REVERTED: nothing moved, gas was spent');
  must(expectedMovements(receipt.logs, request), 'The transaction succeeded but its events are not the expected ones');
  const block = Number(receipt.blockNumber);
  const change = async (contract, owner) => await balanceOf(rpc, contract, owner, hex(block))
    - await balanceOf(rpc, contract, owner, hex(block - 1));
  const ok = request.action === 'withdraw'
    ? -(await change(counterparty, wallet)) === amount
    : -(await change(token.address, wallet)) === amount && await change(token.address, counterparty) === amount;
  must(ok, 'The transaction succeeded, but balances over that block changed by a different amount; '
    + 'check for other activity');
}

/** The phrase the user types before anything is sent. */
export const confirmationPhrase = ({ action, amount, token = 'ONE' }) => (action === 'withdraw'
  ? `broadcast ${amount} ONE` : `broadcast ${action} ${amount} ${token}`);

/**
 * Sends the signed bytes at most once per call and checks the result. If the network already knows
 * the transaction, nothing is sent: it is only checked. `typed` must equal confirmationPhrase().
 */
export async function broadcast({
  rpc, raw, unsigned, request, typed, log = () => {}, onSending = () => {}, attempts = 60, delayMs = 5000,
}) {
  const tx = checkSigned(raw, unsigned, request);
  must(BigInt(await rpc('eth_chainId', [])) === 1n, 'RPC is not Ethereum Mainnet');

  if (await lookup(rpc, 'eth_getTransactionByHash', [tx.hash])) {
    log('Already known to the network: nothing will be sent, only checked.');
    onSending(tx.hash); // it is out, whoever sent it
  } else {
    must(typed === confirmationPhrase(request), 'The confirmation phrase does not match; nothing was sent');
    if (!await preflight(rpc, tx, request)) {
      log('Warning: movements NOT checked before sending (this RPC cannot preview them).');
    }
    onSending(tx.hash);
    try {
      const returned = await rpc('eth_sendRawTransaction', [raw]);
      must(same(returned, tx.hash), `the RPC returned a different hash ${returned}`);
      log('Sent once. Waiting for it to be mined...');
    } catch (error) {
      log(`Send reported an error: ${error.message}`);
      const found = await lookup(rpc, 'eth_getTransactionByHash', [tx.hash]).catch(() => null);
      must(found, `UNKNOWN whether ${tx.hash} was received. Nothing is retried. Press "Send" again to check`);
      log('The network has it anyway. Waiting for it to be mined...');
    }
  }

  let receipt = null;
  for (let i = 0; i < attempts && !receipt; i += 1) {
    try {
      receipt = await lookup(rpc, 'eth_getTransactionReceipt', [tx.hash]);
    } catch (error) {
      log(`(${error.message}; still waiting)`); // reading again sends nothing
    }
    if (!receipt) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
  }
  must(receipt, `Still not mined: ${tx.hash}. Do not sign a replacement without checking it; `
    + 'press "Send" again to check');
  await reconcile(rpc, tx, request, receipt);
  return {
    hash: tx.hash,
    block: Number(receipt.blockNumber),
    gasPaidETH: formatEther(BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)),
  };
}
