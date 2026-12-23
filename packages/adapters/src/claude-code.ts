import fs from "node:fs";
import path from "node:path";
import type {
  AttachmentRef,
  DiscoverOptions,
  NativeSessionRef,
  RawEventInput,
  RawExtractedSession,
  SessionAdapter,
} from "@xzctx/contract";
import {
  createDiagnosticsTracker,
  extractTextFromContent,
  readJsonlRecords,
  resolveHome,
  resolveMungedCwd,
  safeJsonObject,
  toIsoTimestamp,
  walkFiles,
} from "./utils.js";

const CLAUDE_KNOWN_IGNORED_TYPES = new Set([
  "permission-mode",
  "mode",
  "file-history-snapshot",
  "file-history-delta",
  "last-prompt",
  "progress",
  "system",
  "queue-operation",
  "attachment",
  "pr-link",
  "turn_duration",
  "away_summary",
  "compact_boundary",
]);

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const COMMAND_NAME_RE = /<command-name>\s*([^<]+?)\s*<\/command-name>/i;
const COMMAND_ARGS_RE = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/i;
const LOCAL_STDOUT_RE = /<local-command-stdout>\s*([\s\S]*?)\s*<\/local-command-stdout>/i;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function decodeClaudeProjectFolder(encodedName: string): string | undefined {
  // Strip git worktree suffix (e.g. "-Users-x-proj--worktrees-feat") before resolving
  const wtIdx = encodedName.indexOf("--worktrees-");
  const base = wtIdx > 0 ? encodedName.slice(0, wtIdx) : encodedName;
  return resolveMungedCwd(base);
}

function defaultClaudeRoots(homeDir?: string): string[] {
  const cfgDir =
    process.env.CLAUDE_CONFIG_DIR?.trim() ||
    path.join(resolveHome(homeDir), ".claude");
  const candidates = [
    path.join(cfgDir, "projects"),
    path.join(cfgDir, "transcripts"),
  ];
  return candidates.filter((p) => fs.existsSync(p));
}

export class ClaudeCodeAdapter implements SessionAdapter {
  readonly agent = "claude-code";
  private mainSessionIds = new Set<string>();

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const roots = opts?.roots ?? defaultClaudeRoots(opts?.homeDir);
    this.mainSessionIds.clear();

    const refs: NativeSessionRef[] = [];
    for (const root of roots) {
      for await (const filePath of walkFiles(root, (full, name) => {
        if (!name.endsWith(".jsonl")) return false;
        // Skip Claude tool-results & workflows side-files
        if (
          full.includes(`${path.sep}tool-results${path.sep}`) ||
          full.includes(`${path.sep}workflows${path.sep}`)
        ) {
          return false;
        }
        return true;
      })) {
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(filePath);
        } catch {
          continue;
        }

        const stem = path.basename(filePath, ".jsonl");
        const dirName = path.basename(path.dirname(filePath));
        const isSubagent = dirName === "subagents" && stem.startsWith("agent-");

        if (isSubagent) {
          const parentDir = path.basename(path.dirname(path.dirname(filePath)));
          const agentId = stem.replace(/^agent-/, "");
          refs.push({
            agent: this.agent,
            native_id: agentId,
            source_path: filePath,
            mtime_ms: stat.mtimeMs,
            size_bytes: stat.size,
            parent_native_id: parentDir,
          });
        } else {
          this.mainSessionIds.add(stem);
          refs.push({
            agent: this.agent,
            native_id: stem,
            source_path: filePath,
            mtime_ms: stat.mtimeMs,
            size_bytes: stat.size,
          });
        }
      }
    }

    for (const r of refs) yield r;
  }

  private resolveTeamParent(teamName: string, selfId: string): string | undefined {
    const m = teamName.match(/^session-([a-f0-9]{6,})$/i);
    if (!m || !m[1]) return undefined;
    const prefix = m[1].toLowerCase();
    const matches = Array.from(this.mainSessionIds).filter(
      (id) => id !== selfId && id.toLowerCase().startsWith(prefix),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    const events: RawEventInput[] = [];
    let cwdAbs: string | undefined;
    let gitBranch: string | undefined;
    let agentVersion: string | undefined;
    let model: string | undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let parentNativeId = ref.parent_native_id;
    let subagentRole = ref.subagent_role;
    let nativeId = ref.native_id;
    let tokensIn = 0;
    let tokensOut = 0;
    let hasTokens = false;

    // Title precedence from txcript docs/formats/claude-code.md:
    // custom-title > agent-name > ai-title > first summary
    let customTitle: string | undefined;
    let agentNameTitle: string | undefined;
    let aiTitle: string | undefined;
    let summaryTitle: string | undefined;

    const diag = createDiagnosticsTracker();
    const toolCallNameById = new Map<string, string>();
    const seenSubagentIds = new Set<string>();

    for await (const rec of readJsonlRecords(ref.source_path, diag)) {
      const type = typeof rec.type === "string" ? rec.type : "";
      const ts = toIsoTimestamp(rec.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (!cwdAbs && typeof rec.cwd === "string" && rec.cwd) cwdAbs = rec.cwd;
      if (
        !gitBranch &&
        typeof rec.gitBranch === "string" &&
        rec.gitBranch &&
        rec.gitBranch !== "HEAD"
      ) {
        gitBranch = rec.gitBranch;
      }
      if (!agentVersion && typeof rec.version === "string" && rec.version) {
        agentVersion = rec.version;
      }

      // Detect sidechain subagent lineage
      if (rec.isSidechain === true && typeof rec.sessionId === "string") {
        if (!parentNativeId && rec.sessionId !== nativeId) {
          parentNativeId = rec.sessionId;
        }
        if (typeof rec.agentId === "string" && rec.agentId) {
          nativeId = rec.agentId;
        }
      }

      // Detect Claude Code teammate lineage (`teamName: "session-<prefix8>"` + `agentName`)
      if (
        !parentNativeId &&
        typeof rec.teamName === "string" &&
        rec.teamName.startsWith("session-")
      ) {
        const resolvedLead = this.resolveTeamParent(rec.teamName, nativeId);
        if (resolvedLead) {
          parentNativeId = resolvedLead;
          if (!subagentRole && typeof rec.agentName === "string" && rec.agentName) {
            subagentRole = rec.agentName;
          }
        }
      }

      // Title lines
      if (type === "custom-title") {
        const t = rec.customTitle ?? rec.title;
        if (typeof t === "string" && t.trim()) customTitle = t.trim();
        continue;
      }
      if (type === "agent-name") {
        const t = rec.agentName ?? rec.name;
        if (typeof t === "string" && t.trim()) agentNameTitle = t.trim();
        continue;
      }
      if (type === "ai-title") {
        const t = rec.aiTitle ?? rec.title;
        if (typeof t === "string" && t.trim()) aiTitle = t.trim();
        continue;
      }
      if (type === "summary" && typeof rec.summary === "string") {
        const s = rec.summary.trim();
        if (s && !summaryTitle) summaryTitle = s;
        events.push({
          type: "checkpoint",
          kind: "compaction",
          ts,
          text: s,
        });
        continue;
      }

      // Newer Claude CLIs write slash-command output under system/local_command
      if (type === "system" && rec.subtype === "local_command") {
        const content = typeof rec.content === "string" ? rec.content : "";
        const cmdMatch = content.match(COMMAND_NAME_RE);
        if (cmdMatch && cmdMatch[1]) {
          const argsMatch = content.match(COMMAND_ARGS_RE);
          events.push({
            type: "checkpoint",
            kind: "note",
            ts,
            text: `Ran slash command ${cmdMatch[1]}${argsMatch?.[1] ? ` ${argsMatch[1]}` : ""}`,
          });
        }
        continue;
      }

      if (CLAUDE_KNOWN_IGNORED_TYPES.has(type)) continue;
      if (rec.isMeta === true) continue;

      if (type !== "user" && type !== "assistant") {
        if (type) diag.recordUnknownType(type);
        continue;
      }

      const uuid = typeof rec.uuid === "string" ? rec.uuid : undefined;
      const msg = rec.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") continue;

      if (type === "user") {
        // Compaction summaries injected as `isCompactSummary: true` user lines
        if (rec.isCompactSummary === true) {
          const text = extractTextFromContent(msg.content);
          if (text) {
            events.push({
              type: "checkpoint",
              kind: "compaction",
              ts,
              native_event_id: uuid,
              text,
            });
          }
          continue;
        }

        const content = msg.content;
        if (typeof content === "string") {
          const trimmed = content.trim();
          if (!trimmed || trimmed.startsWith("<local-command-caveat>")) {
            continue;
          }
          const cmdMatch = trimmed.match(COMMAND_NAME_RE);
          if (cmdMatch && cmdMatch[1] && trimmed.startsWith("<command-")) {
            const argsMatch = trimmed.match(COMMAND_ARGS_RE);
            events.push({
              type: "checkpoint",
              kind: "note",
              ts,
              native_event_id: uuid,
              text: `Ran slash command ${cmdMatch[1]}${argsMatch?.[1] ? ` ${argsMatch[1]}` : ""}`,
            });
            continue;
          }
          const stdoutMatch = trimmed.match(LOCAL_STDOUT_RE);
          if (stdoutMatch && trimmed.startsWith("<local-command-stdout>")) {
            const outClean = stripAnsi(stdoutMatch[1] ?? "").trim();
            if (outClean) {
              events.push({
                type: "checkpoint",
                kind: "note",
                ts,
                native_event_id: uuid,
                text: outClean.slice(0, 1000),
              });
            }
            continue;
          }

          events.push({
            type: "user",
            ts,
            native_event_id: uuid,
            text: trimmed,
          });
        } else if (Array.isArray(content)) {
          const textParts: string[] = [];
          const attachments: AttachmentRef[] = [];
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            const bt = typeof b.type === "string" ? b.type : "";
            if (bt === "text" && typeof b.text === "string") {
              if (!b.text.trim().startsWith("<local-command-caveat>")) {
                textParts.push(b.text);
              }
            } else if (bt === "image") {
              attachments.push({ kind: "image" });
            } else if (bt === "tool_result") {
              const callId =
                typeof b.tool_use_id === "string"
                  ? b.tool_use_id
                  : `cc_res_${events.length + 1}`;
              const text = extractTextFromContent(b.content);
              const isErr = Boolean(b.is_error);
              const toolName = toolCallNameById.get(callId);

              const agentIdMatch =
                toolName === "Agent" || toolName === "Task"
                  ? text.match(/agentId:\s*([a-zA-Z0-9_-]+)/)
                  : null;
              if (
                agentIdMatch &&
                agentIdMatch[1] &&
                !seenSubagentIds.has(agentIdMatch[1])
              ) {
                seenSubagentIds.add(agentIdMatch[1]);
                events.push({
                  type: "subagent_ref",
                  ts,
                  native_event_id: uuid,
                  call_id: callId,
                  child_native_id: agentIdMatch[1],
                  summary: text.slice(0, 500),
                  status: isErr ? "failed" : "completed",
                });
              } else {
                events.push({
                  type: "tool_result",
                  ts,
                  native_event_id: uuid,
                  call_id: callId,
                  ok: !isErr,
                  text,
                  tool_name: toolName,
                });
              }
            }
          }
          const combined = textParts.join("\n").trim();
          if (combined || attachments.length > 0) {
            events.push({
              type: "user",
              ts,
              native_event_id: uuid,
              text: combined,
              attachments: attachments.length > 0 ? attachments : undefined,
            });
          }
        }
      } else if (type === "assistant") {
        if (rec.isApiErrorMessage === true) continue;
        if (typeof msg.model === "string" && msg.model) model = msg.model;
        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage) {
          const inp = Number(usage.input_tokens ?? 0);
          const out = Number(usage.output_tokens ?? 0);
          if (inp > 0 || out > 0) {
            tokensIn += inp;
            tokensOut += out;
            hasTokens = true;
          }
        }

        const content = msg.content;
        if (typeof content === "string" && content.trim()) {
          events.push({
            type: "assistant",
            ts,
            native_event_id: uuid,
            text: content,
            model,
          });
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            const bt = typeof b.type === "string" ? b.type : "";
            if (bt === "thinking") {
              const t = typeof b.thinking === "string" ? b.thinking.trim() : "";
              if (t) {
                events.push({
                  type: "thinking",
                  ts,
                  native_event_id: uuid,
                  text: t,
                  model,
                });
              }
            } else if (
              bt === "text" &&
              typeof b.text === "string" &&
              b.text.trim()
            ) {
              events.push({
                type: "assistant",
                ts,
                native_event_id: uuid,
                text: b.text,
                model,
              });
            } else if (bt === "tool_use" || bt === "server_tool_use") {
              const callId =
                typeof b.id === "string" && b.id
                  ? b.id
                  : `cc_call_${events.length + 1}`;
              const name = typeof b.name === "string" ? b.name : "unknown";
              toolCallNameById.set(callId, name);
              events.push({
                type: "tool_call",
                ts,
                native_event_id: uuid,
                call_id: callId,
                name,
                args: safeJsonObject(b.input),
              });
            } else if (
              bt &&
              bt !== "redacted_thinking" &&
              bt !== "web_search_tool_result"
            ) {
              diag.recordUnknownBlock(`assistant:${bt}`);
            }
          }
        }
      }
    }

    if (!cwdAbs) {
      const parentDir = path.dirname(ref.source_path);
      const projDirName =
        path.basename(parentDir) === "subagents"
          ? path.basename(path.dirname(path.dirname(parentDir)))
          : path.basename(parentDir);
      cwdAbs = decodeClaudeProjectFolder(projDirName);
    }

    const title = customTitle ?? agentNameTitle ?? aiTitle ?? summaryTitle;

    return {
      agent: this.agent,
      native_id: nativeId,
      agent_version: agentVersion,
      model,
      cwd_abs: cwdAbs,
      git_branch: gitBranch,
      title,
      lineage: parentNativeId
        ? {
            parent_native_id: parentNativeId,
            relation: "spawn",
            role: subagentRole,
          }
        : undefined,
      tokens_in: hasTokens ? tokensIn : undefined,
      tokens_out: hasTokens ? tokensOut : undefined,
      created_at: createdAt,
      updated_at: updatedAt,
      events,
      diagnostics: diag.finish(),
    };
  }
}
