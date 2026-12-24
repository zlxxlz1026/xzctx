import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSessionRelPath,
  cleanSessionTitle,
  cleanText,
  computeRelativeChildPath,
  computeSessionId,
  parseCanonicalJsonl,
  resolveProfile,
  resolveProjectIdentity,
  sanitizeSession,
  serializeCanonicalJsonl,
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
  initVault,
  loadDeviceConfig,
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
import { readManifest, rebuildManifest } from "./manifest.js";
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

  const firstUser = raw.events.find(
    (e): e is Extract<typeof e, { type: "user" }> =>
      e.type === "user" && e.text.trim().length > 0,
  )?.text;
  if (!firstUser) return undefined;
  return cleanSessionTitle(
    cleanText(firstUser, profile, homeDir, customRedaction),
  );
}

function chooseStableRelPath(
  candidateRelPath: string,
  existingRelPath: string | undefined,
  vaultDir: string,
  dryRun: boolean,
): string {
  if (!existingRelPath || existingRelPath === candidateRelPath) {
    return candidateRelPath;
  }
  // Once a session already has a titled path on disk, keep it stable to avoid Git rename churn
  if (filenameHasTitleSlug(existingRelPath)) {
    return existingRelPath;
  }
  // Upgrading an untitled file to a titled filename: remove the old file to guarantee 1 file per session
  if (!dryRun) {
    const oldAbs = path.join(vaultDir, existingRelPath);
    if (fs.existsSync(oldAbs)) {
      try {
        fs.unlinkSync(oldAbs);
      } catch {
        // ignore
      }
    }
  }
  return candidateRelPath;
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
  const customRedaction: CustomRedactionRules = {
    patterns: vaultCfg.redact_patterns,
    literals: vaultCfg.redact_literals,
  };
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
    ? readManifest(vaultDir, false)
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
            if (ref.size_bytes >= NON_TRIVIAL_EMPTY_BYTES) {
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

      // If a child subagent was newly updated while its parent was skipped as unchanged,
      // re-extract the parent too so its inline `subagent_ref` stays completely up to date.
      const parentsToRefresh = new Set<string>();
      for (const item of extracted) {
        if (
          item.parentNativeId &&
          !extractedNativeIds.has(item.parentNativeId) &&
          skippedRefsByNativeId.has(item.parentNativeId)
        ) {
          parentsToRefresh.add(item.parentNativeId);
        }
      }
      for (const pid of parentsToRefresh) {
        const parentRef = skippedRefsByNativeId.get(pid);
        if (!parentRef) continue;
        stat.skipped_unchanged = Math.max(0, stat.skipped_unchanged - 1);
        await extractOne(parentRef);
      }

      // Separate top-level main sessions from spawned/forked children
      const mains = extracted.filter((x) => !x.parentNativeId);
      const children = extracted.filter((x) => Boolean(x.parentNativeId));

      // Pre-register main paths so children can cluster right into `<main>.subagents/`
      const mainRelPathByNative = new Map<string, string>();
      const mainIdByNative = new Map<string, string>();

      for (const item of mains) {
        const createdAt =
          item.raw.created_at ?? new Date(item.ref.mtime_ms).toISOString();
        const existing = knownSessionByNative.get(
          `${item.raw.agent}:${item.raw.native_id}`,
        );
        const candidateRel = buildSessionRelPath({
          id: item.canonicalId,
          agent: item.raw.agent,
          created_at: createdAt,
          title: derivePreviewTitle(
            item.raw,
            profile,
            homeDir,
            customRedaction,
          ),
        });
        const relPath = chooseStableRelPath(
          candidateRel,
          existing?.rel_path,
          vaultDir,
          Boolean(opts.dryRun),
        );
        mainRelPathByNative.set(item.raw.native_id, relPath);
        mainIdByNative.set(item.raw.native_id, item.canonicalId);
        knownSessionByNative.set(`${item.raw.agent}:${item.raw.native_id}`, {
          id: item.canonicalId,
          rel_path: relPath,
          root_id: item.canonicalId,
        });
        knownNativeById.set(item.canonicalId, item.raw.native_id);
      }

      // Seed childInfoByNative from existing manifest entries for this agent so that
      // when a parent updates while its subagent is skipped as unchanged, parent
      // `subagent_ref` links (child_path, role, summary) remain intact instead of breaking.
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

      // Pass 2A: sanitize & persist child/subagent sessions first so parents get real child_path + summary
      for (const item of children) {
        const parentNativeId = item.parentNativeId!;
        const parentKnown = knownSessionByNative.get(
          `${item.raw.agent}:${parentNativeId}`,
        );
        const parentCanonicalId =
          mainIdByNative.get(parentNativeId) ??
          parentKnown?.id ??
          computeSessionId(item.raw.agent, parentNativeId);
        const parentRelPath =
          mainRelPathByNative.get(parentNativeId) ?? parentKnown?.rel_path;

        const proj = resolveProjectIdentity(
          item.raw.cwd_abs,
          deviceCfg.device_id,
        );
        recordProjectRoot(proj.project_id, proj.repo_root);
        const resolvedLineage: SessionMeta["lineage"] = {
          parent_id: parentCanonicalId,
          root_id: parentKnown?.root_id ?? parentCanonicalId,
          relation: item.raw.lineage?.relation ?? "spawn",
          ...(item.raw.lineage?.spawn_call_id
            ? { spawn_call_id: item.raw.lineage.spawn_call_id }
            : {}),
          ...(item.raw.lineage?.role ?? item.ref.subagent_role
            ? { role: item.raw.lineage?.role ?? item.ref.subagent_role }
            : {}),
        };

        const session = sanitizeSession(
          item.raw,
          {
            device: deviceCfg.device_id,
            project_id: proj.project_id,
            cwd_rel: proj.cwd_rel,
            repo_root: proj.repo_root,
            homeDir,
            customRedaction,
            isLocalNativeId: item.ref.is_local_id,
            resolvedLineage,
          },
          profile,
        );

        if (!session) {
          stat.skipped_empty += 1;
          const d = item.raw.diagnostics;
          const hasDriftEvidence =
            !d ||
            d.total_lines >= 50 ||
            d.parse_errors > 0 ||
            Object.keys(d.unknown_record_types).length > 0 ||
            Object.keys(d.unknown_block_types).length > 0;
          if (item.ref.size_bytes >= NON_TRIVIAL_EMPTY_BYTES && hasDriftEvidence) {
            suspiciousEmptyPaths.push(item.ref.source_path);
          }
          if (!opts.dryRun) {
            const existingChild = knownSessionByNative.get(
              `${item.raw.agent}:${item.raw.native_id}`,
            );
            if (existingChild?.rel_path) {
              const oldAbs = path.join(vaultDir, existingChild.rel_path);
              if (fs.existsSync(oldAbs)) {
                try {
                  fs.unlinkSync(oldAbs);
                } catch {
                  // ignore
                }
              }
            }
            watermarks[item.ref.source_path] = {
              mtime_ms: item.ref.mtime_ms,
              size_bytes: item.ref.size_bytes,
              ...(item.ref.fingerprint ? { fingerprint: item.ref.fingerprint } : {}),
              canonical_id: item.canonicalId,
              rel_path: "",
              skipped_empty: true,
            };
          }
          childInfoByNative.delete(item.raw.native_id);
          continue;
        }

        const existingChild = knownSessionByNative.get(
          `${item.raw.agent}:${item.raw.native_id}`,
        );
        const relPath = chooseStableRelPath(
          buildSessionRelPath(session.meta, parentRelPath),
          existingChild?.rel_path,
          vaultDir,
          Boolean(opts.dryRun),
        );
        const serialized = serializeCanonicalJsonl(session);
        const outBytes = Buffer.byteLength(serialized, "utf8");

        if (!opts.dryRun) {
          // Re-check tombstones right before writing in case a concurrent delete happened mid-collect
          const latestTomb = loadTombstoneLookup(vaultDir);
          if (
            latestTomb.isSessionTombstoned(
              session.meta.id,
              session.meta.agent,
              session.meta.native_id,
              item.ref.is_local_id,
            )
          ) {
            stat.skipped_deleted = (stat.skipped_deleted ?? 0) + 1;
            childInfoByNative.delete(item.raw.native_id);
            continue;
          }
          writeFileAtomic(path.join(vaultDir, relPath), serialized);
          watermarks[item.ref.source_path] = {
            mtime_ms: item.ref.mtime_ms,
            size_bytes: item.ref.size_bytes,
            ...(item.ref.fingerprint ? { fingerprint: item.ref.fingerprint } : {}),
            canonical_id: session.meta.id,
            rel_path: relPath,
          };
        }

        stat.collected += 1;
        stat.subagents += 1;
        stat.raw_bytes += item.ref.size_bytes;
        stat.vault_bytes += outBytes;

        childInfoByNative.set(item.raw.native_id, {
          child_id: session.meta.id,
          rel_path: relPath,
          role: session.meta.lineage?.role,
          summary: deriveSubagentSummary(session),
          parent_native_id: parentNativeId,
          from_existing_manifest: false,
        });
      }

      // Group known + newly collected children by parent native id so parents without inline refs
      // (or parents updated while their children remained unchanged) preserve complete links.
      const childrenByParentNative = new Map<
        string,
        Array<ChildLinkInfo & { child_native_id: string }>
      >();
      for (const [childNativeId, info] of childInfoByNative) {
        if (!info.parent_native_id) continue;
        const list = childrenByParentNative.get(info.parent_native_id) ?? [];
        list.push({ child_native_id: childNativeId, ...info });
        childrenByParentNative.set(info.parent_native_id, list);
      }

      const resolveChildSummaryLazy = (info: ChildLinkInfo): string | undefined => {
        if (info.summary) return info.summary;
        if (info.from_existing_manifest) {
          info.summary =
            deriveSubagentSummaryFromFile(path.join(vaultDir, info.rel_path)) ??
            info.fallback_title;
          info.from_existing_manifest = false;
        }
        return info.summary;
      };

      // Pass 2B: sanitize & persist main sessions with resolved relative subagent paths
      for (const item of mains) {
        const parentRelPath = mainRelPathByNative.get(item.raw.native_id)!;
        const proj = resolveProjectIdentity(
          item.raw.cwd_abs,
          deviceCfg.device_id,
        );
        recordProjectRoot(proj.project_id, proj.repo_root);

        // Ensure any discovered or previously vaulted children for this parent are referenced
        const existingRefIds = new Set(
          item.raw.events
            .filter((e) => e.type === "subagent_ref")
            .map((e) => (e.type === "subagent_ref" ? e.child_native_id : "")),
        );
        const linkedChildren =
          childrenByParentNative.get(item.raw.native_id) ?? [];
        const augmentedEvents = [...item.raw.events];
        for (const ch of linkedChildren) {
          if (!existingRefIds.has(ch.child_native_id)) {
            augmentedEvents.push({
              type: "subagent_ref",
              ts: item.raw.updated_at,
              child_native_id: ch.child_native_id,
              child_id: ch.child_id,
              child_path: computeRelativeChildPath(parentRelPath, ch.rel_path),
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
            childSessionResolver: (childNativeId) => {
              const found = childInfoByNative.get(childNativeId);
              if (!found) return undefined;
              return {
                child_id: found.child_id,
                child_path: computeRelativeChildPath(parentRelPath, found.rel_path),
                role: found.role,
                summary: resolveChildSummaryLazy(found),
              };
            },
          },
          profile,
        );

        if (!session) {
          stat.skipped_empty += 1;
          const d = item.raw.diagnostics;
          const hasDriftEvidence =
            !d ||
            d.total_lines >= 50 ||
            d.parse_errors > 0 ||
            Object.keys(d.unknown_record_types).length > 0 ||
            Object.keys(d.unknown_block_types).length > 0;
          if (item.ref.size_bytes >= NON_TRIVIAL_EMPTY_BYTES && hasDriftEvidence) {
            suspiciousEmptyPaths.push(item.ref.source_path);
          }
          if (!opts.dryRun) {
            const oldAbs = path.join(vaultDir, parentRelPath);
            if (fs.existsSync(oldAbs)) {
              try {
                fs.unlinkSync(oldAbs);
              } catch {
                // ignore
              }
            }
            watermarks[item.ref.source_path] = {
              mtime_ms: item.ref.mtime_ms,
              size_bytes: item.ref.size_bytes,
              ...(item.ref.fingerprint ? { fingerprint: item.ref.fingerprint } : {}),
              canonical_id: item.canonicalId,
              rel_path: "",
              skipped_empty: true,
            };
          }
          continue;
        }

        const finalRelPath = chooseStableRelPath(
          buildSessionRelPath(session.meta),
          parentRelPath,
          vaultDir,
          Boolean(opts.dryRun),
        );
        const serialized = serializeCanonicalJsonl(session);
        const outBytes = Buffer.byteLength(serialized, "utf8");

        if (!opts.dryRun) {
          const latestTomb = loadTombstoneLookup(vaultDir);
          if (
            latestTomb.isSessionTombstoned(
              session.meta.id,
              session.meta.agent,
              session.meta.native_id,
              item.ref.is_local_id,
            )
          ) {
            stat.skipped_deleted = (stat.skipped_deleted ?? 0) + 1;
            continue;
          }
          writeFileAtomic(path.join(vaultDir, finalRelPath), serialized);
          watermarks[item.ref.source_path] = {
            mtime_ms: item.ref.mtime_ms,
            size_bytes: item.ref.size_bytes,
            ...(item.ref.fingerprint ? { fingerprint: item.ref.fingerprint } : {}),
            canonical_id: session.meta.id,
            rel_path: finalRelPath,
          };
        }

        stat.collected += 1;
        stat.raw_bytes += item.ref.size_bytes;
        stat.vault_bytes += outBytes;
      }

      // Emit aggregated schema drift alerts for this agent
      if (suspiciousEmptyPaths.length > 0) {
        alerts.push({
          severity: "error",
          code: "EMPTY_ON_NON_TRIVIAL_FILE",
          agent: adapter.agent,
          message: `${suspiciousEmptyPaths.length} non-trivial file(s) (>=2KB) yielded 0 user/assistant events — upstream format may have broken!`,
          sample_path: suspiciousEmptyPaths[0],
          details: { count: suspiciousEmptyPaths.length, samples: suspiciousEmptyPaths.slice(0, 3) },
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
