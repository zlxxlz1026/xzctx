import path from "node:path";
import type {
  AttachmentRef,
  RawEventInput,
  RawExtractedSession,
  RawLineageHint,
} from "@xzctx/contract";
import {
  createDiagnosticsTracker,
  extractTextFromContent,
  readJsonlRecords,
  safeJsonObject,
  toIsoTimestamp,
} from "./utils.js";

const PI_KNOWN_IGNORED_TYPES = new Set([
  "permission_change",
  "thinking_level_change",
  "usage_record",
  "custom",
  "custom_message",
  "label",
]);

/**
 * Compute the set of active main-chain entry IDs by tracing backward from the
 * latest entry via `parentId` pointers. Entries NOT on the active leaf-to-root
 * path belong to rewound/abandoned side branches and get marked with `branch: "alt"`.
 */
function computeActiveChainIds(
  parentById: Map<string, string | undefined>,
  lastEntryId: string | undefined,
): Set<string> | null {
  if (!lastEntryId || parentById.size === 0) return null;
  const active = new Set<string>();
  let cur: string | undefined = lastEntryId;
  let guard = parentById.size + 2;
  while (cur && guard-- > 0) {
    if (active.has(cur)) break;
    active.add(cur);
    cur = parentById.get(cur);
  }
  // Only activate branch tagging if the file actually contains abandoned side branches
  return active.size < parentById.size ? active : null;
}

/**
 * Shared parser for Pi-lineage tree JSONL sessions (`pi` and `xzcode`).
 * - Reconstructs active main chain vs. rewound side branches (`branch: "alt"`).
 * - Strips `message/system` & noisy `providerMetadata`.
 * - Handles `compaction`, `branch_summary`, `compactionSummary`, `prune`, `context_edit`.
 * - Detects `rlmDepth` / `parentSession` subagent headers (referenced from deja-vu pi.go).
 */
export async function extractPiFamilySession(params: {
  agent: string;
  nativeId: string;
  sourcePath: string;
  fallbackCwd?: string;
  lineage?: RawLineageHint;
  spawnedChildren?: Array<{ child_native_id: string; role?: string }>;
}): Promise<RawExtractedSession | null> {
  const diag = createDiagnosticsTracker();

  // Pass 1 (lightweight): record parentId graph to distinguish active trunk vs abandoned branches
  const parentById = new Map<string, string | undefined>();
  let lastGraphId: string | undefined;
  for await (const rec of readJsonlRecords(params.sourcePath)) {
    const id = typeof rec.id === "string" ? rec.id : undefined;
    const pid = typeof rec.parentId === "string" ? rec.parentId : undefined;
    if (id && rec.type !== "session") {
      parentById.set(id, pid);
      lastGraphId = id;
    }
  }
  const activeChain = computeActiveChainIds(parentById, lastGraphId);

  const events: RawEventInput[] = [];
  let nativeId = params.nativeId;
  let cwdAbs = params.fallbackCwd;
  let title: string | undefined;
  let model: string | undefined;
  let lineage = params.lineage;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  let tokensIn = 0;
  let tokensOut = 0;
  let hasTokenCounts = false;

  let lastNativeEntryId: string | undefined;

  for await (const rec of readJsonlRecords(params.sourcePath, diag)) {
    const type = typeof rec.type === "string" ? rec.type : "";
    const ts = toIsoTimestamp(rec.timestamp ?? rec.createdAt);
    if (ts) {
      if (!createdAt || ts < createdAt) createdAt = ts;
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
    }

    const entryId = typeof rec.id === "string" ? rec.id : undefined;
    const parentId = typeof rec.parentId === "string" ? rec.parentId : undefined;
    const parentEid =
      parentId && lastNativeEntryId && parentId !== lastNativeEntryId
        ? parentId
        : undefined;
    const branch =
      activeChain && entryId && !activeChain.has(entryId) ? "alt" : undefined;

    if (type === "session") {
      if (typeof rec.id === "string" && rec.id) nativeId = rec.id;
      if (typeof rec.cwd === "string" && rec.cwd) cwdAbs = rec.cwd;
      if (typeof rec.title === "string" && rec.title) title = rec.title;
      const initState = rec.initialState as Record<string, unknown> | undefined;
      if (initState && typeof initState.modelId === "string") {
        model = initState.modelId;
      }
      // Support Pi / Prime rlmDepth + parentSession subagent header
      if (
        !lineage &&
        typeof rec.parentSession === "string" &&
        rec.parentSession.trim()
      ) {
        const stem = path.basename(rec.parentSession.trim(), ".jsonl");
        const us = stem.indexOf("_");
        const parentNative = us !== -1 ? stem.slice(us + 1) : stem;
        const depth = Number(rec.rlmDepth ?? 0);
        lineage = {
          parent_native_id: parentNative,
          relation: depth > 0 ? "spawn" : "fork",
        };
      }
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (type === "session_info") {
      if (typeof rec.title === "string" && rec.title.trim()) {
        title = rec.title.trim();
      }
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (type === "model_change") {
      const nextModel =
        typeof rec.modelId === "string"
          ? rec.modelId
          : typeof rec.model === "string"
            ? rec.model
            : undefined;
      if (nextModel) {
        if (model && model !== nextModel) {
          events.push({
            type: "checkpoint",
            kind: "model_switch",
            ts,
            branch,
            native_event_id: entryId,
            text: `Switched model to ${nextModel}`,
            data: {
              provider: rec.provider,
              model: nextModel,
            },
          });
        }
        model = nextModel;
      }
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (type === "compaction" || type === "branch_summary") {
      const summary =
        typeof rec.summary === "string" ? rec.summary : undefined;
      events.push({
        type: "checkpoint",
        kind: "compaction",
        ts,
        branch,
        native_event_id: entryId,
        text: summary,
        data:
          typeof rec.tokensBefore === "number"
            ? { tokens_before: rec.tokensBefore, source_type: type }
            : type === "branch_summary"
              ? { source_type: "branch_summary" }
              : undefined,
      });
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (type === "prune" || type === "context_edit") {
      events.push({
        type: "checkpoint",
        kind: type,
        ts,
        branch,
        native_event_id: entryId,
        text:
          typeof rec.targetId === "string"
            ? `${type} target=${rec.targetId}`
            : undefined,
      });
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (type !== "message") {
      if (type && !PI_KNOWN_IGNORED_TYPES.has(type)) {
        diag.recordUnknownType(type);
      }
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    const msg = rec.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") continue;

    const role = typeof msg.role === "string" ? msg.role : "";
    const msgTs = toIsoTimestamp(msg.timestamp) ?? ts;
    const msgModel = typeof msg.model === "string" ? msg.model : model;

    const usage = msg.usage as Record<string, unknown> | undefined;
    if (usage) {
      const inp = Number(
        usage.input ?? usage.inputTokens ?? usage.input_tokens ?? 0,
      );
      const out = Number(
        usage.output ?? usage.outputTokens ?? usage.output_tokens ?? 0,
      );
      if (inp > 0 || out > 0) {
        tokensIn += inp;
        tokensOut += out;
        hasTokenCounts = true;
      }
    }

    // Contract red line: drop system prompts
    if (role === "system" || role === "developer") {
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (role === "compactionSummary" || role === "branchSummary") {
      const summary =
        typeof msg.summary === "string"
          ? msg.summary
          : extractTextFromContent(msg.content);
      if (summary) {
        events.push({
          type: "checkpoint",
          kind: "compaction",
          ts: msgTs,
          branch,
          native_event_id: entryId,
          text: summary,
        });
      }
      if (entryId) lastNativeEntryId = entryId;
      continue;
    }

    if (role === "user") {
      const content = msg.content;
      const attachments: AttachmentRef[] = [];
      let text = "";
      if (typeof content === "string") {
        text = content;
      } else if (Array.isArray(content)) {
        const textParts: string[] = [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string") {
            textParts.push(b.text);
          } else if (b.type === "image") {
            const rawData = typeof b.data === "string" ? b.data : "";
            attachments.push({
              kind: "image",
              name: typeof b.mimeType === "string" ? b.mimeType : undefined,
              bytes: rawData ? Math.floor((rawData.length * 3) / 4) : undefined,
            });
          }
        }
        text = textParts.join("\n").trim();
      }
      if (text || attachments.length > 0) {
        events.push({
          type: "user",
          ts: msgTs,
          parent_eid: parentEid,
          branch,
          native_event_id: entryId,
          text,
          attachments: attachments.length > 0 ? attachments : undefined,
        });
      }
    } else if (role === "assistant") {
      const content = msg.content;
      if (typeof content === "string") {
        if (content.trim()) {
          events.push({
            type: "assistant",
            ts: msgTs,
            parent_eid: parentEid,
            branch,
            native_event_id: entryId,
            text: content,
            model: msgModel,
          });
        }
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          const bt = typeof b.type === "string" ? b.type : "";
          if (bt === "thinking") {
            const t =
              typeof b.thinking === "string"
                ? b.thinking
                : typeof b.text === "string"
                  ? b.text
                  : "";
            if (t.trim()) {
              events.push({
                type: "thinking",
                ts: msgTs,
                branch,
                native_event_id: entryId,
                text: t,
                model: msgModel,
              });
            }
          } else if (
            bt === "text" &&
            typeof b.text === "string" &&
            b.text.trim()
          ) {
            events.push({
              type: "assistant",
              ts: msgTs,
              parent_eid: parentEid,
              branch,
              native_event_id: entryId,
              text: b.text,
              model: msgModel,
            });
          } else if (bt === "toolCall" || bt === "tool_use") {
            const callId =
              typeof b.id === "string" && b.id
                ? b.id
                : `call_${events.length + 1}`;
            const name = typeof b.name === "string" ? b.name : "unknown";
            const args = safeJsonObject(b.arguments ?? b.input);
            events.push({
              type: "tool_call",
              ts: msgTs,
              branch,
              native_event_id: entryId,
              call_id: callId,
              name,
              args,
            });
          } else if (bt) {
            diag.recordUnknownBlock(`assistant:${bt}`);
          }
        }
      }
    } else if (role === "toolResult" || role === "tool") {
      const callId =
        typeof msg.toolCallId === "string"
          ? msg.toolCallId
          : typeof msg.tool_call_id === "string"
            ? msg.tool_call_id
            : `call_res_${events.length + 1}`;
      const toolName =
        typeof msg.toolName === "string" ? msg.toolName : undefined;
      const isError = Boolean(msg.isError ?? msg.is_error);
      const text = extractTextFromContent(msg.content);
      events.push({
        type: "tool_result",
        ts: msgTs,
        branch,
        native_event_id: entryId,
        call_id: callId,
        ok: !isError,
        text,
        tool_name: toolName,
      });
    }

    if (entryId) lastNativeEntryId = entryId;
  }

  if (params.spawnedChildren && params.spawnedChildren.length > 0) {
    for (const child of params.spawnedChildren) {
      events.push({
        type: "subagent_ref",
        ts: updatedAt,
        child_native_id: child.child_native_id,
        role: child.role,
        status: "completed",
      });
    }
  }

  return {
    agent: params.agent,
    native_id: nativeId,
    model,
    cwd_abs: cwdAbs,
    title,
    lineage,
    tokens_in: hasTokenCounts ? tokensIn : undefined,
    tokens_out: hasTokenCounts ? tokensOut : undefined,
    created_at: createdAt,
    updated_at: updatedAt,
    events,
    diagnostics: diag.finish(),
  };
}
