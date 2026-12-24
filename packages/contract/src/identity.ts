import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SessionMeta } from "./schema.js";

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computeSessionId(
  agent: string,
  nativeId: string,
  localScope?: { device: string; createdAt?: string },
): string {
  const key = localScope
    ? `${agent}:${localScope.device}:${nativeId}:${localScope.createdAt ?? ""}`
    : `${agent}:${nativeId}`;
  return `ses_${sha256Hex(key).slice(0, 12)}`;
}

export function computeEventId(params: {
  nativeId: string;
  nativeEventId?: string;
  subIndex?: number;
  /** Occurrence index for identical no-ID events (preferred over global seq for insertion stability). */
  occurrence?: number;
  seq: number;
  ts?: string;
  type: string;
  textHint?: string;
}): string {
  const key = params.nativeEventId
    ? `${params.nativeId}:${params.nativeEventId}:${params.type}:${params.subIndex ?? 0}`
    : params.occurrence !== undefined
      ? `${params.nativeId}:noid:${params.type}:${params.ts ?? ""}:${(params.textHint ?? "").slice(0, 200)}:${params.occurrence}`
      : `${params.nativeId}:${params.seq}:${params.type}:${(params.textHint ?? "").slice(0, 200)}`;
  return `e_${sha256Hex(key).slice(0, 12)}`;
}

export function normalizeGitRemoteUrl(rawUrl: string): string {
  let u = rawUrl.trim();
  // Remove trailing .git and trailing slashes
  u = u.replace(/\/+$/, "").replace(/\.git$/i, "");

  // Handle SCP-like syntax: git@github.com:org/repo or user:pass@host:org/repo
  const scpMatch = u.match(/^(?:[^/@]+@)?([^:/@]+):(.+)$/);
  if (scpMatch && !u.includes("://")) {
    const host = scpMatch[1]!.toLowerCase();
    const repoPath = scpMatch[2]!.replace(/^\/+/, "");
    return `${host}/${repoPath}`.toLowerCase();
  }

  // Handle URL syntax: https://user:pass@github.com:443/org/repo or ssh://git@host:22/org/repo
  try {
    const parsed = new URL(u);
    const host = parsed.hostname.toLowerCase();
    const repoPath = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    return `${host}/${repoPath}`.toLowerCase();
  } catch {
    // Never leak embedded credentials in fallback path
    const stripped = u
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^/@\s]+@/, "");
    return stripped.toLowerCase().replace(/[^a-z0-9._/-]+/g, "-");
  }
}

export interface ProjectResolution {
  project_id: string;
  cwd_rel?: string;
  git_branch?: string;
  git_commit?: string;
  repo_root?: string;
}

const gitResolutionCache = new Map<string, ProjectResolution | null>();

function runGit(cwd: string, args: string[]): string | undefined {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function slugifySegment(input: string, maxLen = 40): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "unnamed").slice(0, maxLen);
}

/**
 * Unicode-friendly filename slug for session titles (preserves CJK + Latin + digits).
 * Strips filesystem-unsafe characters and markdown noise while staying well under OS limits.
 */
export function slugifyTitle(title: string | undefined, maxChars = 36): string {
  if (!title) return "";
  const cleaned = title
    .normalize("NFKC")
    .replace(/[\r\n\t]+/g, " ")
    // Strip path/shell/markdown unsafe characters while keeping Unicode letters/numbers (including CJK)
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars
    .slice(0, maxChars)
    .join("")
    .replace(/-+$/g, "");
}

export interface ResolveProjectOptions {
  /**
   * When true, also queries the live `git HEAD` branch and commit SHA on disk.
   * Defaults to false so historical sessions without native Git metadata are not
   * retroactively stamped with today's branch/commit.
   */
  includeLiveHead?: boolean;
}

/**
 * Three-tier project identity resolver:
 * L1: normalized Git origin remote URL (e.g. "github.com/you/xzcode")
 * L2: Git root commit SHA when no remote exists (e.g. "local/xzcode--9f3a1c2d")
 * L3: untracked local directory scoped by device (e.g. "untracked/mbp-work/scratch")
 */
export function resolveProjectIdentity(
  cwdAbs: string | undefined,
  deviceId: string,
  opts: ResolveProjectOptions = {},
): ProjectResolution {
  if (!cwdAbs || !cwdAbs.trim()) {
    return { project_id: `untracked/${slugifySegment(deviceId)}/unknown` };
  }

  const normalizedCwd = path.resolve(cwdAbs);
  const includeLiveHead = Boolean(opts.includeLiveHead);
  const cacheKey = `${deviceId}::${includeLiveHead ? "live" : "hist"}::${normalizedCwd}`;
  const cached = gitResolutionCache.get(cacheKey);
  if (cached) return cached;

  const baseName = slugifySegment(path.basename(normalizedCwd) || "root");

  if (fs.existsSync(normalizedCwd)) {
    const repoRoot = runGit(normalizedCwd, ["rev-parse", "--show-toplevel"]);
    if (repoRoot) {
      const remote = runGit(repoRoot, ["remote", "get-url", "origin"]);
      const branch = includeLiveHead
        ? runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
        : undefined;
      const commit = includeLiveHead
        ? runGit(repoRoot, ["rev-parse", "--short=8", "HEAD"])
        : undefined;
      const rel = path.relative(repoRoot, normalizedCwd).split(path.sep).join("/");
      const cwdRel = rel && rel !== "." ? rel : undefined;

      let projectId: string;
      if (remote) {
        projectId = normalizeGitRemoteUrl(remote);
      } else {
        const rootCommit = runGit(repoRoot, [
          "rev-list",
          "--max-parents=0",
          "HEAD",
        ])?.split(/\r?\n/)[0];
        const repoBase = slugifySegment(path.basename(repoRoot));
        const suffix = rootCommit
          ? rootCommit.slice(0, 8)
          : sha256Hex(`${deviceId}:${repoRoot}`).slice(0, 8);
        projectId = `local/${repoBase}--${suffix}`;
      }

      const result: ProjectResolution = {
        project_id: projectId,
        cwd_rel: cwdRel,
        ...(branch ? { git_branch: branch } : {}),
        ...(commit ? { git_commit: commit } : {}),
        repo_root: repoRoot,
      };
      gitResolutionCache.set(cacheKey, result);
      return result;
    }
  }

  const fallback: ProjectResolution = {
    project_id: `untracked/${slugifySegment(deviceId)}/${baseName}`,
  };
  gitResolutionCache.set(cacheKey, fallback);
  return fallback;
}

export function clearProjectResolutionCache(): void {
  gitResolutionCache.clear();
}

function formatUtcFilePrefix(isoTimestamp: string): { month: string; stamp: string } {
  const d = new Date(isoTimestamp);
  const valid = Number.isNaN(d.getTime()) ? new Date(0) : d;
  const yyyy = String(valid.getUTCFullYear()).padStart(4, "0");
  const mm = String(valid.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(valid.getUTCDate()).padStart(2, "0");
  const hh = String(valid.getUTCHours()).padStart(2, "0");
  const mi = String(valid.getUTCMinutes()).padStart(2, "0");
  return {
    month: `${yyyy}-${mm}`,
    stamp: `${yyyy}${mm}${dd}-${hh}${mi}`,
  };
}

export function shortSessionHash(canonicalId: string): string {
  return canonicalId.replace(/^ses_/, "").slice(0, 8);
}

/**
 * Physical vault path contract:
 * - Main session:     sessions/<agent>/<YYYY-MM>/<YYYYMMDD-HHmm>[__<title-slug>]__<id8>.jsonl
 * - Linked subagent:  <parentDir>/<parentStem>.subagents/sub[__<role-or-title>]__<id8>.jsonl
 * - Orphan subagent:  sessions/<agent>/<YYYY-MM>/<YYYYMMDD-HHmm>__sub[__<title-slug>]__<id8>.jsonl
 */
export function buildSessionRelPath(
  meta: Pick<SessionMeta, "id" | "agent" | "created_at" | "lineage" | "title">,
  parentRelPath?: string,
): string {
  const id8 = shortSessionHash(meta.id);

  if (meta.lineage?.relation === "spawn" && parentRelPath) {
    const parentPosix = parentRelPath.split(path.sep).join("/");
    const parentDir = path.posix.dirname(parentPosix);
    const parentStem = path.posix.basename(parentPosix, ".jsonl");
    const labelRaw = meta.lineage.role ?? meta.title;
    const labelSlug = slugifyTitle(labelRaw, 24);
    const labelPart = labelSlug ? `__${labelSlug}` : "";
    return `${parentDir}/${parentStem}.subagents/sub${labelPart}__${id8}.jsonl`;
  }

  const agentDir = slugifySegment(meta.agent);
  const { month, stamp } = formatUtcFilePrefix(meta.created_at);
  const subTag = meta.lineage?.relation === "spawn" ? "__sub" : "";
  const titleSlug = slugifyTitle(meta.title, 36);
  const titlePart = titleSlug ? `__${titleSlug}` : "";
  return `sessions/${agentDir}/${month}/${stamp}${subTag}${titlePart}__${id8}.jsonl`;
}

export function computeRelativeChildPath(
  parentRelPath: string,
  childRelPath: string,
): string {
  const parentDir = path.posix.dirname(parentRelPath.split(path.sep).join("/"));
  const childPosix = childRelPath.split(path.sep).join("/");
  const rel = path.posix.relative(parentDir, childPosix);
  return rel.startsWith(".") ? rel : `./${rel}`;
}
