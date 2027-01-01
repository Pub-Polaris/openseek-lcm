# 完整配置

所有键都是可选的，缺省时回落到 `lib/config.js` 的 `DEFAULT_CONFIG`，因此 `config: {}` 也是合法的。在插件行的 `config` 里设置；下表是便于阅读的摘要，完整默认值以 `DEFAULT_CONFIG` 为准，而 [`cordis.patch.yml`](../cordis.patch.yml) 只列出多数部署实际会设置的键。

| 键 | 默认值 | 含义 |
|---|---|---|
| `storeDir` | `<DSH_HOME>/storages/dsh-plugin-lcm` | 归档目录（DSH 的插件数据区），实际打开 `<storeDir>/lcm.db`。**必须是本地路径** —— UNC（`\\server\share` 或 `//server/share`）会被拒绝，因为 SQLite 在网络文件系统上会损坏数据库。设置页只读显示当前路径（默认 / 自定义）、DB / WAL 大小与 schema / 索引版本，不提供改路径入口；搬库先用 `scripts/relocate-archive.mjs` 复制、校验并改配置，再重启 DSH。直接改 `storeDir` 不会搬数据，只会在新位置打开空库。 |
| `capture.enabled` | `true` | 捕获总开关。 |
| `capture.includeToolResults` | `true` | 是否归档工具输出。 |
| `capture.maxTextCharsPerMessage` | `60000` | 单条消息计入索引文本的上限。 |
| `automaticRetrieval.enabled` | `false` | 是否启用基于相似度的逐轮召回（默认关闭）。确定性的压缩指针与 resume note 不依赖它。 |
| `automaticRetrieval.maxChars` | `900` | 注入的召回文本硬上限。 |
| `automaticRetrieval.minTokens` | `2` | 触发召回所需的最少查询词数。 |
| `automaticRetrieval.maxMessageHits` / `automaticRetrieval.maxSummaryHits` / `automaticRetrieval.maxArtifactHits` | `2` / `1` / `1` | 各类别的配额。 |
| `automaticRetrieval.scopeOrder` | `[session, root, worktree]` | 逐级放大的阶梯，从最便宜的 scope 开始。 |
| `automaticRetrieval.scopeBudgets.session` / `automaticRetrieval.scopeBudgets.root` / `automaticRetrieval.scopeBudgets.worktree` / `automaticRetrieval.scopeBudgets.all` | `16` / `12` / `8` / `6` | 每个 scope 的候选预算。 |
| `automaticRetrieval.stop.targetHits` | `3` | 选够这么多命中即停止。 |
| `freshTailMessages` | `10` | 不参与召回的最新消息数（模型本来就看得见）。 |
| `summary.minMessagesForTransform` | `16` | 构建摘要树前所需的已归档消息数。 |
| `summary.levelSize` | `6` | 折叠进一个父节点的子节点数。 |
| `summary.summaryCharBudget` | `1500` | 单个摘要节点的字符预算。 |
| `resume.backfillEnabled` | `true` | 压缩后是否把被移除区间的尾部原文塞回上下文。 |
| `resume.backfillMessages` | `6` | 最多回填多少条被移除的消息（从最新的往前数）。 |
| `resume.backfillChars` | `1800` | 回填文本的字符上限。 |
| `resume.maxChars` | `3000` | 压缩后那一轮的注入总上限（指针＋回填＋备忘）。 |
| `systemHint` / `systemHintOrder` | `true` / `9000` | 告诉模型归档存在的提示词小节。 |
| `tools.enabled` | `true` | 是否注册 `lcm_*` 工具套件。 |
| `tools.expose` | — | 工具名白名单，用于削减每次请求的 schema token。 |
| `allowScopeAll` | `false` | 允许面向模型的工具使用跨项目的 `all` scope；面向人的 `/lcm` 命令不受影响。 |
| `retention.staleSessionDays` | 禁用 | 清理 N 天未触碰的会话。 |
| `retention.deletedSessionDays` | `30` | 会话被删除 N 天后清理。 |
| `retention.orphanBlobDays` | `14` | 无引用 blob 可被回收前的宽限期。 |
| `privacy.excludeToolPrefixes` | `[]` | 不归档来自这些前缀工具的载荷。 |
| `privacy.excludePathPatterns` | `[]` | 抑制/脱敏匹配的路径。 |
| `privacy.redactPatterns` | `[]` | 在存储前做破坏性替换（额外补充，见下一行）。 |
| `privacy.redactCredentials` | `true` | 额外套用内置的凭据形状（`sk-…`、`gh?__…`、JWT、`password: …`）。归档比会话活得久，落在里面的 token 会被再次召回，所以默认开。 |
| `source.allowModeSwitch` | `true` | 设置页那条路由是否允许切换/重装。置 `false` 只能看。 |
| `source.allowUnmerged` | `false` | 允许安装**未合并进 main** 的分支头。默认只认已合并的提交；打开等于接受供应链风险。 |
| `source.repoDir` | — | 本地检出的路径。未设置时用插件自身目录；npm 安装下它不是 git 仓库，设置页的本地切换与 GitHub 分支安装都不可用。 |
| `search.confidenceBuckets` | `[]` | 分数分桶，如 `[{min:400,label:high}]`。默认空：桶边界是在某一台机器上量出来的，写成默认等于把一份经验当通用常量。空值时结果只有 `prov=`，没有 `conf=`。 |
| `embeddings.enabled` | `false` | 摘要树的语义补位。默认关：拿不到嵌入服务时行为与今天完全一致。 |
| `embeddings.service` | `embeddings` | 提供 `embed()` 的 Cordis 服务名。运行时 `ctx.get()` 取，不写进 `inject`（否则服务缺失会让插件整体不加载）。 |
| `embeddings.dim` | `768` | 与向量行匹配用；`model` 名是回声，不作判据。 |
| `embeddings.target` | `summaries` | 向量嵌入的目标。目前只实现 `summaries`；其他值仍按 `summaries` 处理。 |
| `embeddings.batchSize` | `32` | 每轮为摘要树补向量时取多少个节点。 |
| `embeddings.minSimilarity` | `0.35` | 低于此余弦值的候选丢弃。 |
| `embeddings.maxSemanticCandidates` | `20` | 每次查询最多并入多少条语义候选。 |
| `search.artifactFallback` | `auto` | 正文被外移成 artifact 的消息怎么搜。`auto`：索引路径候选少于 3 条时直接扫 blob 正文（本机实测 145 ms / 77.7 M 字符），命中标注 `via=artifact-body`；`always`：每次搜索都扫；`off`：只搜索引。 |
| `capture.includeSystemMessages` | `false` | 是否归档 system 角色的消息。 |
| `scopeDefaults.grep` | `session` | `lcm_grep` 不传 scope 时的默认作用域。 |
| `scopeDefaults.describe` | `session` | `lcm_describe` 不传 scope 时的默认作用域。 |
| `summary.strategy` | `deterministic-v3` | 摘要算法。 |
| `summary.perMessageBudget` | `110` | 生成摘要时每条消息保留的字符预算。 |
| `partCharBudget` | `160` | 消息各 part 被截断到的字符上限。 |
| `largeContentThreshold` | `1200` | 超过此字符数的内容会被外移成 artifact。 |
| `artifactPreviewChars` | `220` | 外移后留在消息正文里的预览长度。 |
| `artifactViewChars` | `4000` | `lcm_artifact` 默认显示的正文长度。 |
| `maxRecallMessagesPerSession` | `200` | 每个会话最多保留的自动召回消息条数（防御上限）。 |
| `automaticRetrieval.stop.stopOnFirstScopeWithHits` | `false` | 某作用域有命中就停止查更宽的作用域。 |
