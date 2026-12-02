# Vault verification

## Running it

    ETH_RPC_URL=https://your-endpoint npm run read-vaults

The endpoint must allow `eth_getLogs` from block 26,000,000 onward. Set `LOG_CHUNK` (blocks per
request, default 10000) to fit its limit. Without such an endpoint,
`npm run read-vaults -- --no-discovery [vault ...]` reads only the vaults listed in
`private/my-config.mjs` and any extra addresses given, and reports itself INCOMPLETE.

## What was checked (public RPC and public sources)

- Each listed vault's runtime code equals the published `GovernorDelegator` build with
  the token written into its `asset` slots, so each is that code and not a proxy.
- The published source was not recompiled here.
- `withdraw(uint256 amount, address delegator)` debits the caller's credit and transfers the
  token to `delegator`. It applies no fee and no delay; `feeBps` is stored but unused by it.
  This is not ERC-4626, whatever the migration FAQ says.
- Token `0xFf74...16b3`: symbol ONE, 18 decimals, empty EIP-1967 slot, exact source match on
  Sourcify (`HarmonyONEToken`, Solidity 0.8.36). The source is a fixed-supply
  ERC-20 with no owner, pause, blocklist, minting or transfer fee. `transferFrom` leaves an
  unlimited (max uint256) allowance unchanged; this tool only ever approves exact amounts.

## Limits

- One RPC is trusted. It could omit events for a vault the script never otherwise hears of.
- A public node is enough for `--no-discovery`.
- The published deployment CSVs omit Safe-deployed vaults, so they are not used for discovery.

## Where your settings live

Your addresses, derivation path and vault list are in `private/my-config.mjs`; the other scripts are
generic. The tests use their own made-up settings in `test/fixtures/my-config.mjs`.
