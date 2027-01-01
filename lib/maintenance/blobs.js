/**
 * Derived blob storage: what is referenced, what is orphaned, and collecting it.
 *
 * Split out of maintenance.js unchanged.
 *
 * @module maintenance/blobs
 */

import { inTransaction } from '../db.js';
import { DAY_MS, clamp } from './support.js';

/** Deduplicated artifact-blob inventory, largest first. */
export function blobStats(store, options = {}) {
  const limit = clamp(options.limit ?? 10, 1, 20);
  const totals =
    store.get(
      `SELECT COUNT(*) AS blobs,
              COALESCE(SUM(char_count), 0) AS chars,
              COALESCE(SUM(CASE WHEN orphaned_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS orphans
         FROM artifact_blobs`,
    ) ?? {};
  const referenced =
    store.get(
      `SELECT COUNT(DISTINCT content_hash) AS n FROM artifacts WHERE content_hash IS NOT NULL`,
    )?.n ?? 0;

  const rows = store.all(
    `SELECT b.content_hash,
            b.char_count,
            b.created_at,
            b.orphaned_at,
            (SELECT COUNT(*) FROM artifacts a WHERE a.content_hash = b.content_hash) AS refs
       FROM artifact_blobs b
       ORDER BY b.char_count DESC
       LIMIT ?`,
    limit,
  );

  return [
    `blobs=${totals.blobs ?? 0}`,
    `blob_chars=${totals.chars ?? 0}`,
    `referenced_hashes=${referenced}`,
    `orphan_blobs=${totals.orphans ?? 0}`,
    `artifact_rows=${store.get('SELECT COUNT(*) AS n FROM artifacts')?.n ?? 0}`,
    ...rows.map(
      (row) =>
        `blob hash=${String(row.content_hash).slice(0, 12)} chars=${row.char_count} refs=${row.refs} created=${new Date(row.created_at).toISOString()} orphaned=${row.orphaned_at ? new Date(row.orphaned_at).toISOString() : 'no'}`,
    ),
  ].join('\n');
}

/**
 * Delete artifact blobs no artifact references.
 *
 * A blob becomes an orphan when its last referrer disappears and is only deleted
 * after `retention.orphanBlobDays`, so a transient capture failure cannot destroy
 * content that a later repair would have re-referenced.
 *
 * The age is measured from `orphaned_at` when it is stamped and from `created_at`
 * otherwise. `orphaned_at` was previously only ever written as NULL -- no code
 * path stamped it -- so measuring age from it made orphans collectable on the
 * first `apply`, whatever the configured grace said.
 */
export function gcBlobs(store, options = {}) {
  const apply = options.apply === true;
  const limit = clamp(options.limit ?? 20, 1, 50);
  const drain = options.drain === true;
  const drainMax = clamp(options.drainMax ?? 5000, 1, 50_000);
  const graceDays = resolveOrphanGraceDays(store, options);
  let cutoff = Number.isFinite(graceDays) ? Date.now() - graceDays * DAY_MS : undefined;

  // One expression, used by the preview and the delete, so what is reported is
  // what is removed. `graceDays <= 0` means "collect now": `orphan_age >= now`.
  const orphanAge = 'COALESCE(orphaned_at, created_at)';
  const ageClause = cutoff === undefined ? '' : ` AND ${orphanAge} <= ?`;
  const selectOrphans = () =>
    store.all(
      `SELECT b.content_hash, b.char_count, b.orphaned_at, b.created_at
         FROM artifact_blobs b
        WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = b.content_hash)${ageClause}
        ORDER BY b.char_count DESC
        LIMIT ?`,
      ...(cutoff === undefined ? [limit] : [cutoff, limit]),
    );
  const countEligible = () =>
    Number(
      store.get(
        `SELECT COUNT(*) AS n
           FROM artifact_blobs b
          WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = b.content_hash)${ageClause}`,
        ...(cutoff === undefined ? [] : [cutoff]),
      )?.n ?? 0,
    );

  // With two writers on one archive, a hash that is unreferenced at selection
  // time can be re-referenced before the delete commits; selecting and deleting
  // inside one transaction is what makes "orphan" mean the same thing in both.
  let orphans = [];
  let stamped = 0;
  let batches = 0;
  let eligibleRemaining = 0;
  if (apply) {
    inTransaction(store.db, () => {
      // Stamp before selecting. This is what makes the grace period real: no
      // other code path ever wrote `orphaned_at`, so an orphan used to be
      // collectable on the very first `apply`, however many days were
      // configured. Stamping on first observation -- and never overwriting a
      // stamp -- is the conservative direction: a blob that merely looks old is
      // not deleted early.
      const stampTime = Date.now();
      const unstamped = store.all(
        `SELECT b.content_hash FROM artifact_blobs b
          WHERE b.orphaned_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = b.content_hash)
          LIMIT ?`,
        clamp(options.stampLimit ?? 2000, 1, 20_000),
      );
      for (const row of unstamped) {
        store.run(
          'UPDATE artifact_blobs SET orphaned_at = ? WHERE content_hash = ? AND orphaned_at IS NULL',
          stampTime,
          row.content_hash,
        );
      }
      stamped = unstamped.length;

      // Measure the cutoff from the stamp instant, not from entry. With a zero
      // grace period the batch stamped just now *is* past the cutoff, which is
      // what `orphanBlobDays: 0` promises; measuring from entry made that batch
      // wait for the next call.
      if (Number.isFinite(graceDays)) cutoff = stampTime - graceDays * DAY_MS;

      if (drain) {
        // The settings page offers "all eligible" as an explicit option. Each
        // round still uses the same bounded SELECT + DELETE, so a huge backlog
        // cannot turn into one unbounded transaction; drainMax caps the work.
        while (orphans.length < drainMax) {
          const batch = selectOrphans();
          if (batch.length === 0) break;
          batches += 1;
          for (const row of batch) {
            store.run('DELETE FROM artifact_blobs WHERE content_hash = ?', row.content_hash);
            orphans.push(row);
          }
        }
      } else {
        orphans = selectOrphans();
        for (const row of orphans) {
          store.run('DELETE FROM artifact_blobs WHERE content_hash = ?', row.content_hash);
        }
      }
      eligibleRemaining = countEligible();
    });
  } else {
    orphans = selectOrphans();
    eligibleRemaining = countEligible();
  }

  const graceLabel = Number.isFinite(graceDays) ? `${graceDays}d grace` : 'no grace period';
  if (orphans.length === 0) {
    const stampedNote = stamped > 0 ? ` Stamped ${stamped} newly orphaned ${stamped === 1 ? 'blob' : 'blobs'}; the grace period starts now.` : '';
    return [
      `No orphaned artifact blobs past the ${graceLabel}.${stampedNote}`,
      `stamped_orphans=${stamped}`,
      `eligible_remaining=${eligibleRemaining}`,
    ].join('\n');
  }

  const shown = orphans.slice(0, 20);
  const lines = [
    `${apply ? 'Deleted' : 'Previewing'} ${orphans.length} orphaned ${orphans.length === 1 ? 'blob' : 'blobs'} past the ${graceLabel}:`,
    ...shown.map(
      (row) =>
        `- hash=${String(row.content_hash).slice(0, 12)} chars=${row.char_count} orphaned=${new Date(row.orphaned_at ?? row.created_at).toISOString()}`,
    ),
  ];
  if (orphans.length > shown.length) lines.push(`- ... and ${orphans.length - shown.length} more`);
  if (stamped > 0) lines.push(`stamped_orphans=${stamped}`);
  lines.push(`eligible_remaining=${eligibleRemaining}`);
  if (drain && batches > 0) lines.push(`batches=${batches}`);
  lines.push(apply ? 'Reclaim with lcm_compact to shrink the database file.' : 'Pass apply=true to delete.');
  return lines.join('\n');
}

/**
 * The effective orphan-blob grace in days.
 *
 * `0` is a meaningful value ("no grace"), so it must not be confused with an
 * absent override.
 */
export function resolveOrphanGraceDays(store, options) {
  if (options.orphanBlobDays === null) return undefined;
  const requested = options.orphanBlobDays !== undefined ? options.orphanBlobDays : store.config?.retention?.orphanBlobDays;
  return Number.isFinite(requested) && requested >= 0 ? requested : undefined;
}
