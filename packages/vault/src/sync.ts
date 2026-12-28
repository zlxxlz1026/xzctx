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
import { auditGitBlobs, auditVault, type AuditReport } from "./audit.js";
import {
  loadDeviceConfig,
  resolveVaultDir,
  writeFileAtomic,
} from "./config.js";
import {
  execGit,
  execGitRaw,
  listPendingPushAuditBlobs,
  listUnmergedEntries,
  parseNulPaths,
  parsePorcelainZEntries,
  readGitBlobStreaming,
  tryGit,
} from "./git-utils.js";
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
  /** Skip secret audit guards (escape hatch when false positives occur). */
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

function formatHighFindingsPreview(audit: AuditReport): string {
  return audit.findings
    .filter((f) => f.severity === "high")
    .slice(0, 5)
    .map((f) => `  - ${f.rel_path}:${f.line} [${f.rule}] ${f.sample}`)
    .join("\n");
}

function unstageAllQuiet(vaultDir: string): void {
  if (tryGit(vaultDir, ["rev-parse", "--verify", "HEAD"]).ok) {
    tryGit(vaultDir, ["reset", "-q"]);
  } else {
    tryGit(vaultDir, ["read-tree", "--empty"]);
  }
}

function mergeStringSet3Way(
  baseList: string[] | undefined,
  oursList: string[] | undefined,
  theirsList: string[] | undefined,
): string[] {
  const clean = (arr: string[] | undefined) =>
    (arr ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const baseSet = new Set(clean(baseList));
  const oursSet = new Set(clean(oursList));
  const theirsSet = new Set(clean(theirsList));
  const out: string[] = [];
  for (const item of new Set([...theirsSet, ...oursSet])) {
    const inOurs = oursSet.has(item);
    const inTheirs = theirsSet.has(item);
    const inBase = baseSet.has(item);
    if (inOurs && inTheirs) {
      out.push(item);
    } else if (inOurs && !inTheirs && !inBase) {
      out.push(item);
    } else if (!inOurs && inTheirs && !inBase) {
      out.push(item);
    }
  }
  return out;
}

function mergeVaultJson(
  oursText: string,
  theirsText: string,
  baseText?: string | null,
): string {
  const parseSafe = (raw: string): VaultConfig => {
    try {
      return VaultConfigSchema.parse(JSON.parse(raw));
    } catch {
      return {
        schema_version: CONTRACT_VERSION,
        default_profile: "default",
        profiles: {},
        redact_patterns: [],
      };
    }
  };
  const base = baseText ? parseSafe(baseText) : undefined;
  const ours = parseSafe(oursText);
  const theirs = parseSafe(theirsText);
  const mergedLiterals = base
    ? mergeStringSet3Way(
        base.redact_literals,
        ours.redact_literals,
        theirs.redact_literals,
      )
    : Array.from(
        new Set([
          ...(theirs.redact_literals ?? []),
          ...(ours.redact_literals ?? []),
        ]),
      ).filter((s) => s.trim().length > 0);
  const mergedPatterns = base
    ? mergeStringSet3Way(
        base.redact_patterns,
        ours.redact_patterns,
        theirs.redact_patterns,
      )
    : Array.from(
        new Set([...theirs.redact_patterns, ...ours.redact_patterns]),
      );
  const defaultProfile = base
    ? ours.default_profile !== base.default_profile
      ? ours.default_profile
      : theirs.default_profile
    : ours.default_profile !== "default"
      ? ours.default_profile
      : theirs.default_profile;
  const merged: VaultConfig = {
    schema_version: CONTRACT_VERSION,
    default_profile: defaultProfile,
    profiles: { ...theirs.profiles, ...ours.profiles },
    redact_patterns: mergedPatterns,
    ...(mergedLiterals.length > 0 ? { redact_literals: mergedLiterals } : {}),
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

function readPresentStageBlob(
  vaultDir: string,
  sha: string | undefined,
): string | null {
  if (!sha) return null;
  // Strictly throws on any read failure instead of silently treating as missing
  return readGitBlobStreaming(vaultDir, sha);
}

function autoResolveConflicts(vaultDir: string): string[] {
  const unmergedMap = listUnmergedEntries(vaultDir);
  const unmerged = Array.from(unmergedMap.keys()).sort(
    (a, b) => conflictResolutionPriority(a) - conflictResolutionPriority(b),
  );

  const resolved: string[] = [];
  for (const rel of unmerged) {
    const stages = unmergedMap.get(rel)!;

    if (rel === "vault.json") {
      const base = readPresentStageBlob(vaultDir, stages.stage1);
      const ours = readPresentStageBlob(vaultDir, stages.stage2) ?? "{}";
      const theirs = readPresentStageBlob(vaultDir, stages.stage3) ?? "{}";
      writeFileAtomic(
        path.join(vaultDir, rel),
        mergeVaultJson(ours, theirs, base),
      );
      execGit(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    if (rel === ".gitignore") {
      const ours = readPresentStageBlob(vaultDir, stages.stage2) ?? "";
      const theirs = readPresentStageBlob(vaultDir, stages.stage3) ?? "";
      writeFileAtomic(path.join(vaultDir, rel), mergeGitignore(ours, theirs));
      execGit(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    if (!rel.endsWith(".jsonl")) {
      throw new Error(
        `Non-JSONL Git conflict in "${rel}" requires manual resolution.`,
      );
    }

    if (rel === "tombstones.jsonl") {
      const base = readPresentStageBlob(vaultDir, stages.stage1) ?? "";
      const ours = readPresentStageBlob(vaultDir, stages.stage2) ?? "";
      const theirs = readPresentStageBlob(vaultDir, stages.stage3) ?? "";
      const merged = mergeTombstonesJsonl(ours, theirs, base);
      writeFileAtomic(path.join(vaultDir, rel), serializeTombstonesJsonl(merged));
      execGit(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    if (rel === "stars.jsonl") {
      const base = readPresentStageBlob(vaultDir, stages.stage1) ?? "";
      const ours = readPresentStageBlob(vaultDir, stages.stage2) ?? "";
      const theirs = readPresentStageBlob(vaultDir, stages.stage3) ?? "";
      const merged = mergeStarsJsonl(ours, theirs, base);
      writeFileAtomic(path.join(vaultDir, rel), serializeStarsJsonl(merged));
      execGit(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    if (rel === "annotations.jsonl") {
      const base = readPresentStageBlob(vaultDir, stages.stage1) ?? "";
      const ours = readPresentStageBlob(vaultDir, stages.stage2) ?? "";
      const theirs = readPresentStageBlob(vaultDir, stages.stage3) ?? "";
      const merged = mergeAnnotationsJsonl(ours, theirs, base);
      writeFileAtomic(
        path.join(vaultDir, rel),
        serializeAnnotationsJsonl(merged),
      );
      execGit(vaultDir, ["add", "--", rel]);
      resolved.push(rel);
      continue;
    }

    const ours = readPresentStageBlob(vaultDir, stages.stage2);
    const theirs = readPresentStageBlob(vaultDir, stages.stage3);
    if (ours !== null && theirs !== null) {
      const merged = mergeCanonicalJsonl(ours, theirs);
      const tombstones = loadTombstoneLookup(vaultDir);
      if (tombstones.ids.has(merged.meta.id)) {
        const absPath = path.join(vaultDir, rel);
        if (fs.existsSync(absPath)) {
          fs.rmSync(absPath, { force: true });
        }
        execGit(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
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
        execGit(vaultDir, ["add", "--", rel]);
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
      execGit(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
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
      execGit(vaultDir, ["add", "--", rel]);
    }
    resolved.push(rel);
  }
  return resolved;
}

function runSyncUnlocked(vaultDir: string, opts: SyncOptions): SyncResult {
  if (!fs.existsSync(path.join(vaultDir, ".git"))) {
    throw new Error(
      `Vault at ${vaultDir} is not a Git repository. Run "xzctx init" first.`,
    );
  }

  const deviceCfg = loadDeviceConfig(vaultDir);
  const statusRaw = execGitRaw(vaultDir, [
    "status",
    "--porcelain",
    "-z",
    "--",
    ...TRACKED_VAULT_PATHS,
  ]);
  const dirtyEntries = parsePorcelainZEntries(statusRaw);

  let committed = false;
  let commitMessage: string | undefined;
  let pulled = false;
  let pushed = false;
  const conflictsMerged: string[] = [];
  const deduplicatedSessions: string[] = [];

  if (dirtyEntries.length > 0 && !opts.dryRun) {
    const added = dirtyEntries.filter(
      (e) => e.xy === "??" || e.xy[0] === "A" || e.xy[1] === "A",
    ).length;
    const deleted = dirtyEntries.filter(
      (e) => e.xy[0] === "D" || e.xy[1] === "D",
    ).length;
    const modified = Math.max(0, dirtyEntries.length - added - deleted);
    const delPart = deleted > 0 ? ` -${deleted}` : "";
    commitMessage = `sync(${deviceCfg.device_id}): +${added} ~${modified}${delPart} files`;

    const toStage = TRACKED_VAULT_PATHS.filter(
      (p) =>
        fs.existsSync(path.join(vaultDir, p)) ||
        tryGit(vaultDir, ["ls-files", "--error-unmatch", "--", p]).ok,
    );
    if (toStage.length > 0) {
      execGit(vaultDir, ["add", "-A", "--", ...toStage]);
    }
    const stagedCheck = tryGit(vaultDir, ["diff", "--cached", "--quiet"]);
    if (!stagedCheck.ok) {
      if (!opts.forcePushSecrets) {
        const stagedAudit = auditVault({ vaultDir, stagedOnly: true });
        if (stagedAudit.high_count > 0) {
          unstageAllQuiet(vaultDir);
          const preview = formatHighFindingsPreview(stagedAudit);
          const prefix = opts.noPush
            ? "Pre-commit secret audit blocked commit"
            : "Pre-push secret audit blocked push (aborted before commit)";
          throw new Error(
            `${prefix} (${stagedAudit.high_count} high-confidence secret finding(s)):\n${preview}\nRun "xzctx audit" to inspect, fix or move custom literals to ".local/redaction.json", re-collect with updated redaction rules, or pass "--force-push-secrets" to override.`,
          );
        }
      }
      execGit(vaultDir, ["commit", "-m", commitMessage]);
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
        const hasMergeHead = fs.existsSync(
          path.join(vaultDir, ".git", "MERGE_HEAD"),
        );
        const initialUnmerged = listUnmergedEntries(vaultDir);
        if (!hasMergeHead && initialUnmerged.size === 0) {
          throw new Error(
            `Git merge with origin/${branch} failed: ${mergeRes.stderr || mergeRes.stdout || "unknown merge error"}`,
          );
        }
        try {
          const autoMerged = autoResolveConflicts(vaultDir);
          conflictsMerged.push(...autoMerged);

          const rec = reconcileTombstones(vaultDir);
          for (const rel of rec.removed_paths) {
            execGit(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }
          if (
            rec.removed_stars > 0 &&
            fs.existsSync(path.join(vaultDir, "stars.jsonl"))
          ) {
            execGit(vaultDir, ["add", "--", "stars.jsonl"]);
          }
          if (
            rec.removed_annotations > 0 &&
            fs.existsSync(path.join(vaultDir, "annotations.jsonl"))
          ) {
            execGit(vaultDir, ["add", "--", "annotations.jsonl"]);
          }

          const dedup = deduplicateVaultSessionFiles(vaultDir);
          deduplicatedSessions.push(...dedup.merged_ids);
          for (const rel of dedup.kept_paths) {
            execGit(vaultDir, ["add", "--", rel]);
          }
          for (const rel of dedup.removed_paths) {
            execGit(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }

          const stillUnmerged = parseNulPaths(
            execGitRaw(vaultDir, [
              "diff",
              "--name-only",
              "--diff-filter=U",
              "-z",
            ]),
          );
          if (stillUnmerged.length > 0) {
            throw new Error(
              `Unresolved merge conflicts remain:\n${stillUnmerged.join("\n")}`,
            );
          }

          if (fs.existsSync(path.join(vaultDir, ".git", "MERGE_HEAD"))) {
            execGit(vaultDir, [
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
            execGit(vaultDir, ["rm", "-f", "--ignore-unmatch", "--", rel]);
          }
          for (const rel of dedup.kept_paths) {
            execGit(vaultDir, ["add", "--", rel]);
          }
          if (
            rec.removed_stars > 0 &&
            fs.existsSync(path.join(vaultDir, "stars.jsonl"))
          ) {
            execGit(vaultDir, ["add", "--", "stars.jsonl"]);
          }
          if (
            rec.removed_annotations > 0 &&
            fs.existsSync(path.join(vaultDir, "annotations.jsonl"))
          ) {
            execGit(vaultDir, ["add", "--", "annotations.jsonl"]);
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
            execGit(vaultDir, [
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
      const headRes = tryGit(vaultDir, ["rev-parse", "--verify", "HEAD"]);
      if (headRes.ok) {
        if (!opts.forcePushSecrets) {
          const pendingBlobs = listPendingPushAuditBlobs(
            vaultDir,
            branch,
            hasUpstreamBranch,
          );
          if (pendingBlobs.length > 0) {
            const audit = auditGitBlobs(vaultDir, pendingBlobs, {
              headSha: headRes.stdout || undefined,
            });
            if (audit.high_count > 0) {
              const preview = formatHighFindingsPreview(audit);
              throw new Error(
                `Pre-push secret audit blocked push (${audit.high_count} high-confidence secret finding(s) across pending commits):\n${preview}\nRun "xzctx audit" to inspect. If a secret already exists in an earlier unpushed commit, rewrite/reset local commit history before pushing, or pass "--force-push-secrets" to override.`,
              );
            }
          }
        }
        execGit(vaultDir, ["push", "-u", "origin", branch]);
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
