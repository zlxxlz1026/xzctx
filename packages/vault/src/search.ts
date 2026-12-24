import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  normalizeTags,
  parseCanonicalJsonl,
  type CanonicalSession,
  type ManifestEntry,
} from "@xzctx/contract";
import {
  applyAnnotationToEntry,
  loadAnnotationMap,
  mergeEffectiveTags,
} from "./annotations.js";
import { getSessionsDir } from "./config.js";
import { readManifest, resolveManifestEntryById } from "./manifest.js";
import { loadStarMap } from "./stars.js";

export interface FindOptions {
  query?: string;
  agent?: string;
  project?: string;
  device?: string;
  tag?: string;
  since?: string;
  includeSubagents?: boolean;
  starred?: boolean;
  sort?: "recent" | "turns";
  limit?: number;
}

export interface SearchHitMatch {
  turn_index: number;
  eid?: string;
  snippet: string;
}

export interface SearchHit {
  entry: ManifestEntry;
  abs_path: string;
  score: number;
  snippets: string[];
  matches?: SearchHitMatch[];
  starred: boolean;
  starred_at?: string;
  note?: string;
  custom_title?: string;
  original_title?: string;
}

let cachedHasRg: boolean | undefined;
function hasRipgrep(): boolean {
  if (cachedHasRg !== undefined) return cachedHasRg;
  try {
    execFileSync("rg", ["--version"], { stdio: "ignore", timeout: 1000 });
    cachedHasRg = true;
  } catch {
    cachedHasRg = false;
  }
  return cachedHasRg;
}

/**
 * Parse `--since` into an ISO-8601 timestamp.
 * Accepts relative durations (`30m`, `24h`, `7d`, `2w`, `3mo`, with optional leading `-`)
 * as well as standard ISO dates (`2026-12-01` / `2026-12-01T00:00:00Z`).
 */
export function parseSinceToIso(
  raw: string,
  nowMs = Date.now(),
): string {
  const trimmed = raw.trim();
  const relMatch = trimmed.match(/^-?(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks|mo|mon|month|months)$/i);
  if (relMatch) {
    const qty = Number.parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]!.toLowerCase();
    const msPerUnit =
      unit.startsWith("mo") || unit === "mon"
        ? 30 * 24 * 60 * 60 * 1000
        : unit.startsWith("w")
          ? 7 * 24 * 60 * 60 * 1000
          : unit.startsWith("d")
            ? 24 * 60 * 60 * 1000
            : unit.startsWith("h")
              ? 60 * 60 * 1000
              : 60 * 1000;
    return new Date(nowMs - qty * msPerUnit).toISOString();
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid --since value "${raw}". Use an ISO date (e.g. 2026-12-01) or relative duration (e.g. 7d, 24h, 2w).`,
    );
  }
  return parsed.toISOString();
}

function collectStringValues(val: unknown, out: string[], depth = 0): void {
  if (depth > 4) return;
  if (typeof val === "string") {
    if (val) out.push(val);
  } else if (Array.isArray(val)) {
    for (const item of val) collectStringValues(item, out, depth + 1);
  } else if (val && typeof val === "object") {
    for (const v of Object.values(val as Record<string, unknown>)) {
      collectStringValues(v, out, depth + 1);
    }
  }
}

interface ParsedSemanticLine {
  type: string;
  eid?: string;
  searchable: string;
  displayText: string;
}

/**
 * Extract ONLY semantic values from a canonical JSONL line so full-text search
 * never false-matches raw JSON structural keys like `"type"`, `"tool_call"`, or `"assistant"`.
 */
function parseSemanticJsonlLine(jsonlLine: string): ParsedSemanticLine | null {
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(jsonlLine);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = typeof obj.type === "string" ? obj.type : "event";
  const eid = typeof obj.eid === "string" ? obj.eid : undefined;
  const parts: string[] = [];

  if (type === "meta") {
    if (typeof obj.title === "string") parts.push(obj.title);
    if (typeof obj.summary === "string") parts.push(obj.summary);
    if (typeof obj.project_id === "string") parts.push(obj.project_id);
    if (Array.isArray(obj.files_touched)) {
      for (const f of obj.files_touched) {
        if (typeof f === "string") parts.push(f);
      }
    }
    if (Array.isArray(obj.tags)) {
      for (const t of obj.tags) {
        if (typeof t === "string") parts.push(t);
      }
    }
    const joined = parts.join(" ").trim();
    return joined
      ? { type, eid, searchable: joined.toLowerCase(), displayText: joined }
      : null;
  }

  if (typeof obj.text === "string" && obj.text) parts.push(obj.text);
  if (typeof obj.target === "string" && obj.target) parts.push(obj.target);
  if (typeof obj.name === "string" && obj.name) parts.push(obj.name);
  if (typeof obj.role === "string" && obj.role) parts.push(obj.role);
  if (typeof obj.prompt_brief === "string" && obj.prompt_brief) {
    parts.push(obj.prompt_brief);
  }
  if (typeof obj.summary === "string" && obj.summary) parts.push(obj.summary);
  if (obj.args && typeof obj.args === "object") {
    collectStringValues(obj.args, parts);
  }
  if (obj.data && typeof obj.data === "object") {
    collectStringValues(obj.data, parts);
  }
  if (Array.isArray(obj.attachments)) {
    for (const att of obj.attachments) {
      if (att && typeof att === "object") {
        const a = att as Record<string, unknown>;
        if (typeof a.name === "string") parts.push(a.name);
        if (typeof a.path === "string") parts.push(a.path);
      }
    }
  }

  if (parts.length === 0) return null;

  const displayText =
    typeof obj.text === "string" && obj.text.trim()
      ? obj.text
      : typeof obj.summary === "string" && obj.summary.trim()
        ? obj.summary
        : typeof obj.target === "string" && obj.target.trim()
          ? `${String(obj.name ?? "tool")}: ${obj.target}`
          : parts.join(" ");

  return {
    type,
    eid,
    searchable: parts.join("\n").toLowerCase(),
    displayText,
  };
}

function formatSnippet(
  parsed: ParsedSemanticLine,
  terms: string[],
): string {
  const flat = parsed.displayText.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const firstTerm = terms.find((t) => lower.includes(t));
  if (firstTerm) {
    const idx = lower.indexOf(firstTerm);
    const start = Math.max(0, idx - 50);
    const end = Math.min(flat.length, idx + 110);
    const prefix = start > 0 ? "…" : "";
    const suffix = end < flat.length ? "…" : "";
    return `[${parsed.type}] ${prefix}${flat.slice(start, end)}${suffix}`;
  }
  return `[${parsed.type}] ${flat.slice(0, 140)}`;
}

interface ContentMatchResult {
  count: number;
  snippets: string[];
  matches: SearchHitMatch[];
}

/**
 * Use async `rg --files-with-matches` directly over `<vaultDir>/sessions/` (NEVER passing
 * individual file paths on argv, eliminating E2BIG / ARG_MAX and ENOBUFS at any vault size).
 */
async function narrowFilesWithRipgrep(
  sessionsDir: string,
  primaryTerm: string,
): Promise<Set<string> | null> {
  if (!fs.existsSync(sessionsDir)) return new Set();

  return new Promise((resolve) => {
    const matched = new Set<string>();
    const child = spawn(
      "rg",
      [
        "--files-with-matches",
        "--ignore-case",
        "--fixed-strings",
        "--glob",
        "*.jsonl",
        "--",
        primaryTerm,
        sessionsDir,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    let failed = false;
    child.on("error", () => {
      failed = true;
      resolve(null);
    });

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (trimmed) matched.add(path.resolve(trimmed));
    });

    child.on("close", (code) => {
      rl.close();
      if (failed) return;
      // rg exits 0 (matches found) or 1 (no matches found); >= 2 indicates an invocation error
      if (code === 0 || code === 1) {
        resolve(matched);
      } else {
        resolve(null);
      }
    });
  });
}

async function scanSingleFileSemantic(
  fp: string,
  terms: string[],
): Promise<ContentMatchResult | null> {
  if (!fs.existsSync(fp)) return null;
  const seenTerms = new Set<string>();
  let count = 0;
  let currentTurn = 0;
  const snippets: string[] = [];
  const matches: SearchHitMatch[] = [];

  const stream = fs.createReadStream(fp, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      if (!rawLine) continue;
      // Fast pre-check before JSON.parse: if line is not a user turn and contains none of the terms, skip parsing
      const lowerRaw = rawLine.toLowerCase();
      const isUserLine = lowerRaw.includes('"type":"user"');
      let anyRawHit = false;
      for (const t of terms) {
        if (lowerRaw.includes(t)) {
          anyRawHit = true;
          break;
        }
      }
      if (!isUserLine && !anyRawHit) continue;

      const parsed = parseSemanticJsonlLine(rawLine);
      if (!parsed) continue;
      if (parsed.type === "user") currentTurn += 1;
      if (!anyRawHit) continue;

      let lineMatched = false;
      for (const t of terms) {
        if (parsed.searchable.includes(t)) {
          seenTerms.add(t);
          lineMatched = true;
        }
      }
      if (lineMatched) {
        count += 1;
        if (snippets.length < 3) {
          const snip = formatSnippet(parsed, terms);
          snippets.push(snip);
          matches.push({
            turn_index: currentTurn,
            ...(parsed.eid ? { eid: parsed.eid } : {}),
            snippet: snip,
          });
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  if (seenTerms.size === terms.length && count > 0) {
    return { count, snippets, matches };
  }
  return null;
}

async function scanFilesConcurrently(
  files: string[],
  terms: string[],
  concurrency = 16,
): Promise<Map<string, ContentMatchResult>> {
  const result = new Map<string, ContentMatchResult>();
  if (files.length === 0 || terms.length === 0) return result;

  let nextIdx = 0;
  const workerCount = Math.min(concurrency, files.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= files.length) break;
      const fp = files[idx]!;
      const hit = await scanSingleFileSemantic(fp, terms);
      if (hit) result.set(fp, hit);
    }
  });
  await Promise.all(workers);
  return result;
}

async function searchContentFiles(
  vaultDir: string,
  candidateFiles: string[],
  terms: string[],
): Promise<Map<string, ContentMatchResult>> {
  if (candidateFiles.length === 0 || terms.length === 0) {
    return new Map();
  }

  let filesToVerify = candidateFiles;
  if (hasRipgrep()) {
    // Pick the longest (typically rarest) term to narrow candidate files via rg
    const primary = [...terms].sort((a, b) => b.length - a.length)[0]!;
    const rgMatches = await narrowFilesWithRipgrep(
      getSessionsDir(vaultDir),
      primary,
    );
    if (rgMatches !== null) {
      filesToVerify = candidateFiles.filter((fp) =>
        rgMatches.has(path.resolve(fp)),
      );
    }
  }

  return scanFilesConcurrently(filesToVerify, terms);
}

export async function findSessions(
  vaultDir: string,
  opts: FindOptions = {},
): Promise<SearchHit[]> {
  const manifest = readManifest(vaultDir, true);
  const starMap = loadStarMap(vaultDir);
  const annotationMap = loadAnnotationMap(vaultDir);
  const agentSet = opts.agent
    ? new Set(
        opts.agent
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      )
    : undefined;
  const requiredTags = opts.tag
    ? normalizeTags(opts.tag.split(","))
    : [];
  const projectSub = opts.project?.trim().toLowerCase();
  const deviceSub = opts.device?.trim().toLowerCase();
  const sinceIso = opts.since ? parseSinceToIso(opts.since) : undefined;

  const candidates = manifest.filter((e) => {
    if (!opts.includeSubagents && e.lineage?.relation === "spawn") return false;
    if (opts.starred && !starMap.has(e.id)) return false;
    if (agentSet && !agentSet.has(e.agent.toLowerCase())) return false;
    if (projectSub && !e.project_id.toLowerCase().includes(projectSub)) return false;
    if (deviceSub && !e.device.toLowerCase().includes(deviceSub)) return false;
    if (sinceIso && e.updated_at < sinceIso) return false;
    if (requiredTags.length > 0) {
      const effectiveTags = new Set(
        mergeEffectiveTags(e.tags, annotationMap.get(e.id)?.tags),
      );
      if (!requiredTags.every((t) => effectiveTags.has(t))) return false;
    }
    return true;
  });

  const limit = opts.limit ?? 20;
  const query = opts.query?.trim();
  if (!query) {
    const ordered =
      opts.sort === "turns"
        ? [...candidates].sort(
            (a, b) =>
              b.stats.turns - a.stats.turns ||
              b.updated_at.localeCompare(a.updated_at),
          )
        : candidates;
    return ordered.slice(0, limit).map((rawEntry) => {
      const star = starMap.get(rawEntry.id);
      const ann = annotationMap.get(rawEntry.id);
      const entry = applyAnnotationToEntry(rawEntry, ann);
      return {
        entry,
        abs_path: path.join(vaultDir, entry.rel_path),
        score: 1,
        snippets: [],
        starred: Boolean(star),
        ...(star ? { starred_at: star.starred_at } : {}),
        ...(ann?.note ? { note: ann.note } : {}),
        ...(ann?.title ? { custom_title: ann.title } : {}),
        ...(ann?.title && rawEntry.title ? { original_title: rawEntry.title } : {}),
      };
    });
  }

  const terms = Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    ),
  );

  const candidateFiles = candidates.map((e) => path.join(vaultDir, e.rel_path));
  const contentHits = await searchContentFiles(vaultDir, candidateFiles, terms);

  const hits: SearchHit[] = [];
  for (const rawEntry of candidates) {
    const ann = annotationMap.get(rawEntry.id);
    const entry = applyAnnotationToEntry(rawEntry, ann);
    const absPath = path.join(vaultDir, entry.rel_path);
    const metaHaystack = [
      entry.id,
      entry.native_id,
      entry.title ?? "",
      rawEntry.title ?? "",
      entry.summary ?? "",
      ann?.note ?? "",
      entry.project_id,
      ...(entry.files_touched ?? []),
      ...(entry.tags ?? []),
    ]
      .join(" ")
      .toLowerCase();

    const metaAllMatch = terms.every((t) => metaHaystack.includes(t));
    const titleBoost = entry.title
      ? terms.filter((t) => entry.title!.toLowerCase().includes(t)).length * 5
      : 0;
    const tagBoost = entry.tags?.length
      ? terms.filter((t) => entry.tags!.some((tag) => tag.includes(t))).length * 4
      : 0;
    const noteBoost = ann?.note
      ? terms.filter((t) => ann.note!.toLowerCase().includes(t)).length * 3
      : 0;
    const contentHit = contentHits.get(absPath);

    if (!metaAllMatch && !contentHit) continue;

    const score =
      (metaAllMatch ? 10 : 0) +
      titleBoost +
      tagBoost +
      noteBoost +
      Math.min(20, contentHit?.count ?? 0);

    const star = starMap.get(entry.id);
    const extraSnippets: string[] = [];
    if (
      ann?.note &&
      terms.some((t) => ann.note!.toLowerCase().includes(t))
    ) {
      extraSnippets.push(`[note] ${ann.note.replace(/\s+/g, " ").slice(0, 140)}`);
    }

    hits.push({
      entry,
      abs_path: absPath,
      score,
      snippets: [...extraSnippets, ...(contentHit?.snippets ?? [])].slice(0, 3),
      ...(contentHit?.matches ? { matches: contentHit.matches } : {}),
      starred: Boolean(star),
      ...(star ? { starred_at: star.starred_at } : {}),
      ...(ann?.note ? { note: ann.note } : {}),
      ...(ann?.title ? { custom_title: ann.title } : {}),
      ...(ann?.title && rawEntry.title ? { original_title: rawEntry.title } : {}),
    });
  }

  hits.sort((a, b) => {
    if (opts.sort === "turns") {
      if (b.entry.stats.turns !== a.entry.stats.turns) {
        return b.entry.stats.turns - a.entry.stats.turns;
      }
      return b.entry.updated_at.localeCompare(a.entry.updated_at);
    }
    if (opts.sort === "recent") {
      return b.entry.updated_at.localeCompare(a.entry.updated_at);
    }
    if (b.score !== a.score) return b.score - a.score;
    return b.entry.updated_at.localeCompare(a.entry.updated_at);
  });

  return hits.slice(0, limit);
}

export function resolveSessionById(
  vaultDir: string,
  idOrPrefix: string,
): { entry: ManifestEntry; abs_path: string; session: CanonicalSession } {
  const { entry, abs_path } = resolveManifestEntryById(vaultDir, idOrPrefix);
  const session = parseCanonicalJsonl(fs.readFileSync(abs_path, "utf8"));
  return { entry, abs_path, session };
}
