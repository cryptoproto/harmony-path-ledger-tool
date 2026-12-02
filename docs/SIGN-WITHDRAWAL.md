# Signing a withdrawal

    npm run sign-withdrawal-offline -- --vault 0x... --amount 1 --blind-signing

Reads `unsigned-transaction.json`, writes `signed-transaction.json` (never overwrites it).
No network, no broadcasting. Add `--max-fee-gwei` only if you prepared with more than 20.

## Blind signing

Signing needs blind signing on the Ledger. Using it is your decision; the tool never enables or
recommends it. If you do, follow all the steps below.

## Steps

1. Take the computer offline. The script uses no network but cannot enforce that.
2. On the Ledger, in Eth Recovery, turn on "Blind signing" and "Debug contracts".
3. Run the command, typing the vault and amount you intend, not copying them from the file.
4. On the Ledger, compare the selector, both fields, destination and max fees with the terminal.
   Reject on any difference, or if the selector and fields do not appear.
5. Turn both settings off, whether signing passed or failed.

## What is checked

- The bytes are an unsigned EIP-1559 call on chain 1 to the allowlisted vault you named, value 0,
  with calldata exactly `withdraw(your amount, your wallet)`, within the fee and gas limits.
- The file's `signingHash` matches the bytes. Its other fields are ignored.
- Eth Recovery is open, the device address matches (confirmed on screen), and the app reports
  blind signing as enabled.
- The signature recovers to your wallet over exactly the approved bytes.

## Limits

- The app does not report whether "Debug contracts" is on. Only your reading of the screen shows it.
- The nonce is not expected on the device; it is shown in the terminal only.
- `signed-transaction.json` can be broadcast by anyone who has it, as long as the nonce is unused
  and the wallet has ETH for gas. Any other transaction from the wallet makes it stale.
- Verify the result next (see `VERIFY-SIGNED.md`), then broadcast (see `BROADCAST.md`).
