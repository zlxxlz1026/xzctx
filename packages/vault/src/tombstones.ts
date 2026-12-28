import fs from "node:fs";
import path from "node:path";
import {
  computeSessionId,
  parseMetaLine,
  parseTombstonesJsonl,
  serializeTombstonesJsonl,
  type ManifestEntry,
  type TombstoneRecord,
} from "@xzctx/contract";
import {
  getSessionsDir,
  getTombstonesPath,
  loadDeviceConfig,
  loadWatermarks,
  saveWatermarks,
  writeFileAtomic,
} from "./config.js";
import { withVaultLockSync } from "./lock.js";
import { rebuildManifest, resolveManifestEntryById } from "./manifest.js";
import { removeAnnotationIds } from "./annotations.js";
import { removeStarIds } from "./stars.js";

export function loadTombstones(vaultDir: string): TombstoneRecord[] {
  const p = getTombstonesPath(vaultDir);
  if (!fs.existsSync(p)) return [];
  try {
    return parseTombstonesJsonl(fs.readFileSync(p, "utf8"));
  } catch {
    return [];
  }
}

export function saveTombstones(
  vaultDir: string,
  records: TombstoneRecord[],
): void {
  writeFileAtomic(getTombstonesPath(vaultDir), serializeTombstonesJsonl(records));
}

export interface TombstoneLookup {
  records: TombstoneRecord[];
  ids: Set<string>;
  nativeKeys: Set<string>;
  isRefTombstoned(agent: string, nativeId: string, isLocalId?: boolean): boolean;
  isSessionTombstoned(
    canonicalId: string,
    agent: string,
    nativeId: string,
    isLocalId?: boolean,
  ): boolean;
}

export function buildTombstoneLookup(
  records: TombstoneRecord[],
): TombstoneLookup {
  const ids = new Set<string>();
  const nativeKeys = new Set<string>();
  for (const r of records) {
    ids.add(r.id);
    nativeKeys.add(`${r.agent}:${r.native_id}`);
  }
  return {
    records,
    ids,
    nativeKeys,
    isRefTombstoned(agent: string, nativeId: string, isLocalId?: boolean): boolean {
      if (isLocalId) return false;
      const cid = computeSessionId(agent, nativeId);
      return ids.has(cid) || nativeKeys.has(`${agent}:${nativeId}`);
    },
    isSessionTombstoned(
      canonicalId: string,
      agent: string,
      nativeId: string,
      isLocalId?: boolean,
    ): boolean {
      if (ids.has(canonicalId)) return true;
      if (!isLocalId && nativeKeys.has(`${agent}:${nativeId}`)) return true;
      return false;
    },
  };
}

export function loadTombstoneLookup(vaultDir: string): TombstoneLookup {
  return buildTombstoneLookup(loadTombstones(vaultDir));
}

function walkJsonlFiles(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function readFirstLine(filePath: string): string | null {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(8192);
      const chunks: Buffer[] = [];
      let total = 0;
      while (total < 256 * 1024) {
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        const nl = slice.indexOf(10);
        if (nl !== -1) {
          chunks.push(Buffer.from(slice.subarray(0, nl)));
          break;
        }
        chunks.push(Buffer.from(slice));
        total += bytesRead;
      }
      return chunks.length > 0 ? Buffer.concat(chunks).toString("utf8").trim() : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export interface DeleteSessionResult {
  target: ManifestEntry;
  deleted: TombstoneRecord[];
  removed_paths: string[];
}

/**
 * Safely delete a session (and its linked subagents if main session) from the vault:
 * 1. Records tombstones in `<vaultDir>/tombstones.jsonl` (Git-tracked).
 * 2. Removes the `.jsonl` file(s) and `*.subagents/` folder(s) inside `sessions/`.
 * 3. Removes deleted IDs from `stars.jsonl`, prunes `.local/watermarks.json`, and rebuilds `.local/manifest.jsonl`.
 * NEVER touches native agent directories (`~/.claude`, `~/.codex`, etc.).
 */
export function deleteSession(
  vaultDir: string,
  idOrPrefix: string,
): DeleteSessionResult {
  return withVaultLockSync(vaultDir, "delete", () =>
    deleteSessionUnlocked(vaultDir, idOrPrefix),
  );
}

function deleteSessionUnlocked(
  vaultDir: string,
  idOrPrefix: string,
): DeleteSessionResult {
  const { entry: target, manifest } = resolveManifestEntryById(
    vaultDir,
    idOrPrefix,
  );
  const deviceCfg = loadDeviceConfig(vaultDir);
  const deletedAt = new Date().toISOString();

  // Build parent -> spawned subagents map from manifest for transitive descendant traversal.
  // Independent main sessions with `fork` or `continue` lineage MUST NOT be cascade-deleted.
  const spawnChildrenByParent = new Map<string, ManifestEntry[]>();
  for (const m of manifest) {
    const pid = m.lineage?.parent_id;
    if (!pid || m.lineage?.relation !== "spawn") continue;
    const list = spawnChildrenByParent.get(pid) ?? [];
    list.push(m);
    spawnChildrenByParent.set(pid, list);
  }

  const toDeleteEntries = new Map<string, ManifestEntry>();
  const queue: ManifestEntry[] = [target];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (toDeleteEntries.has(cur.id)) continue;
    toDeleteEntries.set(cur.id, cur);

    for (const ch of spawnChildrenByParent.get(cur.id) ?? []) {
      if (!toDeleteEntries.has(ch.id)) queue.push(ch);
    }
  }

  const newTombstonesMap = new Map<string, TombstoneRecord>();
  const relPathsToRemove = new Set<string>();
  const subagentDirsToRemove = new Set<string>();

  for (const e of toDeleteEntries.values()) {
    relPathsToRemove.add(e.rel_path);
    const parentId =
      e.id === target.id ? e.lineage?.parent_id : (e.lineage?.parent_id ?? target.id);
    const relation =
      e.id === target.id ? e.lineage?.relation : (e.lineage?.relation ?? "spawn");
    newTombstonesMap.set(e.id, {
      id: e.id,
      agent: e.agent,
      native_id: e.native_id,
      deleted_at: deletedAt,
      device: deviceCfg.device_id,
      ...(e.title ? { title: e.title } : {}),
      ...(parentId ? { parent_id: parentId } : {}),
      ...(relation ? { relation } : {}),
    });

    if (e.rel_path.endsWith(".jsonl")) {
      const subDirRel = `${e.rel_path.slice(0, -".jsonl".length)}.subagents`;
      const subDirAbs = path.join(vaultDir, subDirRel);
      if (fs.existsSync(subDirAbs)) {
        subagentDirsToRemove.add(subDirAbs);
        // Inspect any remaining .jsonl files inside .subagents/ so they are also tombstoned
        const diskFiles: string[] = [];
        walkJsonlFiles(subDirAbs, diskFiles);
        for (const fp of diskFiles) {
          const rel = path.relative(vaultDir, fp).split(path.sep).join("/");
          relPathsToRemove.add(rel);
          const firstLine = readFirstLine(fp);
          if (!firstLine) continue;
          try {
            const meta = parseMetaLine(firstLine);
            if (!newTombstonesMap.has(meta.id)) {
              newTombstonesMap.set(meta.id, {
                id: meta.id,
                agent: meta.agent,
                native_id: meta.native_id,
                deleted_at: deletedAt,
                device: deviceCfg.device_id,
                ...(meta.title ? { title: meta.title } : {}),
                parent_id: meta.lineage?.parent_id ?? e.id,
                relation: meta.lineage?.relation ?? "spawn",
              });
            }
          } catch {
            // ignore malformed subagent file
          }
        }
      }
    }
  }

  const newTombstones = Array.from(newTombstonesMap.values()).sort((a, b) =>
    a.id === target.id ? -1 : b.id === target.id ? 1 : a.id.localeCompare(b.id),
  );

  // Step 1: Write tombstones FIRST so a crash can never leave an untombstoned delete
  const existingTombstones = loadTombstones(vaultDir);
  saveTombstones(vaultDir, [...existingTombstones, ...newTombstones]);

  // Step 2: Remove session files & .subagents/ directories inside vaultDir/sessions
  const removedPaths: string[] = [];
  for (const rel of relPathsToRemove) {
    const abs = path.join(vaultDir, rel);
    if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
      removedPaths.push(rel);
    }
  }
  for (const subDirAbs of subagentDirsToRemove) {
    if (fs.existsSync(subDirAbs)) {
      fs.rmSync(subDirAbs, { recursive: true, force: true });
    }
  }
  // If deleting a lone subagent left its parent .subagents/ directory empty, tidy it up
  const targetParentDir = path.dirname(path.join(vaultDir, target.rel_path));
  if (
    targetParentDir.endsWith(".subagents") &&
    fs.existsSync(targetParentDir)
  ) {
    try {
      if (fs.readdirSync(targetParentDir).length === 0) {
        fs.rmdirSync(targetParentDir);
      }
    } catch {
      // ignore non-empty or already removed
    }
  }

  // Step 3: Remove deleted IDs from stars.jsonl and annotations.jsonl
  const deletedIds = new Set(newTombstones.map((t) => t.id));
  removeStarIds(vaultDir, deletedIds);
  removeAnnotationIds(vaultDir, deletedIds);

  // Step 4: Clean matching entries from .local/watermarks.json
  const watermarks = loadWatermarks(vaultDir);
  let wmChanged = false;
  for (const [sourcePath, wm] of Object.entries(watermarks)) {
    if (
      deletedIds.has(wm.canonical_id) ||
      (wm.rel_path && relPathsToRemove.has(wm.rel_path))
    ) {
      delete watermarks[sourcePath];
      wmChanged = true;
    }
  }
  if (wmChanged) {
    saveWatermarks(vaultDir, watermarks);
  }

  // Step 5: Rebuild local manifest
  rebuildManifest(vaultDir);

  return {
    target,
    deleted: newTombstones,
    removed_paths: removedPaths,
  };
}

export interface RestoreSessionResult {
  restored: TombstoneRecord[];
}

/**
 * Remove a session (and its tombstoned child subagents) from `tombstones.jsonl`
 * and clear any matching local watermarks so the next `collect` re-imports it
 * from native agent storage.
 */
export function restoreSession(
  vaultDir: string,
  idOrPrefix: string,
): RestoreSessionResult {
  return withVaultLockSync(vaultDir, "restore", () =>
    restoreSessionUnlocked(vaultDir, idOrPrefix),
  );
}

function restoreSessionUnlocked(
  vaultDir: string,
  idOrPrefix: string,
): RestoreSessionResult {
  const tombstones = loadTombstones(vaultDir);
  const needle = idOrPrefix.trim().toLowerCase();
  if (!needle) {
    throw new Error(
      `No tombstoned session matching "${idOrPrefix}" found in ${vaultDir}`,
    );
  }

  let matches = tombstones.filter(
    (t) =>
      t.id.toLowerCase() === needle ||
      t.id.toLowerCase().startsWith(needle) ||
      t.id.replace(/^ses_/, "").toLowerCase().startsWith(needle) ||
      t.native_id.toLowerCase() === needle ||
      t.native_id.toLowerCase().startsWith(needle),
  );

  if (matches.length > 1) {
    const exact = matches.filter(
      (t) =>
        t.id.toLowerCase() === needle ||
        t.native_id.toLowerCase() === needle,
    );
    if (exact.length === 1) {
      matches = exact;
    }
  }

  if (matches.length === 0) {
    throw new Error(
      `No tombstoned session matching "${idOrPrefix}" found in ${vaultDir}`,
    );
  }
  if (matches.length > 1) {
    const sample = matches
      .slice(0, 5)
      .map((m) => `${m.id} (${m.agent}, ${m.title ?? m.native_id})`)
      .join("\n  ");
    throw new Error(
      `Ambiguous tombstone prefix "${idOrPrefix}" matched ${matches.length} tombstones:\n  ${sample}`,
    );
  }

  const root = matches[0]!;
  // Mirror delete cascade semantics: only restore spawned subagents of restored sessions,
  // never independently deleted `fork` / `continue` branches or their subagents.
  const tombById = new Map<string, TombstoneRecord>(
    tombstones.map((t) => [t.id, t]),
  );
  const restoredIds = new Set<string>([root.id]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const t of tombstones) {
      if (!t.parent_id || !restoredIds.has(t.parent_id) || restoredIds.has(t.id)) {
        continue;
      }
      const parentTomb = tombById.get(t.parent_id);
      const isSpawnChild =
        t.relation !== undefined
          ? t.relation === "spawn"
          : Boolean(parentTomb && t.deleted_at === parentTomb.deleted_at);
      if (isSpawnChild) {
        restoredIds.add(t.id);
        expanded = true;
      }
    }
  }

  const restored = tombstones
    .filter((t) => restoredIds.has(t.id))
    .sort((a, b) =>
      a.id === root.id ? -1 : b.id === root.id ? 1 : a.id.localeCompare(b.id),
    );
  const remaining = tombstones.filter((t) => !restoredIds.has(t.id));

  saveTombstones(vaultDir, remaining);

  // Clear matching watermarks so normal `collect` (without --force) immediately re-collects
  const watermarks = loadWatermarks(vaultDir);
  let wmChanged = false;
  for (const [sourcePath, wm] of Object.entries(watermarks)) {
    if (restoredIds.has(wm.canonical_id)) {
      delete watermarks[sourcePath];
      wmChanged = true;
    }
  }
  if (wmChanged) {
    saveWatermarks(vaultDir, watermarks);
  }

  return { restored };
}

export interface ReconcileTombstonesResult {
  removed_paths: string[];
  removed_stars: number;
  removed_annotations: number;
  pruned_watermarks: number;
}

/**
 * Reconcile local vault files, `stars.jsonl`, and `.local/watermarks.json` against
 * `tombstones.jsonl` (typically right after pulling/merging from a Git remote):
 * 1. Removes any `sessions/**\/*.jsonl` whose `meta.id` is tombstoned (and empty `.subagents/` dirs).
 * 2. Removes tombstoned IDs from `stars.jsonl` so no dangling stars linger across devices.
 * 3. Prunes `.local/watermarks.json` entries for tombstoned sessions or missing vault files so
 *    subsequent `restore` + `collect` never stalls on stale watermarks.
 */
export function reconcileTombstones(
  vaultDir: string,
): ReconcileTombstonesResult {
  const tombstones = loadTombstoneLookup(vaultDir);
  const removedPaths: string[] = [];

  if (tombstones.ids.size > 0) {
    const sessionsDir = getSessionsDir(vaultDir);
    const files: string[] = [];
    walkJsonlFiles(sessionsDir, files);
    const parentDirsToTidy = new Set<string>();

    for (const fp of files) {
      const firstLine = readFirstLine(fp);
      if (!firstLine) continue;
      let metaId: string;
      try {
        metaId = parseMetaLine(firstLine).id;
      } catch {
        continue;
      }
      if (!tombstones.ids.has(metaId)) continue;

      const rel = path.relative(vaultDir, fp).split(path.sep).join("/");
      try {
        fs.unlinkSync(fp);
        removedPaths.push(rel);
      } catch {
        continue;
      }

      const parentDir = path.dirname(fp);
      if (parentDir.endsWith(".subagents")) {
        parentDirsToTidy.add(parentDir);
      }
      if (fp.endsWith(".jsonl")) {
        const subDir = `${fp.slice(0, -".jsonl".length)}.subagents`;
        if (fs.existsSync(subDir)) {
          parentDirsToTidy.add(subDir);
        }
      }
    }

    for (const dir of parentDirsToTidy) {
      if (!fs.existsSync(dir)) continue;
      try {
        if (fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // ignore non-empty or already removed
      }
    }
  }

  const removedStars =
    tombstones.ids.size > 0 ? removeStarIds(vaultDir, tombstones.ids) : 0;
  const removedAnnotations =
    tombstones.ids.size > 0 ? removeAnnotationIds(vaultDir, tombstones.ids) : 0;

  const watermarks = loadWatermarks(vaultDir);
  let prunedWatermarks = 0;
  for (const [sourcePath, wm] of Object.entries(watermarks)) {
    const isTombstoned = tombstones.ids.has(wm.canonical_id);
    const isMissingFile =
      !wm.skipped_empty &&
      Boolean(wm.rel_path) &&
      !fs.existsSync(path.join(vaultDir, wm.rel_path));
    if (isTombstoned || isMissingFile) {
      delete watermarks[sourcePath];
      prunedWatermarks += 1;
    }
  }
  if (prunedWatermarks > 0) {
    saveWatermarks(vaultDir, watermarks);
  }

  return {
    removed_paths: removedPaths,
    removed_stars: removedStars,
    removed_annotations: removedAnnotations,
    pruned_watermarks: prunedWatermarks,
  };
}
