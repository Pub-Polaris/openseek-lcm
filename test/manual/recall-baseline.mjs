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
const queries = {
  "e13896e5-f337-463e-a25a-e2e9c6a6d28b": "why is the installer so large — debug symbol files",
  "68c767a6-3847-4540-a04d-9204483a85d3": "doc comment references a type that does not exist, compiler warning",
  "f31698d7-0a7c-45a5-b20d-864c912a2b7f": "test project does not enable implicit usings, add the import manually",
  "c31a2a93-dd8b-43ce-9b2e-d324fdf7b0f9": "model dimensions changed but the init still uses the old minimum",
  "1af1c529-fda7-4809-8e1d-7e0b53c4a333": "把游戏做成不修改原文件、用脚本加载扩展的方式，然后收尾",
  "07c68c93-8345-4bcc-930a-64107634b34b": "add the four honour tile names to the English locale file",
  "90f75a79-40ef-4343-8e46-f2f96c38e13b": "user says that is enough for now, will ask the developer for a survival mode",
  "71301683-6eb1-47f7-94a3-49bb9cfdd0b9": "the vendored package directory is empty, the real code sits inside the app archive",
  "9f951ddf-1daf-4c7a-b0d8-8a3c1c42ece0": "recorder test failed because the directory was empty and the stream was never created",
  "934a2987-8e57-45ab-a136-45e9a39d2444": "the field was never declared because the replacement wrote literal escape characters",
  "0ca33b4b-2b5c-4a81-8c85-0011289d7ccc": "discard the cached instance once the reload succeeds",
  "a3c4a7ac-fb61-4673-9ca0-cb977b021b71": "假玩家生成进世界，真玩家还打了招呼",
  "0e23028b-52fd-415e-b473-f721904984c6": "check whether the file watcher actually watches the config file",
  "03c837bc-2902-46b0-8ec0-272692eec94a": "private chat stopped replying, read the logs instead of guessing",
  "61ed97b6-0ca0-4eb6-8176-63813465366e": "accept the licence and privacy terms before starting the bot",
  "d34d1c47-de50-4e70-b1f9-4a5099a68384": "compare inference speed across precisions on the integrated graphics",
  "45a0c359-05d8-4d36-873b-ef2ebfb001aa": "moving symlinks across drives needs a privilege we do not hold",
  "fcf479f8-39f6-40b0-a3aa-cdc5b8965eed": "the bot process is not running, that is why messages go unanswered",
  "2f4259a5-127f-4dc4-a395-243580341f9d": "post the same write-up in two places upstream",
  "40a3d444-15bf-409f-8cfa-a4db4c5cfbe7": "shared root holding common files, one subdirectory per conversation",
  "48015067-27d0-4821-9979-b8063bb27dd0": "inline script broke on quotes, move it into a script file",
  "05bb5439-db9e-45dd-837e-bbd5848c30bf": "split the big rules file into an index plus topic files to save prefill",
  "48ff24e1-4e3c-4f94-97b9-cefafaa21e25": "同一段文字在不同长度单位下的算法差异",
  "a916e6ee-e0b6-4861-930b-65bc07d3533d": "把两条踩坑经验写进技能库",
  "a871b55f-6bdb-4c90-8e32-53fe66ace5d7": "verify the hand strings for the pre-win tenpai state",
  "ed6cd054-8561-4952-b6c9-c02b465e1964": "what the water moon pattern is made of",
  "596d10f9-f7ed-4f79-963b-3848a7fd3f66": "核对更新日志的插入位置并清掉临时文件",
  "557eea56-e8a5-4490-888d-5b5751875fcb": "add a step to the test runner that checks the skin is wired",
  "4a984195-5f7d-4586-aa84-88598fee402c": "the all-terminals predicate returns the wrong result",
};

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
