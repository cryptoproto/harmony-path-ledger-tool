// The names and fee shown beside a checked vault. No network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchVaultDetails, vaultDetails, vaultNote } from '../web/src/vault-info.mjs';

const VAULT = `0x${'Ab'.repeat(20)}`;
const snapshot = (entry) => ({
  asOf: '2026-01-02T03:04:05.000Z',
  vaults: [{ address: VAULT, name: 'New name', feeBps: 750, evidence: 'fee from onchain;', ...entry }],
});

test('gives the name, fee and previous name, saying where the fee is from', () => {
  const details = vaultDetails(snapshot({ cutoffName: 'Old name' }), VAULT.toLowerCase());
  assert.deepEqual([details.name, details.feePercent], ['New name', 7.5]);
  assert.equal(vaultNote(details), 'Previous name: Old name · Data of 2026-01-02');
  const fallback = vaultDetails(snapshot({ evidence: 'x; fee from catalog-commission;' }), VAULT);
  assert.equal(vaultNote(fallback),
    'Fee is the validator commission at the cutoff · Data of 2026-01-02');
  assert.match(vaultNote(null), /not available/);
});

test('cleans governor text and leaves out what is not valid', () => {
  const details = vaultDetails(snapshot({ name: `a\nb\u202e${'c'.repeat(200)}`, feeBps: 20_000 }), VAULT);
  assert.equal(details.name, `ab${'c'.repeat(78)}`);
  assert.equal(details.feePercent, null);
  for (const bad of [null, {}, { vaults: 'x' }, snapshot({ address: '0x00' }), snapshot({ name: 5 })]) {
    assert.equal(vaultDetails(bad, VAULT), null);
  }
});

test('a failed download is only a missing name, never an error', async () => {
  const answers = [async () => { throw new Error('offline'); }, async () => new Response('', { status: 404 }),
    async () => new Response('not json')];
  for (const request of answers) assert.equal(await fetchVaultDetails(VAULT, request), null);
  const good = async () => new Response(JSON.stringify(snapshot({})));
  assert.equal((await fetchVaultDetails(VAULT, good)).name, 'New name');
});
