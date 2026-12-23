// Ledger access for the web page. The transport is passed in (WebHID in the browser, a fake in the
// tests). Single device commands only: the signer kit's signTransaction() is not used, because it
// looks up metadata and can fall back to blind signing.
import {
  CommandResultStatus, DeviceActionStatus, DeviceManagementKitBuilder, GetAppAndVersionCommand,
} from '@ledgerhq/device-management-kit';
import { SignerEthBuilder } from '@ledgerhq/device-signer-kit-ethereum';
import { GetAppConfiguration } from '@ledgerhq/device-signer-kit-ethereum/internal/app-binder/command/GetAppConfigurationCommand.js';
import { SignTransactionCommand } from '@ledgerhq/device-signer-kit-ethereum/internal/app-binder/command/SignTransactionCommand.js';
import { firstValueFrom, filter, timeout } from 'rxjs';
import { formatEther, getAddress, getBytes } from 'ethers';
import { attachSignature, buildCall } from './core.mjs';

export const RECOVERY = { app: 'Eth Recovery', path: "44'/1023'/0'/0/0" };
// Eth Recovery also gives out standard Ethereum-path addresses, so the destination is read with it.
export const ethereumPath = (account) => {
  if (!Number.isInteger(account) || account < 0 || account > 99) throw new Error('Account number must be 0 to 99');
  return `44'/60'/${account}'/0/0`;
};
/** The account number as typed. An empty or malformed field is refused, never read as account 0. */
export function parseAccount(text) {
  if (!/^\d{1,2}$/.test(text ?? '')) throw new Error('Account number must be a whole number from 0 to 99');
  return Number(text);
}
const DEVICE_MODEL = 'nanoSP';

function within(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** SDK errors are often plain objects; keep only the tag, status code and message. */
export function describeError(error) {
  const parts = [error?._tag, error?.errorCode, error?.message ?? error?.originalError?.message];
  return parts.filter(Boolean).join(': ') || String(error);
}

/** Path (count, then big-endian indexes) followed by the transaction. Must fit in one command. */
export function signingData(path, unsigned) {
  const indexes = path.split('/').map(
    (part) => (parseInt(part, 10) + (part.endsWith("'") ? 0x80000000 : 0)) >>> 0);
  const head = new Uint8Array(1 + 4 * indexes.length);
  head[0] = indexes.length;
  const view = new DataView(head.buffer);
  indexes.forEach((index, i) => view.setUint32(1 + 4 * i, index));
  const data = Uint8Array.from([...head, ...getBytes(unsigned)]);
  if (data.length > 255) throw new Error('Transaction is too long for one command');
  return data;
}

/** The address at `path`. With `checkOnDevice` it waits for the user to approve it on the Ledger. */
async function deviceAddress(dmk, sessionId, path, ms, checkOnDevice) {
  // The empty context module makes any attempt to fetch signing metadata throw.
  const signer = new SignerEthBuilder({ dmk, sessionId }).withContextModule({}).build();
  const { observable, cancel } = signer.getAddress(path, { checkOnDevice, skipOpenApp: true });
  try {
    const state = await firstValueFrom(observable.pipe(
      filter((s) => [DeviceActionStatus.Completed, DeviceActionStatus.Error,
        DeviceActionStatus.Stopped].includes(s.status)),
      timeout({ first: ms }),
    ));
    if (state.status === DeviceActionStatus.Completed) return getAddress(state.output.address.toLowerCase());
    throw new Error(`Address request failed: ${describeError(state.error ?? { message: state.status })}`);
  } catch (error) {
    cancel();
    throw error;
  }
}

/**
 * Connects, requires the named app, has the user confirm the address at `path` on the device, runs
 * `use`, and always disconnects. `onAddress`, if given, receives the address before the device asks
 * for approval, so that the page can show what to compare with. `expect` ({ path, address }) refuses a
 * device that no longer gives that address, for example one unlocked with another passphrase. In a
 * browser this must be called straight from a click, because device discovery opens the browser's
 * device chooser.
 */
async function withLedger({ transportFactory, app, path, log, ms, onAddress, expect }, use) {
  const dmk = new DeviceManagementKitBuilder().addTransport(transportFactory).build();
  let sessionId;
  try {
    log(`Unlock the Ledger, open the "${app}" app and choose it in the browser window.`);
    const device = await within(firstValueFrom(dmk.startDiscovering({})), ms, 'finding a Ledger');
    if (device.deviceModel.model !== DEVICE_MODEL) {
      throw new Error(`Only the Nano S Plus is supported; found "${device.deviceModel.model}"`);
    }
    sessionId = await within(
      dmk.connect({ device, sessionRefresherOptions: { isRefresherDisabled: true } }), ms, 'connecting');
    const send = async (command, what) => {
      const result = await within(dmk.sendCommand({ sessionId, command }), ms, what);
      if (result.status !== CommandResultStatus.Success) {
        throw new Error(`${what} failed: ${describeError(result.error)}`);
      }
      return result.data;
    };
    const open = await send(new GetAppAndVersionCommand(), 'reading the open app');
    if (open.name !== app) throw new Error(`Open the "${app}" app on the Ledger (currently: "${open.name}")`);
    if (expect && await deviceAddress(dmk, sessionId, expect.path, ms, false) !== getAddress(expect.address)) {
      throw new Error('This Ledger no longer gives the address you connected. Check the passphrase, or '
        + 'press Disconnect and connect again');
    }
    const shown = onAddress ? await deviceAddress(dmk, sessionId, path, ms, false) : null;
    if (shown) onAddress(shown);
    log(`Check the address on the Ledger screen (path m/${path}), then approve it there.`);
    const address = await deviceAddress(dmk, sessionId, path, ms, true);
    if (shown && shown !== address) throw new Error('The Ledger approved a different address from the one shown');
    return await use({ address, send });
  } finally {
    try {
      if (sessionId) await within(dmk.disconnect({ sessionId }), 5000, 'disconnecting');
    } catch (error) {
      log(`Warning: disconnect failed: ${describeError(error)}`);
    }
    try {
      dmk.close();
    } catch (error) {
      log(`Warning: close failed: ${describeError(error)}`);
    }
  }
}

/** The address at `path`, after the user approved it on the device. */
export function readAddress({ transportFactory, app, path, log = () => {}, ms = 120_000, onAddress, expect }) {
  return withLedger({ transportFactory, app, path, log, ms, onAddress, expect }, ({ address }) => address);
}

/** What Eth Recovery's "Debug contracts" screens show for one 32-byte argument. */
export function screenParameter(word) {
  return word.match(/.{16}/g).map((group) => group.replace(/^(00)+/, '') || '00').join(':').toUpperCase();
}

/** The rows the user must compare with the device before approving. */
export function deviceScreens(tx, request) {
  const { wallet, counterparty, token } = buildCall(request);
  const labels = request.action === 'withdraw'
    ? ['amount', 'your address'] : ['the new address', 'amount'];
  return [
    ['Selector', tx.data.slice(2, 10).toUpperCase()],
    [`Field 1 (${labels[0]})`, screenParameter(tx.data.slice(10, 74))],
    [`Field 2 (${labels[1]})`, screenParameter(tx.data.slice(74))],
    ['From (your address)', wallet],
    ['Amount (ETH)', '0'],
    [request.action === 'withdraw' ? 'To (the vault)' : `To (the ${token.symbol} token, not the new address)`,
      request.action === 'withdraw' ? counterparty : tx.to],
    ['Max Fees (ETH)', `about ${formatEther(tx.gasLimit * tx.maxFeePerGas)} (the device may round)`],
  ];
}

/** Has the Ledger sign `unsigned` once at the Harmony path. Returns the signed transaction. */
export function sign({ transportFactory, unsigned, request, log = () => {}, ms = 600_000 }) {
  const payload = signingData(RECOVERY.path, unsigned); // before touching the Ledger
  return withLedger({ transportFactory, ...RECOVERY, log, ms }, async ({ address, send }) => {
    if (address !== getAddress(request.wallet)) {
      throw new Error('This Ledger address is not the one you connected; nothing was signed');
    }
    const { blindSigningEnabled } = await send(new GetAppConfiguration(), 'reading app settings');
    if (!blindSigningEnabled) throw new Error('The app reports blind signing as disabled; nothing was signed');
    log('Now compare every screen on the Ledger with the table. Reject if anything differs.');
    const signature = (await send(new SignTransactionCommand({
      serializedTransaction: payload, isFirstChunk: true,
    }), 'signing')).extract();
    if (!signature) throw new Error('The Ledger returned no signature');
    return attachSignature(unsigned, signature, request);
  });
}
