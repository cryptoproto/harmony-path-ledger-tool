// A vault's names and fee, from the daily snapshot the yield estimator publishes. For information
// only: no check or transaction depends on it, and no address is sent to fetch it.
export const SNAPSHOT_URL = 'https://cryptoproto.github.io/harmony-one-yield/snapshot.json';

/** Names are chosen by governors: drop control and direction characters, and keep them short. */
const clean = (value) => (typeof value === 'string'
  ? value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 80) : '');

/** The entry for `vault`, or null if the snapshot does not list it or is not as expected. */
export function vaultDetails(snapshot, vault) {
  const entry = Array.isArray(snapshot?.vaults) && snapshot.vaults
    .find((v) => String(v?.address).toLowerCase() === String(vault).toLowerCase());
  const name = clean(entry?.name);
  if (!name) return null;
  const { feeBps } = entry;
  const day = String(snapshot.asOf).slice(0, 10);
  return {
    name,
    previousName: clean(entry.cutoffName) || null,
    feePercent: Number.isInteger(feeBps) && feeBps >= 0 && feeBps <= 10_000 ? feeBps / 100 : null,
    atCutoff: /fee from catalog-commission/.test(entry.evidence),
    asOf: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
  };
}

/** The small print under a checked vault: what the card's figures do not say. */
export function vaultNote(details) {
  if (!details) return 'Name and fee are not available for this vault.';
  const { previousName, feePercent, atCutoff, asOf } = details;
  return [
    previousName && `Previous name: ${previousName}`,
    feePercent !== null && atCutoff && 'Fee is the validator commission at the cutoff',
    asOf && `Data of ${asOf}`,
  ].filter(Boolean).join(' · ');
}

/** Never throws: without the snapshot the page works as before. */
export async function fetchVaultDetails(vault, request = fetch) {
  try {
    const response = await request(SNAPSHOT_URL, {
      cache: 'no-cache', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15_000),
    });
    return response.ok ? vaultDetails(await response.json(), vault) : null;
  } catch {
    return null;
  }
}
