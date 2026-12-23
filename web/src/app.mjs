// Page wiring. Holds the session in memory only; every text is set with textContent.
import { webHidTransportFactory } from '@ledgerhq/device-transport-kit-web-hid';
import { formatEther, formatUnits } from 'ethers';
import {
  TOKENS, broadcast, checkRecipient, confirmationPhrase, exactAmount, exactOne, gasShortfall, httpRpc, parseAmount, plainError, prepare, readVault, readWallet,
  roundedOne, toHarmonyAddress,
} from './core.mjs';
import {
  RECOVERY, describeError, deviceScreens, ethereumPath, parseAccount, readAddress, sign,
} from './ledger.mjs';
import { fetchVaultDetails, vaultNote } from './vault-info.mjs';

const $ = (id) => document.getElementById(id);
const transportFactory = webHidTransportFactory;
const state = {
  wallet: null, action: 'withdraw', token: 'ONE', vault: null, recipient: null,
  balances: null, recipientBalances: null, // { one, usdt } once read
  prepared: null, signed: null, busy: false,
  step: 'choose', shown: 'choose', // the screen asked for, and the one on display
  unresolved: null, // hash of a transaction that may have been sent and has no confirmed result
};
const PENDING = 'harmony-path-ledger-tool:last-unconfirmed';

const etherscan = (hash) => `https://etherscan.io/tx/${hash}`;

// The line under the button whose operation is running, so that it is seen where the user is looking.
let near = null;

function feedbackFor(button) {
  const anchor = button.closest('.row, .nav') ?? button;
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

/** The provider's host only: the rest of the URL may hold an API key. */
function rpcHost() {
  try {
    return new URL($('rpc').value.trim()).host;
  } catch {
    return 'the RPC URL under Advanced settings';
  }
}

function list(target, rows, cell) {
  target.replaceChildren(...rows.flatMap(([name, value]) => cell(name, value)));
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

/** The screen to show: the one asked for, unless what it needs is gone. */
function screen() {
  let step = state.step;
  if ((step === 'send' && !state.signed) || (step === 'sign' && !state.prepared)) step = 'details';
  if ((step === 'details' || step === 'destination') && !state.wallet) step = 'connect';
  if (step === 'details' && state.action === 'transfer'
    && !(state.recipient && $('recipient-ok').checked)) step = 'destination';
  return step;
}

/** Shows one screen. A new one starts from the top of the page. */
function showScreen() {
  state.step = screen();
  for (const node of document.querySelectorAll('.screen')) node.hidden = node.dataset.screen !== state.step;
  const steps = [...$('progress').children];
  const at = steps.findIndex((item) => item.dataset.step === state.step);
  $('progress').hidden = at < 0;
  // Past the first screen the title gives up its room, so that each step's button is in view.
  document.body.classList.toggle('working', state.step !== 'choose');
  steps.forEach((item, i) => {
    item.hidden = item.dataset.step === 'destination' && state.action === 'withdraw';
    item.classList.toggle('past', i < at);
    if (i === at) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  if (state.shown !== state.step) {
    state.shown = state.step;
    $('notice').replaceChildren();
    clearFeedback();
    window.scrollTo(0, 0);
  }
}

function go(step) {
  state.step = step;
  refresh();
}

/** The typed phrase without stray spaces. Letters and numbers must still match exactly. */
const typedPhrase = () => $('phrase').value.trim().replace(/\s+/g, ' ');

/**
 * What can be moved, as far as it has been read, and what is wrong with the amount against it. This
 * only helps the user: prepare() and the send read the chain again and enforce it.
 */
function amountCheck() {
  const withdrawing = state.action === 'withdraw';
  const available = withdrawing ? state.vault?.credit : state.balances && held(state.balances);
  const what = withdrawing ? 'credit in this vault' : `${symbol()} balance`;
  if (typeof available !== 'bigint') return { available, problem: '' };
  if (available === 0n) return { available, problem: `Your ${what} is 0.` };
  let amount;
  try {
    amount = parseAmount($('amount').value.trim(), symbol());
  } catch {
    return { available, problem: '' }; // empty or still being typed: prepare() words those
  }
  return { available, problem: amount > available ? `More than your ${what}.` : '' };
}

function refresh() {
  for (const control of document.querySelectorAll('button, input, select')) control.disabled = state.busy;
  $('sign').disabled = state.busy || !$('blind').checked;
  const matches = Boolean(state.signed) && typedPhrase() === confirmationPhrase(state.signed.request);
  $('send').disabled = state.busy || !matches;
  $('phrase-hint').hidden = matches || typedPhrase() === '';
  const withdrawing = state.action === 'withdraw';
  const confirmed = Boolean(state.recipient) && $('recipient-ok').checked;
  const filled = $('amount').value.trim() !== '' && (withdrawing ? $('vault').value.trim() !== '' : confirmed);
  const { available, problem } = amountCheck();
  $('rpc-host').textContent = rpcHost();
  $('amount-problem').textContent = problem;
  $('no-gas').textContent = state.balances?.eth === 0n
    ? 'No ETH for gas. Send some to your Harmony-path address, then connect again.' : '';
  const gas = state.prepared && gasShortfall(state.prepared.eth, state.prepared.maxCost);
  $('gas-short').hidden = $('gas-short-send').hidden = !gas;
  if (gas) {
    $('gas-short').textContent = `Not enough ETH for gas. Max cost ${gas.cost} ETH, you have ${gas.have} ETH: `
      + `add at least ${gas.short} ETH to your Harmony-path address. You can sign now, but sending is refused until then.`;
    $('gas-short-send').textContent = `When prepared, you were ${gas.short} ETH short for gas. `
      + 'Add it to your Harmony-path address, wait for it to arrive, then press Send. No need to sign again.';
  }
  $('max').disabled = $('amount').disabled = state.busy || available === 0n;
  $('prepare').disabled = state.busy || !filled || Boolean(problem) || Boolean(state.unresolved);
  $('prepare-hint').hidden = (filled || Boolean(problem)) && !state.unresolved;
  let hint = withdrawing ? 'Fill in the vault address and amount first.'
    : 'Fill in the amount first.';
  if (state.unresolved) {
    hint = 'A transaction has no confirmed result. Check it, then use the button at the top of the page.';
  }
  $('prepare-hint').textContent = hint;
  $('recipient-check').hidden = !state.recipient;
  $('continue').disabled = state.busy || !confirmed;
  // Only the next thing to do is highlighted: read, then tick the box, then continue.
  $('read-recipient').textContent = state.recipient ? 'Read again' : 'Read destination from Ledger';
  $('read-recipient').classList.toggle('primary', !state.recipient);
  $('continue').classList.toggle('primary', confirmed);
  $('recipient-check').classList.toggle('next', Boolean(state.recipient) && !confirmed);
  // Once it may have been sent, the only way out of the send screen is to settle it.
  $('send-back').hidden = Boolean(state.signed?.attempted);
  $('recipient-line').textContent = state.recipient ?? '';
  $('to-party').hidden = $('token-box').hidden = withdrawing;
  // A withdrawal comes from the vault to this address, so it is not the "from" side.
  $('source-label').textContent = withdrawing ? 'Your address: Harmony path' : 'From: your Harmony path';
  $('details-title').textContent = withdrawing ? 'Vault and amount' : 'Token and amount';
  showScreen();
}

/**
 * Forgets the prepared and signed transaction. Called whenever an input changes. A transaction that
 * may already have been sent is kept, so that it can still be checked and is never called unsent.
 */
function discard() {
  state.prepared = null;
  $('blind').checked = false;
  if (state.signed?.attempted) return;
  if (state.signed) log('The signed transaction was discarded, not sent.');
  state.signed = null;
  $('phrase').value = '';
}

/** The checked vault's figures are out of date once a transaction may have gone out. */
function forgetVault() {
  state.vault = null;
  $('vault-info').textContent = '';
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
    if (near) {
      // If this moved to another screen, say at its top what happened.
      if (button.offsetParent) near.scrollIntoView({ block: 'nearest' });
      else {
        $('notice').replaceChildren(...$('latest').cloneNode(true).childNodes);
        $('notice').className = `note ${$('latest').className}`;
      }
    }
    near = null;
  }
}

/** The token being moved. A vault only holds ONE. */
const symbol = () => (state.action === 'transfer' ? state.token : 'ONE');
const held = (balances) => balances[symbol().toLowerCase()];
const BALANCES = ['source-balance', 'eth-balance'];

/** The amount label and balances for the token being moved. */
function showToken() {
  $('amount-label').textContent = `Amount (${symbol()})`;
  if (state.balances) $('source-balance').textContent = exactAmount(held(state.balances), symbol());
  if (state.recipientBalances) {
    $('recipient-balance').textContent = exactAmount(state.recipientBalances[state.token.toLowerCase()], state.token);
  }
}

async function showBalances() {
  const balances = await readWallet(rpc(), state.wallet);
  state.balances = balances;
  $('eth-balance').textContent = `${formatEther(balances.eth - (balances.eth % 10n ** 12n))} ETH`;
  $('source-balance').textContent = exactAmount(held(balances), symbol());
}

/** Shown for context only, so a failure here never stops or hides anything else. */
async function showRecipientBalance() {
  const line = $('recipient-balance');
  state.recipientBalances = null;
  line.textContent = 'reading...';
  try {
    state.recipientBalances = await readWallet(rpc(), state.recipient);
    showToken();
  } catch (error) {
    line.textContent = `not read. ${plainError(describeError(error))}`;
  }
}

/** Shows the address the Ledger is about to ask about, in the forms given; with none, hides it. */
function showVerify(id, ...forms) {
  $(id).querySelectorAll('code').forEach((node, i) => { node.textContent = forms[i] ?? ''; });
  $(id).hidden = forms.length === 0;
  if (forms.length) $(id).scrollIntoView({ block: 'nearest' });
}

$('connect').addEventListener('click', () => run('Connecting', async () => {
  discard();
  state.wallet = state.vault = state.balances = null;
  forgetRecipient();
  $('vault-info').textContent = '';
  // No await before this: the browser only opens its device chooser straight from a click.
  try {
    state.wallet = await readAddress({
      transportFactory, ...RECOVERY, log,
      onAddress: (address) => showVerify('verify-wallet', address, toHarmonyAddress(address)),
    });
  } finally {
    showVerify('verify-wallet');
  }
  $('one1').textContent = toHarmonyAddress(state.wallet);
  $('address').textContent = state.wallet;
  for (const id of BALANCES) $(id).textContent = 'reading...';
  log('Ledger address confirmed.', 'ok');
  go(state.action === 'transfer' ? 'destination' : 'details');
  await showBalances();
  showToken();
}));

function choose(action) {
  discard();
  state.action = action;
  $('withdraw').hidden = action !== 'withdraw';
  $('amount').value = '';
  showToken();
  clearFeedback();
  if (!state.wallet) go('connect');
  else go(action === 'transfer' && !state.recipient ? 'destination' : 'details');
}
$('tab-withdraw').addEventListener('click', () => choose('withdraw'));
$('tab-transfer').addEventListener('click', () => choose('transfer'));

/** The screen before this one. */
function previous() {
  if (state.step === 'sign' || state.step === 'send') return 'details';
  return state.step === 'details' && state.action === 'transfer' ? 'destination' : 'choose';
}
for (const button of document.querySelectorAll('.back')) {
  button.addEventListener('click', () => {
    const step = previous();
    discard();
    clearFeedback();
    go(step);
  });
}
$('continue').addEventListener('click', () => go('details'));
$('reconnect').addEventListener('click', () => { discard(); go('connect'); });
$('again').addEventListener('click', () => go('choose'));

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
  const vault = await readVault(rpc(), state.wallet, $('vault').value.trim());
  state.vault = vault;
  showVault(vault);
  // Not awaited: a slow download must not hold up the withdrawal. A later check or edit wins.
  fetchVaultDetails(vault.vault).then((details) => {
    if (state.vault === vault) showVault(vault, details);
  });
}

/** The checked vault. `details` is left out while its name and fee are still being fetched. */
function showVault({ credit, liquidity }, details) {
  const figures = [['Your credit', exactOne(credit)], ['Vault holds', roundedOne(liquidity)]];
  if (details && details.feePercent !== null) figures.unshift(['Fee', `${details.feePercent}%`]);
  const facts = document.createElement('dl');
  facts.append(...figures.map(([name, value]) => {
    const pair = document.createElement('div');
    pair.append(element('dt', name), element('dd', value));
    return pair;
  }));
  const parts = [facts];
  // Who chose the name is said beside it, not in the small print: it can claim anything.
  if (details) parts.unshift(element('strong', details.name), element('small', 'Name chosen by its governor, not verified'));
  if (details !== undefined) parts.push(element('small', vaultNote(details)));
  $('vault-info').replaceChildren(...parts);
}
$('check-vault').addEventListener('click', () => run('Vault check', checkVault));

$('read-recipient').addEventListener('click', () => run('Reading the destination', async () => {
  discard();
  forgetRecipient();
  const path = ethereumPath(parseAccount($('account').value.trim()));
  let address;
  try {
    address = await readAddress({
      transportFactory, app: RECOVERY.app, path, log,
      expect: { path: RECOVERY.path, address: state.wallet },
      onAddress: (shown) => showVerify('verify-recipient', shown),
    });
  } finally {
    showVerify('verify-recipient');
  }
  state.recipient = checkRecipient(state.wallet, address);
  $('recipient-info').textContent = `Destination address (confirmed on the Ledger, m/${path}): ${state.recipient}`;
  log('Destination confirmed.', 'ok');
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
  log('Prepared and simulated. Nothing is signed yet.', 'ok');
  if (prepared.eth < prepared.maxCost) {
    log('Prepared, but your address holds less ETH than the max cost. Fund it before sending.', 'error');
  }
  go('sign');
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
}

$('sign').addEventListener('click', () => run('Signing', async () => {
  const { unsigned, request } = state.prepared;
  try {
    const tx = await sign({ transportFactory, unsigned, request, log });
    showSigned({ raw: tx.serialized, hash: tx.hash, unsigned, request });
    log('Signed, not sent. Turn blind signing and Debug contracts off on the Ledger.', 'ok');
    go('send');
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
  forgetVault();
  $('done-text').textContent = `Mined in block ${result.block}. Gas paid: ${result.gasPaidETH} ETH. Balances reconciled.`;
  $('done-link').href = etherscan(result.hash);
  go('done');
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
    if (id === 'vault') forgetVault();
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
  forgetVault();
  log('No longer tracked here. It may still have been sent or be mined later; '
    + 'do not repeat it unless you have checked.', '', hash);
  refresh();
});

// Nothing but the unconfirmed hash is stored, so a reload forgets the wallet and everything read or signed.
$('disconnect').addEventListener('click', () => {
  if (state.busy) return;
  const warning = state.signed && (state.signed.attempted
    ? 'This transaction may already have been sent, and disconnecting does not cancel it. '
      + 'The page keeps its hash but cannot send it again. Disconnect?'
    : 'Discard the signed transaction? Nothing has been sent and your funds stay where they are.');
  if (!warning || window.confirm(warning)) window.location.reload();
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
