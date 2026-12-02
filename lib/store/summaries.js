/**
 * The summary tree: building it, reading it back, and the one expansion path.
 *
 * Split out of `store.js` unchanged. Summaries are materialised views over the
 * message log -- the original text always stays -- so everything here is derived
 * state, and `expand` is how the derived layer hands back the original.
 *
 * @module store/summaries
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
export function attachSummaries(StoreClass) {
  Object.assign(StoreClass.prototype, {
  /**
   * Rebuild the deterministic summary tree for one session.
   *
   * Leaves cover `levelSize` consecutive archived messages; each higher level
   * folds `levelSize` children. Node ids are derived from the covered range, so
   * an unchanged archive produces identical ids and the rebuild is idempotent.
   *
   * @param {string} sessionId
   * @param {{force?: boolean}} [options]
   * @returns {{rebuilt: boolean, nodes: number, roots: string[]}}
   */
  buildSummaries(sessionId, options = {}) {
    if (!this.hasSession(sessionId)) return { rebuilt: false, nodes: 0, roots: [] };
    const { levelSize, minMessagesForTransform, perMessageBudget, summaryCharBudget, strategy } = this.config.summary;

    const messages = this.all(
      `SELECT message_id, seq, role, created_at, text FROM messages
        WHERE session_id = ? AND deleted_at IS NULL
        ORDER BY seq ASC`,
      sessionId,
    );
    if (messages.length < Math.max(2, minMessagesForTransform)) {
      return { rebuilt: false, nodes: 0, roots: [] };
    }

    // Keep the newest `freshTailMessages` out of the summary: those turns are
    // still verbatim in the model's working context, so summarizing them would
    // only duplicate what the model already sees.
    const tail = Math.max(0, this.config.freshTailMessages);
    const archived = tail > 0 ? messages.slice(0, Math.max(0, messages.length - tail)) : messages;
    if (archived.length === 0) return { rebuilt: false, nodes: 0, roots: [] };

    const signature = hashContent(`${archived.length}:${archived[0].seq}:${archived.at(-1).seq}:${archived.map((m) => m.message_id).join(',')}`);
    const state = this.get('SELECT * FROM summary_state WHERE session_id = ?', sessionId);
    if (!options.force && state?.archived_signature === signature) {
      return { rebuilt: false, nodes: 0, roots: parseJson(state.root_node_ids_json, []) };
    }

    this.counters.summaryRebuilds += 1;
    let nodes = 0;
    let roots = [];

    inTransaction(this.db, () => {
      this.run('DELETE FROM summary_edges WHERE session_id = ?', sessionId);
      this.run('DELETE FROM summary_nodes WHERE session_id = ?', sessionId);
      this.replaceFtsSession('summary_fts', sessionId);

      // Level 0: leaf nodes over consecutive messages.
      let level = 0;
      /** @type {Array<{nodeId: string, text: string, startSeq: number, endSeq: number, messageIds: string[]}>} */
      let current = [];
      for (let index = 0; index < archived.length; index += levelSize) {
        const chunk = archived.slice(index, index + levelSize);
        const startSeq = chunk[0].seq;
        const endSeq = chunk.at(-1).seq;
        const nodeId = this.summaryNodeId(sessionId, level, startSeq, endSeq);
        const text = this.renderLeafSummary(chunk, perMessageBudget, summaryCharBudget);
        this.insertSummaryNode({ nodeId, sessionId, level, kind: 'leaf', startSeq, endSeq, messageIds: chunk.map((m) => m.message_id), text, strategy });
        nodes += 1;
        current.push({ nodeId, text, startSeq, endSeq, messageIds: chunk.map((m) => m.message_id) });
      }

      // Higher levels fold the previous level until a single root remains.
      while (current.length > 1) {
        level += 1;
        const parents = [];
        for (let index = 0; index < current.length; index += levelSize) {
          const chunk = current.slice(index, index + levelSize);
          const startSeq = chunk[0].startSeq;
          const endSeq = chunk.at(-1).endSeq;
          const nodeId = this.summaryNodeId(sessionId, level, startSeq, endSeq);
          const text = compressText(chunk.map((child) => child.text).join(' '), summaryCharBudget);
          this.insertSummaryNode({
            nodeId,
            sessionId,
            level,
            kind: 'fold',
            startSeq,
            endSeq,
            messageIds: chunk.flatMap((child) => child.messageIds),
            text,
            strategy,
          });
          nodes += 1;
          for (let position = 0; position < chunk.length; position += 1) {
            this.run(
              'INSERT INTO summary_edges (session_id, parent_id, child_id, child_position) VALUES (?, ?, ?, ?) ON CONFLICT(parent_id, child_id) DO NOTHING',
              sessionId,
              nodeId,
              chunk[position].nodeId,
              position,
            );
          }
          parents.push({ nodeId, text, startSeq, endSeq, messageIds: chunk.flatMap((child) => child.messageIds) });
        }
        if (parents.length === current.length) break; // defensive: no progress
        current = parents;
      }

      roots = current.map((node) => node.nodeId);
      const latestCreated = messages.at(-1)?.created_at ?? 0;
      this.run(
        `INSERT INTO summary_state (
           session_id, archived_count, latest_message_created, archived_signature, root_node_ids_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           archived_count = excluded.archived_count,
           latest_message_created = excluded.latest_message_created,
           archived_signature = excluded.archived_signature,
           root_node_ids_json = excluded.root_node_ids_json,
           updated_at = excluded.updated_at`,
        sessionId,
        archived.length,
        latestCreated,
        signature,
        JSON.stringify(roots),
        Date.now(),
      );
    });

    return { rebuilt: true, nodes, roots };
  },

  /** Deterministic node id from the session, level and covered range. */
  summaryNodeId(sessionId, level, startSeq, endSeq) {
    return `lcm-${sessionId.slice(-12)}-L${level}-${startSeq}-${endSeq}`;
  },

  renderLeafSummary(chunk, perMessageBudget, budget) {
    return compressText(
      chunk.map((message) => `[seq ${message.seq}] ${summarizeMessage({ role: message.role, content: [{ type: 'text', text: message.text }] }, perMessageBudget)}`).join(' '),
      budget,
    );
  },

  insertSummaryNode({ nodeId, sessionId, level, kind, startSeq, endSeq, messageIds, text, strategy }) {
    this.run(
      `INSERT INTO summary_nodes (
         node_id, session_id, level, node_kind, start_seq, end_seq, message_ids_json, summary_text, strategy, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         summary_text = excluded.summary_text,
         message_ids_json = excluded.message_ids_json,
         created_at = excluded.created_at`,
      nodeId,
      sessionId,
      level,
      kind,
      startSeq,
      endSeq,
      JSON.stringify(messageIds),
      text,
      strategy,
      Date.now(),
    );
    if (this.ftsAvailable) {
      try {
        this.run(
          'INSERT INTO summary_fts (session_id, node_id, level, created_at, content) VALUES (?, ?, ?, ?, ?)',
          sessionId,
          nodeId,
          level,
          Date.now(),
          explodeForIndex(text),
        );
      } catch {
        this.ftsAvailable = false;
      }
    }
  },

  replaceFtsSession(table, sessionId) {
    if (!this.ftsAvailable) return;
    try {
      this.run(`DELETE FROM ${table} WHERE session_id = ?`, sessionId);
    } catch {
      this.ftsAvailable = false;
    }
  },

  /**
   * Progressively expand archived summary nodes.
   *
   * @param {object} options
   * @param {string} options.sessionId
   * @param {string} [options.nodeId]
   * @param {string} [options.query]
   * @param {number} [options.depth]
   * @param {number} [options.messageLimit]
   * @param {boolean} [options.includeRaw]
   */
  expand({ sessionId, nodeId, query, depth = 2, messageLimit = 4, includeRaw = false }) {
    if (!this.hasSession(sessionId)) return 'No archived capture for this session yet.';

    let target = nodeId ? this.get('SELECT * FROM summary_nodes WHERE node_id = ?', nodeId) : undefined;
    if (!target && nodeId) {
      // The caller's text becomes a LIKE pattern, so it must be escaped: a bare
      // `%` would otherwise match every node in the session. Two matches mean
      // the prefix is not a prefix at all, and guessing one would be wrong.
      const matches = this.all(
        "SELECT * FROM summary_nodes WHERE session_id = ? AND node_id LIKE ? ESCAPE '\\' ORDER BY node_id LIMIT 2",
        sessionId,
        `${escapeLike(nodeId)}%`,
      );
      if (matches.length > 1) return `Ambiguous node id "${nodeId}"; pass a longer id.`;
      target = matches[0];
    }

    if (!target && typeof query === 'string' && query.trim().length > 0) {
      const built = this.buildSummaries(sessionId);
      const roots = built.roots.length > 0 ? built.roots : parseJson(this.get('SELECT root_node_ids_json FROM summary_state WHERE session_id = ?', sessionId)?.root_node_ids_json, []);
      const candidates = this.gatherCandidates({ query, sessionIds: [sessionId], allowScan: true }).filter(
        (candidate) => candidate.sourceKind === 'summary',
      );
      const ranked = rankSearchCandidates(candidates, query, 1);
      target = ranked.length > 0 ? this.get('SELECT * FROM summary_nodes WHERE node_id = ?', ranked[0].id) : undefined;
      if (!target && roots.length > 0) target = this.get('SELECT * FROM summary_nodes WHERE node_id = ?', roots[0]);
    }

    if (!target) {
      const rootIds = parseJson(this.get('SELECT root_node_ids_json FROM summary_state WHERE session_id = ?', sessionId)?.root_node_ids_json, []);
      if (rootIds.length === 0) return 'No archived summary nodes for this session. Run lcm_describe or wait for capture.';
      return [
        'No summary node matched. Available roots:',
        ...rootIds.map((id) => {
          const row = this.get('SELECT node_id, level, summary_text, start_seq, end_seq FROM summary_nodes WHERE node_id = ?', id);
          return row ? `- ${row.node_id} L${row.level} seq ${row.start_seq}-${row.end_seq}: ${truncate(row.summary_text, 200)}` : `- ${id}`;
        }),
        'Pass nodeID to expand one of these.',
      ].join('\n');
    }

    const lines = [
      `node=${target.node_id}`,
      `session=${target.session_id}`,
      `level=${target.level}`,
      `kind=${target.node_kind}`,
      `seq_range=${target.start_seq}-${target.end_seq}`,
      `strategy=${target.strategy}`,
      `summary: ${target.summary_text}`,
    ];

    const children = this.all('SELECT child_id, child_position FROM summary_edges WHERE parent_id = ? ORDER BY child_position', target.node_id);
    if (children.length > 0) {
      lines.push(`children=${children.length}`);
      if (depth > 1) {
        for (const child of children.slice(0, 12)) {
          const row = this.get('SELECT node_id, level, summary_text, start_seq, end_seq FROM summary_nodes WHERE node_id = ?', child.child_id);
          if (!row) continue;
          lines.push(`  child L${row.level} seq ${row.start_seq}-${row.end_seq} ${row.node_id}: ${truncate(row.summary_text, 220)}`);
        }
        if (children.length > 12) lines.push(`  …${children.length - 12} more children omitted`);
      }
    }

    if (includeRaw) {
      const messageIds = parseJson(target.message_ids_json, []).slice(0, Math.max(1, messageLimit));
      lines.push(`raw_messages=${messageIds.length}${messageIds.length < parseJson(target.message_ids_json, []).length ? ` of ${parseJson(target.message_ids_json, []).length}` : ''}`);
      for (const id of messageIds) {
        const row = this.get('SELECT message_id, seq, role, created_at, text, info_json, deleted_at FROM messages WHERE message_id = ?', id);
        if (!row) {
          lines.push(`  [pruned: ${id}]`);
          continue;
        }
        const prefix = row.deleted_at ? '[removed] ' : '';
        lines.push(`  ${prefix}[seq ${row.seq}] ${row.role}: ${truncate(collapseWhitespace(row.text), 700)}`);
      }
    } else {
      lines.push('raw_messages=omitted (pass includeRaw=true when progressive summaries are insufficient)');
    }

    return lines.join('\n');
  },

  /** Human-readable description of archived capture for a scope. */
  describe({ sessionId, scope }) {
    const resolved = scope ?? this.config.scopeDefaults.describe;
    const sessionIds = this.resolveScope(resolved, sessionId);
    if (sessionIds.length === 0) return 'No archived capture yet.';

    const placeholders = sessionIds.map(() => '?').join(', ');
    const totals = this.get(
      `SELECT COUNT(*) AS messages,
              MIN(created_at) AS oldest,
              MAX(created_at) AS newest,
              SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS tombstones
         FROM messages WHERE session_id IN (${placeholders})`,
      ...sessionIds,
    ) ?? { messages: 0 };

    const byRole = this.all(
      `SELECT role, COUNT(*) AS n FROM messages
        WHERE session_id IN (${placeholders}) AND deleted_at IS NULL
        GROUP BY role ORDER BY n DESC`,
      ...sessionIds,
    );

    const summaryCount = this.get(
      `SELECT COUNT(*) AS n, MAX(level) AS max_level FROM summary_nodes WHERE session_id IN (${placeholders})`,
      ...sessionIds,
    ) ?? { n: 0 };

    const artifactCount = this.get(
      `SELECT COUNT(*) AS n, COALESCE(SUM(char_count), 0) AS chars FROM artifacts WHERE session_id IN (${placeholders})`,
      ...sessionIds,
    ) ?? { n: 0, chars: 0 };

    const lines = [
      `scope=${resolved}`,
      `sessions=${sessionIds.length}`,
      `messages=${totals.messages ?? 0}`,
      `tombstoned_messages=${totals.tombstones ?? 0}`,
      `roles=${byRole.map((row) => `${row.role}:${row.n}`).join(',') || 'none'}`,
      `oldest=${totals.oldest ? new Date(totals.oldest).toISOString() : 'n/a'}`,
      `newest=${totals.newest ? new Date(totals.newest).toISOString() : 'n/a'}`,
      `summary_nodes=${summaryCount.n ?? 0}`,
      `summary_max_level=${summaryCount.max_level ?? 0}`,
      `artifacts=${artifactCount.n ?? 0}`,
      `artifact_chars=${artifactCount.chars ?? 0}`,
    ];
    for (const id of sessionIds.slice(0, 20)) {
      const row = this.sessionRow(id);
      if (!row) continue;
      lines.push(
        `session=${row.session_id} messages=${this.get('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', id)?.n ?? 0} pinned=${row.pinned === 1} compacted_at=${row.compacted_at ?? 'n/a'} title=${truncate(row.title ?? '', 80) || 'n/a'}`,
      );
    }
    return lines.join('\n');
  },

  /**
   * Summary nodes fully contained in a seq span, as entry points.
   *
   * The tree spans the whole session, so the node *covering* a compacted span is
   * always the session-wide root -- useless as an entry point. The recoverable
   * ones sit entirely inside the span: expanding one walks its own levels down to
   * raw text.
   *
   * @returns {string[]} at most two node ids, coarsest first
   */
  containedSummaryNodes(sessionId, startSeq, endSeq) {
    if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || endSeq < startSeq) return [];
    try {
      return this.all(
        `SELECT node_id FROM summary_nodes
          WHERE session_id = ? AND start_seq >= ? AND end_seq <= ?
          ORDER BY level DESC, (end_seq - start_seq) DESC
          LIMIT 2`,
        sessionId,
        startSeq,
        endSeq,
      ).map((entry) => entry.node_id);
    } catch {
      return [];
    }
  }
  });
}
