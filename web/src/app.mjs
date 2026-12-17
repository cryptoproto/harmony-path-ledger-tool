// Page wiring. Holds the session in memory only; every text is set with textContent.
import { webHidTransportFactory } from '@ledgerhq/device-transport-kit-web-hid';
import { formatEther, formatUnits } from 'ethers';
import {
  TOKENS, broadcast, checkRecipient, confirmationPhrase, exactAmount, exactOne, httpRpc, plainError, prepare, readVault, readWallet,
  roundedOne, toHarmonyAddress,
} from './core.mjs';
import {
  ETHEREUM_APP, RECOVERY, describeError, deviceScreens, ethereumPath, parseAccount, readAddress, sign,
} from './ledger.mjs';

const $ = (id) => document.getElementById(id);
const transportFactory = webHidTransportFactory;
const state = {
  wallet: null, action: 'withdraw', token: 'ONE', vault: null, recipient: null,
  balances: null, recipientBalances: null, // { one, usdt } once read
  prepared: null, signed: null, busy: false,
  unresolved: null, // hash of a transaction that may have been sent and has no confirmed result
};
const PENDING = 'harmony-path-ledger-tool:last-unconfirmed';

const etherscan = (hash) => `https://etherscan.io/tx/${hash}`;

// The line under the button whose operation is running, so that it is seen where the user is looking.
let near = null;

function feedbackFor(button) {
  const anchor = button.closest('.row') ?? button;
  let line = anchor.nextElementSibling;
  if (!line?.classList.contains('feedback')) {
    line = element('p', '');
    line.setAttribute('role', 'status');
    anchor.after(line);
  }
  line.className = 'note feedback';
  return line;
}

function clearFeedback() {
  for (const line of document.querySelectorAll('.feedback')) line.replaceChildren();
}

/** Adds a Status line; with `hash`, it ends with the transaction's Etherscan link. */
function log(text, kind = '', hash = null) {
  const item = document.createElement('li');
  item.textContent = text;
  item.className = kind;
  if (hash) {
    const link = element('a', hash);
    link.href = etherscan(hash);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    item.append(' Transaction: ', link);
  }
  $('log').append(item);
  $('latest').replaceChildren(...item.cloneNode(true).childNodes);
  $('latest').className = kind;
  if (near) {
    near.replaceChildren(...item.cloneNode(true).childNodes);
    near.className = `note feedback ${kind}`;
  }
}

const rpc = () => httpRpc($('rpc').value.trim());

function list(target, rows, cell) {
  target.replaceChildren(...rows.flatMap(([name, value]) => cell(name, value)));
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

/** The typed phrase without stray spaces. Letters and numbers must still match exactly. */
const typedPhrase = () => $('phrase').value.trim().replace(/\s+/g, ' ');

function refresh() {
  for (const control of document.querySelectorAll('button, input, select')) control.disabled = state.busy;
  $('sign').disabled = state.busy || !$('blind').checked;
  const matches = Boolean(state.signed) && typedPhrase() === confirmationPhrase(state.signed.request);
  $('send').disabled = state.busy || !matches;
  $('phrase-hint').hidden = matches || typedPhrase() === '';
  const withdrawing = state.action === 'withdraw';
  const filled = $('amount').value.trim() !== ''
    && (withdrawing ? $('vault').value.trim() !== '' : Boolean(state.recipient) && $('recipient-ok').checked);
  $('prepare').disabled = state.busy || !filled || Boolean(state.unresolved);
  $('prepare-hint').hidden = filled && !state.unresolved;
  let hint = withdrawing ? 'Fill in the vault address and amount first.'
    : 'Read the destination, tick the box under it and fill in the amount first.';
  if (state.unresolved) {
    hint = 'A transaction has no confirmed result. Check it, then use the button at the top of the page.';
  }
  $('prepare-hint').textContent = hint;
  $('recipient-check').hidden = !state.recipient;
  $('step-read').classList.toggle('done', Boolean(state.recipient));
}

/**
 * Forgets the prepared and signed transaction. Called whenever an input changes. A transaction that
 * may already have been sent is kept, so that it can still be checked and is never called unsent.
 */
function discard() {
  state.prepared = null;
  $('sign-section').hidden = true;
  $('blind').checked = false;
  if (state.signed?.attempted) return;
  if (state.signed) log('The signed transaction was discarded, not sent.');
  state.signed = null;
  $('send-section').hidden = true;
  $('phrase').value = '';
}

/** A new or changed destination has to be confirmed again. */
function forgetRecipient() {
  state.recipient = state.recipientBalances = null;
  $('recipient-ok').checked = false;
  $('recipient-info').textContent = $('recipient-balance').textContent = '';
}

// The button last pressed, noted before its own handler runs, so that it can show a spinner.
let pressed = null;
document.addEventListener('click', (event) => { pressed = event.target.closest('button'); }, true);

/** Runs one operation at a time, spinning its button until it ends, and reports its failure. */
async function run(what, operation) {
  if (state.busy) return;
  state.busy = true;
  const button = pressed;
  button?.classList.add('loading');
  button?.setAttribute('aria-busy', 'true');
  clearFeedback();
  near = button ? feedbackFor(button) : null;
  refresh();
  try {
    await operation();
  } catch (error) {
    const detail = describeError(error);
    const plain = plainError(detail);
    log(`${what} failed: ${plain}`, 'error');
    // The technical text is kept in History only, for reporting a problem.
    if (plain !== detail) $('log').lastChild.append(` (${detail})`);
  } finally {
    state.busy = false;
    button?.classList.remove('loading');
    button?.removeAttribute('aria-busy');
    refresh();
    // If the button's section is gone (after Send), bring the Status section into view instead.
    if (near) (button.offsetParent ? near : $('latest')).scrollIntoView({ block: 'nearest' });
    near = null;
  }
}

/** The token being moved. A vault only holds ONE. */
const symbol = () => (state.action === 'transfer' ? state.token : 'ONE');
const held = (balances) => balances[symbol().toLowerCase()];
const BALANCES = ['one-balance', 'usdt-balance', 'eth-balance', 'source-balance'];

/** The transfer panel's labels and figures for the selected token. */
function showToken() {
  $('amount-label').textContent = `Amount (${symbol()})`;
  $('source-balance-label').textContent = `Source ${state.token} balance: `;
  if (state.balances) $('source-balance').textContent = exactAmount(held(state.balances), symbol());
  if (state.recipientBalances) {
    $('recipient-balance').textContent = `Destination ${state.token} balance: ${
      exactAmount(state.recipientBalances[state.token.toLowerCase()], state.token)}`;
  }
}

async function showBalances() {
  const balances = await readWallet(rpc(), state.wallet);
  state.balances = balances;
  $('one-balance').textContent = exactOne(balances.one);
  $('usdt-balance').textContent = exactAmount(balances.usdt, 'USDT');
  $('eth-balance').textContent = `${formatEther(balances.eth)} ETH`;
  $('source-balance').textContent = exactAmount(balances[state.token.toLowerCase()], state.token);
}

/** Shown for context only, so a failure here never stops or hides anything else. */
async function showRecipientBalance() {
  const line = $('recipient-balance');
  state.recipientBalances = null;
  line.textContent = 'Destination balance: reading...';
  try {
    state.recipientBalances = await readWallet(rpc(), state.recipient);
    showToken();
  } catch (error) {
    line.textContent = `Destination balance: not read. ${plainError(describeError(error))}`;
  }
}

$('connect').addEventListener('click', () => run('Connecting', async () => {
  discard();
  state.wallet = state.vault = state.balances = null;
  forgetRecipient();
  $('wallet').hidden = $('wallet-note').hidden = $('actions').hidden = true;
  $('vault-info').textContent = '';
  // No await before this: the browser only opens its device chooser straight from a click.
  state.wallet = await readAddress({ transportFactory, ...RECOVERY, log });
  $('one1').textContent = toHarmonyAddress(state.wallet);
  $('address').textContent = $('source-address').textContent = state.wallet;
  for (const id of BALANCES) $(id).textContent = 'reading...';
  $('wallet').hidden = $('wallet-note').hidden = $('actions').hidden = false;
  log('Ledger address confirmed.', 'ok');
  await showBalances();
}));

function choose(action) {
  discard();
  state.action = action;
  for (const name of ['withdraw', 'transfer']) {
    $(name).hidden = name !== action;
    $(`tab-${name}`).setAttribute('aria-pressed', String(name === action));
  }
  $('amount').value = '';
  showToken();
  clearFeedback();
  refresh();
}
$('tab-withdraw').addEventListener('click', () => choose('withdraw'));
$('tab-transfer').addEventListener('click', () => choose('transfer'));

// The destination stays confirmed: it is the same address whichever token is sent.
$('token').addEventListener('change', () => {
  discard();
  state.token = Object.hasOwn(TOKENS, $('token').value) ? $('token').value : 'ONE';
  $('amount').value = '';
  showToken();
  clearFeedback();
  refresh();
});

async function checkVault() {
  state.vault = null;
  $('vault-info').textContent = '';
  state.vault = await readVault(rpc(), state.wallet, $('vault').value.trim());
  $('vault-info').textContent = `Your credit: ${exactOne(state.vault.credit)}\n`
    + `Vault holds: ${roundedOne(state.vault.liquidity)}`;
}
$('check-vault').addEventListener('click', () => run('Vault check', checkVault));

$('read-recipient').addEventListener('click', () => run('Reading the destination', async () => {
  discard();
  forgetRecipient();
  const path = ethereumPath(parseAccount($('account').value.trim()));
  const address = await readAddress({ transportFactory, app: ETHEREUM_APP, path, log });
  state.recipient = checkRecipient(state.wallet, address);
  $('recipient-info').textContent = `Destination address (confirmed on the Ledger, m/${path}): ${state.recipient}`;
  log('Destination confirmed. Switch the Ledger back to Eth Recovery.', 'ok');
  await showRecipientBalance();
}));

$('max').addEventListener('click', () => run('Reading the full balance', async () => {
  discard();
  if (state.action === 'withdraw') {
    await checkVault();
    $('amount').value = formatUnits(state.vault.credit, 18);
  } else {
    await showBalances();
    $('amount').value = formatUnits(held(state.balances), TOKENS[symbol()].decimals);
  }
}));

$('prepare').addEventListener('click', () => run('Preparing', async () => {
  discard();
  const request = { action: state.action, wallet: state.wallet, amount: $('amount').value.trim() };
  if (state.action === 'withdraw') {
    request.vault = $('vault').value.trim();
  } else {
    if (!state.recipient) throw new Error('Read the destination from the Ledger first');
    request.recipient = state.recipient;
    request.token = state.token;
  }
  const maxFeeGwei = $('max-fee').value.trim();
  const prepared = await prepare({ rpc: rpc(), request, maxFeeGwei });
  state.prepared = { ...prepared, request };

  const { tx } = prepared;
  list($('summary'), [
    request.action === 'withdraw'
      ? ['Withdraw', `${request.amount} ONE to your address, from vault ${tx.to}`]
      : ['Transfer', `${request.amount} ${request.token} to ${request.recipient}`],
    ['Nonce', String(tx.nonce)],
    ['Gas limit', String(tx.gasLimit)],
    ['Max cost', `${formatEther(prepared.maxCost)} ETH (max fee ${formatUnits(tx.maxFeePerGas, 'gwei')} gwei)`],
    ['Simulation', prepared.traced ? 'succeeded; only the expected movements'
      : 'succeeded; movements NOT checked (this RPC cannot preview them)'],
    ['Signing hash', tx.unsignedHash],
  ], (name, value) => [element('dt', name), element('dd', value)]);
  list($('screens'), deviceScreens(tx, request), (name, value) => {
    const row = document.createElement('tr');
    row.append(element('td', name), element('td', value));
    return [row];
  });
  $('sign-section').hidden = false;
  log('Prepared and simulated. Nothing is signed yet.', 'ok');
  if (prepared.eth < prepared.maxCost) {
    log('Prepared, but your address holds less ETH than the max cost. Fund it before sending.', 'error');
  }
}));

$('blind').addEventListener('change', refresh);

function showSigned(signed) {
  state.signed = signed;
  $('tx-link').textContent = signed.hash;
  $('tx-link').href = etherscan(signed.hash);
  $('tx-line').hidden = true; // nothing to look up until it is sent
  $('send-unsent').hidden = false;
  $('send-attempted').hidden = true;
  $('phrase-expected').textContent = confirmationPhrase(signed.request);
  $('phrase').value = '';
  $('send-section').hidden = false;
}

$('sign').addEventListener('click', () => run('Signing', async () => {
  const { unsigned, request } = state.prepared;
  try {
    const tx = await sign({ transportFactory, unsigned, request, log });
    showSigned({ raw: tx.serialized, hash: tx.hash, unsigned, request });
    $('sign-section').hidden = true;
    log('Signed, not sent. Turn blind signing and Debug contracts off on the Ledger.', 'ok');
  } catch (error) {
    log('Turn blind signing and Debug contracts off on the Ledger when you are done signing.');
    throw error; // reported last, so that it is the status shown
  }
}));

$('phrase').addEventListener('input', refresh);

$('send').addEventListener('click', () => run('Sending', async () => {
  const signed = state.signed;
  const result = await broadcast({
    rpc: rpc(), raw: signed.raw, unsigned: signed.unsigned, request: signed.request,
    typed: typedPhrase(), log: (text) => log(text),
    // Only the hash is kept, in case the page is closed before the result is known.
    onSending: (hash) => {
      localStorage.setItem(PENDING, hash);
      signed.attempted = true; // from here on it must be treated as possibly sent
      $('tx-line').hidden = false;
      $('send-unsent').hidden = true;
      $('send-attempted').hidden = false;
      showPending();
      log('Sending or checking.', '', hash);
    },
  });
  resolved();
  log(`Done: mined in block ${result.block}, gas paid ${result.gasPaidETH} ETH, balances reconciled. `
    + 'One confirmation only; the block is not yet final.', 'ok', result.hash);
  state.signed = null;
  discard();
  // The transaction is done: failing to re-read a balance must not be reported as a failed send.
  if (state.wallet) {
    await showBalances().catch(() => {
      for (const id of BALANCES) {
        $(id).textContent = 'not re-read; connect again to refresh';
      }
    });
  }
  if (signed.request.action === 'transfer' && state.recipient) await showRecipientBalance();
}));

// Changing any input makes the prepared or signed transaction stale.
for (const id of ['rpc', 'vault', 'amount', 'max-fee', 'account']) {
  $(id).addEventListener('input', () => {
    discard();
    clearFeedback();
    if (id === 'vault') { state.vault = null; $('vault-info').textContent = ''; }
    if (id === 'account') forgetRecipient();
    refresh();
  });
}

/**
 * A transaction sent from this browser without a confirmed result. Only a link is offered: nothing
 * stored here is ever sent. (Storage is shared by every page on the same *.github.io address.)
 */
function showPending() {
  const hash = localStorage.getItem(PENDING);
  if (!/^0x[0-9a-f]{64}$/.test(hash ?? '')) return;
  $('pending-link').textContent = hash;
  $('pending-link').href = etherscan(hash);
  $('pending').hidden = false;
  state.unresolved = hash;
}

/** Stops tracking the transaction: its result is known, or the user says they have checked it. */
function resolved() {
  localStorage.removeItem(PENDING);
  state.unresolved = null;
  $('pending').hidden = true;
}

$('recipient-ok').addEventListener('change', () => {
  discard();
  refresh();
});

$('dismiss').addEventListener('click', () => {
  const hash = state.unresolved;
  resolved();
  if (state.signed?.attempted) state.signed = null;
  discard();
  log('No longer tracked here. It may still have been sent or be mined later; '
    + 'do not repeat it unless you have checked.', '', hash);
  refresh();
});

if (window.top !== window.self) {
  $('unsupported').textContent = 'This page does not run inside a frame. Open it directly.';
  $('unsupported').hidden = false;
} else if (!('hid' in navigator)) {
  $('unsupported').textContent = 'This browser cannot talk to a Ledger over USB (WebHID). '
    + 'Use Chrome, Edge or Brave on a computer.';
  $('unsupported').hidden = false;
} else {
  $('app').hidden = false;
  showPending();
  refresh();
}
