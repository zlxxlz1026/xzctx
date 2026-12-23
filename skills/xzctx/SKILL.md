---
name: xzctx
description: Search and read past AI coding agent sessions across Claude Code, Codex, Cursor, Antigravity, Pi, and xzcode stored in the local xzctx JSONL vault. Use when continuing prior work from another agent or another device, looking up past architectural decisions, or recovering prior debugging context.
---

# xzctx — Cross-Agent Session Context Lookup

Your user maintains a unified, sanitized JSONL archive of past coding-agent sessions across multiple tools and machines in `~/.xzctx` (managed by the `xzctx` CLI).

## How to Recover Context

1. **Find relevant session paths** (metadata + full-text search):
   ```bash
   xzctx find "<keywords>" --limit 10
   # Filter by starred sessions, agent, project, or sort by deepest turns:
   xzctx find --starred --limit 10
   xzctx find --sort turns --limit 10
   xzctx find --project <project-substring> --limit 10
   xzctx find "<keywords>" --agent codex --json
   ```
2. **Read the returned `.jsonl` file directly**:
   - Line 1 is always `{"v":1,"type":"meta",...}` containing `title`, `project_id`, `agent`, `files_touched`, `stats`, and `lineage`.
   - Lines 2+ are flat sanitized events (`user`, `thinking`, `assistant`, `tool_call`, `tool_result`, `subagent_ref`, `checkpoint`).
   - System prompts and large raw `read` file bodies are already stripped, so files are compact and safe to read directly.
3. **Progressive disclosure for subagents**:
   - When you encounter a `subagent_ref` event, read its `summary` first.
   - Only open its relative `child_path` (`./<main>.subagents/sub__*.jsonl`) if you need the subagent's detailed investigation trace.
4. **Export a slimmer view if a session is very long**:
   ```bash
   xzctx show <session-id-prefix> --profile slim --format md
   ```
