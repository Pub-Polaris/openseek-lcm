/**
 * sessions — 从 store.js 逐字搬出的一组方法。
 *
 * 搬移不改变行为：方法体未改，挂到 LcmStore.prototype 上，所以 this 照旧，
 * 调用方（tools / commands / recall / 测试）不需要改。
 *
 * @module store/sessions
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
export function attachSessions(StoreClass) {
  Object.assign(StoreClass.prototype, {
  /**
   * Insert or refresh one session row.
   *
   * @param {object} header the Harness `SessionHeader` (or a compatible subset)
   * @param {{title?: string}} [extra]
   */
  upsertSession(header, extra = {}) {
    const sessionId = typeof header?.id === 'string' ? header.id : undefined;
    if (!sessionId) return undefined;
    const parentSessionId = typeof header?.parentSession === 'string' ? header.parentSession : null;
    const existing = this.get('SELECT * FROM sessions WHERE session_id = ?', sessionId);
    const rootSessionId = this.resolveRootSessionId(sessionId, parentSessionId, existing);
    const depth = Number.isFinite(header?.delegationDepth)
      ? header.delegationDepth
      : parentSessionId
        ? (this.get('SELECT lineage_depth FROM sessions WHERE session_id = ?', parentSessionId)?.lineage_depth ?? 0) + 1
        : 0;
    const createdAt = Number.isFinite(header?.createdAt) ? header.createdAt : Date.now();
    const cwd = typeof header?.cwd === 'string' ? header.cwd : null;
    const title = typeof extra.title === 'string' && extra.title.length > 0 ? extra.title : (existing?.title ?? null);

    this.run(
      `INSERT INTO sessions (
         session_id, title, cwd, worktree_key, parent_session_id, root_session_id,
         lineage_depth, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         title = COALESCE(excluded.title, sessions.title),
         cwd = COALESCE(excluded.cwd, sessions.cwd),
         worktree_key = COALESCE(excluded.worktree_key, sessions.worktree_key),
         parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
         root_session_id = excluded.root_session_id,
         lineage_depth = excluded.lineage_depth,
         updated_at = excluded.updated_at`,
      sessionId,
      title,
      cwd,
      worktreeKeyOf(cwd),
      parentSessionId,
      rootSessionId,
      depth,
      createdAt,
      Date.now(),
    );
    return sessionId;
  },

  /** Walk the parent chain to the root, guarding against cycles. */
  resolveRootSessionId(sessionId, parentSessionId, existing) {
    if (existing?.root_session_id) return existing.root_session_id;
    if (!parentSessionId) return sessionId;
    const seen = new Set([sessionId]);
    let current = parentSessionId;
    for (let hops = 0; hops < 64; hops += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const row = this.get('SELECT root_session_id, parent_session_id FROM sessions WHERE session_id = ?', current);
      if (!row) return current;
      if (row.root_session_id && row.root_session_id !== current) return row.root_session_id;
      if (!row.parent_session_id) return current;
      current = row.parent_session_id;
    }
    return parentSessionId;
  },

  /** The last archived seq for a session, or -1. */
  watermark(sessionId) {
    return this.get('SELECT watermark_seq FROM sessions WHERE session_id = ?', sessionId)?.watermark_seq ?? -1;
  },

  setWatermark(sessionId, seq) {
    this.run('UPDATE sessions SET watermark_seq = MAX(watermark_seq, ?), updated_at = ? WHERE session_id = ?', seq, Date.now(), sessionId);
  },

  hasSession(sessionId) {
    return this.get('SELECT 1 AS present FROM sessions WHERE session_id = ?', sessionId) !== undefined;
  },

  sessionRow(sessionId) {
    return this.get('SELECT * FROM sessions WHERE session_id = ?', sessionId);
  },

  /**
   * Archive the message-bearing events of one session log.
   *
   * The caller supplies the log (from `ctx.sessionQuery.readSession`) and the
   * store skips everything at or below its watermark, so repeated backfills are
   * cheap and gaps left by a plugin reload self-heal.
   *
   * @param {object} header session header
   * @param {Array<{type: string, seq: number, time?: number, data?: unknown}>} events
   * @returns {{captured: number, skipped: number}}
   */
  capture(header, events) {
    if (!this.ready || !this.config.capture.enabled) return { captured: 0, skipped: 0 };
    const sessionId = this.upsertSession(header);
    if (!sessionId || !Array.isArray(events) || events.length === 0) return { captured: 0, skipped: 0 };

    const watermark = this.watermark(sessionId);
    let captured = 0;
    let skipped = 0;
    // Artifacts are written after the transaction commits. `insertArtifact`
    // necessarily commits its own blob+row pair, and `node:sqlite` has no nested
    // transactions, so collecting them here is what keeps the archive row and the
    // artifact body in agreement without a `BEGIN` inside a `BEGIN`.
    /** @type {Array<{messageId: string, artifact: object}>} */
    const pendingArtifacts = [];
    // The archived frontier. It advances only across a contiguous run of event
    // positions, so an event delivered ahead of the backfill -- a live
    // session/event that arrives before this session's first full read -- cannot
    // push the watermark over unarchived history and discard it.
    let frontier = watermark;

    // Ascending order is what lets the frontier advance contiguously.
    const ordered = [...events].sort(
      (a, b) => (Number.isFinite(a?.seq) ? a.seq : -1) - (Number.isFinite(b?.seq) ? b.seq : -1),
    );

    inTransaction(this.db, () => {
      for (const event of ordered) {
        const seq = Number.isFinite(event?.seq) ? event.seq : undefined;
        if (seq === undefined || seq <= frontier) {
          skipped += 1;
          continue;
        }

        if (this.captureSideEffectEvent(sessionId, event)) {
          this.counters.capturedEvents += 1;
        }

        // Remember the name behind each call id before its result arrives.
        if (event.type === 'tool/call') this.rememberToolCall(event.data);

        if (isMessageEventType(event.type)) {
          const message = messageOfEvent(event);
          const result = message
            ? this.captureMessage(sessionId, seq, event.time, message, this.toolNameFor(message), pendingArtifacts)
            : undefined;
          if (result) captured += 1;
        }

        // Advance only across contiguous positions. A gap leaves the frontier
        // behind, so the next backfill replays from it and repairs the archive.
        if (seq === frontier + 1) frontier = seq;
      }

      this.run(
        `UPDATE sessions
            SET watermark_seq = MAX(watermark_seq, ?),
                event_count = event_count + ?,
                updated_at = ?
          WHERE session_id = ?`,
        frontier,
        captured,
        Date.now(),
        sessionId,
      );
    });

    // Now that the message rows and the watermark are committed, write the
    // externalized bodies. Each insert is its own transaction, so a failure here
    // costs that one artifact rather than the whole capture.
    for (const entry of pendingArtifacts) {
      try {
        this.insertArtifact(sessionId, entry.messageId, entry.artifact);
      } catch (error) {
        this.logger?.warn?.(`[lcm] artifact write failed for ${entry.artifact?.artifactId}: ${error?.message ?? error}`);
      }
    }

    this.counters.capturedMessages += captured;
    return { captured, skipped };
  },

  /**
   * Store one normalized message plus its FTS row.
   *
   * Externalized artifacts are appended to `pendingArtifacts` instead of being
   * written here: this runs inside `capture`'s transaction, where `insertArtifact`
   * could not open one of its own.
   *
   * @param {Array<{messageId: string, artifact: object}>} [pendingArtifacts]
   */
  captureMessage(sessionId, seq, time, message, toolName, pendingArtifacts) {
    const messageId = typeof message.id === 'string' && message.id.length > 0 ? message.id : `${sessionId}:seq-${seq}`;
    const createdAt = Number.isFinite(time) ? time : Date.now();
    const normalized = normalizeMessage(message, {
      seq,
      createdAt,
      privacy: this.privacy,
      sessionId,
      toolName,
      sourcePath: this.toolPathFor(message),
      // Externalization thresholds live on the top-level config, not on
      // `capture`; merge so `normalizeMessage` sees one coherent object.
      config: {
        ...this.config.capture,
        largeContentThreshold: this.config.largeContentThreshold,
        artifactPreviewChars: this.config.artifactPreviewChars,
      },
    });

    // The capture-side filter declined this message: it is harness-injected, or a
    // system message the configuration excludes. Nothing is written, and the
    // watermark still advances so the skipped event is not replayed forever.
    if (!normalized) return false;

    const capped = truncate(normalized.text, this.config.capture.maxTextCharsPerMessage);

    this.run(
      `INSERT INTO messages (message_id, session_id, seq, role, created_at, info_json, text)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         seq = excluded.seq,
         role = excluded.role,
         created_at = excluded.created_at,
         deleted_at = NULL,
         info_json = excluded.info_json,
         text = excluded.text`,
      messageId,
      sessionId,
      seq,
      normalized.role,
      createdAt,
      normalized.infoJson,
      capped,
    );

    // The upsert above deliberately leaves the row's original `session_id` alone:
    // a message belongs to the session that first captured it, and a re-capture
    // from a fork must not move it between sessions. The search row has to agree
    // with that owner, not with whoever is capturing now. Indexing under the
    // capturing session let the two diverge, and a session-scoped delete only
    // matches one of them: `DELETE FROM messages WHERE session_id = ?` removed
    // the base row while `DELETE FROM message_fts WHERE session_id = ?` found
    // nothing to remove, leaving a search row that `lcm_grep` still returned for
    // content that no longer existed. Read the owner back instead of assuming the
    // write decided it.
    const owner = this.get('SELECT session_id FROM messages WHERE message_id = ?', messageId)?.session_id ?? sessionId;

    this.replaceFts('message_fts', 'message_id', messageId, () => {
      this.run(
        'INSERT INTO message_fts (session_id, message_id, role, created_at, content) VALUES (?, ?, ?, ?, ?)',
        owner,
        messageId,
        normalized.role,
        createdAt,
        explodeForIndex(capped),
      );
    });

    // Artifacts are written after the message row, in their own transaction:
    // `capture` already holds one, and `node:sqlite` throws on a nested `BEGIN`,
    // so the insert must not open a second one here.
    if (Array.isArray(pendingArtifacts)) {
      for (const artifact of normalized.artifacts) pendingArtifacts.push({ messageId, artifact });
    } else {
      for (const artifact of normalized.artifacts) this.insertArtifact(sessionId, messageId, artifact);
    }
    return true;
  },

  /**
   * Delete then insert one FTS row, tolerating a missing or duplicate row.
   *
   * @param {string} table FTS table name
   * @param {string} column the table's UNINDEXED id column
   * @param {string} id row identity to replace
   * @param {() => void} insert performs the insert
   */
  replaceFts(table, column, id, insert) {
    if (!this.ftsAvailable) return;
    try {
      this.run(`DELETE FROM ${table} WHERE ${column} = ?`, id);
      insert();
    } catch (error) {
      // An FTS tokenizer failure must not lose the archive row itself, and the
      // store degrades to substring scanning for the rest of this lifetime.
      this.ftsAvailable = false;
      this.logger?.warn?.(`[lcm] FTS write failed; falling back to substring search: ${error?.message ?? error}`);
    }
  },

  /**
   * Delete one FTS row.
   *
   * The id column is a parameter, exactly as in `replaceFts`: the FTS tables do
   * not share a column name, so hardcoding `message_id` made every call for
   * `summary_fts` or `artifact_fts` throw "no such column" -- and the swallowing
   * catch turned that into a silent no-op.
   *
   * @param {string} table FTS table name
   * @param {string} column the table's UNINDEXED id column
   * @param {string} id row identity to delete
   */
  deleteFts(table, column, id) {
    if (!this.ftsAvailable) return;
    try {
      this.run(`DELETE FROM ${table} WHERE ${column} = ?`, id);
    } catch {
      // Ignore: the row may not exist.
    }
  },

  /** Lineage of one session: ancestry, then direct children. */
  lineage(sessionId) {
    const row = this.sessionRow(sessionId);
    if (!row) return { found: false, sessionId };

    const ancestry = [];
    let current = row.parent_session_id;
    const seen = new Set([sessionId]);
    while (current && !seen.has(current) && ancestry.length < 64) {
      seen.add(current);
      const parent = this.sessionRow(current);
      if (!parent) {
        ancestry.push({ sessionId: current, missing: true });
        break;
      }
      ancestry.push({
        sessionId: parent.session_id,
        title: parent.title ?? undefined,
        depth: parent.lineage_depth,
      });
      current = parent.parent_session_id;
    }

    const children = this.all(
      'SELECT session_id, title, lineage_depth, updated_at FROM sessions WHERE parent_session_id = ? ORDER BY updated_at DESC LIMIT 100',
      sessionId,
    );

    return {
      found: true,
      sessionId,
      title: row.title ?? undefined,
      rootSessionId: row.root_session_id,
      depth: row.lineage_depth,
      cwd: row.cwd ?? undefined,
      ancestry,
      children: children.map((child) => ({
        sessionId: child.session_id,
        title: child.title ?? undefined,
        depth: child.lineage_depth,
      })),
    };
  }
  });
}
