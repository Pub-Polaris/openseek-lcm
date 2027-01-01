/**
 * End-to-end smoke test for the LCM archive store.
 *
 * Runs the whole pipeline against a throwaway database using synthetic Harness
 * session events, so a defect is caught here rather than inside a live profile.
 *
 * Run with the Harness runtime's Node (the one whose `node:sqlite` the Host
 * itself uses):
 *
 *   node test/smoke.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { assertLocalStoreDir, DEFAULT_CONFIG, resolveConfig, resolveHomeDir } from '../lib/config.js';
import { SCHEMA_VERSION, openArchive, readMeta, writeMeta } from '../lib/db.js';
import { isInjectedSourceKind } from '../lib/messages.js';
import { compilePrivacy } from '../lib/privacy.js';
import { renderSource, readSource, readBranchHeads, sourceRequestGuard, switchSource, checkInstallable, redactSpec, gitHubSpecAt, sameGitHubSpec, looksLikeRepo } from '../lib/source.js';
import { buildLcmCommand } from '../lib/commands.js';
import { runMaintenance } from '../lib/maintenance.js';
import { createMaintenanceGate } from '../lib/maintenance/gate.js';
import { runMaintenanceOffThread } from '../lib/maintenance/offthread.js';
import { createCaptureLoop } from '../lib/lifecycle/capture.js';
import { confidenceFor, provenanceOf } from '../lib/ranking.js';
import { INDEX_VERSION, indexCanRepresentRun } from '../lib/text.js';
import { LcmStore } from '../lib/store.js';
import { buildTools } from '../lib/tools.js';
import { cosine, cosineStored, fingerprintOf, packVector, unpackVector } from '../lib/vectors.js';
import { buildFtsQuery, buildSnippet, explodeForIndex, gramsOf, hashContent, headTail, runsOf, truncate, unindexableRuns } from '../lib/text.js';
import { readOverlayStoreDir, relocateArchive, rewriteOverlayStoreDir } from '../scripts/relocate-archive.mjs';
import { makeTempDir } from './helpers/temp.mjs';

const dir = makeTempDir('dsh-lcm-smoke-');
let failures = 0;

function check(label, fn) {
  try {
    fn();
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`FAIL ${label}\n     ${error?.message ?? error}\n`);
  }
}

/** A check whose body awaits a tool call. */
async function checkAsync(label, fn) {
  try {
    await fn();
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`FAIL ${label}\n     ${error?.message ?? error}\n`);
  }
}

const logger = {
  info: () => {},
  warn: (m) => process.stdout.write(`warn ${m}\n`),
  debug: () => {},
  error: (m) => process.stdout.write(`err  ${m}\n`),
};

// ---------------------------------------------------------------- fixtures

const SESSION_ID = 'session-smoke-0001';
const header = {
  version: 4,
  id: SESSION_ID,
  createdAt: Date.now() - 86_400_000,
  cwd: 'C:\\work\\project',
  isSeeded: false,
  delegationDepth: 0,
};

const HUGE = 'tool-output-line-with-a-secret-sk-ABCDEF123456\n'.repeat(120);

/** Build a synthetic but Harness-shaped session log. */
function buildEvents() {
  const events = [];
  let seq = 0;
  const push = (type, data) => {
    events.push({ type, seq, time: header.createdAt + seq * 1000, data });
    seq += 1;
  };

  push('session/title', { title: 'Lossless context memory port' });
  push('turn/start', { turn: 1 });

  for (let turn = 1; turn <= 12; turn += 1) {
    push('user/message', {
      id: `msg-u-${turn}`,
      role: 'user',
      content: [{ type: 'text', text: `Turn ${turn}: please check the archive recall path and the 无损上下文记忆 summary tree.` }],
      source: { kind: 'user' },
    });
    push('assistant/message', {
      message: {
        id: `msg-a-${turn}`,
        role: 'assistant',
        content: [
          { type: 'text', text: `Working on turn ${turn}. The retriever ranks candidates with token coverage and recency.` },
          { type: 'tool-call', id: `call-${turn}`, name: 'pwsh', arguments: JSON.stringify({ command: `echo ${turn}` }) },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
    });
    push('tool/call', {
      turn,
      step: 1,
      callId: `call-${turn}`,
      name: 'pwsh',
      arguments: JSON.stringify({ command: `echo ${turn}`, description: 'smoke' }),
    });
    push('tool/result', {
      message: {
        id: `msg-t-${turn}`,
        role: 'tool',
        toolCallId: `call-${turn}`,
        isError: false,
        content: [{ type: 'text', text: turn === 5 ? HUGE : `output for turn ${turn}` }],
        source: { kind: 'tool', callId: `call-${turn}` },
      },
    });
  }

  // A real DSH compaction payload. The backend records the exact span it
  // shadowed, which is what makes the pointer a lookup instead of a search.
  push('compaction/start', {});
  push('compaction/summary', {
    summary: 'condensed turns 1-8',
    shadowedRange: { start: 1, end: 20 },
    shadowedSeqs: Array.from({ length: 20 }, (_, index) => index + 1),
    shadowedTokenCount: 4321,
  });
  // Live archives store NULL for all three span fields on `compaction/end`, so
  // it must never be treated as a fallback source for the pointer.
  push('compaction/end', { shadowedRange: null, shadowedSeqs: null, shadowedTokenCount: null });
  push('turn/end', { turn: 12, reason: { kind: 'stop' } });
  return events;
}

/** A compaction row whose payload carries no span at all. */
const NO_SPAN_ID = 'session-smoke-0003';
const noSpanHeader = { ...header, id: NO_SPAN_ID };

/** A session whose only compaction rows are `start`/`end`, as live archives have. */
const COMPACT_ONLY_ID = 'session-smoke-0004';
const compactOnlyHeader = { ...header, id: COMPACT_ONLY_ID };

/** A second session in the same working directory, for scope tests. */
const SIBLING_ID = 'session-smoke-0002';
const siblingHeader = { ...header, id: SIBLING_ID, parentSession: 'session-smoke-parent' };
const parentHeader = { ...header, id: 'session-smoke-parent', cwd: header.cwd };

// -------------------------------------------------------------------- tests

// The Host process does not receive DSH_HOME, so a wrong fallback here would
// silently scatter archives into profile directories.
check('home directory resolution prefers env, then the profile layout, then ~/.dsh', () => {
  assert.equal(resolveHomeDir({ env: { DSH_HOME: 'D:\\harness-home' }, cwd: 'C:\\ignored' }), 'D:\\harness-home');
  assert.equal(
    resolveHomeDir({ env: {}, cwd: 'C:\\Users\\someone\\.dsh\\profiles\\desktop' }),
    'C:\\Users\\someone\\.dsh',
    'derives the home from the profile working directory',
  );
  assert.equal(
    resolveHomeDir({ env: {}, cwd: 'C:/Users/someone/.dsh/profiles/desktop' }),
    'C:/Users/someone/.dsh',
    'handles forward slashes',
  );
  // The two fall-through cases compose the OS home with `path.join`, so the
  // expectation has to be built the same way. Hardcoding the Windows separator
  // made this check pass on Windows and fail everywhere else, which is exactly
  // what the Linux CI runner reported.
  assert.equal(
    resolveHomeDir({
      env: {},
      cwd: 'C:\\Users\\someone\\.dsh\\profiles\\desktop\\nested',
      home: () => 'C:\\Users\\someone',
    }),
    path.join('C:\\Users\\someone', '.dsh'),
    'a deeper directory is not mistaken for the profile root and falls through to the OS default',
  );
  assert.equal(
    resolveHomeDir({ env: {}, cwd: 'C:\\elsewhere', home: () => 'C:\\Users\\someone' }),
    path.join('C:\\Users\\someone', '.dsh'),
  );
});

check('storeDir defaults into the DSH plugin-data area and an explicit storeDir wins', () => {
  const automatic = resolveConfig({}, { homeDir: 'C:\\Users\\someone\\.dsh' }).storeDir;
  // It must stay inside the Harness home and be namespaced to this plugin, so it
  // cannot be confused with opencode-lcm's per-project .lcm store.
  assert.match(automatic, /^C:[\\/]Users[\\/]someone[\\/]\.dsh[\\/]/);
  assert.match(automatic, /[\\/]storages[\\/]dsh-plugin-lcm$/);
  assert.equal(resolveConfig({ storeDir: 'X:\\custom' }, { homeDir: 'C:\\Users\\someone\\.dsh' }).storeDir, 'X:\\custom');
  assert.equal(resolveConfig({}, {}).storeDir, undefined);
});

// The index is built from n-gram-exploded text. A regression in these primitives
// would silently disable search, so they are asserted directly.
check('explodeForIndex emits ordered per-script n-grams', () => {
  assert.equal(explodeForIndex('召回诊断'), '召回 回诊 诊断');
  assert.equal(explodeForIndex('上下文记忆'), '上下 下文 文记 记忆');
  assert.equal(explodeForIndex('retriever'), 'ret etr tri rie iev eve ver');
  assert.equal(explodeForIndex('ab'), 'ab', 'a run shorter than the gram width stays whole');
  assert.equal(
    explodeForIndex('store_path'),
    'sto tor ore re_ e_p _pa pat ath',
    'underscores continue a Latin run, which is why tokenchars keeps them in tokens',
  );
  assert.deepEqual(runsOf('Hello 世界 ok'), ['hello', '世界', 'ok']);
  assert.deepEqual(gramsOf('abcde', 3), ['abc', 'bcd', 'cde']);
  assert.deepEqual(gramsOf('召回', 2), ['召回']);
});

check('buildFtsQuery turns a two-character Chinese term into a matchable phrase', () => {
  assert.equal(buildFtsQuery('召回'), '("召回")');
  assert.equal(buildFtsQuery('上下文记忆'), '("上下 下文 文记 记忆")');
  assert.equal(buildFtsQuery('召回 诊断'), '("召回" OR "诊断")');
  assert.equal(buildFtsQuery('a'), undefined, 'a single Latin character is not a useful filter');
  assert.equal(buildFtsQuery(''), undefined);
});

check('similarity retrieval is off by default', () => {
  assert.equal(resolveConfig({}, {}).automaticRetrieval.enabled, false);
  assert.equal(resolveConfig({ automaticRetrieval: { enabled: true } }, {}).automaticRetrieval.enabled, true);
});

const config = resolveConfig(
  {
    storeDir: dir,
    privacy: { redactPatterns: ['sk-[A-Za-z0-9]+'] },
    // Similarity retrieval is off by default now; these checks assert the
    // retrieval machinery itself, so they opt in explicitly.
    automaticRetrieval: { enabled: true },
  },
  { homeDir: dir },
);
const store = new LcmStore({ config, logger });

check('store opens and creates its schema', () => {
  store.init();
  assert.equal(store.ready, true);
  assert.ok(fs.existsSync(store.dbPath), 'database file exists');
});

const events = buildEvents();

check('capture archives message-bearing events', () => {
  store.upsertSession(parentHeader);
  const result = store.capture(header, events);
  assert.ok(result.captured >= 36, `captured ${result.captured} messages`);
  const stats = store.stats();
  assert.equal(stats.messageCount, result.captured);
  assert.equal(store.sessionRow(SESSION_ID).title, 'Lossless context memory port');
  assert.ok(store.sessionRow(SESSION_ID).compacted_at > 0, 'compaction marker recorded');
});

check('capture is incremental and idempotent', () => {
  const again = store.capture(header, events);
  assert.equal(again.captured, 0, 'nothing re-captured');
  assert.ok(again.skipped >= 36);
});

// Archive one live message at a seq past the watermark, whichever fixtures came
// before it: `capture` ignores anything at or below the frontier, so a hardcoded
// seq would be silently skipped once another live capture had run.
let nextLiveSeq = 1000;
function captureLiveMessage(id, text) {
  nextLiveSeq += 1;
  return store.capture(header, [
    {
      type: 'user/message',
      seq: nextLiveSeq,
      time: Date.now(),
      data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    },
  ]);
}

// The deterministic replacement for per-turn similarity search: the compaction
// backend already recorded the exact span it removed, so this is a lookup.
check('latestCompaction returns the recorded shadowed span', () => {
  const compactionSummarySeq = events.find((event) => event.type === 'compaction/summary').seq;
  const pointer = store.latestCompaction(SESSION_ID);
  assert.ok(pointer, 'no pointer for a session with a real compaction payload');
  assert.equal(pointer.summarySeq, compactionSummarySeq);
  assert.equal(pointer.startSeq, 1);
  assert.equal(pointer.endSeq, 20);
  assert.equal(pointer.count, 20, 'the shadowedSeqs list is the authoritative count');
  assert.equal(pointer.tokens, 4321);
  assert.ok(Array.isArray(pointer.entryNodes), 'entryNodes must always be an array');
  assert.ok(Object.isFrozen(pointer), 'the pointer is frozen');
});

check('latestCompaction declines payloads without a usable span', () => {
  store.capture(noSpanHeader, [{ type: 'compaction/summary', seq: 0, time: 1, data: { summary: 'no span here' } }]);
  assert.equal(store.latestCompaction(NO_SPAN_ID), undefined, 'a payload without a span yields no pointer');

  // Real archives record start/end with NULL span fields, so they are not a
  // fallback source and must not fabricate a pointer.
  store.capture(compactOnlyHeader, [
    { type: 'compaction/start', seq: 0, time: 1, data: { shadowedRange: null, shadowedSeqs: null, shadowedTokenCount: null } },
    { type: 'compaction/end', seq: 1, time: 2, data: { shadowedRange: null, shadowedSeqs: null, shadowedTokenCount: null } },
  ]);
  assert.equal(store.latestCompaction(COMPACT_ONLY_ID), undefined, 'start/end alone carry no recoverable span');

  assert.equal(store.latestCompaction('session-smoke-parent'), undefined, 'a session that never compacted');
  assert.equal(store.latestCompaction(undefined), undefined);
});

check('oversized payload is externalized and redacted', () => {
  const blob = store.get('SELECT COUNT(*) AS n FROM artifact_blobs')?.n ?? 0;
  assert.ok(blob >= 1, 'an artifact blob exists');
  // The body lives in the blob; the artifact row keeps only the preview, the
  // hash and the length. Reading it back through the join is the contract.
  const row = store.get(
    `SELECT a.artifact_id, a.preview_text, b.content_text AS blob_text
       FROM artifacts a
       LEFT JOIN artifact_blobs b ON b.content_hash = a.content_hash
      WHERE a.artifact_kind = 'text' LIMIT 1`,
  );
  assert.ok(row, 'artifact row exists');
  assert.ok(!row.blob_text.includes('sk-ABCDEF123456'), 'secret was redacted before storage');
  assert.ok(row.blob_text.includes('[REDACTED]'), 'redaction marker present');
});

/**
 * A store of its own for the capture-filter checks.
 *
 * `stats().messageCount` is the assertion, so the existing session must not be
 * touched: an injected message that *is* captured moves the count of whatever
 * archive the check runs against.
 */
function tempStore(name, overrides = {}) {
  const tempDir = makeTempDir(`dsh-lcm-${name}-`);
  const temp = new LcmStore({ config: resolveConfig({ storeDir: tempDir, ...overrides }, { homeDir: tempDir }), logger });
  temp.init();
  return { store: temp, dir: tempDir };
}

check('capture skips harness-injected and self-generated messages', () => {
  // The Harness commits every injected message as a durable `user/message`, so
  // archiving them verbatim made the plugin recall its own `lcm-recall` output and
  // stored the same `runtime-context` envelope dozens of times.
  const { store: filtered, dir: filteredDir } = tempStore('injected');
  try {
    assert.equal(isInjectedSourceKind({ source: { kind: 'lcm-recall' } }), true);
    assert.equal(isInjectedSourceKind({ source: { kind: 'runtime-context' } }), true);
    assert.equal(isInjectedSourceKind({ source: { kind: 'user' } }), false);
    assert.equal(isInjectedSourceKind({}), false, 'an unknown source is real input');
    // An unknown kind is captured: a future injector costs archive bytes, whereas
    // a blocklist that guessed wrong would silently lose a real turn.
    assert.equal(isInjectedSourceKind({ source: { kind: 'some-future-injector' } }), false);

    const before = filtered.stats().messageCount;
    let seq = 0;
    const push = (type, data) => ({ type, seq: seq++, time: Date.now(), data });
    filtered.capture(header, [
      push('user/message', {
        id: 'injected-recall',
        role: 'user',
        content: [{ type: 'text', text: 'this is the plugin replaying its own recalled context' }],
        source: { kind: 'lcm-recall' },
      }),
      push('user/message', {
        id: 'injected-context',
        role: 'user',
        content: [{ type: 'text', text: 'runtime envelope the harness injects on every step' }],
        source: { kind: 'runtime-context' },
      }),
      push('user/message', {
        id: 'injected-system-prompt',
        role: 'user',
        content: [{ type: 'text', text: 'system prompt body' }],
        source: { kind: 'system-prompt' },
      }),
    ]);
    assert.equal(filtered.stats().messageCount, before, 'an injected message was archived, so it can be recalled again');

    filtered.capture(header, [
      push('user/message', {
        id: 'real-turn',
        role: 'user',
        content: [{ type: 'text', text: 'genuine operator input' }],
        source: { kind: 'user' },
      }),
    ]);
    assert.equal(filtered.stats().messageCount, before + 1, 'a real user message must still be archived');
  } finally {
    filtered.close();
    fs.rmSync(filteredDir, { recursive: true, force: true });
  }
});

check('capture.includeSystemMessages decides whether system messages are archived', () => {
  // The flag was resolved from config and read nowhere, so it was dead config:
  // a system message was archived or dropped by accident, not by policy.
  const systemEvents = () => [
    {
      type: 'system/message',
      seq: 0,
      time: 1,
      data: {
        message: {
          id: 'sys-1',
          role: 'system',
          content: [{ type: 'text', text: 'a system message that policy decides on' }],
          source: { kind: 'system' },
        },
      },
    },
  ];

  const { store: excluding, dir: excludingDir } = tempStore('sys-excluded');
  try {
    excluding.capture(header, systemEvents());
    assert.equal(excluding.stats().messageCount, 0, 'the default must exclude system messages');
  } finally {
    excluding.close();
    fs.rmSync(excludingDir, { recursive: true, force: true });
  }

  const { store: including, dir: includingDir } = tempStore('sys-included', { capture: { includeSystemMessages: true } });
  try {
    including.capture(header, systemEvents());
    assert.equal(including.stats().messageCount, 1, 'includeSystemMessages=true must archive them');
  } finally {
    including.close();
    fs.rmSync(includingDir, { recursive: true, force: true });
  }
});

check('artifact content is stored in the blob alone and indexed from the preview', () => {
  // The oversized block above went through the production capture path, so this
  // measures the layout rather than a hand-written INSERT: the removed third copy
  // is the one the old schema wrote into `artifacts.content_text` *and* the one it
  // exploded into `artifact_fts.content`.
  const inline = store.stats().artifactInlineBodyChars;
  assert.equal(inline, 0, `${inline} artifact body characters are still stored inline in artifacts.content_text`);

  // No secret in this body: redaction would change the length, and the exact
  // body/blob equality below is the point of the check.
  const body = `PREVIEW-INDEXED-HEADER ${'a tail line that is deliberately beyond the preview budget. '.repeat(120)}`;
  captureLiveMessage('msg-live-artifact-layout', body);
  const artifactId = 'msg-live-artifact-layout:0';
  const row = store.get('SELECT artifact_id, preview_text, content_text, content_hash, char_count FROM artifacts WHERE artifact_id = ?', artifactId);
  assert.ok(row, 'the oversized block was not externalized into an artifact');
  assert.equal(row.content_text, null, 'the artifact row still carries its own copy of the body');
  assert.ok(row.preview_text.length < body.length, 'the preview must be a truncation of the body');
  assert.equal(row.char_count, body.length, 'the artifact still records the full length');

  // The body is not lost: it is reachable through the blob, keyed by the hash the
  // artifact records.
  const blob = store.get('SELECT content_text FROM artifact_blobs WHERE content_hash = ?', row.content_hash);
  assert.ok(blob, 'the artifact points at a blob that does not exist');
  assert.equal(blob.content_text, body, 'the body must be reachable through the content-addressed blob join');
  assert.match(store.artifact({ artifactId, sessionId: SESSION_ID }), /a tail line that is deliberately/, 'the body is not readable through lcm_artifact');

  // The index is built from the preview alone: a phrase from the leading text is
  // findable without a scan, and the rest of the body is not in the index.
  const indexed = store.get('SELECT content FROM artifact_fts WHERE artifact_id = ?', artifactId)?.content ?? '';
  assert.ok(indexed.length > 0, 'the artifact was not indexed at all');
  assert.ok(!indexed.includes('tail'), 'the body beyond the preview was exploded into artifact_fts');
  assert.ok(
    store.grep({ query: 'PREVIEW-INDEXED-HEADER', sessionId: SESSION_ID, allowScan: false }).some((hit) => hit.id === artifactId),
    'the artifact is not discoverable by a phrase from its preview without a scan',
  );
});

check('a compaction payload is stored as its span, not as the whole report', () => {
  // Live archives measured `compaction/summary` at 96% of all event bytes. Only
  // the span is ever read back, so the report body is not worth a database row.
  const { store: compaction, dir: compactionDir } = tempStore('payload');
  try {
    const summary = 's'.repeat(9000);
    const sequenceSpan = Array.from({ length: 40 }, (_, index) => index + 1);
    compaction.capture(header, [
      {
        type: 'compaction/summary',
        seq: 0,
        time: 5,
        data: {
          summary,
          shadowedRange: { start: 1, end: 40 },
          shadowedSeqs: sequenceSpan,
          shadowedTokenCount: 4321,
        },
      },
    ]);
    const payload = compaction.get("SELECT payload_json FROM events WHERE event_type = 'compaction/summary'")?.payload_json ?? '';
    assert.ok(payload.length < 600, `the stored payload is ${payload.length} chars; it looks untrimmed`);
    assert.ok(!payload.includes(summary), 'the compaction report body was retained');
    assert.ok(payload.includes('shadowedRange') && payload.includes('4321'), 'the span the pointer reads was dropped');
    assert.equal(compaction.latestCompaction(SESSION_ID)?.count, sequenceSpan.length, 'the pointer no longer reads the trimmed payload');
  } finally {
    compaction.close();
    fs.rmSync(compactionDir, { recursive: true, force: true });
  }
});

check('a later compaction event never moves the marker backwards', () => {
  // `compaction/summary` and `compaction/end` both stamp `compacted_at`, and two
  // of them can arrive with non-advancing times. Assignment let the older stamp
  // win and re-armed a note the model had already been shown.
  const { store: compaction, dir: compactionDir } = tempStore('marker');
  try {
    compaction.capture(header, [
      {
        type: 'compaction/summary',
        seq: 0,
        time: 500,
        data: { shadowedRange: { start: 1, end: 4 }, shadowedSeqs: [1, 2, 3, 4], shadowedTokenCount: 10 },
      },
      {
        type: 'compaction/end',
        seq: 1,
        time: 100,
        data: { shadowedRange: null, shadowedSeqs: null, shadowedTokenCount: null },
      },
    ]);
    assert.equal(compaction.sessionRow(SESSION_ID).compacted_at, 500, 'the older event moved the durable marker backwards');
  } finally {
    compaction.close();
    fs.rmSync(compactionDir, { recursive: true, force: true });
  }
});

check('scope resolution covers session, root, worktree, all', () => {
  store.capture(siblingHeader, [
    {
      type: 'user/message',
      seq: 0,
      time: Date.now(),
      data: { id: 'sib-u-1', role: 'user', content: [{ type: 'text', text: 'sibling session about the archive' }], source: { kind: 'user' } },
    },
  ]);
  assert.deepEqual(store.resolveScope('session', SESSION_ID), [SESSION_ID]);
  const worktree = store.resolveScope('worktree', SESSION_ID);
  assert.ok(worktree.includes(SESSION_ID) && worktree.includes(SIBLING_ID), `worktree=${worktree.join(',')}`);
  const root = store.resolveScope('root', SIBLING_ID);
  assert.ok(root.includes(SIBLING_ID), 'root scope contains the session itself');
  assert.ok(store.resolveScope('all', SESSION_ID).length >= 3, 'all scope sees every session');
});

check('summary tree is built deterministically and is idempotent', () => {
  const first = store.buildSummaries(SESSION_ID);
  assert.equal(first.rebuilt, true);
  assert.ok(first.nodes >= 2, `built ${first.nodes} nodes`);
  assert.ok(first.roots.length >= 1, 'at least one root');
  const second = store.buildSummaries(SESSION_ID);
  assert.equal(second.rebuilt, false, 'unchanged archive is not rebuilt');
  assert.deepEqual(second.roots, first.roots);
});

check('English search returns ranked hits through FTS alone', () => {
  // allowScan=false proves the FTS path answers; a silently broken index would
  // otherwise be masked by the substring fallback.
  assert.equal(store.ftsAvailable, true, 'FTS must still be available');
  const results = store.grep({ query: 'retriever ranks candidates', sessionId: SESSION_ID, allowScan: false });
  assert.ok(Array.isArray(results), `expected results, got ${JSON.stringify(results)}`);
  assert.ok(results.length > 0, 'at least one hit');
  assert.ok(results[0].snippet.length > 0, 'hit carries a snippet');
  // Ranking must prefer the assistant message that actually contains the phrase.
  assert.equal(results[0].type, 'assistant', `top hit was ${results[0].type}`);
});

check('CJK search works through the index', () => {
  const results = store.grep({ query: '上下文记忆', sessionId: SESSION_ID, allowScan: false });
  assert.ok(Array.isArray(results) && results.length > 0, `CJK query returned ${JSON.stringify(results).slice(0, 200)}`);
});

check('a two-character CJK query is served by the index, not by a scan', () => {
  // Regression guard: under the previous trigram index a two-character Chinese
  // word produced no FTS expression at all, so recall silently returned nothing
  // for very ordinary Chinese questions.
  const results = store.grep({ query: '记忆', sessionId: SESSION_ID, allowScan: false });
  assert.ok(
    Array.isArray(results) && results.length > 0,
    `2-char CJK query returned ${JSON.stringify(results).slice(0, 200)}`,
  );
});

check('a sub-gram Latin query still falls back to the substring scan', () => {
  // Two-character Latin fragments are below the Latin index gram, so the index
  // cannot answer them; the scan is the safety net.
  assert.deepEqual(store.grep({ query: 're', sessionId: SESSION_ID, allowScan: false }), []);
  const results = store.grep({ query: 're', sessionId: SESSION_ID, allowScan: true });
  assert.ok(Array.isArray(results) && results.length > 0, 'the scan recovered the match');
});

check('a single CJK character reaches the substring scan', () => {
  // The index holds bigrams, so a one-character Han query has no gram to match
  // when that character sits inside a longer run: buildFtsQuery builds a valid
  // phrase that can never fire. The scan is the only path that can answer it, and
  // it must also run when the index answers *other* terms of the same query.
  assert.deepEqual(unindexableRuns('上'), ['上'], 'the index cannot represent a single Han character');
  assert.deepEqual(unindexableRuns('上下文'), [], 'a two-character run is representable');
  assert.deepEqual(
    store.grep({ query: '上', sessionId: SESSION_ID, allowScan: false }),
    [],
    'the index alone cannot answer a single Han character inside a longer Han run',
  );
  const scanned = store.grep({ query: '上', sessionId: SESSION_ID, allowScan: true });
  assert.ok(Array.isArray(scanned) && scanned.length > 0, `grep(上) returned ${JSON.stringify(scanned)}`);
  assert.ok(scanned.some((hit) => hit.snippet.includes('上')), 'the hit must contain the character');

  // Now the mixed query, which is the case that used to short-circuit. `summary`
  // is indexed and answers other messages, so the index returns candidates -- and
  // the old guard, "scan only when the index returned nothing", therefore never
  // scanned, leaving 上 unfindable. `上` sits inside a longer Han run, so no MATCH
  // expression can reach that row at all: the candidate set is where the guarantee
  // lives, and it is asserted there rather than through ranking or the cap.
  const liveId = 'msg-live-unindexable-term';
  captureLiveMessage(liveId, 'On disk, the 无损上下文记忆 run and one other marker.');
  const mixedQuery = { query: 'summary 上', sessionIds: [SESSION_ID] };
  assert.deepEqual(
    store.gatherCandidates({ ...mixedQuery, allowScan: false }).filter((candidate) => candidate.id === liveId),
    [],
    'the index alone reached the message that carries 上 only inside a longer Han run',
  );
  assert.ok(
    store.gatherCandidates({ ...mixedQuery, allowScan: true }).some((candidate) => candidate.id === liveId),
    'the scan did not run for the unindexable term of a mixed query',
  );
  const mixed = store.grep({ query: 'summary 上', sessionId: SESSION_ID, limit: 50 });
  assert.ok(
    Array.isArray(mixed) && mixed.some((hit) => hit.id === liveId),
    `the mixed query did not surface the scan-only hit: ${JSON.stringify(mixed?.map?.((hit) => hit.id))}`,
  );
});

check('summary nodes are searchable through FTS', () => {
  const built = store.buildSummaries(SESSION_ID);
  assert.ok(built.roots.length > 0, 'summary tree has a root');

  // The summary corpus must be indexed by the same FTS machinery. Compare
  // against the stored table, not `built.nodes`: an unchanged archive is not
  // rebuilt, so `nodes` is 0 on a second call by design.
  const nodeCount = store.get('SELECT COUNT(*) AS n FROM summary_nodes')?.n ?? 0;
  const rowCount = store.get('SELECT COUNT(*) AS n FROM summary_fts')?.n ?? 0;
  assert.ok(nodeCount > 0, 'summary nodes were stored');
  assert.equal(rowCount, nodeCount, `summary_fts rows=${rowCount} summary_nodes=${nodeCount}`);
  // The index stores n-grams, so a match expression must be built rather than
  // written as a bare word -- exactly how every production query path does it.
  const matched = store.get('SELECT COUNT(*) AS n FROM summary_fts WHERE summary_fts MATCH ?', buildFtsQuery('retriever'))?.n ?? 0;
  assert.ok(matched > 0, 'summary_fts MATCH found nothing');

  // ...and a grep over the archive must be able to surface a summary node.
  const results = store.grep({ query: 'retriever ranks candidates', sessionId: SESSION_ID, limit: 20, allowScan: false });
  assert.ok(Array.isArray(results), `expected array, got ${JSON.stringify(results)}`);
  assert.ok(
    results.some((result) => result.type === 'summary'),
    `summary corpus was not searched: ${JSON.stringify(results.map((r) => r.type))}`,
  );
});

check('containedSummaryNodes offers only nodes fully inside the span', () => {
  store.buildSummaries(SESSION_ID);
  // The node covering a compacted span is always the session-wide root, so the
  // useful entry points are the ones fully contained in it.
  const leaf = store.get(
    'SELECT node_id, start_seq, end_seq FROM summary_nodes WHERE session_id = ? AND level = 0 ORDER BY start_seq LIMIT 1',
    SESSION_ID,
  );
  assert.ok(leaf, 'the fixture built a leaf summary node');
  const contained = store.containedSummaryNodes(SESSION_ID, leaf.start_seq, leaf.end_seq);
  assert.ok(contained.includes(leaf.node_id), `leaf ${leaf.node_id} was not offered: ${JSON.stringify(contained)}`);
  assert.ok(contained.length <= 2, `at most two entry points, got ${contained.length}`);
  assert.deepEqual(store.containedSummaryNodes(SESSION_ID, leaf.end_seq, leaf.start_seq), [], 'an inverted span has no entry points');
});

check('summary-scoped grep restricts to one node subtree', () => {
  const built = store.buildSummaries(SESSION_ID);
  const scoped = store.grep({ query: 'summary tree', sessionId: SESSION_ID, summaryId: built.roots[0], allowScan: true });
  assert.ok(Array.isArray(scoped), 'scoped grep answers');
  const allowed = new Set(store.descendantMessageIds(built.roots[0]));
  for (const hit of scoped) {
    if (hit.type === 'summary') continue;
    assert.ok(allowed.has(hit.id), `hit ${hit.id} escaped the summary subtree`);
  }

  // An artifact is restricted by its message id, not by its own id: without that,
  // an `artifact:*` row from outside the subtree always survives the filter. The
  // fixture artifact is inside the tree, so this attaches a fresh payload to a
  // live message the built tree provably does not cover.
  const outsideId = 'msg-live-artifact-scope';
  captureLiveMessage(outsideId, 'A live turn outside the built summary tree.');
  store.run(
    `INSERT INTO artifacts (artifact_id, session_id, message_id, block_index, artifact_kind, field_name, preview_text, content_text, content_hash, metadata_json, char_count, created_at)
     VALUES (?, ?, ?, 0, 'text', 'text', 'scope-probe-preview', 'scope-probe-body', NULL, '{}', 16, ?)`,
    'artifact-live-scope-probe',
    SESSION_ID,
    outsideId,
    Date.now(),
  );
  // Indexed the way `insertArtifact` indexes one, so the scoped search genuinely
  // considers this artifact rather than never seeing it at all.
  store.run(
    'INSERT INTO artifact_fts (session_id, artifact_id, message_id, artifact_kind, created_at, content) VALUES (?, ?, ?, ?, ?, ?)',
    SESSION_ID,
    'artifact-live-scope-probe',
    outsideId,
    'text',
    Date.now(),
    explodeForIndex('scope-probe-body'),
  );
  assert.ok(
    store.grep({ query: 'scope-probe-body', sessionId: SESSION_ID, limit: 20 }).some((hit) => hit.id === 'artifact-live-scope-probe'),
    'the probe artifact is not searchable, so this check would prove nothing',
  );
  assert.ok(!allowed.has(outsideId), 'the probe message must be outside the built subtree');
  assert.deepEqual(
    store
      .grep({ query: 'scope-probe-body', sessionId: SESSION_ID, summaryId: built.roots[0], limit: 20 })
      .filter((hit) => hit.id === 'artifact-live-scope-probe'),
    [],
    'an artifact outside the subtree survived a summary-scoped search',
  );

  // An unresolvable node must say so, not silently widen the search back to the
  // whole session.
  assert.equal(
    store.grep({ query: 'summary tree', sessionId: SESSION_ID, summaryId: 'lcm-nope', allowScan: true }),
    'No summary node matched "lcm-nope".',
  );
});

check('describe and lineage report structure', () => {
  const described = store.describe({ sessionId: SESSION_ID });
  assert.match(described, /messages=\d+/);
  assert.match(described, /summary_nodes=\d+/);
  const lineage = store.lineage(SIBLING_ID);
  assert.equal(lineage.found, true);
  assert.ok(lineage.ancestry.length >= 1, 'sibling has an ancestor');
});

check('expand walks summary nodes and can include raw messages', () => {
  const built = store.buildSummaries(SESSION_ID);
  const summaryOnly = store.expand({ sessionId: SESSION_ID, nodeId: built.roots[0], depth: 2 });
  assert.match(summaryOnly, /summary:/);
  assert.match(summaryOnly, /raw_messages=omitted/);

  const withRaw = store.expand({ sessionId: SESSION_ID, nodeId: built.roots[0], includeRaw: true, messageLimit: 3 });
  assert.match(withRaw, /raw_messages=3/);
  assert.match(withRaw, /\[seq \d+\]/);

  const byQuery = store.expand({ sessionId: SESSION_ID, query: 'archive recall path' });
  assert.ok(byQuery.length > 0, 'query-driven expansion answers');
});

check('artifact retrieval returns the externalized body', () => {
  const row = store.get('SELECT artifact_id FROM artifacts LIMIT 1');
  const text = store.artifact({ artifactId: row.artifact_id, sessionId: SESSION_ID });
  assert.match(text, /artifact=/);
  assert.ok(text.length > 100, 'body included');

  // A LIKE pattern is escaped: `%` is the whole table to SQL, so unescaped it
  // silently answered with some arbitrary newest artifact instead of reporting
  // that nothing matched.
  assert.equal(store.artifact({ artifactId: '%', sessionId: SESSION_ID }), 'No artifact matched "%".');

  // Two artifacts sharing a prefix are not a lookup: guessing one of them would
  // answer a different question than the caller asked.
  const shared = `artifact-ambiguity-${Date.now()}`;
  const insertArtifact = (artifactId) =>
    store.run(
      `INSERT INTO artifacts (artifact_id, session_id, message_id, block_index, artifact_kind, field_name, preview_text, content_text, content_hash, metadata_json, char_count, created_at)
       VALUES (?, ?, ?, 0, 'text', 'text', 'preview', 'body', NULL, '{}', 4, ?)`,
      artifactId,
      SESSION_ID,
      'msg-u-1',
      Date.now(),
    );
  insertArtifact(`${shared}-one`);
  insertArtifact(`${shared}-two`);
  assert.match(
    store.artifact({ artifactId: shared, sessionId: SESSION_ID }),
    /Ambiguous artifact id/,
    'a shared prefix must be reported, not resolved arbitrarily',
  );
  assert.match(
    store.artifact({ artifactId: `${shared}-one`, sessionId: SESSION_ID }),
    new RegExp(`artifact=${shared}-one`),
    'a full id still resolves',
  );
});

check('automatic retrieval renders a bounded recalled-context block', () => {
  const recall = store.automaticRetrieval({
    sessionId: SESSION_ID,
    query: 'what did we decide about the retriever ranking',
    freshMessageIds: new Set(),
    includeResume: true,
  });
  assert.ok(recall, 'retrieval returned a result');
  assert.match(recall.text, /Archived by dsh-lcm/);
  assert.ok(recall.text.length <= config.automaticRetrieval.maxChars, `length ${recall.text.length}`);
  assert.match(recall.text, /lcm: LCM prototype resume note/, 'resume note included when requested');
  assert.ok(recall.hits.length > 0, 'hits recorded');
  assert.match(store.retrievalDebugFor(SESSION_ID), /raw_results=/);
});

check('automatic retrieval declines a query with no usable tokens', () => {
  assert.equal(store.automaticRetrieval({ sessionId: SESSION_ID, query: 'a', freshMessageIds: new Set() }), undefined);
});

check('resume note is durable once written', () => {
  const note = store.deriveResumeNote(SESSION_ID);
  assert.ok(note && note.includes('LCM prototype resume note'));
  store.setResume(SESSION_ID, note);
  assert.match(store.resume(SESSION_ID), /updated_at=/);
});

check('the resume note reports recent operator turns, not the summary root head', () => {
  const note = store.deriveResumeNote(SESSION_ID);
  assert.ok(note, 'note derived');
  // `compressText` keeps leading sentences and drops the tail, so a folded root's
  // text is the beginning of the session. Quoting it made the note describe what
  // the conversation started with instead of what it is doing now.
  assert.doesNotMatch(note, /summary_roots=/, 'the root count is gone');
  assert.doesNotMatch(note, /root L\d+ seq \d+-\d+:/, 'no root excerpt is quoted');
  assert.match(note, /you asked at seq \d+:/, 'recent operator turns carry the note');
  assert.ok(note.length < 1200, `note stays small, got ${note.length}`);
});

check('removedSpanTail restores the newest removed messages verbatim and bounds them', () => {
  const pointer = store.latestCompaction(SESSION_ID);
  assert.ok(pointer && pointer.seqs.length === 20, 'the recorded span is exposed');

  const tail = store.removedSpanTail(SESSION_ID, { limit: 3, charBudget: 10_000 });
  const newestInSpan = store.get(
    'SELECT MAX(seq) AS n FROM messages WHERE session_id = ? AND deleted_at IS NULL AND seq <= 20',
    SESSION_ID,
  )?.n;
  assert.ok(Number.isFinite(newestInSpan), 'the fixture has messages inside the span');
  assert.equal(tail.length, 3, 'limit is honoured');
  assert.equal(tail[tail.length - 1].seq, newestInSpan, 'the newest message inside the span comes last');
  assert.deepEqual(
    tail.map((entry) => entry.seq),
    [...tail.map((entry) => entry.seq)].sort((a, b) => a - b),
    'oldest first',
  );
  for (const entry of tail) {
    assert.ok(entry.line.startsWith(`[seq ${entry.seq}] ${entry.role}: `), 'each line names its seq and role');
    assert.ok(!entry.line.includes('\n'), 'one message stays one line');
  }

  // A char budget drops the oldest entries, never the newest: the message that was
  // just cut off is the one the conversation needs to continue.
  const tight = store.removedSpanTail(SESSION_ID, { limit: 6, charBudget: 60 });
  assert.ok(tight.length < 6, 'the budget bites');
  assert.equal(tight[tight.length - 1].seq, newestInSpan, 'the newest message survives a budget cut');

  assert.deepEqual(store.removedSpanTail(SESSION_ID, { limit: 0, charBudget: 0 }), [], 'disabled by a zero bound');
  assert.deepEqual(
    store.removedSpanTail(NO_SPAN_ID, { limit: 3, charBudget: 1000 }),
    [],
    'a compaction without a span restores nothing rather than guessing',
  );
});

/**
 * Source control for the checkout the plugin runs from.
 *
 * A local repository is used rather than the real one: this check must never move
 * the working tree it is being run from.
 */
await checkAsync('source reads the checkout and refuses unsafe switches', async () => {
  const repo = makeTempDir('dsh-lcm-source-');
  const git = (...args) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  git('config', 'user.email', 'smoke@example.invalid');
  git('config', 'user.name', 'smoke');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'first');
  git('branch', 'dev');
  git('branch', 'polaris');
  const base = git('rev-parse', '--abbrev-ref', 'HEAD').trim();

  const source = await readSource(repo);
  assert.equal(source.ok, true, 'a checkout is readable');
  assert.equal(source.branch, base);
  assert.deepEqual(source.dirty, []);
  assert.deepEqual(
    source.branches.map((entry) => entry.name),
    ['main', 'dev', 'polaris'],
    'only the three release branches are offered',
  );

  const switched = await switchSource('polaris', repo);
  assert.equal(switched.ok, true, 'a clean tree switches');
  assert.equal(switched.changed, true);
  assert.equal(switched.restartRequired, true, 'a switch never claims to be live');
  assert.equal((await readSource(repo)).branch, 'polaris');

  assert.equal((await switchSource('polaris', repo)).changed, false, 'already there is not a change');

  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  const refused = await switchSource('dev', repo);
  assert.equal(refused.ok, false, 'a dirty tree is refused');
  assert.match(refused.reason, /uncommitted/);
  assert.equal((await readSource(repo)).branch, 'polaris', 'the refusal left the branch alone');

  const unknown = await switchSource('release-please', repo);
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /unknown-branch/);

  assert.match(renderSource(await readSource(repo)), /\* polaris/);
  fs.rmSync(repo, { recursive: true, force: true });
});

await checkAsync('switching never discards unpushed commits', async () => {
  // `git switch -C <branch> origin/<branch>` resets the local branch to the remote
  // tip. One unpushed commit and it is gone. A switch may only fast-forward.
  const dir = makeTempDir('dsh-lcm-source-ff-');
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    execFileSync('git', ['init', '--bare', '-q', bare], { stdio: 'pipe' });
    execFileSync('git', ['clone', '-q', bare, work], { stdio: 'pipe' });
    git('config', 'user.email', 'smoke@example.invalid');
    git('config', 'user.name', 'smoke');
    fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-qm', 'first');
    git('branch', '-M', 'main');
    git('push', '-q', 'origin', 'main');
    git('switch', '-q', '-c', 'dev');
    git('push', '-q', 'origin', 'dev');
    git('switch', '-q', 'main');

    // A commit on dev that never left this machine.
    git('switch', '-q', 'dev');
    fs.writeFileSync(path.join(work, 'b.txt'), 'unpushed\n');
    git('add', '.');
    git('commit', '-qm', 'local only');
    const localHead = git('rev-parse', 'dev').trim();
    git('switch', '-q', 'main');

    const refused = await switchSource('dev', work);
    assert.equal(refused.ok, false, 'a local branch ahead of origin is refused');
    assert.match(refused.reason, /not on origin\/dev/);
    assert.equal(git('rev-parse', 'dev').trim(), localHead, 'the unpushed commit survived');
    assert.equal((await readSource(work)).branch, 'main', 'the checkout stayed where it was');

    // The ordinary path still fast-forwards: origin moved ahead, local did not.
    const other = path.join(dir, 'other');
    execFileSync('git', ['clone', '-q', bare, other], { stdio: 'pipe' });
    execFileSync('git', ['-C', other, 'checkout', '-q', 'main'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(other, 'c.txt'), 'remote\n');
    execFileSync('git', ['-C', other, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', other, '-c', 'user.email=o@e.invalid', '-c', 'user.name=o', 'commit', '-qm', 'remote'], { stdio: 'pipe' });
    execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'HEAD:main'], { stdio: 'pipe' });
    const advanced = await switchSource('main', work);
    assert.equal(advanced.ok, true, 'same-branch fast-forward is allowed');
    assert.equal(advanced.changed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('the source route only accepts a local, same-origin request', () => {
  // The carrier gives a plain handler no Peer, so this guard is the whole boundary.
  const ok = { headers: { host: '127.0.0.1:19387' } };
  assert.equal(sourceRequestGuard(ok).ok, true, 'a loopback request with no browser headers passes');
  assert.equal(
    sourceRequestGuard({ headers: { host: '127.0.0.1:19387', 'sec-fetch-site': 'same-origin' } }).ok,
    true,
    'a same-origin page passes',
  );
  assert.equal(
    sourceRequestGuard({ headers: { host: '127.0.0.1:19387', origin: 'http://127.0.0.1:19387' } }).ok,
    true,
    'a matching origin passes',
  );

  // Another machine reaching a widened bind must not drive a state change.
  const lan = sourceRequestGuard({ headers: { host: '192.168.1.24:19387' } });
  assert.equal(lan.ok, false, 'a non-loopback Host is refused');
  assert.match(lan.reason, /not loopback/);
  assert.equal(sourceRequestGuard({ headers: {} }).ok, false, 'a request with no Host is refused');

  // Another site driving the user's browser must not either.
  const cross = sourceRequestGuard({ headers: { host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site' } });
  assert.equal(cross.ok, false, 'a cross-site request is refused');
  assert.match(cross.reason, /cross-site/);

  const foreign = sourceRequestGuard({ headers: { host: '127.0.0.1:19387', origin: 'http://evil.example' } });
  assert.equal(foreign.ok, false, 'an origin that is not this host is refused');
  assert.match(foreign.reason, /does not match/);

  // `localhost` and IPv6 loopback are still this machine.
  assert.equal(sourceRequestGuard({ headers: { host: 'localhost:19387' } }).ok, true);
  assert.equal(sourceRequestGuard({ headers: { host: '[::1]:19387' } }).ok, true);
});

check('pins protect a session', () => {
  assert.match(store.pinSession({ sessionId: SESSION_ID, reason: 'smoke test' }), /Pinned/);
  assert.equal(store.sessionRow(SESSION_ID).pinned, 1);
  assert.match(store.unpinSession({ sessionId: SESSION_ID }), /Unpinned/);
  assert.equal(store.sessionRow(SESSION_ID).pinned, 0);
});

check('deleteFts removes a row from any FTS table', () => {
  // The sibling FTS tables name their id column differently, so a hardcoded
  // `message_id` made every call for summary_fts or artifact_fts throw and be
  // swallowed -- a delete that silently deleted nothing.
  const before = store.get('SELECT COUNT(*) AS n FROM summary_fts')?.n ?? 0;
  store.run(
    'INSERT INTO summary_fts (session_id, node_id, level, created_at, content) VALUES (?, ?, 0, ?, ?)',
    SESSION_ID,
    'smoke-node-deleteFts',
    Date.now(),
    'de le te',
  );
  assert.equal((store.get('SELECT COUNT(*) AS n FROM summary_fts')?.n ?? 0), before + 1, 'the probe row was indexed');
  store.deleteFts('summary_fts', 'node_id', 'smoke-node-deleteFts');
  assert.equal((store.get('SELECT COUNT(*) AS n FROM summary_fts')?.n ?? 0), before, 'deleteFts left the row behind');
});

check('pagination is a continuation, not a re-ranking', () => {
  // Score and timestamp tie often in a synthetic archive, which is exactly when an
  // incomplete order shows up as page 2 repeating page 1.
  const query = 'retriever ranks candidates';
  const single = store.grep({ query, sessionId: SESSION_ID, limit: 50 }).map((hit) => hit.id);
  assert.ok(single.length >= 3, `the fixture needs several hits to page through, got ${single.length}`);
  const paged = [];
  for (let offset = 0; offset < single.length; offset += 1) {
    const page = store.grep({ query, sessionId: SESSION_ID, limit: 1, offset });
    if (page.length === 0) break;
    paged.push(page[0].id);
  }
  assert.equal(paged.length, single.length, 'paging stopped early');
  assert.equal(new Set(paged).size, paged.length, 'a page repeated a row');
  assert.deepEqual(paged, single, 'the concatenated pages are not the single-page order');
});

check('blob stats and doctor answer', () => {
  assert.match(store.blobStats({ limit: 5 }), /blobs=\d+/);
  const report = store.runDoctor({ limit: 5 });
  assert.match(report, /messages=\d+/);
  assert.match(store.runDoctor({ apply: true, limit: 5 }), /repairs_applied=\d+/);
});

check('doctor repairs, and a repaired archive reports no findings', () => {
  // A tombstone is the case that used to report `fts_drift` forever: its FTS row
  // is deleted on purpose and `writeSearchIndexRows` skips it, so a baseline that
  // counted tombstones could never be satisfied by any amount of repair.
  nextLiveSeq += 1;
  store.capture(header, [
    { type: 'feedback/message-delete', seq: nextLiveSeq, time: Date.now(), data: { messageId: 'msg-u-3' } },
  ]);
  assert.ok(store.messageCount() > 0);
  assert.ok(
    store.get('SELECT deleted_at FROM messages WHERE message_id = ?', 'msg-u-3')?.deleted_at > 0,
    'the fixture did not tombstone a message',
  );

  // A latched `ftsAvailable` is the repair case, not a reason to skip the repair.
  store.ftsAvailable = false;
  const first = store.runDoctor({ apply: true, limit: 5 });
  assert.match(first, /fts_rebuilt=/, `doctor did not rebuild the index:\n${first}`);
  assert.equal(store.ftsAvailable, true, 'the flag must be usable again after a rebuild');
  assert.equal(
    String(readMeta(store.db, 'search_index_version')),
    String(INDEX_VERSION),
    'a doctor rebuild must record the index rule version, not the schema number',
  );

  // ...and the second pass converges, which is the entire point of the report.
  const second = store.runDoctor({ apply: true, limit: 5 });
  assert.match(second, /findings=none/, `doctor did not converge:\n${second}`);
  assert.match(second, /repairs_applied=0\b/, `doctor claimed a repair it did not make:\n${second}`);
});

check('snapshot import is atomic, and blob gc never strands a reference', () => {
  // Replace mode deletes before it inserts. Run as two transactions, a failure in
  // between leaves the target session emptied and the snapshot unwritten -- the
  // archive loses data *and* the import did not happen. This runs before the
  // retention checks, which prune the source session out of the archive.
  const atomicDir = makeTempDir('dsh-lcm-atomic-');
  let target;
  try {
    // The source session carries artifacts, which is what the forced failure has
    // to interrupt: a snapshot of an artifact-free session would not exercise it.
    const snapshotFile = path.join(atomicDir, 'source-snapshot.json');
    // The snapshot belongs to the source archive in `dir`, while the target's
    // containing directory is `atomicDir`. Handing content to another archive is
    // exactly the act the containment check makes explicit.
    assert.match(
      store.exportSnapshot({ filePath: snapshotFile, sessionID: SESSION_ID, scope: 'session', allowOutsideStoreDir: true }),
      /artifacts=[1-9]/,
      'the atomicity fixture needs a snapshot that inserts artifacts',
    );

    target = new LcmStore({
      config: resolveConfig({ storeDir: atomicDir }, { homeDir: atomicDir }),
      logger,
    });
    target.init();
    target.capture(header, [
      {
        type: 'user/message',
        seq: 0,
        time: Date.now(),
        data: {
          id: 'atomic-local-1',
          role: 'user',
          content: [{ type: 'text', text: 'a local message that must survive a failed import' }],
          source: { kind: 'user' },
        },
      },
    ]);
    const before = target.stats().messageCount;
    assert.ok(before > 0, 'the target archive has content to lose');

    const realRun = target.run;
    target.run = function failingInsert(sql, ...params) {
      if (String(sql).includes('INSERT INTO artifacts')) throw new Error('forced import failure');
      return realRun.call(this, sql, ...params);
    };
    let threw;
    try {
      // The snapshot belongs to the *source* archive in `dir`, and the target's
      // containing directory is `atomicDir`: importing across archives is now the
      // explicit opt-in that the containment check requires.
      target.importSnapshot({ filePath: snapshotFile, mode: 'replace', allowOutsideStoreDir: true });
    } catch (error) {
      threw = error;
    }
    target.run = realRun;

    assert.ok(threw, 'the forced failure must propagate out of the import');
    assert.equal(target.stats().messageCount, before, 'a failed replace-import lost the local messages');
    assert.ok(
      target.get('SELECT text FROM messages WHERE message_id = ?', 'atomic-local-1')?.text,
      'the local message row is gone after the rollback',
    );

    // gcBlobs must never delete a blob an artifact still references; selecting the
    // orphan set outside the deleting transaction is what allows that race.
    target.run(
      'INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at) VALUES (?, ?, ?, ?, NULL)',
      'smoke-orphan-hash',
      'an unreferenced blob',
      21,
      Date.now(),
    );
    // Every assertion below is on archive state, never on the wording or the count
    // in the report string: the grace-14 pass stamps *every* orphan in the archive,
    // so how many blobs a later pass collects depends on what earlier fixture steps
    // left behind, while which hashes survive is the thing gcBlobs is responsible
    // for.
    const blobHashes = () => target.all('SELECT content_hash FROM artifact_blobs ORDER BY content_hash').map((row) => row.content_hash);
    const strandedBodies = () =>
      target.get(
        'SELECT COUNT(*) AS n FROM artifacts a WHERE a.content_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM artifact_blobs b WHERE b.content_hash = a.content_hash)',
      )?.n ?? 0;

    // The default grace is 14 days, and this blob was just created, so the first
    // pass may only stamp it. That is the grace period doing its job: the old code
    // deleted orphans on the very first `apply` because `orphaned_at` was never
    // written by anything and `gcBlobs` never tested it.
    const beforeGrace = blobHashes();
    target.gcBlobs({ apply: true, orphanBlobDays: 14 });
    assert.deepEqual(
      blobHashes(),
      beforeGrace,
      'a blob inside its 14d grace window was collected, or one was lost from the archive',
    );
    assert.equal(
      target.get('SELECT COUNT(*) AS n FROM artifact_blobs WHERE content_hash = ?', 'smoke-orphan-hash')?.n,
      1,
      'a freshly orphaned blob was collected inside the grace period',
    );
    assert.ok(
      target.get('SELECT orphaned_at FROM artifact_blobs WHERE content_hash = ?', 'smoke-orphan-hash')?.orphaned_at > 0,
      'becoming an orphan was never stamped, so the grace period cannot be measured',
    );

    // Grace 0 is "no grace": this blob was stamped by the grace-14 pass, so it is
    // past any cutoff. The outcome is asserted for THIS hash rather than from the
    // count printed in the message, which depends on what other steps left behind.
    assert.ok(blobHashes().includes('smoke-orphan-hash'), 'the fixture blob was already gone before the grace-0 pass');
    target.gcBlobs({ apply: true, orphanBlobDays: 0 });
    assert.equal(
      target.get('SELECT COUNT(*) AS n FROM artifact_blobs WHERE content_hash = ?', 'smoke-orphan-hash')?.n,
      0,
      'a blob past its grace period was not collected',
    );
    assert.equal(strandedBodies(), 0, 'gcBlobs deleted a blob an artifact still references');

    // A blob that stops being an orphan must lose its stamp: `insertArtifact` is
    // the only writer that can take it out of the orphan set, and a leftover stamp
    // would let the grace period expire against a body an artifact now references.
    // A second hash is used on purpose: re-referencing the first would remove the
    // orphan that the grace-0 assertion above needs.
    target.run(
      'INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at) VALUES (?, ?, ?, ?, NULL)',
      'smoke-rereferenced-hash',
      'a body that becomes referenced again',
      33,
      Date.now(),
    );
    // Grace 0 is "no grace", but the stamp is written inside the same call, so a
    // blob first observed here is measured against a cutoff taken before the stamp:
    // it may be collected by this pass or by the next one, whichever way the clock
    // ticks. Run it twice and assert the outcome for THIS hash -- it is an orphan
    // (no artifact references it) and after the second pass it is gone. Asserting
    // on the count in the report string let that millisecond boundary, and any
    // orphan an earlier step left behind, decide whether the check passed.
    target.gcBlobs({ apply: true, orphanBlobDays: 0 });
    assert.equal(
      target.get('SELECT COUNT(*) AS n FROM artifacts WHERE content_hash = ?', 'smoke-rereferenced-hash')?.n,
      0,
      'the fixture blob is still referenced, so it was never an orphan',
    );
    target.gcBlobs({ apply: true, orphanBlobDays: 0 });
    assert.equal(
      target.get('SELECT COUNT(*) AS n FROM artifact_blobs WHERE content_hash = ?', 'smoke-rereferenced-hash')?.n,
      0,
      'at grace 0 an orphaned blob was not collected',
    );
    target.insertArtifact('session-atomic', 'atomic-referrer', {
      artifactId: 'atomic-referrer:0',
      blockIndex: 0,
      kind: 'text',
      fieldName: 'text',
      preview: 'a body that becomes referenced again',
      content: 'a body that becomes referenced again',
      contentHash: 'smoke-rereferenced-hash',
    });
    assert.equal(
      target.get('SELECT orphaned_at FROM artifact_blobs WHERE content_hash = ?', 'smoke-rereferenced-hash')?.orphaned_at,
      null,
      're-referencing a blob left its orphan stamp in place',
    );
    // The state the report text used to stand for: a no-grace pass must not collect
    // the body an artifact now references, and no artifact may be left without the
    // body it points at.
    target.gcBlobs({ apply: true, orphanBlobDays: 0 });
    assert.ok(blobHashes().includes('smoke-rereferenced-hash'), 'a re-referenced blob is still collectable');
    assert.equal(strandedBodies(), 0, 'an artifact was left without a readable body');
  } finally {
    // Closed here rather than in the body: a failed assertion must not leave the
    // WAL handle open, or the directory cannot be removed either.
    try {
      target?.close();
    } catch {
      // Already closed.
    }
    fs.rmSync(atomicDir, { recursive: true, force: true });
  }
});

check('stats reports the archive surface', () => {
  const stats = store.stats();
  assert.ok(stats.sessionCount >= 3, `sessions=${stats.sessionCount}`);
  assert.ok(stats.summaryNodeCount > 0, 'summary nodes counted');
  assert.ok(stats.totalBytes > 0, 'bytes counted');
  assert.match(stats.bytesLabel, /\d/);
});

check('retention report is safe and prune is explicit', () => {
  const report = store.retentionReport({ staleSessionDays: 0, limit: 5 });
  assert.match(report, /stale_session_days=0/);
  const dryRun = store.retentionPrune({ staleSessionDays: 0, limit: 5 });
  assert.match(dryRun, /Would prune/);
  const after = store.retentionPrune({ staleSessionDays: 0, apply: true, limit: 5 });
  assert.match(after, /pruned_sessions=\d+/);
});

check('a re-captured message indexes under the session that owns it', () => {
  // A message belongs to the session that first captured it: the base upsert
  // deliberately leaves `session_id` alone so a fork re-capturing the same
  // message id cannot move it. The search row used to be written under whoever
  // captured *last*, so the two disagreed -- and a session-scoped delete only
  // matches one of them. `DELETE FROM messages WHERE session_id = ?` removed the
  // base row while `DELETE FROM message_fts WHERE session_id = ?` found nothing
  // to remove, leaving a search row that `lcm_grep` still returned for content
  // that no longer existed.
  const { store: forked, dir: forkedDir } = tempStore('fts-owner');
  try {
    const owner = { ...header, id: 'session-owner' };
    const child = { ...header, id: 'session-child' };
    forked.upsertSession(owner);
    forked.upsertSession(child);

    let seq = 0;
    const message = (id, text) => ({
      type: 'user/message',
      seq: seq++,
      time: Date.now(),
      data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    });
    assert.equal(forked.capture(owner, [message('shared-message', 'OWNER-BODY-TOKEN')]).captured, 1);
    seq = 0; // the forked child replays the same message id from its own frontier
    assert.equal(forked.capture(child, [message('shared-message', 'OWNER-BODY-TOKEN')]).captured, 1);

    const baseOwner = forked.get('SELECT session_id FROM messages WHERE message_id = ?', 'shared-message')?.session_id;
    const searchOwner = forked.get('SELECT session_id FROM message_fts WHERE message_id = ?', 'shared-message')?.session_id;
    assert.equal(baseOwner, 'session-owner', 'the first capture keeps ownership');
    assert.equal(searchOwner, baseOwner, 'the search row carries the base row owner');
  } finally {
    forked.close();
    fs.rmSync(forkedDir, { recursive: true, force: true });
  }
});

check('doctor reports and repairs search rows with no base row', () => {
  // Counting drift cannot see this: an orphaned search row can be exactly offset
  // by an unindexed base row, leaving the totals equal while `lcm_grep` still
  // returns deleted content. Doctor has to ask whether the base row exists.
  const { store: drifting, dir: driftDir } = tempStore('fts-orphan');
  try {
    drifting.upsertSession(header);
    let seq = 0;
    drifting.capture(header, [
      {
        type: 'user/message',
        seq: seq++,
        time: Date.now(),
        data: { id: 'orphan-candidate', role: 'user', content: [{ type: 'text', text: 'ORPHAN-BODY-TOKEN' }], source: { kind: 'user' } },
      },
    ]);
    // Manufacture the damage the old indexing path left behind: a search row
    // whose message is gone. Then pair it with a live row that was never
    // indexed, so `fts` and `base` still count the same and only the
    // existence question can see the damage.
    drifting.run('DELETE FROM messages WHERE message_id = ?', 'orphan-candidate');
    drifting.run(
      `INSERT INTO messages (message_id, session_id, seq, role, created_at, info_json, text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'never-indexed',
      header.id,
      999,
      'user',
      Date.now(),
      '{}',
      'a row the index never saw',
    );
    const counts = drifting.get(
      `SELECT (SELECT COUNT(*) FROM message_fts) AS fts,
              (SELECT COUNT(*) FROM messages WHERE deleted_at IS NULL) AS base`,
    );
    assert.equal(counts.fts, counts.base, 'the totals agree, so counting cannot see it');
    const orphans = () => drifting.get(
      'SELECT COUNT(*) AS n FROM message_fts f WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.message_id = f.message_id)',
    )?.n ?? 0;
    assert.equal(orphans(), 1, 'the fixture really is orphaned');

    assert.match(drifting.runDoctor({}), /fts_rows_without_base corpus=message count=1/);
    drifting.runDoctor({ apply: true });
    assert.equal(orphans(), 0, 'the rebuild drops the orphan');
  } finally {
    drifting.close();
    fs.rmSync(driftDir, { recursive: true, force: true });
  }
});

check('compact previews then reclaims', () => {
  const preview = store.compact({ limit: 5 });
  assert.match(preview, /Preview only/);
  assert.match(preview, /free_pages_before=\d+/, 'a preview must show the free-page pool before compacting');
  const applied = store.compact({ apply: true, limit: 5 });
  assert.match(applied, /free_pages_before=\d+/, 'the applied report keeps the before reading');
  assert.match(applied, /db_bytes_after=\d+/);
  assert.match(applied, /free_pages_after=\d+/, 'the applied report shows the free pages after VACUUM');
});

check('lcm_compact clears an event backlog larger than one page', () => {
  // The prune used to delete one positional `LIMIT` page, so a backlog bigger than
  // the clamp was permanently unprunable while the tool still reported it had run.
  const { store: compacting, dir: compactDir } = tempStore('compact');
  try {
    let seq = 0;
    const backlog = [];
    for (let index = 0; index < 60; index += 1) backlog.push({ type: 'turn/start', seq: seq++, time: Date.now(), data: { turn: index } });
    backlog.push({
      type: 'compaction/summary',
      seq: seq++,
      time: Date.now(),
      data: { shadowedRange: { start: 1, end: 60 }, shadowedSeqs: Array.from({ length: 60 }, (_, index) => index + 1), shadowedTokenCount: 4321 },
    });
    compacting.capture(header, backlog);
    assert.equal(compacting.stats().prunableEventCount, 60, 'the fixture did not seed a turn backlog');
    assert.ok(
      compacting.get("SELECT COUNT(*) AS n FROM events WHERE event_type = 'compaction/summary'")?.n > 0,
      'the fixture did not capture the compaction payload',
    );
    assert.ok(compacting.sessionRow(SESSION_ID).compacted_at > 0, 'the compaction marker was not recorded');

    // `limit: 5` bounds the reported sample, not the number of rows one call clears.
    const applied = compacting.compact({ apply: true, vacuum: false, limit: 5 });
    assert.match(applied, /pruned_events=61/, `the backlog was not cleared in one call:\n${applied}`);
    assert.equal(
      compacting.get("SELECT COUNT(*) AS n FROM events WHERE event_type IN ('turn/start','turn/end','compaction/summary')")?.n,
      0,
      'events survived the prune',
    );
    // Consuming the payload must not consume the marker: the resume note is
    // derived from `sessions.compacted_at`, so the compaction stays visible.
    assert.ok(compacting.sessionRow(SESSION_ID).compacted_at > 0, 'the prune dropped the durable compaction marker');
  } finally {
    compacting.close();
    fs.rmSync(compactDir, { recursive: true, force: true });
  }
});

check('the snapshot tools refuse a path outside the archive directory', () => {
  // The path is a model-facing argument: writing the archive anywhere on disk, or
  // reading an arbitrary file and merging its "messages" into the archive, is what
  // the containment check exists to stop.
  const outsideDir = makeTempDir('dsh-lcm-outside-');
  try {
    const outsideFile = path.join(outsideDir, 'elsewhere.json');
    const refusal = store.exportSnapshot({ filePath: outsideFile, sessionID: SESSION_ID, scope: 'session' });
    assert.match(refusal, /Refusing to write a snapshot outside the archive directory/, refusal);
    assert.equal(fs.existsSync(outsideFile), false, 'the refused export wrote a file anyway');
    assert.match(
      store.importSnapshot({ filePath: outsideFile, mode: 'merge' }),
      /Refusing to read a snapshot from outside the archive directory/,
      'the import read a path outside the archive directory',
    );
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

check('a snapshot is redacted on export, not only at capture', () => {
  // Privacy is applied when content is captured, but `redactPatterns` can be
  // configured afterwards and an export is a copy of the raw tables -- the one
  // place where archive content leaves the plugin.
  const { store: exporting, dir: exportDir } = tempStore('export-redaction');
  try {
    exporting.capture(header, [
      {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: {
          id: 'export-secret-1',
          role: 'user',
          content: [{ type: 'text', text: 'a secret that was archived before redaction was configured: sk-EXPORT123456' }],
          source: { kind: 'user' },
        },
      },
    ]);
    assert.ok(
      exporting.get('SELECT text FROM messages WHERE message_id = ?', 'export-secret-1')?.text.includes('sk-EXPORT123456'),
      'the fixture secret was redacted at capture, so this check would prove nothing',
    );
    // The operator tightens the policy after the fact.
    exporting.privacy = compilePrivacy({ redactPatterns: ['sk-[A-Za-z0-9]+'] });

    const file = path.join(exportDir, 'redacted.json');
    const exported = exporting.exportSnapshot({ filePath: file, sessionID: SESSION_ID, scope: 'session' });
    assert.match(exported, /redacted=true/);
    assert.equal(fs.readFileSync(file, 'utf8').includes('sk-EXPORT123456'), false, 'the snapshot left the archive unredacted');
  } finally {
    exporting.close();
    fs.rmSync(exportDir, { recursive: true, force: true });
  }
});

check('snapshot export and import round-trip', () => {
  const file = path.join(dir, 'snapshot.json');
  store.capture(siblingHeader, []);
  const exported = store.exportSnapshot({ filePath: file, sessionID: SIBLING_ID, scope: 'session' });
  assert.match(exported, /snapshot=/);
  assert.ok(fs.existsSync(file), 'snapshot written');
  const imported = store.importSnapshot({ filePath: file, mode: 'merge' });
  assert.match(imported, /mode=merge/);
  assert.match(store.importSnapshot({ filePath: file, mode: 'replace' }), /mode=replace/);
  assert.match(store.importSnapshot({ filePath: file }), /mode is required/);
});

check('a newer archive schema is refused before anything is dropped', () => {
  const schemaDir = makeTempDir('dsh-lcm-schema-');
  try {
    const newerPath = path.join(schemaDir, 'newer.db');
    const newer = openArchive(newerPath);
    // Symbolic, so the check survives the next schema bump.
    newer.db
      .prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(SCHEMA_VERSION + 1));
    newer.db.close();

    assert.throws(() => openArchive(newerPath), /newer than this plugin/, 'a newer archive must not be silently downgraded');

    // The throw has to precede the DROP loop: a missing FTS table would mean the
    // archive was already stripped of its index by a plugin that cannot use it.
    const schemaCheck = new DatabaseSync(newerPath);
    assert.equal(
      schemaCheck.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'message_fts'").get().n,
      1,
      'the FTS tables were dropped before the version was refused',
    );
    assert.equal(
      schemaCheck.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value,
      String(SCHEMA_VERSION + 1),
      'the recorded version was rewritten by an older plugin',
    );
    schemaCheck.close();
  } finally {
    fs.rmSync(schemaDir, { recursive: true, force: true });
  }
});

check('opening an older archive migrates the inline bodies and rebuilds the index', () => {
  // Schema 3 stored each artifact body in `artifacts.content_text` *and* exploded
  // the whole body into `artifact_fts`. Opening that archive has to move the body
  // into the blob, clear the column, and rebuild the index from the preview --
  // otherwise an upgraded archive silently keeps the layout the bump exists to
  // remove.
  const olderDir = makeTempDir('dsh-lcm-older-schema-');
  const olderPath = path.join(olderDir, 'lcm.db');
  try {
    const legacyBody = 'LEGACY-BODY-CONTENT that only the blob should hold';
    const first = openArchive(olderPath);
    first.db
      .prepare(
        `INSERT INTO artifacts (artifact_id, session_id, message_id, block_index, artifact_kind, field_name, preview_text, content_text, content_hash, metadata_json, char_count, created_at)
         VALUES ('legacy-1', 'legacy-session', 'legacy-msg', 0, 'text', 'text', 'legacy preview text', ?, 'legacyhash', '{}', ?, 1)`,
      )
      .run(legacyBody, legacyBody.length);
    first.db
      .prepare(
        'INSERT INTO artifact_fts (session_id, artifact_id, message_id, artifact_kind, created_at, content) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('legacy-session', 'legacy-1', 'legacy-msg', 'text', 1, explodeForIndex(legacyBody));
    first.db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
    first.db.close();

    const upgraded = new LcmStore({
      config: resolveConfig({ storeDir: olderDir }, { homeDir: olderDir }),
      logger,
    });
    upgraded.init();
    try {
      assert.equal(upgraded.stats().schemaVersion, SCHEMA_VERSION, 'the archive was not brought up to the current schema');
      assert.equal(upgraded.stats().artifactInlineBodyChars, 0, 'the legacy inline body was left in artifacts.content_text');
      assert.equal(
        upgraded.get("SELECT content_text FROM artifact_blobs WHERE content_hash = 'legacyhash'")?.content_text,
        legacyBody,
        'the legacy body did not reach the content-addressed blob',
      );
      // The rebuild indexes the preview, so the body's own words must no longer be
      // in the index while the preview is. The probe is a whole gram, not a prefix:
      // 'legacy' and 'LEGACY' share the gram `leg`, which would make a prefix test
      // pass whatever the index holds.
      const indexed = upgraded.get("SELECT content FROM artifact_fts WHERE artifact_id = 'legacy-1'")?.content ?? '';
      assert.ok(explodeForIndex('legacy preview text').split(' ').every((gram) => indexed.includes(gram)), 'the rebuilt index is missing the preview');
      assert.equal(indexed.includes('onl'), false, 'the rebuilt index still carries the exploded body');
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(olderDir, { recursive: true, force: true });
  }
});

/**
 * Build an archive whose `artifacts` table has the *schema 3* shape.
 *
 * `content_text TEXT NOT NULL` is the whole point: the check above builds its
 * fixture through `openArchive`, which creates the current (nullable) table, so it
 * can never reproduce the constraint that made the real migration fail. This
 * fixture is written to the legacy DDL instead, and the version is passed in so
 * the same builder can produce "the version was already bumped" archives too.
 *
 * @param {string} dbPath
 * @param {{version: number, rows: Array<{id: string, body: string, hash?: string, preview: string}>}} options
 */
function buildSchema3Archive(dbPath, { version, rows }) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE artifacts (
        artifact_id   TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL,
        message_id    TEXT NOT NULL,
        block_index   INTEGER NOT NULL DEFAULT 0,
        artifact_kind TEXT NOT NULL,
        field_name    TEXT NOT NULL,
        preview_text  TEXT NOT NULL,
        content_text  TEXT NOT NULL,
        content_hash  TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        char_count    INTEGER NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX idx_artifacts_session_message ON artifacts(session_id, message_id, block_index);
      CREATE INDEX idx_artifacts_content_hash ON artifacts(content_hash);
    `);
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(version));
    const insert = db.prepare(
      `INSERT INTO artifacts (
         artifact_id, session_id, message_id, block_index, artifact_kind, field_name,
         preview_text, content_text, content_hash, metadata_json, char_count, created_at
       ) VALUES (?, 'legacy-session', ?, 0, 'text', 'text', ?, ?, ?, '{}', ?, 1)`,
    );
    for (const row of rows) {
      insert.run(row.id, `legacy-msg-${row.id}`, row.preview, row.body, row.hash ?? null, row.body.length);
    }
  } finally {
    db.close();
  }
}

check('a schema-3 archive with content_text NOT NULL is rebuilt before the bodies move', () => {
  // The shape that actually broke a real archive. SQLite has no `ALTER TABLE ...
  // DROP NOT NULL`, and `CREATE TABLE IF NOT EXISTS` leaves an existing table
  // alone, so `UPDATE artifacts SET content_text = NULL` throws "NOT NULL
  // constraint failed", the migration transaction rolls back, and every body stays
  // inline. Rebuilding the table is the only way through.
  const legacyDir = makeTempDir('dsh-lcm-legacy-notnull-');
  const legacyPath = path.join(legacyDir, 'lcm.db');
  const shared = 'LEGACY SHARED BODY that two artifacts point at';
  const unique = 'LEGACY UNIQUE BODY that carried no hash of its own';
  try {
    buildSchema3Archive(legacyPath, {
      version: 3,
      rows: [
        { id: 'legacy-notnull-1', body: shared, hash: 'legacy-shared-hash', preview: 'first legacy preview' },
        { id: 'legacy-notnull-2', body: unique, preview: 'second legacy preview' },
        { id: 'legacy-notnull-3', body: shared, hash: 'legacy-shared-hash', preview: 'third legacy preview' },
      ],
    });

    const upgraded = new LcmStore({ config: resolveConfig({ storeDir: legacyDir }, { homeDir: legacyDir }), logger });
    upgraded.init();
    try {
      assert.equal(upgraded.stats().artifactInlineBodyChars, 0, 'a NOT NULL schema-3 archive kept its inline bodies');
      // The rebuild is what made that possible, so assert the shape too: while the
      // column is NOT NULL, the next `insertArtifact` writes NULL into it.
      const contentText = upgraded.all('PRAGMA table_info(artifacts)').find((column) => column.name === 'content_text');
      assert.equal(Number(contentText?.notnull), 0, 'artifacts.content_text is still NOT NULL after the migration');
      // The rebuilt table must carry the indexes the old one had.
      const indexes = upgraded.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'artifacts'").map((row) => row.name);
      assert.ok(indexes.includes('idx_artifacts_session_message'), `the rebuild lost an index: ${indexes.join(', ')}`);
      assert.ok(indexes.includes('idx_artifacts_content_hash'), `the rebuild lost an index: ${indexes.join(', ')}`);
      // Every artifact is readable through the blob join, and none is stranded.
      assert.equal(upgraded.stats().artifactCount, 3);
      assert.equal(
        upgraded.get('SELECT COUNT(*) AS n FROM artifacts a JOIN artifact_blobs b ON b.content_hash = a.content_hash')?.n,
        3,
        'an artifact is not reachable through the blob join',
      );
      assert.equal(
        upgraded.get(
          'SELECT COUNT(*) AS n FROM artifacts a WHERE NOT EXISTS (SELECT 1 FROM artifact_blobs b WHERE b.content_hash = a.content_hash)',
        )?.n,
        0,
        'an artifact was left without a readable body',
      );
      // A row whose `content_hash` was NULL is hashed from its own text.
      assert.equal(
        upgraded.get('SELECT content_text FROM artifact_blobs WHERE content_hash = ?', hashContent(unique))?.content_text,
        unique,
        'the unhashed legacy body did not reach the blob',
      );
      // The shared body is stored once, and both referrers read it back.
      assert.equal(upgraded.get('SELECT COUNT(*) AS n FROM artifact_blobs WHERE content_hash = ?', 'legacy-shared-hash')?.n, 1);
      assert.equal(upgraded.get('SELECT COUNT(*) AS n FROM artifact_fts')?.n, 3, 'the rebuilt index is not populated for the migrated rows');
      for (const [id, body] of [
        ['legacy-notnull-1', shared],
        ['legacy-notnull-2', unique],
        ['legacy-notnull-3', shared],
      ]) {
        const view = upgraded.artifact({ artifactId: id, sessionId: 'legacy-session' });
        assert.ok(!view.includes('body unavailable'), `${id} lost its body: ${view.split('\n')[0]}`);
        assert.ok(view.includes(body), `${id} did not read its body back through the blob join`);
      }
    } finally {
      upgraded.close();
    }
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

check('a stamped schema version does not strand inline bodies: the migration retries', () => {
  // The state the failed migration left behind: `openArchive` had already stamped
  // `schema_version = 4` while every body was still inline, so `upgraded` is false
  // on the next start. Gating the migration on the version bump made that
  // permanent; the trigger has to be the archive's own contents, or the archive
  // stays stranded with every duplicate body and no way to retry.
  const retryDir = makeTempDir('dsh-lcm-retry-');
  const retryPath = path.join(retryDir, 'lcm.db');
  const body = 'A BODY LEFT BEHIND BY A FAILED MIGRATION';
  const openStore = () => new LcmStore({ config: resolveConfig({ storeDir: retryDir }, { homeDir: retryDir }), logger });
  try {
    // Same legacy shape, already stamped as the current version.
    buildSchema3Archive(retryPath, { version: SCHEMA_VERSION, rows: [{ id: 'retry-1', body, hash: 'retry-hash', preview: 'retry preview' }] });

    const retried = openStore();
    retried.init();
    try {
      assert.equal(retried.stats().schemaVersion, SCHEMA_VERSION);
      assert.equal(retried.stats().artifactInlineBodyChars, 0, 'a stamped version skipped the body migration');
      assert.equal(
        retried.get("SELECT content_text FROM artifact_blobs WHERE content_hash = 'retry-hash'")?.content_text,
        body,
        'the retried migration did not move the body into the blob',
      );
    } finally {
      retried.close();
    }

    // The other half of the trigger: rows left behind on an archive whose table was
    // already rebuilt (a crash between the rebuild and the body loop). Version and
    // shape are both current, so only the rows can say work is left.
    const leftover = openStore();
    leftover.init();
    try {
      leftover.run("UPDATE artifacts SET content_text = ?, content_hash = 'retry-hash' WHERE artifact_id = 'retry-1'", body);
      assert.equal(leftover.stats().artifactInlineBodyChars > 0, true);
    } finally {
      leftover.close();
    }

    const cleaned = openStore();
    cleaned.init();
    try {
      assert.equal(cleaned.stats().artifactInlineBodyChars, 0, 'a leftover inline body was never cleaned up');
      assert.equal(cleaned.stats().artifactBlobCount, 1, 'the retry duplicated the body instead of reusing the blob');
      assert.ok(cleaned.artifact({ artifactId: 'retry-1', sessionId: 'legacy-session' }).includes(body), 'the retried body is unreadable');
    } finally {
      cleaned.close();
    }
  } finally {
    fs.rmSync(retryDir, { recursive: true, force: true });
  }
});

await checkAsync("lcm_grep refuses scope 'all' unless the operator opts in", async () => {
  // `all` resolves to every session in the shared archive with no cwd, worktree or
  // profile filter. One Harness home is shared across projects, so a model-driven
  // call could pull another project's conversation into this one.
  //
  // This runs after the retention checks have emptied the fixture archive, so it
  // seeds its own session: an empty archive would make the opted-in search below
  // prove nothing about the gate.
  const scopeId = 'session-smoke-scope-all';
  store.capture(
    { ...header, id: scopeId },
    [
      {
        type: 'user/message',
        seq: 0,
        time: Date.now(),
        data: {
          id: 'scope-all-marker',
          role: 'user',
          content: [{ type: 'text', text: 'a session reachable only through the cross-project scope' }],
          source: { kind: 'user' },
        },
      },
    ],
  );

  const gated = buildTools({ store, ensureCaptured: async () => {}, config: resolveConfig({ storeDir: dir }, { homeDir: dir }) });
  const grep = gated.find((tool) => tool.name === 'lcm_grep');
  assert.deepEqual(grep.parameters.properties.scope.enum, ['session', 'root', 'worktree'], 'the model-facing enum must not offer all');

  const refused = await grep.execute({ query: 'cross-project scope', scope: 'all', sessionID: scopeId }, {});
  assert.equal(typeof refused, 'string', 'the tool must answer with an error string');
  assert.match(refused, /scope "all" is disabled/, `a scope=all call was not refused:\n${refused}`);
  assert.match(refused, /allowScopeAll=true/, 'the refusal must say how to opt in');
  assert.match(grep.parameters.properties.scope.description, /session, root/, 'the description must name the scopes that remain');

  const allowed = buildTools({
    store,
    ensureCaptured: async () => {},
    config: resolveConfig({ storeDir: dir, allowScopeAll: true }, { homeDir: dir }),
  }).find((tool) => tool.name === 'lcm_grep');
  assert.ok(allowed.parameters.properties.scope.enum.includes('all'), 'the opt-in must restore the scope');
  assert.match(
    String(await allowed.execute({ query: 'cross-project scope', scope: 'all', sessionID: scopeId }, {})),
    /results=/,
    'the opted-in scope did not search',
  );
});

check('a failed archive open closes its handle', () => {
  const openDir = makeTempDir('dsh-lcm-open-');
  try {
    const notADatabase = path.join(openDir, 'not-a-database.txt');
    fs.writeFileSync(notADatabase, 'this is definitely not an SQLite database');
    assert.throws(() => openArchive(notADatabase), /not a database/i);
    // A leaked handle keeps the file alive; deleting it immediately is the
    // observable proof that the catch closed the connection.
    assert.doesNotThrow(() => fs.rmSync(notADatabase), 'the file is still held open');
  } finally {
    fs.rmSync(openDir, { recursive: true, force: true });
  }
});

check('privacy excludes configured tool payloads', () => {
  const strict = new LcmStore({
    config: resolveConfig(
      { storeDir: path.join(dir, 'privacy'), privacy: { excludeToolPrefixes: ['pwsh'] } },
      { homeDir: dir },
    ),
    logger,
  });
  strict.init();
  strict.capture(header, events);
  const row = strict.get("SELECT text FROM messages WHERE role = 'tool' LIMIT 1");
  assert.ok(row.text.includes('[Excluded tool payload'), `got: ${row.text.slice(0, 80)}`);
  strict.close();
});

check('store closes cleanly', () => {
  store.close();
  assert.equal(store.ready, false);
});

// --------------------------------------------------------------------- report

try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  // The OS will clean the temp directory.
}

await checkAsync('an index left empty by a failed upgrade is rebuilt on the next start', async () => {
  // `openArchive` drops the FTS tables and stamps the new schema version before
  // anything rebuilds, so a rebuild that throws there strands an empty index while
  // `upgraded` is already false. The recorded index version is what has to make the
  // next start retry; `ftsAvailable` cannot, because it resets with the process.
  const dir = makeTempDir('dsh-lcm-index-');
  const open = () => new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  const seedHeader = { ...header, id: 'session-smoke-index' };
  const seedEvents = [
    { type: 'user/message', seq: 0, time: 1000, data: { text: 'a message the index must find again' } },
  ];
  try {
    const first = open();
    first.init();
    first.capture(seedHeader, seedEvents);
    assert.equal(
      String(readMeta(first.db, 'search_index_version')),
      String(INDEX_VERSION),
      'a successful build records the index rule version, not the schema number',
    );
    const indexed = first.get('SELECT count(*) AS n FROM message_fts').n;
    assert.ok(indexed > 0, 'the first build indexed the seeded message');
    first.close();

    // Exactly the state a failed rebuild leaves: tables dropped and recreated empty,
    // version stamped, no marker.
    const broken = open();
    broken.init();
    broken.db.exec("DELETE FROM meta WHERE key = 'search_index_version'");
    broken.db.exec('DELETE FROM message_fts');
    broken.close();

    const retried = open();
    retried.init();
    try {
      assert.equal(retried.ftsAvailable, true, 'the retry left FTS enabled');
      assert.equal(
        String(readMeta(retried.db, 'search_index_version')),
        String(INDEX_VERSION),
        'the rebuild was not retried: no index version was recorded',
      );
      assert.ok(
        retried.get('SELECT count(*) AS n FROM message_fts').n > 0,
        'the retried rebuild did not repopulate the index',
      );
    } finally {
      retried.close();
    }
  } finally {
    // The OS cleans the temp directory; closing a Windows handle and removing its
    // directory in the same breath races the file system.
  }
});

await checkAsync('the index folds width, and single symbols are addressable', async () => {
  // NFKC on both sides is what makes a query typed in another width reach the row,
  // and a symbol must be its own token or a single emoji can never match.
  assert.deepEqual(runsOf('ＡＢＣ１２３'), ['abc123'], 'full-width latin/digits fold to ascii');
  assert.deepEqual(runsOf('完成 😀'), ['完成', '😀'], 'a symbol is its own run');
  assert.equal(explodeForIndex('😀'), 'sym1f600', 'one symbol becomes an ASCII token, not a bigram half');
  assert.equal(indexCanRepresentRun('😀'), true, 'a single symbol is representable');
  assert.equal(indexCanRepresentRun('上'), false, 'a single Han character still needs a scan');

  const dir = makeTempDir('dsh-lcm-fold-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    local.capture(
      { ...header, id: 'session-smoke-folded' },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'folded-u-1',
            role: 'user',
            content: [{ type: 'text', text: '该记录写作 ＡＢＣ１２３ 并附一个 😀 标记' }],
            source: { kind: 'user' },
          },
        },
      ],
    );
    const wide = local.grep({ query: 'abc123', sessionId: 'session-smoke-folded', allowScan: false });
    assert.ok(wide.length > 0, 'a full-width phrase is found by its ascii spelling');
    const symbol = local.grep({ query: '😀', sessionId: 'session-smoke-folded', allowScan: false });
    assert.ok(symbol.length > 0, 'a lone emoji is found through the index');
  } finally {
    local.close();
  }
});

check('a credential is redacted before it reaches the archive', () => {
  // The shared store is closed by the "store closes cleanly" check above, so this
  // one owns a throwaway archive.
  const dir = makeTempDir('dsh-lcm-redact-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const token = 'sk-liveTOKEN1234567890abcdef';
    local.capture(
      { ...header, id: 'session-smoke-redact' },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'redact-u-1',
            role: 'user',
            content: [{ type: 'text', text: `我的 key 是 ${token}，口令 password: hunter2hunter2` }],
            source: { kind: 'user' },
          },
        },
      ],
    );
    const row = local.get('SELECT text FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 1', 'session-smoke-redact');
    assert.ok(row && typeof row.text === 'string', 'the message was archived');
    assert.equal(row.text.includes(token), false, 'the token itself must not be stored');
    assert.ok(row.text.includes('[REDACTED]'), `the redaction is visible in place: ${JSON.stringify(row.text).slice(0, 200)}`);
  } finally {
    local.close();
  }
});

check('the source payload never leaks a local path', () => {
  assert.equal(redactSpec('link:C:/Users/rksk1/.dsh/x'), 'link:<local checkout>');
  assert.equal(redactSpec('github:Pub-Polaris/openseek-lcm#dev'), 'github:Pub-Polaris/openseek-lcm#dev');
  assert.equal(redactSpec(undefined), '');
});

await checkAsync('an unmerged branch head cannot be installed', async () => {
  // The plugin runs with the user's privileges, so installing a commit that main
  // has never seen is arbitrary code execution. `checkInstallable` is that gate.
  const dir = makeTempDir('dsh-lcm-supply-');
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' }).toString();
  try {
    execFileSync('git', ['init', '--bare', bare], { stdio: 'pipe' });
    execFileSync('git', ['clone', bare, work], { stdio: 'pipe' });
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-m', 'merged work', '--quiet');
    git('branch', '-M', 'main');
    git('push', 'origin', 'main', '--quiet');

    // A branch that main has never seen.
    git('switch', '-c', 'polaris', '--quiet');
    fs.writeFileSync(path.join(work, 'b.txt'), 'b\n');
    git('add', '.');
    git('commit', '-m', 'unmerged work', '--quiet');
    git('push', 'origin', 'polaris', '--quiet');

    const refused = await checkInstallable('polaris', { repoDir: work });
    assert.equal(refused.ok, false, 'an unmerged head is refused');
    assert.match(refused.reason, /not merged into origin\/main/);

    const allowed = await checkInstallable('polaris', { repoDir: work, allowUnmerged: true });
    assert.equal(allowed.ok, true, 'the escape hatch allows it');

    // Merging it makes the same head installable without the hatch.
    git('switch', 'main', '--quiet');
    git('merge', '--no-ff', 'polaris', '-m', 'merge work', '--quiet');
    git('push', 'origin', 'main', '--quiet');
    const afterMerge = await checkInstallable('polaris', { repoDir: work });
    assert.equal(afterMerge.ok, true, 'a merged head is installable');

    // Rewriting the branch itself is refused even when everything else looks fine.
    // (Rewriting `main` would not change this head, so it cannot be what is tested.)
    git('switch', 'polaris', '--quiet');
    git('reset', '--hard', 'HEAD~1', '--quiet');
    git('commit', '--allow-empty', '-m', 'rewritten', '--quiet');
    git('push', '--force', 'origin', 'polaris', '--quiet');
    const rewritten = await checkInstallable('polaris', { repoDir: work, seen: { polaris: afterMerge.sha } });
    assert.equal(rewritten.ok, false, 'a rewritten head is refused');
    assert.match(rewritten.reason, /rewritten/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('a zero grace period collects the batch it just stamped', () => {
  const dir = makeTempDir('dsh-lcm-grace-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const hash = 'smoke-zero-grace-blob';
    local.run(
      `INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at)
       VALUES (?, 'orphan body', 11, ?, NULL)`,
      hash,
      Date.now(),
    );
    assert.equal(local.get('SELECT orphaned_at FROM artifact_blobs WHERE content_hash = ?', hash).orphaned_at, null);
    const report = local.gcBlobs({ apply: true, orphanBlobDays: 0, limit: 50 });
    assert.match(report, /Deleted/);
    assert.equal(local.get('SELECT 1 AS present FROM artifact_blobs WHERE content_hash = ?', hash), undefined);
  } finally {
    local.close();
  }
});

check('orphan GC reports remaining work and can drain a backlog in batches', () => {
  // A settings-page run used to delete at most one page (20 by default) and never
  // say how many eligible orphans were left. The next click then looked identical,
  // which read as "the button does nothing". `eligible_remaining` makes progress
  // visible, and `drain` is an explicit opt-in to work through the eligible set.
  const { store: local, dir: drainDir } = tempStore('gc-drain');
  try {
    const old = Date.now() - 20 * 86_400_000;
    for (let index = 0; index < 5; index += 1) {
      local.run(
        `INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at)
         VALUES (?, 'orphan body', 11, ?, ?)`,
        `orphan-drain-${index}`,
        old,
        old,
      );
    }
    const count = () => local.get('SELECT COUNT(*) AS n FROM artifact_blobs')?.n ?? 0;

    const one = local.gcBlobs({ apply: true, limit: 1 });
    assert.match(one, /^Deleted 1 orphaned/m, one);
    assert.match(one, /^eligible_remaining=4$/m, one);
    assert.doesNotMatch(one, /^batches=/m, 'a single-page run is not a batched drain');
    assert.equal(count(), 4);

    const preview = local.gcBlobs({ apply: false, limit: 1 });
    assert.match(preview, /^Previewing 1 orphaned/m, preview);
    assert.match(preview, /^eligible_remaining=4$/m, 'a preview must not count its sample as deleted');
    assert.equal(count(), 4, 'a preview deleted an orphan');

    const capped = local.gcBlobs({ apply: true, limit: 1, drain: true, drainMax: 2 });
    assert.match(capped, /^Deleted 2 orphaned/m, capped);
    assert.match(capped, /^batches=2$/m, capped);
    assert.match(capped, /^eligible_remaining=2$/m, capped);
    assert.equal(count(), 2, 'drainMax must stop the loop after two batches');

    const drained = local.gcBlobs({ apply: true, limit: 1, drain: true });
    assert.match(drained, /^Deleted 2 orphaned/m, drained);
    assert.match(drained, /^batches=2$/m, drained);
    assert.match(drained, /^eligible_remaining=0$/m, drained);
    assert.equal(count(), 0, 'drain left eligible orphans behind');

    const empty = local.gcBlobs({ apply: true, limit: 1 });
    assert.match(empty, /^No orphaned artifact blobs/m, empty);
    assert.match(empty, /^eligible_remaining=0$/m, empty);
  } finally {
    local.close();
    fs.rmSync(drainDir, { recursive: true, force: true });
  }
});

await checkAsync('the doctor marks a session whose log is gone, and spans describe without text', async () => {
  const dir = makeTempDir('dsh-lcm-deleted-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-vanished';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'vanished-u-1',
            role: 'user',
            content: [{ type: 'text', text: 'a message in a session whose log will be gone' }],
            source: { kind: 'user' },
          },
        },
      ],
    );

    // `sessions.deleted` had no writer, so retention could never fire. The doctor's
    // reconciliation is that writer: no log directory, no live session. The root has
    // to exist -- an unreadable root says nothing about its sessions, so it must not
    // mark anything.
    const sessionsRoot = path.join(dir, 'sessions');
    fs.mkdirSync(path.join(sessionsRoot, '--some-workspace--'), { recursive: true });
    const report = local.runDoctor({ apply: true, sessionsRoot });
    assert.match(report, /sessions_marked_deleted/);
    assert.equal(local.get('SELECT deleted FROM sessions WHERE session_id = ?', sessionId).deleted, 1);

    // Spans name the shape of a range without loading its text.
    const spans = local.spans(sessionId, { chunks: 2 });
    assert.ok(spans.length >= 1, 'at least one span');
    for (const span of spans) {
      assert.ok(Number.isFinite(span.fromSeq) && Number.isFinite(span.toSeq), 'spans carry a seq range');
      assert.ok(span.sample.length <= 80, 'the sample is a preview, not the message');
      assert.equal('text' in span, false, 'no full text is returned');
    }
  } finally {
    local.close();
  }
});

await checkAsync('a fresh fork can search its parent by default', async () => {
  // `session` is the default scope, so a fork that captured nothing of its own used
  // to be able to find nothing at all -- even though its parent was right there.
  const dir = makeTempDir('dsh-lcm-fork-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const parentId = 'session-smoke-fork-parent';
    const childId = 'session-smoke-fork-child';
    local.capture(
      { ...header, id: parentId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'fork-u-1',
            role: 'user',
            content: [{ type: 'text', text: 'the parent knew about 归档检索 and its limits' }],
            source: { kind: 'user' },
          },
        },
      ],
    );
    // Register the child without capturing anything: this is what a fork looks like
    // before it says its first word.
    local.upsertSession({ ...header, id: childId, parentSession: parentId, createdAt: Date.now() });

    assert.deepEqual(local.resolveScope('session', childId), [childId, parentId]);
    const hits = local.grep({ query: '归档检索', sessionId: childId, allowScan: false });
    assert.ok(hits.length > 0, "the fork finds its parent's archive through the default scope");

    // Once the child has content of its own, the inheritance steps out of the way.
    local.capture(
      { ...header, id: childId, parentSession: parentId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 2000,
          data: {
            id: 'fork-u-2',
            role: 'user',
            content: [{ type: 'text', text: 'the child has its own message now' }],
            source: { kind: 'user' },
          },
        },
      ],
    );
    assert.deepEqual(local.resolveScope('session', childId), [childId]);
  } finally {
    local.close();
  }
});

await checkAsync('a file artifact is stored as a reference, and says so when it goes stale', async () => {
  // A tool that read a file already left that file on disk; copying its body into the
  // archive duplicates megabytes and the copy can only go stale.
  const dir = makeTempDir('dsh-lcm-fileref-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  const file = path.join(dir, 'big.txt');
  const bodyText = `HEADER-REFERENCED ${'x'.repeat(5000)}`;
  fs.writeFileSync(file, bodyText);
  try {
    const sessionId = 'session-smoke-fileref';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'ref-u-1', role: 'user', content: [{ type: 'text', text: 'reading a file' }], source: { kind: 'user' } },
        },
      ],
    );
    local.insertArtifact(sessionId, 'ref-m-1', {
      artifactId: 'ref-art-1',
      blockIndex: 0,
      kind: 'text',
      fieldName: 'text',
      preview: 'HEADER-REFERENCED',
      content: bodyText,
      metadata: { blockType: 'text', sourcePath: file },
    });

    const stored = local.get(
      'SELECT b.content_text AS blob, b.char_count AS chars FROM artifacts a JOIN artifact_blobs b ON b.content_hash = a.content_hash WHERE a.artifact_id = ?',
      'ref-art-1',
    );
    assert.equal(stored.blob, '', 'the body is not copied into the archive');
    assert.equal(stored.chars, 0, 'and nothing is counted against the blob budget');
    assert.match(local.artifact({ artifactId: 'ref-art-1', sessionId }), /HEADER-REFERENCED/);

    fs.rmSync(file, { force: true });
    assert.match(local.artifact({ artifactId: 'ref-art-1', sessionId }), /stale-reference/);
  } finally {
    local.close();
  }
});

await checkAsync('a file reference is verified against the file, and a partial read is a copy', async () => {
  const dir = makeTempDir('dsh-lcm-fileref-verify-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  const file = path.join(dir, 'big.txt');
  const bodyText = `HEADER-VERIFY ${'y'.repeat(5000)}`;
  fs.writeFileSync(file, bodyText);
  try {
    const sessionId = 'session-smoke-fileref-verify';
    local.capture({ ...header, id: sessionId }, [
      { type: 'user/message', seq: 0, time: 1000, data: { id: 'verify-u-1', role: 'user', content: [{ type: 'text', text: 'reading a file' }], source: { kind: 'user' } } },
    ]);
    local.insertArtifact(sessionId, 'verify-m-1', {
      artifactId: 'verify-art-1',
      blockIndex: 0,
      kind: 'text',
      fieldName: 'text',
      preview: 'HEADER-VERIFY',
      content: bodyText,
      metadata: { blockType: 'text', sourcePath: file },
    });
    assert.match(local.artifact({ artifactId: 'verify-art-1', sessionId }), /HEADER-VERIFY/, 'an unchanged file reads as before');

    // The file changed after capture: the reference no longer describes what was archived.
    fs.appendFileSync(file, ' appended-after-capture');
    assert.match(local.artifact({ artifactId: 'verify-art-1', sessionId }), /stale-reference/, 'a changed file is refused, not read');

    // A partial read (`offset`/`limit`) must not become a reference: the model saw a slice.
    local.rememberToolCall({ callId: 'call-partial', name: 'read', arguments: JSON.stringify({ path: file, offset: 10, limit: 100 }) });
    assert.equal(local.toolPathFor({ toolCallId: 'call-partial' }), undefined, 'a sliced read records no file path');
    local.insertArtifact(sessionId, 'partial-m-1', {
      artifactId: 'partial-art-1',
      blockIndex: 0,
      kind: 'text',
      fieldName: 'text',
      preview: 'PARTIAL-CONTENT',
      content: 'PARTIAL-CONTENT '.repeat(100),
      metadata: { blockType: 'text', sourcePath: local.toolPathFor({ toolCallId: 'call-partial' }) },
    });
    const partialBlob = local.get(
      'SELECT b.content_text AS blob FROM artifacts a JOIN artifact_blobs b ON b.content_hash = a.content_hash WHERE a.artifact_id = ?',
      'partial-art-1',
    );
    assert.match(partialBlob.blob, /PARTIAL-CONTENT/, 'the slice is stored as a copy, not pointed at the whole file');

    // A referenced file beyond the size cap is refused, not opened at all.
    // A sparse file keeps the fixture cheap while reporting a 64 MiB+ size.
    const hugeFile = path.join(dir, 'huge.log');
    const hugeFd = fs.openSync(hugeFile, 'w');
    fs.closeSync(hugeFd);
    fs.truncateSync(hugeFile, 64 * 1024 * 1024 + 1024);
    try {
      local.insertArtifact(sessionId, 'huge-m-1', {
        artifactId: 'huge-art-1',
        blockIndex: 0,
        kind: 'text',
        fieldName: 'text',
        preview: 'HUGE-REFERENCE',
        content: 'HUGE-REFERENCE body',
        metadata: { blockType: 'text', sourcePath: hugeFile },
      });
      const huge = local.artifact({ artifactId: 'huge-art-1', sessionId });
      assert.match(huge, /reference-too-large/, 'an oversized referenced file is refused');
      assert.match(huge, /limit 67108864/, 'the refusal names the limit');
    } finally {
      fs.rmSync(hugeFile, { force: true });
    }
  } finally {
    local.close();
  }
});

await checkAsync('an unreadable sessions root marks nothing deleted', async () => {
  // If the root cannot be listed, "absent from the listing" says nothing about the
  // sessions -- so the pass must decline rather than mark everything deleted. The
  // same guard covers a workspace directory that fails to list mid-pass.
  const dir = makeTempDir('dsh-lcm-unreadable-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-unreadable';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'unreadable-u-1', role: 'user', content: [{ type: 'text', text: 'keep me' }], source: { kind: 'user' } },
        },
      ],
    );
    // A regular file where the sessions root belongs: readdirSync throws ENOTDIR.
    const sessionsRoot = path.join(dir, 'sessions-is-a-file');
    fs.writeFileSync(sessionsRoot, 'not a directory');

    local.runDoctor({ apply: true, sessionsRoot });
    assert.equal(
      local.get('SELECT deleted FROM sessions WHERE session_id = ?', sessionId).deleted,
      0,
      'nothing may be marked when the root cannot be read',
    );
  } finally {
    local.close();
  }
});

await checkAsync('a redacted body is never stored as a file reference', async () => {
  // A pointer reads the file, which still holds the original text; taking one for a
  // body that redaction rewrote would silently undo the redaction.
  const dir = makeTempDir('dsh-lcm-redactref-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  const file = path.join(dir, 'secret.txt');
  fs.writeFileSync(file, 'PASSWORD is in this file');
  try {
    const sessionId = 'session-smoke-redactref';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'rr-u-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
        },
      ],
    );
    local.insertArtifact(sessionId, 'rr-m-1', {
      artifactId: 'rr-art-1',
      blockIndex: 0,
      kind: 'text',
      fieldName: 'text',
      preview: 'PASSWORD is',
      content: '[REDACTED] is in this file',
      metadata: { blockType: 'text', sourcePath: file, redacted: true },
    });
    const stored = local.get(
      'SELECT b.content_text AS blob FROM artifacts a JOIN artifact_blobs b ON b.content_hash = a.content_hash WHERE a.artifact_id = ?',
      'rr-art-1',
    );
    assert.ok(stored.blob.length > 0, 'the redacted body is stored, not referenced');
    assert.equal(stored.blob.includes('PASSWORD'), false);
  } finally {
    local.close();
  }
});

await checkAsync('a plain doctor sees a raw-text index row that counts cannot', async () => {
  // The old check compared counts, so a row indexed from raw text was invisible: the
  // count matched, `MATCH` returned nothing, and nothing anywhere said so. Shape
  // sampling is what closes that hole -- and it is also what notices an upgrade that
  // changed the indexing rules while every old row stayed indexed the old way.
  const dir = makeTempDir('dsh-lcm-reindex-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-reindex';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'reindex-u-1',
            role: 'user',
            content: [{ type: 'text', text: '该记录写作 ＡＢＣ１２３' }],
            source: { kind: 'user' },
          },
        },
      ],
    );

    // Simulate an index written by the old code: the same number of rows, indexed
    // from the raw text, so every count still matches while the format is wrong.
    local.db.exec('DELETE FROM message_fts');
    local.run(
      'INSERT INTO message_fts (session_id, message_id, role, created_at, content) VALUES (?, ?, ?, ?, ?)',
      sessionId,
      'reindex-u-1',
      'user',
      1000,
      '该记录写作 ＡＢＣ１２３',
    );
    assert.equal(local.get('SELECT count(*) AS n FROM message_fts').n, 1);
    assert.equal(local.grep({ query: 'abc123', sessionId, allowScan: false }).length, 0);

    // A dry run reports it and changes nothing.
    const preview = local.runDoctor({ apply: false });
    assert.match(preview, /index_shape_drift rows=1 /);
    assert.equal(local.get('SELECT content FROM message_fts LIMIT 1').content, '该记录写作 ＡＢＣ１２３');

    // apply repairs it, and the folded query starts working.
    assert.match(local.runDoctor({ apply: true }), /index_shape_drift rows=1 /);
    assert.equal(local.runDoctor({ apply: false }).includes('index_shape_drift rows=0 '), true);
    assert.ok(local.grep({ query: 'abc123', sessionId, allowScan: false }).length > 0);
  } finally {
    local.close();
  }
});

await checkAsync('--reindex still forces a rebuild nothing else would', async () => {
  // The explicit switch has to keep working on an archive that looks perfectly
  // healthy: that is the only way to replace rows after the *rules* changed.
  const dir = makeTempDir('dsh-lcm-force-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-force';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'force-u-1', role: 'user', content: [{ type: 'text', text: '上下文记忆' }], source: { kind: 'user' } },
        },
      ],
    );
    // Clean archive: nothing to repair, so a plain doctor does nothing.
    assert.equal(local.runDoctor({ apply: true }).includes('fts_rebuilt='), false);
    assert.match(local.runDoctor({ apply: true, reindex: true }), /fts_rebuilt=/);
    // And a dry run says so rather than silently doing nothing.
    assert.match(local.runDoctor({ apply: false, reindex: true }), /reindex=requested/);
  } finally {
    local.close();
  }
});

await checkAsync('each branch row carries its own version and head', async () => {
  // A branch list that only names branches cannot say what is on them; the page
  // shows `name vX.Y.Z hash` so the choice is informed.
  const dir = makeTempDir('dsh-lcm-heads-');
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' }).toString();
  try {
    execFileSync('git', ['init', '--bare', bare], { stdio: 'pipe' });
    execFileSync('git', ['clone', bare, work], { stdio: 'pipe' });
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'x', version: '9.8.7' }, null, 2));
    git('add', '.');
    git('commit', '-m', 'init', '--quiet');
    git('branch', '-M', 'main');
    git('push', 'origin', 'main', '--quiet');

    const heads = await readBranchHeads(work);
    const main = heads.find((entry) => entry.name === 'main');
    assert.equal(main.version, '9.8.7', "the row carries the branch's own version");
    assert.equal(main.sha, git('rev-parse', '--short', 'origin/main').trim(), 'and its head');
    const missing = heads.find((entry) => entry.name === 'dev');
    assert.equal(missing.sha, '', 'a branch that was never pushed has no head');
    assert.equal(missing.version, '', 'and no version');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check('slicing never leaves half a surrogate', () => {
  // Issue #10: a cut between the two halves of a surrogate pair leaves one half in
  // the output. `JSON.stringify` then emits it as `\ud83e`, which is legal JSON but
  // which the API rejects -- taking the whole request body down with it.
  //
  // Not emoji-specific: any character above U+FFFF is two UTF-16 code units, so
  // PUA-Ext A/B hit exactly the same cut. BMP PUA (U+E000) does not -- it is one
  // unit and three UTF-8 bytes, which is why byte length is not the axis here.
  const lone = (text) => {
    const found = [];
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(index + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) found.push(`high@${index}`);
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        const previous = text.charCodeAt(index - 1);
        if (!(previous >= 0xd800 && previous <= 0xdbff)) found.push(`low@${index}`);
      }
    }
    return found;
  };

  const samples = [
    ['emoji', '\u{1f970}'],
    ['PUA-Ext A', '\u{f0000}'],
    ['PUA-Ext B', '\u{100000}'],
    ['BMP PUA', '\u{e000}'],
    ['CJK', '\u4e0a'],
    ['latin', 'a'],
  ];

  for (const [name, character] of samples) {
    for (let position = 0; position <= 24; position += 1) {
      const text = `${'x'.repeat(position)}${character}${'y'.repeat(60)}`;
      const where = `${name} pos=${position}`;
      for (let limit = 1; limit <= 40; limit += 1) {
        assert.deepEqual(lone(truncate(text, limit)), [], `truncate ${where} limit=${limit}`);
        assert.deepEqual(lone(headTail(text, limit + 5)), [], `headTail ${where} limit=${limit + 5}`);
        assert.deepEqual(lone(buildSnippet(text, 'y', limit)), [], `buildSnippet ${where} limit=${limit}`);
      }
    }
  }
});

await checkAsync('a GitHub install pins the commit, not the branch', async () => {
  // Installing `#branch` is why this profile sat on 0.1.1: pnpm resolves the branch
  // once, freezes it in the lockfile, and a second install of the same spec is a
  // no-op. A commit makes the spec itself move.
  const spec = gitHubSpecAt('a487cfd8607b64b63f14cfd0b17acd4b1eca08f0');
  assert.equal(spec, 'github:Pub-Polaris/openseek-lcm#a487cfd8607b64b63f14cfd0b17acd4b1eca08f0');
  assert.equal(sameGitHubSpec(spec, 'a487cfd8607b64b63f14cfd0b17acd4b1eca08f0'), true, 'the pinned spec counts as installed');
  assert.equal(sameGitHubSpec(spec, '0000000000000000000000000000000000000000'), false, 'a different commit does not');
  assert.equal(sameGitHubSpec('github:Pub-Polaris/openseek-lcm#polaris', 'polaris'), true, 'a branch ref still compares as itself');
});

await checkAsync('/lcm quick answers the three post-compaction questions', async () => {
  const quickDir = makeTempDir('dsh-lcm-quick-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: quickDir }, { homeDir: quickDir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-quick';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'quick-u-1', role: 'user', content: [{ type: 'text', text: 'we decided to ship the fix' }], source: { kind: 'user' } },
        },
      ],
    );
    const command = buildLcmCommand({ store: local, ensureCaptured: async () => {} });
    const result = await command.handler({ rawInput: 'quick', agent: { session: { id: sessionId } } });
    assert.equal(result.kind, 'success');
    // The chain is the archive's reading order: counters, then what the session is
    // about, then a search seeded from what the person last said, then the original
    // words behind the best hit.
    assert.match(result.text, /messages\s+\d+ archived/, 'inventory');
    assert.match(result.text, /resume note/, 'resume note');
    assert.match(result.text, /search \(seeded from the last \d+ messages\)/, 'the search step');
    assert.match(result.text, /query: /, 'the seed is shown, so a bad one is visible');
    assert.match(result.text, /deeper: \/lcm expand/, 'where to go next');
    // The seed must be the message a person wrote, never the harness wrapper.
    assert.ok(!/query: Time sampled/.test(result.text), 'harness metadata is not a search seed');
  } finally {
    local.close();
  }
});

check('a maintenance preview never writes, and apply does', () => {
  const dir = makeTempDir('dsh-lcm-maint-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const hash = 'smoke-maintenance-orphan';
    local.run(
      `INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at)
       VALUES (?, 'orphan', 6, ?, NULL)`,
      hash,
      Date.now(),
    );
    const preview = runMaintenance(local, { action: 'gc', apply: false });
    assert.ok(typeof preview === 'string' && preview.length > 0);
    assert.ok(local.get('SELECT 1 AS present FROM artifact_blobs WHERE content_hash = ?', hash), 'preview left the blob alone');

    const applied = runMaintenance(local, { action: 'gc', apply: true, orphanBlobDays: 0 });
    assert.match(applied, /Deleted|No orphaned/);
    assert.equal(local.get('SELECT 1 AS present FROM artifact_blobs WHERE content_hash = ?', hash), undefined);

    assert.match(runMaintenance(local, { action: 'nonsense' }), /Unknown maintenance action/);
  } finally {
    local.close();
  }
});

check('the archive bounds its WAL instead of keeping the high-water mark', () => {
  // A checkpoint resets the write position but leaves the file at its high-water
  // mark, so one big rebuild left a 414 MB WAL beside a 392 MB database and every
  // start paid to scan it. `journal_size_limit` is what makes it shrink.
  const dir = makeTempDir('dsh-lcm-wal-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    assert.equal(local.get('PRAGMA journal_size_limit').journal_size_limit, 67108864);
    assert.equal(local.get('PRAGMA journal_mode').journal_mode, 'wal');
  } finally {
    local.close();
  }
});

check('recent messages come back oldest-first, newest last', () => {
  const dir = makeTempDir('dsh-lcm-recent-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-recent';
    local.capture(
      { ...header, id: sessionId },
      [1, 2, 3].map((n) => ({
        type: 'user/message',
        seq: n - 1,
        time: 1000 * n,
        data: {
          id: `recent-u-${n}`,
          role: 'user',
          content: [{ type: 'text', text: `message ${n}` }],
          source: { kind: 'user' },
        },
      })),
    );
    const rows = local.recentMessages(sessionId, 3);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.text), ['message 1', 'message 2', 'message 3'], 'oldest first');
  } finally {
    local.close();
  }
});

await checkAsync('a directory without .git is reported, not mined for git errors', async () => {
  // The plugin used to infer its checkout from its own install directory. An npm
  // install has no `.git`, so every git call failed and the page showed raw git
  // output as if it were a fact about the branch.
  const empty = makeTempDir('dsh-lcm-norepo-');
  try {
    assert.equal(looksLikeRepo(empty), false);
    assert.equal(looksLikeRepo(path.join(empty, 'missing')), false);
    assert.equal(looksLikeRepo(undefined), false);

    const installable = await checkInstallable('dev', { repoDir: empty });
    assert.equal(installable.ok, false);
    assert.match(installable.reason, /no-checkout/);
    assert.match(installable.reason, /source\.repoDir/);

    const source = await readSource(empty);
    assert.equal(source.ok, false);
    assert.match(source.reason, /not a git repository/);
    assert.equal(source.reason.includes('fatal:'), false, 'no raw git output escapes');

    const heads = await readBranchHeads(empty);
    assert.equal(heads.length > 0, true, 'the branch list still renders');
    assert.equal(heads.every((entry) => entry.sha === '' && entry.version === ''), true);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

check('the index classes follow the runtime, not a table', () => {
  // The old table stopped at CJK Extension B, so 32,223 assigned Han characters
  // never became a run at all; Greek and Cyrillic prose matched no class and was
  // dropped wholesale. Both are decided by the runtime now.
  for (const cp of [0x2a700, 0x2b820, 0x30000, 0x323b0]) {
    const character = String.fromCodePoint(cp);
    assert.ok(runsOf(character).length > 0, `U+${cp.toString(16)} must produce a run`);
    assert.ok(explodeForIndex(character).length > 0, `U+${cp.toString(16)} must be indexed`);
  }
  assert.deepEqual(runsOf('Привет'), ['привет'], 'Cyrillic is indexed as a wide run');
  assert.deepEqual(runsOf('Ελληνικά'), ['ελληνικά'], 'Greek is indexed as a wide run');
  // A wide run may continue into ASCII, which is what makes a mixed phrase work.
  assert.deepEqual(runsOf('第3章'), ['第3章']);
  // Private use is not a letter: font icons stay out of the index on purpose.
  assert.deepEqual(runsOf('\uE000'), []);
  // Symbols keep their ASCII stand-in, because `unicode61` would drop them.
  assert.equal(explodeForIndex('😀'), 'sym1f600');
});

await checkAsync('the doctor samples rather than scans, and says how many it read', async () => {
  // The honest check is a full comparison; the affordable one is a sample. The
  // reported `sampled=` is what proves it stayed a sample.
  const dir = makeTempDir('dsh-lcm-sampled-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-sampled';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'sampled-u-1', role: 'user', content: [{ type: 'text', text: '抽样上限' }], source: { kind: 'user' } },
        },
      ],
    );
    const report = local.runDoctor({ apply: false });
    const shape = report.match(/index_shape_drift rows=\d+ sampled=(\d+)/);
    const text = report.match(/index_unknown_characters text=\d+ sampled=(\d+)/);
    assert.ok(shape, 'the shape detector reports a sample size');
    assert.ok(text, 'the coverage detector reports a sample size');
    assert.ok(Number(shape[1]) <= 200, `shape sample ${shape[1]} must stay <= 200`);
    assert.ok(Number(text[1]) <= 2000, `text sample ${text[1]} must stay <= 2000`);
  } finally {
    local.close();
  }
});

await checkAsync('characters newer than the runtime are counted, not guessed', async () => {
  // Anything this ICU can classify is indexed now, so the only text that can still
  // fall through is text newer than the runtime's Unicode data -- `\p{Cn}`.
  const dir = makeTempDir('dsh-lcm-unknown-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-unknown';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'unknown-u-1',
            role: 'user',
            content: [{ type: 'text', text: 'ahead of the runtime: \u{3BD61} and 汉字' }],
            source: { kind: 'user' },
          },
        },
      ],
    );
    const report = local.runDoctor({ apply: false });
    assert.match(report, /index_unknown_characters text=[1-9]\d*/, 'an unassigned code point is counted');
    assert.match(report, /index_unknown_characters text=\d+ sampled=\d+/, 'and the sample size is reported');
  } finally {
    local.close();
  }
});

await checkAsync('doctor can actually repair a stale summary state', async () => {
  // The restate used to bind one parameter for a statement with two placeholders, and
  // node:sqlite fills the missing one with NULL instead of failing -- so the update
  // matched no rows, `changes` stayed 0, and `summary_state_stale` was reported on
  // every run and repaired on none.
  const dir = makeTempDir('dsh-lcm-state-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-state';
    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: { id: 'state-u-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
        },
      ],
    );
    // A deliberately wrong count, the shape a tombstone leaves behind.
    local.run(
      'INSERT INTO summary_state (session_id, archived_count, updated_at) VALUES (?, 999, ?) ON CONFLICT(session_id) DO UPDATE SET archived_count = 999',
      sessionId,
      Date.now(),
    );
    assert.match(local.runDoctor({ apply: false }), /summary_state_stale count=1/);

    const applied = local.runDoctor({ apply: true });
    assert.match(applied, /summary_state_restated=1/, 'the repair has to report a real change');
    assert.equal(local.runDoctor({ apply: false }).includes('summary_state_stale'), false);
  } finally {
    local.close();
  }
});

check('a session with no messages is reported without holding findings open', () => {
  // There is no repair for a lost capture -- inventing a message would be worse than
  // the gap -- so counting it as a finding would keep `findings` above zero forever.
  // It is an informational line instead.
  // The doctor moved to its own module; the assertion is about where the line lives,
  // so it follows the code rather than pinning a file name.
  const source = fs.readFileSync(new URL('../lib/maintenance/doctor.js', import.meta.url), 'utf8');
  assert.equal(/findings\.push\(`session_without_messages/.test(source), false, 'no longer a finding');
  assert.equal(/sessions_without_messages=\$\{sessionsWithoutMessages\}/.test(source), true, 'still reported');
});

check('a UNC storeDir is refused before the archive is opened', () => {
  // SQLite's locking is unreliable on SMB/NFS and the documented outcome is a
  // corrupted database, so the one rule we can state exactly is: no UNC paths. It
  // throws rather than falling back -- a silent fallback would keep writing to the
  // archive the user thought they had moved.
  assert.throws(() => resolveConfig({ storeDir: '\\\\nas\\share\\lcm' }, { homeDir: dir }), /UNC path/);
  assert.throws(() => resolveConfig({ storeDir: '//nas/share/lcm' }, { homeDir: dir }), /UNC path/);
  assert.equal(assertLocalStoreDir('G:/DSH/lcm-archive'), 'G:/DSH/lcm-archive');
  assert.equal(resolveConfig({ storeDir: 'G:/DSH/lcm-archive' }, { homeDir: dir }).storeDir, 'G:/DSH/lcm-archive');
  assert.equal(
    resolveConfig({}, { homeDir: 'C:/tmp/h' }).storeDir,
    path.join('C:/tmp/h', 'storages', 'dsh-plugin-lcm'),
    'the default path is unaffected',
  );
});

check('an injection is counted, and a follow-up tool call is what makes it a hit', () => {
  // The pointer says where the removed span went; the open question is whether the
  // model goes and looks. That is measurable only if the injection leaves a row
  // behind -- this locks both halves: an injection with no follow-up is a miss, and
  // an `lcm_*` call within the window turns it into a hit.
  const injDir = makeTempDir('dsh-lcm-injection-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: injDir }, { homeDir: injDir }), logger });
  local.init();
  try {
    const sessionId = 'session-smoke-injection';
    local.recordInjection(sessionId, { seq: 0, chars: 140, pointer: true, backfill: 6, note: true });

    const before = local.injectionStats();
    assert.equal(before.injections, 1, 'the injection is recorded');
    assert.equal(before.followed, 0, 'no tool call yet, so no hit');

    local.capture(
      { ...header, id: sessionId },
      [
        {
          type: 'assistant/message',
          seq: 1,
          time: 1000,
          data: {
            // `assistant/message` wraps its payload in `data.message`; a bare
            // `data` is skipped by `messageOfEvent` and the row never lands.
            message: {
              id: 'inj-a-1',
              role: 'assistant',
              // The name lives in the block, not in a side field: that is where the
              // archive reads a call from, and copying it anywhere else would test a
              // shape the runtime never produces.
              content: [
                { type: 'text', text: 'looking that up' },
                { type: 'tool-call', id: 'c1', name: 'lcm_expand', arguments: '{}' },
              ],
              source: { kind: 'model' },
            },
          },
        },
      ],
    );

    const after = local.injectionStats();
    assert.equal(after.injections, 1);
    assert.equal(after.followed, 1, 'the lcm_expand call lands inside the window');
    assert.equal(after.hitRate, 1);
    assert.equal(after.byTool.lcm_expand, 1, 'the tool name is attributed');
  } finally {
    local.close?.();
  }
});

check('a term that only exists inside an artifact body is still findable', () => {
  // 28% of the live archive has its body externalized: `messages.text` keeps a
  // 220-char preview plus a placeholder, and `artifact_fts` indexes the preview
  // only. A term past the preview therefore exists nowhere the indexed paths can
  // see it, which is what the direct blob scan is for.
  const body = '开头'.repeat(300) + ' ZEBRAFISHTOKEN ' + '结尾'.repeat(300);
  const build = (fallback) => {
    const dir = makeTempDir(`dsh-lcm-body-${fallback}-`);
    const local = new LcmStore({
      config: resolveConfig({ storeDir: dir, search: { artifactFallback: fallback } }, { homeDir: dir }),
      logger,
    });
    local.init();
    local.capture(
      { ...header, id: 'session-smoke-body' },
      [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'body-u1',
            role: 'user',
            content: [{ type: 'text', text: body }],
            source: { kind: 'user' },
          },
        },
      ],
    );
    return local;
  };

  const auto = build('auto');
  try {
    const stored = auto.get("SELECT text FROM messages WHERE message_id = 'body-u1'");
    assert.ok(!String(stored?.text).includes('ZEBRAFISHTOKEN'), 'the token is past the preview, so the row cannot hold it');

    const found = auto.grep({ query: 'ZEBRAFISHTOKEN', sessionId: 'session-smoke-body', scope: 'session', limit: 5 });
    assert.equal(Array.isArray(found), true, 'grep returns results, not an advisory string');
    assert.equal(found.length, 1, 'exactly the owning message');
    assert.equal(found[0].id, 'body-u1', 'the hit points at the message, not the artifact');
    assert.equal(found[0].via, 'artifact-body', 'the caller can see this came from a body');
    assert.equal(found[0].artifactID, 'body-u1:0', 'and can fetch that artifact');

    // `_` is a single-character wildcard in LIKE, and it is also a legal character
    // in the index's Latin runs (`pure_fully_terminal`). An unescaped underscore
    // would make `ALPHA_BETA` match `ALPHAxBETA` too, so this locks the escape.
    const dir = makeTempDir('dsh-lcm-underscore-');
    const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
    local.init();
    try {
      const filler = (marker) => '开头'.repeat(300) + ' ' + marker + ' ' + '结尾'.repeat(300);
      local.capture({ ...header, id: 'session-smoke-underscore' }, [
        {
          type: 'user/message',
          seq: 0,
          time: 1000,
          data: {
            id: 'under-1',
            role: 'user',
            content: [{ type: 'text', text: filler('ALPHA_BETA') }],
            source: { kind: 'user' },
          },
        },
        {
          type: 'user/message',
          seq: 1,
          time: 2000,
          data: {
            id: 'under-2',
            role: 'user',
            content: [{ type: 'text', text: filler('ALPHAxBETA') }],
            source: { kind: 'user' },
          },
        },
      ]);
      const exact = local.grep({ query: 'ALPHA_BETA', sessionId: 'session-smoke-underscore', scope: 'session', limit: 5 });
      const ids = exact.map((row) => row.id);
      assert.ok(ids.includes('under-1'), 'the literal underscore term is found');
      assert.ok(!ids.includes('under-2'), 'the wildcard look-alike is not');
    } finally {
      local.close?.();
    }
  } finally {
    auto.close?.();
  }

  const off = build('off');
  try {
    const found = off.grep({ query: 'ZEBRAFISHTOKEN', sessionId: 'session-smoke-body', scope: 'session', limit: 5 });
    assert.equal(Array.isArray(found), true);
    assert.equal(found.length, 0, 'off must not scan bodies');
  } finally {
    off.close?.();
  }
});

check('quantised vectors keep direction, and identity ignores the model name', () => {
  // The summary tree will store 14.8k vectors. Float32 would be 43 MB, int8 is
  // 11 MB, so the arithmetic has to survive quantisation -- and the identity of a
  // vector set must not depend on a name the endpoint merely echoes back.
  const original = [0.5, -0.25, 0.125, 0.9];
  const packed = packVector(original);
  const restored = unpackVector(packed);
  const worst = Math.max(...original.map((value, index) => Math.abs(value - restored[index])));
  assert.ok(worst < 0.01, `quantisation error stays under 1% of the range (got ${worst})`);
  assert.ok(Math.abs(cosine(original, original) - 1) < 1e-6, 'a vector is parallel to itself');
  assert.ok(Math.abs(cosine(original, original) - cosineStored(original, packed)) < 1e-3, 'stored cosine agrees');
  assert.equal(cosine([0, 0, 0, 0], original), 0, 'a zero vector has no direction');
  assert.equal(cosineStored(original, packVector([0, 0, 0, 0])), 0, 'so does a stored zero vector');

  const other = [0.9, 0.1, -0.2, 0.3];
  assert.equal(
    fingerprintOf({ model: 'a', dim: 4, canaryVector: original }),
    fingerprintOf({ model: 'b', dim: 4, canaryVector: original }),
    'the echoed model name is not identity',
  );
  assert.notEqual(
    fingerprintOf({ dim: 4, canaryVector: original }),
    fingerprintOf({ dim: 4, canaryVector: other }),
    'different output means a different fingerprint',
  );
});

check('semantic hits are appended to lexical ones, never substituted for them', async () => {
  // The point of the whole vector layer: a paraphrase that matches no words must
  // still return something, and a query that does match words must not lose them.
  const dir = makeTempDir('dsh-lcm-semantic-');
  const local = new LcmStore({
    config: resolveConfig({ storeDir: dir, embeddings: { enabled: true, minSimilarity: 0.2 } }, { homeDir: dir }),
    logger,
  });
  local.init();
  try {
    const events = [];
    for (let index = 0; index < 24; index += 1) {
      events.push({
        type: 'user/message',
        seq: index * 2,
        time: 1000 + index,
        data: {
          id: `sem-u${index}`,
          role: 'user',
          content: [{ type: 'text', text: index === 5 ? '内存爆掉那次是怎么修的' : `普通消息 ${index}` }],
          source: { kind: 'user' },
        },
      });
      events.push({
        type: 'assistant/message',
        seq: index * 2 + 1,
        time: 1001 + index,
        data: {
          message: {
            id: `sem-a${index}`,
            role: 'assistant',
            content: [{ type: 'text', text: `回复 ${index}` }],
            source: { kind: 'model' },
          },
        },
      });
    }
    local.capture({ ...header, id: 'session-semantic' }, events);
    local.buildSummaries('session-semantic');
    const nodes = local.all('SELECT node_id, session_id, summary_text FROM summary_nodes');
    assert.ok(nodes.length > 0, 'the tree was built');

    // A stand-in embedder: direction depends only on whether the text talks about
    // the incident, which is exactly what a real model would capture here.
    const embed = (text) => {
      const vector = new Float32Array(8);
      if (/内存|爆|修/.test(text)) {
        vector[0] = 1;
        vector[1] = 0.5;
      } else {
        vector[5] = 1;
      }
      return vector;
    };
    const fingerprint = fingerprintOf({ dim: 8, canaryVector: embed('canary') });
    local.upsertNodeVectors(
      nodes.map((node) => ({ nodeId: node.node_id, sessionId: node.session_id, ...packVector(embed(String(node.summary_text))) })),
      fingerprint,
    );
    const stats = local.vectorStats();
    assert.equal(stats.rows, nodes.length, 'one vector per node');

    const queryVec = embed('服务器内存爆了怎么办');
    const semantic = { queryVec, fingerprint, limit: 5, minSimilarity: 0.2 };

    // No lexical overlap at all: only the semantic path can answer.
    const paraphrase = local.grep({ query: 'zzz-nothing-matches-this', sessionId: 'session-semantic', scope: 'session', limit: 5, semantic });
    assert.ok(Array.isArray(paraphrase), 'grep answers with results, not an advisory');
    assert.ok(paraphrase.length > 0, 'a paraphrase with zero lexical hits still returns nodes');
    assert.equal(paraphrase[0].via, 'semantic', 'and says where it came from');

    // A literal query must keep its own result even with semantic enabled.
    const literal = local.grep({ query: '普通消息', sessionId: 'session-semantic', scope: 'session', limit: 5, semantic });
    assert.ok(Array.isArray(literal));
    assert.ok(
      literal.some((row) => row.via !== 'semantic'),
      'lexical hits survive the merge',
    );
  } finally {
    local.close?.();
  }
});

check('a result says where its text came from, and never invents a confidence', async () => {
  // The distinction that matters: a summary is not a quotation. If the model cannot
  // tell them apart it cites a paraphrase as if someone had said it.
  assert.equal(provenanceOf('message'), 'verbatim', 'an archived row is the original');
  assert.equal(provenanceOf('artifact-body'), 'verbatim', 'the matched body text is the original too');
  assert.equal(provenanceOf('summary'), 'derived', 'a summary is a derivative');
  assert.equal(provenanceOf('summary-semantic'), 'derived', 'a vector neighbour is still a summary');
  assert.equal(provenanceOf('artifact'), 'preview', 'only the preview is indexed');
  assert.equal(provenanceOf('kind-invented-later'), 'unknown', 'an unknown kind must not claim to be an original');

  assert.equal(confidenceFor(450, []), undefined, 'no buckets means no invented number');
  assert.equal(confidenceFor(450, [{ min: 0, label: 'low' }, { min: 400, label: 'high' }]), 'high');
  assert.equal(confidenceFor(120, [{ min: 0, label: 'low' }, { min: 400, label: 'high' }]), 'low');

  const dir = makeTempDir('dsh-lcm-prov-');
  const plain = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  plain.init();
  try {
    const sessionId = 'session-provenance';
    const events = [];
    for (let index = 0; index < 24; index += 1) {
      events.push({
        type: 'user/message',
        seq: index * 2,
        time: 1000 + index,
        data: {
          id: `prov-u${index}`,
          role: 'user',
          content: [{ type: 'text', text: index === 3 ? 'ZEBRAFISHMARKER 的处理方式' : `普通消息 ${index}` }],
          source: { kind: 'user' },
        },
      });
      events.push({
        type: 'assistant/message',
        seq: index * 2 + 1,
        time: 1001 + index,
        data: {
          message: {
            id: `prov-a${index}`,
            role: 'assistant',
            content: [{ type: 'text', text: `回复 ${index}` }],
            source: { kind: 'model' },
          },
        },
      });
    }
    plain.capture({ ...header, id: sessionId }, events);
    plain.buildSummaries(sessionId);

    const hits = plain.grep({ query: 'ZEBRAFISHMARKER', sessionId, scope: 'session', limit: 5 });
    assert.ok(Array.isArray(hits) && hits.length > 0, 'the marker is findable');
    assert.ok(hits.some((hit) => hit.provenance === 'verbatim'), 'the message itself is returned as an original');
    assert.ok(
      hits.every((hit) => ['verbatim', 'derived'].includes(hit.provenance)),
      'every hit carries a known provenance',
    );
    assert.ok(hits.every((hit) => !('confidence' in hit)), 'unconfigured buckets add no confidence field');
  } finally {
    plain.close?.();
  }

  // And when the caller has measured their own buckets, the label appears.
  const bucketed = new LcmStore({
    config: resolveConfig({ storeDir: dir, search: { confidenceBuckets: [{ min: 0, label: 'any' }] } }, { homeDir: dir }),
    logger,
  });
  bucketed.init();
  try {
    const hits = bucketed.grep({ query: 'ZEBRAFISHMARKER', sessionId: 'session-provenance', scope: 'session', limit: 3 });
    assert.ok(Array.isArray(hits) && hits.length > 0);
    assert.ok(hits.every((hit) => hit.confidence === 'any'), 'a configured bucket labels every hit above its floor');
  } finally {
    bucketed.close?.();
  }
});

await checkAsync('maintenance runs off the event loop and returns the same text', async () => {
  // compact runs VACUUM; on the host's event loop it froze the UI for its duration.
  // The worker must answer with the same text a direct call returns.
  const dir = makeTempDir('dsh-lcm-offthread-');
  const config = resolveConfig({ storeDir: dir }, { homeDir: dir });
  const seed = new LcmStore({ config, logger });
  seed.init();
  const old = Date.now() - 20 * 86_400_000;
  for (let index = 0; index < 3; index += 1) {
    seed.run(
      `INSERT INTO artifact_blobs (content_hash, content_text, char_count, created_at, orphaned_at)
       VALUES (?, 'orphan body', 11, ?, ?)`,
      `offthread-orphan-${index}`,
      old,
      old,
    );
  }
  seed.close?.();
  const result = await runMaintenanceOffThread({ config, action: 'doctor', apply: false });
  assert.equal(result.ok, true, result.reason);
  assert.match(result.text, /nothing to check|sessions=/, 'the worker returns the doctor report');
  const compact = await runMaintenanceOffThread({ config, action: 'compact', apply: false });
  assert.equal(compact.ok, true, compact.reason);
  // Both `limit` and `drain` must survive the explicit options allowlist in the
  // worker bridge; dropping either made the settings page's new controls inert.
  const preview = await runMaintenanceOffThread({
    config, action: 'gc', apply: false, limit: 2, drain: true,
  });
  assert.equal(preview.ok, true, preview.reason);
  assert.match(preview.text, /^Previewing 2 orphaned/m, preview.text);
  assert.match(preview.text, /^eligible_remaining=3$/m, preview.text);
  const drained = await runMaintenanceOffThread({
    config, action: 'gc', apply: true, limit: 1, drain: true,
  });
  assert.equal(drained.ok, true, drained.reason);
  assert.match(drained.text, /^Deleted 3 orphaned/m, drained.text);
  assert.match(drained.text, /^batches=3$/m, drained.text);
  assert.match(drained.text, /^eligible_remaining=0$/m, drained.text);
});

await checkAsync('the index rule version is tracked apart from the schema', async () => {
  const dir = makeTempDir('dsh-lcm-indexver-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    assert.equal(String(readMeta(local.db, 'search_index_version')), String(INDEX_VERSION), 'init stamps the rules version');
    writeMeta(local.db, 'search_index_version', 'an-older-rule-set');
    assert.equal(local.searchIndexNeeded(), true, 'a marker from older rules asks for a rebuild');
  } finally {
    local.close();
  }
});

await checkAsync('a scoped retention prune only touches its own session tree', async () => {
  const dir = makeTempDir('dsh-lcm-retention-scope-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const user = (id) => ({ type: 'user/message', seq: 0, time: 1000, data: { id, role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } });
    local.capture({ ...header, id: 'session-a-root' }, [user('rs-u1')]);
    local.capture({ ...header, id: 'session-a-child', parentSession: 'session-a-root' }, [user('rs-u2')]);
    local.capture({ ...header, id: 'session-b-root' }, [user('rs-u3')]);
    const ownTree = local.resolveScope('root', 'session-a-child');
    assert.deepEqual(ownTree.sort(), ['session-a-child', 'session-a-root'], 'root scope is the calling tree');

    // -1 day puts the cutoff in the future: every row qualifies regardless of ms timing.
    const scoped = local.retentionPrune({ apply: true, staleSessionDays: -1, scopeSessionIds: ownTree });
    assert.match(scoped, /scoped_sessions=2/);
    assert.equal(local.get('SELECT 1 AS x FROM sessions WHERE session_id = ?', 'session-a-root'), undefined, 'the caller tree is pruned');
    assert.ok(local.get('SELECT 1 AS x FROM sessions WHERE session_id = ?', 'session-b-root'), 'another tree survives a scoped prune');

    // Without the list it is the operator path and still covers the archive.
    const wide = local.retentionPrune({ apply: true, staleSessionDays: -1 });
    assert.equal(local.get('SELECT 1 AS x FROM sessions WHERE session_id = ?', 'session-b-root'), undefined, 'the operator path is archive-wide');
    assert.ok(wide.includes('pruned_sessions='));
  } finally {
    local.close();
  }
});

check('a stale session id in the FTS shadow table cannot hide a hit', () => {
  // The FTS tables carry session_id as UNINDEXED metadata. When that copy drifts
  // from the base row (move, import, older bug), filtering by it makes a message
  // invisible in the very session it belongs to. The base table's column is the truth.
  const dir = makeTempDir('dsh-lcm-fts-session-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-fts-owner';
    local.capture({ ...header, id: sessionId }, [
      { type: 'user/message', seq: 0, time: 1000, data: { id: 'fts-u-1', role: 'user', content: [{ type: 'text', text: 'FTSOWNERMARKER text' }], source: { kind: 'user' } } },
    ]);
    local.run("UPDATE message_fts SET session_id = 'session-drifted' WHERE message_id = 'fts-u-1'");
    const hits = local.grep({ query: 'FTSOWNERMARKER', sessionId, scope: 'session', limit: 5 });
    assert.ok(Array.isArray(hits) && hits.length > 0, 'the row is still found through its owner row');
  } finally {
    local.close();
  }
});

function flatConfigKeys(value, prefix = '') {
  const keys = [];
  for (const [key, child] of Object.entries(value)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) keys.push(...flatConfigKeys(child, full));
    else keys.push(full);
  }
  return keys;
}

check('docs/config.md documents every DEFAULT_CONFIG key by its full path', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const doc = fs.readFileSync(path.join(repoRoot, 'docs', 'config.md'), 'utf8');
  const missing = flatConfigKeys(DEFAULT_CONFIG).filter((key) => !doc.includes(`\`${key}\``));
  assert.deepEqual(missing, [], `docs/config.md is missing: ${missing.join(', ')}`);
});

check('relative links in the shipped docs resolve', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const docsDir = path.join(repoRoot, 'docs');
  const files = [
    path.join(repoRoot, 'ROADMAP.md'),
    ...fs.readdirSync(repoRoot).filter((name) => /^README.*\.md$/i.test(name)).map((name) => path.join(repoRoot, name)),
    ...fs.readdirSync(docsDir).filter((name) => name.endsWith('.md')).map((name) => path.join(docsDir, name)),
  ];
  const dead = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (!target || /^(https?:|mailto:|#)/i.test(target)) continue;
      const clean = target.split('#')[0];
      if (!clean) continue;
      const resolved = path.resolve(path.dirname(file), decodeURIComponent(clean));
      if (!fs.existsSync(resolved)) dead.push(`${path.relative(repoRoot, file)} -> ${clean}`);
    }
  }
  assert.deepEqual(dead, [], `dead relative links:\n${dead.join('\n')}`);
});

await checkAsync('relocate-archive copies a consistent archive and switches the overlay', async () => {
  const dir = makeTempDir('dsh-lcm-relocate-');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  const config = path.join(dir, 'cordis.patch.yml');
  fs.mkdirSync(from, { recursive: true });
  const local = new LcmStore({ config: resolveConfig({ storeDir: from }, { homeDir: dir }), logger });
  local.init();
  local.capture({ ...header, id: 'session-relocate' }, [
    {
      type: 'user/message',
      seq: 1,
      time: 1000,
      data: { id: 'rel-u1', role: 'user', content: [{ type: 'text', text: 'RELOCATEMARKER body' }], source: { kind: 'user' } },
    },
  ]);
  const sourceCounts = {};
  for (const table of ['sessions', 'messages', 'summary_nodes', 'artifacts', 'artifact_blobs', 'events']) {
    sourceCounts[table] = local.get(`SELECT COUNT(*) AS n FROM ${table}`).n;
  }
  local.close();
  assert.ok(fs.statSync(path.join(from, 'lcm.db')).size > 0);
  assert.ok(!(fs.existsSync(path.join(from, 'lcm.db-wal')) && fs.statSync(path.join(from, 'lcm.db-wal')).size > 0), 'closed source has no non-empty WAL');

  fs.writeFileSync(
    config,
    ['- id: lcm', '  name: openseek-lcm', '  config:', "    storeDir: 'G:/old/place'", '    source:', '      allowModeSwitch: true', '- id: other', '  name: other-plugin', ''].join('\n'),
    'utf8',
  );
  const before = fs.readFileSync(config, 'utf8');
  assert.equal(readOverlayStoreDir(before), 'G:/old/place');

  const dry = await relocateArchive({ from, to, config, apply: false });
  assert.equal(dry.dryRun, true);
  assert.equal(fs.existsSync(path.join(to, 'lcm.db')), false, 'a dry run creates nothing');
  assert.equal(fs.readFileSync(config, 'utf8'), before, 'a dry run does not touch the overlay');

  const logs = [];
  const result = await relocateArchive({ from, to, config, apply: true, log: (line) => logs.push(line) });
  assert.equal(result.ok, true);
  assert.equal(result.db, path.join(to, 'lcm.db'));
  for (const [table, count] of Object.entries(sourceCounts)) {
    assert.equal(result.counts[table], count, `row count survives for ${table}`);
  }
  assert.ok(fs.existsSync(path.join(from, 'lcm.db')), 'the source database is kept as rollback');

  const copy = new DatabaseSync(path.join(to, 'lcm.db'), { readOnly: true });
  try {
    const check = copy.prepare('PRAGMA integrity_check').get();
    assert.equal(Object.values(check)[0], 'ok');
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM messages').get().n, sourceCounts.messages);
  } finally {
    copy.close();
  }

  const after = fs.readFileSync(config, 'utf8');
  assert.equal(after.charCodeAt(0) === 0xfeff, false, 'overlay stays BOM-free');
  assert.equal(after.includes('\r'), false, 'overlay keeps LF line endings');
  assert.ok(after.includes(`storeDir: '${to.replace(/\\/g, '/')}'`), 'lcm storeDir points at the copy');
  assert.ok(after.includes('- id: other\n  name: other-plugin'), 'other rows are untouched');
  assert.equal(readOverlayStoreDir(after), to.replace(/\\/g, '/'));
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('cordis.patch.yml.bak-relocate-')), 'the overlay was backed up first');

  // Refusals: UNC destination, same directory, existing target, non-empty WAL offline.
  await assert.rejects(() => relocateArchive({ from, to: '//server/share/lcm' }), /local path|UNC/);
  await assert.rejects(() => relocateArchive({ from, to: from }), /same directory/);
  await assert.rejects(() => relocateArchive({ from, to }), /already has lcm\.db/);
  fs.writeFileSync(path.join(from, 'lcm.db-wal'), 'unflushed');
  await assert.rejects(() => relocateArchive({ from, to: path.join(dir, 'to2'), apply: true }), /non-empty lcm\.db-wal/);
  fs.rmSync(path.join(from, 'lcm.db-wal'), { force: true });
});

check('overlay rewriting handles missing storeDir, missing config and bad shapes', () => {
  const replaced = rewriteOverlayStoreDir(
    "- id: lcm\n  name: openseek-lcm\n  config:\n    storeDir: '/old'\n    source:\n      allowModeSwitch: true\n- id: other\n",
    'E:\\new\\dir',
  );
  assert.equal(replaced.replaced, true);
  assert.ok(replaced.text.includes("    storeDir: 'E:/new/dir'\n    source:\n      allowModeSwitch: true\n"), 'nested keys stay intact');

  const inserted = rewriteOverlayStoreDir(
    '- id: lcm\n  name: openseek-lcm\n  config:\n    source:\n      allowModeSwitch: true\n',
    'E:\\new\\dir',
  );
  assert.equal(inserted.replaced, false);
  assert.ok(inserted.text.includes("  config:\n    storeDir: 'E:/new/dir'\n    source:"), 'storeDir joins the existing config block');

  const noConfig = rewriteOverlayStoreDir('- id: lcm\n  name: openseek-lcm\n', 'E:\\x');
  assert.ok(noConfig.text.includes("  config:\n    storeDir: 'E:/x'\n"), 'a missing config block is created');

  assert.throws(() => rewriteOverlayStoreDir('- id: other\n  name: x\n', 'E:\\x'), /no `- id: lcm` row/);
  assert.throws(() => rewriteOverlayStoreDir('\uFEFF- id: lcm\n', 'E:\\x'), /BOM/);
});

check('archive connections share the tuned pragma policy', () => {
  const dir = makeTempDir('dsh-lcm-pragma-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const pragma = (name) => Object.values(local.get(`PRAGMA ${name}`))[0];
    assert.equal(pragma('journal_mode'), 'wal');
    assert.equal(pragma('synchronous'), 1, 'NORMAL');
    assert.equal(pragma('foreign_keys'), 1);
    assert.equal(pragma('busy_timeout'), 15000);
    assert.equal(pragma('temp_store'), 2, 'MEMORY');
    assert.equal(pragma('cache_size'), -65536);
    assert.equal(pragma('mmap_size'), 268435456);
  } finally {
    local.close();
  }
});

await checkAsync('the maintenance gate allows one action at a time and releases on failure', async () => {
  let release;
  let active = 0;
  let maxActive = 0;
  const transitions = [];
  const gate = createMaintenanceGate(async (input) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (input.action === 'slow') await new Promise((resolve) => { release = resolve; });
    active -= 1;
    return { ok: true, text: input.action };
  });
  gate.onChange((action) => transitions.push(action));
  const first = gate.run({ action: 'slow', apply: false });
  assert.equal(gate.isBusy(), true);
  assert.equal(gate.current(), 'slow');
  const second = await gate.run({ action: 'other', apply: false });
  assert.equal(second.ok, false);
  assert.equal(second.busy, true);
  assert.match(second.reason, /maintenance already running: slow/);
  assert.equal(gate.isBusy(), true);
  release();
  assert.deepEqual(await first, { ok: true, text: 'slow' });
  assert.equal(gate.isBusy(), false);
  assert.equal(maxActive, 1, 'the second call never reached the runner');
  assert.deepEqual(transitions, ['slow', null]);

  const failing = createMaintenanceGate(async () => { throw new Error('boom'); });
  const failed = await failing.run({ action: 'x' });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /boom/);
  assert.equal(failing.isBusy(), false, 'a throwing runner still releases the gate');
});

await checkAsync('capture defers while maintenance runs and keeps every event', async () => {
  let paused = false;
  const captured = [];
  const stub = {
    ready: true,
    capture(_header, events) {
      captured.push(events.map((event) => event.seq));
      return { captured: 0 };
    },
  };
  const loop = createCaptureLoop({ ctx: {}, store: stub, logger: {}, noteFailure: () => {}, isPaused: () => paused });
  loop.absorb({ id: 'session-pause', header: { id: 'session-pause' } }, { type: 'user/message', seq: 1, time: 1000 });
  paused = true;
  loop.flushPending();
  assert.equal(captured.length, 0, 'nothing is written while the maintenance gate is busy');
  paused = false;
  loop.flushPending();
  assert.deepEqual(captured, [[1]], 'the buffered event survives until the gate releases');
  loop.stop();
  assert.equal(captured.length, 1, 'no duplicate flush');
});

await checkAsync('maintenance tools go through the injected off-thread runner', async () => {
  const dir = makeTempDir('dsh-lcm-maint-tool-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const calls = [];
    let reply = { ok: true, text: 'done' };
    const tools = buildTools({
      store: local,
      ensureCaptured: async () => {},
      config: local.config,
      runMaintenanceTask: async (options) => {
        calls.push(options);
        return reply;
      },
    });
    const byName = (name) => tools.find((tool) => tool.name === name);
    assert.equal(await byName('lcm_compact').execute({ apply: false, limit: 3 }), 'done');
    assert.equal(calls.at(-1).action, 'compact');
    assert.equal(calls.at(-1).apply, false);
    assert.equal(calls.at(-1).limit, 3);
    await byName('lcm_doctor').execute({ apply: false, integrity: true, reindex: true });
    assert.equal(calls.at(-1).action, 'doctor');
    assert.equal(calls.at(-1).integrity, true);
    assert.equal(calls.at(-1).reindex, true);
    reply = { ok: false, busy: true, reason: 'maintenance already running: compact' };
    assert.match(await byName('lcm_blob_gc').execute({ apply: true }), /maintenance already running/);
    assert.equal(calls.at(-1).action, 'gc');
  } finally {
    local.close();
  }
});

check('doctor can run the structural quick_check', () => {
  const dir = makeTempDir('dsh-lcm-doctor-integrity-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    local.capture({ ...header, id: 'session-integrity' }, [
      {
        type: 'user/message',
        seq: 1,
        time: 1000,
        data: { id: 'integrity-u1', role: 'user', content: [{ type: 'text', text: 'integrity probe' }], source: { kind: 'user' } },
      },
    ]);
    const text = local.runDoctor({ integrity: true });
    assert.match(text, /^integrity=ok$/m, `doctor did not report integrity=ok:\n${text}`);
  } finally {
    local.close();
  }
});

check('summary rebuild is incremental on append and equals a full rebuild', () => {
  const dir = makeTempDir('dsh-lcm-summary-incremental-');
  const local = new LcmStore({
    config: resolveConfig({ storeDir: dir, freshTailMessages: 0 }, { homeDir: dir }),
    logger,
  });
  local.init();
  try {
    const sessionId = 'session-summary-incremental';
    const user = (seq) => ({
      type: 'user/message',
      seq,
      time: 1000 + seq,
      data: {
        id: `incr-u-${seq}`,
        role: 'user',
        content: [{ type: 'text', text: `incremental message ${seq} about retriever ranks` }],
        source: { kind: 'user' },
      },
    });
    local.capture({ ...header, id: sessionId }, Array.from({ length: 18 }, (_, index) => user(index + 1)));
    const first = local.buildSummaries(sessionId);
    assert.equal(first.rebuilt, true);
    const initialCount = local.get('SELECT COUNT(*) AS n FROM summary_nodes WHERE session_id = ?', sessionId).n;
    assert.ok(initialCount >= 4);

    local.capture({ ...header, id: sessionId }, [user(19), user(20)]);
    const appended = local.buildSummaries(sessionId);
    assert.equal(appended.rebuilt, true);
    assert.ok(appended.nodes >= 1 && appended.nodes < initialCount, `expected a right-edge rewrite, wrote ${appended.nodes} of ${initialCount} nodes`);

    const snapshot = () => ({
      nodes: local.all(
        'SELECT node_id, level, node_kind, start_seq, end_seq, message_ids_json, summary_text, strategy FROM summary_nodes WHERE session_id = ? ORDER BY node_id',
        sessionId,
      ),
      edges: local.all(
        'SELECT parent_id, child_id, child_position FROM summary_edges WHERE session_id = ? ORDER BY parent_id, child_id',
        sessionId,
      ),
      fts: local.all('SELECT node_id, content FROM summary_fts WHERE session_id = ? ORDER BY node_id', sessionId),
    });
    const incremental = snapshot();
    assert.equal(incremental.fts.length, incremental.nodes.length, 'one FTS row per node after the incremental pass');
    assert.equal(local.get('SELECT COUNT(*) AS n FROM summary_fts WHERE session_id = ?', sessionId).n, incremental.nodes.length);

    local.buildSummaries(sessionId, { force: true });
    assert.deepEqual(snapshot(), incremental, 'incremental result must equal a forced full rebuild');

    // A removed message is no longer a pure append: the full path must run and
    // converge on the same rows a forced rebuild produces.
    local.run('UPDATE messages SET deleted_at = ? WHERE message_id = ?', Date.now(), 'incr-u-1');
    const afterDelete = local.buildSummaries(sessionId);
    assert.equal(afterDelete.rebuilt, true);
    const afterDeleteSnapshot = snapshot();
    local.buildSummaries(sessionId, { force: true });
    assert.deepEqual(snapshot(), afterDeleteSnapshot, 'a shrink falls back to a full rebuild that still matches');
  } finally {
    local.close();
  }
});

await checkAsync('grepAsync returns the same hits as grep, including both fallback scans', async () => {
  const dir = makeTempDir('dsh-lcm-grep-async-');
  const local = new LcmStore({ config: resolveConfig({ storeDir: dir }, { homeDir: dir }), logger });
  local.init();
  try {
    const sessionId = 'session-grep-async';
    const body = `${'开头'.repeat(300)} ZEBRAFISHTOKEN ${'结尾'.repeat(300)}`;
    local.capture({ ...header, id: sessionId }, [
      {
        type: 'user/message',
        seq: 0,
        time: 1000,
        data: { id: 'ga-u1', role: 'user', content: [{ type: 'text', text: body }], source: { kind: 'user' } },
      },
      {
        type: 'user/message',
        seq: 1,
        time: 1001,
        data: {
          id: 'ga-u2',
          role: 'user',
          content: [{ type: 'text', text: 'ordinary message with RAREWORDALPHA and 上下文 marker' }],
          source: { kind: 'user' },
        },
      },
    ]);
    const strip = (list) =>
      Array.isArray(list) ? list.map(({ score: _score, ...rest }) => rest) : list;
    for (const query of ['ZEBRAFISHTOKEN', 'RAREWORDALPHA', '上下文', '上']) {
      for (const allowScan of [true, false]) {
        const sync = local.grep({ query, sessionId, scope: 'session', limit: 5, allowScan });
        const asyncHits = await local.grepAsync({ query, sessionId, scope: 'session', limit: 5, allowScan });
        assert.deepEqual(
          strip(asyncHits),
          strip(sync),
          `grepAsync differs from grep for query=${query} allowScan=${allowScan}`,
        );
      }
    }
    const asyncBody = await local.grepAsync({ query: 'ZEBRAFISHTOKEN', sessionId, scope: 'session', limit: 5 });
    assert.equal(asyncBody.length, 1);
    assert.equal(asyncBody[0].via, 'artifact-body', 'the worker scan answers with the same provenance');
    assert.ok(local._fallbackReader, 'the read-only worker was used');
    local.close();
    assert.equal(local._fallbackReader, undefined, 'close terminates the read worker');
  } finally {
    local.close();
  }
});

await checkAsync('a stale search index is rebuilt in the worker instead of blocking init', async () => {
  const dir = makeTempDir('dsh-lcm-defer-index-');
  const config = resolveConfig({ storeDir: dir }, { homeDir: dir });
  const seed = new LcmStore({ config, logger });
  seed.init();
  seed.capture({ ...header, id: 'session-defer' }, [
    {
      type: 'user/message',
      seq: 1,
      time: 1000,
      data: {
        id: 'defer-u1',
        role: 'user',
        content: [{ type: 'text', text: 'DEFERINDEXMARKER lives here' }],
        source: { kind: 'user' },
      },
    },
  ]);
  writeMeta(seed.db, 'search_index_version', 'old-rules');
  seed.close();

  const local = new LcmStore({ config, logger });
  local.init({ deferIndexRebuild: true });
  try {
    assert.equal(local.indexRebuildPending, true, 'init defers instead of rebuilding on the host thread');
    assert.equal(local.ftsAvailable, false);
    assert.equal(String(readMeta(local.db, 'search_index_version')), 'old-rules', 'the marker is left for the worker');
    const during = await local.grepAsync({ query: 'DEFERINDEXMARKER', sessionId: 'session-defer', scope: 'session', limit: 5 });
    assert.ok(Array.isArray(during) && during.length === 1, 'the read worker answers while the index is unavailable');

    const result = await runMaintenanceOffThread({ config, action: 'ensure-index', apply: true });
    assert.equal(result.ok, true, `ensure-index failed: ${result.reason ?? ''}`);
    assert.match(result.text, new RegExp(`index_version=${INDEX_VERSION}`));
    assert.equal(String(readMeta(local.db, 'search_index_version')), String(INDEX_VERSION), 'the worker stamped the new index rules');
    assert.equal(local.get('SELECT COUNT(*) AS n FROM message_fts')?.n, 1, 'the rebuilt index holds the message');

    local.statements.clear();
    local.ftsAvailable = true;
    local.indexRebuildPending = false;
    const after = await local.grepAsync({ query: 'DEFERINDEXMARKER', sessionId: 'session-defer', scope: 'session', limit: 5 });
    assert.equal(after.length, 1, 'indexed search works again once the worker is done');
  } finally {
    local.close();
  }
});

process.stdout.write(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
