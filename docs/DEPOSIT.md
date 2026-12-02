# Approving and depositing

    npm run prepare-withdrawal      -- --action approve --vault 0x... --amount 1
    npm run sign-withdrawal-offline -- --action approve --vault 0x... --amount 1 --blind-signing
    npm run verify-signed-transaction -- --action approve --vault 0x... --amount 1
    npm run broadcast-withdrawal    -- --action approve --vault 0x... --amount 1

Then the same with `--action deposit`. `ETH_RPC_URL` is needed for prepare and broadcast.

## What is allowed

- Only vaults in `private/my-config.mjs`, with the published vault code.
- `approve`: sent to the ONE token, naming that vault as spender, for exactly the amount.
- `deposit`: sent to the vault, crediting your wallet. Preparation and broadcast require the approved
  amount to equal the deposit, so nothing stays approved afterwards.
- Value 0 and the same gas and fee limits as withdrawals. No unlimited approval. Moving ONE to another wallet is a separate action: `TRANSFER.md`.
- Broadcast confirmation is `broadcast approve <amount> ONE` or `broadcast deposit <amount> ONE`.

## On the Ledger

| Action | To | Selector | Field 1 | Field 2 |
|---|---|---|---|---|
| approve | the ONE token | `095EA7B3` | the vault | amount |
| deposit | the vault | `6E553F65` | amount | your wallet |

Blind signing and "Debug contracts" are needed, as for withdrawals; turn both off after each
signature. The tool never enables or recommends blind signing.

## Limits

- Compare every Ledger screen with the terminal and reject anything that does not match.
- An approval stays until the deposit uses it. This tool cannot set it back to zero; if you approve
  and do not deposit, the vault code has no way to take it other than your own `deposit` call.
- A successful deposit says nothing about rewards.
