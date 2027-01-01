/**
 * Archive maintenance: blob garbage collection, database compaction, integrity
 * repair, retention, and portable snapshots.
 *
 * Every function takes the `LcmStore` instance so it can reuse the store's
 * cached statements, and every mutating operation is preview-first: it reports
 * what it *would* do unless the caller passes `apply: true`. That mirrors
 * `opencode-lcm`, where `lcm_blob_gc`, `lcm_compact`, `lcm_retention_prune` and
 * `lcm_doctor` are all dry-run by default.
 */


import { parseJson } from './db.js';




/**
 * One entry point for the settings page's maintenance buttons.
 *
 * The page cannot reach a business service, so every button goes through this
 * dispatcher and the same `apply` flag the `/lcm` subcommands use: a preview never
 * writes. Actions are limited to housekeeping -- nothing here can install code or
 * change a spec.
 *
 * @param {object} store
 * @param {{action?: string, apply?: boolean}} options
 * @returns {string}
 */
export function runMaintenance(store, options = {}) {
  const apply = options.apply === true;
  // Forward the thresholds a preview needs to mean anything: a grace period that
  // cannot be overridden makes "collect now" unreachable from the page.
  const extra = {};
  if (Number.isFinite(options.orphanBlobDays)) extra.orphanBlobDays = options.orphanBlobDays;
  if (Number.isFinite(options.staleSessionDays)) extra.staleSessionDays = options.staleSessionDays;
  if (Number.isFinite(options.deletedSessionDays)) extra.deletedSessionDays = options.deletedSessionDays;
  if (Number.isFinite(options.limit)) extra.limit = options.limit;
  if (options.drain === true) extra.drain = true;
  if (Array.isArray(options.scopeSessionIds)) extra.scopeSessionIds = options.scopeSessionIds;
  const doctorOptions = {
    apply,
    integrity: options.integrity === true,
    ...(Number.isFinite(options.limit) ? { limit: options.limit } : {}),
    ...(typeof options.sessionID === 'string' && options.sessionID.length > 0 ? { sessionID: options.sessionID } : {}),
  };
  switch (options.action) {
    case 'doctor':
      return store.runDoctor(doctorOptions);
    case 'reindex':
      return store.runDoctor({ ...doctorOptions, reindex: true });
    case 'gc':
      return store.gcBlobs({ apply, ...extra });
    case 'compact':
      return store.compact({ apply, ...extra });
    case 'retention-report':
      return store.retentionReport({ ...extra });
    case 'retention':
      return store.retentionPrune({ apply, ...extra });
    default:
      return `Unknown maintenance action "${String(options.action ?? '')}".`;
  }
}



export { parseJson };

// After the move into lib/maintenance/*, the public names stay the same.
export { blobStats, gcBlobs, resolveOrphanGraceDays } from './maintenance/blobs.js';
export { compactDatabase } from './maintenance/compact.js';
export { sessionsRootFor, sampleIndexShape, sampleUnknownCharacters, doctor } from './maintenance/doctor.js';
export { markDeletedSessions, retentionReport, retentionPrune, resolvePolicy } from './maintenance/retention.js';
export { resolveSnapshotPath, redactSnapshotRows, exportSnapshot, importSnapshot } from './maintenance/snapshot.js';
