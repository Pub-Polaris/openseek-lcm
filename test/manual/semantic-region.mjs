// 语义层到底买到了什么：按「区域」度量，而不是消息 id。
//
// 上一次对照得出 6.9% → 6.9%，原因是语义候选返回的是**摘要节点 id**，而 recall 比的是
// **消息 id**，两者永远不相等。这个脚本换成问另一个问题：
//
//   目标消息是否落在 top-k 语义节点的覆盖范围里？
//
// 那才是语义层能承诺的东西 —— 它指出「去这一带找」，原文仍由 lcm_expand 取。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveConfig } from '../../lib/config.js';
import { LcmStore } from '../../lib/store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENDPOINT = process.env.DSH_LCM_EMBED_ENDPOINT ?? 'http://127.0.0.1:8888/v1';
const MODEL = process.env.DSH_LCM_EMBED_MODEL ?? 'embeddinggemma-2';
const STORE = process.env.DSH_LCM_STORE ?? 'G:/DSH/lcm-archive';

const store = new LcmStore({
  config: resolveConfig({ storeDir: STORE, embeddings: { enabled: true } }, { homeDir: process.env.USERPROFILE }),
  logger: null,
});
store.init();

const queries = JSON.parse(readFileSync(join(HERE, 'recall-queries.json'), 'utf8'));
const fixture = JSON.parse(readFileSync(join(HERE, 'recall-fixture.json'), 'utf8'));
const fingerprint = store.get('SELECT fingerprint FROM node_vectors LIMIT 1').fingerprint;

async function embedQuery(text) {
  const response = await fetch(`${ENDPOINT}/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: [text] }),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(json).slice(0, 200));
  return Float32Array.from(json.data[0].embedding);
}

const rows = [];
for (const item of fixture) {
  const query = queries[item.messageId];
  if (!query) continue;
  const queryVec = await embedQuery(query);
  const hits = store.semanticCandidates({
    sessionIds: [item.session],
    queryVec,
    fingerprint,
    limit: 10,
    minSimilarity: 0.3,
  });
  // 目标落在第几个命中节点的覆盖范围里
  let rank = null;
  for (const [index, hit] of hits.entries()) {
    const covered = store.get('SELECT message_ids_json FROM summary_nodes WHERE node_id = ?', hit.id);
    if (!covered) continue;
    const ids = JSON.parse(covered.message_ids_json ?? '[]');
    if (ids.includes(item.messageId)) {
      rank = index + 1;
      break;
    }
  }
  rows.push({ rank, hits: hits.length, top: hits[0]?.similarity ?? 0 });
}

const total = rows.length;
const at = (k) => rows.filter((row) => typeof row.rank === 'number' && row.rank <= k).length;
console.log(`  样本 ${total}`);
console.log(`  区域 recall@1=${(at(1) / total).toFixed(3)}  @3=${(at(3) / total).toFixed(3)}  @5=${(at(5) / total).toFixed(3)}  @10=${(at(10) / total).toFixed(3)}`);
console.log(`  语义零候选的查询: ${rows.filter((row) => row.hits === 0).length}`);
console.log(`  平均 top1 相似度: ${(rows.reduce((sum, row) => sum + row.top, 0) / total).toFixed(3)}`);
writeFileSync(join(HERE, 'semantic-region.json'), JSON.stringify({ total, recallAt1: at(1) / total, recallAt3: at(3) / total, recallAt5: at(5) / total, recallAt10: at(10) / total, rows }, null, 1), 'utf8');
store.close?.();
