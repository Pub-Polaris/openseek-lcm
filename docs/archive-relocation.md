# 归档搬迁（换盘）

归档目录由配置项 `storeDir` 决定，默认是 `<DSH_HOME>/storages/dsh-plugin-lcm`。把归档搬到另一块本地盘不用手工拷贝数据库：

```powershell
# 先只校验（dry run，不写任何东西）
node scripts/relocate-archive.mjs --from <旧目录> --to <新目录> --config <cordis.patch.yml>

# 真正拷贝并切换配置（建议先退出 DSH）
node scripts/relocate-archive.mjs --from <旧目录> --to <新目录> --config <cordis.patch.yml> --apply
```

npm 安装提供同名可执行文件 `openseek-lcm-relocate`。

## 它做什么

1. **校验**：源和目标都必须是本地路径（UNC 会被拒绝，SQLite 在网络文件系统上会损坏数据库）；目标不能等于或嵌套在源里；剩余空间至少是源库的 1.1 倍；目标已有 `lcm.db` 时拒绝（`--force` 才覆盖）。
2. **一致快照**：用 SQLite 的在线备份 API 从只读源连接复制到目标临时文件，再 checkpoint、切成单文件 `lcm.db`。备份期间源库不需要停机（`--online`），离线模式则在开始前拒绝带非空 `lcm.db-wal` 的源（说明 DSH 还开着或没关干净）。
3. **校验副本**：`PRAGMA integrity_check` 必须为 `ok`；离线模式逐表对比 `sessions / messages / summary_nodes / artifacts / artifact_blobs / events` 行数；检查 `meta.schema_version`；若 `search_index_version` 不是当前规则版本，提示首次启动会重建一次。
4. **切换配置**（仅 `--apply` 且给 `--config`）：只改 `- id: lcm` 那一行的 `storeDir`（替换或插入在 `config:` 下），先写 `cordis.patch.yml.bak-relocate-*` 备份；保持 LF、无 BOM；找不到 lcm 行、出现 BOM 或结构不认识就拒绝。

## 不做与回滚

- **不删除源库**。确认新位置跑稳之前，旧目录就是回滚路径：把 `storeDir` 改回去并重启即可。
- 切换后启动 DSH，用 `lcm_status` 的 `store_path` 确认指向新目录；需要彻底清理旧目录时手动删除（`lcm.db` 以及可能残留的 `-wal`/`-shm`）。
- 迁移期间不要同时运行其它写库工具（保留策略、VACUUM、清理脚本）；`--online` 只保证快照一致，不阻止源库继续增长。
- 备份工具（`dsh-backup`）应当读取同一份 `storeDir`；否则会把新库漏掉、继续备份旧目录。

## 测试

`test/smoke.mjs` 里的 `relocate-archive copies a consistent archive and switches the overlay` 与 `overlay rewriting handles missing storeDir, missing config and bad shapes` 两条检查覆盖：拷贝与逐表校验、dry-run 不落盘、overlay 重写三种形状、LF/无 BOM、备份文件，以及 UNC、同目录、目标已存在、离线 WAL 非空四类拒绝。
