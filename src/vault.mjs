// Short commands: vault.mjs <withdraw|approve|deposit> <step> <vault address> <amount>,
// or vault.mjs transfer <step> <amount> (the destination comes from private/my-config.mjs).
// It only runs the existing stage scripts, which do all the checking. It signs and sends nothing
// itself. After a successful broadcast it archives that transaction's files.
// The step "execute" runs the four stages in order, each still its own process, and stops at the first
// failure. Broadcast still asks for the typed phrase. The computer stays online while signing.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transaction } from 'ethers';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ACTIONS = ['withdraw', 'approve', 'deposit', 'transfer'];
const STEPS = {
  prepare: { script: 'prepare-withdrawal.mjs', rpc: true },
  sign: { script: 'sign-withdrawal-offline.mjs' },
  verify: { script: 'verify-signed-transaction.mjs' },
  broadcast: { script: 'broadcast-withdrawal.mjs', rpc: true },
};
const USAGE = 'Usage: npm run withdraw|approve|deposit -- prepare|sign|verify|broadcast <vault address> <amount>\n'
  + '       npm run transfer -- prepare|sign|verify|broadcast <amount>\n'
  + '       sign also takes --blind-signing; every step takes --max-fee-gwei N where the stage does\n'
  + '       or "execute" instead of a step runs all four: it needs --blind-signing';

/** What to run for these arguments, or throws. Only the two listed options are passed on. */
export function plan([action, step, ...args]) {
  const moving = action === 'transfer'; // no vault, and the destination cannot be typed
  const [vault, amount, ...rest] = moving ? [undefined, ...args] : args;
  if (!ACTIONS.includes(action) || !Object.hasOwn(STEPS, step)
    || (!moving && !/^0x[0-9a-fA-F]{40}$/.test(vault ?? '')) || !/^\d+(\.\d+)?$/.test(amount ?? '')) {
    throw new Error(USAGE);
  }
  const extra = [];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--blind-signing' && step === 'sign') extra.push(rest[i]);
    else if (rest[i] === '--max-fee-gwei' && /^\d+(\.\d+)?$/.test(rest[i + 1] ?? '')) extra.push(rest[i], rest[i += 1]);
    else throw new Error(`Not accepted here: ${rest[i]}\n${USAGE}`);
  }
  const { script, rpc = false } = STEPS[step];
  const named = moving ? [] : ['--vault', vault];
  return { action, step, vault, amount, script, rpc, args: ['--action', action, ...named, '--amount', amount, ...extra] };
}

/** The four runs behind "execute". Blind signing must be typed: it is never added here. */
export function planAll([action, step, ...args]) {
  const count = action === 'transfer' ? 1 : 2; // vault and amount, or the amount alone
  const target = args.slice(0, count);
  const rest = args.slice(count);
  if (step !== 'execute') throw new Error(USAGE);
  const blind = rest.filter((a) => a === '--blind-signing');
  if (blind.length !== 1) throw new Error(`"execute" signs on the Ledger, so type --blind-signing yourself\n${USAGE}`);
  const options = rest.filter((a) => a !== '--blind-signing');
  return Object.keys(STEPS).map((s) => plan([action, s, ...target, ...options, ...(s === 'sign' ? blind : [])]));
}

/**
 * Runs each planned stage until one fails. `start` runs one and returns its exit status; `finish`
 * runs after a successful broadcast.
 */
export function runSteps(runs, { start, finish, log = console.log }) {
  for (const run of runs) {
    if (runs.length > 1) log(`\n=== ${run.step} ===`);
    const status = start(run);
    if (status !== 0) {
      if (runs.length > 1) log(`\nStopped at "${run.step}". ${recovery(run)}`);
      return status;
    }
    if (run.step === 'broadcast') finish();
  }
  return 0;
}

/** What to do after "execute" stops at this stage. */
function recovery({ action, step, vault, amount }) {
  const command = ['npm run', action, '--', step, vault, amount].filter(Boolean).join(' ');
  if (step === 'prepare') return 'Nothing was signed or sent.';
  if (step === 'broadcast') {
    return `Do not prepare or sign again before checking. Run:\n  ${command}`;
  }
  return `Nothing was sent. Continue one step at a time:\n  ${command}${step === 'sign' ? ' --blind-signing' : ''}`;
}

/** The command that normally follows a successful step. */
export function nextStep({ action, step, vault, amount }) {
  const command = (a, s) => ['npm run', a, '--', s, vault, amount].filter(Boolean).join(' ');
  if (step === 'prepare') {
    return `${command(action, 'sign')} --blind-signing\n  (needs blind signing on the Ledger: your decision; turn it off afterwards)`;
  }
  if (step === 'sign') return command(action, 'verify');
  if (step === 'verify') return command(action, 'broadcast');
  return action === 'approve' ? command('deposit', 'prepare') : null;
}

/** Moves one finished transaction's files to private/archive/nonce-N. Never overwrites. */
export function archive(root) {
  const signed = JSON.parse(readFileSync(join(root, 'signed-transaction.json'), 'utf8'));
  const tx = Transaction.from(signed.signedTransaction);
  const folder = join('private', 'archive', `nonce-${tx.nonce}`);
  const files = ['signed-transaction.json', 'unsigned-transaction.json', `broadcast-${tx.hash}.json`]
    .filter((file) => existsSync(join(root, file)));
  const taken = files.find((file) => existsSync(join(root, folder, file)));
  if (taken) throw new Error(`${folder}/${taken} already exists; nothing was moved`);
  mkdirSync(join(root, folder), { recursive: true });
  for (const file of files) renameSync(join(root, file), join(root, folder, file));
  return folder;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const all = argv[1] === 'execute';
    const runs = all ? planAll(argv) : [plan(argv)];
    // Checked before anything starts, so that "execute" never picks up files from an earlier attempt.
    const leftover = ['unsigned-transaction.json', 'signed-transaction.json']
      .find((file) => existsSync(join(ROOT, file)));
    if (all && leftover) {
      throw new Error(`${leftover} is left from an earlier attempt. Finish it step by step, `
        + 'or move it away once you are sure it was not broadcast');
    }
    // Only the networked steps read private/.env. A variable already set in the shell wins.
    const envFile = join(ROOT, 'private', '.env');
    process.exitCode = runSteps(runs, {
      start: (run) => {
        const nodeArgs = run.rpc && existsSync(envFile) ? [`--env-file=${envFile}`] : [];
        return spawnSync(process.execPath, [...nodeArgs, join(ROOT, 'src', run.script), ...run.args],
          { cwd: ROOT, stdio: 'inherit' }).status ?? 1;
      },
      finish: () => console.log(`Archived:      ${archive(ROOT)}/`),
    });
    if (process.exitCode === 0) {
      const next = nextStep(runs.at(-1));
      // After approve, an "execute" run continues with the deposit's "execute".
      if (next) console.log(`\nNext:\n  ${all ? `${next.replace('-- prepare', '-- execute')} --blind-signing` : next}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
