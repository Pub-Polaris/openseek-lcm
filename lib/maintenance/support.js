/**
 * Small shared helpers for the maintenance modules.
 *
 * @module maintenance/support
 */

export function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Snapshot columns that identify a row rather than carry content.
 *
 * Redaction is content-focused: rewriting an id would break the snapshot's own
 * cross-references (`message_id`, `content_hash`, node ids).
 */
export const SNAPSHOT_IDENTITY_COLUMNS = new Set([
  'artifact_id',
  'artifact_kind',
  'block_index',
  'child_id',
  'child_position',
  'content_hash',
  'created_at',
  'deleted',
  'deleted_at',
  'end_seq',
  'event_count',
  'field_name',
  'id',
  'key',
  'level',
  'lineage_depth',
  'message_id',
  'node_id',
  'node_kind',
  'orphaned_at',
  'parent_id',
  'parent_session_id',
  'pinned',
  'role',
  'root_session_id',
  'seq',
  'session_id',
  'start_seq',
  'strategy',
  'ts',
  'updated_at',
  'watermark_seq',
  'worktree_key',
]);

/** Columns holding serialized JSON, redacted structurally rather than as text. */
export const SNAPSHOT_JSON_COLUMNS = new Set([
  'info_json',
  'metadata_json',
  'message_ids_json',
  'payload_json',
  'root_node_ids_json',
]);

/**
 * How many rows the doctor's two index detectors look at.
 *
 * Both are sampled on purpose. A full comparison of `message_fts.content` against
 * `explodeForIndex(text)` is not affordable: joining the FTS table on its UNINDEXED
 * `message_id` makes SQLite read every row of both tables, which measured 27 s on a
 * 49k-message archive. Sampling the FTS content table by `id` and looking each
 * message up by primary key measured 12 ms. Same check, 2000x cheaper.
 */
export const SHAPE_SAMPLE = 200;

export const TEXT_SAMPLE = 2000;
