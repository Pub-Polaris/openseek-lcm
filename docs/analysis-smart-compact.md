# dsh-smart-compact 项目分析

结论：它把宿主压缩引擎的 `summarize()` 换成一段约 200 token 的固定模板——换窗全程零模型调用，所以上下文里**永远不会出现模型编造的摘要**；但原文它自己不存，只存在宿主会话日志里，"无损"仅指存档，上下文层面是全损的，回查要靠 agent 按 seq 主动翻。

## 它是什么

| 项 | 结论 | 证据 |
|---|---|---|
| 形态 | DSH bundle 插件，host + client 两半 | `package.json:30-41`（`dsh.bundle.patch` + `dsh.client`，platform `web`）；`src/client/index.ts`（一个输入框按钮 slot） |
| 旁路还是替换 | **替换**。它注册 `compaction` 服务单槽、接管压缩引擎；槽位已占则主动让位并降级成"只有工具+提醒" | `src/rollover.ts:329` `extends BasicCompactionEngine`；`src/index.ts:117-167` 构造 + 捕获 `service "compaction" has been registered` 后 `engineMounted = false` |
| 装 | `dsh plugin --profile web add dsh-smart-compact`（npm 0.6.3）；要求 dsh ≥ 0.1.5-rc，因为它读 `Session.snapshotEvents()` | `README.md:20-26`；`package.json:3,45-54`；`src/history.ts:40-47` |
| 额外一步 | 默认零配置，但要真正赢过官方引擎必须跑 `node scripts/write-preset-overrides.mjs --apply`，把 ptc/standard/cordis 里的 `compaction-basic` 关到用户层（0.75 vs 官方 0.8，谁先越线谁动手） | `README.md:187-199`；`cordis.patch.yml:4-5`；`src/config.ts:49-55` |
| 卸载 | 工具/监听器/引擎随插件 fiber 销毁；笔记文件留在 `notesDir` | `README.md:246-252` |

## "zero-model rollover" 怎么实现

| 环节 | 做法 | 证据 |
|---|---|---|
| 接管 | 继承宿主 `BasicCompactionEngine`，**只覆盖 `summarize()`** | `src/rollover.ts:329,453-506` |
| 不调模型 | 直接返回固定模板，并自报 `provider: 'rollover-template', model: 'none'` | `src/rollover.ts:501-505` |
| 锚点内容 | 声明旧窗已全量归档 + `Task:` / `Last action:` 两行机械推导（定长截断）+ 指向 `ctx_notes`（无笔记或笔记滞后时改指向 `ctx_history` 并打 ⚠️ STALE）+ "细节用 ctx_history 查" | `src/rollover.ts:237-271` |
| "滚"出去的是什么 | 宿主压缩事务 `selectCompactableRange(retain=0)` + `compactSurfaceRegion`：旧窗口的**上下文表面事件**被 shadow，新窗口只带一条 framed checkpoint（preamble + 模板 + 闭合标签）；最新一轮留在窗口里 | `src/rollover.ts:637-659`；`src/state.ts:88-108` |
| 指针 | 压缩事件 `compaction/summary` 里记 `shadowedSeqs` / `shadowedTokenCount`，可反查原 seq | `src/history.ts:109-126` |
| 触发①压力 | `threshold = min(ratio×window, (window − completionReserve) − 8192)`，默认 ratio 0.75 → 到线进 grace（提醒写笔记）→ 到线 +8192 强制换窗；completionReserve 取最近一次请求头的 `max_tokens` | `src/rollover.ts:578-660`；`src/budget.ts:73-114`；`src/config.ts:55,76` |
| 触发②溢出 | `CONTEXT_WINDOW_EXCEEDED` 时先换窗再重试，每回合只重试一次 | `src/index.ts:199-215` |
| 触发③模型请求 | `new_context` 只挂"待换窗"标记，本步采样完成后生效；未提交则保留重试，不静默吞 | `src/new-context.ts:12-21`；`src/index.ts:618-637` |
| 触发④人工 | `/smart-compact` 与输入框 26px 圆钮；槽位被占则 fail loud，绝不降级成摘要 | `src/command.ts:194-230`；`README.md:161-168` |
| 触发⑤退化回合 | 回合 `max-tokens` 且既无正文也无工具调用 → 先换窗再续跑（goal resume 或注入一条续跑消息），连续上限 2 次 | `src/continue.ts:1-27`；`src/config.ts:60-64` |
| 防抖 | 距上次换窗新增 < `minAddedTokens`（默认 100,000）不换，且会按可用墙封顶 | `src/config.ts:58`；`src/rollover.ts:608-636` |

**丢掉的内容还能拿回来吗？能，但靠的不是它。**

- 原文在宿主的持久化会话日志里。插件源码自己写明："Reads the durable session event stream directly — zero new storage"（`src/history.ts:3-4`）。
- 回读链路：`snapshotEvents()` 全量日志 → `shadowedSeqs` → `extractSessionEventText()`（宿主自己的文本投影）。
- 前提：会话还在、日志还在。删会话、换机器、宿主清理日志 = 不可回。它没有自己的归档库、没有独立存储、没有备份。

## 无损到什么程度（关键）

| 层面 | 是否无损 | 依据 |
|---|---|---|
| 存储 | 是（但不是它存的） | 原事件留在宿主会话日志，rollover 只在 `compaction/summary` 里记 `shadowedSeqs`（`src/history.ts:3-4,109-126`） |
| 模型上下文 | **否**。除最新一轮外全部离开窗口，只剩约 200 token 模板 | `src/rollover.ts:237-271,637-659` |
| 回读文本 | 大体是，但走宿主文本投影，不是原始 JSON | `src/history.ts:71-85`（`extractSessionEventText`，工具结果递归、request/step/header 投影为空串） |
| 跨会话 / 跨项目 | 否。所有工具以 `exec.agent.session` 为界 | `src/index.ts:51-54` |
| 删除会话后 | 否（无自有存储） | 同上 |
| 检索质量 | 弱：线性子串扫、50 命中上限、必须先用 `seq` | `src/history.ts:146-166` |

判断分两半：

- **对"编造"是无损的**：锚点是确定性模板 + 两行机械推导，零模型调用，不会把 A 记成 B，也不会 A 加上没说过的话。这是它相对"LLM 摘要压缩"的真正优势。
- **对"细节"是上下文全损**：所谓 lossless = 存档无损，不等于上下文无损。要拿回细节必须 agent 主动 `list → search → read`，每次最多 8192 token 输出。
- 两处软肋：① 锚点自己断言 "The previous window was archived in full — nothing was summarized away or lost"，这句是否一直成立取决于宿主日志保留策略，插件不掌握也无自检；② 真正承载接续状态的是 `ctx_notes`，而笔记是**模型自己写的**——幻觉只是从"摘要"转移到"笔记"，缓解手段是机械 `Task:`/`Last action:`、STALE 新鲜度门和锚点里"不要假设笔记之外的东西"。

## token 成本

它宣传的"换窗 token 成本 0"只对"零模型调用"成立；实际每请求/每窗口都有固定注入：

| 项 | 量级 | 依据 |
|---|---|---|
| 4 个工具 schema（每请求常驻） | ≈ 290 tok（1167 字符 / 4） | 按 `src/index.ts:514-637` 的定义文本自算 |
| 简报 briefing（每会话一次，注入 system prompt） | ≈ 136 tok | `src/reminder.ts:72-77`（543 字符） |
| 25/50/75% 分级提醒 | 3 × ≈47 = ≈141 tok / 会话 | `src/reminder.ts:66-70,79-81` |
| grace 提醒 | ≈ 47 tok / 窗口 | `src/reminder.ts:93-95` |
| 满窗提醒 | ≈ 87 tok / 窗口 | `src/reminder.ts:89-91` |
| 换窗锚点（framed checkpoint） | ≈ 200 tok / 窗口 | 自算 209；源码注释实测"215 estimated framed tokens"含 48 余量（`src/state.ts:105-118`） |
| 单次回查输出 | 上限 8192 tok | `src/config.ts:77`；`src/history.ts:137-142` |
| 模型调用 | 0 | `src/rollover.ts:501-505` |

它省掉的：一次 LLM 摘要要把待压缩区间**整段作为 prompt**（长会话是几十万 token 输入）再生成摘要；换窗是 0 次调用。这是真实的省钱点，量级是 2–3 个数量级。

仓库里**没有任何自身开销数字或成本模型**——README/CHANGELOG 只给窗口、阈值、真机实测，上表是我按源码估的。

## 检索与回溯

| 工具 | 动作 | 关键限制 | 证据 |
|---|---|---|---|
| `ctx_history` | `list` / `read seqs=[...]` / `search` | 单会话、子串扫、50 命中上限、read 必须给 seq、`archivedOnly` 默认 true | `src/history.ts:109-166` |
| `ctx_notes` | `write` / `append` / `read` / `search` / `list` | 每会话一个 markdown 文件，原子写；search 是逐行子串 | `src/notes.ts:44-139` |
| `get_context_remaining` | 无参 | 读 tokenMeter，给 total / window / remaining | `src/index.ts:514-534`；`src/budget.ts:95-114` |
| `new_context` | 无参 | 只挂标记，下一步生效 | `src/new-context.ts:12-21` |
| `/smart-compact` + 输入框按钮 | 人工 | 槽位被占则报 ❌，不降级 | `src/command.ts:194-230` |
| `engine-state.json` | 观测 | 只留最近 8 个会话的证据账本 | `src/state.ts:35`；`src/index.ts:261` |

没有全文索引（无 FTS / BM25 / 向量），没有跨会话检索，没有增量摘要或层级压缩。

## 工程质量与 12 star 的来源

| 项 | 事实 | 证据 |
|---|---|---|
| 版本 / 许可 | 0.6.3；BSD-3-Clause（Copyright 2026 hoyyang） | `package.json:3,29`；`LICENSE` |
| 依赖 | 运行期只 1 个 `@deepseek-ai/schemastery`；9 个 `@deepseek-ai/*` 全是 optional peer | `package.json:42-84` |
| 测试 | 12 个测试文件、**184 个 `it()`**，与 README 徽章数字完全对上；但整套测试 import 宿主 `@deepseek-ai/dsh-compaction*`/`dsh-tools` 等 peer，脱离宿主跑不起来 | `tests/*.test.ts`；我静态计数 184 |
| CI | **无**。仓库里没有 `.github/`；构建脚本是 bash（`scripts/build.sh`） | 仓库文件清单；`package.json:96` |
| 类型检查 | `strict: true`，但 `paths` 指向 `node_modules/.dsh-types/@deepseek-ai/*`（宿主类型要手工拷进去，仓库不含） | `tsconfig.json` |
| README | 311 行中文 + 29 KB 英文镜像、徽章、与官方引擎的对比表、FAQ、真机证据、127 行 CHANGELOG 带事故复盘 | `README.md`、`README.en.md`、`CHANGELOG.md` |
| 提交 | 49 次，全部 hoyyang 一人；2026-09-04 → 11-09，两波爆发（09-29 发布、11-09 v0.6.3）；仓库 09-29 才建但提交早于建库 → 先私下开发再一次性公开 | GitHub commits API |
| 发布 | npm 只有 3 个版本：0.5.2 / 0.5.3 / 0.6.3（首次发布就是 0.5.2） | registry `time` |
| issue / PR | 0 条外报 bug；唯一 1 条（#1 `rolloverCount` 不计 pressure 通路）是作者自己记的，已关；0 PR | search issues / pulls |
| 代码卫生 | 注释里留着内部事故语境：「携程-session」「landfill-project workflow」「ISS audit」 | `src/index.ts:259-260`；`src/reminder.ts:8`；`src/budget.ts:147` |

**12 star 从哪来**：

| 线索 | 事实 |
|---|---|
| 曝光面 | 至少 4–5 个社区目录收录：dsh.deepseek404.com、dshplugin.online、dshmarket.com、awesome-dsh-plugin.com、bruc3van/awesome-dsh-plugin-pro 的 catalog（后者目录里给它那行标的就是 12 stars） |
| 目录和作者的关系 | `awesome-dsh-plugin.com` 就是作者自己仓库 `hoyyang/awesome-dsh-plugin` 的 homepage；`dshmarket.com` 是它的跳转骨架页；作者还维护 `dsh-mall`（插件商场）和 `dsh-market-index`（GitHub Actions 定时抓 `#dsh-plugin` 全量仓库生成 registry） |
| 仓库自带 SEO 痕迹 | `docs/geo-queries.txt` 里躺着 10 条要覆盖的中英文检索词（"上下文窗口快满了怎么自动换窗" … "lossless context compaction without summaries"）——是关键词清单，不是文档 |
| 分发面 | npm 近 30 天下载 1,875、63 天累计 2,985（发布日 09-29 204 次，11-09 峰值 242 次）；GitHub 只有 12 star / 3 fork；作者账号 followers = 0 |
| 官方 / 榜单 | 没查到。搜索结果全是社区目录 + npm + GitHub，没有 DeepSeek 或 DSH 官方的推荐或榜单背书 |
| 同名混淆 | dsh.so 的 `dsh-smart-compact` 词条挂的是**另一个仓库** `Liangebra/dsh-smart-compact`（2026-08-15 建，package.json 也叫 `dsh-smart-compact@0.2.1`，3 star），安装指令是 `github:Liangebra/...`；npm 上这个名字的实际持有者是 hoyyang（首版 0.5.2，2026-09-29） |

判断：12 star 更像"被目录收录 + 自己就在做目录站 + 关键词优化"的结果，不是社区口碑传播（0 外报 issue、0 PR、作者 followers 0、下载量远高于 star）。**无法逐星归因**，上述只是最强的一组证据。另：3 个 fork 里 2 个的 `pushed_at` 都是 09-29T08:57（首次 npm 发布 08:37 后 20 分钟），fork 不计 star，也不构成传播证据。

## 相对我们的增量与差距

| 维度 | dsh-smart-compact | openseek-lcm（我们） |
|---|---|---|
| 定位 | 换窗引擎，替换宿主 `compaction` 单槽 | 旁路归档，不动宿主压缩 |
| 换窗时是否调模型 | 零调用 | 零调用（但宿主自己的摘要仍会调） |
| 上下文最终留下什么 | 约 200 tok 固定指针，不含任何模型生成的事实 | 宿主的 LLM 摘要（可能编造） |
| 原文存在哪 | 宿主会话日志，无自有存储 | 自有 SQLite + FTS5 |
| 回查 | 4 工具 / 单会话 / 子串 + seq | 19 工具 / scope 检索 / FTS 排序 |
| schema 常驻 | ≈ 290 tok | ≈ 2,300 tok（我按 `lib/tools.js` 实算：9185 字符） |
| 自动化 | 三带阈值、预算方程、overflow 重试、退化回合自愈 | 无（纯被动归档） |
| 安装侵入 | 要覆盖 profile preset 关掉官方 auto，还要抢单槽 | 零侵入 |
| 发布通道 | 手工发 3 个版本，无 CI | CI + OIDC provenance |

**值得抄的 4 条**：① 阈值用预算方程而不是百分比（`window − max_tokens − buffer`，`src/rollover.ts:588-600`）；② grace 带 + 催促写笔记，把"换窗前的交接"变成模型动作；③ STALE 笔记新鲜度门（笔记时间 vs 会话活动时间，机械判定）；④ 零模型锚点本身——我们完全可以给 LCM 加一个同形状的 rollover 指针，把"宿主摘要进上下文"这条编造通道直接掐掉。

**它们的短板正好是我们的长处**：没有独立存档（删会话即失忆）、没有跨会话检索、没有索引、强依赖宿主内部约定（compaction 单槽、`snapshotEvents`、preset 结构）——`CHANGELOG` 0.5.4 就记过 npm 带进旧内核导致每次换窗都 abort 的事故。

对业主两个担忧的直接回答：

1. **token**：它的额外开销是"每请求约 290 tok schema + 每窗口约 200 tok 指针"，比一次摘要调用便宜 2–3 个数量级；但"换窗 token 成本 0"不准确，指针和工具 schema 都实实在在占 token。
2. **幻觉**：锚点确实零编造；但状态载体 `ctx_notes` 是模型写的，编造只是从"摘要"转移到"笔记"；锚点那句"nothing was lost"本身也依赖宿主日志，不由它保证。

## 存疑与未验证

- 我没有安装/运行它；所有机制结论来自源码 + README/CHANGELOG，**没有真机验证**。
- 没跑测试（需要宿主 `@deepseek-ai/*` 包）。只静态确认了 184 个 `it()` 与徽章一致。
- 宿主是否长期保留被 shadow 的事件，未在 DSH 源码里验证。若宿主有日志清理，锚点的"100% 归档"会变成假话。
- 回查走的是宿主文本投影，图片/附件/结构化参数能否回读未验证；"逐字回读"只在文本事件上成立。
- 12 star 的时间线拿不到（stargazers API 返回 404）；目录收录与星数的因果只是推断。
- 与当前 dsh 0.2.2-rc.5 的运行时兼容性未验证；`CHANGELOG` 自己记过 dsh 0.2.1-rc.2 的 overflow 分类 bug（`0.6.1` 条目）。
- `docs/geo-queries.txt` 的用途是按文件内容判断的（10 条检索词），作者没有说明。

By DSH
