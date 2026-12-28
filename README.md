<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

# xzctx

**Agent-friendly, zero-database JSONL session vault, local Web viewer, and cross-device Git sync for AI coding agents.**

Unify scattered sessions from **Claude Code**, **Codex**, **Cursor**, **Antigravity**, **OpenCode**, **Gemini CLI**, **Pi**, and **xzcode** into clean, high-signal, sanitized JSONL files—synced conflict-free through your own private Git repository—so any capable agent only needs a file path or targeted handoff packet to inherit full cross-tool, cross-machine context.

<p align="center">
  <img src="./docs/assets/preview-light.png" alt="xzctx Web Viewer — Atelier Paper (Light)" width="100%" />
</p>
<p align="center">
  <em>Local Web Workbench (<code>xzctx web</code>) — Light theme ("Atelier Paper"): starred pinning, grouped tool timelines, error highlighting, subagent cards, and session inspector.</em>
</p>

---

## Why `xzctx`?

Switching between AI coding agents (or between a work laptop and a home machine) usually traps context inside incompatible vendor logs—gigabytes of repeated system prompts, raw file dumps, base64 images, encrypted thinking signatures, and binary SQLite files.

Instead of attempting brittle $N \times N$ native-format translation, `xzctx` embraces a simpler reality: **modern frontier models recover full context directly when given one clean, readable session file path.**

### Core Design Principles

1. **JSONL as Single Source of Truth (Zero Database)**
   No opaque SQLite primary store. Every session is a self-contained, flat event-stream `.jsonl` file (`meta` header + 7 canonical event types) that humans, shell tools, and AI agents can read directly. All local caches (`.local/manifest.jsonl`, `.local/watermarks.json`, `.local/health.json`) are disposable and never committed to Git.
2. **High-Signal Sanitization (85%–95% Smaller)**
   Automatically strips fixed system prompts, tool schemas, vendor XML scaffolding, encrypted thinking blobs / tool signatures, multi-MB base64 images, and secrets (`sk-*`, `ghp_*`, `Bearer`, structured env/header/JSON credentials, local home paths; place custom sensitive `redact_literals` in local-only `.local/redaction.json` so plaintext never enters Git). Omits bulk `read` file contents and large `write` bodies (`> 1.5 KB`), while preserving surgical small diffs (`<= 1.5 KB`), error outputs (up to 8 KB), high-value plan/subagent results (up to 8 KB), and compaction summaries (up to 24 KB).
3. **Physical Isolation by Agent + Native Subagent Clustering**
   Sessions live at `sessions/<agent>/<YYYY-MM>/<YYYYMMDD-HHmm>__<title-slug>__<id8>.jsonl`. Spawned subagents cluster beside their parent in `*.subagents/sub__<role>__<id8>.jsonl`, referenced inline via `subagent_ref` for progressive context disclosure.
4. **Conflict-Free Multi-Device Git Sync & Non-Destructive Curation**
   `xzctx sync` automatically performs event-level (`eid`) semantic merges on concurrent JSONL edits and 3-way merges on root curation ledgers (`stars.jsonl`, `tombstones.jsonl`, and `annotations.jsonl`). Custom titles, remarks/notes, and `#tags` live in `annotations.jsonl` rather than mutating immutable session files, so `collect --force` never overwrites your curation.
5. **Targeted Segment Handoff (`xzctx handoff` + Web Selection Modal)**
   When a full session is too long, slice exact turns (`--turns 2-5`, `last:3`) or event IDs (`--eids`), apply optional token/character budgets (`--max-tokens`, `--max-chars`) and projection profiles (`default | slim | dialogue`), and run a read-only **Git File Drift** check against your local checkout to see which touched files changed since the session ran.
6. **Local Editorial Web Viewer (`xzctx web`)**
   A refined 3-column local web workbench (Warm Paper Light & Obsidian Dark themes) with Codex/Antigravity-style conversation rendering, grouped collapsible tool timelines, inline Subagent Slide-Over drawers, Turn outline jump links, inline title/note/tag curation, turn/segment selection with a live Handoff Preview modal, `Copy Path` (shortcut `y`), `Default | Slim | Dialogue` projection switcher, Stars (`★ STARRED`), `Recent | Turns` sorting, and safe tombstone deletion.
7. **Built-in Upstream Schema Drift Detection**
   Because agent vendors frequently evolve their log formats, every `collect` run and `xzctx doctor --strict` monitors for unknown record/block types, parse error spikes, unrecognized file extensions, silent empty extractions, or relocated directories—surfacing alerts in both CLI and the Web UI banner.

---

## Supported Agents (Pure TypeScript, Zero External Binaries)

All adapters are strictly **read-only** against native agent directories and use Node's built-in `node:sqlite` and `node:zlib` (zstd/gzip).

| Agent | Adapter ID | Native Source | Highlights & Subagent Lineage |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-code` | `~/.claude/projects/**/*.jsonl` & `transcripts/` | `<uuid>/subagents/agent-*.jsonl`, `teamName` lineage, title precedence, `isCompactSummary`, strips `<local-command-caveat>` |
| **Codex** | `codex` | `~/.codex/{sessions,archived_sessions}/**/*.jsonl[.zst]` + `state_*.sqlite` | Built-in `.zst` dedup, 3-way `spawn`/`fork` lineage, strips `developer` & XML scaffolding, `exec_command_end` dedup, `agent_message` & base64 image stripping |
| **Cursor** | `cursor` | `globalStorage/state.vscdb` (`node:sqlite`) + `~/.cursor/projects/**/agent-transcripts/**/*.jsonl` | Dual-source dedup, full `toolFormerData` calls & results, strips signature-only thinking, `subagents/*.jsonl` |
| **Antigravity** | `antigravity` | `~/.gemini/antigravity*/brain/*/.system_generated/logs/transcript.jsonl` + `conversation_summaries.db` | Selective `transcript_full.jsonl` hydration for errors/checkpoints, `.system_generated/subagents/*.json`, Swarm worker transcripts |
| **OpenCode** | `opencode` | `~/.local/share/opencode/opencode.db` (`node:sqlite`, `$OPENCODE_DATA` / `$XDG_DATA_HOME`) + legacy `storage/session/` JSON | Supports v1 (`session`/`message`/`part`) & v2 (`session_v2`/`session_message`) SQLite schemas, channel `*.db` files & legacy JSON fallback, `parent_id` subagent lineage |
| **Gemini CLI** | `gemini-cli` | `~/.gemini/tmp/<project>/chats/session-*.{jsonl,json}` (`$GEMINI_CLI_HOME`) + `~/.gemini/projects.json` | `.jsonl`/`.json` dedup (preferring `.jsonl`), `$set`/`$patch`/`$rewindTo` rewind & alt-branch reconstruction, `toolCalls[]` pairing, `thoughts` & compaction checkpoints, `.project_root`/`projects.json` mapping |
| **Pi** | `pi` | `~/.pi/agent/sessions/**/*.jsonl` | `parentId` active-branch trunk reconstruction (abandoned branches tagged `branch:"alt"`), `compaction` / `prune` / `context_edit` |
| **xzcode** | `xzcode` | `~/.xzcode/sessions/ses_*/session.jsonl` | Shared Pi-lineage tree + `plugins/subagent/runtime/{contacts,work}/*.json` |

---

## Quick Start

Requires **Node.js >= 22.15** (built-in `node:sqlite` and zstd support; zero native C++ build steps).

```bash
# 1. Clone, install, and build
git clone https://github.com/zlxxlz1026/xzctx.git
cd xzctx
npm install
npm run build

# Optional: link `xzctx` globally
npm link -w packages/cli

# 2. Initialize your personal local vault (stored separately at ~/.xzctx — never inside this repo)
xzctx init

# 3. Preview extraction & compression ratio (read-only dry run)
xzctx collect --dry-run

# 4. Collect sessions across all detected agents
xzctx collect

# 5. Launch the local Web Session Viewer (opens http://127.0.0.1:3456 with background incremental collect)
xzctx web
```

---

## CLI Reference

```bash
# Collect & audit
xzctx collect [--agent codex,claude-code,opencode,gemini-cli] [--force] [--dry-run] [--strict]
xzctx doctor [--sample 10] [--strict]      # Audit upstream schema drift (exits 2 on error with --strict)
xzctx audit [--staged] [--strict]          # Scan vaulted sessions & annotations for leaked secrets or home paths
xzctx stats [--json]                       # Vault counts & storage breakdown by agent

# Search, slice & hand off to another Agent
xzctx find "oauth mutex" --since 7d        # Metadata (incl. custom titles/notes/tags) + semantic full-text search
xzctx find --tag auth --tag v2             # Filter by tags (repeatable list flags merge automatically)
xzctx find --starred --paths               # Print absolute paths of starred sessions
xzctx find --sort turns --limit 10         # Surface deepest multi-turn sessions
xzctx handoff <id> --turns 2-5 --max-tokens 4000 [--copy] [-o handoff.md] [--no-git-check]
xzctx show <id> --turns last:3 --profile slim --format md [--check-git]
xzctx export <id> --turns 1,4-6 --eids e1,e2 --profile dialogue --format jsonl -o excerpt.jsonl

# Curate (Git-tracked in annotations.jsonl, stars.jsonl & tombstones.jsonl; native files never touched)
xzctx rename <id> "OAuth single-flight fix"         # Custom title override (use --clear to revert)
xzctx note <id> "Decision: lock per tenant"         # Save remark/note (omit text to view; --clear to remove)
xzctx tag <id> auth bugfix                          # Add tags (--rm/--remove, --set, --clear, or `tag --list`)
xzctx annotate <id> --title "..." --note "..." --add-tag v2 --rm-tag wip
xzctx star <id>                                     # Star / pin a session
xzctx unstar <id>                                   # Remove star
xzctx rm <id>                                       # Safe delete via tombstone (alias: delete; blocks resurrection)
xzctx restore --list                                # List tombstoned sessions
xzctx restore <id> --collect                        # Remove tombstone and re-collect from native source

# Web UI & Cross-Device Git Sync
xzctx web [--port 3456] [--no-open] [--no-sync]     # Alias: xzctx ui (`--no-sync` skips startup local collect)
xzctx init --remote git@github.com:<you>/<private-vault>.git
xzctx sync [--no-push] [--force-push-secrets]       # Commit, pull, auto-merge conflicts, audit secrets & push
```

> **Privacy Note:** Your collected sessions live in `~/.xzctx` (or `$XZCTX_VAULT_DIR`), completely separate from this source repository. Always sync your `~/.xzctx` vault to a **private** Git repository.

---

## Local Web Workbench (`xzctx web`)

<p align="center">
  <img src="./docs/assets/preview-dark.png" alt="xzctx Web Viewer — Obsidian Studio (Dark) with Subagent Slide-Over Drawer" width="100%" />
</p>
<p align="center">
  <em>Dark theme ("Obsidian Studio") with the Subagent Slide-Over Drawer open — inspect spawned agent runs alongside the parent conversation without losing scroll position.</em>
</p>

- **3-Zone Editorial Layout**: Collapsible left session navigator, comfortable centered conversation stream, and right contextual drawer (Inspector / Subagent Slide-Over).
- **Atelier Paper (Light) & Obsidian Studio (Dark)**: Dual-theme palette with syntax-highlighted Markdown code blocks and copy buttons.
- **One-Click Agent Handoff & Segment Selection**: Press `y` or click **`Copy Path`** in the session header (or inside any subagent drawer) to copy the absolute `.jsonl` path. Press `v` (or click Select) to enter **Segment Selection Mode**—click turns or `Shift+Click` ranges, toggle individual blocks inline, and use the floating **Selection Dock** (`All` / `Last N`, live token estimate, and `Full | 2k | 4k | 8k` budget caps) to copy immediately or open the **Save & Handoff Modal** to switch `Markdown | JSONL`, `Default | Slim | Dialogue`, token caps (`2k`–`16k`), inspect read-only **Git File Drift** for touched files, and copy or download.
- **Inline Curation (`annotations.jsonl`)**: Double-click any session title or press `r` to set a custom title (with one-click reset to original), add/remove `#tags` with autocomplete, record persistent remarks/notes, and filter sessions from the sidebar tag strip—all Git-synced cleanly via `annotations.jsonl`.
- **Smart Activity Grouping**: Pairs parallel `tool_call` + `tool_result` events by `call_id`, folds consecutive exploration steps into crisp summaries (`Explored 4 files · Ran 2 commands`), keeps errors auto-surfaced, and renders inline small diffs cleanly.
- **Curate & Navigate Long Sessions**: `★ STARRED` collapsible pinned group, composable `★` / agent / project / `#tag` / month filters, `Recent | Turns` sorting, `Turns` outline jump-to-turn, `⌘K` Quick Switcher, and safe delete with confirmation.
- **Startup Incremental Collect & Drift Banner**: Opens instantly, runs a one-shot local incremental `collect` on startup (disable with `--no-sync`), refreshes automatically, and raises a prominent top banner only when upstream schema drift is detected.

---

## Teaching Your Agents to Use `xzctx`

Copy or symlink [`skills/xzctx/SKILL.md`](./skills/xzctx/SKILL.md) into your agent skills directory (`~/.agents/skills/xzctx/`, `~/.claude/skills/xzctx/`, etc.). Any agent can then run `xzctx find ... --paths` and read the returned `.jsonl` file directly to recover cross-agent context.

---

## Architecture

```text
xzctx/
├── packages/
│   ├── contract/   # @xzctx/contract — Zod v1 Schema, Sanitizer, Identity, Handoff Slicer, JSONL Codec & 3-Way Mergers
│   ├── adapters/   # @xzctx/adapters — 8 pure-TS read-only adapters (shared Pi-family base)
│   ├── vault/      # @xzctx/vault    — Collector, Manifest, Search, Annotations, Stars, Tombstones, Handoff, Audit & Git Sync
│   ├── web/        # @xzctx/web      — Zero-dep Node HTTP REST API + React/Vite Editorial Web Viewer
│   └── cli/        # @xzctx/cli      — `xzctx` CLI entrypoint
├── skills/
│   └── xzctx/      # SKILL.md for teaching coding agents to look up past sessions
└── docs/
    └── CONTRACT.md # Formal Canonical JSONL v1 Specification
```

See [docs/CONTRACT.md](./docs/CONTRACT.md) for the complete Contract v1 specification.

---

## Acknowledgements & References

`xzctx` builds on the shoulders of outstanding open-source work in the AI coding agent session ecosystem. During our research and design of the contract layer and pure-TypeScript adapters, we closely studied and referenced:

- **[vshulcz/deja-vu](https://github.com/vshulcz/deja-vu)** (MIT) — Pioneering zero-cloud, zero-dependency Go local memory layer for 55+ coding agents. We directly referenced `deja-vu`'s real-world native discovery paths, Antigravity XML stripping rules, Cursor dual-source (`state.vscdb` + JSONL) insights, and conceptual separation between conversational speech and bulk tool records.
- **[skillsynchq/txcript](https://github.com/skillsynchq/txcript)** (Apache-2.0) — Clean Rust/WASM transcript conversion engine ("Pandoc for AI chats"). We referenced `txcript`'s `docs/formats/*.md` format edge cases and unified `Lineage` (`spawn` / `fork` / `continue`) modeling.

We also drew inspiration from the broader ecosystem including [Atuin Threads](https://github.com/atuinsh/atuin), [Entire CLI](https://github.com/entireio/cli), [AgentsView](https://github.com/kenn-io/agentsview), [SpecStory](https://github.com/specstoryai/getspecstory), and [CASS](https://github.com/Dicklesworthstone/coding_agent_session_search).

---

## License

[MIT](./LICENSE)
