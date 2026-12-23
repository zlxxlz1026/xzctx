import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  parseCanonicalJsonl,
  type CanonicalSession,
  type ManifestEntry,
} from "@xzctx/contract";
import { readManifest, resolveManifestEntryById } from "./manifest.js";
import { loadStarMap } from "./stars.js";

export interface FindOptions {
  query?: string;
  agent?: string;
  project?: string;
  device?: string;
  since?: string;
  includeSubagents?: boolean;
  starred?: boolean;
  sort?: "recent" | "turns";
  limit?: number;
}

export interface SearchHit {
  entry: ManifestEntry;
  abs_path: string;
  score: number;
  snippets: string[];
  starred: boolean;
  starred_at?: string;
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

function extractReadableSnippet(jsonlLine: string, terms: string[]): string {
  try {
    const obj = JSON.parse(jsonlLine) as Record<string, unknown>;
    const raw =
      typeof obj.text === "string"
        ? obj.text
        : typeof obj.title === "string"
          ? obj.title
          : typeof obj.summary === "string"
            ? obj.summary
            : typeof obj.target === "string"
              ? `${String(obj.name ?? "tool")}: ${obj.target}`
              : jsonlLine;
    const flat = raw.replace(/\s+/g, " ").trim();
    const lower = flat.toLowerCase();
    const firstTerm = terms.find((t) => lower.includes(t));
    if (firstTerm) {
      const idx = lower.indexOf(firstTerm);
      const start = Math.max(0, idx - 50);
      const end = Math.min(flat.length, idx + 110);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < flat.length ? "…" : "";
      return `[${String(obj.type ?? "event")}] ${prefix}${flat.slice(start, end)}${suffix}`;
    }
    return `[${String(obj.type ?? "event")}] ${flat.slice(0, 140)}`;
  } catch {
    return jsonlLine.slice(0, 140);
  }
}

function searchWithRipgrep(
  files: string[],
  terms: string[],
): Map<string, { count: number; snippets: string[] }> {
  const result = new Map<string, { count: number; snippets: string[] }>();
  if (files.length === 0 || terms.length === 0) return result;

  // Use primary term with rg for instant candidate narrowing, then verify all terms in JS
  const primary = terms[0]!;
  let stdout = "";
  try {
    stdout = execFileSync(
      "rg",
      ["--json", "--ignore-case", "--fixed-strings", primary, ...files],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
  } catch (err) {
    // rg exits 1 when no matches found
    const e = err as { status?: number; stdout?: string };
    if (e.status === 1) return result;
    stdout = e.stdout ?? "";
  }

  const hitsByFile = new Map<string, string[]>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const msg = JSON.parse(line) as {
        type?: string;
        data?: { path?: { text?: string }; lines?: { text?: string } };
      };
      if (msg.type === "match" && msg.data?.path?.text && msg.data?.lines?.text) {
        const fp = path.resolve(msg.data.path.text);
        const list = hitsByFile.get(fp) ?? [];
        list.push(msg.data.lines.text);
        hitsByFile.set(fp, list);
      }
    } catch {
      // ignore
    }
  }

  for (const [fp, matchedLines] of hitsByFile) {
    if (terms.length > 1) {
      const fullLower = fs.readFileSync(fp, "utf8").toLowerCase();
      if (!terms.every((t) => fullLower.includes(t))) continue;
    }
    result.set(fp, {
      count: matchedLines.length,
      snippets: matchedLines
        .slice(0, 3)
        .map((l) => extractReadableSnippet(l, terms)),
    });
  }
  return result;
}

async function searchStreamingNative(
  files: string[],
  terms: string[],
): Promise<Map<string, { count: number; snippets: string[] }>> {
  const result = new Map<string, { count: number; snippets: string[] }>();
  for (const fp of files) {
    if (!fs.existsSync(fp)) continue;
    const seenTerms = new Set<string>();
    let count = 0;
    const snippets: string[] = [];

    const stream = fs.createReadStream(fp, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const lower = line.toLowerCase();
        let lineMatched = false;
        for (const t of terms) {
          if (lower.includes(t)) {
            seenTerms.add(t);
            lineMatched = true;
          }
        }
        if (lineMatched) {
          count += 1;
          if (snippets.length < 3) {
            snippets.push(extractReadableSnippet(line, terms));
          }
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    if (seenTerms.size === terms.length && count > 0) {
      result.set(fp, { count, snippets });
    }
  }
  return result;
}

export async function findSessions(
  vaultDir: string,
  opts: FindOptions = {},
): Promise<SearchHit[]> {
  const manifest = readManifest(vaultDir, true);
  const starMap = loadStarMap(vaultDir);
  const agentSet = opts.agent
    ? new Set(
        opts.agent
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      )
    : undefined;
  const projectSub = opts.project?.trim().toLowerCase();
  const deviceSub = opts.device?.trim().toLowerCase();
  const sinceIso = opts.since ? new Date(opts.since).toISOString() : undefined;

  const candidates = manifest.filter((e) => {
    if (!opts.includeSubagents && e.lineage?.relation === "spawn") return false;
    if (opts.starred && !starMap.has(e.id)) return false;
    if (agentSet && !agentSet.has(e.agent.toLowerCase())) return false;
    if (projectSub && !e.project_id.toLowerCase().includes(projectSub)) return false;
    if (deviceSub && !e.device.toLowerCase().includes(deviceSub)) return false;
    if (sinceIso && e.updated_at < sinceIso) return false;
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
    return ordered.slice(0, limit).map((entry) => {
      const star = starMap.get(entry.id);
      return {
        entry,
        abs_path: path.join(vaultDir, entry.rel_path),
        score: 1,
        snippets: [],
        starred: Boolean(star),
        ...(star ? { starred_at: star.starred_at } : {}),
      };
    });
  }

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const candidateFiles = candidates.map((e) => path.join(vaultDir, e.rel_path));
  const contentHits = hasRipgrep()
    ? searchWithRipgrep(candidateFiles, terms)
    : await searchStreamingNative(candidateFiles, terms);

  const hits: SearchHit[] = [];
  for (const entry of candidates) {
    const absPath = path.join(vaultDir, entry.rel_path);
    const metaHaystack = [
      entry.id,
      entry.native_id,
      entry.title ?? "",
      entry.summary ?? "",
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
    const contentHit = contentHits.get(absPath);

    if (!metaAllMatch && !contentHit) continue;

    const score =
      (metaAllMatch ? 10 : 0) +
      titleBoost +
      Math.min(20, contentHit?.count ?? 0);

    const star = starMap.get(entry.id);
    hits.push({
      entry,
      abs_path: absPath,
      score,
      snippets: contentHit?.snippets ?? [],
      starred: Boolean(star),
      ...(star ? { starred_at: star.starred_at } : {}),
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
