/**
 * Portable snapshots: exporting a scope and merging it back.
 *
 * Split out of maintenance.js unchanged.
 *
 * @module maintenance/snapshot
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { SCHEMA_VERSION, inTransaction, parseJson, writeMeta } from '../db.js';
import { redactStructuredValue, redactText } from '../privacy.js';
import { explodeForIndex, formatBytes, truncate } from '../text.js';
import { SNAPSHOT_IDENTITY_COLUMNS, SNAPSHOT_JSON_COLUMNS } from './support.js';

/**
 * Resolve a caller-supplied snapshot path inside the archive directory.
 *
 * The path arrives as a model-facing tool argument, so it must be contained:
 * writing the archive anywhere on disk, or reading an arbitrary file and merging
 * its "messages" into the archive, are both things a tool argument must not be
 * able to do.
 *
 * @returns {{path: string}|{refusal: string}}
 */
export function resolveSnapshotPath(store, filePath, options, verb) {
  if (typeof filePath !== 'string' || filePath.length === 0) return { refusal: 'filePath is required.' };
  const root = store.config?.storeDir;
  if (typeof root !== 'string' || root.length === 0) {
    return options.allowOutsideStoreDir === true
      ? { path: filePath }
      : { refusal: `The archive directory is unknown, so a snapshot path cannot be contained and this ${verb} is refused.` };
  }
  const rootPath = resolve(root);
  const target = resolve(filePath);
  const inside = target === rootPath || target.startsWith(rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`);
  if (inside || options.allowOutsideStoreDir === true) return { path: target };
  return {
    refusal:
      `Refusing to ${verb} outside the archive directory: ${target} is not inside ${rootPath}. ` +
      'Pass allowOutsideStoreDir=true to override, and expect unredacted archive material to leave the archive.',
  };
}

/**
 * Redact every content column of a snapshot payload.
 *
 * Privacy is applied at capture, but `redactPatterns` can be configured *after*
 * content was archived, and an export is a copy of the raw tables -- the one
 * place where archive content leaves the plugin. Identity columns are left alone
 * so the snapshot still restores.
 */
export function redactSnapshotRows(store, rows) {
  const privacy = store.privacy;
  return rows.map((row) => {
    const next = {};
    for (const [key, value] of Object.entries(row)) {
      if (typeof value !== 'string' || SNAPSHOT_IDENTITY_COLUMNS.has(key)) {
        next[key] = value;
        continue;
      }
      if (SNAPSHOT_JSON_COLUMNS.has(key)) {
        const parsed = parseJson(value, undefined);
        next[key] = parsed === undefined ? redactText(value, privacy) : JSON.stringify(redactStructuredValue(parsed, privacy));
        continue;
      }
      next[key] = redactText(value, privacy);
    }
    return next;
  });
}

/** Write a portable, redacted JSON snapshot inside the archive directory. */
export function exportSnapshot(store, options = {}) {
  const resolvedPath = resolveSnapshotPath(store, options.filePath, options, 'write a snapshot');
  if (resolvedPath.refusal) return resolvedPath.refusal;
  const filePath = resolvedPath.path;
  const scope = typeof options.scope === 'string' && options.scope.length > 0 ? options.scope : 'session';
  const sessionId = typeof options.sessionID === 'string' && options.sessionID.length > 0 ? options.sessionID : undefined;
  const sessionIds = sessionId ? store.resolveScope(scope, sessionId) : store.listSessionIds();
  if (sessionIds.length === 0) return 'Nothing to export.';

  const placeholders = sessionIds.map(() => '?').join(', ');
  // Artifact bodies are not exported: since the blob split the body lives in
  // `artifact_blobs`, and shipping every externalized tool output into a JSON
  // file -- 1,051,156 characters live -- is the largest leak surface here. The
  // preview, hash and length identify the artifact without carrying it.
  const snapshot = {
    format: 'dsh-lcm-snapshot',
    version: 1,
    exportedAt: new Date().toISOString(),
    scope,
    sessions: redactSnapshotRows(store, store.all(`SELECT * FROM sessions WHERE session_id IN (${placeholders})`, ...sessionIds)),
    messages: redactSnapshotRows(store, store.all(`SELECT * FROM messages WHERE session_id IN (${placeholders})`, ...sessionIds)),
    artifacts: redactSnapshotRows(
      store,
      store.all(
        `SELECT artifact_id, session_id, message_id, block_index, artifact_kind, field_name,
                preview_text, content_hash, metadata_json, char_count, created_at
           FROM artifacts WHERE session_id IN (${placeholders})`,
        ...sessionIds,
      ),
    ),
    summaryNodes: redactSnapshotRows(store, store.all(`SELECT * FROM summary_nodes WHERE session_id IN (${placeholders})`, ...sessionIds)),
    summaryEdges: store.all(`SELECT * FROM summary_edges WHERE session_id IN (${placeholders})`, ...sessionIds),
    summaryState: store.all(`SELECT * FROM summary_state WHERE session_id IN (${placeholders})`, ...sessionIds),
    resumes: redactSnapshotRows(store, store.all(`SELECT * FROM resumes WHERE session_id IN (${placeholders})`, ...sessionIds)),
  };

  try {
    writeFileSync(filePath, JSON.stringify(snapshot), 'utf8');
  } catch (error) {
    return `Failed to write snapshot: ${error?.message ?? error}`;
  }

  return [
    `snapshot=${filePath}`,
    `scope=${scope}`,
    `redacted=true`,
    `sessions=${snapshot.sessions.length}`,
    `messages=${snapshot.messages.length}`,
    `artifacts=${snapshot.artifacts.length}`,
    `summary_nodes=${snapshot.summaryNodes.length}`,
    `bytes=${JSON.stringify(snapshot).length}`,
  ].join('\n');
}

/** Merge or replace from a portable JSON snapshot inside the archive directory. */
export function importSnapshot(store, options = {}) {
  const mode = options.mode;
  if (mode !== 'merge' && mode !== 'replace') return 'mode is required and must be "merge" or "replace".';
  const resolvedPath = resolveSnapshotPath(store, options.filePath, options, 'read a snapshot from');
  if (resolvedPath.refusal) return resolvedPath.refusal;
  const filePath = resolvedPath.path;
  if (!existsSync(filePath)) return `Snapshot not found: ${filePath}`;

  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    return `Snapshot is not valid JSON: ${error?.message ?? error}`;
  }
  if (snapshot?.format !== 'dsh-lcm-snapshot') return 'Not a dsh-lcm snapshot file.';

  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const targetIds = sessions.map((row) => row.session_id).filter(Boolean);
  const replaceTargets = mode === 'replace' && targetIds.length > 0;
  const placeholders = replaceTargets ? targetIds.map(() => '?').join(', ') : '';

  const sessionColumns = ['session_id', 'title', 'cwd', 'worktree_key', 'parent_session_id', 'root_session_id', 'lineage_depth', 'pinned', 'pin_reason', 'created_at', 'updated_at', 'compacted_at', 'deleted', 'event_count', 'watermark_seq'];
  const counts = { sessions: 0, messages: 0, artifacts: 0, summaryNodes: 0, resumes: 0 };

  // The delete and the insert share one transaction. Run separately, a crash
  // between them leaves the target sessions emptied and the snapshot content
  // unwritten -- the archive loses data *and* the import did not happen.
  inTransaction(store.db, () => {
    if (replaceTargets) {
      for (const table of ['messages', 'artifacts', 'summary_nodes', 'summary_edges', 'summary_state', 'resumes', 'events']) {
        store.run(`DELETE FROM ${table} WHERE session_id IN (${placeholders})`, ...targetIds);
      }
      if (store.ftsAvailable) {
        for (const table of ['message_fts', 'summary_fts', 'artifact_fts']) {
          store.run(`DELETE FROM ${table} WHERE session_id IN (${placeholders})`, ...targetIds);
        }
      }
    }

    for (const row of sessions) {
      if (!row?.session_id) continue;
      store.run(
        `INSERT INTO sessions (${sessionColumns.join(', ')})
         VALUES (${sessionColumns.map(() => '?').join(', ')})
         ON CONFLICT(session_id) DO UPDATE SET
           title = COALESCE(excluded.title, sessions.title),
           cwd = COALESCE(excluded.cwd, sessions.cwd),
           worktree_key = COALESCE(excluded.worktree_key, sessions.worktree_key),
           parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
           root_session_id = excluded.root_session_id,
           lineage_depth = excluded.lineage_depth,
           pinned = MAX(sessions.pinned, excluded.pinned),
           updated_at = MAX(sessions.updated_at, excluded.updated_at),
           watermark_seq = MAX(sessions.watermark_seq, excluded.watermark_seq)`,
        ...sessionColumns.map((column) => row[column] ?? null),
      );
      counts.sessions += 1;
    }

    for (const row of snapshot.messages ?? []) {
      store.run(
        `INSERT INTO messages (message_id, session_id, seq, role, created_at, deleted_at, info_json, text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           seq = MIN(messages.seq, excluded.seq),
           info_json = excluded.info_json,
           text = excluded.text`,
        row.message_id,
        row.session_id,
        row.seq,
        row.role,
        row.created_at,
        row.deleted_at ?? null,
        row.info_json,
        row.text ?? '',
      );
      counts.messages += 1;
    }

    for (const row of snapshot.artifacts ?? []) {
      // `content_text` is written as NULL on purpose: the body lives in
      // `artifact_blobs`, keyed by hash. A snapshot no longer carries bodies at
      // all, so an import restores the preview and the hash, not the payload.
      store.run(
        `INSERT INTO artifacts (artifact_id, session_id, message_id, block_index, artifact_kind, field_name, preview_text, content_text, content_hash, metadata_json, char_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO NOTHING`,
        row.artifact_id,
        row.session_id,
        row.message_id,
        row.block_index ?? 0,
        row.artifact_kind,
        row.field_name,
        row.preview_text,
        row.content_hash ?? null,
        row.metadata_json ?? '{}',
        row.char_count,
        row.created_at,
      );
      if (row.content_hash) {
        // The blob is only recreated when the snapshot still carries the body --
        // a snapshot written by this version does not, so a referenced hash
        // without a body is honestly absent rather than filled with a preview.
        const body = typeof row.content_text === 'string' ? row.content_text : null;
        if (body !== null) {
          store.run(
            'INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(content_hash) DO NOTHING',
            row.content_hash,
            body,
            row.char_count,
            row.created_at,
          );
        }
      }
      counts.artifacts += 1;
    }

    for (const row of snapshot.summaryNodes ?? []) {
      store.run(
        `INSERT INTO summary_nodes (node_id, session_id, level, node_kind, start_seq, end_seq, message_ids_json, summary_text, strategy, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO NOTHING`,
        row.node_id,
        row.session_id,
        row.level,
        row.node_kind,
        row.start_seq,
        row.end_seq,
        row.message_ids_json,
        row.summary_text,
        row.strategy,
        row.created_at,
      );
      counts.summaryNodes += 1;
    }

    for (const row of snapshot.summaryEdges ?? []) {
      store.run(
        'INSERT INTO summary_edges (session_id, parent_id, child_id, child_position) VALUES (?, ?, ?, ?) ON CONFLICT(parent_id, child_id) DO NOTHING',
        row.session_id,
        row.parent_id,
        row.child_id,
        row.child_position,
      );
    }

    for (const row of snapshot.resumes ?? []) {
      store.run(
        'INSERT INTO resumes (session_id, note, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at',
        row.session_id,
        row.note,
        row.updated_at,
      );
      counts.resumes += 1;
    }
  });

  // Derived layers are rebuilt rather than imported, so a snapshot from another
  // archive cannot carry a stale index into this one.
  const rebuilt = [];
  for (const id of targetIds.slice(0, 50)) {
    const result = store.buildSummaries(id, { force: true });
    if (result.rebuilt) rebuilt.push(`${id}:${result.nodes}`);
  }

  return [
    `mode=${mode}`,
    `imported_sessions=${counts.sessions}`,
    `imported_messages=${counts.messages}`,
    `imported_artifacts=${counts.artifacts}`,
    `imported_summary_nodes=${counts.summaryNodes}`,
    `imported_resumes=${counts.resumes}`,
    `summary_rebuilds=${rebuilt.length}`,
    'Run lcm_doctor apply=true to rebuild search indexes.',
  ].join('\n');
}
