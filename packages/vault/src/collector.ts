import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSessionRelPath,
  classifyToolName,
  cleanSessionTitle,
  cleanText,
  computeRelativeChildPath,
  computeSessionId,
  parseCanonicalJsonl,
  reCleanCanonicalEvent,
  resolveProfile,
  resolveProjectIdentity,
  sanitizeSession,
  serializeCanonicalJsonl,
  type CanonicalEvent,
  type CanonicalSession,
  type CustomRedactionRules,
  type DriftAlert,
  type NativeSessionRef,
  type RawExtractedSession,
  type RetentionProfile,
  type SessionAdapter,
  type SessionMeta,
} from "@xzctx/contract";
import { getAdaptersByFilter } from "@xzctx/adapters";
import {
  getManifestPath,
  initVault,
  loadDeviceConfig,
  loadEffectiveRedactionRules,
  loadProjectRoots,
  loadVaultConfig,
  loadWatermarks,
  resolveVaultDir,
  saveProjectRoots,
  saveWatermarks,
  writeFileAtomic,
} from "./config.js";
import { loadHealthSnapshot, saveHealthSnapshot } from "./health.js";
import { withVaultLock } from "./lock.js";
import {
  readManifest,
  rebuildManifest,
  scanManifestEntries,
} from "./manifest.js";
import { buildTombstoneLookup, loadTombstoneLookup } from "./tombstones.js";

export interface AgentCollectStats {
  agent: string;
  discovered: number;
  collected: number;
  subagents: number;
  skipped_unchanged: number;
  skipped_empty: number;
  skipped_deleted?: number;
  errors: number;
  raw_bytes: number;
  vault_bytes: number;
}

export interface CollectReport {
  vault_dir: string;
  dry_run: boolean;
  profile: string;
  by_agent: AgentCollectStats[];
  alerts: DriftAlert[];
  totals: {
    discovered: number;
    collected: number;
    subagents: number;
    skipped_unchanged: number;
    skipped_empty: number;
    skipped_deleted?: number;
    errors: number;
    raw_bytes: number;
    vault_bytes: number;
  };
}

export interface CollectOptions {
  vaultDir?: string;
  agent?: string;
  profile?: string;
  dryRun?: boolean;
  force?: boolean;
  limit?: number;
  homeDir?: string;
  adapters?: SessionAdapter[];
}

interface ExtractedItem {
  ref: NativeSessionRef;
  raw: RawExtractedSession;
  canonicalId: string;
  parentNativeId?: string;
}

interface PlannedItem {
  item: ExtractedItem;
  existingRelPath?: string;
  plannedRelPath: string;
  parentNativeId?: string;
  parentRelPath?: string;
  resolvedLineage?: SessionMeta["lineage"];
}

interface ChildLinkInfo {
  child_id: string;
  rel_path: string;
  role?: string;
  summary?: string;
  fallback_title?: string;
  parent_native_id: string;
  from_existing_manifest?: boolean;
}

function filenameHasTitleSlug(relPath: string): boolean {
  const base = path.posix.basename(relPath, ".jsonl");
  // Main: <stamp>__<title>__<id8> has >= 3 parts; sub: sub__<label>__<id8> has >= 3 parts
  return base.split("__").length >= 3;
}

function derivePreviewTitle(
  raw: RawExtractedSession,
  profile: RetentionProfile,
  homeDir: string,
  customRedaction?: CustomRedactionRules,
): string | undefined {
  const explicitCleaned = raw.title
    ? cleanSessionTitle(cleanText(raw.title, profile, homeDir, customRedaction))
    : undefined;
  if (explicitCleaned) return explicitCleaned;

  for (const e of raw.events) {
    if (e.type !== "user") continue;
    const cleaned = cleanText(e.text, profile, homeDir, customRedaction).trim();
    if (!cleaned) continue;
    return cleanSessionTitle(cleaned);
  }
  return undefined;
}

/**
 * Pure stable path planning (no filesystem side effects).
 * Keeps an existing titled path stable to avoid Git rename churn, and only
 * upgrades an untitled existing path when the candidate actually adds a title slug.
 */
function planStableRelPath(
  candidateRelPath: string,
  existingRelPath: string | undefined,
): string {
  if (!existingRelPath || existingRelPath === candidateRelPath) {
    return candidateRelPath;
  }
  if (
    filenameHasTitleSlug(existingRelPath) ||
    !filenameHasTitleSlug(candidateRelPath)
  ) {
    return existingRelPath;
  }
  return candidateRelPath;
}

function cleanupReplacedUntitledPath(
  oldRelPath: string | undefined,
  newRelPath: string,
  vaultDir: string,
): void {
  if (!oldRelPath || oldRelPath === newRelPath) return;
  if (filenameHasTitleSlug(oldRelPath)) return;
  const oldAbs = path.join(vaultDir, oldRelPath);
  if (fs.existsSync(oldAbs)) {
    try {
      fs.unlinkSync(oldAbs);
    } catch {
      // ignore
    }
  }
}

function deriveSubagentSummary(session: CanonicalSession): string | undefined {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const ev = session.events[i]!;
    if (ev.type === "assistant" && ev.text.trim()) {
      const clean = ev.text.trim().replace(/\s+/g, " ");
      return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
    }
  }
  return session.meta.title;
}

function deriveSubagentSummaryFromFile(absPath: string): string | undefined {
  try {
    const parsed = parseCanonicalJsonl(fs.readFileSync(absPath, "utf8"));
    return deriveSubagentSummary(parsed);
  } catch {
    return undefined;
  }
}

function eventContentFingerprint(ev: CanonicalEvent): string {
  switch (ev.type) {
    case "user":
    case "assistant":
    case "thinking":
      return `${ev.type}\0${ev.ts ?? ""}\0${ev.branch ?? ""}\0${ev.text}`;
    case "tool_call":
      return `${ev.type}\0${ev.call_id}\0${ev.name}\0${ev.target ?? ""}`;
    case "tool_result":
      return `${ev.type}\0${ev.call_id}\0${ev.ok ? "1" : "0"}`;
    case "subagent_ref":
      return `${ev.type}\0${ev.child_id}`;
    case "checkpoint":
      return `${ev.type}\0${ev.ts ?? ""}\0${ev.kind}\0${ev.text ?? ""}`;
  }
}

function withAnchorTimestamps(
  events: CanonicalEvent[],
): Array<{ ev: CanonicalEvent; anchorTs: string; origSeq: number }> {
  let lastTs = "";
  return events.map((ev) => {
    if (ev.ts) lastTs = ev.ts;
    return {
      ev,
      anchorTs: ev.ts ?? lastTs,
      origSeq: ev.seq,
    };
  });
}

/**
 * Merge a freshly collected local session with any foreign-device events already present
 * in the vaulted JSONL file (e.g. from prior cross-device Git semantic merges):
 * - Matching `eid`s ALWAYS take the freshly sanitized local event (so re-redaction updates them).
 * - Events recorded in `prevLocalEids` (produced by this device's prior local collect) that no
 *   longer appear in `fresh` are dropped (allowing no-ID re-redaction or local rewinds to update).
 * - Remaining events from `existing` are preserved as foreign-device events, re-cleaned with
 *   current redaction rules & profile, and deduplicated against `fresh` content fingerprints.
 */
function mergeFreshWithExistingForeignEvents(
  fresh: CanonicalSession,
  existing: CanonicalSession,
  prevLocalEids: string[] | undefined,
  profile: RetentionProfile,
  homeDir: string,
  customRedaction?: CustomRedactionRules,
): CanonicalSession {
  const freshEids = new Set(fresh.events.map((e) => e.eid));
  const existingEids = new Set(existing.events.map((e) => e.eid));
  const localEidSet = prevLocalEids ? new Set(prevLocalEids) : undefined;
  // Build a multiset of fingerprints ONLY for fresh events whose `eid` did NOT already
  // match `existing` directly. This deduplicates no-ID local events whose `eid` shifted
  // on re-redaction (even when `prevLocalEids` is absent on upgraded/cloned vaults) without
  // falsely dropping legitimate foreign events that share short text (e.g. "continue").
  const unmatchedFreshFpCounts = new Map<string, number>();
  for (const ev of fresh.events) {
    if (existingEids.has(ev.eid)) continue;
    const fp = eventContentFingerprint(ev);
    unmatchedFreshFpCounts.set(fp, (unmatchedFreshFpCounts.get(fp) ?? 0) + 1);
  }
  const freshSubagentChildIds = new Set(
    fresh.events
      .filter((e): e is Extract<CanonicalEvent, { type: "subagent_ref" }> => e.type === "subagent_ref")
      .map((e) => e.child_id),
  );

  const existingAnchored = withAnchorTimestamps(existing.events);
  const preservedForeign: Array<{
    ev: CanonicalEvent;
    anchorTs: string;
    origSeq: number;
  }> = [];

  for (const item of existingAnchored) {
    const ev = item.ev;
    if (freshEids.has(ev.eid)) continue;
    if (localEidSet?.has(ev.eid)) continue;

    const cleaned = reCleanCanonicalEvent(ev, profile, homeDir, customRedaction);
    if (!cleaned) continue;
    if (
      cleaned.type === "subagent_ref" &&
      freshSubagentChildIds.has(cleaned.child_id)
    ) {
      continue;
    }
    const fp = eventContentFingerprint(cleaned);
    const remainingFp = unmatchedFreshFpCounts.get(fp) ?? 0;
    if (remainingFp > 0) {
      if (remainingFp === 1) unmatchedFreshFpCounts.delete(fp);
      else unmatchedFreshFpCounts.set(fp, remainingFp - 1);
      continue;
    }

    preservedForeign.push({
      ev: cleaned,
      anchorTs: item.anchorTs,
      origSeq: item.origSeq,
    });
  }

  if (preservedForeign.length === 0) {
    return fresh;
  }

  const combined = [...withAnchorTimestamps(fresh.events), ...preservedForeign];
  combined.sort((a, b) => {
    if (a.anchorTs !== b.anchorTs) return a.anchorTs.localeCompare(b.anchorTs);
    if (a.origSeq !== b.origSeq) return a.origSeq - b.origSeq;
    return a.ev.eid.localeCompare(b.ev.eid);
  });

  let turns = 0;
  let toolCalls = 0;
  let subagents = 0;
  const foreignTouchedFiles = new Set<string>();
  const renumbered: CanonicalEvent[] = combined.map((entry, idx) => {
    const ev = entry.ev;
    if (ev.type === "user") turns += 1;
    if (ev.type === "tool_call") {
      toolCalls += 1;
      if (ev.target) {
        const cat = ev.category ?? classifyToolName(ev.name);
        if (cat === "read" || cat === "write") {
          foreignTouchedFiles.add(ev.target);
        }
      }
    }
    if (ev.type === "subagent_ref") subagents += 1;
    return { ...ev, seq: idx + 1 };
  });

  const filesTouched = Array.from(
    new Set([...(fresh.meta.files_touched ?? []), ...foreignTouchedFiles]),
  )
    .sort()
    .slice(0, 200);
  const tags = Array.from(
    new Set([...(existing.meta.tags ?? []), ...(fresh.meta.tags ?? [])]),
  ).sort();

  const createdAt =
    existing.meta.created_at < fresh.meta.created_at
      ? existing.meta.created_at
      : fresh.meta.created_at;
  const updatedAt =
    existing.meta.updated_at > fresh.meta.updated_at
      ? existing.meta.updated_at
      : fresh.meta.updated_at;

  const tokensIn =
    fresh.meta.stats.tokens_in !== undefined ||
    existing.meta.stats.tokens_in !== undefined
      ? Math.max(fresh.meta.stats.tokens_in ?? 0, existing.meta.stats.tokens_in ?? 0)
      : undefined;
  const tokensOut =
    fresh.meta.stats.tokens_out !== undefined ||
    existing.meta.stats.tokens_out !== undefined
      ? Math.max(fresh.meta.stats.tokens_out ?? 0, existing.meta.stats.tokens_out ?? 0)
      : undefined;

  return {
    meta: {
      ...fresh.meta,
      created_at: createdAt,
      updated_at: updatedAt,
      ...(filesTouched.length > 0 ? { files_touched: filesTouched } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      stats: {
        events: renumbered.length,
        turns,
        tool_calls: toolCalls,
        subagents,
        ...(tokensIn !== undefined ? { tokens_in: tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokens_out: tokensOut } : {}),
      },
    },
    events: renumbered,
  };
}

/**
 * Topologically order extracted items parent-before-child so arbitrarily deep trees
 * (main -> child -> grandchild -> ...) resolve root_id and nested .subagents/ paths cleanly.
 */
function orderExtractedTopDown(extracted: ExtractedItem[]): ExtractedItem[] {
  const byNative = new Map<string, ExtractedItem>();
  for (const item of extracted) {
    byNative.set(item.raw.native_id, item);
  }

  const childrenByParent = new Map<string, ExtractedItem[]>();
  const batchRoots: ExtractedItem[] = [];

  for (const item of extracted) {
    const pid =
      item.parentNativeId && item.parentNativeId !== item.raw.native_id
        ? item.parentNativeId
        : undefined;
    if (pid && byNative.has(pid)) {
      const list = childrenByParent.get(pid) ?? [];
      list.push(item);
      childrenByParent.set(pid, list);
    } else {
      batchRoots.push(item);
    }
  }

  const ordered: ExtractedItem[] = [];
  const visited = new Set<string>();
  const queue: ExtractedItem[] = [...batchRoots];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.raw.native_id)) continue;
    visited.add(cur.raw.native_id);
    ordered.push(cur);
    for (const ch of childrenByParent.get(cur.raw.native_id) ?? []) {
      if (!visited.has(ch.raw.native_id)) {
        queue.push(ch);
      }
    }
  }

  // Append any cyclic entries deterministically so nothing is ever dropped
  for (const item of extracted) {
    if (!visited.has(item.raw.native_id)) {
      visited.add(item.raw.native_id);
      ordered.push(item);
    }
  }

  return ordered;
}

async function runCollectUnlocked(
  vaultDir: string,
  opts: CollectOptions,
): Promise<CollectReport> {
  if (!opts.dryRun) {
    initVault({ vaultDir });
  }

  const vaultCfg = loadVaultConfig(vaultDir);
  const deviceCfg = loadDeviceConfig(vaultDir);
  const profile = resolveProfile(
    opts.profile ?? vaultCfg.default_profile,
    vaultCfg.profiles,
  );
  const customRedaction: CustomRedactionRules =
    loadEffectiveRedactionRules(vaultDir);
  const watermarks = opts.dryRun ? {} : loadWatermarks(vaultDir);
  const projectRoots = opts.dryRun ? {} : loadProjectRoots(vaultDir);
  let projectRootsChanged = false;
  const recordProjectRoot = (projectId: string, repoRoot?: string): void => {
    if (opts.dryRun || !repoRoot) return;
    if (projectRoots[projectId] !== repoRoot) {
      projectRoots[projectId] = repoRoot;
      projectRootsChanged = true;
    }
  };
  const tombstones = fs.existsSync(vaultDir)
    ? loadTombstoneLookup(vaultDir)
    : buildTombstoneLookup([]);
  const existingManifest = fs.existsSync(vaultDir)
    ? opts.dryRun
      ? fs.existsSync(getManifestPath(vaultDir))
        ? readManifest(vaultDir, false)
        : scanManifestEntries(vaultDir)
      : rebuildManifest(vaultDir)
    : [];

  // Map existing sessions by `${agent}:${native_id}` and by canonical `id`
  const knownSessionByNative = new Map<
    string,
    { id: string; rel_path: string; root_id: string }
  >();
  const knownNativeById = new Map<string, string>();
  for (const m of existingManifest) {
    knownSessionByNative.set(`${m.agent}:${m.native_id}`, {
      id: m.id,
      rel_path: m.rel_path,
      root_id: m.lineage?.root_id ?? m.id,
    });
    knownNativeById.set(m.id, m.native_id);
  }

  const adapters = opts.adapters ?? getAdaptersByFilter(opts.agent);
  const byAgent: AgentCollectStats[] = [];
  const alerts: DriftAlert[] = [];
  const prevHealth = fs.existsSync(vaultDir) ? loadHealthSnapshot(vaultDir) : null;
  const NON_TRIVIAL_EMPTY_BYTES = 2048;
  const homeDir = opts.homeDir ?? os.homedir();

  for (const adapter of adapters) {
    const stat: AgentCollectStats = {
      agent: adapter.agent,
      discovered: 0,
      collected: 0,
      subagents: 0,
      skipped_unchanged: 0,
      skipped_empty: 0,
      skipped_deleted: 0,
      errors: 0,
      raw_bytes: 0,
      vault_bytes: 0,
    };
    byAgent.push(stat);

    const unknownRecordTypes: Record<string, number> = {};
    const unknownBlockTypes: Record<string, number> = {};
    let unknownSamplePath: string | undefined;
    const suspiciousEmptyPaths: string[] = [];

    const customRoots = deviceCfg.agent_roots?.[adapter.agent];
    const discoverOpts = {
      roots: customRoots,
      homeDir,
    };

    await adapter.open?.();
    try {
      const refs: NativeSessionRef[] = [];
      for await (const ref of adapter.discover(discoverOpts)) {
        refs.push(ref);
      }

      // Check for unrecognized formats (e.g. .jsonl.zst) in native directories
      if (adapter.probeUnrecognizedFiles) {
        const unrecognized = await adapter.probeUnrecognizedFiles(discoverOpts);
        if (unrecognized.length > 0) {
          alerts.push({
            severity: "warn",
            code: "UNRECOGNIZED_SESSION_FILES",
            agent: adapter.agent,
            message: `Found ${unrecognized.length} unrecognized file(s) in native sessions dir (e.g. compressed/new format).`,
            sample_path: unrecognized[0],
            details: { samples: unrecognized.slice(0, 5) },
          });
        }
      }

      // Compare against historical health baseline to catch relocated native paths
      const prevAgentHealth = prevHealth?.agents[adapter.agent];
      if (
        refs.length === 0 &&
        prevAgentHealth &&
        prevAgentHealth.discovered > 0
      ) {
        alerts.push({
          severity: "error",
          code: "SOURCE_DROPPED_TO_ZERO",
          agent: adapter.agent,
          message: `Previously discovered ${prevAgentHealth.discovered} session(s), now 0. Native storage path may have moved.`,
        });
      }

      // Sort newest first so --limit samples the freshest real sessions
      refs.sort((a, b) => b.mtime_ms - a.mtime_ms);
      const boundedRefs =
        opts.limit && opts.limit > 0 ? refs.slice(0, opts.limit) : refs;
      stat.discovered = boundedRefs.length;

      // Pass 1: incremental filter + extract
      const extracted: ExtractedItem[] = [];
      const skippedRefsByNativeId = new Map<string, NativeSessionRef>();
      const extractedNativeIds = new Set<string>();

      const extractOne = async (ref: NativeSessionRef): Promise<void> => {
        try {
          const raw = await adapter.extract(ref);
          if (!raw) {
            stat.skipped_empty += 1;
            const existing = knownSessionByNative.get(
              `${ref.agent}:${ref.native_id}`,
            );
            const hasExisting = Boolean(
              existing?.rel_path &&
                fs.existsSync(path.join(vaultDir, existing.rel_path)),
            );
            if (
              ref.size_bytes >= NON_TRIVIAL_EMPTY_BYTES ||
              (hasExisting && ref.size_bytes > 0)
            ) {
              suspiciousEmptyPaths.push(ref.source_path);
            }
            return;
          }

          // Aggregate per-file schema diagnostics
          if (raw.diagnostics) {
            const d = raw.diagnostics;
            if (d.total_lines >= 5 && d.parse_errors / d.total_lines > 0.1) {
              alerts.push({
                severity: "error",
                code: "PARSE_ERROR_SPIKE",
                agent: adapter.agent,
                message: `High JSONL parse error rate (${d.parse_errors}/${d.total_lines} lines). File format may have changed.`,
                sample_path: ref.source_path,
              });
            }
            for (const [k, cnt] of Object.entries(d.unknown_record_types)) {
              unknownRecordTypes[k] = (unknownRecordTypes[k] ?? 0) + cnt;
              if (!unknownSamplePath) unknownSamplePath = ref.source_path;
            }
            for (const [k, cnt] of Object.entries(d.unknown_block_types)) {
              unknownBlockTypes[k] = (unknownBlockTypes[k] ?? 0) + cnt;
              if (!unknownSamplePath) unknownSamplePath = ref.source_path;
            }
          }

          const canonicalId = computeSessionId(
            raw.agent,
            raw.native_id,
            ref.is_local_id
              ? { device: deviceCfg.device_id, createdAt: raw.created_at }
              : undefined,
          );
          if (
            tombstones.isSessionTombstoned(
              canonicalId,
              raw.agent,
              raw.native_id,
              ref.is_local_id,
            )
          ) {
            stat.skipped_deleted = (stat.skipped_deleted ?? 0) + 1;
            return;
          }
          const parentNativeId =
            raw.lineage?.parent_native_id ?? ref.parent_native_id;
          extracted.push({ ref, raw, canonicalId, parentNativeId });
          extractedNativeIds.add(raw.native_id);
        } catch (err) {
          stat.errors += 1;
          alerts.push({
            severity: "error",
            code: "EXTRACT_EXCEPTION",
            agent: adapter.agent,
            message: `Adapter threw while extracting session: ${err instanceof Error ? err.message : String(err)}`,
            sample_path: ref.source_path,
          });
        }
      };

      for (const ref of boundedRefs) {
        const wm = watermarks[ref.source_path];
        if (
          tombstones.isRefTombstoned(ref.agent, ref.native_id, ref.is_local_id) ||
          (wm && tombstones.ids.has(wm.canonical_id))
        ) {
          stat.skipped_deleted = (stat.skipped_deleted ?? 0) + 1;
          continue;
        }
        const vaultFilePresent =
          Boolean(wm?.skipped_empty) ||
          (Boolean(wm?.rel_path) &&
            fs.existsSync(path.join(vaultDir, wm!.rel_path)));
        const fingerprintMatches =
          (wm?.fingerprint ?? "") === (ref.fingerprint ?? "");
        if (
          !opts.force &&
          !opts.dryRun &&
          wm &&
          vaultFilePresent &&
          wm.mtime_ms === ref.mtime_ms &&
          wm.size_bytes === ref.size_bytes &&
          fingerprintMatches
        ) {
          stat.skipped_unchanged += 1;
          skippedRefsByNativeId.set(ref.native_id, ref);
          continue;
        }
        await extractOne(ref);
      }

      // Transitively re-extract skipped ancestors whenever any descendant updated so
      // inline `subagent_ref` links and summaries stay up to date at every depth.
      const refreshedAncestors = new Set<string>();
      let addedAncestors = true;
      while (addedAncestors) {
        addedAncestors = false;
        const toRefresh: string[] = [];
        for (const item of extracted) {
          const pid = item.parentNativeId;
          if (
            pid &&
            !extractedNativeIds.has(pid) &&
            !refreshedAncestors.has(pid) &&
            skippedRefsByNativeId.has(pid)
          ) {
            refreshedAncestors.add(pid);
            toRefresh.push(pid);
          }
        }
        for (const pid of toRefresh) {
          const parentRef = skippedRefsByNativeId.get(pid);
          if (!parentRef) continue;
          stat.skipped_unchanged = Math.max(0, stat.skipped_unchanged - 1);
          await extractOne(parentRef);
          addedAncestors = true;
        }
      }

      // Pass 2A: resolve the full lineage tree & planned paths top-down (roots -> children -> grandchildren)
      const topDown = orderExtractedTopDown(extracted);
      const plannedTopDown: PlannedItem[] = [];

      for (const item of topDown) {
        const parentNativeId =
          item.parentNativeId && item.parentNativeId !== item.raw.native_id
            ? item.parentNativeId
            : undefined;
        const parentKnown = parentNativeId
          ? knownSessionByNative.get(`${item.raw.agent}:${parentNativeId}`)
          : undefined;
        const parentCanonicalId = parentNativeId
          ? (parentKnown?.id ?? computeSessionId(item.raw.agent, parentNativeId))
          : undefined;
        const parentRelPath = parentKnown?.rel_path;

        const resolvedLineage: SessionMeta["lineage"] | undefined =
          parentNativeId && parentCanonicalId
            ? {
                parent_id: parentCanonicalId,
                root_id: parentKnown?.root_id ?? parentCanonicalId,
                relation: item.raw.lineage?.relation ?? "spawn",
                ...(item.raw.lineage?.spawn_call_id
                  ? { spawn_call_id: item.raw.lineage.spawn_call_id }
                  : {}),
                ...(item.raw.lineage?.role ?? item.ref.subagent_role
                  ? { role: item.raw.lineage?.role ?? item.ref.subagent_role }
                  : {}),
              }
            : undefined;

        const createdAt =
          item.raw.created_at ?? new Date(item.ref.mtime_ms).toISOString();
        const existing = knownSessionByNative.get(
          `${item.raw.agent}:${item.raw.native_id}`,
        );
        const existingOnDisk = Boolean(
          existing?.rel_path &&
            fs.existsSync(path.join(vaultDir, existing.rel_path)),
        );
        const rawHasDialogue = item.raw.events.some(
          (e) => e.type === "user" || e.type === "assistant",
        );
        const dPre = item.raw.diagnostics;
        const hasSpikePre = Boolean(
          dPre && dPre.total_lines >= 5 && dPre.parse_errors / dPre.total_lines > 0.1,
        );
        const preserveExistingPath =
          existingOnDisk &&
          ((profile.skip_empty_sessions && !rawHasDialogue) || hasSpikePre);

        const previewTitle = derivePreviewTitle(
          item.raw,
          profile,
          homeDir,
          customRedaction,
        );
        const candidateRel = buildSessionRelPath(
          {
            id: item.canonicalId,
            agent: item.raw.agent,
            created_at: createdAt,
            lineage: resolvedLineage,
            title: previewTitle,
          },
          parentRelPath,
        );
        const plannedRelPath = preserveExistingPath
          ? existing!.rel_path
          : planStableRelPath(candidateRel, existing?.rel_path);

        const rootId = resolvedLineage?.root_id ?? item.canonicalId;
        knownSessionByNative.set(`${item.raw.agent}:${item.raw.native_id}`, {
          id: item.canonicalId,
          rel_path: plannedRelPath,
          root_id: rootId,
        });
        knownNativeById.set(item.canonicalId, item.raw.native_id);

        plannedTopDown.push({
          item,
          existingRelPath: existing?.rel_path,
          plannedRelPath,
          parentNativeId,
          parentRelPath,
          resolvedLineage,
        });
      }

      // Seed childInfoByNative from existing manifest entries for this agent so that
      // when any parent (root or intermediate subagent) updates while its subagent is
      // skipped as unchanged, inline `subagent_ref` links remain intact.
      const childInfoByNative = new Map<string, ChildLinkInfo>();
      for (const m of existingManifest) {
        if (m.agent !== adapter.agent) continue;
        if (!m.lineage?.parent_id || m.lineage.relation !== "spawn") continue;
        if (tombstones.ids.has(m.id)) continue;
        const absChild = path.join(vaultDir, m.rel_path);
        if (!fs.existsSync(absChild)) continue;
        const parentNativeId = knownNativeById.get(m.lineage.parent_id) ?? "";
        childInfoByNative.set(m.native_id, {
          child_id: m.id,
          rel_path: m.rel_path,
          role: m.lineage.role,
          summary: m.summary,
          fallback_title: m.title,
          parent_native_id: parentNativeId,
          from_existing_manifest: true,
        });
      }

      const resolveChildSummaryLazy = (
        info: ChildLinkInfo,
      ): string | undefined => {
        if (info.summary) return info.summary;
        if (info.from_existing_manifest) {
          info.summary =
            deriveSubagentSummaryFromFile(path.join(vaultDir, info.rel_path)) ??
            info.fallback_title;
          info.from_existing_manifest = false;
        }
        return info.summary;
      };

      // Pass 2B: sanitize & persist bottom-up (leaves -> intermediate subagents -> roots)
      // so every level receives real relative `child_path` + summary for its spawned children.
      for (let idx = plannedTopDown.length - 1; idx >= 0; idx--) {
        const plan = plannedTopDown[idx]!;
        const { item } = plan;

        const proj = resolveProjectIdentity(
          item.raw.cwd_abs,
          deviceCfg.device_id,
        );
        recordProjectRoot(proj.project_id, proj.repo_root);

        // Attach `subagent_ref` for any discovered or previously vaulted `spawn` children
        const existingRefIds = new Set(
          item.raw.events
            .filter((e) => e.type === "subagent_ref")
            .map((e) => (e.type === "subagent_ref" ? e.child_native_id : "")),
        );
        const linkedChildren: Array<ChildLinkInfo & { child_native_id: string }> =
          [];
        for (const [childNativeId, info] of childInfoByNative) {
          if (info.parent_native_id === item.raw.native_id) {
            linkedChildren.push({ child_native_id: childNativeId, ...info });
          }
        }
        linkedChildren.sort((a, b) => a.child_id.localeCompare(b.child_id));

        const augmentedEvents = [...item.raw.events];
        for (const ch of linkedChildren) {
          if (!existingRefIds.has(ch.child_native_id)) {
            augmentedEvents.push({
              type: "subagent_ref",
              ts: item.raw.updated_at,
              child_native_id: ch.child_native_id,
              child_id: ch.child_id,
              child_path: computeRelativeChildPath(
                plan.plannedRelPath,
                ch.rel_path,
              ),
              role: ch.role,
              summary: resolveChildSummaryLazy(ch),
              status: "completed",
            });
          }
        }

        const session = sanitizeSession(
          { ...item.raw, events: augmentedEvents },
          {
            device: deviceCfg.device_id,
            project_id: proj.project_id,
            cwd_rel: proj.cwd_rel,
            repo_root: proj.repo_root,
            homeDir,
            customRedaction,
            isLocalNativeId: item.ref.is_local_id,
            resolvedLineage: plan.resolvedLineage,
            childSessionResolver: (childNativeId) => {
              const found = childInfoByNative.get(childNativeId);
              if (!found) return undefined;
              return {
                child_id: found.child_id,
                child_path: computeRelativeChildPath(
                  plan.plannedRelPath,
                  found.rel_path,
                ),
                role: found.role,
                summary: resolveChildSummaryLazy(found),
              };
            },
          },
          profile,
        );

        const existingDiskRelPath =
          plan.existingRelPath &&
          fs.existsSync(path.join(vaultDir, plan.existingRelPath))
            ? plan.existingRelPath
            : fs.existsSync(path.join(vaultDir, plan.plannedRelPath))
              ? plan.plannedRelPath
              : undefined;
        const hasExistingSnapshot = Boolean(existingDiskRelPath);

        const d = item.raw.diagnostics;
        const hasParseOrSchemaDrift = Boolean(
          d &&
            (d.parse_errors > 0 ||
              Object.keys(d.unknown_record_types).length > 0 ||
              Object.keys(d.unknown_block_types).length > 0),
        );
        const hasParseErrorSpike = Boolean(
          d && d.total_lines >= 5 && d.parse_errors / d.total_lines > 0.1,
        );

        if (!session) {
          stat.skipped_empty += 1;
          const hasDriftEvidence =
            hasParseOrSchemaDrift || !d || d.total_lines >= 50;
          const isSuspiciousEmpty =
            (item.ref.size_bytes >= NON_TRIVIAL_EMPTY_BYTES && hasDriftEvidence) ||
            (hasExistingSnapshot && item.ref.size_bytes > 0);
          if (isSuspiciousEmpty) {
            suspiciousEmptyPaths.push(item.ref.source_path);
          }

          // When parse anomalies, protocol drift, or an existing valid snapshot exist,
          // preserve the last known good snapshot on disk and DO NOT advance watermarks.
          if (
            !opts.dryRun &&
            !hasParseOrSchemaDrift &&
            !isSuspiciousEmpty &&
            !hasExistingSnapshot
          ) {
            watermarks[item.ref.source_path] = {
              mtime_ms: item.ref.mtime_ms,
              size_bytes: item.ref.size_bytes,
              ...(item.ref.fingerprint
                ? { fingerprint: item.ref.fingerprint }
                : {}),
              canonical_id: item.canonicalId,
              rel_path: "",
              skipped_empty: true,
            };
            childInfoByNative.delete(item.raw.native_id);
          }
          continue;
        }

        // Do not overwrite an existing valid snapshot with a severely corrupted partial parse
        if (hasParseErrorSpike && hasExistingSnapshot) {
          continue;
        }

        const freshLocalEids = session.events.map((e) => e.eid);
        let finalSession = session;

        // Preserve cross-device events already merged into the vaulted JSONL while
        // allowing local updates & re-redaction to replace this device's own events.
        if (existingDiskRelPath) {
          try {
            const existingParsed = parseCanonicalJsonl(
              fs.readFileSync(path.join(vaultDir, existingDiskRelPath), "utf8"),
            );
            if (existingParsed.meta.id === session.meta.id) {
              const prevWm = watermarks[item.ref.source_path];
              finalSession = mergeFreshWithExistingForeignEvents(
                session,
                existingParsed,
                prevWm?.local_eids,
                profile,
                homeDir,
                customRedaction,
              );
            }
          } catch {
            // If existing file on disk is unreadable/corrupted, fall back to freshly extracted session
          }
        }

        const finalRelPath = plan.plannedRelPath;
        const serialized = serializeCanonicalJsonl(finalSession);
        const outBytes = Buffer.byteLength(serialized, "utf8");

        if (!opts.dryRun) {
          // Re-check tombstones right before writing in case a concurrent delete happened mid-collect
          const latestTomb = loadTombstoneLookup(vaultDir);
          if (
            latestTomb.isSessionTombstoned(
              finalSession.meta.id,
              finalSession.meta.agent,
              finalSession.meta.native_id,
              item.ref.is_local_id,
            )
          ) {
            stat.skipped_deleted = (stat.skipped_deleted ?? 0) + 1;
            childInfoByNative.delete(item.raw.native_id);
            continue;
          }
          writeFileAtomic(path.join(vaultDir, finalRelPath), serialized);
          cleanupReplacedUntitledPath(
            plan.existingRelPath,
            finalRelPath,
            vaultDir,
          );
          if (!hasParseErrorSpike) {
            watermarks[item.ref.source_path] = {
              mtime_ms: item.ref.mtime_ms,
              size_bytes: item.ref.size_bytes,
              ...(item.ref.fingerprint
                ? { fingerprint: item.ref.fingerprint }
                : {}),
              canonical_id: finalSession.meta.id,
              rel_path: finalRelPath,
              local_eids: freshLocalEids,
            };
          }
        }

        stat.collected += 1;
        stat.raw_bytes += item.ref.size_bytes;
        stat.vault_bytes += outBytes;

        if (
          finalSession.meta.lineage?.relation === "spawn" &&
          plan.parentNativeId
        ) {
          stat.subagents += 1;
          childInfoByNative.set(item.raw.native_id, {
            child_id: finalSession.meta.id,
            rel_path: finalRelPath,
            role: finalSession.meta.lineage.role,
            summary: deriveSubagentSummary(finalSession),
            parent_native_id: plan.parentNativeId,
            from_existing_manifest: false,
          });
        }
      }

      // Emit aggregated schema drift alerts for this agent
      if (suspiciousEmptyPaths.length > 0) {
        alerts.push({
          severity: "error",
          code: "EMPTY_ON_NON_TRIVIAL_FILE",
          agent: adapter.agent,
          message: `${suspiciousEmptyPaths.length} non-trivial or previously collected file(s) yielded 0 user/assistant events — upstream format may have broken!`,
          sample_path: suspiciousEmptyPaths[0],
          details: {
            count: suspiciousEmptyPaths.length,
            samples: suspiciousEmptyPaths.slice(0, 3),
          },
        });
      }

      const unknownRecKeys = Object.keys(unknownRecordTypes);
      const unknownBlkKeys = Object.keys(unknownBlockTypes);
      if (unknownRecKeys.length > 0 || unknownBlkKeys.length > 0) {
        const parts: string[] = [];
        if (unknownRecKeys.length > 0) {
          parts.push(
            `record types: ${unknownRecKeys.map((k) => `${k}(${unknownRecordTypes[k]})`).join(", ")}`,
          );
        }
        if (unknownBlkKeys.length > 0) {
          parts.push(
            `content blocks: ${unknownBlkKeys.map((k) => `${k}(${unknownBlockTypes[k]})`).join(", ")}`,
          );
        }
        alerts.push({
          severity: "warn",
          code: "UNKNOWN_SCHEMA_TYPE",
          agent: adapter.agent,
          message: `Detected unrecognized schema ${parts.join(" | ")}`,
          sample_path: unknownSamplePath,
          details: {
            unknown_record_types: unknownRecordTypes,
            unknown_block_types: unknownBlockTypes,
          },
        });
      }
    } finally {
      await adapter.close?.();
    }
  }

  if (!opts.dryRun) {
    const latestTomb = loadTombstoneLookup(vaultDir);
    if (latestTomb.ids.size > 0) {
      for (const [sp, wm] of Object.entries(watermarks)) {
        if (latestTomb.ids.has(wm.canonical_id)) {
          delete watermarks[sp];
        }
      }
    }
    saveWatermarks(vaultDir, watermarks);
    if (projectRootsChanged) {
      saveProjectRoots(vaultDir, projectRoots);
    }
    rebuildManifest(vaultDir);
    saveHealthSnapshot(vaultDir, byAgent, alerts);
  }

  const totals = byAgent.reduce(
    (acc, s) => ({
      discovered: acc.discovered + s.discovered,
      collected: acc.collected + s.collected,
      subagents: acc.subagents + s.subagents,
      skipped_unchanged: acc.skipped_unchanged + s.skipped_unchanged,
      skipped_empty: acc.skipped_empty + s.skipped_empty,
      skipped_deleted: (acc.skipped_deleted ?? 0) + (s.skipped_deleted ?? 0),
      errors: acc.errors + s.errors,
      raw_bytes: acc.raw_bytes + s.raw_bytes,
      vault_bytes: acc.vault_bytes + s.vault_bytes,
    }),
    {
      discovered: 0,
      collected: 0,
      subagents: 0,
      skipped_unchanged: 0,
      skipped_empty: 0,
      skipped_deleted: 0,
      errors: 0,
      raw_bytes: 0,
      vault_bytes: 0,
    },
  );

  return {
    vault_dir: vaultDir,
    dry_run: Boolean(opts.dryRun),
    profile: profile.name,
    by_agent: byAgent,
    alerts,
    totals,
  };
}

export async function collectSessions(
  opts: CollectOptions = {},
): Promise<CollectReport> {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  if (opts.dryRun) {
    return runCollectUnlocked(vaultDir, opts);
  }
  return withVaultLock(vaultDir, "collect", () =>
    runCollectUnlocked(vaultDir, opts),
  );
}
