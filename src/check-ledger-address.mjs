// Confirm the Ledger derives the expected address at the Harmony path.
// Reads an address only. Signs nothing, uses no network, takes no arguments.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EXPECTED_ETH_ADDRESS, DERIVATION_PATH } from '../private/my-config.mjs';

// require, not import: the Device Management Kit's ES module build does not load in Node.
const require = createRequire(import.meta.url);
const {
  DeviceManagementKitBuilder, DeviceActionStatus, GetAppAndVersionCommand,
  CommandResultStatus, UserInteractionRequired,
} = require('@ledgerhq/device-management-kit');
const { SignerEthBuilder } = require('@ledgerhq/device-signer-kit-ethereum');
const { firstValueFrom, filter, tap, timeout } = require('rxjs');

export const APP_NAME = 'Eth Recovery';
const DEVICE_MODEL = 'nanoSP';

export function within(promise, ms, what) {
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

async function confirmedAddress(dmk, sessionId, log, ms) {
  // The empty context module makes any attempt to fetch signing metadata throw.
  const signer = new SignerEthBuilder({ dmk, sessionId }).withContextModule({}).build();
  // No chainId: passing one would make the signer kit look up network metadata.
  const { observable, cancel } = signer.getAddress(DERIVATION_PATH, {
    checkOnDevice: true,
    skipOpenApp: true,
  });
  let prompted = false;
  try {
    const state = await firstValueFrom(observable.pipe(
      tap((s) => {
        if (!prompted && s.status === DeviceActionStatus.Pending
            && s.intermediateValue.requiredUserInteraction === UserInteractionRequired.VerifyAddress) {
          prompted = true;
          log('Check the address on the Ledger screen, then approve or reject it there.');
        }
      }),
      filter((s) => [DeviceActionStatus.Completed, DeviceActionStatus.Error,
        DeviceActionStatus.Stopped].includes(s.status)),
      timeout({ first: ms }),
    ));
    if (state.status === DeviceActionStatus.Completed) return state.output.address;
    throw new Error(`Address request failed: ${describeError(state.error ?? { message: state.status })}`);
  } catch (error) {
    cancel();
    throw error;
  }
}

/**
 * Resolves only if the user approved on the device and the address matches. Always disconnects.
 * `afterVerified` runs on the same session, only once the address has been verified.
 */
export async function checkLedgerAddress({
  transportFactory, log = console.log, ms = 120_000, afterVerified,
}) {
  const dmk = new DeviceManagementKitBuilder().addTransport(transportFactory).build();
  let sessionId;
  try {
    log(`Unlock the Ledger and open the "${APP_NAME}" app. Close Ledger Wallet / Ledger Live.`);
    const device = await within(firstValueFrom(dmk.startDiscovering({})), ms, 'finding a Ledger');
    if (device.deviceModel.model !== DEVICE_MODEL) {
      throw new Error(`Expected a Nano S Plus, found model "${device.deviceModel.model}"`);
    }
    sessionId = await within(
      dmk.connect({ device, sessionRefresherOptions: { isRefresherDisabled: true } }),
      ms, 'connecting',
    );

    const app = await within(
      dmk.sendCommand({ sessionId, command: new GetAppAndVersionCommand() }),
      ms, 'reading the open app',
    );
    if (app.status !== CommandResultStatus.Success) {
      throw new Error(`Could not read the open app: ${describeError(app.error)}`);
    }
    if (app.data.name !== APP_NAME) {
      throw new Error(`Open the "${APP_NAME}" app (currently: "${app.data.name}")`);
    }
    log(`App:              ${app.data.name} ${app.data.version}`);
    log(`Derivation path:  m/${DERIVATION_PATH}`);
    log(`Expected address: ${EXPECTED_ETH_ADDRESS} (letter case on screen may differ)`);

    const address = await confirmedAddress(dmk, sessionId, log, ms);
    log(`Ledger address:   ${address}`);
    if (address.toLowerCase() !== EXPECTED_ETH_ADDRESS) {
      throw new Error('Ledger address does not match the expected address');
    }
    await afterVerified?.({ dmk, sessionId });
    return address;
  } finally {
    // Cleanup failures must not replace the real result or error.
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

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let code = 1;
  try {
    const { nodeHidTransportFactory } = require('@ledgerhq/device-transport-kit-node-hid');
    await checkLedgerAddress({ transportFactory: nodeHidTransportFactory });
    console.log('Verification:     PASS');
    code = 0;
  } catch (error) {
    console.error(`Verification:     FAIL: ${describeError(error)}`);
  }
  // The USB hotplug listeners would otherwise keep Node running.
  process.exit(code);
}
