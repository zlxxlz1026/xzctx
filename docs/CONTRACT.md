# xzctx 契约层规范（Contract v1）

> **设计定位**：一套 **Agent 优先、零数据库主存储、纯 JSONL 资产化、跨设备 Git 原生同步** 的多 Agent 会话上下文管理契约层。
> 上游采集器（Adapter）是可随时替换的薄适配层，**本契约层是长期沉淀的数字资产底座**，同时向上服务于「强模型直接读取」和「未来 Web UI 可视化层」。

---

## 1. 整体分层与依赖边界

```mermaid
flowchart LR
    subgraph Upstream["1. 异构源（只读，永不修改）"]
        A1["xzcode / Pi / Claude Code / Codex (JSONL)"]
        A2["Antigravity / Cursor (transcript JSONL + 可选 SQLite)"]
    end

    subgraph Adapters["2. 采集层 (@xzctx/adapters)"]
        B1["SessionAdapter 极简纯 TS 接口"]
    end

    subgraph Contract["3. 契约层 (@xzctx/contract) — 核心资产标准"]
        C1["Identity & Project Fingerprint"]
        C2["Canonical JSONL Schema v1"]
        C3["Sanitize / Profile / Redact 管线"]
    end

    subgraph Storage["4. 资产与同步层 (@xzctx/vault)"]
        D1["sessions/<agent>/<YYYY-MM>/ (纯净 JSONL，进私有 Git)"]
        D2[".local/manifest.jsonl (派生索引，不进 Git)"]
    end

    subgraph Consumers["5. 消费层"]
        E1["强 Agent (CLI find + read_file / SKILL.md)"]
        E2["人类 (Web UI / TUI / 导出视图)"]
    end

    A1 & A2 --> B1 --> C1 --> C2 --> C3 --> D1
    D1 -. "本地增量派生" .-> D2
    D1 & D2 --> E1 & E2
```

**核心不变量（Invariants）**：
1. **JSONL 是唯一真相源（Single Source of Truth）**：不引入任何数据库作为主存储。
2. **契约层零重依赖**：`@xzctx/contract` 只含纯 TypeScript 类型、Zod Schema、净化与路径规范函数，可直接被任意第三方项目或 Agent 工具 `import`。
3. **派生状态绝不进 Git**：所有本地索引（`manifest.jsonl`）、采集游标（`watermarks.json`）、设备配置全部放入 `.local/` 并被 `.gitignore` 忽略。

---

## 2. 身份、目录组织与项目指纹契约

### 2.1 物理目录按 Agent 产品名组织，逻辑维度按 Project 聚合

**核心原则：物理目录稳定优先，逻辑视图自由切片。**
- **物理存储一级目录 = Agent 产品名**（如 `claude-code/`、`codex/`、`cursor/`、`pi/`、`antigravity/`、`xzcode/`）：打开仓库一眼就能明确每份会话的来源，方便按工具单独 `rg` 或归档，且**文件路径终身稳定**——哪怕项目改名、换目录、或者日后才补加 Git Remote，也只需刷新首行 `meta.project_id`，**完全不需要 `git mv` 搬迁文件**。
- **跨 Agent 项目聚合靠 `meta.project_id` + `.local/manifest.jsonl`**：CLI（`find --project xzcode`）和未来 Web UI 可以一键把同一个项目在 Claude Code、Codex、Cursor、Pi 等多个工具里产生的历史会话聚到同一条时间线上。

### 2.2 仓库完整目录树

```text
~/.xzctx/                                 # 私有 Git 仓库根
├── .gitignore                            # 强制忽略 .local/
├── vault.json                            # 仓库级配置（schema_version, default_profile, profiles）
├── sessions/
│   ├── claude-code/
│   │   └── 2026-12/                      # 按月分桶，避免单目录文件过多
│   │       ├── 20261223-1430__a1b2c3d4.jsonl
│   │       └── 20261223-1430__a1b2c3d4.subagents/
│   │           ├── sub__9f8e7d6c__researcher.jsonl
│   │           └── sub__3b2a1f0e__reviewer.jsonl
│   ├── codex/
│   │   └── 2026-12/
│   │       └── 20261223-1510__7c6b5a49.jsonl
│   ├── cursor/
│   ├── pi/
│   ├── antigravity/
│   └── xzcode/
└── .local/                               # 全部 .gitignore，每台机器独立维护
    ├── device.json                       # 本机 device_id、原生扫描目录覆盖项
    ├── redaction.json                    # 本地专属脱敏词（redact_literals / redact_patterns，永不进 Git）
    ├── watermarks.json                   # 上游文件增量游标 (path -> { mtimeMs, size, lastSeq })
    ├── health.json                       # Schema Drift 健康快照（各 Adapter 状态与漂移告警，供 doctor / Web UI 使用）
    ├── manifest.jsonl                    # 全库轻量索引（每会话一行，含 agent/project_id/device，本地派生）
    └── blobs/                            # 可选：本机保留的超长 tool output / 原始附件
```

### 2.3 确定性会话 ID 与文件名规则

- **规范化会话 ID (`id`)**：采用确定性哈希，保证多端重复采集或重建库 100% 幂等：
  - 上游 ID 全局唯一（UUID/ULID）：`ses_` + `sha256("${agent}:${native_id}").slice(0, 12)`
  - 上游 ID 仅本机局部唯一（如自增整数）：混入设备与起始时间 `sha256("${agent}:${device}:${native_id}:${started_at}")`
- **文件名带可读标题 Slug + 确定性短 ID 后缀**（既能让 Agent 直接 `ls` / `glob` 按文件名搜索定位，又通过 `__<id8>` 彻底防重名冲突；标题首次定名后锁定，避免 Git 反复改名）：
  - 主会话：`<YYYYMMDD-HHmm>__<title-slug>__<id8>.jsonl`（无标题时回退 `<YYYYMMDD-HHmm>__<id8>.jsonl`，保留中文/英文/数字，截断 36 字符）
  - Subagent 目录：`<YYYYMMDD-HHmm>__<title-slug>__<id8>.subagents/`（与主会话同前缀紧邻聚簇）
  - Subagent 文件：`sub__<role-or-title>__<id8>.jsonl`（无 role/标题则 `sub__<id8>.jsonl`）

### 2.4 三级逻辑项目指纹（`meta.project_id`，仅用于元数据归类，不影响路径）

跨设备禁止用本机绝对路径或裸文件夹名归类项目，统一按优先级写入 `meta.project_id`：

| 优先级 | 触发条件 | `project_id` 示例 | 说明 |
| :--- | :--- | :--- | :--- |
| **L1** | 工作目录在 Git 仓库且有 `origin` remote | `github.com/you/xzcode` | 去协议头、去 `.git`、转小写；不同机器不同克隆路径自动聚合 |
| **L2** | Git 仓库但尚无 remote | `local/xzcode--9f3a1c2d` | 取根提交 `git rev-list --max-parents=0 HEAD` 前 8 位 |
| **L3** | 非 Git 目录 / 临时目录 | `untracked/mbp-work/scratch` | 混入 `device_id`，严防跨机同名目录误聚合 |

---

## 3. Canonical JSONL v1 数据模型契约

> **编码规则**：严格 UTF-8（无 BOM）、`\n` 换行、单行紧凑 JSON（禁止多行 pretty-print），确保 `head`、`tail`、`rg`、流式读取和强模型直读全兼容。

### 3.1 第 1 行：`meta`（原地刷新，保证 `head -n 1` 永远最新）

```typescript
export interface SessionLineage {
  parent_id: string;                            // 父会话 canonical id
  root_id: string;                              // 顶层主会话 canonical id
  relation: "spawn" | "fork" | "continue";      // 通吃 subagent 与分支/续聊
  spawn_call_id?: string;                       // 父会话中触发此子会话的 call_id
  role?: string;                                // 子 Agent 角色，如 "Codebase Researcher"
}

export interface SessionMeta {
  v: 1;
  type: "meta";
  id: string;                                   // "ses_a1b2c3d4e5f6"
  native_id: string;                            // 上游原始 ID
  agent: string;                                // "claude-code" | "codex" | "pi" | "cursor" | "antigravity" | "xzcode" | ...
  agent_version?: string;
  model?: string;                               // 主/最近使用模型
  device: string;                               // 产生会话的设备 slug
  project_id: string;                           // 三级项目指纹
  cwd_rel?: string;                             // 相对仓库根路径（绝不存本机绝对路径）
  git_branch?: string;
  git_commit?: string;                          // 起始或最近 HEAD 短 SHA
  lineage?: SessionLineage;                     // 主会话省略；subagent / fork 必填
  title?: string;                               // 自动提取或手动命名
  summary?: string;                             // 可选摘要（人工或模型回填）
  tags?: string[];
  files_touched?: string[];                     // 去重后的相对文件路径列表（Agent 快速定位核心）
  stats: {
    events: number;
    turns: number;                              // user 事件数
    tool_calls: number;
    subagents: number;
    tokens_in?: number;
    tokens_out?: number;
  };
  profile: string;                              // 落盘采用的净化策略名，如 "default"
  created_at: string;                           // ISO-8601 UTC
  updated_at: string;                           // ISO-8601 UTC
}
```

### 3.2 第 2 行起：扁平事件流（Strictly Append-Only）

所有正文事件共享极简公共信封：

```typescript
export interface BaseEvent {
  eid: string;              // 确定性幂等事件 ID（用于增量去重与 Git 冲突自动合并）
  seq: number;              // 会话内单调递增序号（1, 2, 3...）
  ts?: string;              // ISO-8601 UTC（上游无时间戳时省略）
  parent_eid?: string;      // 仅当上游存在非线性分支（如 Pi parentId 树）时记录
  branch?: string;          // 仅非主干分支事件记录
}
```

契约严格收敛为 **7 种正交事件类型**（覆盖对话层、工具层、协作层与里程碑）：

```typescript
export type ToolCategory =
  | "read" | "write" | "exec" | "search" | "web" | "mcp" | "subagent" | "other";

export interface AttachmentRef {
  kind: "image" | "file" | "code";
  name?: string;
  path?: string;            // 相对路径
  sha256?: string;
  bytes?: number;
}

export interface TruncationInfo {
  original_bytes: number;
  original_lines?: number;
  strategy: "head_tail" | "head" | "omitted";
}

export type CanonicalEvent =
  // 1. 用户输入
  | (BaseEvent & {
      type: "user";
      text: string;
      attachments?: AttachmentRef[];
    })
  // 2. 模型推理链（独立事件，便于按需剥离或 Web UI 折叠）
  | (BaseEvent & {
      type: "thinking";
      text: string;
      model?: string;
      redacted?: boolean;   // 上游为加密/隐藏 thinking 时标记为 true
    })
  // 3. 模型正式回复
  | (BaseEvent & {
      type: "assistant";
      text: string;
      model?: string;
    })
  // 4. 工具调用（保留原始 name，同时提供归一化 category + target）
  | (BaseEvent & {
      type: "tool_call";
      call_id: string;
      name: string;
      category?: ToolCategory;
      target?: string;      // 如文件路径 "src/auth.ts" 或命令 "pnpm test"
      args?: Record<string, unknown>;
    })
  // 5. 工具结果（显式标记截断，避免误导阅读的 Agent）
  | (BaseEvent & {
      type: "tool_result";
      call_id: string;
      ok: boolean;
      text?: string;
      truncated?: TruncationInfo;
      blob_ref?: string;    // 若本机留存全量，指向 .local/blobs/<sha256>
    })
  // 6. 子 Agent 引用锚点（实现渐进式上下文披露）
  | (BaseEvent & {
      type: "subagent_ref";
      call_id?: string;
      child_id: string;
      child_path: string;   // 相对父文件目录的路径，如 "./<main>.subagents/sub__xxx.jsonl"
      role?: string;
      prompt_brief?: string;
      summary?: string;     // 子 Agent 最终返回结论摘要
      status?: "completed" | "failed" | "running";
    })
  // 7. 关键里程碑（compaction 压缩摘要、prune/context_edit、git commit、模型切换、人工批注）
  | (BaseEvent & {
      type: "checkpoint";
      kind: "compaction" | "prune" | "context_edit" | "git_commit" | "model_switch" | "note";
      text?: string;
      data?: Record<string, unknown>;
    });
```

### 3.3 `eid`（幂等事件 ID）生成规范
- 上游有稳定消息/事件 ID：`e_` + `sha256("${native_id}:${native_event_id}:${sub_index}").slice(0, 12)`
- 上游无独立事件 ID：`e_` + `sha256("${native_id}:${seq}:${type}:${text_or_args_prefix_200}").slice(0, 12)`

### 3.4 明确排除项（契约红线，默认永不落盘）
1. 固定 System Prompt 模板与完整 Tool JSON Schema 定义；
2. Streaming delta 碎片、UI 进度心跳、重试/限流内部日志；
3. Base64 原始图片与二进制 Blob（一律降级为 `AttachmentRef`）；
4. 未脱敏的高危凭证（API Keys、Bearer Token、PEM 私钥等）。

---

## 4. 净化与留存策略契约（Sanitization & Profiles）

净化管线是纯函数：`sanitize(rawSession, profile) -> CleanSession`，**同时服务于「入库落盘」与「按需导出指定内容文件」**。

```typescript
export interface RetentionProfile {
  name: string;
  include_types: CanonicalEvent["type"][];       // 白名单，例：["user", "assistant", ...]
  keep_system_prompt?: boolean;                  // 默认 false
  keep_thinking: boolean;                        // default: true; slim: false
  max_thinking_bytes: number;                    // default: 16384
  strip_file_body_in_args: boolean;              // default: true（write/edit 入参不存整文件原文，只留 path + 改动摘要/字节数）
  max_tool_arg_value_bytes: number;              // default: 1024
  max_tool_result_bytes: {
    ok: number;                                  // default: 2048（头 1KB + 尾 1KB）
    error: number;                               // default: 8192（报错堆栈常在尾部，放宽）
  };
  tool_result_categories_omit: ToolCategory[];   // default: ["read"]（读文件成功不存原文，只记 target + 行数/字节数）
  skip_empty_sessions: boolean;                  // default: true（跳过无有效 user/assistant 对话的失败空壳，如 Cursor 单行 turn_ended）
  redact_secrets: boolean;                       // default: true
  strip_local_home_path: boolean;                // 将 /Users/<name>/ 替换为 ~/，避免泄露用户名
}
```

**内置 3 个预设 Profile**：

| Profile | 适用场景 | 保留事件与裁剪规则 | 体积特征 |
| :--- | :--- | :--- | :--- |
| **`default`**（默认入库） | 私有 Git 主存储 + 通用强模型上下文恢复 | 全部 7 种；去 system prompt / base64；脱敏；**`read` 成功不存大文件原文**、**`write` 入参不存整文件源码**；其他成功结果头尾截断 2KB、报错放宽 8KB | ~15–60 KB / 会话（较原始减重 85%–95%） |
| **`slim`**（按需导出） | 极速投喂长历史给新 Agent | `user`, `assistant`, `tool_call`（仅 name/category/target）, **仅失败的** `tool_result`, `subagent_ref`, `checkpoint`（不含 `thinking`） | ~5–20 KB / 会话 |
| **`dialogue`**（按需导出） | 纯人类复盘 / 导出分享 | `user`, `assistant`, `subagent_ref` | 极小 |

> [!TIP]
> 未来如果要支持「针对某类场景保存定制内容文件」（例如导出给团队评审或喂给只关心改动的 Agent），用户只需在 `vault.json` 新增一条自定义 Profile，零代码改动即可同时生效于入库或 `export`。

---

## 5. 本地派生索引与 Git 同步协议

### 5.1 `.local/manifest.jsonl`（永不进 Git）
每条记录直接由对应 `.jsonl` 的第 1 行 `meta` + 相对路径 `rel_path` 投影而成：
- 任意一台设备 `collect` 或 `git pull` 完成后，只需读取**变动文件的第 1 行**增量更新 `manifest.jsonl`；
- 5,000 个会话总计 ~2 MB，元数据筛选耗时 <10 ms；全文搜索由外部 `rg --json sessions/` 完成。

### 5.2 Git 零冲突同步流程

```text
1. collect      : 增量扫描本机 Agent 源 → 经 Profile 净化写入 sessions/ → 更新 .local/watermarks.json
2. commit       : git add sessions/ vault.json && git commit -m "sync(<device>): +N ~M sessions"
3. pull         : git pull --rebase
                  └─ 若极少数情况出现同一 .jsonl 冲突，自动触发「JSONL 语义合并器」：
                     • Line 1 (meta) : 取 updated_at 较新者 + 合并 files_touched/tags 并集 + 重算 stats
                     • Lines 2+      : 按 eid 去重取并集，按 (ts, seq) 稳定排序写回
4. push         : git push
5. refresh-idx  : 根据拉取的变更文件，毫秒级增量刷新 .local/manifest.jsonl
```

---

## 6. 采集器接口契约（Adapter Boundary）

任何上游解析能力（无论是直接读 JSONL、读 SQLite，还是桥接 `txcript`）只需实现以下极简接口，即可彻底与核心库解耦：

```typescript
export interface NativeSessionRef {
  agent: string;
  native_id: string;
  source_path: string;          // 原生文件或数据库路径
  mtime_ms: number;
  size_bytes: number;
}

export interface RawExtractedSession {
  meta: Omit<SessionMeta, "v" | "type" | "id" | "device" | "project_id" | "profile" | "stats">;
  cwd_abs?: string;             // 仅传递给 core 计算 project_id 与 cwd_rel，不写入最终 JSONL
  events: Omit<CanonicalEvent, "eid" | "seq">[];
  /** 可选：上游记录的原始事件 ID，与 events 一一对应，用于生成确定性 eid */
  native_event_ids?: (string | undefined)[];
}

export interface SessionAdapter {
  readonly agent: string;
  discover(opts?: { roots?: string[] }): AsyncIterable<NativeSessionRef>;
  extract(ref: NativeSessionRef): Promise<RawExtractedSession | null>;
}
```

**为什么这个边界足够优雅**：
- Adapter **不关心** `device_id`、`project_id` 指纹、脱敏、截断、文件名、Git 同步、索引——它只做最纯粹的「把原生格式读出来」；
- 你的 `xzcode`、开源社区的 `txcript` 桥接器、乃至外部 CLI 脚本适配器，全都可以无痛挂载到同一套流水线上。

---

## 7. 开源 Monorepo 结构规划（标准 ESM TypeScript，兼容 Node 22+ 与 Bun）

```text
xzctx/
├── packages/
│   ├── contract/       # @xzctx/contract — 零重依赖：Zod Schema + TS Types + Sanitizer + Identity + JSONL Codec
│   ├── adapters/       # @xzctx/adapters — 6 个首发纯 TS Adapter：xzcode, pi, claude-code, codex, antigravity, cursor
│   ├── vault/          # @xzctx/vault — 文件存储、.local/manifest 派生、rg 检索、Git 自动同步与语义合并
│   └── cli/            # @xzctx/cli — 命令行入口（init / collect / sync / find / show / export）+ Agent SKILL.md
├── apps/
│   └── web/            # Phase 2：面向人类的可视化阅读、时间线、Subagent 树、筛选面板
├── docs/
│   └── CONTRACT.md     # 公开契约规范文档（即本文演进版）
└── package.json        # pnpm workspace 配置
```
