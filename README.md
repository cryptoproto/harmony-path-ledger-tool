# Harmony Ledger recovery tool

## Why

If you used a Ledger on Harmony, your address came from the **Harmony derivation path**
(`m/44'/1023'/0'/0/0`). Your migrated ONE on **Ethereum Mainnet** sits at that same address, directly
or in a vault. MetaMask and Ledger Wallet do not offer this path, so they cannot move it. This tool
signs for that address with the **Eth Recovery** app on a Ledger Nano S Plus.

If those apps already show your ONE, you do not need this tool.

## What it does

| Action | ONE moves from | ONE moves to |
|---|---|---|
| **Withdraw** from a vault | your deposit in the vault | your Harmony-path address |
| **Transfer** to the Ethereum path | your Harmony-path address | your own normal address (`m/44'/60'/N'/0/0`), which those apps can use |

To get ONE from a vault to your normal address, withdraw first, then transfer. Each transaction needs
a little ETH for gas at the Harmony-path address and blind signing on the Ledger. The command line can
also deposit into a vault.

## Contents

| Folder | Contents |
|---|---|
| `src/` | The scripts. Generic code only. |
| `web/` | The web page. Generic code only. |
| `test/` | Tests and fixtures. No network, hardware or private settings needed: `npm test` |
| `docs/` | How each stage works and its limits |
| `private/` | Your settings (`my-config.mjs`), records, documents and archived transactions. Never share it. |

The code reads its settings from `private/my-config.mjs`, so it does not run without that file.

New here? Start with the [user guide](docs/USER-GUIDE.md).

There is also a web page for withdrawing and transferring (it can transfer USDT as well as ONE):
<https://cryptoproto.github.io/harmony-path-ledger-tool/>

Read [docs/WEB.md](docs/WEB.md) and the [user guide](docs/USER-GUIDE.md) first. **The tool is not
audited.** The page is built with `npm run build-web` from `web/` and needs no settings file.

## Commands

    npm run withdraw -- <step> <vault address> <amount>
    npm run approve  -- <step> <vault address> <amount>
    npm run deposit  -- <step> <vault address> <amount>
    npm run transfer -- <step> <amount>

Run one step at a time, with the same vault and amount: `prepare`, `sign --blind-signing`, `verify`,
`broadcast`. To deposit, finish all four with `approve`, then all four with `deposit`.

### All steps in one command (optional)

    npm run withdraw -- execute <vault address> <amount> --blind-signing
    npm run approve  -- execute <vault address> <amount> --blind-signing
    npm run deposit  -- execute <vault address> <amount> --blind-signing
    npm run transfer -- execute <amount> --blind-signing

This runs `prepare`, `sign`, `verify` and `broadcast` in order and stops at the first failure. You
still check the Ledger screens and type the confirmation phrase before anything is sent. A deposit is
still two commands: `approve`, then `deposit`.

The trade-off: the computer stays online while you sign. To sign offline, run the steps one at a
time. Blind signing is your decision; turn it off on the Ledger as soon as the command ends.

| Step | Needs | Details |
|---|---|---|
| prepare | network | `docs/PREPARE-WITHDRAWAL.md` |
| sign | Ledger, offline | `docs/SIGN-WITHDRAWAL.md` |
| verify | nothing | `docs/VERIFY-SIGNED.md` |
| broadcast | network | `docs/BROADCAST.md` |

Approve and deposit limits are in `docs/DEPOSIT.md`. `transfer` sends ONE to the single address set
as `TRANSFER_RECIPIENT` in `private/my-config.mjs`: see `docs/TRANSFER.md`.

`prepare` and `broadcast` need `ETH_RPC_URL`: set it in the shell, or once as a line
`ETH_RPC_URL=https://...` in `private/.env`. After a successful `broadcast` the transaction files are
moved to `private/archive/nonce-N/`. The longer commands (`prepare-withdrawal` and so on) still work,
but do not archive.
