# Verifying a signed withdrawal

    npm run verify-signed-transaction -- --vault 0x... --amount 1

Reads `signed-transaction.json` and `unsigned-transaction.json`. No Ledger, no network; writes and
sends nothing. Exits non-zero on any failure. Type the vault and amount you intend.

`--approved` should point at the copy of `unsigned-transaction.json` **kept where it was prepared**,
not one that travelled back with the signed file. `--signed` names the other file. Add
`--max-fee-gwei` only if you prepared with more than 20.

## What is checked

- Both byte strings are canonically encoded EIP-1559 transactions.
- The signature recovers to your wallet over the approved bytes, and the signed payload is exactly
  those bytes (so nonce, gas limit and fees are the approved ones).
- Chain 1, the allowlisted vault you named, value 0, `withdraw(your amount, your wallet)`, no
  access list, gas and fees within policy.
- The signing hash, transaction hash and payload copy in the files match the bytes. Other fields
  are ignored.

## Limits

- It cannot tell whether the nonce is still unused, the wallet has ETH, the fee is still high
  enough, or the call would succeed. Broadcasting checks those over the network (see `BROADCAST.md`).
- If the same person or program can replace both files, only the vault, amount, wallet and fee
  policy still bind them.
