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

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import { SCHEMA_VERSION, inTransaction, parseJson, writeMeta } from './db.js';
import { redactStructuredValue, redactText } from './privacy.js';
import { explodeForIndex, formatBytes, truncate } from './text.js';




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
  if (Number.isFinite(options.limit)) extra.limit = options.limit;
  switch (options.action) {
    case 'doctor':
      return store.runDoctor({ apply });
    case 'reindex':
      return store.runDoctor({ apply, reindex: true });
    case 'gc':
      return store.gcBlobs({ apply, ...extra });
    case 'compact':
      return store.compact({ apply, ...extra });
    case 'retention':
      return store.retentionPrune({ apply, ...extra });
    default:
      return `Unknown maintenance action "${String(options.action ?? '')}".`;
  }
}



export { parseJson };

// 方法搬到 lib/maintenance/* 之后，对外的名字保持不变。
export { blobStats, gcBlobs, resolveOrphanGraceDays } from './maintenance/blobs.js';
export { compactDatabase } from './maintenance/compact.js';
export { sessionsRootFor, sampleIndexShape, sampleUnknownCharacters, doctor } from './maintenance/doctor.js';
export { markDeletedSessions, retentionReport, retentionPrune, resolvePolicy } from './maintenance/retention.js';
export { resolveSnapshotPath, redactSnapshotRows, exportSnapshot, importSnapshot } from './maintenance/snapshot.js';
