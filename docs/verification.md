# 验证

三个零依赖套件，不需要真实 profile。需要 Node ≥ 22.5（`node:sqlite`）；Host 自带的运行时 Node 同样可用。

```powershell
node test/smoke.mjs    # 归档管线、搜索、迁移、维护
node test/recall.mjs   # 召回决策
node test/plugin.mjs   # 假 Cordis 宿主跑 apply() 与 HTTP 路由
```

每个套件逐项打印 `ok`，全部通过时退出码为 0。项数以套件输出为准，不在这里写死。

`test/smoke.mjs` 用合成的 Harness 形状会话事件，在一次性数据库上跑通整条归档管线。

覆盖：捕获与幂等重捕、artifact 外移与入库前脱敏、n-gram 检索原语（`explodeForIndex`、`buildFtsQuery`）、全部四个 scope、摘要树的确定性、纯 FTS 检索（证明走的是索引路径而非回退路径）、CJK 检索、短词扫描回退、摘要子树限定、渐进展开、自动召回边界、resume note、pin、blob 统计、doctor 修复、保留策略的 dry-run 与 apply 之别、压缩、快照往返、工具载荷排除、源码切换的守卫与拒绝，以及搜索索引在记录版本过期时的重建。

`test/recall.mjs` 覆盖那个"最不需要真实 Harness、却最需要测试"的决策：对已注入上下文的锚点选择、拒绝续跑批次、解析所属 Agent 的三种来源（包括会抛异常的 scope）、注入边界与标记、resume note 升级恰好被消费一次，以及合并计划时不丢失该步 decision 的其余部分。

`test/plugin.mjs` 是不重启而最接近实机运行的东西：它完全按加载器的方式导入 `index.js`，对一个小型假 Cordis 宿主执行 `apply()`，然后断言每个注册都发生在同步路径上、19 个 `lcm_*` 工具都带可用 schema、系统提示是配置顺序上的一个非插值小节、分域监听器都以 `global: true` 订阅、实时 `session/event` 是被缓冲而非就地写入、一次工具调用会回填归档、真实的 `agent/pre-step` 分发会注入带标记的召回上下文并保留 decision 的其余部分，以及 `/lcm` 定义满足命令注册表契约（名称形状、非空描述、非空 input 提示、handler 为函数），包括注册表实际交付的 raw input 形态 —— 分隔空格包含在内。

## 线上归档读数（2026-11-14）

```
schema_version=4        fts_available=true      capture_failures=0
session_count=131       message_count=45022     summary_nodes=8858
artifacts=13467         artifact_blobs=13395    orphan_blobs=283
db_bytes=375 MiB        wal_bytes=21.8 MiB      total=396.8 MiB
```

## 指针命中率（`recall_*` 四个读数）

压缩后注入的指针到底有没有被用上，是可以数的，不必猜。`lcm_status` 给出：

```
recall_injections=N      recall_followed=M
recall_hit_rate=M/N      recall_window_messages=200
```

口径：一次注入记为一次；注入之后 **200 条消息内**出现任意 `lcm_*` 工具调用，记为一次「跟进了」。工具名从 assistant 消息的 `tool-call` 块读（归档里没有独立的 tool-call 表）。

**这是给改动做依据的读数，不是 KPI。** 命中率低说明指针没被读到/没被信；命中率高也不代表指针对 —— 模型可能本来就要搜。

2026-11-30 首次装上时读数为 0：该版本之前没有任何注入被记录，历史不可追。往后每个压缩都会被计入。

## 测试往哪写

临时数据库落在**仓库自己的盘**：默认 `<repo>/.tmp/`（已 gitignore），可用 `DSH_LCM_TEST_TMP` 覆盖。

原先用 `os.tmpdir()`，也就是系统盘。实测 773 个目录、**50.4 MB** 积在 `C:\Users\<user>\AppData\Local\Temp` —— 而归档正是因为这个盘的寿命才迁走的。改完之后跑一轮，系统盘新增 0 个目录。

## 清理归档的正确顺序

`lcm_doctor apply=true` 修派生层 → `lcm_pin_session` 固定必须保留的会话 → `lcm_retention_prune` 按阈值清掉陈旧会话 → `lcm_blob_gc apply=true` 分批回收孤儿 blob → `lcm_compact apply=true` 剪枝 + VACUUM。

`reclaimed` 是 `db + wal + shm` 文件总大小的净变化。若没有真正删掉能释放页的数据，VACUUM 后仍可能是 `0 B`，这不是失败。compact 只剪 `turn/start`、`turn/end`、`compaction/summary`，不含 `compaction/start` / `compaction/end`；要看到文件缩小，先用保留策略或孤儿回收真正删掉数据，再压缩。设置页的孤儿回收可选每次 20 / 50 个，或一次清空全部合格项（分批，最多 5000 个）。

一次实测（2026-10-08，旧归档）：按 2 天阈值清掉 12 个会话（−962 条消息、−283 个 artifact），随后 `lcm_compact apply=true` **一次回收 12.4 MiB**；清理前 42 个会话、12,527 条消息、104.9 MiB。

## 历史

- **schema v2 → v3 的检索索引迁移**在归档副本上测量：9,625 篇文档在激活期间用 1.7 秒重建索引，之后 `召回`、`诊断`、`召回诊断`、`归档` —— 每个都是两字中文词 —— 全部仅凭索引即命中（`allowScan: false`），而 `看下召回诊断` 的自动召回从 0 命中变成 3 命中。
- **实机检索**：`lcm_grep "trigram tokenizer"` 返回跨一条助手消息与两个外移 artifact 的排序结果；`lcm_expand` 在真实日志序列 1007–1144 上构建并遍历了一棵三层摘要树。
