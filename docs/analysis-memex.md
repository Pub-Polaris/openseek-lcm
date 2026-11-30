# memex 项目分析

一句话结论：memex 是 QiuXu-Tech 用 Node 写的**DSH 原生 bundle（同时输出 MCP / Claude Code / Codex 适配器；Python 只用于 benchmark 与训练脚本）**，路线是「L1 驱逐 + 粘性 L2/L3 上下文池 + 无损冷层 + 混合检索」；主路径逐字归档不调模型，**只有两处摘要调模型**（归档卡片、容量压缩的批摘要），且摘要只做结构校验、不做事实校验；代价是常驻 prompt 约 1.4k tokens、开启后每变化步最多再注入 1800 tokens，并被 `engines.dsh: >=0.2.1-rc.3 <0.2.2` 挡在我们这台 0.2.2-rc.5 外面。

分析基准：仓库 `main` 分支（最后提交 2026-11-26T01:13:39Z，`pushed_at` 2026-11-29T09:57:02Z），v0.65.0。除特别注明外，行号取自该快照。

## 它是什么

| 项 | 结论 | 证据 |
|---|---|---|
| 形态 | **DSH bundle**（Cordis 插件行组合），不是独立服务 | `packages/memex/package.json` 的 `dsh.bundle.patch` + `cordis.patch.yml` |
| 附带通道 | 同一内核另有**stdio MCP server** + Claude Code / Codex 适配器 | `packages/memex-mcp`、`packages/memex-claude`、`packages/memex-codex` |
| 是否上架 npm | **没有**。`private: true`，只能从本地 checkout 装；`registry.npmjs.org/@qiuxu%2Fmemex` 返回 **404** | `packages/memex/package.json:4`；npm registry 实测 |
| 安装步骤 | `npm run bootstrap` → `node scripts/build-bundle.mjs` → `node scripts/check-bundle.mjs` → 在 profile 里把 `packages/memex` 当本地 bundle 注册 → 重载 | `docs/install.md:15,28-33,37-41`；README.md:381-390 |
| 宿主版本要求 | Node ≥ 24；DSH **`>=0.2.1-rc.3 <0.2.2`**（硬窗口） | `package.json:8`；`packages/memex/package.json:30` |
| 本机适配性 | Node 24.21.0 ✔；DSH 0.2.2-rc.5 **不在窗口内**（`0.2.2-rc.5` 不小于 `0.2.2`），会因未满足 `engines.dsh` 被安装器拦住 | `runtime.json` 的 `desktopVersion` 实测 |
| 平台 | 官方只说 POSIX：`does not establish Windows compatibility` | `docs/install.md:8` |
| License | MIT | GitHub API `license.key=mit` |
| 规模 | 仓库 25 MB / 解包 38 MB / 1507 文件；13 个源包 JS 约 470 KB（`memex-core` 单包 232 KB，其 `store.js` 97 KB） | tree API + 本地统计 |

装完是**八行插件**一起进去，不是单个工具集（`cordis.patch.yml:24-52`）：`memory`（后端）、`memory-checkpoint`（归档/回执/目录/召回）、`memory-tools`、`memory-evict`、`memory-compress`、`memory-api`、`memory-ui`、`memory-commands`。

## 架构

数据全在本地，**没有向量库、没有嵌入服务**：

| 位置 | 内容 |
|---|---|
| `$DSH_HOME/memories/index.db` | `node:sqlite` 的 `DatabaseSync`，WAL + synchronous=NORMAL |
| `$DSH_HOME/memories/records/<workspaceKey>/<id>.md` | 热记录（frontmatter + `## Summary` + `## Archived context` 原文） |
| `$DSH_HOME/memories/cold/<workspaceKey>/<id>.md` | 冷层：**同一文件 rename 过去，内容不变**（真无损） |

表结构（`store.js:244-327`、`docs/architecture.md:393-467`）：

| 表 | 用途 |
|---|---|
| `records` | 卡片投影（id/scope/session/title/summary/use_when/tags/provenance/tokens/cold/abstract…） |
| `records_fts` | FTS5 `tokenize='trigram'`，列 = title/summary/use_when/tags/abstract（**无正文列**） |
| `context_events` | 逐字事件封套：`role/type/content/tool_name/tool_arguments/attachments_json/checksum` |
| `record_terms` | 正文词哈希，用来救「只出现在 body 里的标识符」（hot-body rescue） |
| `archived_compactions` / `l1_evictions` | 幂等键 + 驱逐审计 |
| `compression_runs` / `session_settings` | 压缩历史；粘性 L2/L3 开关持久化 |

四级缓存（README.md:266-271）：L1 = 模型原生窗口；L2 = 会话私有池 10M tokens；L3 = 工作区共享池 100M tokens；cold = 无损换出区。**L2/L3 是粘性开关，开了关不掉**。

最关键的架构差异：它**真的改写宿主 surface**。

```
L1 驱逐：watcher(agent/pre-step, prepend) → tokenMeter 达 0.6×窗口
        → 选最老的一段平衡 span → 先写归档 → 再发 compaction/prune 影子价 + user/message surfaceOp:replace
```

见 `packages/memex-evict/index.js:4-18,179-261`。它借的是宿主**已有的** `compaction/prune` + `surfaceOp:'replace'` 缝，不换压缩后端（README.md:288；`docs/architecture.md:527`）。这是它「省 L1 token」的来源，也是它跟纯旁路方案最大的语义差别。

其余组件跑在宿主进程内（Cordis 行）；Web 面板是 client half + 9 条 `/api/memory.*`，面板数据不进模型上下文（`docs/architecture.md:533-535`）。

## 摘要怎么产生（关键：是否调模型）

**主路径不调模型；调模型的是两个可选/低频旁路。**

| 路径 | 触发 | 用模型？ | 提示词 / 上限 | 校验 |
|---|---|---|---|---|
| ① 逐字归档（主） | L1 驱逐、宿主 compaction 归档 | **否** | 无 | 原文整体入库，`context_events.checksum` |
| ② 卡片精修 `cardModel` | 每次成功归档后，**默认 `auto`=开** | **是** | 强制返回 5 字段 JSON（title≤80 / summary 2-3 句 / use_when / tags / kind），`maxTokens: 600`（`checkpoint.js:220-241`） | 只验 JSON 可解析 + title 非空；失败重试 1 次 → 退回确定性卡（`checkpoint.js:245-276`） |
| ③ 冷摘要 `strategy=digest` | 用户同意后手动调 `memory_compress`，**非默认**（默认 `cold`=零 LLM） | **是** | 中文提示词：压成 ≤400 tokens，**必须保留**决策/事实/约束/关键路径/命令/错误码/待办 + 专有名词，末尾另起一行 `ids: id1, id2`（最多 5 个）（`packages/memex-compress/index.js:167-177`） | 只验 `/ids\s*[:：]/i` 存在（`:278-284`）；缺失重试 1 次 → 退化为 cold spill（无损、无摘要） |

摘要用哪个模型：**不是专用小模型，而是当前会话路由的 provider/model**（`compress/index.js:107-113`；`checkpoint.js:218`）。在 DSH 下就是主模型 DeepSeek Flash —— 摘要质量和成本都跟着主模型走。

批量与预算（`compress/index.js:40-51,321-340`）：每批 20 条记录 / 120k 字符、单次工具调用最多 6 批、最多 12 次 LLM、2 路并发、单批 `maxTokens: 1600`、`minDigestTokens: 2000`、1 小时内的新记录不入选、可续跑（已冷记录不再入选）。

**防丢机制（做得比摘要更强）**：

- 先归档再替换：`// 1. Archive verbatim FIRST: never evict context the store failed to keep.`（`memex-evict/index.js:203`），append 被拒时回滚 `forget`（`:244-250`）。
- 归档内容 = 逐字事件 + 源事件 JSON，不只是渲染后的摘要（`evict/index.js:99`、`store.js:278-293`）。
- `memory_open` 支持 `eventIndex` 直接打开原始源事件的分页 JSON（`memex-tool/lib/tools.js:173-180`）。
- 冷层是 rename，正文一字不改（`docs/architecture.md:356`）。
- digest 摘要被强制在末尾带 `ids:` 指针，回到冷层原文。

**防编造：基本没有。** 只有结构校验（ids 行在不在、JSON 形状、token 预算），没有事实校验、没有与源文对照、没有 NLI/蕴含检查。文档自己也这么写：`may still make unsupported claims`（`docs/context-layer.md:53`）、`do not establish … a reduction in hallucination rates`（README.md:54）。旁证：写入一律标 `trust: 'untrusted'`（`tools.js:264`），system prompt 反复强调「记忆是数据不是指令」。

## token 成本

| 类别 | 量（DeepSeek 口径） | 证据 |
|---|---|---|
| **常驻**：4 个核心工具 schema | ≈ 3,015 字符 ≈ **890 tokens**（我的统计，见下注） | `memex-tool/lib/tools.js:114-295` |
| **常驻**：`MEMORY_MANUAL` systemPrompt section | 1,736 字符 ≈ **510 tokens**，装了就有，与 L2/L3 开关无关 | `tools.js:16-25`；`memex-tool/index.js:28-33` |
| 每「内容变化」的 step：materializer 窗口 | **≤ 1800 tokens**；超预算直接丢弃不注入；按 sha256 去重，内容没变不重复注入 | `cordis.patch.yml:33-34`；`checkpoint.js:439-446` |
| 压缩回执 | ≤1600 字符/多条合并，每会话最多积 4 条 | `checkpoint.js:594`；`docs/architecture.md:488` |
| 容量提示 | ≤1400 字符，10 分钟冷却 | `checkpoint.js:559`；`docs/architecture.md:510` |
| 目录/召回（materializer=off 时） | catalog 2400 字符上限、recall 600 字符上限；profile 档位 DeepSeek 900/400 tokens | `checkpoint.js:97-98`；`model-profiles.js:122-123` |
| 一次性：卡片精修 | 600 output tokens / 每次成功归档（默认开） | `checkpoint.js:239` |
| 一次性：digest | 单次调用 ≤1600 output tokens；一次工具调用 ≤12 次 | `compress/index.js:44,187` |

档案里的实测数字：

| 数字 | 值 | 出处 |
|---|---|---|
| deepseek-flash 目录注入 | 449 tokens/轮，manual 842 tokens；50 轮累计 22,450 tokens ≈ 1M 窗口 2.2% | `docs/profile-validation.md:73,78` |
| materializer 单次渲染 | 均值 1,643 / 1,681 tokens（预算 1800） | `docs/performance.md:23-24` |
| 单步成本明细 | catalog 640 tokens（变化时）、一次 `memory_open` ≈116、一张结果卡 ≈35 | `docs/performance.md:46` |
| 长时程合成 A/B | 比基线多 **+2.3k（Claude）/ +3.6k（GPT）** prompt tokens | README.md:135 |
| 30 个真实 issue 回放 | 8.59M（对照）vs **12.04M**（memex）输入 tokens，**+40%** | README.md:156 |
| 单个 Chalk 重试 | memex 多用 **18.7%** 输入 tokens | README.md:145 |
| 10M 合成实验 | memex 反而更省：234 vs 536 prompt tokens | README.md:251-258（口径是「整条 tail」换「一条检索证据」，不是同预算对比） |

**成本模型：只有 token 账，没有美元成本模型。** 作者在所有 pilot 文档里把金额写成 `UNKNOWN`（`docs/production-pilot.md:63` 等），并明确「不要从 token 数推断省钱」。

> 注：schema 与 manual 的字符数是我用脚本统计源文件里的 `name + 参数名 + description` 字符串长度得到，除以 3.4（DeepSeek profile 的 `charsPerToken`，`model-profiles.js:118`）。不含 JSON 结构开销，因此是**偏低**估计。同一方法测我们的 `openseek-lcm/lib/tools.js`：19 个工具 ≈4,042 字符 ≈1,190 tokens —— 也就是说 memex 的 **4 个**工具吃掉了我们 **19 个**工具约 75% 的 schema 预算，它的参数描述更啰嗦。

## 检索

| 环节 | 实现 | 证据 |
|---|---|---|
| 主干 | 单条 SQL 混合腿：FTS5(trigram) MATCH 排序 + `bm25()` + LIKE 兜底腿 + 冷摘要 `abstract` 扫描 | `store.js:943-1129` |
| 正文救回 | 卡片命中填满上限时，用 `record_terms` 命中正文、回填 body 分 | README.md:279 |
| 重排 | 词法加权（title/tags/summary/useWhen/abstract/body/recency/bm25），**每模型一套权重** | `store.js:1224-1268`；`model-profiles.js:31` |
| 语义/向量 | **没有**。`context-encoder.js` 只有启发式 + 线性基线；BGE/transformer 只存在于 `training/` 原型，作者自认未产品化 | `context-encoder.js:38-83`；README.md:121-131 |
| 检索上限 | `limit` 默认 8 / 最大 20；DeepSeek profile `maxSearchResults: 5`；grep 默认 20 / 最大 60；`memory_open` 80 行/30k 字符可翻页 | `tools.js:125,130,157-158,219`；`model-profiles.js:125` |
| 自动召回 | 每轮取最新 user 消息抽词，≤3 条、≤600 字符、按已展示集合去重（上限 80） | `checkpoint.js:597-622`；`docs/architecture.md:271-292` |
| 同义词/跨语言 | 只能靠可选的 query expansion（**默认关**，每次额外一次 200-token 模型调用） | `checkpoint.js:398-407` |

自测召回：私有真实档 hit@1 68% / hit@5 93%（README.md:419）；`recall-eval` real hit@1 73% / hit@5 95%（`docs/architecture.md:516`）；10M 合成 hit@1 40/40（README.md:257）。全部是自报的合成或私有夹具，无第三方复现。

## 工程质量

| 项 | 情况 |
|---|---|
| 测试 | 宣称 **365**（197 core + 39 sqlite + 50 integrity + 36 materializer + 43 audit）＋构建/一致性/召回/规模冒烟（README.md:50,415） |
| CI | 有，`.github/workflows/ci.yml`：仅 `ubuntu-latest` + Node 24，跑 build/parity/197 套件/sqlite/integrity/materializer/audit + **约 70 个 Python 回归脚本** + recall-eval + 1k 记录规模冒烟（121 行） |
| 依赖 | **零第三方 npm 依赖**；`@deepseek-ai/*` 全部是 peer 且钉死 `0.2.1-rc.3`（各包 package.json） |
| License / 文档 | MIT；README 55 KB（带大量研究结果，且诚实标注 `not evidence of savings`）；中文架构文档 84 KB 含完整 SQL schema 与预算表；CHANGELOG 63 KB；CONTRIBUTING / SECURITY / issue 模板齐 |
| 活跃度 | 2026-10-29 建仓 → 2026-11-26 最后提交，main 上 **416 次提交**；单作者两个 git 身份（`MK-Q` 91、`Mk-q-ED94` 9）；**10 个 release、20+ tag 全部停在 2026-10-30 的 v0.65.0**，之后只提交不 tag；star 3 / fork 0 / open issue 3（全是自开的「求 GPU」「求多模型数据」） |
| 仓库卫生 | 25 MB 代码却解包 38 MB；单个 `docs/assets/benchmarks/context-encoder-gpu2-weights.json` 就 **14.5 MB**，benchmark 原始数据占了绝大体积 |

**我在本机 Windows 上实跑的结果（Node 24.22.1，与宿主 24.21.0 同小版本）**：

| 项 | 结果 |
|---|---|
| `node scripts/build-bundle.mjs` + `check-bundle.mjs` | **通过**（exit 0，10 个 modules 生成且与源一致） |
| 离线 core 套件 `test/run.mjs` | **197 个中 158 通过 / 39 失败** |
| 失败归因 | 39 个全部是需要 spawn 子进程的 MCP/CLI 用例；根因已单独复现：`spawnSync(node, ['--import', '<Windows 绝对路径>'])` → `ERR_UNSUPPORTED_ESM_URL_SCHEME … Received protocol 'c:'`（`test/run.mjs:3554`）。这是 harness 的跨平台缺陷，**不是被测逻辑错** |
| `test/sqlite-consistency.mjs` | **39 个中 16 通过 / 23 失败**；失败里能看到 `expected: 'SIGKILL'`（Windows 无 SIGKILL） |
| 未跑 | integrity(50)、materializer(36)、audit(43) |

结论：工程态度是罕见的严谨（文档把每个试验的失败和未知都写清楚、benchmark 预注册、CI 覆盖广），但**只在 Linux 上被真正验证过**；Windows 上开箱即用程度明显下降。

## 相对纯归档方案的增量与负担

| 增量（纯归档做不到的） | 价值 |
|---|---|
| L1 自动驱逐：真正缩小 surface，`tokenMeter.measure()` 会下降 | 唯一能省「当前请求 token」的能力 |
| 粘性 L2/L3 分层 + session/workspace 作用域 + 敏感内容强制 L2 | 跨会话共享，且比全塞 L1 便宜 |
| 冷层无损下沉（rename、不计内容）+ 配额 GC | 容量可以做到 100M 级而不撑爆 prompt |
| 混合检索 + 每模型权重 + 正文救回 | 中文/标识符召回质量比纯 FTS 好 |
| 每轮自动召回 + 内容散列去重 | 减少「模型不知道自己有存档」的浪费 |
| Web 面板/圆环 + 9 API + `/memory` 命令 + MCP/Claude/Codex 适配器 | 人类可观测性和多客户端复用 |
| 卡片精修 + digest | 可选的模型摘要，明码标价 |

| 负担 | 说明 |
|---|---|
| 常驻 prompt：~1.4k tokens | manual + 4 schema，**开关全关也照付** |
| 开启后每变化步再 ≤1800 tokens | materializer 是本 bundle 的默认形态 |
| 每次归档一次模型调用 | `cardModel` 默认 `auto`，600 output tokens |
| 模型摘要的幻觉面 | digest 的校验只有「有没有 `ids:` 行」；card 只验 JSON 形状 —— 正是「A 记成 B」「A 加上没说过的 a」的入口 |
| 代码与耦合 | 8 行插件 / 约 470 KB JS / 3 个存储后端（DSH+MCP+CLI），绑死 DSH 0.2.1-rc.3 |
| 版本窗口 | `engines.dsh < 0.2.2`，我们升到 rc.5 就用不了 |
| 阅读成本 | 55 KB README + 几百 KB research 文档，真相散在 20 多个 md 里 |

一句话：**驱逐与归档本身是零模型的，模型摘要被挤到两个旁路里**：卡片精修默认开但可关（`cardModel: 'off'`）、批量摘要要用户同意才跑、失败就退回无损冷层。所以它并不是「必须付摘要税」的方案，但它确实把「模型摘要」当成了可接受的可选项 —— 这一点与我们「不调模型」是明确的方向分歧，而不是它没意识到成本与幻觉。

## 对我们（openseek-lcm）有什么用 / 没什么用

**值得借鉴（成本低、无方向冲突）**

| 点 | 具体 | 依据 |
|---|---|---|
| 注入前按内容散列去重 | 同一段注入文本不再重复注入（sha256 digest 比对） | `checkpoint.js:443-445` |
| 超预算直接不注入 | 渲染结果超预算就整块丢弃并告警，绝不截断成半句 | `checkpoint.js:439-442` |
| 「先归档原文，再动 surface；失败回滚」 | 可当不变量写进我们文档 | `memex-evict/index.js:203,244-250` |
| 双语容量提示 + 冷却 + 「先问用户」 | 与我们「不擅自动宿主」的纪律一致 | `checkpoint.js:559`；`docs/architecture.md:265` |
| 证据字段 + 信任标签 | `source/version/observedAt/validUntil` + `trust: untrusted` + 「记忆是数据不是指令」的 prompt 段 | `tools.js:246-264,24` |
| FTS5 trigram + LIKE 兜底腿 + 冷摘要列 | 中文子串召回可以考虑；我们先核对自己 FTS 的分词方式再决定 | `store.js:295-297,970-1008` |
| 工具 description 的省钱纪律 | 它 4 个工具约 890 tokens，我们 19 个约 1190 —— 说明描述冗长比工具数量更贵 | 两边源文件实测 |

**不建议抄**

| 点 | 原因 |
|---|---|
| L1 驱逐（改写宿主 surface） | 直接违背 openseek-lcm「只旁路保存、不替换宿主压缩器」的定位；会改变会话语义 |
| 模型摘要（card / digest） | 正是业主两条担忧的落点；而且它没有事实校验，只有 `ids:` 行结构校验 |
| 多适配器 + Web 面板 | 成本远超我们 19 个工具+双面板的现有形态 |
| 100M/10M 容量叙事 | 与我们按会话逐条归档的实际用量不匹配 |
| 直接搬代码 | peer 全钉 0.2.1-rc.3，`tokenMeter` / `systemPrompt` / compaction-prune 缝在 0.2.2-rc.5 是否兼容未知，搬过来要重写适配面 |

**如果只拿一件事**：把「注入去重 + 超预算丢弃 + 双语容量提示 + 证据/信任标签」这四点吸收；**不要**拿 L1 驱逐和模型摘要。

另有一条现实路径：它的 MCP server 可以完全绕开 DSH 版本窗口（`node packages/memex-mcp/bin/server.mjs --root <dir> --model deepseek-flash --levels l3`，`docs/install.md:22`），如果哪天要对照实验/取它的检索实现，走 MCP 比装 bundle 稳。

## 存疑与未验证

| # | 事项 | 状态 |
|---|---|---|
| 1 | 完整测试套件的真实通过率 | 只跑了 core(158/197) 与 sqlite(16/39)，且是 Windows；Linux 上 365 全绿是**作者自报**，我没复现 |
| 2 | 能否装在我们的 0.2.2-rc.5 上 | `engines.dsh` 会挡；即使给版本豁免，`tokenMeter` / `systemPrompt` / `compaction/prune` 在 rc.5 的兼容性**未验证** |
| 3 | `cardModel=auto` 的真实触发率 | 只按代码推断「每次成功归档一次」，受 `maxEnrichmentJobs: 4` 节流；实际失败率、真实会话里调了多少次**没测** |
| 4 | materializer 每步注入的真实分布 | 只有 1,643/1,681 两个均值样本，没有真实会话的分布/p95 |
| 5 | 归档正文渲染规则 | 只读了预算与截断（2 MiB 上限），`memex-checkpoint/lib/render.js` 未通读 |
| 6 | 所有 benchmark | 全部自报、合成或私有夹具，作者自己也写明「不是生产成本证据」；我**没有独立复现任何一项** |
| 7 | 提交口径 | 416 次提交 vs 贡献者接口 136，差异来自合并提交/双身份，未逐条核对 |
| 8 | `pushed_at` 2026-11-29 晚于 main 最后提交 2026-11-26 | 可能是其他分支或强制推送，未查分支列表 |
| 9 | schema token 估算 | 字符数/3.4 的近似，不是真 tokenizer 计数，偏低 |
| 10 | 我们的对比数字 | `openseek-lcm` 的 19 工具字符数同样用近似法，只看相对量级 |
| 11 | 它是否被社区采用 | 3 star、0 fork、issue 全是作者自开；`docs/upstream.md:13` 提到的 Awesome 插件列表是否收录**未查** |

**它跟 LCM 的关系**：全文检索（`(?i)lcm|voltropy|opencode|openseek` 全仓 1507 文件）**零命中** —— 没有引用 `papers.voltropy.com/LCM`，没有引用 opencode-lcm，也完全没提 openseek-lcm。它引的是另一支文献：FlexA-Mem、SimpleMem、A-MEM、LLMLingua、LongMemEval、LoCoMo（`docs/research/2026-11-16/RESEARCH.md:7-13`；`docs/context-compaction-evaluation.md:57`）。也就是说：**这是同题不同源的独立实现，不是 LCM 的移植，也不是我们的下游或上游**。

By DSH
