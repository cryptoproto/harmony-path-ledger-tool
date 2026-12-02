# Ledger SDK selection

## Decision

Use the Ledger Device Management Kit (DMK) with its Node HID transport and Ethereum signer kit.

| Package (exact pin) | Role |
| --- | --- |
| `@ledgerhq/device-management-kit` 1.12.0 | Device session and commands |
| `@ledgerhq/device-transport-kit-node-hid` 1.0.1 | USB HID |
| `@ledgerhq/device-signer-kit-ethereum` 1.18.3 | Ethereum `getAddress` and signing |
| `@ledgerhq/context-module` 2.9.0 | Required peer of the signer kit; not used |
| `ethers` 6.14.1 | RLP, Keccak-256, signer recovery; same copy the signer kit uses |
| `rxjs` 7.8.2 | Required peer of the DMK |

## Why not LedgerJS

`@ledgerhq/hw-transport-node-hid` and `-noevents` are marked deprecated on npm ("no longer
maintained"), naming the DMK transport as the replacement. `@ledgerhq/hw-app-eth` also depends
on `axios` and a domain-resolution service.

## How it is constrained

- `skipOpenApp: true`: the signer kit otherwise opens the app named "Ethereum". The script
  instead requires the running app to be named exactly `Eth Recovery` (the name in Ledger's
  app catalogue, manager.api.live.ledger.com).
- No `chainId` is passed to `getAddress`: passing one makes the signer kit fetch network
  metadata through the context module.
- The context module is replaced with an empty object, so any attempt to use it throws.
- Loaded with `require`: the DMK ES module build does not import under Node.

## Dependencies and install scripts

41 packages (see `package-lock.json`). Versions are pinned; install with `npm ci`.
`.npmrc` sets `ignore-scripts=true`. Two packages declare install scripts, both only to check
for or compile a native binary; both ship prebuilt binaries and load without the script:

- `node-hid` 3.4.0: `pkg-prebuilds-verify ./binding-options.js || node-gyp rebuild`
- `usb` 2.19.1: `node-gyp-build`

The tree includes network-capable code that this tool does not call: `ws` and Ledger's
manager API client (DMK), `ethers` providers and `crypto-js` (context module).

## Audit

- `ws` is overridden to 8.23.0 because `ethers` 6.14.1 pins a version with a high advisory.
- Remaining: moderate GHSA-w5hq-g745-h8pq in `uuid` 11.0.3 (reported against 7 packages that
  depend on it). It concerns v3/v5/v6 with a caller-supplied buffer. `uuid` 11.1.1 fixes it, but
  the two Ledger packages that use `uuid` pin 11.0.3 exactly, and they call only `v4` (random
  session ids), which is not affected. It is left as is, so the installed tree stays the one tested
  on hardware. Do not run `npm audit fix --force`: it replaces the Ledger packages.

## Verified on hardware

On a Nano S Plus with Eth Recovery 1.13.0, the address check and the signing test both passed at
the Harmony path.

## Signing

`test-ledger-signing.mjs` does not call the signer kit's `signTransaction`, which fetches app
configuration and signing metadata and can fall back to blind signing. It sends the kit's
`SignTransactionCommand` once (an internal module, so re-check it on any version change).

A passing signing test says nothing about contract calls; see `PREPARE-WITHDRAWAL.md`.
