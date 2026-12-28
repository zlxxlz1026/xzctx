import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_GIT_MAX_BUFFER = 64 * 1024 * 1024;
let tempBlobCounter = 0;

export interface GitCommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export function tryGitRaw(cwd: string, args: string[]): GitCommandResult {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: DEFAULT_GIT_MAX_BUFFER,
  });
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  if (res.error) {
    return {
      ok: false,
      status: res.status,
      stdout,
      stderr,
      error: res.error,
    };
  }
  if (res.signal) {
    return {
      ok: false,
      status: res.status,
      stdout,
      stderr,
      error: new Error(`git ${args[0] ?? ""} terminated by signal ${res.signal}`),
    };
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout,
    stderr,
  };
}

export function tryGit(
  cwd: string,
  args: string[],
): { ok: boolean; stdout: string; stderr: string } {
  const res = tryGitRaw(cwd, args);
  return {
    ok: res.ok,
    stdout: res.stdout.trim(),
    stderr: (res.stderr || res.error?.message || "").trim(),
  };
}

export function execGitRaw(cwd: string, args: string[]): string {
  const res = tryGitRaw(cwd, args);
  if (!res.ok) {
    const detail = res.error?.message || res.stderr.trim() || `exit code ${res.status}`;
    throw new Error(`git ${args[0] ?? ""} failed: ${detail}`);
  }
  return res.stdout;
}

export function execGit(cwd: string, args: string[]): string {
  return execGitRaw(cwd, args).trim();
}

/**
 * Stream a Git blob (`cat-file blob <objectSpec>`) directly to an OS file descriptor
 * (owner-only temp file) with NO Node child_process maxBuffer limit, then pass the
 * temp path to `fn` and unconditionally unlink it afterward.
 *
 * Strictly throws on any Git or I/O failure — never treats read errors as "missing".
 */
export function withGitBlobFile<T>(
  cwd: string,
  objectSpec: string,
  fn: (tmpFilePath: string) => T,
): T {
  const tmpFilePath = path.join(
    os.tmpdir(),
    `xzctx-git-blob-${process.pid}-${Date.now()}-${tempBlobCounter++}-${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpFilePath, "wx", 0o600);
    const res = spawnSync("git", ["cat-file", "blob", objectSpec], {
      cwd,
      stdio: ["ignore", fd, "pipe"],
      maxBuffer: 4 * 1024 * 1024,
    });
    fs.closeSync(fd);
    fd = undefined;

    if (res.error) {
      throw new Error(
        `Failed to read Git object "${objectSpec}": ${res.error.message}`,
      );
    }
    if (res.signal) {
      throw new Error(
        `Failed to read Git object "${objectSpec}": git terminated by signal ${res.signal}`,
      );
    }
    if (res.status !== 0) {
      const stderr = Buffer.isBuffer(res.stderr)
        ? res.stderr.toString("utf8").trim()
        : String(res.stderr ?? "").trim();
      throw new Error(
        `Failed to read Git object "${objectSpec}": ${stderr || `git exited with code ${res.status}`}`,
      );
    }

    return fn(tmpFilePath);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
    try {
      if (fs.existsSync(tmpFilePath)) {
        fs.unlinkSync(tmpFilePath);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

export function readGitBlobStreaming(cwd: string, objectSpec: string): string {
  return withGitBlobFile(cwd, objectSpec, (tmpPath) =>
    fs.readFileSync(tmpPath, "utf8"),
  );
}

/**
 * Parse NUL-delimited Git `-z` path lists without trimming or unquoting.
 */
export function parseNulPaths(raw: string): string[] {
  if (!raw) return [];
  return raw.split("\0").filter((p) => p.length > 0);
}

export interface PorcelainEntry {
  xy: string;
  path: string;
  origPath?: string;
}

/**
 * Parse `git status --porcelain -z` output accurately, including non-ASCII paths,
 * spaces, leading spaces in the X status column, and renames/copies.
 */
export function parsePorcelainZEntries(raw: string): PorcelainEntry[] {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const out: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const xy = tok.slice(0, 2);
    const filePath = tok.slice(3);
    if (xy.includes("R") || xy.includes("C")) {
      const origPath = tokens[i + 1];
      i += 1;
      out.push({ xy, path: filePath, ...(origPath ? { origPath } : {}) });
    } else {
      out.push({ xy, path: filePath });
    }
  }
  return out;
}

export interface UnmergedStageBlobs {
  stage1?: string;
  stage2?: string;
  stage3?: string;
}

/**
 * List all unmerged index paths and their present stage blob SHAs (`1`=base, `2`=ours, `3`=theirs)
 * using `git ls-files -u -z` so non-ASCII paths are unquoted and absent stages are strictly
 * distinguished from object read failures.
 */
export function listUnmergedEntries(
  vaultDir: string,
): Map<string, UnmergedStageBlobs> {
  const raw = execGitRaw(vaultDir, ["ls-files", "-u", "-z"]);
  const map = new Map<string, UnmergedStageBlobs>();
  for (const entry of parseNulPaths(raw)) {
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const header = entry.slice(0, tabIdx);
    const relPath = entry.slice(tabIdx + 1);
    const parts = header.trim().split(/\s+/);
    if (parts.length < 3 || !relPath) continue;
    const sha = parts[1]!;
    const stage = parts[2]!;
    const cur = map.get(relPath) ?? {};
    if (stage === "1") cur.stage1 = sha;
    else if (stage === "2") cur.stage2 = sha;
    else if (stage === "3") cur.stage3 = sha;
    map.set(relPath, cur);
  }
  return map;
}

export function isAuditTargetPath(relPath: string): boolean {
  if (relPath === "vault.json" || relPath === "annotations.jsonl") return true;
  if (relPath.startsWith(".local/")) return true;
  return relPath.startsWith("sessions/") && relPath.endsWith(".jsonl");
}

export function listTrackedLocalPaths(vaultDir: string): string[] {
  if (!tryGitRaw(vaultDir, ["rev-parse", "--git-dir"]).ok) {
    return [];
  }
  const raw = execGitRaw(vaultDir, ["ls-files", "-z", "--", ".local"]);
  return parseNulPaths(raw).filter((p) => p.startsWith(".local/"));
}

export function listStagedAuditPaths(vaultDir: string): string[] {
  if (!tryGitRaw(vaultDir, ["rev-parse", "--git-dir"]).ok) {
    return [];
  }
  const raw = execGitRaw(vaultDir, [
    "diff",
    "--cached",
    "--name-only",
    "--diff-filter=ACMR",
    "-z",
    "--",
    "sessions",
    "annotations.jsonl",
    "vault.json",
    ".local",
  ]);
  return parseNulPaths(raw).filter(isAuditTargetPath);
}

export interface PendingAuditBlob {
  commitSha: string;
  relPath: string;
  blobSha: string;
}

function parseRawDiffTreeZBlobs(
  raw: string,
  commitSha: string,
): PendingAuditBlob[] {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const out: PendingAuditBlob[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const metaTok = tokens[i]!;
    const relPath = tokens[i + 1]!;
    if (!metaTok || !relPath) continue;
    if (!isAuditTargetPath(relPath)) continue;
    const parts = metaTok.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const newSha = parts[parts.length - 2]!;
    if (!/^[0-9a-f]{40,64}$/i.test(newSha) || /^0+$/.test(newSha)) {
      continue;
    }
    out.push({ commitSha, relPath, blobSha: newSha });
  }
  return out;
}

/**
 * Enumerate every newly introduced/modified blob across ALL pending commits
 * (`origin/<branch>..HEAD`, or all commits on `<branch>` when no upstream branch exists).
 * Uses `--no-renames` + `-z` + `--raw` so non-ASCII paths are never quoted and every
 * historical commit version is covered before `git push`.
 */
export function listPendingPushAuditBlobs(
  vaultDir: string,
  branch: string,
  hasUpstreamBranch: boolean,
): PendingAuditBlob[] {
  const revRange = hasUpstreamBranch ? `origin/${branch}..HEAD` : "HEAD";
  const revOut = execGitRaw(vaultDir, ["rev-list", "--reverse", revRange]);
  const commits = revOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const result: PendingAuditBlob[] = [];

  for (const commitSha of commits) {
    const parentLine = execGit(vaultDir, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      commitSha,
    ]);
    const parentCount = Math.max(0, parentLine.split(/\s+/).length - 1);

    const diffArgs =
      parentCount <= 1
        ? [
            "diff-tree",
            "--root",
            "--no-renames",
            "--no-commit-id",
            "-r",
            "-z",
            "--raw",
            "--diff-filter=ACMR",
            commitSha,
            "--",
            "sessions",
            "annotations.jsonl",
            "vault.json",
            ".local",
          ]
        : [
            "diff-tree",
            "--cc",
            "--no-renames",
            "--no-commit-id",
            "-r",
            "-z",
            "--raw",
            commitSha,
            "--",
            "sessions",
            "annotations.jsonl",
            "vault.json",
            ".local",
          ];

    const raw = execGitRaw(vaultDir, diffArgs);
    for (const item of parseRawDiffTreeZBlobs(raw, commitSha)) {
      const key = `${item.relPath}\0${item.blobSha}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(item);
    }
  }

  return result;
}
