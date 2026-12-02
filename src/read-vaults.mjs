// Find and verify the governor vaults holding this wallet's ONE. Read-only.
// No Ledger, no signing, no transactions. Needs ETH_RPC_URL (https); there is no default.
// The RPC provider learns the wallet address, and is trusted to answer honestly.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Interface, formatEther, formatUnits, getAddress, keccak256, zeroPadValue } from 'ethers';
import { EXPECTED_ETH_ADDRESS, VAULTS } from '../private/my-config.mjs';

export const TOKEN = '0xFf74317E948695297acb79Cb2De06111F5Cc16b3';
export const TOKEN_CODE_HASH = '0x277f937d07613df41830d132315454a36da1eb96d4b07e65998141ebc32613ba';
// Runtime code of the published GovernorDelegator build (airdrop/vault/GovernorDelegator.json in
// github.com/polymorpher/harmony-migration) with TOKEN written into its immutable `asset` slots.
// An exact match fixes the behaviour, including the token, and rules out a proxy.
export const VAULT_CODE_HASH = '0xc1f4cf5c480968601dde8f0e72521acfa7948d4d6b668dfa8f446f81375a47e6';
// The earliest published vault deployment is at block 26172162; this leaves a margin.
export const START_BLOCK = 26_000_000;

export const abi = new Interface([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function governor() view returns (address)',
  'function feeBps() view returns (uint16)',
  'function balanceOf(address) view returns (uint256)',
  'event Deposit(address indexed caller, address indexed delegator, uint256 assets)',
  'event Withdraw(address indexed caller, address indexed delegator, uint256 assets)',
]);

const hex = (n) => `0x${n.toString(16)}`;

/** Never includes the URL in errors: it may contain an API key. */
export function httpRpc(url) {
  if (!/^https:\/\//.test(url ?? '')) throw new Error('Set ETH_RPC_URL to an https:// endpoint');
  return async (method, params) => {
    let body;
    let status;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      body = await response.json().catch((error) => { if (response.ok) throw error; });
      // A refusal (rate limit, bad key, outage) is not an answer, unless it carries a normal
      // JSON-RPC error, which some providers send with an HTTP error status.
      if (!response.ok && !body?.error?.message) status = response.status;
    } catch (error) {
      throw new Error(`RPC ${method} failed: ${error.name}`);
    }
    if (status) {
      throw new Error(`RPC ${method} failed: HTTP ${status}${status === 429
        ? ' (rate limit: wait a minute, or use another provider)' : ''}`);
    }
    if (body.error || body.result === undefined || body.result === null) {
      throw new Error(`RPC ${method} failed: ${body.error?.message ?? 'no result'}`);
    }
    return body.result;
  };
}

/** Net credit per contract according to the wallet's own Deposit and Withdraw events. */
async function creditsFromLogs(rpc, toBlock, chunk) {
  const wallet = zeroPadValue(EXPECTED_ETH_ADDRESS, 32);
  const topic = (name) => abi.getEvent(name).topicHash;
  // Credit is added to the delegator of a Deposit and taken from the caller of a Withdraw.
  const filters = [[[topic('Deposit'), null, wallet], 1n], [[topic('Withdraw'), wallet], -1n]];
  const credits = new Map();
  for (let from = START_BLOCK; from <= toBlock; from += chunk) {
    const range = { fromBlock: hex(from), toBlock: hex(Math.min(from + chunk - 1, toBlock)) };
    for (const [topics, sign] of filters) {
      for (const entry of await rpc('eth_getLogs', [{ ...range, topics }])) {
        // Other contracts may use the same event signature with a different layout.
        const amount = /^0x[0-9a-fA-F]{64}$/.test(entry.data) ? BigInt(entry.data) : 0n;
        const address = getAddress(entry.address);
        credits.set(address, (credits.get(address) ?? 0n) + sign * amount);
      }
    }
  }
  return credits;
}

/**
 * Reads everything at one finalized block and throws if any check fails. With discover=false only
 * the candidates and `extra` are read, and positions elsewhere are not found.
 */
export async function readVaults({ rpc, log = console.log, discover = true, chunk = 10_000, extra = [] }) {
  if (!Number.isSafeInteger(chunk) || chunk < 1) throw new Error('Invalid log chunk size');
  if (BigInt(await rpc('eth_chainId', [])) !== 1n) throw new Error('RPC is not Ethereum Mainnet');
  const block = await rpc('eth_getBlockByNumber', ['finalized', false]);
  const number = Number(block.number);
  const at = hex(number);
  const codeHash = async (address) => keccak256(await rpc('eth_getCode', [address, at]));
  const read = async (to, name, args = []) => abi.decodeFunctionResult(name,
    await rpc('eth_call', [{ to, data: abi.encodeFunctionData(name, args) }, at]))[0];

  if (await codeHash(TOKEN) !== TOKEN_CODE_HASH) throw new Error('Token code does not match');
  if (await read(TOKEN, 'symbol') !== 'ONE' || await read(TOKEN, 'decimals') !== 18n) {
    throw new Error('Token symbol or decimals do not match');
  }
  log(`Block:  ${number} (finalized) ${block.hash}`);
  log(`Wallet: ${EXPECTED_ETH_ADDRESS}`);
  log(`Token:  ${TOKEN} (ONE, 18 decimals, verified)`);

  const credits = discover ? await creditsFromLogs(rpc, number, chunk) : new Map();
  const addresses = new Set([...Object.keys(VAULTS), ...extra, ...credits.keys()].map((a) => getAddress(a)));

  const vaults = [];
  const rejected = [];
  for (const address of addresses) {
    const name = VAULTS[address] ?? 'discovered';
    if (await codeHash(address) !== VAULT_CODE_HASH) {
      if (VAULTS[address]) throw new Error(`${name} (${address}) code does not match the published vault`);
      rejected.push(address);
      continue;
    }
    const credit = await read(address, 'balanceOf', [EXPECTED_ETH_ADDRESS]);
    if (discover && credit !== (credits.get(address) ?? 0n)) {
      throw new Error(`${address}: credit does not reconcile with its events (incomplete RPC logs?)`);
    }
    const liquidity = await read(TOKEN, 'balanceOf', [address]);
    const governor = await read(address, 'governor');
    const feeBps = await read(address, 'feeBps');
    vaults.push({ name, address, credit, liquidity, governor, feeBps });
  }

  const eth = BigInt(await rpc('eth_getBalance', [EXPECTED_ETH_ADDRESS, at]));
  if ((await rpc('eth_getBlockByNumber', [at, false])).hash !== block.hash) {
    throw new Error('Block changed while reading');
  }

  for (const v of vaults) {
    log('');
    log(`${v.name}  ${v.address}  (code verified)`);
    log(`  Your credit:   ${formatUnits(v.credit, 18)} ONE`);
    log(`  Vault holds:   ${formatUnits(v.liquidity, 18)} ONE${v.liquidity < v.credit ? '  LESS THAN YOUR CREDIT' : ''}`);
    log(`  Governor:      ${v.governor}`);
    log(`  feeBps:        ${v.feeBps} (stored only; withdraw() does not use it)`);
  }
  for (const address of rejected) log(`\nREJECTED ${address}: not the published vault, do not use`);
  const total = vaults.reduce((sum, v) => sum + v.credit, 0n);
  log(`\nTotal credit in verified vaults: ${formatUnits(total, 18)} ONE`);
  log(`Wallet ETH for gas:              ${formatEther(eth)} ETH`);
  log(discover
    ? `Searched blocks ${START_BLOCK}-${number}; credits reconcile with events.`
    : 'INCOMPLETE: only the listed vaults were read; history was not searched or reconciled.');
  return { block: number, blockHash: block.hash, vaults, rejected, total, eth };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const discover = args[0] !== '--no-discovery';
    // After --no-discovery, any further arguments are vault addresses to check as well.
    if (discover && args.length) throw new Error('Usage: read-vaults.mjs [--no-discovery [vault ...]]');
    await readVaults({
      rpc: httpRpc(process.env.ETH_RPC_URL),
      discover,
      extra: args.slice(1),
      chunk: Number(process.env.LOG_CHUNK ?? 10_000),
    });
    console.log('Vault check:  PASS');
  } catch (error) {
    console.error(`Vault check:  FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
