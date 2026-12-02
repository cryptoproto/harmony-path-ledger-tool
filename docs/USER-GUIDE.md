# User guide

Move migrated ONE on Ethereum Mainnet when it sits at a Ledger address on the **Harmony derivation
path** (`m/44'/1023'/0'/0/0`), which MetaMask and Ledger Wallet do not offer.

- [1. Simpler approach](#1-simpler-approach): one command per task
  - [1.1 Withdraw from a vault](#11-withdraw-from-a-vault-to-your-harmony-path-address)
  - [1.2 Transfer to an Ethereum-path address](#12-transfer-to-your-ethereum-path-address)
  - [1.3 Deposit to a vault](#13-deposit-to-a-vault-of-your-choice)
- [2. Detailed approach](#2-detailed-approach): four commands per task

## Read this first

> **Use at your own risk.** This is unofficial software, not affiliated with or endorsed by Harmony
> or Ledger, and not independently audited. It signs real transactions that cannot be reversed, and
> it needs blind signing on the Ledger. You can lose your funds. Check the code, the vault addresses
> and every device screen yourself. No warranty and no support.
>
> **Blind signing relies on your eyes.** If your computer were compromised, the terminal could show
> false "expected" values. Your protection is knowing your own addresses and amount, and reading the
> Ledger screen.
>
> **The RPC provider is trusted** for balances, nonce and simulation. A dishonest one could waste gas,
> capped at about 0.003 ETH per transaction by default, but cannot redirect funds.
>
> **Never type your recovery phrase, private key, PIN or passphrase into this tool, your computer or
> any website.** Nothing here ever needs them there.

- **Do you need this tool?** If your ONE is already at a normal Ethereum address (MetaMask or Ledger
  Wallet shows it), you do not. Use those apps and the vault website.
- **Tested on one setup only:** Ledger Nano S Plus (the tool refuses other models), OS 1.7.0, Eth
  Recovery 1.13.0, macOS, Node v23.11.0.
- Words in `<angle brackets>` are yours to replace. Do not type the brackets.

## Setup (once)

### A. Computer

1. Install [Node.js](https://nodejs.org) (tested with v23.11.0).
2. Get the project folder, open a terminal in it, and install the exact locked versions:

       npm ci

   Warnings about `crypto-js` and a few "moderate" issues are expected (see `SDK-SELECTION.md`).
   Do **not** run `npm audit fix --force`: it changes the Ledger libraries.

### B. Ledger

1. Install the official **Eth Recovery** app from Ledger Wallet. It may be listed only after turning
   on Developer Mode (Ledger Wallet 2.32 or later: tap the version number in the settings), under
   My Ledger. Install no custom apps or firmware, and check Ledger's own support pages if the steps
   differ.
2. Unlock the Ledger **the same way you did when you used your Harmony address**: with or without a
   passphrase. A different choice gives different addresses.

### C. Your Ethereum form of the Harmony address

Your `one1...` address and your migrated Ethereum address are the same 20 bytes. Convert it:

    node --input-type=module -e 'import {decodeHarmonyAddress, toEthHex} from "./src/harmony-address.mjs"; console.log(toEthHex(decodeHarmonyAddress(process.argv[1])))' <your one1 address>

It prints a lowercase `0x...` address. Search it on [etherscan.io](https://etherscan.io). The
migrated ONE token is `0xFf74317E948695297acb79Cb2De06111F5Cc16b3`; other tokens named "ONE" are not
the same.

### D. Your settings file

Create `private/my-config.mjs` (make the `private` folder first) with:

```js
export const HARMONY_ADDRESS = '<your one1 address>';
export const EXPECTED_ETH_ADDRESS = '<the lowercase 0x address from step C>';
export const DERIVATION_PATH = "44'/1023'/0'/0/0";

// Vaults the tool may use. Checksummed (mixed case) address, then any name you like.
export const VAULTS = {
  '<vault address>': '<vault name>',
};

// Destination for "transfer" (section 1.2). Leave null until then.
export const TRANSFER_RECIPIENT = null;

// Used by the optional Ledger test; one of the addresses in VAULTS.
export const TEST_VAULT = '<vault address>';
```

A vault's address is the last part of its page link, `https://migrate.country/vault/0x...`. Compare it
with the vault's own announcement. Anyone can create a look-alike website, so check the web address.

### E. An RPC URL

The `prepare` and `broadcast` stages talk to Ethereum through an RPC provider. Either works:

- **No sign-up:** `https://ethereum-rpc.publicnode.com`
- **Free account:** create a key at [Infura](https://docs.infura.io/get-started/infura/); the URL is
  `https://mainnet.infura.io/v3/<your key>`. Free plans limit how fast you can ask.

Create `private/.env` containing one line, with no spaces and no quotes:

    ETH_RPC_URL=https://ethereum-rpc.publicnode.com

The provider learns your wallet address and could report false information. Keep a URL containing a
key private. A variable already set in your terminal takes priority over this file.

### F. Check everything before moving anything

1. The two forms of your address match (should end `Verification: PASS`):

       npm run verify-address

2. The Ledger holds that address. Unlock it, open **Eth Recovery**, close Ledger Wallet, then:

       npm run check-ledger-address

   Compare the address on the device. If it fails, stop: wrong passphrase choice, path or app.
3. Your vaults use the published vault code, and show your balance in each:

       node --env-file=private/.env src/read-vaults.mjs --no-discovery

   Do not use a vault that fails. To search for vaults you forgot, use `npm run read-vaults` after
   `export ETH_RPC_URL=...`; it needs a provider that allows history searches.

### G. ETH for gas

Your Harmony-path address needs a little **ETH on Ethereum Mainnet**. Send it from an exchange or
another wallet. About 0.001 ETH covered several transactions when this was written; prices change.
Check the balance on etherscan.io.

## Signing on the Ledger (applies to every task)

The Ledger cannot describe these calls in plain words, so it needs **blind signing**. The tool never
enables or recommends it; using it is your decision.

1. In **Eth Recovery** settings, turn on **Blind signing** and **Debug contracts**.
2. Compare **every character** on the device with what the terminal prints. Addresses may be
   shortened with "...".
3. **Reject** if anything differs, or if the selector and both fields do not appear.
4. Turn **both settings off** as soon as the command ends, whether it passed or failed.

## 1. Simpler approach

One command runs four stages: prepare, sign on the Ledger, verify, broadcast. It stops at the first
failure. Before sending, it asks you to type a phrase exactly (copy and paste it).

The trade-off: your computer stays online while you sign. For offline signing use
[section 2](#2-detailed-approach).

`--blind-signing` is required, and states that you chose to turn blind signing on.

### 1.1 Withdraw from a vault to your Harmony-path address

The ONE returns to the same address that deposited it. It cannot go anywhere else.

1. Find your balance in the vault (setup step F.3, "Your credit").
2. Ledger: unlocked, **Eth Recovery** open, Ledger Wallet closed, signing settings on.
3. Run:

       npm run withdraw -- execute <vault address> <amount> --blind-signing

   | Argument | Meaning |
   |---|---|
   | `<vault address>` | the vault, as listed in `VAULTS` |
   | `<amount>` | ONE, plain digits, no commas. All of it: copy every decimal of "Your credit" |

4. Confirm your address on the device, then check:

   | Screen | Should be |
   |---|---|
   | Selector | `00F714CE` |
   | Field 1 | the amount, as printed |
   | Field 2 | your address, as printed |
   | Amount (ETH) | 0 |
   | To | the vault |

5. Type `broadcast <amount> ONE` when asked.
6. Success ends with `Reconciled:` and `Broadcast: PASS`.

**Try 1 ONE first.**

### 1.2 Transfer to your Ethereum-path address

Moves ONE from the Harmony path to a normal Ethereum address, which MetaMask and the vault website can
use.

1. **Get the new address.** Install the **Ethereum** app. In Ledger Wallet, add an Ethereum account,
   choose **Receive**, and **verify the address on the device**. Note the passphrase choice and the
   path (MetaMask calls it "Ledger Live": `m/44'/60'/N'/0/0`).
2. Put it in `private/my-config.mjs`, with upper and lower case exactly as shown:

       export const TRANSFER_RECIPIENT = '0x...';

   **ONE sent to a wrong address is lost.** The address cannot be typed on the command line.
3. Ledger: switch to **Eth Recovery** (you are signing from the old address), signing settings on.
4. Run, with 1 ONE first:

       npm run transfer -- execute <amount> --blind-signing

   For everything, use your exact balance with every decimal.
5. Check on the device:

   | Screen | Should be |
   |---|---|
   | Selector | `A9059CBB` |
   | Field 1 | **your new address**: read all of it |
   | Field 2 | the amount, as printed |
   | Amount (ETH) | 0 |
   | To | the ONE token `0xFf74317E948695297acb79Cb2De06111F5Cc16b3` (not your new address) |

6. Type `broadcast transfer <amount> ONE` when asked.
7. Check the new address. MetaMask: import the token above. Ledger Wallet does not display it.

Before moving everything, prove you can use the new address: deposit and withdraw 1 ONE on the vault
website. It needs its own ETH. Ask your vault operator whether rewards depend on your old address.

### 1.3 Deposit to a vault of your choice

This deposits **from your Harmony-path address**. (From an Ethereum-path address, use the vault
website instead.)

Before you start:

- Ask the operator whether new deposits earn rewards and how they are paid. A successful deposit says
  nothing about that. Read the governor agreement yourself.
- Add the vault to `VAULTS` and run setup step F.3. Only use it if its code is verified.
- **Never send ONE straight to a vault with an ordinary transfer: it is permanently lost.**

A deposit is **two transactions**: approve the exact amount, then deposit it.

1. Ledger: unlocked, **Eth Recovery** open, signing settings on.
2. Approve:

       npm run approve -- execute <vault address> <amount> --blind-signing

   | Screen | Should be |
   |---|---|
   | Selector | `095EA7B3` |
   | Field 1 | the vault |
   | Field 2 | the amount |
   | Amount (ETH) | 0 |
   | To | the ONE token (not the vault) |

   Type `broadcast approve <amount> ONE`.
3. Deposit, with the **same vault and amount**:

       npm run deposit -- execute <vault address> <amount> --blind-signing

   | Screen | Should be |
   |---|---|
   | Selector | `6E553F65` |
   | Field 1 | the amount |
   | Field 2 | your address |
   | Amount (ETH) | 0 |
   | To | the vault |

   Type `broadcast deposit <amount> ONE`.
4. Turn the signing settings off. Setup step F.3 shows your credit once the block is final (about 15
   minutes).

**Try 1 ONE, then withdraw it (1.1), before depositing more.** Do not leave an approval without its
deposit: this tool cannot reset it to zero.

## If something stops

| Message | What to do |
|---|---|
| `Device is locked`, or wrong app | Unlock and open Eth Recovery, then run again |
| `blind signing as disabled` | Turn it on, if you choose to |
| `Stopped at "sign"` or `"verify"` | Nothing was sent. Follow the command it prints |
| `Stopped at "broadcast"` | **Do not prepare or sign again.** Run the printed broadcast command; it checks whether the transaction is already known |
| `left from an earlier attempt` | Finish that attempt step by step, or move the file away once sure it was never broadcast |
| `RPC ... failed: HTTP 429` | The provider's rate limit. Wait a minute, or use another provider |
| `RPC ... failed: HTTP ...` (other) | The provider refused or is down. Check the URL and key, or use another provider |
| `exceed the cap`, or base fee above the max fee | Wait, or add `--max-fee-gwei <number>` (at most 100) |
| `Movements: NOT CHECKED` | Not an error: your provider cannot preview transfers |

After a successful broadcast the transaction files move to `private/archive/nonce-N/`.

## 2. Detailed approach

Instead of one command, run four. Replace `execute` with each step in turn, using the same vault and
amount every time:

    npm run withdraw -- prepare <vault address> <amount>
    npm run withdraw -- sign <vault address> <amount> --blind-signing
    npm run withdraw -- verify <vault address> <amount>
    npm run withdraw -- broadcast <vault address> <amount>

The same applies to `approve` and `deposit`. For `transfer` there is no vault address:

    npm run transfer -- prepare <amount>
    npm run transfer -- sign <amount> --blind-signing
    npm run transfer -- verify <amount>
    npm run transfer -- broadcast <amount>

| Step | Network | Ledger | What it does |
|---|---|---|---|
| prepare | yes | no | builds and simulates the unsigned transaction |
| sign | **can be offline** | yes | signs it |
| verify | no | no | independently checks the signed bytes |
| broadcast | yes | no | asks for the phrase, sends once, checks the result |

You can disconnect the network before `sign` and reconnect before `broadcast`, and review each result
before going on. Device screens and confirmation phrases are the same as in section 1.

## Note on tests

`npm test` needs no Ledger, no network and no settings of yours: it uses the made-up addresses in
`test/fixtures/my-config.mjs` and never reads `private/`. All tests should pass. They check the code,
not your device or your settings; for those, use setup step F.
