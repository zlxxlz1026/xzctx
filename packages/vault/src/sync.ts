import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  mergeCanonicalJsonl,
  mergeStarsJsonl,
  mergeTombstonesJsonl,
  parseMetaLine,
  serializeCanonicalJsonl,
  serializeStarsJsonl,
  serializeTombstonesJsonl,
} from "@xzctx/contract";
import {
  loadDeviceConfig,
  resolveVaultDir,
  writeFileAtomic,
} from "./config.js";
import { rebuildManifest } from "./manifest.js";
import { loadTombstoneLookup, reconcileTombstones } from "./tombstones.js";

const TRACKED_VAULT_PATHS = [
  "sessions",
  "vault.json",
  ".gitignore",
  "tombstones.jsonl",
  "stars.jsonl",
] as const;

export interface SyncOptions {
  vaultDir?: string;
  noPush?: boolean;
  dryRun?: boolean;
}

export interface SyncResult {
  vault_dir: string;
  committed: boolean;
  commit_message?: string;
  pulled: boolean;
  conflicts_auto_merged: string[];
  pushed: boolean;
  manifest_sessions: number;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? "").trim(),
      stderr: String(e.stderr ?? "").trim(),
    };
  }
}

function hasRemoteOrigin(vaultDir: string): boolean {
  return tryGit(vaultDir, ["remote", "get-url", "origin"]).ok;
}

function getCurrentBranch(vaultDir: string): string {
  const res = tryGit(vaultDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return res.ok && res.stdout && res.stdout !== "HEAD" ? res.stdout : "main";
}

function readGitStage(
  vaultDir: string,
  stage: 1 | 2 | 3,
  rel: string,
): string | null {
  try {
    return execFileSync("git", ["show", `:${stage}:${rel}`], {
      cwd: vaultDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function conflictResolutionPriority(rel: string): number {
  if (rel === "tombstones.jsonl") return 0;
  if (rel === "stars.jsonl") return 1;
  return 2;
}

function autoResolveJsonlConflicts(vaultDir: string): string[] {
  const unmerged = git(vaultDir, ["diff", "--name-only", "--diff-filter=U"])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => conflictResolutionPriority(a) - conflictResolutionPriority(b));

  const resolved: string[] = [];
  for (const rel of unmerged) {
    if (!rel.endsWith(".jsonl")) {
      throw new Error(
        `Non-JSONL Git conflict in "${rel}" requires manual resolution.`,
      );
    }

    if (rel === "tombstones.jsonl") {
      const base = readGitStage(vaultDir, 1, rel) ?? "";
      const ours = readGitStage(vaultDir, 2, rel) ?? "";
      const theirs = readGitStage(vaultDir, 3, rel) ?? "";
      const merged = mergeTombstonesJsonl(ours, theirs, base);
      writeFileAtomic(path.join(vaultDir, rel), serializeTombstonesJsonl(merged));
      git(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    if (rel === "stars.jsonl") {
      const base = readGitStage(vaultDir, 1, rel) ?? "";
      const ours = readGitStage(vaultDir, 2, rel) ?? "";
      const theirs = readGitStage(vaultDir, 3, rel) ?? "";
      const merged = mergeStarsJsonl(ours, theirs, base);
      writeFileAtomic(path.join(vaultDir, rel), serializeStarsJsonl(merged));
      git(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    const ours = readGitStage(vaultDir, 2, rel);
    const theirs = readGitStage(vaultDir, 3, rel);
    if (ours !== null && theirs !== null) {
      const merged = mergeCanonicalJsonl(ours, theirs);
      const tombstones = loadTombstoneLookup(vaultDir);
      if (tombstones.ids.has(merged.meta.id)) {
        const absPath = path.join(vaultDir, rel);
        if (fs.existsSync(absPath)) {
          fs.rmSync(absPath, { force: true });
        }
        git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
        const parentDir = path.dirname(absPath);
        if (parentDir.endsWith(".subagents") && fs.existsSync(parentDir)) {
          try {
            if (fs.readdirSync(parentDir).length === 0) {
              fs.rmdirSync(parentDir);
            }
          } catch {
            // ignore
          }
        }
      } else {
        writeFileAtomic(path.join(vaultDir, rel), serializeCanonicalJsonl(merged));
        git(vaultDir, ["add", "--", rel]);
      }
      resolved.push(rel);
      continue;
    }

    // Modify/delete or delete/delete conflict on a session JSONL file
    const surviving = ours ?? theirs;
    let sessionId: string | undefined;
    if (surviving) {
      const firstLine = surviving.split(/\r?\n/).find((l) => l.trim().length > 0);
      if (firstLine) {
        try {
          sessionId = parseMetaLine(firstLine).id;
        } catch {
          // ignore malformed line
        }
      }
    }

    const tombstones = loadTombstoneLookup(vaultDir);
    if (!surviving || (sessionId && tombstones.ids.has(sessionId))) {
      const absPath = path.join(vaultDir, rel);
      if (fs.existsSync(absPath)) {
        fs.rmSync(absPath, { force: true });
      }
      git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
      const parentDir = path.dirname(absPath);
      if (parentDir.endsWith(".subagents") && fs.existsSync(parentDir)) {
        try {
          if (fs.readdirSync(parentDir).length === 0) {
            fs.rmdirSync(parentDir);
          }
        } catch {
          // ignore
        }
      }
    } else {
      writeFileAtomic(path.join(vaultDir, rel), surviving);
      git(vaultDir, ["add", "--", rel]);
    }
    resolved.push(rel);
  }
  return resolved;
}

export function syncVault(opts: SyncOptions = {}): SyncResult {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  if (!fs.existsSync(path.join(vaultDir, ".git"))) {
    throw new Error(
      `Vault at ${vaultDir} is not a Git repository. Run "xzctx init" first.`,
    );
  }

  const deviceCfg = loadDeviceConfig(vaultDir);
  const statusOut = git(vaultDir, [
    "status",
    "--porcelain",
    "--",
    ...TRACKED_VAULT_PATHS,
  ]);
  const dirtyLines = statusOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  let committed = false;
  let commitMessage: string | undefined;
  let pulled = false;
  let pushed = false;
  const conflictsMerged: string[] = [];

  if (dirtyLines.length > 0 && !opts.dryRun) {
    const added = dirtyLines.filter((l) => l.startsWith("??") || l.startsWith("A")).length;
    const deleted = dirtyLines.filter((l) => l.startsWith("D")).length;
    const modified = dirtyLines.length - added - deleted;
    const delPart = deleted > 0 ? ` -${deleted}` : "";
    commitMessage = `sync(${deviceCfg.device_id}): +${added} ~${modified}${delPart} files`;

    const toStage = TRACKED_VAULT_PATHS.filter(
      (p) =>
        fs.existsSync(path.join(vaultDir, p)) ||
        tryGit(vaultDir, ["ls-files", "--error-unmatch", "--", p]).ok,
    );
    if (toStage.length > 0) {
      git(vaultDir, ["add", "-A", "--", ...toStage]);
    }
    const stagedCheck = tryGit(vaultDir, ["diff", "--cached", "--quiet"]);
    if (!stagedCheck.ok) {
      git(vaultDir, ["commit", "-m", commitMessage]);
      committed = true;
    }
  }

  if (hasRemoteOrigin(vaultDir) && !opts.dryRun) {
    const branch = getCurrentBranch(vaultDir);
    const fetchRes = tryGit(vaultDir, ["fetch", "origin", branch]);
    const hasUpstreamBranch =
      fetchRes.ok &&
      tryGit(vaultDir, ["rev-parse", "--verify", `origin/${branch}`]).ok;

    if (hasUpstreamBranch) {
      const mergeRes = tryGit(vaultDir, [
        "merge",
        "--no-edit",
        `origin/${branch}`,
      ]);
      if (!mergeRes.ok) {
        const autoMerged = autoResolveJsonlConflicts(vaultDir);
        conflictsMerged.push(...autoMerged);
        const rec = reconcileTombstones(vaultDir);
        for (const rel of rec.removed_paths) {
          git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
        }
        if (rec.removed_stars > 0 && fs.existsSync(path.join(vaultDir, "stars.jsonl"))) {
          git(vaultDir, ["add", "--", "stars.jsonl"]);
        }
        git(vaultDir, [
          "commit",
          "-m",
          `sync(${deviceCfg.device_id}): semantic merge ${autoMerged.length} jsonl session(s)`,
        ]);
      } else {
        const rec = reconcileTombstones(vaultDir);
        if (rec.removed_paths.length > 0 || rec.removed_stars > 0) {
          for (const rel of rec.removed_paths) {
            git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }
          if (rec.removed_stars > 0 && fs.existsSync(path.join(vaultDir, "stars.jsonl"))) {
            git(vaultDir, ["add", "--", "stars.jsonl"]);
          }
          const stagedRec = tryGit(vaultDir, ["diff", "--cached", "--quiet"]);
          if (!stagedRec.ok) {
            git(vaultDir, [
              "commit",
              "-m",
              `sync(${deviceCfg.device_id}): reconcile ${rec.removed_paths.length} tombstoned session(s)`,
            ]);
          }
        }
      }
      pulled = true;
    }

    if (!opts.noPush) {
      const hasCommits = tryGit(vaultDir, ["rev-parse", "--verify", "HEAD"]).ok;
      if (hasCommits) {
        git(vaultDir, ["push", "-u", "origin", branch]);
        pushed = true;
      }
    }
  }

  const manifestEntries = opts.dryRun ? [] : rebuildManifest(vaultDir);
  return {
    vault_dir: vaultDir,
    committed,
    commit_message: commitMessage,
    pulled,
    conflicts_auto_merged: conflictsMerged,
    pushed,
    manifest_sessions: manifestEntries.length,
  };
}
