// 手动测量：FTS-only 的 recall@k 基线（不进 CI，需要一个真实归档）。
// 用法：先跑 collect-fixture 抽样本、手写 queries，再 node test/manual/recall-baseline.mjs
// 结论见 docs/analysis-local-embeddings.md 第八节。
// 基线测量：FTS-only 的 recall@k。不改代码，只调 store.grep，和 lcm_grep 工具同一条路径。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 相对本文件解析，别依赖 CWD：从仓库根或别处调用都要能跑。
const HERE = dirname(fileURLToPath(import.meta.url));
import { LcmStore } from "file:///E:/工程文件/openseek-lcm/lib/store.js";
import { resolveConfig } from "file:///E:/工程文件/openseek-lcm/lib/config.js";

const fixture = JSON.parse(readFileSync(join(HERE, "recall-fixture.json"), "utf8"));

// 为每个样本手写的「看意思不看词」查询。语言跟随目标消息，避免用语言差异污染结果。
const queries = JSON.parse(readFileSync(join(HERE, "recall-queries.json"), "utf8"));

const config = resolveConfig({ storeDir: "G:/DSH/lcm-archive" }, { homeDir: "C:/Users/rksk1" });
const store = new LcmStore({ config, logger: null });
store.init();

const rows = [];
for (const item of fixture) {
  const query = queries[item.messageId];
  if (!query) continue;
  let results = [];
  try {
    results = store.grep({ query, sessionId: item.session, scope: "session", limit: 10 }) ?? [];
  } catch (error) {
    rows.push({ ...item, query, rank: -1, error: String(error?.message ?? error) });
    continue;
  }
  const ids = results.map((r) => r.messageId ?? r.message_id ?? r.id);
  const rank = ids.indexOf(item.messageId);
  rows.push({ ...item, query, rank: rank === -1 ? null : rank + 1, returned: ids.length });
}

const valid = rows.filter((r) => r.rank !== undefined);
const hit = (k) => valid.filter((r) => typeof r.rank === "number" && r.rank <= k).length;
const rr = valid.reduce((s, r) => s + (typeof r.rank === "number" ? 1 / r.rank : 0), 0);
const report = {
  samples: valid.length,
  recallAt1: +(hit(1) / valid.length).toFixed(3),
  recallAt5: +(hit(5) / valid.length).toFixed(3),
  recallAt10: +(hit(10) / valid.length).toFixed(3),
  mrr: +(rr / valid.length).toFixed(3),
  misses: valid.filter((r) => typeof r.rank !== "number").length,
  rows: valid.map((r) => ({ rank: r.rank, query: r.query.slice(0, 60) })),
};
writeFileSync(join(HERE, "recall-baseline.json"), JSON.stringify(report, null, 1), "utf8");
console.log(`样本 ${report.samples}  recall@1=${report.recallAt1}  recall@5=${report.recallAt5}  recall@10=${report.recallAt10}  MRR=${report.mrr}`);
console.log("\n命中情况：");
for (const r of report.rows) console.log(`  ${r.rank === null ? "MISS" : "#" + r.rank}  ${r.query}`);
store.close?.();
