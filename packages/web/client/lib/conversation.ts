import type {
  AssistantEvent,
  CanonicalEvent,
  CheckpointEvent,
  SubagentRefEvent,
  ThinkingEvent,
  ToolCallEvent,
  ToolCategory,
  ToolResultEvent,
  UserEvent,
} from "./types.ts";
import { extractToolTarget } from "./format.ts";

export interface PairedToolItem {
  kind: "tool_pair";
  call: ToolCallEvent;
  result?: ToolResultEvent;
  category: ToolCategory;
  displayTarget: string;
  eids: string[];
}

export interface OrphanToolResultItem {
  kind: "orphan_tool_result";
  result: ToolResultEvent;
  eids: [string];
}

export type ToolActivityEntry = PairedToolItem | OrphanToolResultItem;

export type RenderBlock =
  | { kind: "user"; event: UserEvent }
  | { kind: "assistant"; event: AssistantEvent }
  | {
      kind: "thinking_group";
      events: ThinkingEvent[];
      mergedText: string;
      preview: string;
      model?: string;
      redacted: boolean;
      eids: string[];
    }
  | {
      kind: "activity_group";
      items: ToolActivityEntry[];
      errorCount: number;
      summaryLabel: string;
      categoryCounts: Partial<Record<ToolCategory, number>>;
      eids: string[];
    }
  | { kind: "subagent_ref"; event: SubagentRefEvent }
  | { kind: "checkpoint"; event: CheckpointEvent }
  | {
      kind: "alt_branch";
      blocks: RenderBlock[];
      eventCount: number;
      eids: string[];
    };

export interface TurnGroup {
  turnIndex: number; // 0 for optional preamble before first user turn; 1..N for user turns
  isPreamble: boolean;
  firstEid: string;
  lastEid: string;
  userEvent?: UserEvent;
  startedAt?: string;
  blocks: RenderBlock[];
  allEids: string[];
}

export interface TurnOutlineItem {
  turnIndex: number;
  eid: string;
  label: string;
  ts?: string;
  isInterrupt: boolean;
}

export interface ConversationModel {
  turns: TurnGroup[];
  outline: TurnOutlineItem[];
  altBranchCount: number;
  totalEvents: number;
}

export function inferToolCategory(call: ToolCallEvent): ToolCategory {
  if (call.category) return call.category;
  const n = call.name.toLowerCase();
  if (
    /^(read|view_file|read_file|cat|open_file|get_file|list_dir|find_by_name)/.test(
      n,
    )
  ) {
    return "read";
  }
  if (
    /^(write|edit|apply_patch|replace|multi_replace|create_file|notebookedit)/.test(
      n,
    )
  ) {
    return "write";
  }
  if (/^(bash|exec|run_command|run_terminal|shell|terminal)/.test(n)) {
    return "exec";
  }
  if (/^(grep|glob|search|ripgrep|find_)/.test(n)) {
    return "search";
  }
  if (/^(web|fetch|search_web|read_url|browser)/.test(n)) {
    return "web";
  }
  if (n.startsWith("mcp__") || n.includes("mcp")) {
    return "mcp";
  }
  if (/^(task|agent|subagent|invoke_subagent|spawn)/.test(n)) {
    return "subagent";
  }
  return "other";
}

function plural(n: number, singular: string, pluralWord: string): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

export function buildActivitySummary(
  items: ToolActivityEntry[],
): {
  summaryLabel: string;
  categoryCounts: Partial<Record<ToolCategory, number>>;
} {
  const counts: Partial<Record<ToolCategory, number>> = {};
  let orphans = 0;

  for (const item of items) {
    if (item.kind === "tool_pair") {
      counts[item.category] = (counts[item.category] ?? 0) + 1;
    } else {
      orphans += 1;
    }
  }

  const parts: string[] = [];
  if (counts.read) {
    parts.push(`Explored ${plural(counts.read, "file", "files")}`);
  }
  if (counts.search) {
    parts.push(`Searched ${plural(counts.search, "query", "queries")}`);
  }
  if (counts.write) {
    parts.push(`Edited ${plural(counts.write, "file", "files")}`);
  }
  if (counts.exec) {
    parts.push(`Ran ${plural(counts.exec, "command", "commands")}`);
  }
  if (counts.web) {
    parts.push(`Web ${plural(counts.web, "lookup", "lookups")}`);
  }
  if (counts.mcp) {
    parts.push(`MCP ${plural(counts.mcp, "call", "calls")}`);
  }
  if (counts.subagent) {
    parts.push(`Delegated ${plural(counts.subagent, "task", "tasks")}`);
  }
  if (counts.other) {
    parts.push(`${plural(counts.other, "tool call", "tool calls")}`);
  }
  if (orphans > 0) {
    parts.push(`${plural(orphans, "tool result", "tool results")}`);
  }

  return {
    summaryLabel: parts.length > 0 ? parts.join(" · ") : `${items.length} steps`,
    categoryCounts: counts,
  };
}

/**
 * Merge consecutive thinking events while deduplicating Codex cumulative thinking snapshots
 * (where snapshot T2 begins with T1's entire trimmed text).
 */
export function mergeThinkingEvents(events: ThinkingEvent[]): {
  mergedText: string;
  preview: string;
  redacted: boolean;
  model?: string;
} {
  const segments: string[] = [];
  let model: string | undefined;
  let anyRedacted = false;

  for (const ev of events) {
    if (ev.model) model = ev.model;
    if (ev.redacted) anyRedacted = true;
    const raw = ev.text ?? "";
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const prev = segments[segments.length - 1];
    if (prev !== undefined) {
      const prevTrimmed = prev.trim();
      if (trimmed.startsWith(prevTrimmed)) {
        // Cumulative superset snapshot (Codex pattern) -> replace previous with fuller text
        segments[segments.length - 1] = raw;
        continue;
      }
      if (prevTrimmed.startsWith(trimmed)) {
        // Shorter duplicate snapshot -> ignore
        continue;
      }
    }
    segments.push(raw);
  }

  const mergedText = segments.join("\n\n").trim();
  const redacted = anyRedacted && mergedText.length === 0;

  // Build concise single-line preview (preferring first markdown bold heading if present)
  let preview = "";
  if (mergedText) {
    const firstBold = mergedText.match(/^\s*\*\*([^*\n]{2,90})\*\*/);
    if (firstBold && firstBold[1]) {
      preview = firstBold[1].trim();
    } else {
      preview = mergedText
        .replace(/^\s*#+\s*/gm, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 84);
    }
  }

  return { mergedText, preview, redacted, model };
}

/**
 * Transform a flat chronological event sequence (within a single turn or alt-branch)
 * into structured RenderBlocks:
 * - pairs interleaved parallel tool_call + tool_result by call_id
 * - emits orphan tool_results gracefully
 * - merges adjacent thinking events with Codex snapshot deduplication
 * - groups consecutive tool activity entries into collapsible activity_groups
 */
function buildSegmentBlocks(events: CanonicalEvent[]): RenderBlock[] {
  // Index tool_results by call_id (FIFO queue per call_id for safety)
  const resultQueues = new Map<string, ToolResultEvent[]>();
  for (const ev of events) {
    if (ev.type === "tool_result") {
      const q = resultQueues.get(ev.call_id) ?? [];
      q.push(ev);
      resultQueues.set(ev.call_id, q);
    }
  }

  const consumedResultEids = new Set<string>();
  const blocks: RenderBlock[] = [];
  let pendingThinking: ThinkingEvent[] = [];
  let pendingTools: ToolActivityEntry[] = [];

  const flushThinking = () => {
    if (pendingThinking.length === 0) return;
    const merged = mergeThinkingEvents(pendingThinking);
    blocks.push({
      kind: "thinking_group",
      events: pendingThinking,
      mergedText: merged.mergedText,
      preview: merged.preview,
      model: merged.model,
      redacted: merged.redacted,
      eids: pendingThinking.map((e) => e.eid),
    });
    pendingThinking = [];
  };

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    let errorCount = 0;
    const eids: string[] = [];
    for (const item of pendingTools) {
      eids.push(...item.eids);
      if (item.kind === "tool_pair") {
        if (item.result && item.result.ok === false) errorCount += 1;
      } else if (item.result.ok === false) {
        errorCount += 1;
      }
    }
    const { summaryLabel, categoryCounts } = buildActivitySummary(pendingTools);
    blocks.push({
      kind: "activity_group",
      items: pendingTools,
      errorCount,
      summaryLabel,
      categoryCounts,
      eids,
    });
    pendingTools = [];
  };

  for (const ev of events) {
    switch (ev.type) {
      case "thinking": {
        flushTools();
        pendingThinking.push(ev);
        break;
      }
      case "tool_call": {
        flushThinking();
        const queue = resultQueues.get(ev.call_id);
        const matched = queue && queue.length > 0 ? queue.shift() : undefined;
        if (matched) {
          consumedResultEids.add(matched.eid);
        }
        const category = inferToolCategory(ev);
        const displayTarget = extractToolTarget(ev);
        pendingTools.push({
          kind: "tool_pair",
          call: ev,
          result: matched,
          category,
          displayTarget,
          eids: matched ? [ev.eid, matched.eid] : [ev.eid],
        });
        break;
      }
      case "tool_result": {
        if (consumedResultEids.has(ev.eid)) {
          // Already attached to its paired tool_call
          break;
        }
        // Remove from queue if still present
        const queue = resultQueues.get(ev.call_id);
        if (queue) {
          const idx = queue.indexOf(ev);
          if (idx >= 0) queue.splice(idx, 1);
        }
        flushThinking();
        pendingTools.push({
          kind: "orphan_tool_result",
          result: ev,
          eids: [ev.eid],
        });
        break;
      }
      case "user": {
        flushThinking();
        flushTools();
        blocks.push({ kind: "user", event: ev });
        break;
      }
      case "assistant": {
        flushThinking();
        flushTools();
        blocks.push({ kind: "assistant", event: ev });
        break;
      }
      case "subagent_ref": {
        flushThinking();
        flushTools();
        blocks.push({ kind: "subagent_ref", event: ev });
        break;
      }
      case "checkpoint": {
        flushThinking();
        flushTools();
        blocks.push({ kind: "checkpoint", event: ev });
        break;
      }
    }
  }

  flushThinking();
  flushTools();
  return blocks;
}

type RawChunk =
  | { kind: "main"; events: CanonicalEvent[] }
  | { kind: "alt"; events: CanonicalEvent[] };

/**
 * Deterministic pipeline transforming flat CanonicalEvent[] into TurnGroup[].
 * Preserves every single event & eid across main trunk and branch="alt" branches.
 */
export function buildConversationModel(
  events: CanonicalEvent[],
): ConversationModel {
  if (events.length === 0) {
    return { turns: [], outline: [], altBranchCount: 0, totalEvents: 0 };
  }

  interface RawTurnBucket {
    turnIndex: number;
    isPreamble: boolean;
    userEvent?: UserEvent;
    chunks: RawChunk[];
    allEvents: CanonicalEvent[];
  }

  const buckets: RawTurnBucket[] = [];
  let current: RawTurnBucket | null = null;
  let userTurnCounter = 0;
  let altBranchCount = 0;

  const ensureBucket = (): RawTurnBucket => {
    if (!current) {
      current = {
        turnIndex: 0,
        isPreamble: true,
        chunks: [],
        allEvents: [],
      };
      buckets.push(current);
    }
    return current;
  };

  let i = 0;
  while (i < events.length) {
    const ev = events[i]!;

    // Slice contiguous branch === "alt" runs into an alt chunk attached to current turn
    if (ev.branch === "alt") {
      const altEvents: CanonicalEvent[] = [];
      while (i < events.length && events[i]!.branch === "alt") {
        altEvents.push(events[i]!);
        i += 1;
      }
      altBranchCount += 1;
      const bucket = ensureBucket();
      bucket.chunks.push({ kind: "alt", events: altEvents });
      bucket.allEvents.push(...altEvents);
      continue;
    }

    // Every main-branch user event begins a new TurnGroup (1..N)
    if (ev.type === "user") {
      userTurnCounter += 1;
      current = {
        turnIndex: userTurnCounter,
        isPreamble: false,
        userEvent: ev,
        chunks: [{ kind: "main", events: [ev] }],
        allEvents: [ev],
      };
      buckets.push(current);
      i += 1;
      continue;
    }

    const bucket = ensureBucket();
    const lastChunk = bucket.chunks[bucket.chunks.length - 1];
    if (lastChunk && lastChunk.kind === "main") {
      lastChunk.events.push(ev);
    } else {
      bucket.chunks.push({ kind: "main", events: [ev] });
    }
    bucket.allEvents.push(ev);
    i += 1;
  }

  const turns: TurnGroup[] = [];
  const outline: TurnOutlineItem[] = [];

  for (const bucket of buckets) {
    if (bucket.allEvents.length === 0) continue;

    // Collect all main events in this turn so tool_call + tool_result pair even across an interleaved alt branch if any
    const blocks: RenderBlock[] = [];
    for (const chunk of bucket.chunks) {
      if (chunk.kind === "alt") {
        blocks.push({
          kind: "alt_branch",
          blocks: buildSegmentBlocks(chunk.events),
          eventCount: chunk.events.length,
          eids: chunk.events.map((e) => e.eid),
        });
      } else {
        blocks.push(...buildSegmentBlocks(chunk.events));
      }
    }

    const first = bucket.allEvents[0]!;
    const last = bucket.allEvents[bucket.allEvents.length - 1]!;

    turns.push({
      turnIndex: bucket.turnIndex,
      isPreamble: bucket.isPreamble,
      firstEid: first.eid,
      lastEid: last.eid,
      userEvent: bucket.userEvent,
      startedAt: bucket.userEvent?.ts ?? first.ts,
      blocks,
      allEids: bucket.allEvents.map((e) => e.eid),
    });

    if (bucket.userEvent) {
      const trimmed = bucket.userEvent.text.trim();
      const isInterrupt =
        trimmed === "[Request interrupted by user for tool use]";
      const cleanLabel = trimmed
        .replace(/^#+\s*/gm, "")
        .replace(/\s+/g, " ")
        .slice(0, 76);
      outline.push({
        turnIndex: bucket.turnIndex,
        eid: bucket.userEvent.eid,
        label: cleanLabel || "(empty prompt)",
        ts: bucket.userEvent.ts,
        isInterrupt,
      });
    }
  }

  return {
    turns,
    outline,
    altBranchCount,
    totalEvents: events.length,
  };
}
