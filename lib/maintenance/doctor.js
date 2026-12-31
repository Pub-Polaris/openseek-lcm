/**
 * Integrity inspection: index drift, orphan rows, derived-layer staleness.
 *
 * Split out of maintenance.js unchanged.
 *
 * @module maintenance/doctor
 */

import { resolve } from 'node:path';
import { writeMeta } from '../db.js';
import { INDEX_VERSION, explodeForIndex } from '../text.js';
import { markDeletedSessions } from './retention.js';
import { SHAPE_SAMPLE, TEXT_SAMPLE, clamp } from './support.js';

/**
 * Check archive integrity and optionally repair the derived layers.
 *
 * The base table is derived from the Harness session log, so a corrupt FTS
 * index or a stale `summary_state` row is recoverable; a missing message in the
 * base table is reported but never invented.
 */
/**
 * `<DSH_HOME>/sessions`, derived from the archive's own directory.
 *
 * The doctor needs it to tell "this session still exists" from "its log is gone".
 * Derived rather than configured: `storeDir` already pins the archive to a
 * harness home, and a second knob could disagree with it.
 */
export function sessionsRootFor(storeDir) {
  if (typeof storeDir !== 'string' || storeDir.length === 0) return undefined;
  return resolve(storeDir, '..', '..', 'sessions');
}

/**
 * Rows whose stored index content is not what the current rules would produce.
 *
 * This is the detector for a failure with no error and no count to notice: the row
 * exists, `count(*)` agrees, and `MATCH` returns nothing. Two ways to get there --
 * a writer that stored raw text instead of the exploded form (`unicode61` sees a
 * whole Chinese run as one token), or an upgrade that changed the indexing rules
 * while every old row stayed indexed the old way.
 *
 * @returns {{rows: number, sampled: number, orphaned: number}}
 */
export function sampleIndexShape(store, limit = SHAPE_SAMPLE) {
  const total = store.get('SELECT COUNT(*) AS n FROM message_fts_content')?.n ?? 0;
  if (total === 0) return { rows: 0, sampled: 0, orphaned: 0 };
  const step = Math.max(1, Math.floor(total / limit));
  const ids = store
    .all('SELECT id FROM message_fts_content WHERE id % ? = 0 LIMIT ?', step, limit)
    .map((row) => Number(row.id));
  if (ids.length === 0) return { rows: 0, sampled: 0, orphaned: 0 };

  const placeholders = ids.map(() => '?').join(', ');
  const rows = store.all(
    `SELECT c1 AS message_id, c4 AS content FROM message_fts_content WHERE id IN (${placeholders})`,
    ...ids,
  );
  let drift = 0;
  let orphaned = 0;
  for (const row of rows) {
    const message = store.get('SELECT text FROM messages WHERE message_id = ?', String(row.message_id));
    if (!message) {
      orphaned += 1;
      continue;
    }
    if (explodeForIndex(message.text ?? '') !== row.content) drift += 1;
  }
  return { rows: drift, sampled: rows.length, orphaned };
}

/**
 * Characters in the archive that this Unicode version does not define.
 *
 * Every letter, number and mark the runtime can classify is indexed now, so text
 * that still falls through is text newer than the runtime's Unicode data -- exactly
 * what `\p{Cn}` (unassigned) means. Private-use characters (`\p{Co}`) are left out:
 * they are font icons, not a gap in Unicode coverage, and counting them would bury
 * the signal.
 */
export function sampleUnknownCharacters(store, limit = TEXT_SAMPLE) {
  const rows = store.all('SELECT text FROM messages WHERE deleted_at IS NULL ORDER BY rowid LIMIT ?', limit);
  const unassigned = /\p{Cn}/u;
  let count = 0;
  const samples = [];
  for (const row of rows) {
    for (const character of String(row.text ?? '')) {
      if (!unassigned.test(character)) continue;
      count += 1;
      if (samples.length < 3) {
        const tag = `U+${character.codePointAt(0).toString(16).toUpperCase()}`;
        if (!samples.includes(tag)) samples.push(tag);
      }
    }
  }
  return { count, sampled: rows.length, samples };
}

export function doctor(store, options = {}) {
  const apply = options.apply === true;
  const sessionId = typeof options.sessionID === 'string' && options.sessionID.length > 0 ? options.sessionID : undefined;
  const limit = clamp(options.limit ?? 20, 1, 50);

  const findings = [];
  // Full structural check is expensive (about 10 s on a 1 GiB archive), so it is
  // opt-in and meant to run in the maintenance worker, never on the host event
  // loop. PRAGMA quick_check catches broken pages without comparing every index.
  let integrityLine;
  if (options.integrity === true) {
    let verdict = 'ok';
    try {
      const rows = store.all('PRAGMA quick_check');
      const bad = rows.map((row) => String(Object.values(row)[0])).filter((value) => value !== 'ok');
      if (bad.length > 0) verdict = `fail (${bad.slice(0, 3).join('; ')})`;
    } catch (error) {
      verdict = `fail (${error?.message ?? error})`;
    }
    integrityLine = `integrity=${verdict}`;
    if (verdict !== 'ok') findings.push(`integrity_check ${verdict}`);
  }

  // Before anything else, settle `sessions.deleted`. `retention.deletedSessionDays`
  // reads that column and nothing used to write it, so the rule could never fire.
  // The signal available without a host-side delete event is the same one the
  // archive itself rests on: the session log is the source of truth, so a session
  // whose log directory is gone is deleted.
  if (apply && typeof options.sessionsRoot === 'string' && options.sessionsRoot.length > 0) {
    const marked = markDeletedSessions(store, options.sessionsRoot);
    if (marked > 0) findings.push(`sessions_marked_deleted count=${marked}`);
  }

  const orphanMessages = store.all(
    `SELECT m.session_id, COUNT(*) AS n
       FROM messages m
       LEFT JOIN sessions s ON s.session_id = m.session_id
      WHERE s.session_id IS NULL
      ${sessionId ? 'AND m.session_id = ?' : ''}
      GROUP BY m.session_id
      LIMIT ?`,
    ...(sessionId ? [sessionId, limit] : [limit]),
  );
  for (const row of orphanMessages) findings.push(`messages_without_session session=${row.session_id} count=${row.n}`);

  // A session that captured events but holds no messages is a lost capture. A
  // session that captured nothing is a stub -- a parent created for lineage, or a
  // session whose log so far is only lifecycle events -- and reporting those makes
  // `findings` never reach zero, which is the state this report exists to reach.
  const missingSessions = store.all(
    `SELECT s.session_id FROM sessions s
      WHERE s.event_count > 0
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.session_id)
        ${sessionId ? 'AND s.session_id = ?' : ''}
      LIMIT ?`,
    ...(sessionId ? [sessionId, limit] : [limit]),
  );
    // Reported, not counted as a finding. There is no repair: a session that captured
  // events but produced no message row lost its capture, and inventing a message
  // would be worse than the gap. Counting it would hold indings above zero
  // forever, which is the one thing the report exists to avoid.
  const sessionsWithoutMessages = missingSessions.length;

  const artifactOrphans = store.get(
    `SELECT COUNT(*) AS n FROM artifacts a
      WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.message_id = a.message_id)`,
  )?.n ?? 0;
  if (artifactOrphans > 0) findings.push(`artifacts_without_message count=${artifactOrphans}`);

  const danglingEdges = store.get(
    `SELECT COUNT(*) AS n FROM summary_edges e
      WHERE NOT EXISTS (SELECT 1 FROM summary_nodes n WHERE n.node_id = e.parent_id)
         OR NOT EXISTS (SELECT 1 FROM summary_nodes n WHERE n.node_id = e.child_id)`,
  )?.n ?? 0;
  if (danglingEdges > 0) findings.push(`summary_edges_with_missing_node count=${danglingEdges}`);

  const ftsCounts = store.ftsAvailable
    ? {
        message: store.get('SELECT COUNT(*) AS n FROM message_fts')?.n ?? 0,
        summary: store.get('SELECT COUNT(*) AS n FROM summary_fts')?.n ?? 0,
        artifact: store.get('SELECT COUNT(*) AS n FROM artifact_fts')?.n ?? 0,
      }
    : { message: 0, summary: 0, artifact: 0 };
  // Compare like with like. A tombstoned message has no FTS row by design -- it
  // is filtered out of every query -- and `writeSearchIndexRows` skips it too, so
  // counting tombstones in the baseline is drift the design guarantees: it can
  // never be repaired and never clears.
  const baseCounts = {
    message: store.get('SELECT COUNT(*) AS n FROM messages WHERE deleted_at IS NULL')?.n ?? 0,
    summary: store.get('SELECT COUNT(*) AS n FROM summary_nodes')?.n ?? 0,
    artifact: store.get('SELECT COUNT(*) AS n FROM artifacts')?.n ?? 0,
  };
  const totalMessages = store.get('SELECT COUNT(*) AS n FROM messages')?.n ?? 0;
  for (const key of ['message', 'summary', 'artifact']) {
    if (ftsCounts[key] !== baseCounts[key]) {
      findings.push(`fts_drift corpus=${key} fts=${ftsCounts[key]} base=${baseCounts[key]}`);
    }
  }

  // Counting alone cannot see every kind of drift. A search row left behind by a
  // session-scoped delete can be exactly offset by a base row that was never
  // indexed, and the totals then agree. Such an orphan row is no longer returned
  // by grep (the queries join the base tables), but it still occupies the index
  // and skews any count that assumes one row per base row. Ask the question with
  // no such blind spot: does this row's base row exist at all?
  const orphanFts = store.ftsAvailable
    ? {
        message:
          store.get(
            'SELECT COUNT(*) AS n FROM message_fts f WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.message_id = f.message_id)',
          )?.n ?? 0,
        summary:
          store.get(
            'SELECT COUNT(*) AS n FROM summary_fts f WHERE NOT EXISTS (SELECT 1 FROM summary_nodes n WHERE n.node_id = f.node_id)',
          )?.n ?? 0,
        artifact:
          store.get(
            'SELECT COUNT(*) AS n FROM artifact_fts f WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.artifact_id = f.artifact_id)',
          )?.n ?? 0,
      }
    : { message: 0, summary: 0, artifact: 0 };
  for (const key of ['message', 'summary', 'artifact']) {
    if (orphanFts[key] > 0) findings.push(`fts_rows_without_base corpus=${key} count=${orphanFts[key]}`);
  }

  // Counts agreeing proves nothing about *shape*. `message_fts` uses `unicode61`,
  // so its `content` must be `explodeForIndex(text)`: store the raw text instead and
  // the row is present, the count matches, and `MATCH` returns nothing -- a whole
  // Chinese run is one token to that tokenizer. The same symptom appears when an
  // upgrade changes the index rules: every row is still there, indexed the old way.
  // Sampling is what keeps this cheap (see `sampleIndexShape`).
  const shape = store.ftsAvailable ? sampleIndexShape(store) : { rows: 0, sampled: 0, orphaned: 0 };
  if (shape.rows > 0) findings.push(`index_shape_drift rows=${shape.rows} sampled=${shape.sampled}`);

  // The coverage fuse. Every letter and number the runtime knows how to classify is
  // indexed now, so the only text that can still fall through is text this ICU does
  // not know: code points that are unassigned in its Unicode version (a newer one
  // shipped in a newer Node). That is exactly what `\p{Cn}` reports.
  const unknown = sampleUnknownCharacters(store);

  // `archived_count` counts the messages the summary tree actually covers, and
  // that is deliberately the live messages minus the fresh tail kept verbatim in
  // context. Comparing it against every live message reports `stale` forever for
  // any summarized session under the default config.
  const freshTail = Math.max(0, store.config.freshTailMessages ?? 0);
  // The same expression, with the session id bound, drives both the check and the
  // repair: a state row the check calls stale has to be repairable, or doctor can
  // never converge.
  const staleStateWhere = `st.archived_count <> MAX(
        0,
        (SELECT COUNT(*) FROM messages m WHERE m.session_id = st.session_id AND m.deleted_at IS NULL) - ?
      )`;
  const staleState = store.get(`SELECT COUNT(*) AS n FROM summary_state st WHERE ${staleStateWhere}`, freshTail)?.n ?? 0;
  if (staleState > 0) findings.push(`summary_state_stale count=${staleState}`);

  if (findings.length === 0 && totalMessages === 0) {
    return 'Archive is empty; nothing to check.';
  }

  const lines = [
    `sessions=${totalMessages > 0 ? store.get('SELECT COUNT(*) AS n FROM sessions')?.n ?? 0 : 0}`,
    `messages=${totalMessages}`,
    `summary_nodes=${baseCounts.summary}`,
    `artifacts=${baseCounts.artifact}`,
    `fts_available=${store.ftsAvailable}`,
    ...(integrityLine ? [integrityLine] : []),
    `index_shape_drift rows=${shape.rows} sampled=${shape.sampled}`,
    `index_unknown_characters text=${unknown.count} sampled=${unknown.sampled}`,
    `sessions_without_messages=${sessionsWithoutMessages}${missingSessions.length >= limit ? '+' : ''}`,
    findings.length === 0 ? 'findings=none' : `findings=${findings.length}`,
    ...findings,
  ];

  if (!apply) {
    if (options.reindex === true) lines.push('reindex=requested (pass apply=true to rebuild)');
    lines.push(findings.length === 0 ? 'Nothing to repair.' : 'Pass apply=true to rebuild the derived layers.');
    return lines.join('\n');
  }

  let repaired = 0;
  // Orphan messages: recreate the minimal session row so lineage queries work.
  for (const row of orphanMessages) {
    store.run(
      `INSERT INTO sessions (session_id, root_session_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO NOTHING`,
      row.session_id,
      row.session_id,
      Date.now(),
    );
    repaired += 1;
  }

  // Dangling edges: drop them.
  if (danglingEdges > 0) {
    store.run(
      `DELETE FROM summary_edges
        WHERE NOT EXISTS (SELECT 1 FROM summary_nodes n WHERE n.node_id = summary_edges.parent_id)
           OR NOT EXISTS (SELECT 1 FROM summary_nodes n WHERE n.node_id = summary_edges.child_id)`,
    );
    repaired += 1;
  }

  // Rebuild the derived search corpora from the base tables. A latched
  // `ftsAvailable` is exactly the state that needs repairing, so the flag must
  // not be what stops the repair: clear it and let the rebuild try -- and report
  // only a rebuild that actually ran, so `repairs_applied` stays a fact.
  // Orphans count as repair-needed too: the rebuild is what removes them, and a
  // matching pair of counts must not talk the repair out of running.
  // An explicit `reindex` forces the rebuild even when the counts agree. Counts
  // cannot see a *format* change: when the tokenizer or the folding changes, every
  // row is still there and every count still matches, yet older rows were indexed
  // the old way. That is a rebuild nothing else will trigger.
  const ftsRepairNeeded =
    options.reindex === true ||
    shape.rows > 0 ||
    ftsCounts.message !== baseCounts.message ||
    ftsCounts.summary !== baseCounts.summary ||
    ftsCounts.artifact !== baseCounts.artifact ||
    orphanFts.message > 0 ||
    orphanFts.summary > 0 ||
    orphanFts.artifact > 0;
  if (ftsRepairNeeded) {
    if (!store.ftsAvailable) {
      // `rebuildSearchIndexes` returns 0 while the flag is false, so it has to be
      // cleared first; a rebuild that still fails latches it again on its own.
      store.ftsAvailable = true;
    }
    try {
      const documents = store.rebuildSearchIndexes();
      // Record the same marker `init` writes, so a repaired index is not rebuilt
      // again on the next start. The marker means "this index belongs to this
      // set of index rules" -- INDEX_VERSION, not the schema number.
      writeMeta(store.db, 'search_index_version', INDEX_VERSION);
      repaired += 1;
      lines.push(`fts_rebuilt=${documents} documents`);
    } catch (error) {
      lines.push(`fts_rebuild_failed=${error?.message ?? error}`);
    }
  }

  // Repair the summary state the check complained about. A tree rebuild alone is
  // not enough: `archived_count` is only rewritten when the tree is genuinely
  // rebuilt, and a tombstone inside the tree can leave the count stale while the
  // tree itself is still correct. Restating it is what lets the next report say
  // `findings=none`; a row that is already current is not touched, so
  // `repairs_applied` stays a fact rather than a claim.
  //
  // The `freshTail` binding appears **twice** on purpose: the statement has one
  // placeholder in `SET` and one inside `staleStateWhere`, and `node:sqlite` fills a
  // missing binding with NULL instead of failing. With a single binding the update
  // matched no rows -- silently, `changes = 0` -- so `summary_state_stale` was
  // reported on every run and repaired on none.
  const restated = store.run(
    `UPDATE summary_state AS st
        SET archived_count = MAX(
          0,
          (SELECT COUNT(*) FROM messages m WHERE m.session_id = st.session_id AND m.deleted_at IS NULL) - ?
        )
      WHERE ${staleStateWhere}${sessionId ? ' AND st.session_id = ?' : ''}`,
    ...(sessionId ? [freshTail, freshTail, sessionId] : [freshTail, freshTail]),
  );
  if ((restated?.changes ?? 0) > 0) {
    repaired += restated.changes;
    lines.push(`summary_state_restated=${restated.changes}`);
  }

  // Rebuild the summary tree for the affected sessions, and only when it really is
  // out of date: rebuilding an unchanged tree would report a repair that changed
  // nothing.
  const sessionsToRebuild = sessionId ? [sessionId] : store.listSessionIds().slice(0, 25);
  for (const id of sessionsToRebuild) {
    try {
      const result = store.buildSummaries(id);
      if (result.rebuilt) repaired += 1;
    } catch (error) {
      lines.push(`summary_rebuild_failed session=${id} error=${error?.message ?? error}`);
    }
  }

  lines.push(`repairs_applied=${repaired}`);
  return lines.join('\n');
}
