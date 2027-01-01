# 工具面

19 个 `lcm_*` 工具。会改数据的工具除非传 `apply: true`，否则只做 dry-run。上游的 18 个工具全部提供，名称、参数与默认值一致；`lcm_chunk` 是本地新增的第 19 个。

| 工具 | 用途 |
|---|---|
| `lcm_chunk` | 把一段 seq 区间切成 N 个 span 并只返回形状（范围、条数、字符量、一行预览），不返回正文；用来决定读哪段，或把 span 交给 `workflow`/subagent 并行。 |
| `lcm_status` | 归档与配置清单。 |
| `lcm_retrieval_debug` | **已弃用（Deprecated）**：上一次自动召回的诊断（分 scope、候选 vs 选中）。相似度召回默认关闭（`automaticRetrieval.enabled: false`），所以它通常只会答"还没跑过"；要看能挺过压缩的东西请用 `lcm_resume`。 |
| `lcm_resume` | 某个会话的持久 resume note。 |
| `lcm_grep` | 分域归档检索，支持 `offset` 翻页与 `summaryID` 子树限定。每条结果带 `prov=verbatim|derived|preview`（来源保真，见 [confidence.md](confidence.md)）；`derived`/`preview` 不是原文，需先展开。配置了 `search.confidenceBuckets` 时另带 `conf=`。 |
| `lcm_describe` | 某个 scope 里存了什么。 |
| `lcm_lineage` | 会话的祖先链与直接子会话。 |
| `lcm_expand` | 遍历摘要节点；只有在摘要不够用时才 `includeRaw`。 |
| `lcm_artifact` | 读取被外移的载荷（接受无歧义的 id 前缀）。 |
| `lcm_pin_session` / `lcm_unpin_session` | 保护某个会话不被保留策略清理。 |
| `lcm_blob_stats` / `lcm_blob_gc` | 去重 blob 清单 / 孤儿回收。输出带 `stamped_orphans` 与 `eligible_remaining`（当前合格剩余数）；设置页可另传 `limit`（20 / 50）与 `drain: true` 分批清空合格项。 |
| `lcm_compact` | 剪枝内部事件、VACUUM，然后 checkpoint WAL。报告带 `free_pages_before` / `free_pages_after`；`reclaimed` 是 `db + wal + shm` 文件净变化，没有可回收页时可以是 `0 B`。 |
| `lcm_doctor` | 完整性检查；`apply: true` 时修复 FTS 与摘要状态。`reindex: true` **强制重建索引** —— 行数对得上、但索引是按旧格式写的时（升级换了分词/归一化）只有它能修。另有两个抽样指标：`index_shape_drift`（索引内容 ≠ `explodeForIndex(text)`，即写入绕过展开或规则变更后未重建）与 `index_unknown_characters`（正文里有当前 ICU 不定义的码点）。 |
| `lcm_retention_report` / `lcm_retention_prune` | 预览 / 执行保留策略。 |
| `lcm_export_snapshot` / `lcm_import_snapshot` | 可移植的 JSON 快照（`merge` 或 `replace`）。 |

维护类工具（`lcm_blob_gc`、`lcm_compact`、`lcm_doctor`、`lcm_retention_prune`）与 `/lcm` 的同名子命令都经过同一道维护闸门：动作在 worker 线程里用自己的连接执行，返回同样的文本；同一时刻只允许一个维护动作，期间捕获把事件留在内存缓冲并稍后写回。`lcm_doctor` 可传 `integrity: true` 额外执行 `PRAGMA quick_check`（大归档约十秒，同样在 worker 里）。

`lcm_artifact` 读取文件引用时：文件被修改过返回 `stale-reference`；超过 64 MiB 的引用文件返回 `reference-too-large`，不读取；其余引用最多读取 80 KB 前缀。

每一个可见工具的 schema 都会附着在**每一次**请求上，所以这套工具每次调用都在花提示词 token。`tools.expose` 与 `tools.enabled` 就是为削减这笔开销而存在的。
