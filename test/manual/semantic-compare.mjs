// 真端点对照：FTS-only vs FTS+语义，用同一批「看意思不看词」的查询。
//
// 直接打本机嵌入端点，不经 Cordis 服务 —— 这只是测量，跑完数据留在归档里，
// 插件是否启用由配置决定。
//
// 用法：node test/manual/semantic-compare.mjs [--backfill-limit 2000]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveConfig } from '../../lib/config.js';
import { LcmStore } from '../../lib/store.js';
import { fingerprintOf, packVector } from '../../lib/vectors.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENDPOINT = process.env.DSH_LCM_EMBED_ENDPOINT ?? 'http://127.0.0.1:8888/v1';
const MODEL = process.env.DSH_LCM_EMBED_MODEL ?? 'embeddinggemma-2';
const STORE = process.env.DSH_LCM_STORE ?? 'G:/DSH/lcm-archive';
const BACKFILL_LIMIT = Number(process.argv.includes('--backfill-limit')
  ? process.argv[process.argv.indexOf('--backfill-limit') + 1]
  : 20000);

/** 端点服务的模型名会回声，所以身份只能来自 canary 向量。 */
const CANARY = 'lcm fingerprint canary';

async function embed(texts) {
  const response = await fetch(`${ENDPOINT}/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: texts }),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(json).slice(0, 200));
  return json.data.map((row) => Float32Array.from(row.embedding));
}

function report(label, rows) {
  const total = rows.length;
  const hit = (k) => rows.filter((row) => typeof row.rank === 'number' && row.rank <= k).length;
  const mrr = rows.reduce((sum, row) => sum + (typeof row.rank === 'number' ? 1 / row.rank : 0), 0) / total;
  const line = `  ${label.padEnd(12)} recall@1=${(hit(1) / total).toFixed(3)}  @5=${(hit(5) / total).toFixed(3)}  @10=${(hit(10) / total).toFixed(3)}  MRR=${mrr.toFixed(3)}  MISS=${rows.filter((r) => typeof r.rank !== 'number').length}`;
  console.log(line);
  return { recallAt1: hit(1) / total, recallAt5: hit(5) / total, recallAt10: hit(10) / total, mrr };
}

const config = resolveConfig({ storeDir: STORE, embeddings: { enabled: true, minSimilarity: 0.35 } }, { homeDir: process.env.USERPROFILE });
const store = new LcmStore({ config, logger: null });
store.init();

// ---------------------------------------------------------------- 指纹
const [canaryVec] = await embed([CANARY]);
const fingerprint = fingerprintOf({ dim: canaryVec.length, canaryVector: canaryVec });
console.log(`  端点 ${ENDPOINT}  模型 ${MODEL}  dim=${canaryVec.length}  指纹 ${fingerprint}`);

// ---------------------------------------------------------------- backfill
const started = Date.now();
let written = 0;
let batches = 0;
for (;;) {
  const batch = store.summaryNodesNeedingVectors(fingerprint, config.embeddings.batchSize);
  if (!batch.length || written >= BACKFILL_LIMIT) break;
  let vectors;
  try {
    // 服务侧对长文本有自己的处理；我们不再叠加截断，只按它的输入上限收紧。
    vectors = await embed(batch.map((node) => String(node.text ?? '').slice(0, 1200)));
  } catch (error) {
    console.log(`  backfill 中止：${error?.message ?? error}`);
    break;
  }
  written += store.upsertNodeVectors(
    batch.map((node, index) => ({
      nodeId: node.nodeId,
      sessionId: node.sessionId,
      ...packVector(vectors[index] ?? []),
    })),
    fingerprint,
  );
  batches += 1;
  if (batches % 20 === 0) console.log(`  …已写入 ${written} 条（${((Date.now() - started) / 1000).toFixed(0)} s）`);
}
console.log(`  backfill 完成：${written} 条 / ${((Date.now() - started) / 1000).toFixed(1)} s  ${JSON.stringify(store.vectorStats().rows)}`);

// ---------------------------------------------------------------- 对照
const fixture = JSON.parse(readFileSync(join(HERE, 'recall-fixture.json'), 'utf8'));
const baseline = JSON.parse(readFileSync(join(HERE, 'recall-baseline.json'), 'utf8'));
const queriesByPrefix = new Map(baseline.rows.map((row) => [row.query.slice(0, 60), row.rank]));

// 复用基线里的 29 条查询文本：从基线结果的顺序取回原始查询。
const KEYS = JSON.parse(readFileSync(join(HERE, 'recall-queries.json'), 'utf8'));

const rowsLexical = [];
const rowsHybrid = [];
for (const item of fixture) {
  const query = KEYS[item.messageId];
  if (!query) continue;
  const lexical = store.grep({ query, sessionId: item.session, scope: 'session', limit: 10 });
  const lexicalIds = Array.isArray(lexical) ? lexical.map((r) => r.messageId ?? r.message_id ?? r.id) : [];
  rowsLexical.push({ rank: lexicalIds.indexOf(item.messageId) + 1 || null });

  const [queryVec] = await embed([query]);
  const hybrid = store.grep({
    query,
    sessionId: item.session,
    scope: 'session',
    limit: 10,
    semantic: { queryVec, fingerprint, limit: config.embeddings.maxSemanticCandidates, minSimilarity: config.embeddings.minSimilarity },
  });
  const hybridIds = Array.isArray(hybrid) ? hybrid.map((r) => r.messageId ?? r.message_id ?? r.id) : [];
  rowsHybrid.push({ rank: hybridIds.indexOf(item.messageId) + 1 || null });
}

console.log(`\n  样本 ${rowsLexical.length}（目标是被移出窗口的旧消息）`);
const a = report('FTS-only', rowsLexical);
const b = report('FTS+语义', rowsHybrid);
console.log(`\n  recall@5 变化：${(a.recallAt5 * 100).toFixed(1)}% → ${(b.recallAt5 * 100).toFixed(1)}%`);

writeFileSync(join(HERE, 'semantic-compare.json'), JSON.stringify({ fingerprint, dim: canaryVec.length, backfilled: written, lexical: a, hybrid: b }, null, 1), 'utf8');
store.close?.();
