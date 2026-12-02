# Transferring ONE to another wallet

    npm run transfer -- prepare <amount>
    npm run transfer -- sign <amount> --blind-signing
    npm run transfer -- verify <amount>
    npm run transfer -- broadcast <amount>

## Setup

Set `TRANSFER_RECIPIENT` in `private/my-config.mjs` to the destination, in quotes, checksummed
(mixed case). Get it from Ledger Wallet with the official Ethereum app and verify it on the device.
It starts as `null`, which disables transfers. The address cannot be given on the command line.

## What is allowed

- A call to the ONE token: `transfer(recipient, amount)`, with the configured recipient only.
- The recipient cannot be this wallet, the token, a listed vault or the zero address. Preparation and
  broadcast also require that it has no contract code.
- Value 0 and the same gas and fee limits as withdrawals. No ETH is transferred.
- Broadcast confirmation is `broadcast transfer <amount> ONE`. The signed bytes are sent once.
- After mining, your balance must have fallen, and the recipient's risen, by exactly the amount.

## On the Ledger

| To | Amount | Selector | Field 1 | Field 2 |
|---|---|---|---|---|
| the ONE token | ETH 0 | `A9059CBB` | the new address | amount |

Blind signing and "Debug contracts" are needed, as for withdrawals; turn both off after signing. The
tool never enables or recommends blind signing.

## Limits

- Reject anything on the device that does not match the terminal.
- A transfer cannot be reversed. The tool cannot tell whether you control the destination: only
  your check on the device can. Start with 1 ONE.
- A contract check does not catch a mistyped or someone else's ordinary address.
