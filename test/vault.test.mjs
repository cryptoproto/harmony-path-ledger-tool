// The short commands. No network, no Ledger; files only in a temporary folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transaction, Wallet } from 'ethers';
import { archive, nextStep, plan, planAll, runSteps } from '../src/vault.mjs';
import { VAULTS } from './fixtures/my-config.mjs';

const [VAULT] = Object.keys(VAULTS);
const of = (...extra) => plan(['approve', 'sign', VAULT, '1', ...extra]);

test('maps each step to its stage with the action, vault and amount typed', () => {
  const scripts = {
    prepare: 'prepare-withdrawal.mjs', sign: 'sign-withdrawal-offline.mjs',
    verify: 'verify-signed-transaction.mjs', broadcast: 'broadcast-withdrawal.mjs',
  };
  for (const action of ['withdraw', 'approve', 'deposit']) {
    for (const [step, script] of Object.entries(scripts)) {
      const run = plan([action, step, VAULT, '1']);
      assert.equal(run.script, script);
      assert.deepEqual(run.args, ['--action', action, '--vault', VAULT, '--amount', '1']);
      assert.equal(run.rpc, step === 'prepare' || step === 'broadcast');
    }
  }
});

test('adds blind signing only when typed, and refuses anything else', () => {
  assert.ok(!of().args.includes('--blind-signing'));
  assert.ok(of('--blind-signing').args.includes('--blind-signing'));
  assert.deepEqual(of('--max-fee-gwei', '30').args.slice(-2), ['--max-fee-gwei', '30']);
  for (const extra of [['--yes'], ['--amount', '2'], ['--action', 'withdraw'], ['--max-fee-gwei']]) {
    assert.throws(() => of(...extra), /Not accepted/);
  }
  for (const bad of [['sweep', 'sign', VAULT, '1'], ['approve', 'execute', VAULT, '1'],
    ['approve', 'sign', 'Alpha', '1'], ['approve', 'sign', VAULT]]) {
    assert.throws(() => plan(bad), /Usage/);
  }
});

test('suggests the next command with the same vault and amount', () => {
  assert.equal(nextStep(plan(['deposit', 'sign', VAULT, '1'])), `npm run deposit -- verify ${VAULT} 1`);
  assert.equal(nextStep(plan(['approve', 'broadcast', VAULT, '1'])), `npm run deposit -- prepare ${VAULT} 1`);
  assert.equal(nextStep(plan(['withdraw', 'broadcast', VAULT, '1'])), null);
});

test('archives by nonce and never overwrites', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vault-'));
  t.after(() => rmSync(root, { recursive: true }));
  const wallet = Wallet.createRandom();
  const tx = Transaction.from({ type: 2, chainId: 1, nonce: 9, to: VAULT, gasLimit: 21_000n });
  tx.signature = wallet.signingKey.sign(tx.unsignedHash);
  const files = ['signed-transaction.json', 'unsigned-transaction.json', `broadcast-${tx.hash}.json`];
  const write = () => {
    for (const file of files) writeFileSync(join(root, file), JSON.stringify({ signedTransaction: tx.serialized }));
  };
  write();
  assert.equal(archive(root), join('private', 'archive', 'nonce-9'));
  for (const file of files) {
    assert.ok(!existsSync(join(root, file)));
    assert.ok(existsSync(join(root, 'private', 'archive', 'nonce-9', file)));
  }
  write();
  assert.throws(() => archive(root), /already exists/);
  assert.ok(files.every((file) => existsSync(join(root, file))));
});

test('a failing stage gives a failing exit and no next step', () => {
  const script = fileURLToPath(new URL('../src/vault.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'withdraw', 'verify', `0x${'22'.repeat(20)}`, '1'],
    { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Verification: +FAIL/);
  assert.doesNotMatch(result.stdout, /Next:|Archived/);
});

test('"execute" is the four stages in order, with blind signing only where typed and only for sign', () => {
  const runs = planAll(['deposit', 'execute', VAULT, '1', '--blind-signing', '--max-fee-gwei', '30']);
  assert.deepEqual(runs.map((r) => r.step), ['prepare', 'sign', 'verify', 'broadcast']);
  assert.deepEqual(runs.map((r) => r.args.includes('--blind-signing')), [false, true, false, false]);
  assert.ok(runs.every((r) => r.args.includes('30') && r.args.includes(VAULT) && r.args.includes('deposit')));
  assert.equal(planAll(['transfer', 'execute', '1', '--blind-signing'])[3].script, 'broadcast-withdrawal.mjs');
  for (const bad of [['deposit', 'execute', VAULT, '1'], ['transfer', 'execute', '1'],
    ['transfer', 'execute', VAULT, '1', '--blind-signing'], ['deposit', 'execute', VAULT, '1', '--blind-signing', '--yes'],
    ['sweep', 'execute', VAULT, '1', '--blind-signing']]) {
    assert.throws(() => planAll(bad));
  }
});

test('"execute" stops at the first failing stage and archives only after broadcast', () => {
  const runs = planAll(['withdraw', 'execute', VAULT, '1', '--blind-signing']);
  for (const failing of ['prepare', 'sign', 'verify', 'broadcast', null]) {
    const ran = [];
    const messages = [];
    let archived = 0;
    const status = runSteps(runs, {
      start: (run) => { ran.push(run.step); return run.step === failing ? 1 : 0; },
      finish: () => { archived += 1; },
      log: (m) => messages.push(m),
    });
    const expected = ['prepare', 'sign', 'verify', 'broadcast'];
    assert.deepEqual(ran, failing ? expected.slice(0, expected.indexOf(failing) + 1) : expected);
    assert.equal(status, failing ? 1 : 0);
    assert.equal(archived, failing ? 0 : 1);
    if (failing) assert.match(messages.at(-1), new RegExp(`Stopped at "${failing}"`));
  }
});
