/**
 * Age-based pruning, and the report that shows what pruning would remove.
 *
 * Split out of maintenance.js unchanged.
 *
 * @module maintenance/retention
 */

import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { inTransaction } from '../db.js';
import { DAY_MS, clamp } from './support.js';

/**
 * Mark archive rows whose session log no longer exists on disk.
 *
 * The archive is a derived cache and the session log is its source of truth, so a
 * missing log directory is the one honest "this session is gone" signal that does
 * not depend on a host event. Pinned sessions are never marked: pinning means
 * "keep this whatever else happens".
 *
 * @returns {number} rows newly marked
 */
export function markDeletedSessions(store, sessionsRoot) {
  const present = new Set();
  let workspaces = [];
  try {
    workspaces = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let unreadable = 0;
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    try {
      for (const entry of readdirSync(resolve(sessionsRoot, workspace.name), { withFileTypes: true })) {
        if (entry.isDirectory()) present.add(entry.name);
      }
    } catch {
      // One unreadable workspace is enough to make this pass unsound: its sessions
      // would be missing from `present` and every one of them would be marked
      // deleted. "Cannot see it" is not "it is gone".
      unreadable += 1;
    }
  }
  if (unreadable > 0) return 0;

  const candidates = store.all(
    "SELECT session_id FROM sessions WHERE COALESCE(deleted, 0) = 0 AND COALESCE(pinned, 0) = 0 AND session_id LIKE 'session-%'",
  );
  let marked = 0;
  const now = Date.now();
  for (const row of candidates) {
    if (present.has(row.session_id)) continue;
    store.run('UPDATE sessions SET deleted = 1, updated_at = ? WHERE session_id = ?', now, row.session_id);
    marked += 1;
  }
  return marked;
}

/** Preview stale sessions, deleted sessions, and orphan blobs. */
export function retentionReport(store, options = {}) {
  const policy = resolvePolicy(store, options);
  const limit = clamp(options.limit ?? 20, 1, 50);
  const now = Date.now();
  // A model-driven call passes the calling session's own tree: pruning the whole
  // archive on a tool call is not something a model may decide. Without the list
  // this is the operator path (command / settings page) and covers everything.
  const scopedIds = Array.isArray(options.scopeSessionIds) ? options.scopeSessionIds : null;
  const scopeSql = scopedIds ? ` AND session_id IN (${scopedIds.map(() => '?').join(', ')})` : '';
  const scopeParams = scopedIds ?? [];
  const lines = [
    ...(scopedIds ? [`scoped_sessions=${scopedIds.length} (only the calling session tree; orphan blobs are archive-wide and not collected)`] : []),
    `stale_session_days=${policy.staleSessionDays ?? 'disabled'}`,
    `deleted_session_days=${policy.deletedSessionDays ?? 'disabled'}`,
    `orphan_blob_days=${policy.orphanBlobDays ?? 'disabled'}`,
  ];

  if (policy.staleSessionDays !== undefined) {
    const cutoff = now - policy.staleSessionDays * DAY_MS;
    const rows = store.all(
      `SELECT session_id, updated_at, pinned FROM sessions
        WHERE pinned = 0 AND updated_at < ?${scopeSql} ORDER BY updated_at ASC LIMIT ?`,
      cutoff,
      ...scopeParams,
      limit,
    );
    lines.push(`stale_sessions=${rows.length}`);
    for (const row of rows) lines.push(`  stale session=${row.session_id} updated=${new Date(row.updated_at).toISOString()}`);
  }

  if (policy.deletedSessionDays !== undefined) {
    const cutoff = now - policy.deletedSessionDays * DAY_MS;
    const rows = store.all(
      `SELECT session_id, updated_at FROM sessions WHERE deleted = 1 AND updated_at < ?${scopeSql} ORDER BY updated_at ASC LIMIT ?`,
      cutoff,
      ...scopeParams,
      limit,
    );
    lines.push(`deleted_sessions=${rows.length}`);
    for (const row of rows) lines.push(`  deleted session=${row.session_id} updated=${new Date(row.updated_at).toISOString()}`);
  }

  if (!scopedIds && policy.orphanBlobDays !== undefined) {
    const cutoff = now - policy.orphanBlobDays * DAY_MS;
    // The same age expression `gcBlobs` uses: `orphaned_at` when stamped, the
    // blob's creation time otherwise. Testing `orphaned_at IS NULL` as "old
    // enough" made every unstamped orphan instantly collectable.
    const rows = store.all(
      `SELECT content_hash, char_count, orphaned_at, created_at FROM artifact_blobs
        WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = artifact_blobs.content_hash)
          AND COALESCE(orphaned_at, created_at) <= ?
        ORDER BY char_count DESC LIMIT ?`,
      cutoff,
      limit,
    );
    lines.push(`orphan_blobs=${rows.length}`);
    for (const row of rows) lines.push(`  orphan hash=${String(row.content_hash).slice(0, 12)} chars=${row.char_count}`);
  }

  lines.push('Nothing is pruned by this report; use lcm_retention_prune with apply=true.');
  return lines.join('\n');
}

/** Apply retention policy. */
export function retentionPrune(store, options = {}) {
  const policy = resolvePolicy(store, options);
  const apply = options.apply === true;
  const limit = clamp(options.limit ?? 20, 1, 50);
  const now = Date.now();
  const scopedIds = Array.isArray(options.scopeSessionIds) ? options.scopeSessionIds : null;
  const scopeSql = scopedIds ? ` AND session_id IN (${scopedIds.map(() => '?').join(', ')})` : '';
  const scopeParams = scopedIds ?? [];
  const actions = [];

  if (policy.staleSessionDays !== undefined) {
    const cutoff = now - policy.staleSessionDays * DAY_MS;
    const rows = store.all(`SELECT session_id FROM sessions WHERE pinned = 0 AND updated_at < ?${scopeSql} LIMIT ?`, cutoff, ...scopeParams, limit);
    actions.push({ kind: 'stale-session', ids: rows.map((row) => row.session_id) });
  }
  if (policy.deletedSessionDays !== undefined) {
    const cutoff = now - policy.deletedSessionDays * DAY_MS;
    const rows = store.all(`SELECT session_id FROM sessions WHERE deleted = 1 AND updated_at < ?${scopeSql} LIMIT ?`, cutoff, ...scopeParams, limit);
    actions.push({ kind: 'deleted-session', ids: rows.map((row) => row.session_id) });
  }

  // The configured blob grace was computed here and then dropped: only session
  // rules were ever acted on, so `retention.orphanBlobDays` applied nowhere.
  let orphanHashes = [];
  // Orphans are archive-wide (a blob carries no session): a scoped tool call must
  // not collect them. The operator path leaves scopedIds null and still does.
  if (!scopedIds && policy.orphanBlobDays !== undefined) {
    const cutoff = now - policy.orphanBlobDays * DAY_MS;
    orphanHashes = store.all(
      `SELECT content_hash FROM artifact_blobs
        WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = artifact_blobs.content_hash)
          AND COALESCE(orphaned_at, created_at) <= ?
        ORDER BY char_count DESC LIMIT ?`,
      cutoff,
      limit,
    ).map((row) => row.content_hash);
  }

  const lines = [
    ...(scopedIds ? [`scoped_sessions=${scopedIds.length} (only the calling session tree; orphan blobs not collected)`] : []),
    `policy_stale_days=${policy.staleSessionDays ?? 'disabled'}`,
    `policy_deleted_days=${policy.deletedSessionDays ?? 'disabled'}`,
    `policy_orphan_blob_days=${policy.orphanBlobDays ?? 'disabled'}`,
  ];
  for (const action of actions) {
    lines.push(`${apply ? 'Pruned' : 'Would prune'} ${action.ids.length} ${action.kind} ${action.ids.length === 1 ? 'entry' : 'entries'}`);
    for (const id of action.ids) lines.push(`  ${action.kind} session=${id}`);
  }
  if (!scopedIds && policy.orphanBlobDays !== undefined) {
    lines.push(`${apply ? 'Pruned' : 'Would prune'} ${orphanHashes.length} orphaned ${orphanHashes.length === 1 ? 'blob' : 'blobs'}`);
    for (const hash of orphanHashes) lines.push(`  orphan blob hash=${String(hash).slice(0, 12)}`);
  }

  if (!apply) {
    lines.push('Pass apply=true to prune.');
    return lines.join('\n');
  }

  inTransaction(store.db, () => {
    for (const action of actions) {
      for (const id of action.ids) {
        store.run('DELETE FROM messages WHERE session_id = ?', id);
        store.run('DELETE FROM artifacts WHERE session_id = ?', id);
        store.run('DELETE FROM summary_nodes WHERE session_id = ?', id);
        store.run('DELETE FROM summary_edges WHERE session_id = ?', id);
        store.run('DELETE FROM summary_state WHERE session_id = ?', id);
        store.run('DELETE FROM resumes WHERE session_id = ?', id);
        store.run('DELETE FROM events WHERE session_id = ?', id);
        store.run('DELETE FROM sessions WHERE session_id = ?', id);
      }
    }
    for (const hash of orphanHashes) {
      // Inside the transaction and re-checked: a blob that gained a referrer
      // between the report and the delete must survive.
      store.run(
        'DELETE FROM artifact_blobs WHERE content_hash = ? AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = artifact_blobs.content_hash)',
        hash,
      );
    }
    if (store.ftsAvailable) {
      for (const action of actions) {
        for (const id of action.ids) {
          store.run('DELETE FROM message_fts WHERE session_id = ?', id);
          store.run('DELETE FROM summary_fts WHERE session_id = ?', id);
          store.run('DELETE FROM artifact_fts WHERE session_id = ?', id);
        }
      }
    }
  });

  lines.push(`pruned_sessions=${actions.reduce((sum, action) => sum + action.ids.length, 0)}`);
  lines.push(`pruned_blobs=${orphanHashes.length}`);
  return lines.join('\n');
}

export function resolvePolicy(store, options) {
  const configured = store.config.retention;
  return {
    staleSessionDays: options.staleSessionDays !== undefined ? options.staleSessionDays : configured.staleSessionDays,
    deletedSessionDays: options.deletedSessionDays !== undefined ? options.deletedSessionDays : configured.deletedSessionDays,
    orphanBlobDays: options.orphanBlobDays !== undefined ? options.orphanBlobDays : configured.orphanBlobDays,
  };
}
