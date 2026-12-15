/**
 * admin — 从 store.js 逐字搬出的一组方法。
 *
 * 搬移不改变行为：方法体未改，挂到 LcmStore.prototype 上，所以 this 照旧，
 * 调用方（tools / commands / recall / 测试）不需要改。
 *
 * @module store/admin
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SCHEMA_VERSION, artifactsContentTextIsNotNull, inTransaction, openArchive, parseJson, plain, plainAll, readMeta, rebuildArtifactsTableIfNeeded, writeMeta } from '../db.js';
import { messageOfEvent, isMessageEventType, normalizeMessage, summarizeMessage } from '../messages.js';
import { compilePrivacy } from '../privacy.js';
import { COMPACTION_SPAN_FIELDS, eventPayloadJson, filePathOfArguments, int, nz, worktreeKeyOf } from './support.js';





import { cosineStored } from '../vectors.js';
import { confidenceFor, filterTokensByTfidf, rankSearchCandidates } from '../ranking.js';
import {
  INDEX_VERSION,
  buildFtsQuery,
  buildSnippet,
  collapseWhitespace,
  compressText,
  deepFreeze,
  escapeLike,
  explodeForIndex,
  formatBytes,
  hashContent,
  isCjkRun,
  pluralize,
  queryPhrases,
  shortNodeId,
  tokenizeQuery,
  truncate,
  unindexableRuns,
} from '../text.js';
import {
  blobStats,
  compactDatabase,
  doctor,
  gcBlobs,
  importSnapshot,
  exportSnapshot,
  retentionPrune,
  retentionReport,
  sessionsRootFor,
} from '../maintenance.js';

/** @param {Function} StoreClass */
export function attachAdmin(StoreClass) {
  Object.assign(StoreClass.prototype, {
  /**
   * Whether the derived search index still belongs to this schema version.
   *
   * Same reasoning as `artifactBodyMigrationNeeded`, for the same reason: the
   * recorded version is written before anything rebuilds, so "was it bumped" is a
   * one-shot answer. What the archive says about its own index is repeatable, and
   * the marker is on disk, so a failure survives the restart that clears
   * `ftsAvailable`.
   */
  searchIndexNeeded() {
    if (!this.ftsAvailable) return true;
    try {
      return String(readMeta(this.db, 'search_index_version') ?? '') !== String(INDEX_VERSION);
    } catch {
      return true;
    }
  },

  /**
   * Repopulate the three full-text tables from the base tables.
   *
   * The index stores n-gram-exploded text (see `explodeForIndex`), so this is the
   * only correct way to rebuild it — including after a schema upgrade changed the
   * tokenizer.
   *
   * @returns {number} documents indexed
   */
  rebuildSearchIndexes() {
    if (!this.ftsAvailable) return 0;
    let documents = 0;
    // A rebuild is thousands of inserts, so one transaction keeps activation fast
    // instead of paying a commit per row.
    inTransaction(this.db, () => {
      documents = this.writeSearchIndexRows();
    });
    return documents;
  },

  /** Insert every derived search row. Must be called inside a transaction. */
  writeSearchIndexRows() {
    let documents = 0;
    this.db.exec('DELETE FROM message_fts');
    this.db.exec('DELETE FROM summary_fts');
    this.db.exec('DELETE FROM artifact_fts');
    // Tombstoned messages stay out of the index, exactly as every query path
    // filters them and as `feedback/message-delete` removes their row. Rebuilding
    // them in would recreate, on the first repair, the drift the repair is for.
    for (const row of this.all('SELECT session_id, message_id, role, created_at, text FROM messages WHERE deleted_at IS NULL')) {
      this.run(
        'INSERT INTO message_fts (session_id, message_id, role, created_at, content) VALUES (?, ?, ?, ?, ?)',
        row.session_id,
        row.message_id,
        row.role,
        row.created_at,
        explodeForIndex(row.text ?? ''),
      );
      documents += 1;
    }
    for (const row of this.all('SELECT session_id, node_id, level, created_at, summary_text FROM summary_nodes')) {
      this.run(
        'INSERT INTO summary_fts (session_id, node_id, level, created_at, content) VALUES (?, ?, ?, ?, ?)',
        row.session_id,
        row.node_id,
        row.level,
        row.created_at,
        explodeForIndex(row.summary_text ?? ''),
      );
      documents += 1;
    }
    // Only the preview is indexed. The whole body used to be exploded into
    // n-grams -- 29.5 MB of index for 8.58 MB of text in the reference archive --
    // while the leading text is what makes an artifact discoverable. What is
    // indexed and what `gatherCandidates` reports therefore agree by construction.
    for (const row of this.all('SELECT session_id, artifact_id, message_id, artifact_kind, created_at, preview_text FROM artifacts')) {
      this.run(
        'INSERT INTO artifact_fts (session_id, artifact_id, message_id, artifact_kind, created_at, content) VALUES (?, ?, ?, ?, ?, ?)',
        row.session_id,
        row.artifact_id,
        row.message_id,
        row.artifact_kind,
        row.created_at,
        explodeForIndex(row.preview_text ?? ''),
      );
      documents += 1;
    }
    return documents;
  },

  /**
   * Summary nodes that still need a vector for this embedding set.
   *
   * Bounded on purpose: the caller embeds in batches and comes back, so a 14.8k-node
   * backfill never holds the process in one synchronous pass.
   *
   * @param {string} fingerprint which embedding set the caller produces
   * @param {number} limit
   * @returns {Array<{nodeId: string, sessionId: string, text: string}>}
   */
  summaryNodesNeedingVectors(fingerprint, limit = 128) {
    return this.all(
      `SELECT n.node_id AS nodeId, n.session_id AS sessionId, n.summary_text AS text
         FROM summary_nodes n
         LEFT JOIN node_vectors v ON v.node_id = n.node_id AND v.fingerprint = ?
        WHERE v.node_id IS NULL
        ORDER BY n.level ASC, n.created_at DESC
        LIMIT ?`,
      String(fingerprint),
      Math.max(1, Math.trunc(limit)),
    );
  },

  /**
   * Store vectors for summary nodes.
   *
   * @param {Array<{nodeId: string, sessionId: string, dim: number, scale: number, data: Buffer}>} rows
   * @param {string} fingerprint
   * @returns {number} rows written
   */
  upsertNodeVectors(rows, fingerprint) {
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    let written = 0;
    inTransaction(this.db, () => {
      for (const row of rows) {
        if (!row || typeof row.nodeId !== 'string') continue;
        this.run(
          `INSERT INTO node_vectors (node_id, session_id, dim, fingerprint, scale, vec, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET
             session_id = excluded.session_id,
             dim = excluded.dim,
             fingerprint = excluded.fingerprint,
             scale = excluded.scale,
             vec = excluded.vec,
             created_at = excluded.created_at`,
          row.nodeId,
          row.sessionId ?? '',
          Number(row.dim) || 0,
          String(fingerprint),
          Number(row.scale) || 0,
          row.data,
          Date.now(),
        );
        written += 1;
      }
    });
    return written;
  },

  /** How much of the summary tree is embedded, and for which sets. */
  vectorStats() {
    const rows = this.get('SELECT COUNT(*) AS n FROM node_vectors')?.n ?? 0;
    const nodes = this.get('SELECT COUNT(*) AS n FROM summary_nodes')?.n ?? 0;
    const byFingerprint = this.all(
      'SELECT fingerprint, COUNT(*) AS n FROM node_vectors GROUP BY fingerprint ORDER BY n DESC LIMIT 5',
    );
    return { rows: Number(rows), summaryNodes: Number(nodes), byFingerprint };
  },

  stats() {
    const count = (sql, ...params) => this.get(sql, ...params)?.n ?? 0;
    const bytesOf = (file) => {
      try {
        return existsSync(file) ? statSync(file).size : 0;
      } catch {
        return 0;
      }
    };
    const dbBytes = bytesOf(this.dbPath);
    const walBytes = bytesOf(`${this.dbPath}-wal`);
    const shmBytes = bytesOf(`${this.dbPath}-shm`);
    const byType = this.all('SELECT event_type, COUNT(*) AS n FROM events GROUP BY event_type ORDER BY n DESC LIMIT 10');

    return {
      schemaVersion: Number(this.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value ?? SCHEMA_VERSION),
      dbPath: this.dbPath,
      ftsAvailable: this.ftsAvailable,
      totalEvents: count('SELECT COUNT(*) AS n FROM events'),
      prunableEventCount: count("SELECT COUNT(*) AS n FROM events WHERE event_type IN ('turn/start','turn/end')"),
      sessionCount: count('SELECT COUNT(*) AS n FROM sessions'),
      rootSessionCount: count('SELECT COUNT(*) AS n FROM sessions WHERE parent_session_id IS NULL'),
      branchedSessionCount: count('SELECT COUNT(*) AS n FROM sessions WHERE parent_session_id IS NOT NULL'),
      pinnedSessionCount: count('SELECT COUNT(*) AS n FROM sessions WHERE pinned = 1'),
      worktreeCount: count('SELECT COUNT(DISTINCT worktree_key) AS n FROM sessions WHERE worktree_key IS NOT NULL'),
      messageCount: count('SELECT COUNT(*) AS n FROM messages'),
      deletedMessageCount: count('SELECT COUNT(*) AS n FROM messages WHERE deleted_at IS NOT NULL'),
      artifactCount: count('SELECT COUNT(*) AS n FROM artifacts'),
      // The body is only ever in the blob now, so this must stay 0 on an archive
      // written by this version; it is the measurement for "stored three times".
      artifactInlineBodyChars: count('SELECT COALESCE(SUM(LENGTH(content_text)), 0) AS n FROM artifacts'),
      artifactBlobCount: count('SELECT COUNT(*) AS n FROM artifact_blobs'),
      sharedArtifactBlobCount: count(
        'SELECT COUNT(*) AS n FROM artifact_blobs b WHERE (SELECT COUNT(*) FROM artifacts a WHERE a.content_hash = b.content_hash) > 1',
      ),
      orphanArtifactBlobCount: count(
        'SELECT COUNT(*) AS n FROM artifact_blobs b WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.content_hash = b.content_hash)',
      ),
      summaryNodeCount: count('SELECT COUNT(*) AS n FROM summary_nodes'),
      summaryStateCount: count('SELECT COUNT(*) AS n FROM summary_state'),
      resumeCount: count('SELECT COUNT(*) AS n FROM resumes'),
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes: dbBytes + walBytes + shmBytes,
      byType,
      counters: { ...this.counters },
      // Computed on demand rather than cached: it is a couple of indexed queries
      // on an `events` table that stays small, and a stale hit rate is worse than
      // a slow one.
      injection: this.injectionStats(),
      bytesLabel: formatBytes(dbBytes + walBytes + shmBytes),
    };
  },

  blobStats(options) {
    return blobStats(this, options);
  },

  gcBlobs(options) {
    return gcBlobs(this, options);
  },

  compact(options) {
    return compactDatabase(this, options);
  },

  runDoctor(options) {
    // `sessionsRoot` is what lets the doctor tell a live session from one whose log
    // is gone; a caller may override it, which is how the tests point at a fixture.
    return doctor(this, { sessionsRoot: sessionsRootFor(this.config?.storeDir), ...options });
  },

  retentionReport(options) {
    return retentionReport(this, options);
  },

  retentionPrune(options) {
    return retentionPrune(this, options);
  },

  exportSnapshot(options) {
    return exportSnapshot(this, options);
  },

  importSnapshot(options) {
    return importSnapshot(this, options);
  }
  });
}
