import fs from "node:fs";
import path from "node:path";
import type {
  DiscoverOptions,
  LineageRelation,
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
  safeJsonObject,
  toIsoTimestamp,
  walkFiles,
} from "./utils.js";

const CODEX_KNOWN_IGNORED_TYPES = new Set([
  "world_state",
  "event_msg",
  "compacted",
  "inter_agent_communication",
  "inter_agent_communication_metadata",
]);

const CODEX_KNOWN_IGNORED_RESPONSE_SUBTYPES = new Set([
  "additional_tools",
  "ghost_snapshot",
  "configuration_update",
  "tool_search_call",
  "tool_search_output",
]);

// Codex runtime scaffolding blocks injected into role:"user" messages
// (can appear standalone, concatenated together, or prepended to real user prompts).
const CODEX_SCAFFOLDING_BLOCK_PATTERNS: RegExp[] = [
  /# AGENTS\.md instructions(?:\s+for\s+[^\n]*)?\s*\n+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi,
  /<skill>[\s\S]*?<\/skill>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<external_codex_apps_open_page>[\s\S]*?<\/external_codex_apps_open_page>/gi,
];

function stripCodexScaffolding(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    for (const re of CODEX_SCAFFOLDING_BLOCK_PATTERNS) {
      out = out.replace(re, "");
    }
    out = out.trim();
  } while (out !== prev && out.length > 0);

  if (!out) return "";
  if (out.startsWith("# AGENTS.md instructions for ") && out.length > 300) {
    return "";
  }
  return out;
}

function parseCodexSubagentNotification(text: string): {
  child_native_id: string;
  summary?: string;
  status: "completed" | "failed";
} | null {
  const m = text
    .trim()
    .match(/^<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>$/);
  if (!m || !m[1]) return null;
  try {
    const obj = JSON.parse(m[1]) as Record<string, unknown>;
    const agentId =
      (typeof obj.agent_id === "string" && obj.agent_id.trim()) ||
      (typeof obj.agent_path === "string" && obj.agent_path.trim()) ||
      "";
    if (!agentId) return null;
    const statusObj =
      obj.status && typeof obj.status === "object"
        ? (obj.status as Record<string, unknown>)
        : undefined;
    if (statusObj && statusObj.failed !== undefined) {
      const msg =
        typeof statusObj.failed === "string"
          ? statusObj.failed
          : JSON.stringify(statusObj.failed);
      return {
        child_native_id: agentId,
        summary: msg.slice(0, 600),
        status: "failed",
      };
    }
    if (statusObj && statusObj.error !== undefined) {
      const msg =
        typeof statusObj.error === "string"
          ? statusObj.error
          : JSON.stringify(statusObj.error);
      return {
        child_native_id: agentId,
        summary: msg.slice(0, 600),
        status: "failed",
      };
    }
    const completed = statusObj?.completed;
    const summary =
      typeof completed === "string"
        ? completed.slice(0, 600)
        : completed !== undefined
          ? JSON.stringify(completed).slice(0, 600)
          : undefined;
    return {
      child_native_id: agentId,
      summary,
      status: "completed",
    };
  } catch {
    return null;
  }
}

function unwrapCodexShellArgs(
  name: string,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!args) return undefined;
  if (name !== "exec_command" && name !== "shell" && name !== "exec") {
    return args;
  }
  const cmd = args.cmd ?? args.command;
  if (
    Array.isArray(cmd) &&
    cmd.length === 3 &&
    typeof cmd[0] === "string" &&
    /^(?:\/bin\/|\/usr\/bin\/)?(?:bash|sh|zsh)$/.test(cmd[0]) &&
    (cmd[1] === "-lc" || cmd[1] === "-c") &&
    typeof cmd[2] === "string"
  ) {
    return { ...args, command: cmd[2], cmd: undefined };
  }
  return args;
}

function extractCodexReasoningSummary(summary: unknown): string {
  if (typeof summary === "string") return summary.trim();
  if (!Array.isArray(summary)) return "";
  const parts: string[] = [];
  for (const item of summary) {
    if (typeof item === "string") parts.push(item);
    else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (typeof rec.text === "string") parts.push(rec.text);
    }
  }
  return parts.join("\n").trim();
}

function extractCodexLineage(payload: Record<string, unknown>): {
  parent_native_id: string;
  relation: LineageRelation;
  role?: string;
} | undefined {
  const source = payload.source;
  const topParent =
    typeof payload.parent_thread_id === "string" && payload.parent_thread_id
      ? payload.parent_thread_id
      : undefined;

  if (source && typeof source === "object") {
    const subagent = (source as Record<string, unknown>).subagent;
    if (subagent && typeof subagent === "object") {
      const sa = subagent as Record<string, unknown>;
      const threadSpawn = sa.thread_spawn as Record<string, unknown> | undefined;
      if (
        threadSpawn &&
        typeof threadSpawn.parent_thread_id === "string" &&
        threadSpawn.parent_thread_id
      ) {
        const role =
          typeof threadSpawn.agent_role === "string" && threadSpawn.agent_role
            ? threadSpawn.agent_role
            : typeof threadSpawn.agent_nickname === "string" &&
                threadSpawn.agent_nickname
              ? threadSpawn.agent_nickname
              : undefined;
        return {
          parent_native_id: threadSpawn.parent_thread_id,
          relation: "spawn",
          role,
        };
      }
      const otherRole = typeof sa.other === "string" ? sa.other : undefined;
      if (topParent) {
        return {
          parent_native_id: topParent,
          relation: "spawn",
          role: otherRole,
        };
      }
    }
  }

  if (topParent) {
    const threadSource =
      typeof payload.thread_source === "string" ? payload.thread_source : undefined;
    return {
      parent_native_id: topParent,
      relation: "spawn",
      role: threadSource && threadSource !== "user" ? threadSource : undefined,
    };
  }

  if (typeof payload.forked_from_id === "string" && payload.forked_from_id) {
    return {
      parent_native_id: payload.forked_from_id,
      relation: "fork",
    };
  }

  return undefined;
}

interface CodexDbMeta {
  title?: string;
  cwd?: string;
  parentThreadId?: string;
}

async function loadCodexStateDb(codexHome: string): Promise<Map<string, CodexDbMeta>> {
  const map = new Map<string, CodexDbMeta>();
  // Pick highest-numbered state_*.sqlite if present (e.g. state_5.sqlite)
  let dbPath: string | undefined;
  try {
    const candidates = fs
      .readdirSync(codexHome)
      .filter((f) => /^state_\d+\.sqlite$/.test(f))
      .sort()
      .reverse();
    if (candidates.length > 0) {
      dbPath = path.join(codexHome, candidates[0]!);
    }
  } catch {
    return map;
  }
  if (!dbPath || !fs.existsSync(dbPath)) return map;

  try {
    const mod = (await import("node:sqlite")) as {
      DatabaseSync: new (
        location: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(): Array<Record<string, unknown>> };
        close(): void;
      };
    };
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      try {
        for (const r of db
          .prepare(`SELECT id, title, cwd FROM threads`)
          .all()) {
          const id = typeof r.id === "string" ? r.id : "";
          if (!id) continue;
          map.set(id, {
            title:
              typeof r.title === "string" && r.title.trim()
                ? r.title.trim()
                : undefined,
            cwd:
              typeof r.cwd === "string" && r.cwd.trim()
                ? r.cwd.trim()
                : undefined,
          });
        }
      } catch {
        // threads table absent
      }
      try {
        for (const r of db
          .prepare(
            `SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges`,
          )
          .all()) {
          const parentId =
            typeof r.parent_thread_id === "string" ? r.parent_thread_id : "";
          const childId =
            typeof r.child_thread_id === "string" ? r.child_thread_id : "";
          if (parentId && childId) {
            const cur = map.get(childId) ?? {};
            cur.parentThreadId = parentId;
            map.set(childId, cur);
          }
        }
      } catch {
        // thread_spawn_edges table absent
      }
    } finally {
      db.close();
    }
  } catch {
    // Graceful fallback if sqlite unavailable/locked
  }
  return map;
}

function defaultCodexHome(homeDir?: string): string {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  return path.join(resolveHome(homeDir), ".codex");
}

export class CodexAdapter implements SessionAdapter {
  readonly agent = "codex";
  private dbMeta = new Map<string, CodexDbMeta>();

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const codexHome = defaultCodexHome(opts?.homeDir);
    if (!opts?.roots) {
      this.dbMeta = await loadCodexStateDb(codexHome);
    }

    const roots = opts?.roots ?? [
      path.join(codexHome, "sessions"),
      path.join(codexHome, "archived_sessions"),
    ];

    // Deduplicate plain `.jsonl` vs compressed `.jsonl.zst` for the same session ID
    // (Codex can briefly hold both during compression/expansion; plain wins).
    const refsByNativeId = new Map<string, NativeSessionRef>();

    for (const root of roots) {
      for await (const filePath of walkFiles(root, (_, name) =>
        /\.jsonl(?:\.zst(?:d)?|\.gz)?$/i.test(name),
      )) {
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(filePath);
        } catch {
          continue;
        }
        const stem = path
          .basename(filePath)
          .replace(/\.jsonl(?:\.zst(?:d)?|\.gz)?$/i, "");
        const uuidMatch = stem.match(
          /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
        );
        const nativeId = uuidMatch ? uuidMatch[1]! : stem;
        const isPlain = filePath.endsWith(".jsonl");

        const existing = refsByNativeId.get(nativeId);
        if (existing) {
          const existingPlain = existing.source_path.endsWith(".jsonl");
          if (existingPlain && !isPlain) continue;
          if (existingPlain === isPlain && existing.mtime_ms >= stat.mtimeMs) {
            continue;
          }
        }

        const meta = this.dbMeta.get(nativeId);
        refsByNativeId.set(nativeId, {
          agent: this.agent,
          native_id: nativeId,
          source_path: filePath,
          mtime_ms: stat.mtimeMs,
          size_bytes: stat.size,
          parent_native_id: meta?.parentThreadId,
        });
      }
    }

    for (const ref of refsByNativeId.values()) {
      yield ref;
    }
  }

  async probeUnrecognizedFiles(opts?: DiscoverOptions): Promise<string[]> {
    const codexHome = defaultCodexHome(opts?.homeDir);
    const roots = opts?.roots ?? [
      path.join(codexHome, "sessions"),
      path.join(codexHome, "archived_sessions"),
    ];
    const unknown: string[] = [];
    for (const root of roots) {
      for await (const fp of walkFiles(root, (_, name) => {
        return /\.(?:jsonl\.(?:lz4|br|xz)|parquet|pb|sqlite|db)$/i.test(name);
      })) {
        unknown.push(fp);
        if (unknown.length >= 10) return unknown;
      }
    }
    return unknown;
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    const events: RawEventInput[] = [];
    const dbEntry = this.dbMeta.get(ref.native_id);

    let nativeId = ref.native_id;
    let cwdAbs: string | undefined = dbEntry?.cwd;
    let gitBranch: string | undefined;
    let gitCommit: string | undefined;
    let cliVersion: string | undefined;
    let model: string | undefined;
    let lineage: RawExtractedSession["lineage"] = dbEntry?.parentThreadId
      ? { parent_native_id: dbEntry.parentThreadId, relation: "spawn" }
      : undefined;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let tokensIn = 0;
    let tokensOut = 0;
    let hasTokens = false;

    const diag = createDiagnosticsTracker();
    const toolNameByCallId = new Map<string, string>();
    // Track index in `events` for each call_id's tool_result to deduplicate exec_command_end vs function_call_output
    const resultIdxByCallId = new Map<string, number>();

    for await (const rec of readJsonlRecords(ref.source_path, diag)) {
      const type = typeof rec.type === "string" ? rec.type : "";
      const ts = toIsoTimestamp(rec.timestamp);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      const payload = rec.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== "object") {
        // Handle legacy 2025 Codex format where top-level line itself has role/content
        if (typeof rec.role === "string" && rec.content !== undefined) {
          const role = rec.role;
          if (role === "user" || role === "assistant") {
            const rawText = extractTextFromContent(rec.content);
            if (role === "user") {
              const cleaned = stripCodexScaffolding(rawText);
              if (cleaned) events.push({ type: "user", ts, text: cleaned });
            } else if (rawText) {
              events.push({ type: "assistant", ts, text: rawText, model });
            }
          }
        }
        continue;
      }

      if (type === "session_meta") {
        if (typeof payload.id === "string" && payload.id) nativeId = payload.id;
        else if (typeof payload.session_id === "string" && payload.session_id) {
          nativeId = payload.session_id;
        }
        if (typeof payload.cwd === "string" && payload.cwd) cwdAbs = payload.cwd;
        if (typeof payload.cli_version === "string" && payload.cli_version) {
          cliVersion = payload.cli_version;
        }
        const gitObj = payload.git as Record<string, unknown> | undefined;
        if (gitObj) {
          if (typeof gitObj.branch === "string" && gitObj.branch) {
            gitBranch = gitObj.branch;
          }
          if (typeof gitObj.commit_hash === "string" && gitObj.commit_hash) {
            gitCommit = gitObj.commit_hash.slice(0, 8);
          }
        }
        const parsedLineage = extractCodexLineage(payload);
        if (parsedLineage) lineage = parsedLineage;

        const baseInstr = payload.base_instructions as
          | Record<string, unknown>
          | undefined;
        const prov = baseInstr?.provenance as Record<string, unknown> | undefined;
        if (prov && typeof prov.model === "string") model = prov.model;
        continue;
      }

      if (type === "turn_context") {
        if (typeof payload.model === "string" && payload.model) {
          model = payload.model;
        }
        if (!cwdAbs && typeof payload.cwd === "string" && payload.cwd) {
          cwdAbs = payload.cwd;
        }
        continue;
      }

      if (type === "token_usage_record") {
        const usage = payload.usage as Record<string, unknown> | undefined;
        if (usage) {
          const inp = Number(usage.input_tokens ?? 0);
          const out = Number(usage.output_tokens ?? 0);
          if (inp > 0 || out > 0) {
            tokensIn += inp;
            tokensOut += out;
            hasTokens = true;
          }
        }
        continue;
      }

      // Extract canonical exit_code / output from event_msg/exec_command_end (deduped against function_call_output)
      if (type === "event_msg") {
        const et = typeof payload.type === "string" ? payload.type : "";
        if (et === "exec_command_end") {
          const callId =
            typeof payload.call_id === "string" ? payload.call_id : undefined;
          if (callId) {
            const exitCode =
              typeof payload.exit_code === "number" ? payload.exit_code : 0;
            const outText =
              typeof payload.aggregated_output === "string"
                ? payload.aggregated_output
                : typeof payload.formatted_output === "string"
                  ? payload.formatted_output
                  : "";
            const existingIdx = resultIdxByCallId.get(callId);
            if (existingIdx !== undefined) {
              const prev = events[existingIdx];
              if (prev && prev.type === "tool_result") {
                prev.ok = exitCode === 0;
                if (outText && (!prev.text || outText.length > prev.text.length)) {
                  prev.text = outText;
                }
              }
            } else {
              resultIdxByCallId.set(callId, events.length);
              events.push({
                type: "tool_result",
                ts,
                call_id: callId,
                ok: exitCode === 0,
                text: outText,
                tool_name: toolNameByCallId.get(callId) ?? "exec_command",
              });
            }
          }
        }
        continue;
      }

      // Drop known telemetry noise; flag genuinely unknown top-level record types
      if (type !== "response_item") {
        if (type && !CODEX_KNOWN_IGNORED_TYPES.has(type)) {
          diag.recordUnknownType(type);
        }
        continue;
      }

      const pt = typeof payload.type === "string" ? payload.type : "";
      const itemId = typeof payload.id === "string" ? payload.id : undefined;

      if (pt === "message") {
        const role = typeof payload.role === "string" ? payload.role : "";
        // Contract red line: strip developer/system base_instructions (18KB+ system prompt)
        if (role === "developer" || role === "system") continue;
        const text = extractTextFromContent(payload.content);
        if (!text) continue;
        if (role === "user") {
          const subNotif = parseCodexSubagentNotification(text);
          if (subNotif) {
            events.push({
              type: "subagent_ref",
              ts,
              native_event_id: itemId,
              child_native_id: subNotif.child_native_id,
              summary: subNotif.summary,
              status: subNotif.status,
            });
            continue;
          }
          const cleaned = stripCodexScaffolding(text);
          if (!cleaned) continue;
          events.push({
            type: "user",
            ts,
            native_event_id: itemId,
            text: cleaned,
          });
        } else if (role === "assistant") {
          events.push({
            type: "assistant",
            ts,
            native_event_id: itemId,
            text,
            model,
          });
        }
      } else if (pt === "reasoning") {
        const summaryText = extractCodexReasoningSummary(payload.summary);
        if (summaryText) {
          events.push({
            type: "thinking",
            ts,
            native_event_id: itemId,
            text: summaryText,
            model,
          });
        }
      } else if (pt === "function_call" || pt === "custom_tool_call") {
        const callId =
          typeof payload.call_id === "string" && payload.call_id
            ? payload.call_id
            : `cx_call_${events.length + 1}`;
        const name = typeof payload.name === "string" ? payload.name : "unknown";
        const args = unwrapCodexShellArgs(
          name,
          safeJsonObject(payload.arguments ?? payload.input),
        );
        toolNameByCallId.set(callId, name);
        events.push({
          type: "tool_call",
          ts,
          native_event_id: itemId,
          call_id: callId,
          name,
          args,
        });
      } else if (pt === "web_search_call") {
        const callId =
          typeof payload.call_id === "string" && payload.call_id
            ? payload.call_id
            : `cx_ws_${events.length + 1}`;
        const action = safeJsonObject(payload.action);
        events.push({
          type: "tool_call",
          ts,
          native_event_id: itemId,
          call_id: callId,
          name: "web_search",
          category: "web",
          args: action,
        });
      } else if (
        pt === "function_call_output" ||
        pt === "custom_tool_call_output"
      ) {
        const callId =
          typeof payload.call_id === "string" && payload.call_id
            ? payload.call_id
            : `cx_res_${events.length + 1}`;
        // Skip duplicate mirror if exec_command_end already recorded canonical result
        if (resultIdxByCallId.has(callId)) continue;

        const text = extractTextFromContent(payload.output);
        const toolName = toolNameByCallId.get(callId);
        const isErr =
          /\b(?:exit code [1-9]\d*|Process exited with code [1-9]\d*|Command failed)\b/i.test(
            text.slice(0, 300),
          );

        const spawnedMatch =
          toolName === "spawn_agent"
            ? text.match(
                /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
              )
            : null;
        if (spawnedMatch && spawnedMatch[1]) {
          events.push({
            type: "subagent_ref",
            ts,
            native_event_id: itemId,
            call_id: callId,
            child_native_id: spawnedMatch[1],
            summary: text.slice(0, 400),
            status: isErr ? "failed" : "completed",
          });
        } else {
          resultIdxByCallId.set(callId, events.length);
          events.push({
            type: "tool_result",
            ts,
            native_event_id: itemId,
            call_id: callId,
            ok: !isErr,
            text,
            tool_name: toolName,
          });
        }
      } else if (pt === "agent_message") {
        // Inter-agent message between Codex parent & subagent threads.
        // Skip opaque encrypted-only envelopes where Payload has no plaintext.
        const text = extractTextFromContent(payload.content).trim();
        if (text && !/^Message Type:[\s\S]*?Payload:\s*$/i.test(text)) {
          const author =
            typeof payload.author === "string" ? payload.author : undefined;
          const recipient =
            typeof payload.recipient === "string"
              ? payload.recipient
              : undefined;
          events.push({
            type: "checkpoint",
            kind: "note",
            ts,
            native_event_id: itemId,
            text,
            data: {
              kind: "agent_message",
              ...(author ? { author } : {}),
              ...(recipient ? { recipient } : {}),
            },
          });
        }
      } else if (pt === "image_generation_call") {
        // Capture prompt/status cleanly while dropping multi-MB base64 PNG payloads.
        const callId = itemId ?? `cx_ig_${events.length + 1}`;
        const revisedPrompt =
          typeof payload.revised_prompt === "string"
            ? payload.revised_prompt
            : undefined;
        const status =
          typeof payload.status === "string" ? payload.status : undefined;
        const resultBytes =
          typeof payload.result === "string"
            ? Buffer.byteLength(payload.result, "utf8")
            : 0;
        events.push({
          type: "tool_call",
          ts,
          native_event_id: itemId,
          call_id: callId,
          name: "image_generation",
          category: "other",
          args: {
            ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
            ...(status ? { status } : {}),
          },
        });
        events.push({
          type: "tool_result",
          ts,
          call_id: callId,
          ok: status !== "failed",
          text:
            resultBytes > 0
              ? `[image generated: base64 payload omitted (${Math.round(resultBytes / 1024)} KB)]`
              : status
                ? `[image generation status: ${status}]`
                : undefined,
          tool_name: "image_generation",
        });
      } else if (pt === "compaction") {
        events.push({
          type: "checkpoint",
          kind: "compaction",
          ts,
          native_event_id: itemId,
          text: "Codex context compaction",
        });
      } else if (pt && !CODEX_KNOWN_IGNORED_RESPONSE_SUBTYPES.has(pt)) {
        diag.recordUnknownType(`response_item/${pt}`);
      }
    }

    const cleanDbTitle = dbEntry?.title
      ? stripCodexScaffolding(dbEntry.title) || undefined
      : undefined;

    return {
      agent: this.agent,
      native_id: nativeId,
      agent_version: cliVersion,
      model,
      cwd_abs: cwdAbs,
      git_branch: gitBranch,
      git_commit: gitCommit,
      title: cleanDbTitle,
      lineage,
      tokens_in: hasTokens ? tokensIn : undefined,
      tokens_out: hasTokens ? tokensOut : undefined,
      created_at: createdAt,
      updated_at: updatedAt,
      events,
      diagnostics: diag.finish(),
    };
  }
}
