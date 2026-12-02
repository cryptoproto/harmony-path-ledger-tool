# Broadcasting a withdrawal

    ETH_RPC_URL=https://your-endpoint npm run broadcast-withdrawal -- --vault 0x... --amount 1

Reads `signed-transaction.json` and `unsigned-transaction.json` (`--signed`, `--approved` and
`--max-fee-gwei` as in `VERIFY-SIGNED.md`). No Ledger. Run it yourself in a terminal: it sends
only after you type `broadcast <amount> ONE`, and there is no flag to skip that.

## Before sending

- All the checks in `VERIFY-SIGNED.md`.
- Chain 1, token and vault code, nonce unused with nothing else pending, vault credit and
  liquidity, enough ETH for the maximum cost, current base fee within the signed max fee.
- `eth_call` and gas estimate succeed; asset movements are checked if the RPC offers
  `eth_simulateV1`, otherwise the output says they were not.
- The chain checks run again after you confirm.

## After sending

- The receipt succeeded, its events are exactly one ONE `Transfer` to you and one `Withdraw`, and
  your vault credit fell by the amount between the previous block and that one.
- `broadcast-<transaction hash>.json` records the hash (written before sending) and the outcome.

## If it does not finish

The bytes are sent once. There is no retry and no replacement. After a timeout or error, run the
same command again: if the network knows the transaction, it is only checked, not sent. If it does
not, all checks run again and you are asked to confirm again. A reverted transaction uses up the
nonce and the gas.

## Limits

- One RPC is trusted. It learns the transaction, and your IP address along with it.
- One confirmation only; finality is not awaited. Check the hash on an explorer later.
- The balance comparison needs recent historical state; a much later re-check on a non-archive
  node can fail on that step even though the withdrawal succeeded.
- Other changes to your credit in the same block make the comparison fail; check by hand.
- Start with a small amount and confirm the result before withdrawing more.
