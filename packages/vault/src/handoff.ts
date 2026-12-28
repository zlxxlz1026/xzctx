import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  estimateTokens,
  exportToHandoffMarkdown,
  fitsTextBudget,
  hardTrimTextToBudget,
  partitionEventsByTurn,
  projectSession,
  resolveProfile,
  resolveProjectIdentity,
  serializeCanonicalJsonl,
  sliceCanonicalSession,
  trimSessionToBudget,
  type CanonicalSession,
  type FileDriftEntry,
  type GitDriftReport,
  type SessionAnnotationRecord,
} from "@xzctx/contract";
import {
  applyAnnotationToSession,
  loadAnnotationMap,
  mergeEffectiveTags,
} from "./annotations.js";
import { loadProjectRoots, loadVaultConfig } from "./config.js";
import { resolveSessionById } from "./search.js";

function runGitReadOnlyRaw(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2500,
    });
  } catch {
    return undefined;
  }
}

function runGitReadOnly(cwd: string, args: string[]): string | undefined {
  const out = runGitReadOnlyRaw(cwd, args)?.trim();
  return out || undefined;
}

function parsePorcelainZPaths(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const xy = tok.slice(0, 2);
    const filePath = tok.slice(3);
    if (filePath) out.add(filePath);
    if (xy.includes("R") || xy.includes("C")) {
      // Rename/copy emits a second NUL-delimited source path
      i += 1;
    }
  }
  return out;
}

function parseNulPathList(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const tok of raw.split("\0")) {
    if (tok) out.add(tok);
  }
  return out;
}

function resolveGitRepoRootFromDir(dir: string): string | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  return runGitReadOnly(dir, ["rev-parse", "--show-toplevel"]);
}

/**
 * Locate the local Git checkout corresponding to `projectId` (strictly read-only):
 * 1. Explicit `explicitRepoDir` if provided.
 * 2. Cached local path in `<vaultDir>/.local/project-roots.json` recorded during collect.
 * 3. Current working directory if its resolved project_id matches `projectId`.
 */
export function resolveLocalRepoRoot(
  vaultDir: string,
  projectId: string,
  explicitRepoDir?: string,
): string | undefined {
  if (explicitRepoDir) {
    return resolveGitRepoRootFromDir(path.resolve(explicitRepoDir));
  }

  const roots = loadProjectRoots(vaultDir);
  const cached = roots[projectId];
  if (cached) {
    const root = resolveGitRepoRootFromDir(cached);
    if (root) return root;
  }

  try {
    const cwdRoot = resolveGitRepoRootFromDir(process.cwd());
    if (cwdRoot) {
      const resolved = resolveProjectIdentity(cwdRoot, "local");
      if (resolved.project_id === projectId) {
        return cwdRoot;
      }
    }
  } catch {
    // ignore cwd probe errors
  }

  return undefined;
}

export interface CheckGitDriftOptions {
  repoDir?: string;
  files?: string[];
}

/**
 * Inspect whether files touched in a session have changed in the local Git repository
 * since the session's commit (or `meta.updated_at` fallback). Strictly read-only.
 */
export function checkGitDriftForSession(
  vaultDir: string,
  session: CanonicalSession,
  opts: CheckGitDriftOptions = {},
): GitDriftReport {
  const targetFiles = opts.files ?? session.meta.files_touched ?? [];
  const repoRoot = resolveLocalRepoRoot(
    vaultDir,
    session.meta.project_id,
    opts.repoDir,
  );

  if (!repoRoot) {
    return {
      checked: false,
      session_branch: session.meta.git_branch,
      session_commit: session.meta.git_commit,
      stale_count: 0,
      unchanged_count: 0,
      files: [],
      reason: "Local Git repository checkout not found on this machine",
    };
  }

  const currentBranch = runGitReadOnly(repoRoot, [
    "rev-parse",
    "--abbrev-ref",
    "HEAD",
  ]);
  const currentCommit = runGitReadOnly(repoRoot, [
    "rev-parse",
    "--short=8",
    "HEAD",
  ]);

  let baseCommit: string | undefined;
  if (session.meta.git_commit) {
    const verified = runGitReadOnly(repoRoot, [
      "rev-parse",
      "--verify",
      `${session.meta.git_commit}^{commit}`,
    ]);
    if (verified) baseCommit = verified.slice(0, 8);
  }
  if (!baseCommit && session.meta.updated_at) {
    const byTime = runGitReadOnly(repoRoot, [
      "rev-list",
      "-1",
      `--before=${session.meta.updated_at}`,
      "HEAD",
    ]);
    if (byTime) baseCommit = byTime.slice(0, 8);
  }

  const entries: FileDriftEntry[] = [];
  let staleCount = 0;
  let unchangedCount = 0;

  const realRepoRoot = (() => {
    try {
      return fs.realpathSync(repoRoot);
    } catch {
      return repoRoot;
    }
  })();

  type ResolvedTarget =
    | { kind: "not_in_repo"; displayPath: string }
    | { kind: "deleted"; relInRepo: string }
    | { kind: "existing"; relInRepo: string };

  const resolvedTargets: ResolvedTarget[] = [];
  const existingRelPaths: string[] = [];
  const seenExisting = new Set<string>();

  for (const rawFile of targetFiles) {
    const cleaned = rawFile.trim();
    if (!cleaned) continue;

    // External home paths or absolute paths outside the repository
    let relInRepo: string;
    if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
      resolvedTargets.push({ kind: "not_in_repo", displayPath: cleaned });
      continue;
    } else if (path.isAbsolute(cleaned)) {
      let candidateAbs = cleaned;
      try {
        candidateAbs = fs.realpathSync(cleaned);
      } catch {
        // file may be deleted; fall back to lexical realpath of parent or raw path
        try {
          candidateAbs = path.join(
            fs.realpathSync(path.dirname(cleaned)),
            path.basename(cleaned),
          );
        } catch {
          candidateAbs = cleaned;
        }
      }
      const relCheck = path.relative(realRepoRoot, candidateAbs);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        resolvedTargets.push({ kind: "not_in_repo", displayPath: cleaned });
        continue;
      }
      relInRepo = relCheck.split(path.sep).join("/");
    } else {
      relInRepo = cleaned.replace(/\\/g, "/").replace(/^\.\//, "");
    }

    // Resolve repo-relative path (also try cwd_rel prefix if file was stored relative to subdirectory)
    let absInRepo = path.resolve(realRepoRoot, relInRepo);
    if (
      !fs.existsSync(absInRepo) &&
      session.meta.cwd_rel &&
      !relInRepo.startsWith(`${session.meta.cwd_rel}/`)
    ) {
      const subCandidate = path.posix.join(session.meta.cwd_rel, relInRepo);
      const subAbs = path.resolve(realRepoRoot, subCandidate);
      if (fs.existsSync(subAbs)) {
        relInRepo = subCandidate;
        absInRepo = subAbs;
      }
    }

    // Prevent escaping repo root via `..`
    const safetyRel = path.relative(realRepoRoot, absInRepo);
    if (safetyRel.startsWith("..") || path.isAbsolute(safetyRel)) {
      resolvedTargets.push({ kind: "not_in_repo", displayPath: cleaned });
      continue;
    }

    if (!fs.existsSync(absInRepo)) {
      resolvedTargets.push({ kind: "deleted", relInRepo });
      continue;
    }

    resolvedTargets.push({ kind: "existing", relInRepo });
    if (!seenExisting.has(relInRepo)) {
      seenExisting.add(relInRepo);
      existingRelPaths.push(relInRepo);
    }
  }

  // Batch git status & git diff across all existing repo files (O(1) subprocesses for clean files)
  const uncommittedSet = new Set<string>();
  const committedDiffSet = new Set<string>();
  const BATCH_SIZE = 150;
  for (let i = 0; i < existingRelPaths.length; i += BATCH_SIZE) {
    const chunk = existingRelPaths.slice(i, i + BATCH_SIZE);
    const statusRaw = runGitReadOnlyRaw(repoRoot, [
      "status",
      "--porcelain",
      "-z",
      "--",
      ...chunk,
    ]);
    for (const p of parsePorcelainZPaths(statusRaw)) {
      uncommittedSet.add(p);
    }
    if (baseCommit) {
      // `git diff baseCommit HEAD` catches forward commits AND branch switches/rollbacks/rebases
      const diffRaw = runGitReadOnlyRaw(repoRoot, [
        "diff",
        "--name-only",
        "-z",
        baseCommit,
        "HEAD",
        "--",
        ...chunk,
      ]);
      for (const p of parseNulPathList(diffRaw)) {
        committedDiffSet.add(p);
      }
    }
  }

  for (const item of resolvedTargets) {
    if (item.kind === "not_in_repo") {
      entries.push({ path: item.displayPath, status: "not_in_repo" });
      continue;
    }
    if (item.kind === "deleted") {
      entries.push({ path: item.relInRepo, status: "deleted" });
      staleCount += 1;
      continue;
    }

    const relInRepo = item.relInRepo;
    const hasUncommitted = uncommittedSet.has(relInRepo);
    const hasCommitted = committedDiffSet.has(relInRepo);

    let commitsSince = 0;
    let lastCommit: string | undefined;
    if (hasCommitted && baseCommit) {
      const forwardLog = runGitReadOnly(repoRoot, [
        "log",
        "--oneline",
        "-n",
        "20",
        `${baseCommit}..HEAD`,
        "--",
        relInRepo,
      ]);
      if (forwardLog) {
        const lines = forwardLog.split(/\r?\n/).filter(Boolean);
        commitsSince = lines.length;
        lastCommit = lines[0];
      } else {
        // HEAD is behind or on a diverged branch compared to baseCommit
        const symLog = runGitReadOnly(repoRoot, [
          "log",
          "--oneline",
          "-n",
          "20",
          `${baseCommit}...HEAD`,
          "--",
          relInRepo,
        ]);
        if (symLog) {
          const lines = symLog.split(/\r?\n/).filter(Boolean);
          commitsSince = lines.length;
          lastCommit = `diverged from ${baseCommit}: ${lines[0]}`;
        } else {
          lastCommit = `differs from ${baseCommit}`;
        }
      }
    }

    if (hasCommitted && hasUncommitted) {
      entries.push({
        path: relInRepo,
        status: "modified_both",
        ...(commitsSince > 0 ? { commits_since: commitsSince } : {}),
        ...(lastCommit ? { last_commit: lastCommit } : {}),
      });
      staleCount += 1;
    } else if (hasCommitted) {
      entries.push({
        path: relInRepo,
        status: "modified_committed",
        ...(commitsSince > 0 ? { commits_since: commitsSince } : {}),
        ...(lastCommit ? { last_commit: lastCommit } : {}),
      });
      staleCount += 1;
    } else if (hasUncommitted) {
      entries.push({
        path: relInRepo,
        status: "modified_uncommitted",
      });
      staleCount += 1;
    } else {
      entries.push({
        path: relInRepo,
        status: "unchanged",
      });
      unchangedCount += 1;
    }
  }

  return {
    checked: true,
    repo_root: repoRoot,
    current_branch: currentBranch,
    current_commit: currentCommit,
    session_branch: session.meta.git_branch,
    session_commit: session.meta.git_commit,
    base_commit: baseCommit,
    branch_changed: Boolean(
      session.meta.git_branch &&
        currentBranch &&
        session.meta.git_branch !== currentBranch,
    ),
    stale_count: staleCount,
    unchanged_count: unchangedCount,
    files: entries,
  };
}

export interface BuildHandoffOptions {
  profile?: string;
  format?: "md" | "jsonl";
  turns?: string | Iterable<number>;
  eids?: Iterable<string>;
  maxChars?: number;
  maxTokens?: number;
  checkGit?: boolean;
  repoDir?: string;
}

export interface BuildHandoffResult {
  id: string;
  content: string;
  filename: string;
  format: "md" | "jsonl";
  profile: string;
  session: CanonicalSession;
  total_turns: number;
  selected_turns: number[];
  selected_events: number;
  chars: number;
  approx_tokens: number;
  trimmed: boolean;
  original_chars: number;
  dropped_events: number;
  trim_notes: string[];
  git_drift?: GitDriftReport;
  annotation: SessionAnnotationRecord | null;
}

export function buildSessionHandoff(
  vaultDir: string,
  idOrPrefix: string,
  opts: BuildHandoffOptions = {},
): BuildHandoffResult {
  const { session: rawSession } = resolveSessionById(vaultDir, idOrPrefix);
  const annotation = loadAnnotationMap(vaultDir).get(rawSession.meta.id) ?? null;
  const annotated = applyAnnotationToSession(rawSession, annotation ?? undefined);

  const vaultCfg = loadVaultConfig(vaultDir);
  const targetProfile = opts.profile
    ? resolveProfile(opts.profile, vaultCfg.profiles)
    : undefined;

  // Capture original 1-indexed turn number per user event BEFORE slicing/projecting/trimming
  const turnNumberByEid = new Map<string, number>();
  for (const bucket of partitionEventsByTurn(annotated.events)) {
    if (bucket.turnIndex <= 0) continue;
    for (const ev of bucket.events) {
      if (ev.type === "user" && ev.branch !== "alt") {
        turnNumberByEid.set(ev.eid, bucket.turnIndex);
      }
    }
  }

  // Slice BEFORE projecting so `files_touched` for selected turns is extracted from
  // original tool_call events even when `--profile dialogue` strips tool events from the body.
  const slicedRaw = sliceCanonicalSession(annotated, {
    turns: opts.turns,
    eids: opts.eids,
  });

  const projectedSession = targetProfile
    ? projectSession(slicedRaw.session, targetProfile)
    : slicedRaw.session;

  if (
    (opts.turns !== undefined || opts.eids !== undefined) &&
    projectedSession.events.length === 0
  ) {
    throw new Error(
      `Selection matched 0 events in session ${projectedSession.meta.id} (total turns: ${slicedRaw.total_turns}).`,
    );
  }

  const gitDrift = opts.checkGit
    ? checkGitDriftForSession(vaultDir, projectedSession, {
        repoDir: opts.repoDir,
      })
    : undefined;

  const format: "md" | "jsonl" = opts.format === "jsonl" ? "jsonl" : "md";
  const effectiveTags = mergeEffectiveTags(
    projectedSession.meta.tags,
    annotation?.tags,
  );
  const effectiveTitle = annotation?.title ?? projectedSession.meta.title;

  interface DriftRenderTier {
    maxDriftFiles: number;
    staleDriftOnly: boolean;
    note?: string;
  }

  const renderDoc = (
    s: CanonicalSession,
    trimNotes?: string[],
    tier?: DriftRenderTier,
  ): string => {
    if (format === "jsonl") {
      return serializeCanonicalJsonl(s);
    }
    return exportToHandoffMarkdown(s, {
      title: effectiveTitle,
      note: annotation?.note,
      tags: effectiveTags.length > 0 ? effectiveTags : undefined,
      totalTurns: slicedRaw.total_turns,
      selectedTurns: slicedRaw.selected_turns,
      turnNumberByEid,
      gitDrift,
      maxDriftFiles: tier?.maxDriftFiles ?? 30,
      staleDriftOnly: tier?.staleDriftOnly ?? false,
      trimNotes,
    });
  };

  const maxChars =
    opts.maxChars !== undefined && opts.maxChars > 0 ? opts.maxChars : undefined;
  const maxTokens =
    opts.maxTokens !== undefined && opts.maxTokens > 0
      ? opts.maxTokens
      : undefined;
  const finalBudget = { maxChars, maxTokens };
  const hasBudget = maxChars !== undefined || maxTokens !== undefined;

  // Measure original full document before any compaction
  const fullOriginalDoc = renderDoc(projectedSession);
  const fullOriginalChars = fullOriginalDoc.length;
  const needsTrim = hasBudget && !fitsTextBudget(fullOriginalDoc, finalBudget);

  // Account for the `> Budget trimming applied: ...` header line when measuring trimmed Markdown candidates
  const reserveChars = format === "md" && needsTrim ? 96 : 0;
  const reserveTokens = format === "md" && needsTrim ? 24 : 0;
  const innerBudget = {
    maxChars:
      maxChars !== undefined ? Math.max(1, maxChars - reserveChars) : undefined,
    maxTokens:
      maxTokens !== undefined
        ? Math.max(1, maxTokens - reserveTokens)
        : undefined,
  };

  let chosenTier: DriftRenderTier = {
    maxDriftFiles: 30,
    staleDriftOnly: false,
  };
  let trimmed = trimSessionToBudget(projectedSession, {
    maxChars: needsTrim ? innerBudget.maxChars : maxChars,
    maxTokens: needsTrim ? innerBudget.maxTokens : maxTokens,
    measure: (s) => renderDoc(s, undefined, chosenTier),
  });

  // If Markdown still exceeds a tight budget (e.g. many drifted files in header), compact the file list
  if (
    format === "md" &&
    needsTrim &&
    !fitsTextBudget(
      renderDoc(trimmed.session, trimmed.notes, chosenTier),
      finalBudget,
    )
  ) {
    const compactTiers: DriftRenderTier[] = [
      { maxDriftFiles: 8, staleDriftOnly: true, note: "compacted file list" },
      { maxDriftFiles: 3, staleDriftOnly: true, note: "compacted file list" },
      { maxDriftFiles: 0, staleDriftOnly: true, note: "summarized file list" },
    ];
    for (const tier of compactTiers) {
      chosenTier = tier;
      const candidateTrim = trimSessionToBudget(projectedSession, {
        maxChars: innerBudget.maxChars,
        maxTokens: innerBudget.maxTokens,
        measure: (s) => renderDoc(s, undefined, tier),
      });
      trimmed = candidateTrim;
      const candNotes = tier.note
        ? Array.from(new Set([...candidateTrim.notes, tier.note]))
        : candidateTrim.notes;
      if (
        fitsTextBudget(
          renderDoc(candidateTrim.session, candNotes, tier),
          finalBudget,
        )
      ) {
        break;
      }
    }
  }

  const finalNotes = [...trimmed.notes];
  if (chosenTier.note && !finalNotes.includes(chosenTier.note)) {
    finalNotes.push(chosenTier.note);
  }

  let content = renderDoc(
    trimmed.session,
    finalNotes.length > 0 ? finalNotes : undefined,
    chosenTier,
  );
  let wasTrimmed = trimmed.trimmed || chosenTier.note !== undefined;

  // If Markdown barely overshot because the `> Budget trimming applied:` note banner exceeded
  // the initial estimate, re-trim once against the exact rendered banner before hard-chopping.
  if (format === "md" && hasBudget && !fitsTextBudget(content, finalBudget)) {
    const exactTrim = trimSessionToBudget(trimmed.session, {
      maxChars,
      maxTokens,
      measure: (s) =>
        renderDoc(s, finalNotes.length > 0 ? finalNotes : undefined, chosenTier),
    });
    const exactNotes = Array.from(new Set([...finalNotes, ...exactTrim.notes]));
    const exactDoc = renderDoc(
      exactTrim.session,
      exactNotes.length > 0 ? exactNotes : undefined,
      chosenTier,
    );
    if (fitsTextBudget(exactDoc, finalBudget)) {
      trimmed = {
        ...exactTrim,
        dropped_events: Math.max(
          0,
          projectedSession.events.length - exactTrim.session.events.length,
        ),
      };
      finalNotes.length = 0;
      finalNotes.push(...exactNotes);
      content = exactDoc;
      wasTrimmed = true;
    }
  }

  // Final budget verification (uniformly enforces BOTH maxChars and maxTokens / UTF-8 tokens)
  if (hasBudget && !fitsTextBudget(content, finalBudget)) {
    if (format === "jsonl") {
      const budgetParts: string[] = [];
      if (maxChars !== undefined) budgetParts.push(`maxChars=${maxChars}`);
      if (maxTokens !== undefined) budgetParts.push(`maxTokens=${maxTokens}`);
      throw new Error(
        `Budget too small for valid JSONL output: minimum valid JSONL requires ${content.length} chars (~${estimateTokens(content)} tokens), exceeding ${budgetParts.join(", ")}. Increase the budget or use --format md.`,
      );
    }
    content = hardTrimTextToBudget(content, finalBudget);
    wasTrimmed = true;
    if (!finalNotes.includes("hard-trimmed to budget")) {
      finalNotes.push("hard-trimmed to budget");
    }
  }

  const safeId = trimmed.session.meta.id.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeProfile = trimmed.session.meta.profile.replace(
    /[^A-Za-z0-9._-]/g,
    "_",
  );
  const isExcerpt =
    opts.turns !== undefined ||
    opts.eids !== undefined ||
    slicedRaw.selected_turns.length < slicedRaw.total_turns;
  const suffixParts = [
    isExcerpt ? "excerpt" : "handoff",
    safeProfile !== "default" ? safeProfile : "",
  ].filter(Boolean);
  const filename = `${safeId}.${suffixParts.join(".")}.${format}`;

  return {
    id: trimmed.session.meta.id,
    content,
    filename,
    format,
    profile: trimmed.session.meta.profile,
    session: trimmed.session,
    total_turns: slicedRaw.total_turns,
    selected_turns: slicedRaw.selected_turns,
    selected_events: trimmed.session.events.length,
    chars: content.length,
    approx_tokens: estimateTokens(content),
    trimmed: wasTrimmed,
    original_chars: fullOriginalChars,
    dropped_events: trimmed.dropped_events,
    trim_notes: finalNotes,
    ...(gitDrift ? { git_drift: gitDrift } : {}),
    annotation,
  };
}
