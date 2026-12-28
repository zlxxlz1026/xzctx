import {
  type CanonicalEvent,
  type CanonicalSession,
  type SessionMeta,
} from "./schema.js";
import { exportToMarkdown } from "./codec.js";
import { classifyToolName, truncateHeadTail } from "./sanitize.js";

export type FileDriftStatus =
  | "unchanged"
  | "modified_committed"
  | "modified_uncommitted"
  | "modified_both"
  | "deleted"
  | "not_in_repo";

export interface FileDriftEntry {
  path: string;
  status: FileDriftStatus;
  commits_since?: number;
  last_commit?: string;
}

export interface GitDriftReport {
  checked: boolean;
  repo_root?: string;
  current_branch?: string;
  current_commit?: string;
  session_branch?: string;
  session_commit?: string;
  base_commit?: string;
  branch_changed?: boolean;
  stale_count: number;
  unchanged_count: number;
  files: FileDriftEntry[];
  reason?: string;
}

export interface TurnBucket {
  turnIndex: number;
  events: CanonicalEvent[];
}

/**
 * Partition flat canonical events into 1-indexed user turns (plus optional turn 0
 * preamble before the first main-branch user event), matching the Web UI's
 * ConversationModel turn numbering exactly.
 */
export function partitionEventsByTurn(events: CanonicalEvent[]): TurnBucket[] {
  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;
  let userTurn = 0;

  for (const ev of events) {
    if (ev.type === "user" && ev.branch !== "alt") {
      userTurn += 1;
      current = { turnIndex: userTurn, events: [ev] };
      buckets.push(current);
      continue;
    }
    if (!current) {
      current = { turnIndex: 0, events: [] };
      buckets.push(current);
    }
    current.events.push(ev);
  }
  return buckets;
}

export function countUserTurns(events: CanonicalEvent[]): number {
  let turns = 0;
  for (const ev of events) {
    if (ev.type === "user" && ev.branch !== "alt") turns += 1;
  }
  return turns;
}

/**
 * Format an iterable of 1-indexed turn numbers into compact range notation:
 * e.g. `[1, 2, 3, 5, 7, 8, 9]` -> `"1-3, 5, 7-9"`.
 */
export function formatTurnRanges(turns: Iterable<number>): string {
  const sorted = Array.from(
    new Set(
      Array.from(turns).filter((n) => Number.isInteger(n) && n >= 0),
    ),
  ).sort((a, b) => a - b);
  if (sorted.length === 0) return "";

  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(", ");
}

/**
 * Parse a human/CLI turn selector string into a set of 1-indexed turn numbers.
 * Supported tokens (comma-separated):
 * - Single turn: `"3"` (or `"0"` for preamble)
 * - Range: `"2-5"` or `"2..5"`
 * - Open-ended range: `"4-"` (4..N), `"-3"` (1..3)
 * - Tail shortcut: `"last:3"` (last 3 user turns)
 */
export function parseTurnSelector(
  spec: string,
  totalTurns: number,
): Set<number> {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Turn selector cannot be empty.");
  }

  const result = new Set<number>();
  const tokens = trimmed
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new Error(`Invalid turn selector "${spec}".`);
  }

  for (const tok of tokens) {
    const lastMatch = /^last:(\d+)$/i.exec(tok);
    if (lastMatch) {
      const count = Number.parseInt(lastMatch[1]!, 10);
      if (count <= 0) {
        throw new Error(`Invalid turn selector token "${tok}": count must be >= 1.`);
      }
      if (totalTurns > 0) {
        const start = Math.max(1, totalTurns - count + 1);
        for (let i = start; i <= totalTurns; i++) result.add(i);
      }
      continue;
    }

    const singleMatch = /^(\d+)$/.exec(tok);
    if (singleMatch) {
      const idx = Number.parseInt(singleMatch[1]!, 10);
      result.add(idx);
      continue;
    }

    const rangeMatch = /^(\d*)(?:-|\.\.)(\d*)$/.exec(tok);
    if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
      const start = rangeMatch[1] ? Number.parseInt(rangeMatch[1], 10) : 1;
      const end = rangeMatch[2]
        ? Number.parseInt(rangeMatch[2], 10)
        : Math.max(start, totalTurns);
      if (end < start) {
        throw new Error(
          `Invalid turn range "${tok}": end (${end}) is before start (${start}).`,
        );
      }
      const boundedEnd = totalTurns > 0 ? Math.min(end, totalTurns) : end;
      for (let i = start; i <= boundedEnd; i++) result.add(i);
      continue;
    }

    throw new Error(
      `Invalid turn selector token "${tok}". Examples: "2-5", "1,3,6-8", "4-", "last:3".`,
    );
  }

  return result;
}

export interface SliceSessionSelector {
  /** Exact event IDs (`eid`) to keep */
  eids?: Iterable<string>;
  /** Turn selector string (e.g. `"2-5"`, `"1,3,last:2"`) or iterable of 1-indexed turn numbers */
  turns?: string | Iterable<number>;
}

export interface SliceSessionResult {
  session: CanonicalSession;
  total_turns: number;
  selected_turns: number[];
  selected_events: number;
}

function collectFilesTouchedFromEvents(events: CanonicalEvent[]): string[] {
  const files = new Set<string>();
  for (const ev of events) {
    if (ev.type !== "tool_call" || !ev.target) continue;
    const cat = ev.category ?? classifyToolName(ev.name);
    if (cat === "read" || cat === "write") {
      files.add(ev.target);
    }
  }
  return Array.from(files).sort();
}

/**
 * Slice a CanonicalSession down to specific turns and/or event IDs while preserving
 * chronological order, renumbering `seq = 1..M`, recalculating stats, and narrowing
 * `meta.files_touched` to files touched within the selected segment.
 */
export function sliceCanonicalSession(
  session: CanonicalSession,
  selector: SliceSessionSelector,
): SliceSessionResult {
  const buckets = partitionEventsByTurn(session.events);
  const totalTurns = countUserTurns(session.events);

  const hasTurns = selector.turns !== undefined;
  const hasEids = selector.eids !== undefined;

  if (!hasTurns && !hasEids) {
    const allTurns = buckets
      .filter((b) => b.turnIndex > 0)
      .map((b) => b.turnIndex);
    return {
      session,
      total_turns: totalTurns,
      selected_turns: allTurns,
      selected_events: session.events.length,
    };
  }

  const wantedTurns =
    typeof selector.turns === "string"
      ? parseTurnSelector(selector.turns, totalTurns)
      : selector.turns
        ? new Set<number>(selector.turns)
        : undefined;
  const wantedEids = selector.eids ? new Set<string>(selector.eids) : undefined;

  const selectedEventsRaw: CanonicalEvent[] = [];
  const selectedTurnSet = new Set<number>();

  for (const bucket of buckets) {
    const turnMatched = wantedTurns ? wantedTurns.has(bucket.turnIndex) : false;
    for (const ev of bucket.events) {
      const eidMatched = wantedEids ? wantedEids.has(ev.eid) : false;
      if (turnMatched || eidMatched) {
        selectedEventsRaw.push(ev);
        if (bucket.turnIndex > 0) selectedTurnSet.add(bucket.turnIndex);
      }
    }
  }

  let turns = 0;
  let toolCalls = 0;
  let subagents = 0;
  const renumbered: CanonicalEvent[] = selectedEventsRaw.map((ev, idx) => {
    if (ev.type === "user" && ev.branch !== "alt") turns += 1;
    if (ev.type === "tool_call") toolCalls += 1;
    if (ev.type === "subagent_ref") subagents += 1;
    return { ...ev, seq: idx + 1 };
  });

  const slicedFiles = collectFilesTouchedFromEvents(renumbered);
  const meta: SessionMeta = {
    ...session.meta,
    ...(slicedFiles.length > 0
      ? { files_touched: slicedFiles }
      : { files_touched: undefined }),
    stats: {
      ...session.meta.stats,
      events: renumbered.length,
      turns,
      tool_calls: toolCalls,
      subagents,
    },
  };
  if (slicedFiles.length === 0) {
    delete meta.files_touched;
  }

  return {
    session: { meta, events: renumbered },
    total_turns: totalTurns,
    selected_turns: Array.from(selectedTurnSet).sort((a, b) => a - b),
    selected_events: renumbered.length,
  };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // ~4 bytes per token approximation works reasonably across Latin + CJK UTF-8
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
}

export function fitsTextBudget(
  text: string,
  budget: { maxChars?: number; maxTokens?: number },
): boolean {
  if (
    budget.maxChars !== undefined &&
    budget.maxChars > 0 &&
    text.length > budget.maxChars
  ) {
    return false;
  }
  if (
    budget.maxTokens !== undefined &&
    budget.maxTokens > 0 &&
    estimateTokens(text) > budget.maxTokens
  ) {
    return false;
  }
  return true;
}

function sliceCodePointsWithinLimits(
  text: string,
  maxChars?: number,
  maxUtf8Bytes?: number,
): string {
  if (
    (maxChars === undefined || text.length <= maxChars) &&
    (maxUtf8Bytes === undefined || Buffer.byteLength(text, "utf8") <= maxUtf8Bytes)
  ) {
    return text;
  }
  const charCap = maxChars !== undefined ? Math.max(0, maxChars) : Infinity;
  const byteCap = maxUtf8Bytes !== undefined ? Math.max(0, maxUtf8Bytes) : Infinity;
  if (charCap === 0 || byteCap === 0) return "";

  let chars = 0;
  let bytes = 0;
  let endIdx = 0;
  for (const cp of text) {
    const cpChars = cp.length;
    const cpBytes = Buffer.byteLength(cp, "utf8");
    if (chars + cpChars > charCap || bytes + cpBytes > byteCap) break;
    chars += cpChars;
    bytes += cpBytes;
    endIdx += cpChars;
  }
  return text.slice(0, endIdx);
}

/**
 * Hard-trim arbitrary text so BOTH `result.length <= maxChars` (when set) AND
 * `estimateTokens(result) <= maxTokens` (when set) strictly hold without splitting
 * UTF-16 surrogate pairs or UTF-8 multi-byte sequences.
 */
export function hardTrimTextToBudget(
  text: string,
  budget: { maxChars?: number; maxTokens?: number },
  suffix = "\n… [trimmed to budget]\n",
): string {
  if (fitsTextBudget(text, budget)) return text;

  const maxChars =
    budget.maxChars !== undefined && budget.maxChars > 0
      ? budget.maxChars
      : undefined;
  const maxUtf8Bytes =
    budget.maxTokens !== undefined && budget.maxTokens > 0
      ? budget.maxTokens * 4
      : undefined;

  const suffixChars = suffix.length;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const canFitSuffix =
    (maxChars === undefined || maxChars > suffixChars + 16) &&
    (maxUtf8Bytes === undefined || maxUtf8Bytes > suffixBytes + 16);

  if (canFitSuffix) {
    const body = sliceCodePointsWithinLimits(
      text,
      maxChars !== undefined ? maxChars - suffixChars : undefined,
      maxUtf8Bytes !== undefined ? maxUtf8Bytes - suffixBytes : undefined,
    ).trimEnd();
    return `${body}${suffix}`;
  }
  return sliceCodePointsWithinLimits(text, maxChars, maxUtf8Bytes);
}

export interface TrimBudgetOptions {
  maxChars?: number;
  maxTokens?: number;
  /** Optional renderer used to measure rendered character length (defaults to exportToMarkdown). */
  measure?: (session: CanonicalSession) => string;
}

export interface TrimBudgetResult {
  session: CanonicalSession;
  trimmed: boolean;
  original_chars: number;
  final_chars: number;
  dropped_events: number;
  notes: string[];
}

function renumberEvents(
  meta: SessionMeta,
  events: CanonicalEvent[],
): CanonicalSession {
  let turns = 0;
  let toolCalls = 0;
  let subagents = 0;
  const renumbered = events.map((ev, idx) => {
    if (ev.type === "user" && ev.branch !== "alt") turns += 1;
    if (ev.type === "tool_call") toolCalls += 1;
    if (ev.type === "subagent_ref") subagents += 1;
    return { ...ev, seq: idx + 1 };
  });
  return {
    meta: {
      ...meta,
      stats: {
        ...meta.stats,
        events: renumbered.length,
        turns,
        tool_calls: toolCalls,
        subagents,
      },
    },
    events: renumbered,
  };
}

/**
 * Progressively trim a CanonicalSession to fit within `maxChars` and/or `maxTokens`
 * while preserving the highest-signal handoff context:
 * 1. Drop `thinking` blocks first.
 * 2. Omit successful (`ok: true`) `tool_result` bodies (keep error outputs).
 * 3. Strip `tool_call.args` (keep tool name + target).
 * 4. Truncate long middle messages (head+tail), keeping first & latest turns intact longer.
 * 5. Fold middle turns into a concise checkpoint marker if still over budget.
 * 6. Drop non-dialogue tool_call/tool_result events if still over budget.
 * 7. Proportionally shrink remaining dialogue text (char- and UTF-8-byte-aware).
 * 8. Drop synthetic trim markers / oldest events for ultra-tight budgets.
 */
export function trimSessionToBudget(
  session: CanonicalSession,
  opts: TrimBudgetOptions,
): TrimBudgetResult {
  const maxChars =
    opts.maxChars !== undefined && opts.maxChars > 0 ? opts.maxChars : undefined;
  const maxTokens =
    opts.maxTokens !== undefined && opts.maxTokens > 0
      ? opts.maxTokens
      : undefined;
  const maxUtf8Bytes = maxTokens !== undefined ? maxTokens * 4 : undefined;

  const measure = opts.measure ?? ((s: CanonicalSession) => exportToMarkdown(s));
  const originalRendered = measure(session);
  const originalChars = originalRendered.length;

  const budget = { maxChars, maxTokens };
  if (
    (maxChars === undefined && maxTokens === undefined) ||
    fitsTextBudget(originalRendered, budget)
  ) {
    return {
      session,
      trimmed: false,
      original_chars: originalChars,
      final_chars: originalChars,
      dropped_events: 0,
      notes: [],
    };
  }

  let current = session;
  const notes: string[] = [];
  const origEventCount = session.events.length;

  const fits = () => fitsTextBudget(measure(current), budget);

  // Stage 1: drop thinking events
  if (!fits() && current.events.some((e) => e.type === "thinking")) {
    const kept = current.events.filter((e) => e.type !== "thinking");
    current = renumberEvents(current.meta, kept);
    notes.push("dropped thinking blocks");
  }

  // Stage 2: drop ok tool_result text bodies (preserve errors)
  if (
    !fits() &&
    current.events.some((e) => e.type === "tool_result" && e.ok && e.text)
  ) {
    const next = current.events.map((ev) =>
      ev.type === "tool_result" && ev.ok && ev.text
        ? {
            eid: ev.eid,
            seq: ev.seq,
            ...(ev.ts ? { ts: ev.ts } : {}),
            ...(ev.branch ? { branch: ev.branch } : {}),
            type: "tool_result" as const,
            call_id: ev.call_id,
            ok: true,
            truncated: ev.truncated ?? {
              original_bytes: Buffer.byteLength(ev.text, "utf8"),
              strategy: "omitted" as const,
            },
          }
        : ev,
    );
    current = renumberEvents(current.meta, next);
    notes.push("omitted successful tool outputs");
  }

  // Stage 3: strip tool_call args (keep name + target) and drop ok tool_results altogether
  if (!fits()) {
    let changed = false;
    const next: CanonicalEvent[] = [];
    for (const ev of current.events) {
      if (ev.type === "tool_result" && ev.ok) {
        changed = true;
        continue;
      }
      if (ev.type === "tool_call" && ev.args) {
        changed = true;
        const { args: _dropped, ...rest } = ev;
        next.push(rest);
        continue;
      }
      next.push(ev);
    }
    if (changed) {
      current = renumberEvents(current.meta, next);
      notes.push("stripped tool args & ok results");
    }
  }

  // Stage 4: progressively cap long event text (gentler on first & last turn)
  if (!fits()) {
    const buckets = partitionEventsByTurn(current.events);
    const firstTurnIdx = buckets[0]?.turnIndex ?? 0;
    const lastTurnIdx = buckets[buckets.length - 1]?.turnIndex ?? 0;

    const eidToTurn = new Map<string, number>();
    for (const b of buckets) {
      for (const ev of b.events) eidToTurn.set(ev.eid, b.turnIndex);
    }

    for (const cap of [4096, 2400, 1200, 600, 320]) {
      if (fits()) break;
      let truncatedAny = false;
      const next = current.events.map((ev) => {
        const turnIdx = eidToTurn.get(ev.eid) ?? 0;
        const isEdge = turnIdx === firstTurnIdx || turnIdx === lastTurnIdx;
        const limit = isEdge ? Math.floor(cap * 1.5) : cap;
        if (
          (ev.type === "user" ||
            ev.type === "assistant" ||
            ev.type === "checkpoint") &&
          ev.text &&
          Buffer.byteLength(ev.text, "utf8") > limit
        ) {
          truncatedAny = true;
          return {
            ...ev,
            text: truncateHeadTail(ev.text, limit).text,
          };
        }
        if (
          ev.type === "tool_result" &&
          ev.text &&
          Buffer.byteLength(ev.text, "utf8") > Math.min(limit, 512)
        ) {
          truncatedAny = true;
          return {
            ...ev,
            text: truncateHeadTail(ev.text, Math.min(limit, 512)).text,
          };
        }
        return ev;
      });
      if (truncatedAny) {
        current = renumberEvents(current.meta, next);
        if (!notes.includes("truncated verbose messages")) {
          notes.push("truncated verbose messages");
        }
      }
    }
  }

  // Stage 5: fold middle turns into a single checkpoint summary while preserving first & last turns
  if (!fits()) {
    const buckets = partitionEventsByTurn(current.events);
    if (buckets.length > 2) {
      let keepHead = 1;
      let keepTail = Math.min(2, buckets.length - 1);
      while (keepHead + keepTail < buckets.length) {
        const headEvents = buckets
          .slice(0, keepHead)
          .flatMap((b) => b.events);
        const tailEvents = buckets
          .slice(buckets.length - keepTail)
          .flatMap((b) => b.events);
        const omittedTurns = buckets.length - keepHead - keepTail;
        const marker: CanonicalEvent = {
          eid: "e_handoff_trim",
          seq: 1,
          type: "checkpoint",
          kind: "note",
          text: `[Omitted ${omittedTurns} middle turn(s) to fit budget]`,
        };
        const candidate = renumberEvents(current.meta, [
          ...headEvents,
          marker,
          ...tailEvents,
        ]);
        current = candidate;
        if (fits() || keepTail <= 1) break;
        keepTail -= 1;
      }
      notes.push("folded middle turns");
    }
  }

  // Stage 6: drop non-dialogue tool_calls if still over tight budget
  if (
    !fits() &&
    current.events.some(
      (e) => e.type === "tool_call" || e.type === "tool_result",
    )
  ) {
    const dialogueOnly = current.events.filter(
      (e) => e.type !== "tool_call" && e.type !== "tool_result",
    );
    if (dialogueOnly.length > 0) {
      current = renumberEvents(current.meta, dialogueOnly);
      notes.push("kept dialogue only");
    }
  }

  const shrinkDialogueEvents = (): void => {
    const minByteFloors = [64, 24, 8, 0];
    for (let pass = 0; pass < minByteFloors.length && !fits(); pass++) {
      const renderedNow = measure(current);
      const renderedChars = renderedNow.length;
      const renderedBytes = Buffer.byteLength(renderedNow, "utf8");

      let totalTextChars = 0;
      let totalTextBytes = 0;
      for (const ev of current.events) {
        if (
          (ev.type === "user" ||
            ev.type === "assistant" ||
            ev.type === "checkpoint") &&
          ev.text
        ) {
          totalTextChars += ev.text.length;
          totalTextBytes += Buffer.byteLength(ev.text, "utf8");
        }
      }
      if (totalTextChars <= 0 || totalTextBytes <= 0) break;

      const minBytes = minByteFloors[pass]!;
      let ratio = 1;
      if (maxChars !== undefined && renderedChars > maxChars) {
        const excessChars = renderedChars - maxChars;
        const targetChars = Math.max(minBytes, totalTextChars - excessChars - 24);
        ratio = Math.min(ratio, targetChars / totalTextChars);
      }
      if (maxUtf8Bytes !== undefined && renderedBytes > maxUtf8Bytes) {
        const excessBytes = renderedBytes - maxUtf8Bytes;
        const targetBytes = Math.max(minBytes, totalTextBytes - excessBytes - 24);
        ratio = Math.min(ratio, targetBytes / totalTextBytes);
      }
      ratio = Math.max(0, Math.min(0.95, ratio));

      const suffix = minBytes > 0 ? "… [trimmed]" : "…";
      const suffixChars = suffix.length;
      const suffixBytes = Buffer.byteLength(suffix, "utf8");

      let shrunkAny = false;
      const shrunk = current.events.map((ev) => {
        if (
          (ev.type === "user" ||
            ev.type === "assistant" ||
            ev.type === "checkpoint") &&
          ev.text
        ) {
          const evChars = ev.text.length;
          const evBytes = Buffer.byteLength(ev.text, "utf8");
          if (evBytes <= minBytes && evChars <= minBytes) return ev;

          const targetEvChars = Math.max(
            minBytes,
            Math.floor(evChars * ratio),
          );
          const targetEvBytes = Math.max(
            minBytes,
            Math.floor(evBytes * ratio),
          );
          const bodyChars = Math.max(0, targetEvChars - suffixChars);
          const bodyBytes = Math.max(0, targetEvBytes - suffixBytes);
          const sliced = sliceCodePointsWithinLimits(
            ev.text,
            bodyChars,
            bodyBytes,
          ).trimEnd();
          const candidateText =
            bodyChars > 0 && bodyBytes > 0
              ? `${sliced}${suffix}`
              : sliceCodePointsWithinLimits(
                  ev.text,
                  Math.max(1, targetEvChars),
                  Math.max(1, targetEvBytes),
                );
          if (
            candidateText.length < evChars ||
            Buffer.byteLength(candidateText, "utf8") < evBytes
          ) {
            shrunkAny = true;
            return { ...ev, text: candidateText };
          }
        }
        return ev;
      });
      if (!shrunkAny) break;
      current = renumberEvents(current.meta, shrunk);
      if (!notes.includes("hard-trimmed to budget")) {
        notes.push("hard-trimmed to budget");
      }
    }
  };

  // Stage 7: hard shrink remaining dialogue event text proportionally (char + UTF-8 byte aware)
  if (!fits() && current.events.length > 0) {
    shrinkDialogueEvents();
  }

  // Stage 8: for ultra-tight budgets, drop synthetic trim marker and oldest events
  if (!fits() && current.events.length > 1) {
    if (current.events.some((e) => e.eid === "e_handoff_trim")) {
      const withoutMarker = current.events.filter(
        (e) => e.eid !== "e_handoff_trim",
      );
      if (withoutMarker.length > 0) {
        current = renumberEvents(current.meta, withoutMarker);
      }
    }
    while (!fits() && current.events.length > 1) {
      current = renumberEvents(current.meta, current.events.slice(1));
      if (!notes.includes("dropped older events")) {
        notes.push("dropped older events");
      }
    }
    if (!fits() && current.events.length > 0) {
      shrinkDialogueEvents();
    }
  }

  const finalChars = measure(current).length;
  return {
    session: current,
    trimmed: true,
    original_chars: originalChars,
    final_chars: finalChars,
    dropped_events: Math.max(0, origEventCount - current.events.length),
    notes,
  };
}

export interface HandoffMarkdownOptions {
  /** Custom title override from annotations.jsonl */
  title?: string;
  /** User-authored remark/note from annotations.jsonl */
  note?: string;
  /** Merged tags list */
  tags?: string[];
  /** Total turns in the source session (before slicing) */
  totalTurns?: number;
  /** Which 1-indexed turns were selected (if partial) */
  selectedTurns?: number[];
  /** Optional map of user event `eid` -> original 1-indexed turn number (preserved across slicing/trimming) */
  turnNumberByEid?: ReadonlyMap<string, number>;
  /** Optional Git drift check result for touched repo files */
  gitDrift?: GitDriftReport;
  /** Maximum touched/drifted file bullets to render (0 = summary line only, default 30) */
  maxDriftFiles?: number;
  /** When true, only render stale/changed drift entries to save characters */
  staleDriftOnly?: boolean;
  /** Optional trimming notes if budget trimming occurred */
  trimNotes?: string[];
}

function formatDriftStatusLabel(entry: FileDriftEntry): string {
  switch (entry.status) {
    case "unchanged":
      return "unchanged";
    case "modified_committed": {
      const countPart =
        entry.commits_since && entry.commits_since > 0
          ? `${entry.commits_since} commit${entry.commits_since === 1 ? "" : "s"} since session`
          : "modified in git";
      return `**modified** (${countPart}${entry.last_commit ? `: ${entry.last_commit}` : ""})`;
    }
    case "modified_uncommitted":
      return "**uncommitted local edits**";
    case "modified_both": {
      const countPart =
        entry.commits_since && entry.commits_since > 0
          ? `${entry.commits_since} commit${entry.commits_since === 1 ? "" : "s"} + uncommitted edits`
          : "modified in git + uncommitted edits";
      return `**modified** (${countPart})`;
    }
    case "deleted":
      return "**deleted / missing in working tree**";
    case "not_in_repo":
      return "external / outside repo";
  }
}

/**
 * Render a (possibly sliced) CanonicalSession as a high-signal Agent Handoff Markdown
 * document ready to paste into another coding agent or save to a `.md` file.
 */
export function exportToHandoffMarkdown(
  session: CanonicalSession,
  opts: HandoffMarkdownOptions = {},
): string {
  const { meta, events } = session;
  const out: string[] = [];
  const effectiveTitle = opts.title ?? meta.title ?? meta.id;
  const effectiveTags = opts.tags ?? meta.tags;
  const isExcerpt =
    opts.totalTurns !== undefined &&
    opts.selectedTurns !== undefined &&
    opts.selectedTurns.length < opts.totalTurns;

  out.push(
    `# ${isExcerpt ? "Handoff Context" : "Session Handoff"}: ${effectiveTitle}`,
  );
  out.push("");

  const scopeDesc =
    opts.totalTurns !== undefined && opts.selectedTurns !== undefined
      ? opts.selectedTurns.length > 0
        ? opts.selectedTurns.length === opts.totalTurns && opts.totalTurns > 0
          ? `All ${opts.totalTurns} ${opts.totalTurns === 1 ? "turn" : "turns"} (${events.length} events)`
          : `Turns ${formatTurnRanges(opts.selectedTurns)} (${opts.selectedTurns.length}/${opts.totalTurns} turns, ${events.length} events)`
        : `${events.length} selected event(s)`
      : `${meta.stats.turns} turn(s), ${events.length} event(s)`;

  out.push(
    `> Source: \`${meta.agent}\` session \`${meta.id}\`${meta.model ? ` (\`${meta.model}\`)` : ""} · ${scopeDesc}`,
  );
  out.push(
    `> Project: \`${meta.project_id}\`${meta.git_branch ? ` · Branch: \`${meta.git_branch}\`` : ""} · Time: ${meta.created_at} → ${meta.updated_at}`,
  );
  if (effectiveTags && effectiveTags.length > 0) {
    out.push(`> Tags: ${effectiveTags.map((t) => `\`#${t}\``).join(" ")}`);
  }
  if (opts.note && opts.note.trim()) {
    out.push(`> Note: ${opts.note.trim().replace(/\r?\n/g, " / ")}`);
  }
  if (opts.trimNotes && opts.trimNotes.length > 0) {
    out.push(`> Budget trimming applied: ${opts.trimNotes.join(", ")}`);
  }

  // Touched files & optional Git Drift report
  const maxDriftFiles = opts.maxDriftFiles ?? 30;
  if (opts.gitDrift) {
    out.push("");
    out.push("## Touched Files & Git Drift");
    if (!opts.gitDrift.checked) {
      out.push(`_Git drift not checked: ${opts.gitDrift.reason ?? "unavailable"}_`);
      if (maxDriftFiles > 0 && meta.files_touched && meta.files_touched.length > 0) {
        const cap = Math.min(20, maxDriftFiles);
        out.push(
          `Files: ${meta.files_touched.slice(0, cap).map((f) => `\`${f}\``).join(", ")}`,
        );
      }
    } else {
      const branchNote = opts.gitDrift.branch_changed
        ? ` (branch changed: \`${opts.gitDrift.session_branch}\` → \`${opts.gitDrift.current_branch}\`)`
        : opts.gitDrift.current_branch
          ? ` on \`${opts.gitDrift.current_branch}\``
          : "";
      const headNote = opts.gitDrift.current_commit
        ? ` @ \`${opts.gitDrift.current_commit}\``
        : "";
      if (opts.gitDrift.files.length === 0) {
        out.push(`_No workspace files touched in selected segment${branchNote}${headNote}._`);
      } else {
        out.push(
          `Repo status${branchNote}${headNote}: **${opts.gitDrift.stale_count} changed**, ${opts.gitDrift.unchanged_count} unchanged.`,
        );
        if (maxDriftFiles > 0) {
          const candidates = opts.staleDriftOnly
            ? opts.gitDrift.files.filter(
                (f) => f.status !== "unchanged" && f.status !== "not_in_repo",
              )
            : opts.gitDrift.files;
          if (candidates.length > 0) {
            out.push("");
            for (const f of candidates.slice(0, maxDriftFiles)) {
              out.push(`- \`${f.path}\` — ${formatDriftStatusLabel(f)}`);
            }
            if (candidates.length > maxDriftFiles) {
              out.push(
                `- _... and ${candidates.length - maxDriftFiles} more ${opts.staleDriftOnly ? "changed " : ""}file(s)_`,
              );
            }
          }
        }
      }
    }
  } else if (maxDriftFiles > 0 && meta.files_touched && meta.files_touched.length > 0) {
    const cap = Math.min(25, maxDriftFiles);
    out.push("");
    out.push("## Touched Files");
    out.push(
      meta.files_touched
        .slice(0, cap)
        .map((f) => `- \`${f}\``)
        .join("\n"),
    );
    if (meta.files_touched.length > cap) {
      out.push(`- _... and ${meta.files_touched.length - cap} more file(s)_`);
    }
  }

  out.push("");
  out.push("## Conversation");
  out.push("");

  let turnCounter = 0;
  for (const ev of events) {
    const tsTag = ev.ts ? ` *(${ev.ts})*` : "";
    switch (ev.type) {
      case "user": {
        if (ev.branch !== "alt") turnCounter += 1;
        const displayTurnNum =
          ev.branch !== "alt"
            ? (opts.turnNumberByEid?.get(ev.eid) ?? turnCounter)
            : undefined;
        out.push(
          `### ${ev.branch === "alt" ? "User [alt]" : `Turn ${displayTurnNum} · User`}${tsTag}\n`,
        );
        out.push(ev.text);
        out.push("");
        break;
      }
      case "thinking":
        out.push(
          `<details><summary>Thinking${ev.model ? ` (${ev.model})` : ""}</summary>\n`,
        );
        out.push(ev.text || "_[redacted]_");
        out.push("\n</details>\n");
        break;
      case "assistant":
        out.push(
          `### Assistant${ev.model ? ` (${ev.model})` : ""}${ev.branch === "alt" ? " [alt]" : ""}${tsTag}\n`,
        );
        out.push(ev.text);
        out.push("");
        break;
      case "tool_call":
        out.push(
          `- **Tool** \`${ev.name}\`${ev.category ? ` [${ev.category}]` : ""}${ev.target ? `: \`${ev.target}\`` : ""}`,
        );
        break;
      case "tool_result": {
        const badge = ev.ok ? "ok" : "ERROR";
        const trunc = ev.truncated
          ? ` (${ev.truncated.strategy}, ${ev.truncated.original_bytes}B)`
          : "";
        if (ev.text) {
          out.push(`  - Result [${badge}${trunc}]:`);
          out.push("  ```text");
          out.push(ev.text);
          out.push("  ```");
        } else {
          out.push(`  - Result [${badge}${trunc}]`);
        }
        break;
      }
      case "subagent_ref":
        out.push(
          `> **Subagent** ${ev.role ? `(${ev.role})` : ""}: \`${ev.child_path}\`${ev.summary ? `\n> ${ev.summary}` : ""}`,
        );
        out.push("");
        break;
      case "checkpoint":
        out.push(`> **[${ev.kind}]** ${ev.text ?? ""}`);
        out.push("");
        break;
    }
  }

  return `${out.join("\n").trimEnd()}\n`;
}
