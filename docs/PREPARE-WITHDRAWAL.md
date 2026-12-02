# Preparing a withdrawal

    ETH_RPC_URL=https://your-endpoint npm run prepare-withdrawal -- --vault 0x... --amount 1

Writes `unsigned-transaction.json` and never overwrites it. Nothing is signed or sent.
`--max-fee-gwei` defaults to 20 and cannot exceed 100; the tip is capped at 2 gwei.

- One EIP-1559 `withdraw(amount, your wallet)` call, value 0, to one of the vaults in `private/my-config.mjs`.
- The nonce is fixed in the file: any other transaction from the wallet makes it stale.
- Asset movements are checked only if the RPC offers `eth_simulateV1`; otherwise the output and
  file say they were not.
- One RPC is trusted. It learns the wallet, vault and amount.

## Contract-call signing test

    npm run test-ledger-withdraw

Signs a `withdraw(1 ONE, your wallet)` call to the test vault as EIP-1559 with nonce 2^64-1, so it
can never execute. No network; the signature is discarded. It refuses to run if the app reports
blind signing as enabled. If the Ledger refuses the call or asks for blind signing, do not enable it.

## What Eth Recovery requires

Observed with Eth Recovery 1.13.0 on a Nano S Plus:

- With blind signing off, the test call is refused with `6a80`, and the device shows "Blind signing
  must be enabled in settings".
- With "Blind signing" and "Debug contracts" on, the call is signed, and the selector and both
  arguments appear in raw hex, so the amount and recipient can be checked on the device. Without
  those screens they cannot.

To see this with the never-executable test (blind signing is your decision; turn both settings off
afterwards):

    npm run test-ledger-withdraw -- --blind-signing

## Why there is no other way to sign

From LedgerHQ/app-ethereum source (`recovery_legacy_app` branch, 42d2a6f3, version 1.13.0) and
public issues. That the installed app is built from this source is assumed, not verified.

- Eth Recovery has no generic (ERC-7730) clear signing; that arrived in 1.14.0. It handles
  plugins, but none is known for these vaults.
- Any calldata is refused unless blind signing is enabled. The Harmony app reportedly
  also required blind signing on the Harmony chain.
- Ledger's "Harmony" app only signs chain 1666600000, so it cannot sign for Mainnet.
- github.com/polymorpher/harmony-migration issue 15: a Ledger holder on the Harmony path reports
  the same block. Issue 8 reports that the standard Ethereum app refuses the 1023 path.
