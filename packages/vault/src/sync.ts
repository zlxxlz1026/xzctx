import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  CONTRACT_VERSION,
  VaultConfigSchema,
  mergeAnnotationsJsonl,
  mergeCanonicalJsonl,
  mergeStarsJsonl,
  mergeTombstonesJsonl,
  parseMetaLine,
  serializeAnnotationsJsonl,
  serializeCanonicalJsonl,
  serializeStarsJsonl,
  serializeTombstonesJsonl,
  type VaultConfig,
} from "@xzctx/contract";
import { auditVault } from "./audit.js";
import {
  loadDeviceConfig,
  resolveVaultDir,
  writeFileAtomic,
} from "./config.js";
import { withVaultLockSync } from "./lock.js";
import {
  deduplicateVaultSessionFiles,
  rebuildManifest,
} from "./manifest.js";
import { loadTombstoneLookup, reconcileTombstones } from "./tombstones.js";

const TRACKED_VAULT_PATHS = [
  "sessions",
  "vault.json",
  ".gitignore",
  "tombstones.jsonl",
  "stars.jsonl",
  "annotations.jsonl",
] as const;

export interface SyncOptions {
  vaultDir?: string;
  noPush?: boolean;
  dryRun?: boolean;
  /** Skip pre-push secret audit guard (escape hatch when false positives occur). */
  forcePushSecrets?: boolean;
}

export interface SyncResult {
  vault_dir: string;
  committed: boolean;
  commit_message?: string;
  pulled: boolean;
  conflicts_auto_merged: string[];
  deduplicated_sessions?: string[];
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

function tryGit(
  cwd: string,
  args: string[],
): { ok: boolean; stdout: string; stderr: string } {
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

function isMissingRemoteBranchError(stderr: string): boolean {
  return (
    /couldn't find remote ref/i.test(stderr) ||
    /remote branch .* not found/i.test(stderr) ||
    /no such ref was fetched/i.test(stderr)
  );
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

function mergeVaultJson(oursText: string, theirsText: string): string {
  const parseSafe = (raw: string): VaultConfig => {
    try {
      return VaultConfigSchema.parse(JSON.parse(raw));
    } catch {
      return {
        schema_version: CONTRACT_VERSION,
        default_profile: "default",
        profiles: {},
        redact_patterns: [],
        redact_literals: [],
      };
    }
  };
  const ours = parseSafe(oursText);
  const theirs = parseSafe(theirsText);
  const merged: VaultConfig = {
    schema_version: CONTRACT_VERSION,
    default_profile:
      ours.default_profile !== "default"
        ? ours.default_profile
        : theirs.default_profile,
    profiles: { ...theirs.profiles, ...ours.profiles },
    redact_patterns: Array.from(
      new Set([...theirs.redact_patterns, ...ours.redact_patterns]),
    ),
    redact_literals: Array.from(
      new Set([...theirs.redact_literals, ...ours.redact_literals]),
    ),
  };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

function mergeGitignore(oursText: string, theirsText: string): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const src of [theirsText, oursText]) {
    for (const raw of src.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line) continue;
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
  }
  if (!seen.has(".local/")) {
    lines.push(".local/");
  }
  return `${lines.join("\n")}\n`;
}

function conflictResolutionPriority(rel: string): number {
  if (rel === ".gitignore") return 0;
  if (rel === "vault.json") return 1;
  if (rel === "tombstones.jsonl") return 2;
  if (rel === "stars.jsonl") return 3;
  if (rel === "annotations.jsonl") return 4;
  return 5;
}

function autoResolveConflicts(vaultDir: string): string[] {
  const unmerged = git(vaultDir, ["diff", "--name-only", "--diff-filter=U"])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => conflictResolutionPriority(a) - conflictResolutionPriority(b));

  const resolved: string[] = [];
  for (const rel of unmerged) {
    if (rel === "vault.json") {
      const ours = readGitStage(vaultDir, 2, rel) ?? "{}";
      const theirs = readGitStage(vaultDir, 3, rel) ?? "{}";
      writeFileAtomic(path.join(vaultDir, rel), mergeVaultJson(ours, theirs));
      git(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    if (rel === ".gitignore") {
      const ours = readGitStage(vaultDir, 2, rel) ?? "";
      const theirs = readGitStage(vaultDir, 3, rel) ?? "";
      writeFileAtomic(path.join(vaultDir, rel), mergeGitignore(ours, theirs));
      git(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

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

    if (rel === "annotations.jsonl") {
      const base = readGitStage(vaultDir, 1, rel) ?? "";
      const ours = readGitStage(vaultDir, 2, rel) ?? "";
      const theirs = readGitStage(vaultDir, 3, rel) ?? "";
      const merged = mergeAnnotationsJsonl(ours, theirs, base);
      writeFileAtomic(
        path.join(vaultDir, rel),
        serializeAnnotationsJsonl(merged),
      );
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

function getPendingPushSessionFiles(
  vaultDir: string,
  branch: string,
  hasUpstreamBranch: boolean,
): string[] {
  const res = hasUpstreamBranch
    ? tryGit(vaultDir, [
        "diff",
        "--name-only",
        "--diff-filter=ACMR",
        `origin/${branch}..HEAD`,
        "--",
        "sessions",
        "annotations.jsonl",
      ])
    : tryGit(vaultDir, ["ls-files", "--", "sessions", "annotations.jsonl"]);
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith(".jsonl"));
}

function runSyncUnlocked(vaultDir: string, opts: SyncOptions): SyncResult {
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
  const deduplicatedSessions: string[] = [];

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
    if (!fetchRes.ok && !isMissingRemoteBranchError(fetchRes.stderr)) {
      throw new Error(
        `Git fetch from origin/${branch} failed: ${fetchRes.stderr || "check network or remote credentials"}`,
      );
    }

    const hasUpstreamBranch =
      fetchRes.ok &&
      tryGit(vaultDir, ["rev-parse", "--verify", `origin/${branch}`]).ok;

    if (hasUpstreamBranch) {
      let mergeRes = tryGit(vaultDir, [
        "merge",
        "--no-edit",
        `origin/${branch}`,
      ]);
      if (
        !mergeRes.ok &&
        /unrelated histories/i.test(mergeRes.stderr)
      ) {
        mergeRes = tryGit(vaultDir, [
          "merge",
          "--no-edit",
          "--allow-unrelated-histories",
          `origin/${branch}`,
        ]);
      }

      if (!mergeRes.ok) {
        try {
          const autoMerged = autoResolveConflicts(vaultDir);
          conflictsMerged.push(...autoMerged);

          const rec = reconcileTombstones(vaultDir);
          for (const rel of rec.removed_paths) {
            git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }
          if (
            rec.removed_stars > 0 &&
            fs.existsSync(path.join(vaultDir, "stars.jsonl"))
          ) {
            git(vaultDir, ["add", "--", "stars.jsonl"]);
          }
          if (
            rec.removed_annotations > 0 &&
            fs.existsSync(path.join(vaultDir, "annotations.jsonl"))
          ) {
            git(vaultDir, ["add", "--", "annotations.jsonl"]);
          }

          const dedup = deduplicateVaultSessionFiles(vaultDir);
          deduplicatedSessions.push(...dedup.merged_ids);
          for (const rel of dedup.kept_paths) {
            git(vaultDir, ["add", "--", rel]);
          }
          for (const rel of dedup.removed_paths) {
            git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }

          const stillUnmerged = git(vaultDir, [
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]);
          if (stillUnmerged) {
            throw new Error(`Unresolved merge conflicts remain:\n${stillUnmerged}`);
          }

          if (fs.existsSync(path.join(vaultDir, ".git", "MERGE_HEAD"))) {
            git(vaultDir, [
              "commit",
              "-m",
              `sync(${deviceCfg.device_id}): semantic merge ${autoMerged.length} file(s)`,
            ]);
          }
        } catch (err) {
          // Never leave MERGE_HEAD wedged on an unresolvable merge failure
          if (fs.existsSync(path.join(vaultDir, ".git", "MERGE_HEAD"))) {
            tryGit(vaultDir, ["merge", "--abort"]);
          }
          throw err;
        }
      } else {
        const rec = reconcileTombstones(vaultDir);
        const dedup = deduplicateVaultSessionFiles(vaultDir);
        deduplicatedSessions.push(...dedup.merged_ids);

        if (
          rec.removed_paths.length > 0 ||
          rec.removed_stars > 0 ||
          rec.removed_annotations > 0 ||
          dedup.removed_paths.length > 0
        ) {
          for (const rel of [...rec.removed_paths, ...dedup.removed_paths]) {
            git(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }
          for (const rel of dedup.kept_paths) {
            git(vaultDir, ["add", "--", rel]);
          }
          if (
            rec.removed_stars > 0 &&
            fs.existsSync(path.join(vaultDir, "stars.jsonl"))
          ) {
            git(vaultDir, ["add", "--", "stars.jsonl"]);
          }
          if (
            rec.removed_annotations > 0 &&
            fs.existsSync(path.join(vaultDir, "annotations.jsonl"))
          ) {
            git(vaultDir, ["add", "--", "annotations.jsonl"]);
          }
          const stagedRec = tryGit(vaultDir, ["diff", "--cached", "--quiet"]);
          if (!stagedRec.ok) {
            const notes: string[] = [];
            if (rec.removed_paths.length > 0) {
              notes.push(`${rec.removed_paths.length} tombstoned`);
            }
            if (dedup.merged_ids.length > 0) {
              notes.push(`${dedup.merged_ids.length} deduplicated`);
            }
            git(vaultDir, [
              "commit",
              "-m",
              `sync(${deviceCfg.device_id}): reconcile ${notes.join(", ") || "vault state"}`,
            ]);
          }
        }
      }
      pulled = true;
    }

    if (!opts.noPush) {
      const hasCommits = tryGit(vaultDir, ["rev-parse", "--verify", "HEAD"]).ok;
      if (hasCommits) {
        if (!opts.forcePushSecrets) {
          const pendingFiles = getPendingPushSessionFiles(
            vaultDir,
            branch,
            hasUpstreamBranch,
          );
          if (pendingFiles.length > 0) {
            const audit = auditVault({ vaultDir, files: pendingFiles });
            if (audit.high_count > 0) {
              const preview = audit.findings
                .filter((f) => f.severity === "high")
                .slice(0, 5)
                .map((f) => `  - ${f.rel_path}:${f.line} [${f.rule}] ${f.sample}`)
                .join("\n");
              throw new Error(
                `Pre-push secret audit blocked push (${audit.high_count} high-confidence secret finding(s)):\n${preview}\nRun "xzctx audit" to inspect, re-collect with updated redaction rules, or pass "--force-push-secrets" to override.`,
              );
            }
          }
        }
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
    ...(deduplicatedSessions.length > 0
      ? { deduplicated_sessions: deduplicatedSessions }
      : {}),
    pushed,
    manifest_sessions: manifestEntries.length,
  };
}

export function syncVault(opts: SyncOptions = {}): SyncResult {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  if (opts.dryRun) {
    return runSyncUnlocked(vaultDir, opts);
  }
  return withVaultLockSync(vaultDir, "sync", () =>
    runSyncUnlocked(vaultDir, opts),
  );
}
