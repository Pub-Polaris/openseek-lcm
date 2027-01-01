/**
 * Trimming prunable events and vacuuming the file back down.
 *
 * Split out of maintenance.js unchanged.
 *
 * @module maintenance/compact
 */

import { inTransaction } from '../db.js';
import { formatBytes, truncate } from '../text.js';
import { clamp } from './support.js';

/**
 * Prune internal events, checkpoint the WAL, and optionally VACUUM.
 *
 * The prune loops inside a single transaction rather than deleting one positional
 * `LIMIT` page: a 50-row clamp left a 133-row `turn/*` backlog permanently
 * unprunable while `lcm_compact` still reported that it had run. `compaction/summary`
 * rows are pruned too -- they were 96% of all event bytes live -- but their size
 * is removed at the source now: the capture path persists only the span fields the
 * pointer reads, so what this delete reclaims there is a bounded signpost. A
 * session whose compaction rows are pruned loses `latestCompaction`; the resume
 * note comes from `sessions.compacted_at` and survives.
 */
export function compactDatabase(store, options = {}) {
  const apply = options.apply === true;
  const limit = clamp(options.limit ?? 50, 1, 500);
  const vacuum = options.vacuum !== false;

  const before = store.stats();
  const freePagesBefore = Number(store.get('PRAGMA freelist_count')?.freelist_count ?? 0);
  const prunable = store.get(
    "SELECT COUNT(*) AS n FROM events WHERE event_type IN ('turn/start','turn/end','compaction/summary')",
  )?.n ?? 0;
  const sample = store.all(
    `SELECT id FROM events WHERE event_type IN ('turn/start','turn/end','compaction/summary') ORDER BY ts ASC LIMIT ?`,
    Math.min(limit, 20),
  );

  const lines = [
    `db_bytes_before=${before.dbBytes}`,
    `wal_bytes_before=${before.walBytes}`,
    `prunable_events=${prunable}`,
    `prunable_sample=${sample.length}`,
    `free_pages_before=${freePagesBefore}`,
  ];

  if (!apply) {
    lines.push('Preview only: pass apply=true to prune, checkpoint, and vacuum.');
    return lines.join('\n');
  }

  // One transaction, every matching row: `limit` bounds the *reported* sample,
  // not how much of a maintenance backlog a single call may clear.
  let pruned = 0;
  inTransaction(store.db, () => {
    const result = store.run("DELETE FROM events WHERE event_type IN ('turn/start','turn/end','compaction/summary')");
    pruned = Number(result?.changes ?? 0);
  });
  lines.push(`pruned_events=${pruned}`);

  if (vacuum) {
    try {
      // VACUUM cannot run inside a transaction. It rewrites the whole database
      // through the write-ahead log, so it must precede the final checkpoint --
      // the other order leaves the entire vacuumed database sitting in the WAL.
      store.db.exec('VACUUM');
      lines.push('vacuum=ok');
    } catch (error) {
      lines.push(`vacuum=failed (${error?.message ?? error})`);
    }
  }

  try {
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    lines.push('wal_checkpoint=truncate');
  } catch (error) {
    lines.push(`wal_checkpoint=failed (${error?.message ?? error})`);
  }

  const after = store.stats();
  const freePagesAfter = Number(store.get('PRAGMA freelist_count')?.freelist_count ?? 0);
  lines.push(`db_bytes_after=${after.dbBytes}`);
  lines.push(`wal_bytes_after=${after.walBytes}`);
  lines.push(`free_pages_after=${freePagesAfter}`);
  lines.push(`reclaimed=${formatBytes(Math.max(0, before.totalBytes - after.totalBytes))}`);
  return lines.join('\n');
}
