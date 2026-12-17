# Web page

A static page with two actions of the command-line tool, for the same Ledger setup:

- **Withdraw from a vault** to your Harmony-path address (`m/44'/1023'/0'/0/0`).
- **Transfer ONE or USDT** to your own Ethereum-path address (`m/44'/60'/N'/0/0`).

It does not approve or deposit; use the command line for that. The warnings in the
[user guide](USER-GUIDE.md) apply.

## Using it

Needs Chrome, Edge or Brave on a computer (WebHID), a Nano S Plus, the **Eth Recovery** app, and a
little ETH at the Harmony-path address for gas.

1. **Connect Ledger** with Eth Recovery open. Approve the address on the device and check that the
   `one1...` form shown is yours.
2. **Withdraw:** paste the vault address and press **Check vault**. The page accepts only the
   published vault code. That does not tell you whose vault it is: compare the address with the
   operator's announcement.
3. **Transfer:** open the **Ethereum** app, choose the account number, press **Read destination from
   Ledger** and verify the address on the device. Then reopen Eth Recovery. The destination cannot be
   typed. Unlock with the passphrase choice under which you want to receive: the address belongs to
   that choice, so without the same passphrase you cannot reach the ONE. Compare it with an account
   you can open, and tick the box.
   Choose the **token** first: ONE, or USDT (Tether's Ethereum contract, 6 decimals). **All** fills
   in your whole balance of it. For USDT the device's **To** row is the USDT contract.
4. **Prepare and simulate**, turn on **Blind signing** and **Debug contracts**, compare every screen
   with the table, and sign. Turn both settings off.
5. Type the phrase shown and press **Send**.

If the result of a send is unknown, the page keeps the transaction and blocks preparing another.
Check the hash, then press **Send** again (it can only send the same signed transaction), or press
**I have checked it, continue**. Reloading the page drops the signed transaction but keeps the hash.

Try 1 ONE first.

## Differences from the command line

| | Command line | Web page |
|---|---|---|
| Vaults | only those in your settings file | any address with the published vault code |
| Wallet address | fixed in your settings file | read from the connected Ledger |
| Transfer destination | `TRANSFER_RECIPIENT` | read from the Ledger's Ethereum app |
| Offline signing | possible | no |
| Records | archived files | only the last unconfirmed transaction hash, in the browser |

## Trust

- Whoever can change the published page can change what it asks you to sign. The Ledger screen is
  the check: reject anything that differs from your own addresses and amount.
- Browser storage and the USB permission belong to the whole web address. Every page published at the
  same `<user>.github.io` shares them, so publish nothing there that you do not trust, or use a custom
  domain.
- Browser extensions can read and change pages. Use a browser profile without them.
- The RPC provider is trusted for balances, nonce and simulation. Text it sends back is shown as
  `your RPC said: "..."`: those are its words, not this page's. If it cannot preview the movements,
  the page says so when preparing and again when sending.
- All code is bundled into one unminified `app.js`; the page loads nothing from other sites. Its only
  connections are to the RPC URL you enter.
- The bottom of the page shows the commit it was built from. A changed page could show any value, so
  this identifies a version; it does not prove it.

## Build and publish

    npm ci
    npm test
    npm run build-web

The result is in `dist/`. To try it locally, serve that folder on localhost (WebHID does not work
from a `file://` page):

    python3 -m http.server 8766 --bind 127.0.0.1 --directory dist

To publish on GitHub Pages: in the repository, set **Settings > Pages > Source** to **GitHub
Actions**. Under **Settings > Environments > github-pages**, add a required reviewer and allow
deployment from tags matching `v*` only. Then push a version tag:

    git tag -a v0.1.0 -m v0.1.0
    git push origin v0.1.0

`.github/workflows/pages.yml` tests and builds every push to `main`, but deploys only a `v*` tag, after
approval under **Actions**. A private repository needs a paid GitHub plan for Pages, and the published
page is public either way.

## What has been tested

- Automated tests with a fake Ledger and a fake chain, and the page in a browser with both simulated.
- On a real Nano S Plus over WebHID, on Ethereum Mainnet, with the page served locally: a **vault
  withdrawal** and a **transfer** to an Ethereum-path address.
