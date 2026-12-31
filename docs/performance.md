# 性能读数（2027-01-01）

对象：一份约 1.15 GiB 的归档快照（180 会话、96,996 条消息、19,263 个摘要节点、30,550 个 artifact）。
写侧数据在 SQLite 在线备份 API 生成的一致副本上测得，线上库全程只读打开；副本用完已删除。
复现：`node test/manual/bench-archive.mjs --db <lcm.db> --copy <非 C 盘空目录>`（副本含真实对话，用完请立即删除）。

## 结论

- FTS 检索本身不是瓶颈：常见查询 0.1–0.5 ms，最坏约 8 ms（高频拉丁词，LIMIT 200）。
- 瓶颈是主线程上同步执行的 `node:sqlite` 调用：两条 `LIKE` 兜底扫描各 0.34–0.74 s、每次捕获后的整棵摘要树重写、启动时 20 秒量级的 FTS 全量重建，以及此前只在设置页走 worker 的维护动作。
- 这次把重活搬到 worker、把摘要树改成追加式增量、把启动重建改成后台任务之后：主线程阻塞从「每个稀有查询约 0.6–1.2 秒、每分钟一次整树重写约 2 秒、升级首启约 20 秒」降到毫秒级；FTS 与排序逻辑没有改动。

## 体积分布（`dbstat`，快照）

| 对象 | 大小 |
|---|---|
| `message_fts_data` + `message_fts_content` | 280.6 + 128.3 MiB |
| `summary_fts_data` + `summary_fts_content` | 193.6 + 44.8 MiB |
| `artifact_fts_data` + `artifact_fts_content` | 30.0 + 18.6 MiB |
| `messages` | 196.2 MiB |
| `artifact_blobs` | 136.3 MiB |
| `summary_nodes` | 44.7 MiB |
| `node_vectors` | 14.7 MiB |

FTS 合计约 696 MiB，其中 `_content` 副本约 192 MiB —— 这是下一轮「只量测、本轮不改」的主要候选。

## FTS 检索延迟（ms，LIMIT 200，两次取最好）

| 查询 | message | summary | artifact |
|---|---|---|---|
| `lcm_grep`（高频拉丁） | 7.0–8.1 | 1.2 | 0.4–0.5 |
| `压缩指针` | 0.2–0.3 | 0.1 | 0.1 |
| `VACUUM` | 0.4–0.5 | 0.1 | 0.1 |
| `数据库迁移` | 0.3 | 0.1 | 0.1 |
| `白羊` | 0.2–0.3 | 0.1 | 0.0–0.1 |
| `单线程` | 0.1 | 0.1 | 0.1 |
| `artifact`（高频拉丁） | 4.4–4.9 | 0.3 | 0.4–0.5 |

## 两条兜底 `LIKE` 扫描（实际生产 SQL，全库 scope）

| 词 | 消息扫描（LIMIT 120） | artifact 正文扫描（LIMIT 50） |
|---|---|---|
| `的` | 360–399 ms | 661–733 ms |
| `压缩指针` | 341–428 ms | 687–737 ms |
| `VACUUM` | 361–437 ms | 605–649 ms |
| 不存在的词 | 338–546 ms | 617–663 ms |

改动前：两条扫描都在 Host 主线程同步跑。改动后：FTS 部分仍在主线程（亚毫秒），两条扫描在只读 worker 里跑。
同一条稀有查询的对比（scope=all，`不存在的词xyz`）：同步 `grep` 阻塞 Host 603 ms；`grepAsync` 墙钟 587 ms，期间主线程 5 ms 定时器最大间隔 **18.5 ms**（worker 墙钟时间没有变快，但 Host 不再被它占住）。

## 摘要树重写（最大会话：30,453 条消息）

| 路径 | 写出节点 | 耗时（快照上实测） |
|---|---|---|
| 追加 1 条消息，改动前的整树重写 | 6,090 个（相当于整棵树） | 2,463 ms |
| 追加 1 条消息，增量路径 | 6 个（新右缘路径） | **209 ms** |
| 强制全量重建（对照） | 6,091 个 | 1,963 ms |

增量路径仍要读一次该会话的消息元数据（约 30k 行，实测 `SELECT message_id, seq FROM … ORDER BY seq` 约 113 ms）—— 这是剩下的大头；下一步可用覆盖索引或摘要状态的增量签名把它降到几十毫秒，本轮未做。

## 启动时的索引重建

| 路径 | 插件激活返回 | 索引完成 | 期间主线程 |
|---|---|---|---|
| 改动前：`store.init()` 同步重建 | 等重建结束（本机快照约 20 s 量级） | 同左 | 被占住 |
| 改动后：`init({deferIndexRebuild:true})` + worker `ensure-index` | **35.8 ms** | 20.5 s（后台） | 捕获缓冲、搜索走只读 worker |

## 维护动作在 worker 里

`doctor` 的 `PRAGMA quick_check` 在这份快照上耗时 13.5 s；它在 worker 里跑的同时，主线程 5 ms 定时器最大间隔 **36.6 ms**。`compact apply` 在同一份快照（1,176.2 MiB 副本）上实测：worker 墙钟 **9.9 s**（prune 148 个事件、`vacuum=ok`），同时主线程 5 ms 定时器最大间隔 **27.5 ms**。

## 连接参数（`lib/db.js`）

- 保持：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`temp_store=MEMORY`、`journal_size_limit=64 MiB`。
- 新增/调整：`busy_timeout=15000`（原 5000；worker 与主连接并发时少报 BUSY）、`cache_size=-65536`（64 MiB）、`mmap_size=268435456`（256 MiB）；关闭连接与维护后执行 `PRAGMA optimize`（不放在启动路径）。
- 这组参数未在本次做单独 A/B：它们来自 SQLite 文档的常规建议，功能测试验证已生效。若后续需要严格收益数字，可在副本上用 `bench-archive.mjs` 的只读部分对比。

## 留作下一轮量测的候选（本轮不改 schema）

| 候选 | 可能收益 | 代价/风险 |
|---|---|---|
| FTS5 `contentless_delete` / external content | 去掉约 192 MiB 的 `_content` 副本；重建少写一份文本 | 查询要改成回主表取正文/元数据；是一次索引格式迁移 |
| 只按需索引摘要 / 压缩 `summary_fts` | `summary_fts_data` 已达 193.6 MiB（增长最快） | 需要重新设计摘要索引粒度 |
| `auto_vacuum=INCREMENTAL` + `incremental_vacuum` | 避免每次整库 VACUUM | 需要一次 VACUUM 启用；日常写有一点额外开销 |
| `page_size` 8K/16K | 大 FTS 记录少几层 B-tree | 需要重建库；收益未知 |
| artifact 正文独立索引 | 把正文扫描从 0.6–0.7 s 降到毫秒级 | 多占一份索引空间；当前已不阻塞主线程，优先级低 |
