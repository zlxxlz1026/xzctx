import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DiscoverOptions,
  NativeSessionRef,
  RawEventInput,
  RawExtractedSession,
  SessionAdapter,
} from "@xzctx/contract";
import {
  createDiagnosticsTracker,
  isAbsoluteAnyPlatform,
  readJsonlRecords,
  resolveHome,
  safeJsonObject,
  toIsoTimestamp,
} from "./utils.js";

/**
 * Antigravity XML wrapper stripping rules (referenced from vshulcz/deja-vu).
 */
const AG_STRIP_BLOCKS = [
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g,
];
const AG_REQUEST_TAGS = /[ \t]*\n?\s*<\/?USER_REQUEST>\s*/g;
const AG_ARTIFACT_COMMENT =
  /^Comments on artifact URI:.*$|^The user has (?:approved|rejected) this document\.$/gm;

const AG_KNOWN_IGNORED_TYPES = new Set([
  "SYSTEM_MESSAGE",
  "STATUS_UPDATE",
  "EPHEMERAL_MESSAGE",
  "TASK_BOUNDARY",
]);

const AG_TOOL_STEP_TYPES = new Set([
  "GENERIC",
  "CODE_ACTION",
  "COMMAND_STATUS",
  "VIEW_FILE",
  "VIEW_FILE_OUTLINE",
  "VIEW_CODE_ITEM",
  "FIND",
  "GREP_SEARCH",
  "LIST_DIR",
  "RUN_COMMAND",
  "BROWSER_SUBAGENT",
  "SEARCH_WEB",
  "READ_URL_CONTENT",
]);

function cleanAntigravityUserText(raw: string): string {
  let out = raw;
  for (const re of AG_STRIP_BLOCKS) {
    out = out.replace(re, "");
  }
  out = out.replace(AG_REQUEST_TAGS, "\n");
  out = out.replace(AG_ARTIFACT_COMMENT, "");
  return out.trim();
}

/**
 * Extract meaningful assignment/peer-message text from Antigravity Swarm / subagent
 * `SYSTEM_MESSAGE` envelopes (used only when a transcript has no human `USER_INPUT`).
 * Drops mechanical wakeups like `[swarm] new board message` or `[board] the latest message`.
 */
function extractAntigravitySystemMessages(raw: string): string[] {
  const results: string[] = [];
  const blockRe = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(raw)) !== null) {
    const inner = (m[1] ?? "").trim();
    if (!inner) continue;
    // Strip `[Message] timestamp=... sender=... priority=... content=` envelope
    const envMatch = inner.match(
      /^\[Message\][^\n]*?\bcontent=([\s\S]+)$/,
    );
    const body = (envMatch ? envMatch[1]! : inner).trim();
    if (!body) continue;
    if (
      body.startsWith("[swarm] new board message") ||
      body.startsWith("[board] the latest message") ||
      body.startsWith("Task id ") ||
      body.startsWith("Your timer ")
    ) {
      continue;
    }
    results.push(body);
  }
  return results;
}

function extractAntigravityModel(rec: Record<string, unknown>): string | undefined {
  const mv = rec.model ?? (rec.metadata as Record<string, unknown> | undefined)?.model;
  if (typeof mv === "string" && mv.trim()) return mv.trim();
  if (mv && typeof mv === "object") {
    const obj = mv as Record<string, unknown>;
    for (const k of ["id", "model", "model_id", "modelName"]) {
      if (typeof obj[k] === "string" && (obj[k] as string).trim()) {
        return (obj[k] as string).trim();
      }
    }
  }
  if (typeof rec.model_name === "string" && rec.model_name.trim()) {
    return rec.model_name.trim();
  }
  return undefined;
}

function parseWorkspaceUriToPath(rawUris: unknown): string | undefined {
  let candidates: string[] = [];
  if (Array.isArray(rawUris)) {
    candidates = rawUris.filter((x): x is string => typeof x === "string");
  } else if (typeof rawUris === "string" && rawUris.trim()) {
    try {
      const parsed = JSON.parse(rawUris);
      if (Array.isArray(parsed)) {
        candidates = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      candidates = rawUris.split(/[\n,]+/).map((s) => s.trim());
    }
  }
  for (const uri of candidates) {
    if (uri.startsWith("file://")) {
      try {
        return fileURLToPath(uri);
      } catch {
        // ignore
      }
    } else if (isAbsoluteAnyPlatform(uri)) {
      return uri;
    }
  }
  return undefined;
}

interface SummaryMeta {
  title?: string;
  cwdAbs?: string;
  parentId?: string;
  agentName?: string;
}

/**
 * Scan `<root>/brain/<parent>/.system_generated/subagents/<child>.json` descriptors
 * (referenced from vshulcz/deja-vu `antigravitySubagentInfo`).
 */
function scanSubagentDescriptors(rootDir: string): Map<string, SummaryMeta> {
  const map = new Map<string, SummaryMeta>();
  const brainDir = path.join(rootDir, "brain");
  let parents: fs.Dirent[];
  try {
    parents = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return map;
  }

  for (const pEnt of parents) {
    if (!pEnt.isDirectory()) continue;
    const subDir = path.join(brainDir, pEnt.name, ".system_generated", "subagents");
    let files: string[];
    try {
      files = fs.readdirSync(subDir);
    } catch {
      continue;
    }
    for (const fn of files) {
      if (!fn.endsWith(".json")) continue;
      const childId = path.basename(fn, ".json");
      if (!childId || childId === pEnt.name) continue;
      const meta: SummaryMeta = { parentId: pEnt.name };
      try {
        const obj = JSON.parse(
          fs.readFileSync(path.join(subDir, fn), "utf8"),
        ) as Record<string, unknown>;
        const desc = obj.subagentDescriptor as Record<string, unknown> | undefined;
        if (desc) {
          const role =
            typeof desc.role === "string" && desc.role.trim()
              ? desc.role.trim()
              : typeof desc.typeName === "string" && desc.typeName.trim()
                ? desc.typeName.trim()
                : undefined;
          if (role) meta.agentName = role;
        }
        const ws = parseWorkspaceUriToPath(obj.workspaceUris);
        if (ws) meta.cwdAbs = ws;
      } catch {
        // keep parentId even if descriptor JSON unreadable
      }
      map.set(childId, meta);
    }
  }
  return map;
}

async function loadAntigravitySummaries(
  rootDir: string,
): Promise<Map<string, SummaryMeta>> {
  const map = scanSubagentDescriptors(rootDir);
  const dbPath = path.join(rootDir, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return map;

  try {
    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync: new (
        location: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(): Array<Record<string, unknown>> };
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, workspace_uris, parent_conversation_id, agent_name FROM conversation_summaries`,
        )
        .all();
      for (const r of rows) {
        const id = typeof r.conversation_id === "string" ? r.conversation_id : "";
        if (!id) continue;
        const prev = map.get(id) ?? {};
        map.set(id, {
          title:
            typeof r.title === "string" && r.title.trim()
              ? r.title.trim()
              : prev.title,
          cwdAbs: parseWorkspaceUriToPath(r.workspace_uris) ?? prev.cwdAbs,
          parentId:
            typeof r.parent_conversation_id === "string" &&
            r.parent_conversation_id.trim()
              ? r.parent_conversation_id.trim()
              : prev.parentId,
          agentName:
            typeof r.agent_name === "string" && r.agent_name.trim()
              ? r.agent_name.trim()
              : prev.agentName,
        });
      }
      try {
        const parents = db
          .prepare(`SELECT conversation_id, parent_id FROM conversation_parents`)
          .all();
        for (const p of parents) {
          const cid = typeof p.conversation_id === "string" ? p.conversation_id : "";
          const pid = typeof p.parent_id === "string" ? p.parent_id : "";
          if (cid && pid) {
            const cur = map.get(cid) ?? {};
            if (!cur.parentId) cur.parentId = pid;
            map.set(cid, cur);
          }
        }
      } catch {
        // conversation_parents absent in older builds
      }
    } finally {
      db.close();
    }
  } catch {
    // Gracefully skip if node:sqlite unavailable or DB locked
  }
  return map;
}

/**
 * Lazily load specific untruncated steps from sibling `transcript_full.jsonl`
 * only for steps where `transcript.jsonl` truncated high-signal fields (errors,
 * planner content/tool_calls, checkpoints).
 */
async function loadFullStepsByIndex(
  transcriptPath: string,
  wantedSteps: Set<number>,
): Promise<Map<number, Record<string, unknown>>> {
  const out = new Map<number, Record<string, unknown>>();
  if (wantedSteps.size === 0) return out;
  if (path.basename(transcriptPath) === "transcript_full.jsonl") return out;

  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  if (!fs.existsSync(fullPath)) return out;

  for await (const rec of readJsonlRecords(fullPath)) {
    const step = typeof rec.step_index === "number" ? rec.step_index : -1;
    if (wantedSteps.has(step)) {
      out.set(step, rec);
      if (out.size === wantedSteps.size) break;
    }
  }
  return out;
}

function isDeniedToolResult(status: string, text: string): boolean {
  return (
    status === "ERROR" &&
    (text.includes("tool call denied") ||
      text.includes("step execution: tool call denied"))
  );
}

function inferExitCode(rec: Record<string, unknown>, text: string): number | undefined {
  if (typeof rec.exit_code === "number") return rec.exit_code;
  const m = text.match(/(?:^|\n)Exit code:\s*(-?\d+)\b/i);
  return m ? Number(m[1]) : undefined;
}

function inferCwdFromToolArgs(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const k of ["Cwd", "cwd", "DirectoryPath", "Path", "TargetFile", "AbsolutePath"]) {
    const v = args[k];
    if (typeof v !== "string" || !isAbsoluteAnyPlatform(v)) continue;
    // Ignore antigravity internal brain/artifact paths
    if (v.replace(/\\/g, "/").includes("/.gemini/antigravity/")) continue;
    try {
      if (fs.existsSync(v)) {
        return fs.statSync(v).isDirectory() ? v : path.dirname(v);
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

export class AntigravityAdapter implements SessionAdapter {
  readonly agent = "antigravity";
  private summariesByRoot = new Map<string, Map<string, SummaryMeta>>();

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const geminiDir = path.join(resolveHome(opts?.homeDir), ".gemini");
    let roots = opts?.roots;
    if (!roots) {
      roots = [];
      try {
        for (const ent of await fs.promises.readdir(geminiDir, {
          withFileTypes: true,
        })) {
          if (ent.isDirectory() && ent.name.startsWith("antigravity")) {
            roots.push(path.join(geminiDir, ent.name));
          }
        }
      } catch {
        return;
      }
    }

    for (const root of roots) {
      const brainDir = path.join(root, "brain");
      if (!fs.existsSync(brainDir)) continue;

      const summaries = await loadAntigravitySummaries(root);
      this.summariesByRoot.set(root, summaries);

      let convDirs: fs.Dirent[];
      try {
        convDirs = await fs.promises.readdir(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const ent of convDirs) {
        if (!ent.isDirectory()) continue;
        const logsDir = path.join(brainDir, ent.name, ".system_generated", "logs");
        let transcriptPath = path.join(logsDir, "transcript.jsonl");
        if (!fs.existsSync(transcriptPath)) {
          // Fallback if only transcript_full.jsonl exists (deja-vu edge case)
          const fullOnly = path.join(logsDir, "transcript_full.jsonl");
          if (!fs.existsSync(fullOnly)) continue;
          transcriptPath = fullOnly;
        }
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(transcriptPath);
        } catch {
          continue;
        }
        const sum = summaries.get(ent.name);
        yield {
          agent: this.agent,
          native_id: ent.name,
          source_path: transcriptPath,
          mtime_ms: stat.mtimeMs,
          size_bytes: stat.size,
          parent_native_id: sum?.parentId,
          subagent_role: sum?.agentName,
        };
      }
    }
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    const rootDir = path.resolve(ref.source_path, "../../../../..");
    const summaryMeta = this.summariesByRoot.get(rootDir)?.get(ref.native_id);

    const diag = createDiagnosticsTracker();
    const rawRecords: Record<string, unknown>[] = [];
    const stepsNeedingHydration = new Set<number>();

    // Pass 1: read compact transcript.jsonl and note high-value truncated steps
    let hasUserInput = false;
    for await (const rec of readJsonlRecords(ref.source_path, diag)) {
      rawRecords.push(rec);
      const type = typeof rec.type === "string" ? rec.type : "";
      if (type === "USER_INPUT") hasUserInput = true;
      const trunc = rec.truncated_fields;
      const step = typeof rec.step_index === "number" ? rec.step_index : -1;
      if (step >= 0 && Array.isArray(trunc) && trunc.length > 0) {
        const status = typeof rec.status === "string" ? rec.status : "";
        const exitCode = typeof rec.exit_code === "number" ? rec.exit_code : 0;
        if (
          type === "PLANNER_RESPONSE" ||
          type === "CHECKPOINT" ||
          status === "ERROR" ||
          exitCode !== 0
        ) {
          stepsNeedingHydration.add(step);
        }
      }
    }

    // Autonomous Swarm/subagent transcripts receive their brief via SYSTEM_MESSAGE
    // instead of USER_INPUT; hydrate truncated SYSTEM_MESSAGE steps for those sessions.
    if (!hasUserInput) {
      for (const rec of rawRecords) {
        const type = typeof rec.type === "string" ? rec.type : "";
        const step = typeof rec.step_index === "number" ? rec.step_index : -1;
        const trunc = rec.truncated_fields;
        if (
          type === "SYSTEM_MESSAGE" &&
          step >= 0 &&
          Array.isArray(trunc) &&
          trunc.length > 0
        ) {
          stepsNeedingHydration.add(step);
        }
      }
    }

    // Selectively hydrate only high-signal truncated steps from transcript_full.jsonl
    const fullByStep = await loadFullStepsByIndex(
      ref.source_path,
      stepsNeedingHydration,
    );

    const events: RawEventInput[] = [];
    let model: string | undefined;
    let cwdAbs = summaryMeta?.cwdAbs;
    let createdAt: string | undefined;
    let updatedAt: string | undefined;
    let tokensIn = 0;
    let tokensOut = 0;
    let hasTokens = false;

    // Pending calls from the MOST RECENT PLANNER_RESPONSE (reset on each new PLANNER_RESPONSE)
    let pendingCalls: Array<{ call_id: string; name: string }> = [];

    for (const origRec of rawRecords) {
      const stepNum =
        typeof origRec.step_index === "number" ? origRec.step_index : -1;
      const rec =
        stepNum >= 0 && fullByStep.has(stepNum)
          ? { ...origRec, ...fullByStep.get(stepNum)! }
          : origRec;

      const type = typeof rec.type === "string" ? rec.type : "";
      const ts = toIsoTimestamp(rec.created_at);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }
      const stepId = stepNum >= 0 ? `step_${stepNum}` : undefined;

      if (type === "USER_INPUT") {
        const raw = typeof rec.content === "string" ? rec.content : "";
        const cleaned = cleanAntigravityUserText(raw);
        if (cleaned) {
          events.push({
            type: "user",
            ts,
            native_event_id: stepId,
            text: cleaned,
          });
        }
      } else if (type === "SYSTEM_MESSAGE" && !hasUserInput) {
        const raw = typeof rec.content === "string" ? rec.content : "";
        for (const msg of extractAntigravitySystemMessages(raw)) {
          events.push({
            type: "user",
            ts,
            native_event_id: stepId,
            text: msg,
          });
        }
      } else if (type === "PLANNER_RESPONSE") {
        // Reset stale pending calls from previous turn before queuing this turn's calls
        pendingCalls = [];

        const m = extractAntigravityModel(rec);
        if (m) model = m;

        const inp = Number(rec.input_tokens ?? 0);
        const out = Number(rec.output_tokens ?? 0);
        if (inp > 0 || out > 0) {
          tokensIn += inp;
          tokensOut += out;
          hasTokens = true;
        }

        if (typeof rec.thinking === "string" && rec.thinking.trim()) {
          events.push({
            type: "thinking",
            ts,
            native_event_id: stepId,
            text: rec.thinking,
            model,
          });
        }

        const hasPlainAssistant =
          typeof rec.content === "string" && rec.content.trim().length > 0;
        if (hasPlainAssistant) {
          events.push({
            type: "assistant",
            ts,
            native_event_id: stepId,
            text: rec.content as string,
            model,
          });
        }

        const boardReplies: string[] = [];
        if (Array.isArray(rec.tool_calls)) {
          for (let i = 0; i < rec.tool_calls.length; i++) {
            const tc = rec.tool_calls[i] as Record<string, unknown> | undefined;
            if (!tc || typeof tc !== "object") continue;
            const name = typeof tc.name === "string" ? tc.name : "unknown";
            const callId = `${stepId ?? "s"}_tc_${i}`;
            const args = safeJsonObject(tc.args);
            if (!cwdAbs) cwdAbs = inferCwdFromToolArgs(args);
            pendingCalls.push({ call_id: callId, name });
            events.push({
              type: "tool_call",
              ts,
              native_event_id: stepId,
              call_id: callId,
              name,
              args,
            });
            // In autonomous Swarm/subagent sessions without plain assistant replies,
            // surface post_message/send_message payloads as readable assistant turns.
            if (!hasUserInput && !hasPlainAssistant && args) {
              if (name === "post_message" && typeof args.text === "string" && args.text.trim()) {
                boardReplies.push(args.text.trim());
              } else if (
                name === "send_message" &&
                typeof args.Message === "string" &&
                args.Message.trim()
              ) {
                boardReplies.push(args.Message.trim());
              }
            }
          }
        }
        for (const reply of boardReplies) {
          events.push({
            type: "assistant",
            ts,
            native_event_id: stepId,
            text: reply,
            model,
          });
        }
      } else if (AG_TOOL_STEP_TYPES.has(type)) {
        const pending = pendingCalls.shift();
        const callId = pending?.call_id ?? `${stepId ?? "s"}_res`;
        const status = typeof rec.status === "string" ? rec.status : "";
        const text = typeof rec.content === "string" ? rec.content : "";
        const exitCode = inferExitCode(rec, text);
        const denied = isDeniedToolResult(status, text);
        const ok =
          !denied &&
          (exitCode === undefined || exitCode === 0) &&
          status !== "ERROR";

        let spawnedChildId: string | undefined;
        let spawnedRole: string | undefined;
        if (pending?.name === "invoke_subagent") {
          const convMatch = text.match(
            /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
          );
          if (convMatch?.[1]) spawnedChildId = convMatch[1];
        } else if (pending?.name === "swarm") {
          const idMatch = text.match(
            /"conversation_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
          );
          if (idMatch?.[1]) {
            spawnedChildId = idMatch[1];
            const nameMatch = text.match(/"name"\s*:\s*"([^"]+)"/);
            if (nameMatch?.[1]) spawnedRole = `Swarm Worker (${nameMatch[1]})`;
          }
        }

        if (spawnedChildId) {
          events.push({
            type: "subagent_ref",
            ts,
            native_event_id: stepId,
            call_id: callId,
            child_native_id: spawnedChildId,
            ...(spawnedRole ? { role: spawnedRole } : {}),
            summary: text.slice(0, 400),
            status: ok ? "completed" : "failed",
          });
        } else {
          events.push({
            type: "tool_result",
            ts,
            native_event_id: stepId,
            call_id: callId,
            ok,
            text,
            tool_name: pending?.name ?? type.toLowerCase(),
          });
        }
      } else if (type === "CHECKPOINT") {
        events.push({
          type: "checkpoint",
          kind: "compaction",
          ts,
          native_event_id: stepId,
          text: typeof rec.content === "string" ? rec.content : undefined,
        });
      } else if (type && !AG_KNOWN_IGNORED_TYPES.has(type)) {
        diag.recordUnknownType(type);
      }
    }

    const parentId = ref.parent_native_id ?? summaryMeta?.parentId;
    return {
      agent: this.agent,
      native_id: ref.native_id,
      model,
      cwd_abs: cwdAbs,
      title: summaryMeta?.title,
      lineage: parentId
        ? {
            parent_native_id: parentId,
            relation: "spawn",
            role: ref.subagent_role ?? summaryMeta?.agentName,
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
