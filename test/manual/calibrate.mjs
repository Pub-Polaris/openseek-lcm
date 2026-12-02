// 量出「分数桶 → 命中率」的关系，为 docs/confidence.md 提供表。
//
// 口径必须说清：标注集只标了**目标消息**，其余命中没有被标为不相关，所以这是
// **命中率下界**，不是精度。derived / preview 这两类用这份 fixture 测不出来
// （目标全是消息），脚本对它们只报观测数。
//
// 用法：node test/manual/calibrate.mjs [--limit 10]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveConfig } from '../../lib/config.js';
import { LcmStore } from '../../lib/store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE = process.env.DSH_LCM_STORE ?? 'G:/DSH/lcm-archive';
const LIMIT = Number(process.argv.includes('--limit') ? process.argv[process.argv.indexOf('--limit') + 1] : 10);
const BOUNDARIES = [0, 200, 300, 400, 500];

const store = new LcmStore({
  config: resolveConfig({ storeDir: STORE }, { homeDir: process.env.USERPROFILE }),
  logger: null,
});
store.init();

const queries = JSON.parse(readFileSync(join(HERE, 'recall-queries.json'), 'utf8'));
const fixture = JSON.parse(readFileSync(join(HERE, 'recall-fixture.json'), 'utf8'));

/** provenance → 观测数组，每条观测 { score, isTarget } */
const observations = new Map();
let queriesRun = 0;
let missing = 0;

for (const item of fixture) {
  const query = queries[item.messageId];
  if (!query) {
    missing += 1;
    continue;
  }
  const hits = store.grep({ query, sessionId: item.session, scope: 'session', limit: LIMIT });
  if (!Array.isArray(hits)) continue;
  queriesRun += 1;
  for (const hit of hits) {
    const provenance = hit.provenance ?? 'unknown';
    const list = observations.get(provenance) ?? [];
    list.push({ score: Number(hit.score) || 0, isTarget: hit.id === item.messageId });
    observations.set(provenance, list);
  }
}

function bucketOf(score) {
  let label = `< ${BOUNDARIES[1]}`;
  for (let index = 1; index < BOUNDARIES.length; index += 1) {
    const low = BOUNDARIES[index];
    const high = BOUNDARIES[index + 1];
    if (score >= low && (high === undefined || score < high)) {
      label = high === undefined ? `≥ ${low}` : `${low}–${high}`;
      break;
    }
  }
  return label;
}

const buckets = new Map();
const raw = observations.get('verbatim') ?? [];
for (const observation of raw) {
  const label = bucketOf(observation.score);
  const entry = buckets.get(label) ?? { label, observations: 0, hits: 0 };
  entry.observations += 1;
  if (observation.isTarget) entry.hits += 1;
  buckets.set(label, entry);
}
const ordered = [...buckets.values()].sort((left, right) => {
  const low = (value) => Number(value.label.replace(/[^\d].*/, '')) || 0;
  return low(left) - low(right);
});

console.log(`  归档 ${STORE}`);
console.log(`  查询 ${queriesRun} 条（缺查询文本 ${missing} 条），每次取前 ${LIMIT} 条`);
console.log('');
console.log('  | 分数桶（verbatim） | 观测 | 命中目标 | 命中率下界 |');
console.log('  |---|---|---|---|');
for (const entry of ordered) {
  const rate = entry.observations > 0 ? (entry.hits / entry.observations) * 100 : 0;
  console.log(`  | ${entry.label.padEnd(8)} | ${String(entry.observations).padStart(4)} | ${String(entry.hits).padStart(3)} | ${rate.toFixed(1)}% |`);
}

console.log('');
console.log('  各来源的观测数（口径：只有 verbatim 能判命中）');
for (const [provenance, list] of observations) {
  const targets = list.filter((entry) => entry.isTarget).length;
  console.log(`    ${provenance.padEnd(10)} 观测 ${String(list.length).padStart(4)}  其中目标 ${targets}`);
}

writeFileSync(
  join(HERE, 'calibration.json'),
  JSON.stringify(
    {
      store: STORE,
      queries: queriesRun,
      limit: LIMIT,
      boundaries: BOUNDARIES,
      note: '命中率是下界：标注集只标了目标消息，其余命中未经标注。',
      buckets: ordered,
      byProvenance: Object.fromEntries([...observations].map(([key, list]) => [key, list.length])),
    },
    null,
    1,
  ),
  'utf8',
);
console.log(`\n  已写出 ${join(HERE, 'calibration.json')}`);
store.close?.();
