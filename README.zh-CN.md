<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# xzctx

**面向 AI 编程 Agent 的零数据库 JSONL 会话资产库、本地 Web 看板与跨设备 Git 同步工具。**

将分散在 **Claude Code**、**Codex**、**Cursor**、**Antigravity**、**OpenCode**、**Gemini CLI**、**Pi**、**xzcode** 以及多台设备上的会话记录，统一抽取并净化为**高信噪比的标准 JSONL**，通过你自己的私有 Git 仓库无冲突同步——让任意强模型只需一个文件路径或精准交接片段，就能直接继承完整的跨工具、跨设备上下文。

<p align="center">
  <img src="./docs/assets/preview-light.png" alt="xzctx Web 看板 — 浅色主题（Atelier Paper）" width="100%" />
</p>
<p align="center">
  <em>本地 Web 看板（<code>xzctx web</code>）浅色主题（Atelier Paper）：星标置顶、按轮次排序、工具调用折叠聚类、报错高亮、一键复制路径与右侧检查器。</em>
</p>

---

## 为什么做 `xzctx`？

在多个 AI 编程 Agent（或公司电脑与家用电脑）之间切换干活时，历史上下文往往被锁死在各家互不兼容的原始日志里——动辄上百 MB 的重复 System Prompt、读文件原文刷屏、base64 图片、加密思考签名或二进制 SQLite。

与其脆弱地做 $N \times N$ 原生协议互转，`xzctx` 基于一个更务实的判断：**现代强模型只要拿到一份干净的 Session 文件路径，就能自己完整理解上下文。**

### 核心设计理念

1. **JSONL 即唯一真相源（零数据库）**
   不引入难以同步的二进制 SQLite 主库。每条会话都是独立、扁平事件流的 `.jsonl` 文件（第 1 行 `meta` 元数据 + 7 种统一事件），人类、脚本和 Agent 都能直接读取。本地派生索引（`.local/manifest.jsonl` / `watermarks.json` / `health.json`）永不进 Git，随时可重建。
2. **高保真去噪与瘦身（实测压缩 85%–95%）**
   自动剥离固定 System Prompt、Tool Schema、厂商注入的 XML 脚手架、加密思考密文与工具签名、多 MB 生图 base64，以及常见密钥（`sk-*`、`ghp_*`、`Bearer`、结构化环境变量/请求头/JSON 凭证、本机家目录路径；自定义敏感脱敏词 `redact_literals` 统一放在不进 Git 的 `.local/redaction.json` 中，避免明文同步）。默认省略大块 `read` 文件返回体和大段整文件 `write` 入参（`> 1.5 KB`），同时**保留 `<= 1.5 KB` 的精准小改动 diff、8 KB 报错输出、8 KB 高价值计划/子代理结果和 24 KB 压缩摘要**。
3. **按 Agent 物理隔离 + 子代理原生聚簇**
   目录固定为 `sessions/<agent>/<YYYY-MM>/<YYYYMMDD-HHmm>__<标题摘要>__<id8>.jsonl`，一眼看清来源且文件名稳定不乱飘；子代理（Subagent）自动聚簇在同前缀 `*.subagents/sub__<角色>__<id8>.jsonl` 下，主会话通过 `subagent_ref` 相对路径指针实现渐进式上下文披露。
4. **私有 Git 多端无冲突同步 & 无损元数据标注**
   `xzctx sync` 内置 JSONL 事件级（`eid`）语义合并器与根目录状态文件（`stars.jsonl`、`tombstones.jsonl`、`annotations.jsonl`）三路合并器，多台设备同时新增、标星、删档或标注会话都能自动无冲突合拢。自定义标题、备注与 `#标签` 统一写入 `annotations.jsonl`，绝不篡改原始会话文件，执行 `collect --force` 也不会覆盖你的整理结果。
5. **精准对话片段交接（`xzctx handoff` + Web 框选交接弹窗）**
   面对超长历史会话，无需整份喂给模型：支持按轮次范围（`--turns 2-5`、`last:3`）或事件 ID（`--eids`）精准切片，叠加 Token/字符预算裁剪（`--max-tokens`、`--max-chars`）与投影档位（`default | slim | dialogue`），并可对本地仓库做**只读 Git 文件漂移检测**，一眼看清会话涉及的文件如今哪些已改动。
6. **本地高质感 Web 看板（`xzctx web`）**
   暖纸浅色（Atelier Paper）+ 哑光深炭（Obsidian Studio）双主题三栏工作台：Codex/Antigravity 风格对话流、连续工具调用自动折叠聚类、内联点击滑出子代理双栏抽屉、右侧 `Turns` 提问大纲一键跳转、内联重命名/备注/标签管理、对话轮次多选与实时交接预览弹窗、顶栏 **`Copy Path`**（快捷键 `y`）、`Default | Slim | Dialogue` 实时视图切换、星标置顶、按轮次排序与安全删除。
7. **内置厂商协议漂移感知**
   各家 Agent 的本地日志格式随时可能升级改版。每次增量采集和 `xzctx doctor --strict` 都会监控未知字段/块类型、解析报错飙升、未知文件后缀、非空文件零提取和目录归零，并在命令行和 Web 顶栏显式告警。

---

## 支持的 Agent（纯 TypeScript，零外部解析二进制）

所有适配器对原生目录均严格**只读**，直接基于 Node 内置 `node:sqlite` 与 `node:zlib`（支持 `.jsonl.zst` / `.gz`）。

| Agent | 标识 | 原生数据来源 | 核心适配细节 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-code` | `~/.claude/projects/**/*.jsonl`、`transcripts/` | `<uuid>/subagents/agent-*.jsonl`、`teamName` 血缘、多级标题优先级、`isCompactSummary`、过滤 `<local-command-caveat>` |
| **Codex** | `codex` | `~/.codex/{sessions,archived_sessions}/**/*.jsonl[.zst]` + `state_*.sqlite` | 内置 `.zst` 解压去重、3 路 `spawn`/`fork` 血缘、剥离 `developer` 与 XML 脚手架、`exec_command_end` 去重、`agent_message` 与生图 base64 剥离 |
| **Cursor** | `cursor` | `globalStorage/state.vscdb`（`node:sqlite`）+ `~/.cursor/projects/**/agent-transcripts/**/*.jsonl` | 双源去重、完整 `toolFormerData` 调用与返回、丢弃纯签名 thinking、`subagents/*.jsonl` |
| **Antigravity** | `antigravity` | `~/.gemini/antigravity*/brain/*/.system_generated/logs/transcript.jsonl` + `conversation_summaries.db` | 报错与检查点按需回查 `transcript_full.jsonl`、`.system_generated/subagents/*.json`、完整支持 `/swarm` worker 子会话 |
| **OpenCode** | `opencode` | `~/.local/share/opencode/opencode.db`（`node:sqlite`，支持 `$OPENCODE_DATA` / `$XDG_DATA_HOME`）+ 旧版 `storage/session/` JSON | 兼容 v1（`session`/`message`/`part`）与 v2（`session_v2`/`session_message`）SQLite 库、多通道 `*.db` 与旧版 JSON 回退、`parent_id` 子代理血缘 |
| **Gemini CLI** | `gemini-cli` | `~/.gemini/tmp/<project>/chats/session-*.{jsonl,json}`（支持 `$GEMINI_CLI_HOME`）+ `~/.gemini/projects.json` | `.jsonl`/`.json` 去重（优先 `.jsonl`）、`$set`/`$patch`/`$rewindTo` 回退与旁支（`branch:"alt"`）重建、`toolCalls[]` 配对、`thoughts` 与压缩检查点、`.project_root`/`projects.json` 项目路径解析 |
| **Pi** | `pi` | `~/.pi/agent/sessions/**/*.jsonl` | `parentId` 树状主干还原（废弃旁支标注 `branch:"alt"`）、`compaction` / `prune` / `context_edit` |
| **xzcode** | `xzcode` | `~/.xzcode/sessions/ses_*/session.jsonl` | 共用 Pi 谱系树解析 + `plugins/subagent/runtime/{contacts,work}/*.json` |

---

## 快速上手

需要 **Node.js >= 22.15**（使用内置 `node:sqlite` 与 zstd，无需任何 C++ 原生编译）。

```bash
# 1. 克隆、安装依赖并构建
git clone https://github.com/zlxxlz1026/xzctx.git
cd xzctx
npm install
npm run build

# 可选：全局安装 `xzctx` 命令
npm link -w packages/cli

# 2. 初始化本地会话库（默认存在独立的 ~/.xzctx，绝不会放进源码仓库）
xzctx init

# 3. 只读预演采集（查看识别到的会话数量与压缩率）
xzctx collect --dry-run

# 4. 正式增量采集全部已安装的 Agent 会话
xzctx collect

# 5. 启动本地 Web 看板（默认 http://127.0.0.1:3456，启动时后台执行一次本地增量采集与协议漂移检测）
xzctx web
```

---

## 常用命令一览

```bash
# 采集与安全/格式体检
xzctx collect [--agent codex,claude-code,opencode,gemini-cli] [--force] [--dry-run] [--strict]
xzctx doctor [--sample 10] [--strict]      # 抽检各家原生格式是否漂移（--strict 遇 error 退出码 2）
xzctx audit [--staged] [--strict]          # 扫描会话与标注文件中疑似泄漏的密钥、自定义脱敏词或本机路径
xzctx stats [--json]                       # 按 Agent 统计会话数与占用空间

# 检索、切片与上下文交接
xzctx find "oauth mutex" --since 7d        # 元数据（含自定义标题/备注/标签）+ 语义全文搜索（自动使用 ripgrep）
xzctx find --tag auth --tag v2             # 按标签过滤（重复传入列表参数会自动合并）
xzctx find --starred --paths               # 只列出星标会话的绝对路径
xzctx find --sort turns --limit 10         # 按对话轮次倒序捞出最深度的长会话
xzctx handoff <id> --turns 2-5 --max-tokens 4000 [--copy] [-o handoff.md] [--no-git-check]
xzctx show <id> --turns last:3 --profile slim --format md [--check-git]
xzctx export <id> --turns 1,4-6 --eids e1,e2 --profile dialogue --format jsonl -o excerpt.jsonl

# 整理、标注与安全删除（记录在进 Git 的 annotations.jsonl / stars.jsonl / tombstones.jsonl，永不改动原生目录）
xzctx rename <id> "OAuth 单飞互斥锁修复"            # 设置自定义标题（--clear 恢复原标题）
xzctx note <id> "决策：按租户加锁，重构前看 auth.ts"  # 写备注（不传正文为查看；--clear 清空）
xzctx tag <id> auth bugfix                          # 添加标签（支持 --rm/--remove、--set、--clear 或 `tag --list`）
xzctx annotate <id> --title "..." --note "..." --add-tag v2 --rm-tag wip
xzctx star <id>                                     # 标星置顶
xzctx unstar <id>                                   # 取消星标
xzctx rm <id>                                       # 通过墓碑安全删除（别名 delete；彻底防复活）
xzctx restore --list                                # 查看已删除的墓碑清单
xzctx restore <id> --collect                        # 移除墓碑并从原生目录一键恢复

# Web 看板与跨设备 Git 同步
xzctx web [--port 3456] [--no-open] [--no-sync]     # 别名：xzctx ui（--no-sync 跳过启动时的本地增量采集）
xzctx init --remote git@github.com:<你>/<私有会话仓库>.git
xzctx sync [--no-push] [--force-push-secrets]       # 提交、拉取、自动合并冲突、推送前密钥检查并推送
```

> **隐私提示**：你的真实会话数据统一保存在独立的 `~/.xzctx`（或环境变量 `XZCTX_VAULT_DIR` 指定目录）中，与本项目源码完全隔离。跨设备同步时请务必绑定你自己的**私有（Private）Git 仓库**。

---

## 本地 Web 看板亮点（`xzctx web`）

<p align="center">
  <img src="./docs/assets/preview-dark.png" alt="xzctx Web 看板 — 深色主题（Obsidian Studio）与子代理抽屉" width="100%" />
</p>
<p align="center">
  <em>深色主题（Obsidian Studio）与子代理滑出双栏抽屉：点击内联子代理卡片即可在右侧平滑展开完整子代理轨迹，不丢失主会话阅读位置。</em>
</p>

- **三栏编辑室工作台**：左侧会话导航、中间专注阅读流、右侧上下文抽屉（支持 Inspector 检查器与子代理滑出双栏视图）。
- **明暗双主题**：暖纸浅色（Atelier Paper）与哑光深炭（Obsidian Studio），支持代码语法高亮与一键复制。
- **一键交接 & 对话片段框选弹窗**：主会话与子代理抽屉顶栏均内置 **`Copy Path`**（快捷键 `y`）一键复制 `.jsonl` 绝对路径。按 `v`（或点击 Select 按钮）即可进入**片段选择模式**——单击或 `Shift+Click` 连选轮次、在消息流中按块精细增删，并通过底部悬浮 **Selection Dock**（支持 `All` / `Last N` 快捷选择、实时估算 Token 与 `Full | 2k | 4k | 8k` 预算上限）一键复制，或打开 **Save & Handoff 预览弹窗** 切换 `Markdown | JSONL`、`Default | Slim | Dialogue`、调整 `2k`–`16k` 预算、查看涉事文件的只读 **Git File Drift** 变动状态并复制或下载导出。
- **内联标题、备注与标签管理（`annotations.jsonl`）**：双击会话标题或按 `r` 即可内联重命名（支持一键重置回原标题），带自动补全的 `#标签` 增删与侧边栏标签筛选条、持久化备注编辑，所有整理记录统一写入进 Git 的 `annotations.jsonl` 并跨设备同步。
- **智能工具轨折叠**：按 `call_id` 精确配对并行调用，自动收拢连续探索步骤（如 `Explored 4 files · Ran 2 commands`），报错自动高亮外露，小粒度代码改动自带 diff 视图。
- **长会话快速定位与整理**：顶部可折叠 **`★ STARRED`** 置顶组、可组合的 **`★`** / Agent / 项目 / `#标签` / 月份过滤、`Recent | Turns` 排序切换、右侧 `Turns` 提问大纲精确跳转、`⌘K` 快速切换与带二次确认的安全删除。
- **启动增量采集 & 漂移提醒**：秒开首屏，启动时后台执行一次本地增量 `collect`（可用 `--no-sync` 关闭）并跑格式体检；一切健康时零打扰，一旦发现厂商格式变更则顶部醒目提示。

---

## 让其他 Agent 自动学会查 `xzctx`

把 [`skills/xzctx/SKILL.md`](./skills/xzctx/SKILL.md) 复制或软链到你的 Agent 技能目录（如 `~/.agents/skills/xzctx/`、`~/.claude/skills/xzctx/`）。以后任意 Agent 只要执行 `xzctx find ... --paths` 并直接读取返回的 `.jsonl` 文件，就能无缝接续其他 Agent 或其他设备上的工作上下文。

---

## 项目架构

```text
xzctx/
├── packages/
│   ├── contract/   # @xzctx/contract — Zod v1 契约、脱敏裁剪、统一 ID、交接切片、JSONL 编解码与三路合并器
│   ├── adapters/   # @xzctx/adapters — 8 家纯 TS 只读适配器（含 Pi 谱系公共底座）
│   ├── vault/      # @xzctx/vault    — 采集器、本地索引、全文检索、标注/星标/墓碑、交接、审计与 Git 同步
│   ├── web/        # @xzctx/web      — 零依赖 Node HTTP API 服务 + React/Vite Web 看板
│   └── cli/        # @xzctx/cli      — `xzctx` 命令行入口
├── skills/
│   └── xzctx/      # 教导各家 Coding Agent 检索历史会话路径的 SKILL.md
└── docs/
    └── CONTRACT.md # 完整 Canonical JSONL v1 契约规范
```

完整数据契约规范见 [docs/CONTRACT.md](./docs/CONTRACT.md)。

---

## 致谢与参考

`xzctx` 在调研、契约层设计与纯 TypeScript 适配器打磨过程中，深度参考并受益于 AI 编程会话生态里的优秀开源项目：

- **[vshulcz/deja-vu](https://github.com/vshulcz/deja-vu)**（MIT）—— 极具前瞻性的零云端、零依赖 Go 本地记忆层（覆盖 55+ Agent）。我们直接参考了 `deja-vu` 在各家原生存储路径发现、Antigravity XML 标签清洗、Cursor 双源（`state.vscdb` + JSONL）提取以及「对话语义 vs 批量工具记录」分离方面的实战经验。
- **[skillsynchq/txcript](https://github.com/skillsynchq/txcript)**（Apache-2.0）—— 简洁优雅的 Rust/WASM 会话转换引擎。我们参考了 `txcript` 的 `docs/formats/*.md` 格式踩坑文档及统一的 `Lineage`（`spawn` / `fork` / `continue`）血缘建模。

同时我们也从 [Atuin Threads](https://github.com/atuinsh/atuin)、[Entire CLI](https://github.com/entireio/cli)、[AgentsView](https://github.com/kenn-io/agentsview)、[SpecStory](https://github.com/specstoryai/getspecstory) 与 [CASS](https://github.com/Dicklesworthstone/coding_agent_session_search) 等优秀社区项目中获得了大量启发。

---

## 开源协议

[MIT](./LICENSE)
