/**
 * Manual benchmark for a real archive. Not part of any suite.
 *
 *   node test/manual/bench-archive.mjs --db <.../lcm.db>
 *        read-only measurements only (layout, FTS latency, fallback scans)
 *   node test/manual/bench-archive.mjs --db <.../lcm.db> --copy <empty dir on a non-C drive>
 *        also takes a consistent snapshot with the SQLite backup API and runs
 *        the write-side benches (incremental summary, deferred index rebuild,
 *        off-thread maintenance event-loop lag) on the copy.
 *
 * The source archive is opened readOnly and never written. Delete the copy when
 * done with it: it is real conversation data.
 */
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { performance } from 'node:perf_hooks';

import { resolveConfig } from '../../lib/config.js';
import { readMeta, writeMeta } from '../../lib/db.js';
import { runMaintenanceOffThread } from '../../lib/maintenance/offthread.js';
import { LcmStore } from '../../lib/store.js';
import { INDEX_VERSION, buildFtsQuery } from '../../lib/text.js';

const argv = process.argv.slice(2);
const opt = (name) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
};
const DB = opt('db');
const COPY = opt('copy');
if (!DB || !existsSync(DB)) {
  process.stderr.write('usage: node test/manual/bench-archive.mjs --db <lcm.db> [--copy <empty dir>]\n');
  process.exit(2);
}
const ms = (start) => Math.round((performance.now() - start) * 10) / 10;
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MiB`;

// ------------------------------------------------------------------ read-only
const src = new DatabaseSync(DB, { readOnly: true });
try {
  console.log('== layout ==');
  const pages = src
    .prepare('SELECT name, SUM(pgsize) bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 12')
    .all();
  for (const row of pages) console.log(`  ${String(row.name).padEnd(28)} ${mb(row.bytes)}`);
  const totals = src
    .prepare(
      `SELECT (SELECT COUNT(*) FROM sessions) sessions, (SELECT COUNT(*) FROM messages) messages,
              (SELECT COUNT(*) FROM summary_nodes) summary_nodes, (SELECT COUNT(*) FROM artifacts) artifacts,
              (SELECT COUNT(*) FROM artifact_blobs) artifact_blobs`,
    )
    .get();
  console.log('  totals', JSON.stringify(totals));
  console.log(`  schema_version=${readMeta(src, 'schema_version')} search_index_version=${readMeta(src, 'search_index_version')}`);

  console.log('\n== FTS latency (ms, best of 2, LIMIT 200) ==');
  const queries = ['lcm_grep', '压缩指针', 'VACUUM', '数据库迁移', '白羊', '单线程', 'artifact'];
  for (const query of queries) {
    const ftsQuery = buildFtsQuery(query);
    const timings = [];
    for (const [label, sql] of [
      ['msg', 'SELECT f.message_id FROM message_fts f JOIN messages m ON m.message_id = f.message_id WHERE message_fts MATCH ? AND m.deleted_at IS NULL LIMIT 200'],
      ['sum', 'SELECT f.node_id FROM summary_fts f WHERE summary_fts MATCH ? LIMIT 200'],
      ['art', 'SELECT f.artifact_id FROM artifact_fts f WHERE artifact_fts MATCH ? LIMIT 200'],
    ]) {
      if (!ftsQuery) { timings.push(`${label}=n/a`); continue; }
      let best = Infinity, n = 0;
      for (let run = 0; run < 2; run += 1) {
        const started = performance.now();
        n = src.prepare(sql).all(ftsQuery).length;
        best = Math.min(best, performance.now() - started);
      }
      timings.push(`${label}=${best.toFixed(1)}ms/${n}`);
    }
    console.log(`  ${query.padEnd(10)} ${timings.join('  ')}`);
  }

  console.log('\n== fallback LIKE scans (ms, actual production SQL shapes) ==');
  const ids = src.prepare('SELECT session_id FROM sessions').all().map((row) => row.session_id);
  const inList = ids.map(() => '?').join(', ');
  const msgScan = src.prepare(
    `SELECT message_id, session_id, role, created_at, text FROM messages
      WHERE session_id IN (${inList}) AND deleted_at IS NULL AND text LIKE ? ESCAPE '\\'
      ORDER BY created_at DESC, message_id LIMIT 120`,
  );
  const bodyScan = src.prepare(
    `SELECT a.artifact_id, a.session_id, a.message_id, a.artifact_kind, a.created_at, b.content_text AS body
       FROM artifact_blobs b JOIN artifacts a ON a.content_hash = b.content_hash
       JOIN messages m ON m.message_id = a.message_id
      WHERE b.content_text LIKE ? ESCAPE '\\' AND a.session_id IN (${inList})
      ORDER BY a.created_at DESC, a.artifact_id LIMIT 50`,
  );
  for (const term of ['的', '压缩指针', 'VACUUM', '不存在的词xyz']) {
    const pattern = `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    let started = performance.now();
    const rows = msgScan.all(...ids, pattern).length;
    const msgMs = performance.now() - started;
    started = performance.now();
    const bodyRows = bodyScan.all(pattern, ...ids).length;
    const bodyMs = performance.now() - started;
    console.log(`  ${term.padEnd(12)} msg-scan ${msgMs.toFixed(0)}ms/${rows}  blob-scan ${bodyMs.toFixed(0)}ms/${bodyRows}`);
  }
} finally {
  src.close();
}

if (!COPY) {
  console.log('\n(done: read-only only)');
  process.exit(0);
}

// ----------------------------------------------------------- copy + write benches
const copyDir = path.resolve(COPY);
if (copyDir.toLowerCase().startsWith('c:')) {
  console.error('refusing to put a bridge/probe copy on C:; pass a directory on another drive');
  process.exit(2);
}
mkdirSync(copyDir, { recursive: true });
const copyDb = path.join(copyDir, 'lcm.db');
if (existsSync(copyDb)) rmSync(copyDb, { force: true });
for (const sidecar of [`${copyDb}-wal`, `${copyDb}-shm`]) rmSync(sidecar, { force: true });
let started = performance.now();
const reader = new DatabaseSync(DB, { readOnly: true });
await sqliteBackup(reader, copyDb);
reader.close();
{
  const fix = new DatabaseSync(copyDb);
  fix.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fix.exec('PRAGMA journal_mode = DELETE');
  fix.close();
}
for (const sidecar of [`${copyDb}-wal`, `${copyDb}-shm`]) rmSync(sidecar, { force: true });
console.log(`\n== copy ==\n  snapshot ${mb(statSync(copyDb).size)} in ${(ms(started) / 1000).toFixed(1)} s -> ${copyDb}`);

const config = resolveConfig({ storeDir: copyDir }, { homeDir: copyDir });
const logger = { info: () => {}, warn: (message) => console.log('  warn:', message), debug: () => {}, error: (message) => console.log('  error:', message) };

// ---------------------------------------------- summary rebuild: incremental vs full
{
  const store = new LcmStore({ config, logger });
  started = performance.now();
  store.init();
  console.log(`\n== summary rebuild ==\n  init ${ms(started)}ms (marker=${readMeta(store.db, 'search_index_version')})`);
  const top = store.get('SELECT session_id, COUNT(*) AS n FROM messages WHERE deleted_at IS NULL GROUP BY session_id ORDER BY n DESC LIMIT 1');
  if (top) {
    const sid = top.session_id;
    started = performance.now();
    const first = store.buildSummaries(sid);
    console.log(`  largest session ${sid.slice(0, 24)} msgs=${top.n} initial build=${ms(started)}ms nodes=${first.nodes}`);
    const maxSeq = store.get('SELECT MAX(seq) AS m FROM messages WHERE session_id = ?', sid)?.m ?? 0;
    const watermark = store.get('SELECT watermark_seq AS m FROM sessions WHERE session_id = ?', sid)?.m ?? 0;
    const nextSeq = Math.max(maxSeq, watermark) + 1;
    store.capture({ id: sid, title: 'bench', cwd: copyDir }, [
      {
        type: 'user/message',
        seq: nextSeq,
        time: Date.now(),
        data: { id: `bench-append-${Date.now()}`, role: 'user', content: [{ type: 'text', text: 'BENCHAPPENDMARKER one more archived message' }], source: { kind: 'user' } },
      },
    ]);
    started = performance.now();
    const incr = store.buildSummaries(sid);
    console.log(`  append 1 message: incremental=${ms(started)}ms nodes_written=${incr.nodes}`);
    started = performance.now();
    const full = store.buildSummaries(sid, { force: true });
    console.log(`  forced full rebuild: ${ms(started)}ms nodes_written=${full.nodes}`);
  }
  store.close();
}

// ---------------------------------------------- deferred index rebuild
{
  const seed = new LcmStore({ config, logger });
  seed.init();
  writeMeta(seed.db, 'search_index_version', 'bench-old-rules');
  seed.close();
  const defer = new LcmStore({ config, logger });
  started = performance.now();
  defer.init({ deferIndexRebuild: true });
  console.log(`\n== deferred index rebuild ==\n  init returned in ${ms(started)}ms pending=${defer.indexRebuildPending} fts=${defer.ftsAvailable}`);
  defer.close();
  started = performance.now();
  const result = await runMaintenanceOffThread({ config, action: 'ensure-index', apply: true });
  console.log(`  worker ensure-index ok=${result.ok} in ${(ms(started) / 1000).toFixed(1)} s (${String(result.text ?? result.reason).slice(0, 70)})`);
  const check = new DatabaseSync(copyDb, { readOnly: true });
  console.log(`  marker now ${readMeta(check, 'search_index_version')} (expected ${INDEX_VERSION}); messages=${check.prepare('SELECT COUNT(*) AS n FROM message_fts').get().n} index rows`);
  check.close();
}

// ---------------------------------------------- fallback scan off-thread vs host lag
{
  const store = new LcmStore({ config, logger });
  store.init();
  const sessionId = store.listSessionIds()[0];
  const query = '不存在的词xyz'; // indexed candidates 0 -> both LIKE scans run
  started = performance.now();
  const syncHits = store.grep({ query, sessionId, scope: 'all', limit: 5 }).length;
  const syncMs = performance.now() - started;
  let maxGap = 0;
  let last = performance.now();
  const ticker = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
  started = performance.now();
  const asyncHits = await store.grepAsync({ query, sessionId, scope: 'all', limit: 5 });
  const asyncMs = performance.now() - started;
  clearInterval(ticker);
  console.log(`\n== fallback scan placement ==\n  sync grep (host blocked): ${syncMs.toFixed(0)}ms hits=${syncHits}`);
  console.log(`  grepAsync (worker): ${asyncMs.toFixed(0)}ms hits=${asyncHits.length}; max host timer gap=${maxGap.toFixed(1)}ms`);

  // maintenance worker: quick_check runs inside the worker; the host ticker keeps ticking
  let maxGapMaint = 0;
  let lastMaint = performance.now();
  const ticker2 = setInterval(() => { const now = performance.now(); maxGapMaint = Math.max(maxGapMaint, now - lastMaint); lastMaint = now; }, 5);
  started = performance.now();
  const doctor = await runMaintenanceOffThread({ config, action: 'doctor', apply: false, integrity: true });
  const doctorMs = performance.now() - started;
  clearInterval(ticker2);
  console.log(`  worker doctor quick_check: ok=${doctor.ok} in ${(doctorMs / 1000).toFixed(1)} s; max host timer gap=${maxGapMaint.toFixed(1)}ms`);
  console.log(`  report: ${String(doctor.text ?? '').split('\n').find((line) => line.startsWith('integrity=')) ?? '(no integrity line)'}`);
  store.close();
}

console.log(`\ncopy kept at ${copyDb} -- delete it when finished.`);
console.log('By DSH');
