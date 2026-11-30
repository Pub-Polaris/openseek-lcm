# DSH 上做「上下文/记忆/压缩」的项目全景

调查时间 2026-11-30。目的：回答一个问题 —— **除了叫 `lcm_*` 的那几个，还有谁在做 LCM 这件事。**

**结论：`lcm_` 是少数派。** `compaction` / `compact` / `context` 才是主流命名，而能力上和我们重叠的项目至少有 20 个。

## 一、数据来源

| 来源 | 规模 |
|---|---|
| [awesome-deepseek-harness](https://github.com/fendouai/awesome-deepseek-harness)（社区索引） | **12,261** 个插件条目；其中自身分类「记忆与上下文」**1,211** 个 |
| 该列表里名字/描述命中 `compact\|compaction\|压缩\|上下文\|context\|lossless\|memory\|记忆\|recall\|archive` | **1,437** 个 |
| 其中自称「无损 / 可回溯 / 归档 / 逐字」 | **308** 个 |
| GitHub 全站 code search `"papers.voltropy.com/LCM" in:file` | **176** 个仓库（跨 harness：OpenClaw / Hermes / Pi / Claude Code） |
| GitHub 全站 `"Lossless Context Management" in:file` | **2,432** 个文件 |

注意最后一行：**LCM 已经不是 DSH 的专有概念，是跨 harness 的通用范式。**

## 二、按「与我们重叠程度」分类

### A 类：压缩后端（替换 `compaction-basic`，可能调模型）—— 与我们正交但抢同一块地盘

| 项目 | ★ | 自述 |
|---|---|---|
| [dsh-compaction-instant](https://github.com/search?q=dsh-compaction-instant) | **13** | **LLM-free lossless\* compaction engine** ← 最接近我们理念，但它是后端 |
| [dsh-better-compact](https://github.com/search?q=dsh-better-compact) | 4 | Better compaction：native/goal/handoff 三种模式 |
| [dsh-compaction-pro](https://github.com/search?q=dsh-compaction-pro) | 2 | High-fidelity, faithful, bilingual, recursive compaction backend |
| [dsh-asc](https://github.com/search?q=dsh-asc) | 2 | Agentic Surface Compaction |
| [dsh-compaction-cacheaware](https://github.com/search?q=dsh-compaction-cacheaware) | 2 | Reasonix-style cache-aware compaction backend |
| dsh-fabric | 3 | Fabric-style **deterministic** compaction |
| dsh-agent-compact | 2 | agent summarize 型压缩 |
| dsh-compaction-tower | 1 | 分层后台压缩，逐层蒸馏 |
| dsh-compaction | 1 | AgentFrame 后端（语义+物理 KV） |
| dsh-wsc | 1 | 确定性 WSC 压缩 |
| compact-region | 1 | 局部压缩（只压某一段） |
| dsh-lcx-codex | 2 | GPT Responses 生命周期 + Native V2 压缩 |
| **zy-xyz/dsh-lcm** | 1 | 见 `analysis-dsh-lcm.md` |

### B 类：归档 / 记忆插件（**和我们同类**）

| 项目 | ★ | 与我们像在哪 |
|---|---|---|
| [dsh-rofm](https://github.com/search?q=dsh-rofm) | 12 | 超阈值时把最早一段对话**归档到 `memory/` 文件夹**，之后按关键词+重要度概率回忆。自称 host-only、zero-dep |
| [dsh-chapters](https://github.com/search?q=dsh-chapters) | 1 | **fork instead of rewrite** 的"无损"压缩 —— 思路是保留原分支而不是改写 |
| [Archive Management / 归档管理](https://github.com/search?q=Archive+Management) | 30 | 搜索归档会话、预览内容、标签备注、ZIP 备份 |
| [DSH-chat-keeper](https://github.com/search?q=DSH-chat-keeper) | 11 | **跨工作区正文搜索**（中文子串），定位到命中那句并读出上下文 |
| [dsh-session-navigator](https://github.com/search?q=dsh-session-navigator) | 14 | 会话分类/标签/备注/AI 总结/归档 |
| dsh-better-archive | 9 | 归档会话面板 + 取消归档 |
| chenshican-ship-it/dsh-lossless-archive | 0 | 到阈值时归档收尾段 |

### C 类：只调参或只做观测（不碰数据）

`dsh-compact-tuner`（调触发比例与保留尾部）、`dsh-auto-compaction`、`dsh-auto-compact`、`dsh-compaction-policy`（**阻止** DSH 随意压缩）、`dsh-compaction-ui`、`dsh-compaction-fit`、`dsh-compaction-cache`（让摘要调用继承前缀缓存）、`dsh-fast`（诊断：spill/压缩统计/缓存命中率）。

### D 类：事后校验（**直接对应幻觉担忧**）

| 项目 | ★ | 干什么 |
|---|---|---|
| [dsh-premise-guard](https://github.com/search?q=dsh-premise-guard) | 1 | **Post-compaction premise-drift guard** —— 压缩后检测「前提漂移」 |
| dsh-epoch-reanchor | 1 | A/B 测压缩后的 We/Let's 推理是否偏移 |

**这一类比我们更早正视"压缩会把前提改掉"这个问题** —— 正是业主担心的「把 A 记成 B」。

## 三、命名分布

| 命名 | 例子 | 数量级 |
|---|---|---|
| `compaction-*` / `*compact*` | 绝大多数 | 主流 |
| `lcm_*` 工具名 | 我们、zy-xyz/dsh-lcm、SuperLcm、jev-lcm | **个位数** |
| `memory` / `mem-*` | memsearch、memmy-agent、MindMemOS、dsh-memory、dsh-noema、mneme | 另一个大类 |
| 中文直白命名 | 归档管理、对话管家、会话导航 | 少数 |
| 无关键词但实为同类 | dsh-chapters（fork instead of rewrite） | 需要读描述才看得出 |

**所以"用 `lcm_` 命名"完全不能作为识别依据。** 判断一个项目是否在做 LCM，要看三件事：**有没有逐字存档、有没有按需回溯的工具、压缩是不是只缩模型可见部分。**

## 四、这对我们意味着什么

1. **"无损"这个词已经不值钱了。** 308 个项目自称无损。我们在 README 里用"无损"当卖点，和别人没有区分度。
2. **真正的区分点是"可验证的回溯"**：给定一段字符串能不能定位到原文、能不能逐字取回、取回的东西是不是原文（不是二次摘要）。我们在这块有实测手段（`lcm_grep` / `lcm_expand` / `lcm_doctor` 的漂移检测）。
3. **`LLM-free` 也不是独家的**（`dsh-compaction-instant` 13★ 就是），但**"LLM-free + 归档建库 + 全文检索"三件套**目前没看到别家同时做。
4. **我们落后的是"形态"，不是"正确性"。** 所有高星项目做后端替换，我们做旁路：**这说的是行为可感知程度，不是方案对错。**
   - 但"感知不到"这个说法**经实测不成立**。本机当前会话（2026-11-30，单会话 72.5 M 字符日志）里统计到：**压缩指针注入 43 次**（平均 190 字符，范围 26–1,122）、**resume note 4 次**（平均 1,060 字符）。注入是**自动**的，模型每次压缩后都会被告知原文在哪、用什么工具取。所以模型确实看得到。
   - 真正的不确定不是"感知"，是**"行动"** —— 模型看到指针后会不会真的调 `lcm_expand`。
   - 成本结构也因此清楚了：**工具 schema 是主项**（19 个 ≈ 2,500 token/次），指针只有 ~55 token/次，resume note 触发时才 ~300 token。真要省钱该动的是 `tools.expose`，不是指针。
   - 但"风险低"不等于"零风险"：**插件 bug 一样能杀宿主**。准确说法是**我们的故障不落在压缩这条关键路径上** —— 压缩出错会毁会话，我们出错只是少存一份副本。
   - 判断依据不该是"高星项目都这么做"，而是"谁给出过在真实会话里长期运行的证据"。做后端替换的项目里，**没有一家提供过这个证据**（最严谨的 `zy-xyz/dsh-lcm` 自己声明"没在运行中的 dsh 里跑过、不能上生产"）。
   - 若 DSH 官方把 LCM 收编进 `compaction-basic`，**替换式后端第一个被淘汰，归档层反而与压缩器无关地继续有用**。站队上我们更安全，要补的是"模型是否真的会用"，不是改形态。

## 五、实测：我们自己在这台机器上的账

2026-11-30，归档 74,542 条消息、单会话日志 72.5 M 字符。

**注入侧**（宿主自动注入，不需要模型调用）：

| 类型 | 次数 | 平均长度 |
|---|---|---|
| `[lcm: compaction pointer]` | 43 | 190 字符（≈55 token） |
| `[lcm: prototype resume note]` | 4 | 1,060 字符（≈300 token） |

**调用侧**（归档里真实出现过的工具调用）：

| 工具 | 次数 |
|---|---|
| `lcm_grep` | 50 |
| `lcm_status` | 32 |
| `lcm_resume` | 24 |
| **`lcm_expand`** | **14** |
| `lcm_describe` / `lcm_doctor` | 12 / 11 |
| `lcm_compact` / `lcm_artifact` | 8 / 6 |

对照：`pwsh` 14,069、`read` 3,234、`edit` 3,146。

**两个可操作的结论：**

1. **指针命中率约 1/3**（注入 43 次，`lcm_expand` 14 次）。而 `lcm_grep`（50）远多于 `lcm_expand` —— **实际模式是"先搜再取"，不是"照指针直接取"**。改进方向不是把指针写更长，而是**在指针里直接给可搜的关键词**。
2. **成本主项是工具 schema，不是注入**：19 个工具 ≈ 2,500 token/次，而指针 ≈ 55 token。要省该动 `tools.expose`（只留 5 个 ≈ 705 token，省 72%）。

## 六、存疑

- awesome 列表的星数是快照，与实时 API 有出入（如 `dsh-live-compact` 列表显示 155★，API 查是 384★）。
- 我只读了名称和描述，**A/B 类里没有逐个读源码**（`zy-xyz/dsh-lcm`、`memex`、`smart-compact` 另有三份专项分析）。
- **`QiuXu-Tech/memex` 曾被我按描述归入 LCM 线，这是错的**：专项分析实测其 1,507 个文件里搜 `lcm|voltropy|opencode|openseek` **零命中**，引用的是 FlexA-Mem / SimpleMem / A-MEM / LLMLingua；且 `private: true`、npm 404、`engines.dsh` 绑 0.2.1-rc.3，本机 rc.5 装不上。
- `keeslient/dsh-infinite-gen-5--deepseek-` 在 code search 里显示为 `Minglink/dsh-infinite-gen-5` —— 疑似改名或转移，未核实。
- `dsh-smart-compact` 的 12★ 来源存疑：作者自运营 `awesome-dsh-plugin.com` / `dshmarket.com` / `dsh-mall`，仓库内有 `docs/geo-queries.txt`（10 条 SEO 关键词）；npm 月下载 1,875 但 0 外部 issue、followers 0。
- **我们不在任何生态索引里，原因是技术性的，不是没宣传**：`fendouai/awesome-deepseek-harness`（12,261 条目）的 `scripts/discover-github.py:22` 只搜 `topic:dsh-plugin`，而 `Pub-Polaris/openseek-lcm` 的 `topics` 是**空数组**。2026-11-30 决定**维持不登记** —— 不刷星、不自建榜单、不打 topic，靠文档和实际使用口口相传。要改这个决定时，加 topic 即可被下一轮爬虫收录。
- 星数在这个细分里与工程质量基本无关：`zy-xyz/dsh-lcm` 1★ 是这批里工程最严谨的；`smart-compact` 12★ 有自建渠道。

By DSH
