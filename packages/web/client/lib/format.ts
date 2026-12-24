import type {
  ManifestEntry,
  SubagentRefEvent,
  ToolCallEvent,
  ToolCategory,
} from "./types";

/**
 * Normalize project_id for compact display while preserving the full identifier for tooltips.
 * Examples:
 * - "untracked/mbp-work/my-app" -> short: "my-app"
 * - "git.example.com/team/app" -> short: "team/app"
 */
export function formatProjectName(projectId: string): {
  short: string;
  full: string;
} {
  const full = projectId.trim();
  if (!full) return { short: "Unknown", full: "" };

  const untrackedMatch = full.match(/^untracked\/[^/]+\/(.+)$/);
  if (untrackedMatch && untrackedMatch[1]) {
    return { short: untrackedMatch[1], full };
  }

  const parts = full.split("/").filter(Boolean);
  if (parts.length >= 3) {
    const lastTwo = parts.slice(-2).join("/");
    return { short: lastTwo, full };
  }

  return { short: full, full };
}

/**
 * Strip stray leading ATX markdown hashes, excess newlines, and boilerplate from session titles.
 */
export function formatSessionTitle(entry: {
  title?: string;
  id: string;
}): string {
  const raw = entry.title ?? "";
  const cleaned = raw
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return entry.id;
  return cleaned;
}

/**
 * Strip accidental outer literal double/single quotes (observed in Antigravity targets & commands)
 * without corrupting shell commands that legitimately contain multiple quoted phrases like `"a" && "b"`.
 */
export function cleanQuotedTarget(raw?: string): string {
  if (!raw) return "";
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      if (!s.slice(1, -1).includes('"')) {
        return s.slice(1, -1).trim();
      }
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    if (!s.slice(1, -1).includes("'")) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

export function formatCount(
  n: number,
  singular: string,
  plural = `${singular}s`,
): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : plural}`;
}

export function formatTurnRanges(turns: number[]): string {
  const sorted = Array.from(
    new Set(turns.filter((n) => Number.isInteger(n) && n >= 0)),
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

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatCompactNumber(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "0";
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);

  const now = Date.now();
  const diffMs = now - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);

  if (diffSec < 45 && diffSec >= -60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin >= 1 && diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr >= 1 && diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay > 1 && diffDay < 7) return `${diffDay}d ago`;

  const nowYear = new Date(now).getFullYear();
  const sameYear = date.getFullYear() === nowYear;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "2-digit" }),
  });
}

export function formatShortTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatFullDateTime(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatTimeSpan(
  startIso: string | undefined,
  endIso: string | undefined,
): string {
  if (!startIso) return "";
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) return startIso;

  const datePart = start.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  const startTime = formatShortTime(startIso);
  if (!endIso) return `${datePart}, ${startTime}`;

  const end = new Date(endIso);
  if (Number.isNaN(end.getTime())) return `${datePart}, ${startTime}`;

  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate();

  const endTime = formatShortTime(endIso);
  if (sameDay) {
    if (startTime === endTime) return `${datePart}, ${startTime}`;
    return `${datePart}, ${startTime} → ${endTime}`;
  }
  const endDatePart = end.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  return `${datePart} ${startTime} → ${endDatePart} ${endTime}`;
}

export function getDateBucket(iso: string | undefined): string {
  if (!iso) return "Unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 7) || "Unknown";

  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  );
  const startOfItem = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const dayDiff = Math.round(
    (startOfToday.getTime() - startOfItem.getTime()) / 86_400_000,
  );

  if (dayDiff <= 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  if (dayDiff < 7) return "Last 7 Days";
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth()
  ) {
    return "This Month";
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function shortenPath(rawPath: string, maxLen = 64): string {
  const p = cleanQuotedTarget(rawPath);
  if (p.length <= maxLen) return p;
  const parts = p.split("/");
  if (parts.length <= 2) {
    return `…${p.slice(-(maxLen - 1))}`;
  }
  const tail = parts.slice(-2).join("/");
  if (tail.length + 2 <= maxLen) {
    const head = parts[0] ?? "";
    const remaining = maxLen - tail.length - 3;
    if (head.length > 0 && head.length <= remaining) {
      return `${head}/…/${tail}`;
    }
    return `…/${tail}`;
  }
  return `…${tail.slice(-(maxLen - 1))}`;
}

function looksLikeFilePath(value: string): boolean {
  if (!value || /\s/.test(value) || /^https?:\/\//i.test(value)) return false;
  return (
    value.startsWith("/") ||
    value.startsWith("~/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.includes("/")
  );
}

/**
 * Truncate file paths from the middle/left (keeping filename visible),
 * while truncating commands, search queries, and URLs cleanly from the right.
 */
export function formatToolTargetDisplay(
  rawTarget: string,
  category: ToolCategory,
  maxLen = 78,
): string {
  const clean = cleanQuotedTarget(rawTarget).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  if (
    category === "read" ||
    category === "write" ||
    looksLikeFilePath(clean)
  ) {
    return shortenPath(clean, maxLen);
  }
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function splitFilePath(rawPath: string): {
  clean: string;
  base: string;
  dir: string;
  isExternal: boolean;
} {
  const clean = cleanQuotedTarget(rawPath);
  const lastSlash = clean.lastIndexOf("/");
  const base = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
  const dir = lastSlash > 0 ? clean.slice(0, lastSlash) : "";
  const isExternal =
    clean.startsWith("/tmp") ||
    clean.startsWith("/var") ||
    clean.startsWith("~/.claude") ||
    clean.startsWith("~/.codex") ||
    clean.startsWith("~/.gemini") ||
    clean.startsWith("/Users/");
  return { clean, base: base || clean, dir, isExternal };
}

function getStringArg(
  args: Record<string, unknown> | undefined,
  keys: string[],
): string | undefined {
  if (!args) return undefined;
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return undefined;
}

export function extractToolTarget(call: ToolCallEvent): string {
  const direct = cleanQuotedTarget(call.target);
  if (direct) return direct;

  const args = call.args;
  const candidate = getStringArg(args, [
    "file_path",
    "targetFile",
    "TargetFile",
    "relativeWorkspacePath",
    "Path",
    "path",
    "AbsolutePath",
    "CommandLine",
    "command",
    "cmd",
    "SearchPath",
    "DirectoryPath",
    "pattern",
    "Query",
    "query",
    "Url",
    "url",
    "description",
    "input",
  ]);
  if (candidate) return cleanQuotedTarget(candidate);

  if (args) {
    const firstVal = Object.values(args).find(
      (v) => typeof v === "string" && v.trim().length > 0,
    );
    if (typeof firstVal === "string") {
      return cleanQuotedTarget(firstVal).replace(/\s+/g, " ").slice(0, 80);
    }
  }
  return "";
}

export function detectExecCommand(call: ToolCallEvent): string | null {
  const isExec =
    call.category === "exec" ||
    /^(bash|exec|exec_command|run_command|run_terminal_command_v2|shell|terminal)$/i.test(
      call.name,
    );
  if (!isExec) return null;

  const fromArgs = getStringArg(call.args, [
    "CommandLine",
    "command",
    "cmd",
    "script",
  ]);
  if (fromArgs) return cleanQuotedTarget(fromArgs);

  const fromTarget = cleanQuotedTarget(call.target);
  return fromTarget || null;
}

export interface DiffLine {
  kind: "add" | "del" | "hunk" | "ctx";
  text: string;
}

export function detectWriteDiff(call: ToolCallEvent): DiffLine[] | null {
  const isWrite =
    call.category === "write" ||
    /^(edit|write|edit_file|edit_file_v2|apply_patch|replace_file_content|multi_replace_file_content|str_replace)/i.test(
      call.name,
    );
  if (!isWrite || !call.args) return null;

  const args = call.args;

  // Case 1: Unified diff string in patch / diff / streamingContent / input
  const rawPatch = getStringArg(args, [
    "patch",
    "diff",
    "streamingContent",
    "input",
  ]);
  if (
    rawPatch &&
    (rawPatch.includes("@@") ||
      rawPatch.includes("*** Update File:") ||
      /^[+-](?![+-]{2})/m.test(rawPatch))
  ) {
    const lines = rawPatch.split("\n").slice(0, 220);
    return lines.map((line) => {
      if (
        line.startsWith("@@") ||
        line.startsWith("*** ") ||
        line.startsWith("diff --git")
      ) {
        return { kind: "hunk" as const, text: line };
      }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return { kind: "add" as const, text: line };
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return { kind: "del" as const, text: line };
      }
      return { kind: "ctx" as const, text: line };
    });
  }

  // Case 2: old_string / new_string or TargetContent / ReplacementContent
  const oldStr =
    typeof args.old_string === "string"
      ? args.old_string
      : typeof args.TargetContent === "string"
        ? args.TargetContent
        : typeof args.Target === "string"
          ? args.Target
          : typeof args.old_str === "string"
            ? args.old_str
            : null;
  const newStr =
    typeof args.new_string === "string"
      ? args.new_string
      : typeof args.ReplacementContent === "string"
        ? args.ReplacementContent
        : typeof args.Replacement === "string"
          ? args.Replacement
          : typeof args.new_str === "string"
            ? args.new_str
            : null;

  if (oldStr !== null || newStr !== null) {
    const result: DiffLine[] = [];
    if (oldStr) {
      for (const l of oldStr.split("\n").slice(0, 100)) {
        result.push({ kind: "del", text: `- ${l}` });
      }
    }
    if (newStr) {
      for (const l of newStr.split("\n").slice(0, 100)) {
        result.push({ kind: "add", text: `+ ${l}` });
      }
    }
    if (result.length > 0) return result;
  }

  return null;
}

export interface ParsedSubagentDisplay {
  title: string;
  role: string;
  badges: Array<{ label: string; tone: "ok" | "warn" | "err" | "neutral" }>;
  preview: string;
}

/**
 * Clean real-world subagent summaries:
 * - Codex guardian JSON: {"risk_level":"low","outcome":"allow","rationale":"..."}
 * - Antigravity boilerplate: "Created At: ...\nCreated the following subagent:\n{...}"
 */
export function parseSubagentSummary(
  ev: SubagentRefEvent,
  childEntry?: ManifestEntry,
): ParsedSubagentDisplay {
  const role = ev.role || childEntry?.lineage?.role || "subagent";
  const badges: ParsedSubagentDisplay["badges"] = [];

  const fallbackFilename = ev.child_path
    ? ev.child_path.split("/").pop()?.replace(/\.jsonl$/, "") ?? ev.child_id
    : ev.child_id;

  const baseTitle = childEntry?.title
    ? formatSessionTitle(childEntry)
    : ev.prompt_brief
      ? ev.prompt_brief.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim().slice(0, 120)
      : fallbackFilename;

  const rawSummary = (ev.summary ?? "").trim();

  // Codex guardian JSON summary
  if (rawSummary.startsWith("{") && rawSummary.endsWith("}")) {
    try {
      const parsed = JSON.parse(rawSummary) as Record<string, unknown>;
      const outcome =
        typeof parsed.outcome === "string" ? parsed.outcome : undefined;
      const risk =
        typeof parsed.risk_level === "string" ? parsed.risk_level : undefined;
      const rationale =
        typeof parsed.rationale === "string"
          ? parsed.rationale
          : typeof parsed.summary === "string"
            ? parsed.summary
            : "";

      if (outcome) {
        const tone =
          outcome === "allow"
            ? "ok"
            : outcome === "deny" || outcome === "block"
              ? "err"
              : "warn";
        badges.push({ label: outcome, tone });
      }
      if (risk) {
        const tone =
          risk === "low" ? "ok" : risk === "high" ? "err" : "warn";
        badges.push({ label: `${risk} risk`, tone });
      }

      if (rationale || badges.length > 0) {
        return {
          title: baseTitle,
          role,
          badges,
          preview: rationale || ev.prompt_brief || "",
        };
      }
    } catch {
      // fall through to normal handling
    }
  }

  // Antigravity subagent creation boilerplate
  if (
    /^Created At:/i.test(rawSummary) &&
    rawSummary.includes("Created the following subagent:")
  ) {
    const cleanBrief = (ev.prompt_brief ?? "")
      .replace(/^#+\s*/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    const childSummary = (childEntry?.summary ?? "").trim();
    return {
      title: baseTitle,
      role,
      badges,
      preview: childSummary || cleanBrief,
    };
  }

  const preview = (rawSummary || ev.prompt_brief || "")
    .replace(/\s+/g, " ")
    .trim();

  return {
    title: baseTitle,
    role,
    badges,
    preview,
  };
}

export function highlightQueryParts(
  text: string,
  query: string,
): Array<{ text: string; match: boolean }> {
  const q = query.trim();
  if (!q) return [{ text, match: false }];
  const tokens = q
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return [{ text, match: false }];

  const escaped = tokens
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const re = new RegExp(`(${escaped})`, "gi");
  const segments = text.split(re);
  const lowerSet = new Set(tokens.map((t) => t.toLowerCase()));

  return segments
    .filter((s) => s.length > 0)
    .map((segment) => ({
      text: segment,
      match: lowerSet.has(segment.toLowerCase()),
    }));
}
