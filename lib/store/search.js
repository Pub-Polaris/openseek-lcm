/**
 * Search over the archive: scope resolution, candidate gathering, ranking hand-off.
 *
 * Split out of `store.js` unchanged. The methods keep using `this`, so they are
 * attached to `LcmStore.prototype` instead of being rewritten as free functions --
 * that keeps the move mechanical and the public shape identical.
 *
 * @module store/search
 */

import { cosineStored } from '../vectors.js';
import { confidenceFor, rankSearchCandidates } from '../ranking.js';
import {
  buildFtsQuery,
  buildSnippet,
  collapseWhitespace,
  escapeLike,
  isCjkRun,
  queryPhrases,
  tokenizeQuery,
  unindexableRuns,
  truncate,
} from '../text.js';
import { parseJson } from '../db.js';
import { FallbackReader } from './readpool.js';

/** @param {Function} StoreClass */
export function attachSearch(StoreClass) {
  Object.assign(StoreClass.prototype, {
  /** All archived session ids, newest first. */
  listSessionIds() {
    return this.all('SELECT session_id FROM sessions ORDER BY updated_at DESC').map((row) => row.session_id);
  },

  /** Document frequency of one token, used for TF-IDF token filtering. */
  documentFrequency(token) {
    const pattern = `%${escapeLike(token)}%`;
    const message = this.get("SELECT COUNT(*) AS n FROM messages WHERE deleted_at IS NULL AND text LIKE ? ESCAPE '\\'", pattern)?.n ?? 0;
    return message;
  },

  /**
   * Number of archived messages.
   *
   * This is the population documentFrequency() counts over, so it is also the
   * denominator for the corpus-commonness ratio.
   */
  messageCount() {
    return this.get('SELECT COUNT(*) AS n FROM messages')?.n ?? 0;
  },

  /** Total FTS document count across the three corpora. */
  totalDocuments() {
    const count = (table) => {
      try {
        return this.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0;
      } catch {
        return 0;
      }
    };
    return Math.max(1, count('message_fts') + count('summary_fts') + count('artifact_fts'));
  },

  /**
   * Resolve a retrieval scope to concrete session ids.
   *
   * @param {'session'|'root'|'worktree'|'all'} scope
   * @param {string} sessionId
   * @returns {string[]}
   */
  resolveScope(scope, sessionId) {
    switch (scope) {
      case 'all':
        return this.listSessionIds();
      case 'root': {
        const row = this.sessionRow(sessionId);
        const rootId = row?.root_session_id ?? sessionId;
        const ids = this.all('SELECT session_id FROM sessions WHERE root_session_id = ? ORDER BY updated_at DESC', rootId).map(
          (entry) => entry.session_id,
        );
        return ids.includes(rootId) ? ids : [rootId, ...ids];
      }
      case 'worktree': {
        const key = this.sessionRow(sessionId)?.worktree_key;
        if (!key) return [sessionId];
        return this.all('SELECT session_id FROM sessions WHERE worktree_key = ? ORDER BY updated_at DESC', key).map(
          (entry) => entry.session_id,
        );
      }
      case 'session':
      default: {
        // A session that was just forked has no archive of its own, and `session` is
        // the default scope -- so without this it starts out unable to find anything
        // its parent already knew. Inheriting by *scope* rather than by copying rows
        // keeps one copy of the parent's history, and makes the inheritance vanish
        // as soon as the child captures something of its own.
        const own = this.get(
          'SELECT 1 AS present FROM messages WHERE session_id = ? AND deleted_at IS NULL LIMIT 1',
          sessionId,
        );
        if (own !== undefined) return [sessionId];
        const row = this.sessionRow(sessionId);
        if (!row) return [sessionId];
        const inherited = [];
        const guard = new Set([sessionId]);
        let cursor = row.parent_session_id;
        while (typeof cursor === 'string' && cursor.length > 0 && !guard.has(cursor) && inherited.length < 8) {
          guard.add(cursor);
          inherited.push(cursor);
          cursor = this.sessionRow(cursor)?.parent_session_id;
        }
        return inherited.length > 0 ? [sessionId, ...inherited] : [sessionId];
      }
    }
  },

  /**
   * Gather raw candidates for a query inside a scope.
   *
   * @param {object} options
   * @param {string} options.query
   * @param {string[]} options.sessionIds
   * @param {boolean} [options.allowScan]
   * @param {Set<string>} [options.restrictMessageIds] restrict every corpus by these message ids; an
   *   empty set therefore restricts everything away, which is what an empty subtree means
   * @returns {Array<object>} ranked candidates
   */
  gatherCandidates({ query, sessionIds, allowScan = true, restrictMessageIds, indexedOnly = false }) {
    if (sessionIds.length === 0) return [];
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rankTokens = tokenizeQuery(query);
    const ftsQuery = buildFtsQuery(query);
    const candidates = [];
    // Terms the n-gram index is structurally unable to answer, whatever the
    // query looks like overall: a single Han character is a real word, but the
    // index stores bigrams, so `上` can only ever be found by a substring scan.
    const unindexable = unindexableRuns(query);

    const pushMessage = (row) => {
      candidates.push({
        id: row.message_id,
        type: row.role,
        sessionID: row.session_id,
        timestamp: row.created_at,
        snippet: buildSnippet(row.text, query, 280),
        content: row.text ?? '',
        sourceKind: 'message',
        sourceOrder: 0,
      });
    };

    if (ftsQuery && this.ftsAvailable) {
      try {
        for (const row of this.all(
          `SELECT f.message_id, m.session_id AS session_id, f.role, f.created_at,
                  m.text AS text, 0 AS source_order
             FROM message_fts f
             JOIN messages m ON m.message_id = f.message_id
            WHERE message_fts MATCH ?
              AND m.session_id IN (${placeholders})
              AND m.deleted_at IS NULL
            ORDER BY f.created_at DESC, f.message_id
            LIMIT 400`,
          ftsQuery,
          ...sessionIds,
        )) {
          pushMessage(row);
        }

        for (const row of this.all(
          `SELECT n.node_id, n.session_id, n.level, n.created_at, n.summary_text
             FROM summary_fts f
             JOIN summary_nodes n ON n.node_id = f.node_id
            WHERE summary_fts MATCH ?
              AND n.session_id IN (${placeholders})
            ORDER BY n.created_at DESC, n.node_id
            LIMIT 200`,
          ftsQuery,
          ...sessionIds,
        )) {
          candidates.push({
            id: row.node_id,
            type: 'summary',
            sessionID: row.session_id,
            timestamp: row.created_at,
            snippet: buildSnippet(row.summary_text, query, 280),
            content: row.summary_text ?? '',
            sourceKind: 'summary',
            sourceOrder: row.level ?? 0,
          });
        }

        for (const row of this.all(
          `SELECT a.artifact_id, a.session_id, a.message_id, a.artifact_kind, a.created_at, a.preview_text
             FROM artifact_fts f
             JOIN artifacts a ON a.artifact_id = f.artifact_id
            WHERE artifact_fts MATCH ?
              AND a.session_id IN (${placeholders})
            ORDER BY a.created_at DESC, a.artifact_id
            LIMIT 200`,
          ftsQuery,
          ...sessionIds,
        )) {
          candidates.push({
            id: row.artifact_id,
            type: `artifact:${row.artifact_kind}`,
            sessionID: row.session_id,
            messageID: row.message_id,
            timestamp: row.created_at,
            // The preview, not the body: the index holds only the preview, and
            // the body is fetched on demand by `lcm_artifact`.
            snippet: buildSnippet(row.preview_text, query, 280),
            content: row.preview_text ?? '',
            sourceKind: 'artifact',
            sourceOrder: 0,
          });
        }
      } catch (error) {
        this.logger?.warn?.(`[lcm] FTS query failed, using substring scan: ${error?.message ?? error}`);
      }
    }

    // The async path asks for the indexed corpora only and runs the two LIKE
    // scans in a read-only worker (see gatherCandidatesOffthread below).
    if (indexedOnly === true) return candidates;

    // Artifact bodies are in no index: `artifact_fts` holds previews only (0.33 M
    // chars against 77.7 M in the blobs), and `messages.text` keeps a placeholder
    // for anything externalized. So a term that exists *only* inside a body is
    // invisible to every path above, and 28% of this archive is in that state.
    //
    // A direct scan over the blobs costs ~145 ms on the local archive. Paying that
    // on every search would make `lcm_grep` feel slow for no reason, so it runs
    // only when the indexed paths came back nearly empty -- or always, if an
    // operator asks for it.
    const bodyFallback = this.config.search?.artifactFallback ?? 'auto';
    if (bodyFallback !== 'off' && (bodyFallback === 'always' || candidates.length < 3)) {
      const bodyTerms = [...new Set([...queryPhrases(query), ...rankTokens])]
        // Three Latin characters is the index's own floor; anything shorter turns
        // the scan into a 145 ms stop-word search.
        .filter((term) => term.length >= 3 && term.length <= 200)
        .slice(0, 2);
      for (const term of bodyTerms) {
        try {
          const pattern = `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
          for (const row of this.all(
            `SELECT a.artifact_id, a.session_id, a.message_id, a.artifact_kind, a.created_at,
                    m.role AS role, b.content_text AS body
               FROM artifact_blobs b
               JOIN artifacts a ON a.content_hash = b.content_hash
               JOIN messages m ON m.message_id = a.message_id
              WHERE b.content_text LIKE ? ESCAPE '\\'
                AND a.session_id IN (${placeholders})
              ORDER BY a.created_at DESC, a.artifact_id
              LIMIT 50`,
            pattern,
            ...sessionIds,
          )) {
            candidates.push({
              // Keyed by the owning message, not the artifact: what the model asked
              // about is the conversation, and the artifact is only where the text
              // happens to live. It also makes dedup collapse this with a direct
              // message hit, where the message (higher base) wins.
              id: row.message_id,
              type: row.role ?? 'artifact',
              sessionID: row.session_id,
              messageID: row.message_id,
              timestamp: row.created_at,
              snippet: buildSnippet(row.body ?? '', term, 280),
              content: row.body ?? '',
              sourceKind: 'artifact-body',
              sourceOrder: 0,
              via: 'artifact-body',
              artifactID: row.artifact_id,
            });
          }
        } catch (error) {
          // An archive written before blobs existed, or a corrupt blob table, must
          // degrade to the indexed paths rather than fail the search.
          this.logger?.warn?.(`[lcm] artifact body scan failed: ${error?.message ?? error}`);
        }
      }
    }

    // The LIKE scan is the fallback for sub-gram queries (the index needs three
    // Latin characters and two CJK ones) and for a database whose FTS tables
    // failed to build. It must also run when the index *did* answer a different
    // term of the same query: a hit on `上下文` says nothing about whether `上`
    // is contained, so "no candidates" is not the right trigger.
    if (allowScan && (candidates.length === 0 || unindexable.length > 0)) {
      const terms = [...new Set([...queryPhrases(query), ...rankTokens, ...unindexable])]
        // A single Latin character is too common to scan for; a single CJK
        // character is a word and is exactly the case this scan exists for.
        .filter((term) => term.length >= 2 || (term.length === 1 && isCjkRun(term)))
        .slice(0, 6);
      for (const term of terms) {
        if (candidates.length >= 400) break;
        const rows = this.all(
          `SELECT message_id, session_id, role, created_at, text
             FROM messages
            WHERE session_id IN (${placeholders})
              AND deleted_at IS NULL
              AND text LIKE ? ESCAPE '\\'
            ORDER BY created_at DESC, message_id
            LIMIT 120`,
          ...sessionIds,
          `%${escapeLike(term)}%`,
        );
        for (const row of rows) pushMessage(row);
      }
    }

    // A summary-scoped search must restrict every corpus by the subtree, not
    // only messages: an artifact row that survives the filter is precisely the
    // leak the restriction exists to prevent. A caller that passed a set asked
    // for a restriction, including the empty set an empty subtree produces.
    if (restrictMessageIds) {
      return candidates.filter((candidate) => {
        if (candidate.sourceKind === 'message') return restrictMessageIds.has(candidate.id);
        if (candidate.sourceKind === 'artifact') return restrictMessageIds.has(candidate.messageID);
        return true;
      });
    }
    return candidates;
  },

  /**
   * Scoped search over the archive.
   *
   * @param {object} options
   * @returns {Array<object>|string} ranked results, or a message when nothing was searched
   */
  grep({ query, sessionId, scope, limit = 5, offset = 0, summaryId, allowScan = true, semantic = undefined }) {
    const trimmed = collapseWhitespace(query);
    if (trimmed.length === 0) return 'A non-empty query is required.';
    if (!this.hasSession(sessionId)) return 'No archived capture for this session yet.';

    const sessionIds = this.resolveScope(scope ?? this.config.scopeDefaults.grep, sessionId);
    let restrictMessageIds;
    if (summaryId) {
      // An unresolvable node must answer rather than silently widen the search
      // back to the whole scope: a caller that named a subtree asked for one.
      if (!this.get('SELECT 1 AS present FROM summary_nodes WHERE node_id = ?', summaryId)) {
        return `No summary node matched "${summaryId}".`;
      }
      restrictMessageIds = new Set(this.descendantMessageIds(summaryId));
    }

    const candidates = this.gatherCandidates({ query: trimmed, sessionIds, allowScan, restrictMessageIds });

    // Semantic hits are appended, never substituted: the literal candidates stay
    // exactly as they are, so an exact identifier still ranks first. They are what
    // lets a paraphrased query return anything at all -- with a purely lexical
    // search that case returns nothing.
    if (semantic?.queryVec?.length) {
      try {
        candidates.push(
          ...this.semanticCandidates({
            sessionIds,
            queryVec: semantic.queryVec,
            fingerprint: semantic.fingerprint,
            limit: semantic.limit,
            minSimilarity: semantic.minSimilarity,
          }),
        );
      } catch (error) {
        // A retrieval aid must never turn a working search into a failing one.
        this.logger?.warn?.(`[lcm] semantic retrieval failed: ${error?.message ?? error}`);
      }
    }

    if (candidates.length === 0) return [];
    // Over-fetch so pagination stays meaningful after dedup and ranking.
    const ranked = rankSearchCandidates(candidates, trimmed, limit + offset + 8);
    // Buckets are caller-measured, so an unconfigured archive gets `provenance`
    // only -- no invented number.
    const buckets = this.config?.search?.confidenceBuckets;
    const decorated = Array.isArray(buckets) && buckets.length > 0
      ? ranked.map((row) => ({
          ...row,
          confidence: confidenceFor(row.score, buckets),
        }))
      : ranked;
    return decorated.slice(offset, offset + limit);
  },

  /** Every raw message id referenced by a summary node and its descendants. */
  descendantMessageIds(nodeId) {
    const node = this.get('SELECT * FROM summary_nodes WHERE node_id = ?', nodeId);
    if (!node) return [];
    const ids = new Set(parseJson(node.message_ids_json, []));
    const queue = [nodeId];
    const seen = new Set([nodeId]);
    while (queue.length > 0) {
      const current = queue.shift();
      const children = this.all('SELECT child_id FROM summary_edges WHERE parent_id = ? ORDER BY child_position', current);
      for (const child of children) {
        if (seen.has(child.child_id)) continue;
        seen.add(child.child_id);
        const childNode = this.get('SELECT message_ids_json FROM summary_nodes WHERE node_id = ?', child.child_id);
        for (const id of parseJson(childNode?.message_ids_json, [])) ids.add(id);
        queue.push(child.child_id);
      }
    }
    return [...ids];
  },

  /**
   * Candidates from vector similarity over the summary tree.
   *
   * Semantic hits only ever *propose* a node; the text the model finally reads still
   * comes from `lcm_expand`, so a wrong neighbour costs a wasted lookup rather than a
   * fabricated answer. That is the whole reason this stays a retrieval aid.
   *
   * @param {{sessionIds: string[], queryVec: ArrayLike<number>, fingerprint: string, limit?: number, minSimilarity?: number}} input
   * @returns {Array<object>} candidates shaped like the lexical ones
   */
  semanticCandidates(input) {
    const { sessionIds, queryVec, fingerprint } = input ?? {};
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) return [];
    if (!queryVec || typeof queryVec.length !== 'number' || queryVec.length === 0) return [];
    const limit = Math.max(1, Math.trunc(input.limit ?? 20));
    const minSimilarity = Number.isFinite(input.minSimilarity) ? input.minSimilarity : 0.35;
    const placeholders = sessionIds.map(() => '?').join(', ');

    let rows;
    try {
      rows = this.all(
        `SELECT v.node_id AS node_id, v.session_id AS session_id, v.dim AS dim, v.scale AS scale, v.vec AS vec,
                n.summary_text AS summary_text, n.level AS level, n.created_at AS created_at
           FROM node_vectors v
           JOIN summary_nodes n ON n.node_id = v.node_id
          WHERE v.fingerprint = ?
            AND v.dim = ?
            AND v.session_id IN (${placeholders})`,
        String(fingerprint),
        queryVec.length,
        ...sessionIds,
      );
    } catch {
      // A pre-0.5 archive has no vector table; semantic retrieval is simply absent.
      return [];
    }

    const scored = [];
    for (const row of rows) {
      const similarity = cosineStored(queryVec, {
        dim: Number(row.dim) || 0,
        scale: Number(row.scale) || 0,
        data: row.vec,
      });
      if (similarity < minSimilarity) continue;
      scored.push({
        similarity,
        row,
      });
    }
    scored.sort((left, right) => right.similarity - left.similarity);

    return scored.slice(0, limit).map(({ similarity, row }) => ({
      id: row.node_id,
      type: `summary:L${row.level}`,
      sessionID: row.session_id,
      timestamp: row.created_at,
      snippet: truncate(collapseWhitespace(String(row.summary_text ?? '')), 240),
      content: String(row.summary_text ?? ''),
      sourceKind: 'summary-semantic',
      sourceOrder: row.level ?? 0,
      via: 'semantic',
      similarity: Number(similarity.toFixed(4)),
    }));
  },

  /** Lazily created read-only worker for the expensive fallback scans. */
  fallbackReader() {
    if (!this._fallbackReader) {
      if (typeof this.dbPath !== 'string' || this.dbPath.length === 0) {
        throw new Error('archive path unavailable for the read worker');
      }
      this._fallbackReader = new FallbackReader(this.dbPath);
    }
    return this._fallbackReader;
  },

  /**
   * Async candidate gathering for tool calls: the FTS part stays here (sub-ms),
   * and the two LIKE scans run in the read-only worker so the host event loop
   * never blocks for the 0.4-1.1 s they take on a large archive. The SQL and
   * the candidate shapes are identical to gatherCandidates; a worker failure
   * degrades to indexed-only results rather than falling back to a main-thread
   * scan.
   */
  async gatherCandidatesOffthread({ query, sessionIds, allowScan = true, restrictMessageIds }) {
    if (sessionIds.length === 0) return [];
    const candidates = this.gatherCandidates({ query, sessionIds, allowScan: false, indexedOnly: true });
    const rankTokens = tokenizeQuery(query);
    const unindexable = unindexableRuns(query);

    const bodyFallback = this.config.search?.artifactFallback ?? 'auto';
    if (bodyFallback !== 'off' && (bodyFallback === 'always' || candidates.length < 3)) {
      const bodyTerms = [...new Set([...queryPhrases(query), ...rankTokens])]
        .filter((term) => term.length >= 3 && term.length <= 200)
        .slice(0, 2);
      if (bodyTerms.length > 0) {
        try {
          const reader = this.fallbackReader();
          for (const term of bodyTerms) {
            const rows = await reader.scan({ kind: 'body', term, sessionIds });
            for (const row of rows) {
              candidates.push({
                id: row.message_id,
                type: row.role ?? 'artifact',
                sessionID: row.session_id,
                messageID: row.message_id,
                timestamp: row.created_at,
                snippet: buildSnippet(row.body ?? '', term, 280),
                content: row.body ?? '',
                sourceKind: 'artifact-body',
                sourceOrder: 0,
                via: 'artifact-body',
                artifactID: row.artifact_id,
              });
            }
          }
        } catch (error) {
          this.logger?.warn?.(`[lcm] off-thread artifact body scan failed: ${error?.message ?? error}`);
        }
      }
    }

    if (allowScan && (candidates.length === 0 || unindexable.length > 0)) {
      const terms = [...new Set([...queryPhrases(query), ...rankTokens, ...unindexable])]
        .filter((term) => term.length >= 2 || (term.length === 1 && isCjkRun(term)))
        .slice(0, 6);
      if (terms.length > 0) {
        try {
          const reader = this.fallbackReader();
          for (const term of terms) {
            if (candidates.length >= 400) break;
            const rows = await reader.scan({ kind: 'messages', term, sessionIds });
            for (const row of rows) {
              candidates.push({
                id: row.message_id,
                type: row.role,
                sessionID: row.session_id,
                timestamp: row.created_at,
                snippet: buildSnippet(row.text, query, 280),
                content: row.text ?? '',
                sourceKind: 'message',
                sourceOrder: 0,
              });
            }
          }
        } catch (error) {
          this.logger?.warn?.(`[lcm] off-thread message scan failed: ${error?.message ?? error}`);
        }
      }
    }

    if (restrictMessageIds) {
      return candidates.filter((candidate) => {
        if (candidate.sourceKind === 'message') return restrictMessageIds.has(candidate.id);
        if (candidate.sourceKind === 'artifact') return restrictMessageIds.has(candidate.messageID);
        return true;
      });
    }
    return candidates;
  },

  /** Async twin of grep(): same ranking, with fallback scans in the worker. */
  async grepAsync({ query, sessionId, scope, limit = 5, offset = 0, summaryId, allowScan = true, semantic = undefined }) {
    const trimmed = collapseWhitespace(query);
    if (trimmed.length === 0) return 'A non-empty query is required.';
    if (!this.hasSession(sessionId)) return 'No archived capture for this session yet.';

    const sessionIds = this.resolveScope(scope ?? this.config.scopeDefaults.grep, sessionId);
    let restrictMessageIds;
    if (summaryId) {
      if (!this.get('SELECT 1 AS present FROM summary_nodes WHERE node_id = ?', summaryId)) {
        return `No summary node matched "${summaryId}".`;
      }
      restrictMessageIds = new Set(this.descendantMessageIds(summaryId));
    }

    const candidates = await this.gatherCandidatesOffthread({
      query: trimmed,
      sessionIds,
      allowScan,
      restrictMessageIds,
    });

    if (semantic?.queryVec?.length) {
      try {
        candidates.push(
          ...this.semanticCandidates({
            sessionIds,
            queryVec: semantic.queryVec,
            fingerprint: semantic.fingerprint,
            limit: semantic.limit,
            minSimilarity: semantic.minSimilarity,
          }),
        );
      } catch (error) {
        this.logger?.warn?.(`[lcm] semantic retrieval failed: ${error?.message ?? error}`);
      }
    }

    if (candidates.length === 0) return [];
    const ranked = rankSearchCandidates(candidates, trimmed, limit + offset + 8);
    const buckets = this.config?.search?.confidenceBuckets;
    const decorated =
      Array.isArray(buckets) && buckets.length > 0
        ? ranked.map((row) => ({
            ...row,
            confidence: confidenceFor(row.score, buckets),
          }))
        : ranked;
    return decorated.slice(offset, offset + limit);
  }
  });
}
