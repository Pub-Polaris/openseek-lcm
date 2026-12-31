# LCM 十个月之后：上下文记忆与检索路线研究报告

> 面向 openseek-lcm 0.8.0+ 的技术路线评估（无 emb 版）

- **日期**：2027-01-01
- **评估对象**：openseek-lcm 0.7.2（零依赖 DSH 插件；单文件 SQLite 归档）
- **基线论文**：LCM: Lossless Context Management（arXiv:2605.04050，2026-02-14）
- **文档版本**：v1.0 · 公开版（不含本机路径、凭据与第三方私有实现细节）

> 本报告在“嵌入小工具（emb）已放弃”的前提下完成；不依赖任何嵌入模型、嵌入服务或向量索引。

## 摘要

2026 年 2 月 14 日的 LCM 论文把长上下文记忆从“压缩一段对话”推进到“引擎管理的确定性层级记忆”。十个月过去，后续工作补上了原论文没回答的三个问题：**怎么证明无损、怎么不把规则压没、怎么让检索可审计**。与此同时，本项目自己的测量表明，当前性能瓶颈不在 FTS5 的查询速度，而在仍留在主线程的兜底扫描、整树重写、索引重建与写放大。

> **核心结论**

> - **原论文的骨架没过时，但重点已从“压缩”转向“可证明的无损 + 类型化保留 + 可审计检索”。**
> - **不要为了性能换掉 FTS5。** 实测 FTS 查询 0.1–8 ms；慢的是 0.34–0.74 s 的兜底 `LIKE`、209 ms 的摘要重写、20.5 s 的全量索引重建与 696 MiB 的索引体积。先把 FTS5 的存储/重建方式现代化、把重活搬出主线程，回报远高于换引擎。
> - **没有单一更好的引擎。** 2026 年的多引擎与混合研究指向：词法（FTS5/BM25）作底座、按覆盖度路由；外部引擎只在特定吞吐指标上占优，代价是原生依赖或常驻进程，与零依赖、单文件归档契约冲突。
> - **在 emb 已放弃的前提下，最先该做的是类型化保留、可审计检索与无损出现合同。** 它们不需要嵌入模型，却能直接改善“规则有没有丢、答案找不找得到、存储是否可信”。
> - **建议路线：** 0.8.0 性能主战（单写者 worker + 并行读池 + FTS5 v2 蓝绿重建 + 增量摘要）；0.8.x 无损合同（occurrence audit）；0.9 检索质量（类型化保留 + 结构化/可审计过滤）。

**报告结构**：§1 研究范围与前提；§2 我们的基线与被忽略的重路径；§3 LCM 之后的 2026 工作地图；§4 FTS5 之外的方案评估；§5 无 emb 下什么可能比 emb 更好；§6 三条路线建议；§7 风险与不做；§8 结语；§9 参考文献；附录 A 术语表，附录 B 数据来源与复现。

## 1. 研究范围与前提

### 1.1 前提：嵌入小工具已放弃，本报告不依赖它

原计划中的**嵌入小工具（emb）**已经放弃，本报告按“没有 emb”的前提撰写：不把嵌入模型、嵌入服务、向量索引列为方案组成、对比基线或路线图依赖。仓库中过去关于嵌入的评估只作为历史背景，不再是待接入的接口。

因此，报告评估的是：在**零运行时依赖、单文件 SQLite 归档、DSH Host 单线程事件循环**这三个约束不放松的前提下，`openseek-lcm` 下一阶段如何同时做到更快、更安全，并且至少三周不出现让用户想卸载的性能问题。

### 1.2 证据来源与边界

- **自有实测**：0.7.2 在当前 1.17 GiB 归档副本上的读数（`docs/performance.md`，`test/manual/bench-archive.mjs` 可复现）；线上库全程只读打开，副本用完即删。
- **代码审计**：对 0.7.2 的主线程路径逐项排查（见 §2.2）；所有瓶颈判断以代码路径 + 实测为准，不以论文或直觉替代。
- **公开文献**：检索并阅读 2026-02-14 至 2027-01-01 的论文/报告摘要与公开页面。外部数字均为作者报告值，**本报告没有独立复现它们**；其中个别工作作者自己也标注了初步性（见 §3）。
- **不做的事**：不为了报告去改 DSH 或第三方源码；不引用未公开的他人实现细节；不对归档做任何写操作测试。

## 2. 我们的基线：瓶颈在哪里

### 2.1 0.7.2 读数（1.17 GiB 快照）

对象为约 180 个会话、约 9.7 万条消息、约 1.9 万个摘要节点、3 万余个 artifact 的归档副本；写侧测试在 SQLite 在线备份 API 生成的一致副本上进行，线上库只读打开。

**表 1　0.7.2 关键性能读数（2027-01-01 实测）**

| 指标 | 实测 | 说明 |
|---|---|---|
| FTS 查询（常见到高频，LIMIT 200） | 0.1–8 ms | 词法索引本身不是瓶颈 |
| 兜底消息 `LIKE` 扫描（LIMIT 120） | 338–546 ms | 主线程同步时直接卡 Host；现走只读 worker |
| 兜底 artifact 正文 `LIKE` 扫描（LIMIT 50） | 605–737 ms | 正文占约 136 MiB，不进入 FTS |
| 最大会话追加 1 条后的摘要重建 | 209 ms（旧整树重写 2,463 ms） | 增量后仍读 3 万行元数据；且在捕获循环主线程上触发 |
| 旧索引规则升级后的 FTS 全量重建 | 20.5 s（worker 中） | 期间搜索降级；旧索引规则每次升级只应触发一次 |
| 数据库体积 / 其中 FTS | 1,176.2 MiB / 约 696 MiB | `_content` 副本约 192 MiB；`summary_fts` 占 238 MiB |
| `PRAGMA quick_check` / `compact apply` | 13.5 s / 9.9 s（worker） | 期间主线程 5 ms 定时器最大间隔 36.6 / 27.5 ms（已不阻塞） |

**结论：不是 FTS5 太慢，是我们的用法与周边路径太慢。** 检索慢在兜底扫描（0.34–0.74 s），重建慢在索引体积与逐行写入，体积大在手工 n-gram 展开后的 FTS 数据与 `_content` 副本，阻塞来自仍留在主线程的同步 `node:sqlite` 调用。

### 2.2 仍藏在主线程的同步重路径（0.7.2 审计）

**表 2　主线程审计：仍可能让 Host 卡顿的路径**

| 位置 | 现状 | 风险 |
|---|---|---|
| `/lcm quick`（`lib/commands.js` `renderQuick`） | 同步调用 `store.grep`，可能触发两条 `LIKE` 兜底扫描 | 稀有查询 0.6–1.2 s 主线程阻塞 |
| `lcm_expand` / `/lcm expand` | 工具/命令及 `expand` 自身同步 `buildSummaries` | 大会话 200 ms 级主线程停顿 |
| `lcm_export_snapshot` / `lcm_import_snapshot` | 工具在主线程同步执行；导入还会 `force` 重建摘要 | 快照大时秒级阻塞 |
| `ensureCaptured` 首次回填 | 把整段历史一次性 `store.capture` 在主线程 | 首次打开旧会话可能秒级阻塞 |
| 捕获循环每 60 s 重建摘要 | `createCaptureLoop` 在主线程 `buildSummaries` | 活动大会话周期性 200 ms 停顿 |
| 维护 worker 持写事务时主机侧写入 | `node:sqlite` 同步等待 `busy_timeout`（最长 15 s） | VACUUM 期间 pin/unpin 等小写可能卡住主线程 |

这些路径正是“怒卸插件”的来源：不是平均性能差，而是**在用户正在对话时突然卡一下**。所以 0.8.0 的第一目标应是：Host 线程不再执行任何可能超过毫秒级预算的 SQLite 操作——主机连接只读（`PRAGMA query_only = ON`）、所有写只经过一个常驻 writer worker、兜底扫描与重建走只读 worker 池；而不是先换一个更花哨的索引引擎。

## 3. LCM 之后：2026-02 至 2027-01 的工作地图

### 3.1 原论文：确定性递归的两个半边

**LCM: Lossless Context Management**（Clint Ehrlich、Theodore Blackman，arXiv:2605.04050，2026-02-14 提交）提出一个确定性的长上下文记忆架构，把 RLM（Recursive Language Models）式的符号递归拆成两个引擎管理的机制：

- **递归上下文压缩**：层级摘要 DAG 自动压缩较旧的消息，同时为每条原文保留无损指针；摘要可以逐层展开回原文。
- **递归任务划分**：引擎管理的并行原语（如 LLM-Map）取代模型自己写的循环，获得终止性保证、短任务零额外开销与全部历史状态的可取回。
- 论文报告：搭配 Opus 4.6 时，LCM 增强的编码代理 Volt 在 OOLONG 长上下文评测上超过 Claude Code，且在 32K–1M token 各长度上都领先。

我们实现的是前一半（摘要树、确定性压缩、指针、resume note、grep/expand/artifact/召回）；后一半（引擎管理的任务划分）尚未做。十个月后的新工作没有否定这篇论文，而是集中攻它的空白：**无损如何证明、压缩如何不伤规则、检索如何可信且可审计。**

### 3.2 新工作地图

**表 3　2026 年与 LCM 直接相关的公开工作（据论文摘要/公开页面整理）**

| 工作与时间 | 核心贡献 | 对我们的意义 |
|---|---|---|
| **Lossless Is Not a Benchmark Score: An Occurrence Contract and Storage Audit for Agent Memory** Andrew Ryan，arXiv:2612.25039，2026-12-15 | 把“无损”定义为**出现次数合同**：宿主 transcript 的每个 occurrence 都入库、replay 不产生重复、拿不准时存带标记副本而不是静默丢；对 LCM-X 做存储审计，报告了 changed reply 漏存、以及 retry/undo/外部投递留下的第二份副本。 | **最该吸收**：`lcm_doctor` 需要 occurrence audit，而不是只查 FTS/摘要一致性；我们的“无损”也要可证明。 |
| **MemRefine: LLM-Guided Compression for Long-Term Agent Memory** arXiv:2606.13177，2026-06-11 | 存储预算下的记忆整理：相似度只提供候选对，删/并/留由 LLM 按事实内容裁决，迭代到预算内；在多个记忆框架和长期对话基准上保持下游表现。 | 指出我们的 retention/GC 只看年龄与引用计数的不足：可为**离线、opt-in** 的信息价值整理提供思路，不应自动删除。 |
| **The Compaction Cliff in Long-Running AI Agent Memory / Knowledge Triage** arXiv:2608.22752，CIKM 2026 | 发现类型盲压缩的“压缩悬崖”：生产 prompt 一轮后安全规则仅存 53%，五轮后 10%。提出五类知识（约束/流程/信念/偏好/情景）与三种确定性算子：TypeCompact、TypeDecompose、TypeRetrieve；报告 TypeCompact 在每档保持的约束多 2–4 倍，TypeRetrieve 的 recall@50 达 100% vs 73%。 | 我们的摘要树目前类型盲：用户规则/约束可能被折叠丢失。可先用轻量分类把约束/流程逐字保留并优先检索，不必上 LLM。 |
| **Memory for Autonomous LLM Agents: Mechanisms, Evaluation, and Emerging Frontiers** arXiv:2603.07670，2026-03-08 | 把 agent memory 形式化为 write–manage–read 循环；五大机制族：上下文内压缩、检索增强存储、反思、自改、层级虚拟上下文、策略学习管理；评测从静态回忆走向多会话 agentic；开放问题包括持续整合、因果检索、可信反思、学会遗忘。 | 提醒评测不能只报延迟；要报“真实多轮任务里找没找到、规则保没保住”。 |
| **TAGGRAPH v2: Hierarchical 5W Filtering for Auditable Agent Memory Retrieval** arXiv:2612.36145，2026-12-22 | 给记忆打 Who/What/When/Where/Why/Extra 层级标签；候选准入、排序、整段打包显式可审计。作者报告在 325 条 Qwen 摄入的 LongMemEval-S 清理问题上 QA 准确率 84.62%，对比 BM25 76.62%、MiniLM dense 74.46%、hybrid 81.85%；同时注明部分评测题曾参与早期过滤器开发，结果偏初步。 | 方向正确：检索质量不仅靠换索引，**结构化过滤 + 阶段可解释**同样关键；数字需在自己的语料上验证。 |
| **On-Device, Privacy-Preserving Knowledge Retrieval for Context-Aware Assistants: A Multi-Engine Embedded-Retrieval Characterization** Zenodo 23127992，2026-10-04 | 在离线、内存受限设备上系统比较 SQLite/FTS5、DuckDB-FTS、内存 BM25、线性扫描、MiniLM+HNSW、sqlite-vec，以及按覆盖度路由的混合（coverage-gated router）；同时看延迟、构建时间、体积与检索质量，并提供增量更新测试与复现包。 | 没有单一赢家；**按覆盖度路由**比盲目换引擎更现实；FTS5 仍是嵌入式词法检索的强基线。 |
| **Recursion as Window Relief: A Controlled 2×2 Factorial of Recursive Language Models and Prompt Compression** NeurIPS 2026 | 2×2 因子实验：递归语言模型 × prompt 压缩。有损压缩导致读者更多重读/重查，反而更消耗工具调用预算。 | 反向验证“摘要 + 无损指针”比纯有损压缩稳；不能只靠丢信息省上下文。 |

**外部数字的使用注意**：表 3 中论文报告的数字（如 53%/10%、84.62% 等）是对应作者在其语料与设置下的结果，不是我们复现的读数；尤其 TAGGRAPH v2 作者自述了评测集污染风险。本报告只用它们说明方向，不拿它们替代我们的基准。

### 3.3 三个缺口，比换引擎更重要

- **可证明的无损**（arXiv:2612.25039）：宿主会 replay/retry/merge/重启 transcript；插件不是 transcript 的 owner。要声明“无损”，需要一份可审计的出现合同，而不是一句标语或检索分数。
- **类型化保留**（arXiv:2608.22752）：安全规则与情景日志不应同速率压缩；规则需要逐字保留，检索需要优先级而不只是相关性。我们的确定性摘要树目前是类型盲的。
- **可审计、结构化的检索**（arXiv:2612.36145、Zenodo 23127992）：检索应能解释候选为何进入、来自何处、覆盖了什么；词法与语义应按覆盖度路由，而不是互相替代。

## 4. FTS5 之外：方案评估

### 4.1 先分清指标：为什么“换引擎”大概率不划算

“更快”至少有五种含义：查询 p95、构建/重建时间、写入放大、磁盘体积、检索质量。FTS5 在查询 p95 上已经 0.1–8 ms；换到一个微基准里查询快 2–5 倍的引擎，对我们端到端收益很小，却会触碰零依赖、单文件归档、事务一致性与备份/迁移的契约。真正影响用户的是 §2 的兜底扫描、重建、索引体积和主线程停顿。

外部引擎确实有参考价值：例如 WARM 项目自报的对比显示自研/Rust 引擎在单线程 QPS 与 p99 上优于 SQLite FTS5（[9]）；但这是微基准，不是我们归档上的端到端结果，也不是本报告复现的数据。把它当参照，不当承诺。

### 4.2 候选方案逐项

**表 4　FTS5 之外的候选路线评估**

| 路线 | 可能收益 | 代价 / 冲突 | 结论 |
|---|---|---|---|
| **FTS5 v2 深用**：`contentless_delete=1`、`columnsize=0`、rowid 对齐、批量写入、蓝绿世代重建 | 去掉约 192 MiB `_content`；少写一份文本；重建期旧索引持续服务；零依赖 | 一次索引格式迁移（本机 SQLite 3.53.4 已实测支持） | **首选，0.8.0 实施** |
| **压缩全文索引**：后缀数组、FM-index、r-index、wavelet tree | 任意长度子串无需 n-gram 爆炸；对中文/符号天然；空间与查询可很美 | 动态更新、崩溃恢复、纯 JS 实现复杂度高；需要自己保证事务与重建 | 研究 spike，不默认替换 |
| **常驻内存 BM25 倒排（JS/WASM）** | 查询亚毫秒；可并行构建、压缩倒排 | 内存常驻、冷启动、与 SQLite 事务一致性需自建；只能做派生缓存 | 只作为基准对照 |
| **DuckDB-FTS** | 列存批量构建快；分析型查询强 | 另一套原生引擎、文件格式与运维模型；和当前 WAL/备份/迁移契约割裂 | 不替代；可作对照 |
| **Tantivy / Lucene / Meilisearch / Quickwit / Typesense** | 成熟 BM25、位置索引、段合并；大规模吞吐强 | 原生库或外部进程；内存、打包、运维、零依赖契约 | 可选 sidecar 适配器，不进默认发行 |
| **sqlite-vec + 本地嵌入 / hybrid（RRF、coverage-gated）** | 补词法盲区；公开研究显示混合/路由在部分基准上更好 | 需要模型/服务或原生扩展；我们的嵌入小工具已放弃；历史自有评估也未证明能替代精确命中 | **当前不做**；未来若有零依赖低成本替代，再按同一门槛评估 |
| **学习稀疏（SPLADE）/ 后期交互（ColBERT）** | 检索质量强 | 模型推理与存储成本高，与本地零延迟/零依赖冲突 | 仅文献跟踪 |
| **图/标签记忆（TagGraph、GraphRAG）** | 召回质量与可审计性 | 属查询/组织层，不是更快的存储引擎 | 并入 0.9 检索质量方向 |

### 4.3 如果真要换引擎：硬门槛

任何替代 FTS5 的提案，必须用同一份归档副本、同一组查询（含两字中文词、标识符、路径、长英文词）完成对照，且六项全部不输：

- **端到端**查询 p95/p99（不是单 SQL QPS）；
- **构建/重建时间**与写放大（含升级迁移）；
- **磁盘体积**（共享归档中的净增）；
- **检索质量**：自有查询集的 recall@5 与人工可复核性；
- **崩溃/中断恢复**：重建中途被杀、旧索引仍可用；
- **零依赖与单文件契约**：备份、迁移脚本、单文件恢复仍然成立。

结论：在可预见的一轮优化中，**没有 FTS5 之外的方案能在这六项上同时赢**。因此 0.8.0 采用 FTS5 v2 深用；压缩全文索引与内存 BM25 只作为有边界的研究 spike，外部引擎仅作为基准参照。

## 5. 无 emb 下，什么可能比 emb 更好

emb 已放弃，因此这里不提出任何“接入嵌入”的建议。仓库保留的嵌入评估历史（`docs/analysis-local-embeddings.md`）只说明一件事：语义补位曾在摘要层带来区域召回增益（region recall@5 约 69%），但在消息级精确查找上并未证明可以替代词法；而我们的真实查询里，标识符、路径、错误码、两字中文词占比很高。**停掉 emb 不会让这套系统退步；它本来就不是主路径。**

在“不用嵌入”的前提下，下面四个方向可能比一个嵌入小工具更有价值：

#### 5.1 类型化保留（吸收 Knowledge Triage）

把“约束/流程”与“情景日志/偏好”分开：约束与流程在摘要中逐字保留、在检索中优先于纯相关性；情景日志可压缩、可丢弃。第一版用确定性启发式（规则模式、命令、否定词/必须词、来源角色）即可，不需要 LLM；需要测量的是“约束在摘要后是否仍可逐字取回”。

#### 5.2 可审计的检索与结构化过滤（吸收 TagGraph 思路）

给消息/摘要补上结构化维度：角色、工具名、时间、来源域、作用域（session/root/worktree），结果输出“为什么被选中、覆盖了什么、是否来自 artifact 正文”。这是可解释性与召回质量的提升，不依赖任何外部模型；`lcm_grep` 的调用契约保持兼容，只新增信息。

#### 5.3 无损出现合同与存储审计（吸收 LCM-X）

把“无损”落到可检查的合同：每条宿主 transcript occurrence 都能在归档中找到唯一对应；replay 不产生新副本；retry/undo/外部投递造成的重复必须带标记而不是静默存在；删除/重捕可对账。`lcm_doctor` 增加 occurrence audit，并把这些场景做成可重复测试夹具。这是比 embedding 更直接的“安全”投资。

#### 5.4 存储预算整理（吸收 MemRefine；opt-in）

当存储有预算时，整理记忆不应只看年龄：可由相似度提出候选（例如重复摘要、同主题旧节点），再由确定的规则或可选的人工/LLM 判定保留、合并或删除；默认关闭、只离线执行、不自动删。

这四个方向都**不需要嵌入模型**，且可与 FTS5 v2 的零依赖架构共存。它们能否“比 emb 更好”不需要现在下结论——用自有查询集与真实任务评测：召回、规则保留率、审计通过率、延迟与调用次数；达到门槛才纳入默认能力。

## 6. 建议路线：性能主战 + 安全/质量双轨

### 6.1 0.8.0：零阻塞归档服务（性能主战）

目标是把 Host 主线程变成纯编排：所有写入只经过一个常驻 writer worker，主机连接只读（`PRAGMA query_only = ON`）；兜底扫描由只读 scan pool 并行执行；FTS 重建改成蓝绿世代（旧索引继续服务，新索引建完原子切换）；摘要树维持增量更新并用覆盖索引消除元数据扫描。

![图 1　0.8.0 目标架构：主机只读、单写者、并行读池、蓝绿索引](architecture-080.png)

*图 1　0.8.0 目标架构：主机只读、单写者、并行读池、蓝绿索引*

**表 5　0.8.0 关键目标（以 0.7.2 当前快照为基线）**

| 场景 | 0.7.2 基线 | 0.8.0 目标 |
|---|---|---|
| 稀有 `lcm_grep`（触发两条兜底）墙钟 p95 | 587 ms | ≤ 250 ms（≥57% 更快） |
| 最大会话追加后的摘要重建 | 209 ms，主线程 | ≤ 80 ms，主线程 0 ms |
| 启动期 FTS 全量重建 | 20.5 s，期间搜索降级 | ≤ 8 s，搜索零降级窗口 |
| 首次补齐 30k 条历史 | 整段同步捕获在主线程 | 主线程 0 ms；墙钟 ≤ 基线 49% |
| 维护期间主机写锁等待 | 可能达 15 s（同步 busy wait） | 0 ms（主机无写连接） |
| 数据库体积 | 1,176.2 MiB | ≤ 1,000 MiB（约 -15%） |

护栏：主线程造成的 event-loop stall p99 ≤ 16 ms、max ≤ 50 ms；任何 worker 超时/崩溃都降级但不回主线程扫描；`lcm_status` 暴露各路径 p50/p95/max 与慢操作；用 2× 归档规模压力测试证明至少 2× 余量。

### 6.2 0.8.x：把无损变成合同

- `lcm_doctor` 增加 occurrence audit：宿主 transcript ↔ 归档逐条对账；漏存/重复/被标记副本可报告；
- 回归夹具覆盖 replay、retry、undo、fork、删除重捕、外部投递六类事件；
- 保留“拿不准就存带标记副本”的策略，不做静默去重或静默丢弃；
- 审计只读、不自动修复需要人工判断的丢失；修复类操作保持显式 apply。

### 6.3 0.9：检索质量与可审计性

- **类型化保留**：约束/流程类内容在摘要中逐字保留，检索时优先于纯相关性；先启发式，LLM 仅在明确收益后可选。
- **结构化过滤**：角色/工具/时间/来源/作用域过滤与可解释覆盖度，兼容现有工具参数与返回，只做增量字段。
- **检索阶段输出**：被召回候选为什么入选、来自摘要/消息/artifact 哪一层、指向什么原文，支持人工复核。
- **存储预算整理**：相似度提议候选 + 可选人工/LLM 判定，offline、opt-in、绝不自动删。
- **研究雷达**：每月扫 arXiv cs.AI/cs.CL/cs.IR 与 CIKM/SIGIR/NeurIPS/ACL；每项新方法先写结论、适用条件、基准；不进主线的写入“不做/观察”清单。

## 7. 风险与不做

**表 6　风险与边界**

| 项 | 说明 |
|---|---|
| 不换默认引擎 | 不引入原生依赖、常驻服务或外部搜索引擎作为默认后端；FTS5 仍是默认词法引擎。 |
| 不依赖 emb | emb 小工具已放弃；不把任何嵌入模型/服务/向量索引作为路线依赖。 |
| 外部研究数字 | 仅作方向证据；未独立复现，不写进性能承诺或发布说明。 |
| 数据安全 | 不自动删会话/摘要；不修改 DSH 内部状态；线上归档只读；探针副本只在非系统盘且用完删除。 |
| FTS v2 迁移 | 蓝绿世代、旧索引保留到新索引校验通过；失败丢弃新表、下次重试；`lcm_doctor` 可报告可修。 |
| 范围蔓延 | 0.8.0 只做性能与结构安全；类型化/审计/整理进入 0.8.x/0.9，各自独立验收。 |

## 8. 结语

LCM 论文 2026 年 2 月的骨架没有过时；它只是还没回答“如何证明自己没丢、如何不把规则压没、如何让检索可信”。这十个月的新工作正好补的是这三处，而不是提供一个可以替代 FTS5 的开关。我们的下一步因此不是“换引擎”，而是：**让索引与写入路径现代化，让 Host 永不阻塞，让无损、规则保留与检索可审计成为可验证的契约。**emb 的放弃不会削弱这份路线，反而让目标更专注：在没有嵌入工具的约束下，先把本地、零依赖的确定性能力做到又现代又安全。

---

## 9. 参考文献

1. Ehrlich, C.; Blackman, T. LCM: Lossless Context Management. arXiv:2605.04050, submitted 14 Feb 2026 (cs.AI; cs.PL; cs.SE). <https://arxiv.org/abs/2605.04050>
2. Ryan, A. Lossless Is Not a Benchmark Score: An Occurrence Contract and Storage Audit for Agent Memory. arXiv:2612.25039, 15 Dec 2026. <https://arxiv.org/abs/2612.25039>
3. Kim, M.; Baek, J.; Jeong, S.; Hwang, S. J. MemRefine: LLM-Guided Compression for Long-Term Agent Memory. arXiv:2606.13177, 11 Jun 2026. <https://arxiv.org/abs/2606.13177>
4. Zerhoudi, S.; Mitrović, J.; Granitzer, M. The Compaction Cliff in Long-Running AI Agent Memory. arXiv:2608.22752; CIKM 2026. DOI: 10.1145/3799682.3840567. <https://ar5iv.labs.arxiv.org/html/2608.22752>
5. Du, P. Memory for Autonomous LLM Agents: Mechanisms, Evaluation, and Emerging Frontiers. arXiv:2603.07670, 8 Mar 2026. <https://export.arxiv.org/abs/2603.07670>
6. Chen, Y.-S.; et al. TAGGRAPH v2: Hierarchical 5W Filtering for Auditable Agent Memory Retrieval. arXiv:2612.36145, 22 Dec 2026. <https://export.arxiv.org/abs/2612.36145>
7. On-Device, Privacy-Preserving Knowledge Retrieval for Context-Aware Assistants: A Multi-Engine Embedded-Retrieval Characterization (Replication Package). Zenodo record 23127992, 4 Oct 2026. <https://zenodo.org/records/23127992>
8. Recursion as Window Relief: A Controlled 2×2 Factorial of Recursive Language Models and Prompt Compression. NeurIPS 2026 (presentation page). <https://neurips.cc/virtual/2026/loc/atlanta/170700>
9. writerslogic/warm. Benchmark comparison: WARM vs SQLite FTS5 vs Lucene vs Tantivy (third-party, self-reported microbenchmark). GitHub. <https://github.com/writerslogic/warm/blob/main/docs/benchmarks/COMPARISON.md>
10. ElectricSheep, lcm-x: Lossless Context Memory eXtension for Hermes Agent (repository cited by arXiv:2612.25039). <https://github.com/electricsheephq/lcm-x>

## 附录 A　术语表

**表 A1　本报告术语**

| 术语 | 含义 |
|---|---|
| LCM | Lossless Context Management；层级摘要 DAG + 无损原文指针 + 递归任务划分（本报告基线论文）。 |
| 摘要 DAG | 把消息按层级折叠成摘要节点、保留指向原文/子节点的可遍历结构；本插件的 `summary_nodes`/`summary_edges`。 |
| Occurrence contract | 出现次数合同：transcript 的每个 occurrence 必须入库；replay 不新增；不确定时保存带标记副本而非静默丢弃。 |
| TypeCompact / TypeRetrieve | Knowledge Triage 的算子：按知识类型保真压缩；检索时先把范围内约束置顶（不靠相关性）。 |
| FTS5 contentless_delete | SQLite FTS5 只存索引不存原文列的选项；`contentless_delete=1` 支持删除/更新，查询通过 rowid 回主表取内容。 |
| 蓝绿索引 | 同时维护两套 FTS 世代（A/B），在空闲世代重建，校验通过后原子切换 `fts_generation`，再清理旧世代。 |
| `PRAGMA query_only` | SQLite 连接级只读保护：主机连接打开后即生效，任何写尝试立即报错而不是等待锁。 |
| coverage-gated router | 按词法检索的覆盖度决定是否/如何路由到其他检索信号，而不是对所有查询无差别合并。 |

## 附录 B　数据来源与复现

- 自有性能读数与复现脚本：`docs/performance.md`、`test/manual/bench-archive.mjs`（读只读源、写侧只在 `--copy` 指定的非系统盘副本上执行，副本用完删除）。
- 基线快照：openseek-lcm 0.7.2 时的归档副本，约 1.17 GiB；线上库全程只读打开。
- 代码路径审计：`lib/commands.js`（`renderQuick`）、`lib/tools.js`、`lib/store/summaries.js`、`lib/store/search.js`、`lib/lifecycle/capture.js`、`lib/maintenance/*`。
- 外部文献：见 §9 的 10 条链接；所有外部数字均为作者报告值，未在本报告内复现。
- 本报告不含本机路径、凭据或第三方私有实现细节；对外可发布。

By DSH
