import fs from "node:fs";
import path from "node:path";
import {
  mergeCanonicalJsonl,
  parseMetaLine,
  serializeCanonicalJsonl,
  type ManifestEntry,
} from "@xzctx/contract";
import { getManifestPath, getSessionsDir, writeFileAtomic } from "./config.js";
import { withVaultLockSync } from "./lock.js";

/**
 * Read only Line 1 of a UTF-8 JSONL file without loading the entire file into memory.
 */
function readFirstLineSync(filePath: string): string | null {
  const fd = fs.openSync(filePath, "r");
  try {
    const chunkSize = 8192;
    const chunks: Buffer[] = [];
    let totalLen = 0;
    const buf = Buffer.allocUnsafe(chunkSize);

    while (totalLen < 256 * 1024) {
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(10); // '\n'
      if (nl !== -1) {
        chunks.push(Buffer.from(slice.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(slice));
      totalLen += bytesRead;
    }

    if (chunks.length === 0) return null;
    return Buffer.concat(chunks).toString("utf8").trim();
  } finally {
    fs.closeSync(fd);
  }
}

function walkJsonlSync(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlSync(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function isValidManifestEntryFast(obj: unknown): obj is ManifestEntry {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const r = obj as Record<string, unknown>;
  if (
    typeof r.id !== "string" ||
    typeof r.native_id !== "string" ||
    typeof r.agent !== "string" ||
    typeof r.device !== "string" ||
    typeof r.project_id !== "string" ||
    typeof r.created_at !== "string" ||
    typeof r.updated_at !== "string" ||
    typeof r.rel_path !== "string" ||
    typeof r.file_bytes !== "number"
  ) {
    return false;
  }
  const st = r.stats as Record<string, unknown> | undefined;
  if (
    !st ||
    typeof st !== "object" ||
    typeof st.events !== "number" ||
    typeof st.turns !== "number" ||
    typeof st.tool_calls !== "number" ||
    typeof st.subagents !== "number"
  ) {
    return false;
  }
  return true;
}

export interface RebuildManifestOptions {
  /** Force re-reading Line 1 of every JSONL file instead of skipping stat-unchanged entries. */
  full?: boolean;
}

/**
 * Incrementally refresh `.local/manifest.jsonl` from `sessions/**\/*.jsonl`.
 * Files whose `(file_bytes, file_mtime_ms)` match the cached manifest entry are reused
 * without re-opening or re-parsing JSON, keeping no-op updates fast at 10k+ sessions.
 */
/**
 * Read-only scan of `sessions/**\/*.jsonl` Line 1 metadata without writing `.local/manifest.jsonl`.
 * Used by dry-run collection when `.local/manifest.jsonl` has not been built yet (e.g. fresh Git clone).
 */
export function scanManifestEntries(vaultDir: string): ManifestEntry[] {
  const sessionsDir = getSessionsDir(vaultDir);
  const files: string[] = [];
  walkJsonlSync(sessionsDir, files);

  const entries: ManifestEntry[] = [];
  for (const filePath of files) {
    try {
      const stat = fs.statSync(filePath);
      const relPath = path.relative(vaultDir, filePath).split(path.sep).join("/");
      const firstLine = readFirstLineSync(filePath);
      if (!firstLine) continue;
      const meta = parseMetaLine(firstLine);
      entries.push({
        id: meta.id,
        native_id: meta.native_id,
        agent: meta.agent,
        device: meta.device,
        project_id: meta.project_id,
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.git_branch ? { git_branch: meta.git_branch } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        ...(meta.summary ? { summary: meta.summary } : {}),
        ...(meta.tags ? { tags: meta.tags } : {}),
        ...(meta.files_touched ? { files_touched: meta.files_touched } : {}),
        ...(meta.lineage ? { lineage: meta.lineage } : {}),
        stats: meta.stats,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        rel_path: relPath,
        file_bytes: stat.size,
        file_mtime_ms: stat.mtimeMs,
      });
    } catch {
      // Skip malformed files gracefully
    }
  }
  entries.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return entries;
}

export function rebuildManifest(
  vaultDir: string,
  opts: RebuildManifestOptions = {},
): ManifestEntry[] {
  return withVaultLockSync(vaultDir, "manifest", () => {
    const manifestPath = getManifestPath(vaultDir);
    const hadManifest = fs.existsSync(manifestPath);
    const existingByRelPath = new Map<string, ManifestEntry>();

    if (!opts.full && hadManifest) {
      for (const prev of readManifest(vaultDir, false)) {
        existingByRelPath.set(prev.rel_path, prev);
      }
    }

    const sessionsDir = getSessionsDir(vaultDir);
    const files: string[] = [];
    walkJsonlSync(sessionsDir, files);

    const entries: ManifestEntry[] = [];
    const seenRelPaths = new Set<string>();
    let changed = !hadManifest || Boolean(opts.full);

    for (const filePath of files) {
      try {
        const stat = fs.statSync(filePath);
        const relPath = path.relative(vaultDir, filePath).split(path.sep).join("/");
        seenRelPaths.add(relPath);

        const prev = existingByRelPath.get(relPath);
        if (
          prev &&
          prev.file_bytes === stat.size &&
          prev.file_mtime_ms !== undefined &&
          Math.abs(prev.file_mtime_ms - stat.mtimeMs) < 1
        ) {
          entries.push(prev);
          continue;
        }

        const firstLine = readFirstLineSync(filePath);
        if (!firstLine) continue;
        const meta = parseMetaLine(firstLine);
        changed = true;
        entries.push({
          id: meta.id,
          native_id: meta.native_id,
          agent: meta.agent,
          device: meta.device,
          project_id: meta.project_id,
          ...(meta.model ? { model: meta.model } : {}),
          ...(meta.git_branch ? { git_branch: meta.git_branch } : {}),
          ...(meta.title ? { title: meta.title } : {}),
          ...(meta.summary ? { summary: meta.summary } : {}),
          ...(meta.tags ? { tags: meta.tags } : {}),
          ...(meta.files_touched ? { files_touched: meta.files_touched } : {}),
          ...(meta.lineage ? { lineage: meta.lineage } : {}),
          stats: meta.stats,
          created_at: meta.created_at,
          updated_at: meta.updated_at,
          rel_path: relPath,
          file_bytes: stat.size,
          file_mtime_ms: stat.mtimeMs,
        });
      } catch {
        // Skip malformed files gracefully
      }
    }

    if (!changed && seenRelPaths.size !== existingByRelPath.size) {
      changed = true;
    }

    entries.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    if (changed) {
      const payload =
        entries.length > 0
          ? `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`
          : "";
      writeFileAtomic(manifestPath, payload);
    }
    return entries;
  });
}

export function readManifest(
  vaultDir: string,
  autoBuild = true,
): ManifestEntry[] {
  const mp = getManifestPath(vaultDir);
  if (!fs.existsSync(mp)) {
    return autoBuild ? rebuildManifest(vaultDir) : [];
  }
  const content = fs.readFileSync(mp, "utf8");
  const out: ManifestEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (isValidManifestEntryFast(parsed)) {
        out.push(parsed);
      }
    } catch {
      // ignore corrupted line
    }
  }
  return out;
}

function hasTitleSlug(relPath: string): boolean {
  const base = path.posix.basename(relPath, ".jsonl");
  return base.split("__").length >= 3;
}

export interface DeduplicateSessionsResult {
  merged_ids: string[];
  kept_paths: string[];
  removed_paths: string[];
}

/**
 * Reconcile duplicate `.jsonl` files sharing the same `meta.id` (e.g. when Device A
 * collected a session untitled and Device B collected the same session titled before syncing).
 * Merges their events via `mergeCanonicalJsonl`, keeps the canonical titled path, and
 * removes duplicate file(s) so `resolveManifestEntryById` never hits permanent ambiguity.
 */
export function deduplicateVaultSessionFiles(
  vaultDir: string,
): DeduplicateSessionsResult {
  const sessionsDir = getSessionsDir(vaultDir);
  const files: string[] = [];
  walkJsonlSync(sessionsDir, files);

  const byId = new Map<
    string,
    Array<{ absPath: string; relPath: string; updatedAt: string; titled: boolean }>
  >();

  for (const absPath of files) {
    try {
      const firstLine = readFirstLineSync(absPath);
      if (!firstLine) continue;
      const meta = parseMetaLine(firstLine);
      const relPath = path.relative(vaultDir, absPath).split(path.sep).join("/");
      const list = byId.get(meta.id) ?? [];
      list.push({
        absPath,
        relPath,
        updatedAt: meta.updated_at,
        titled: hasTitleSlug(relPath),
      });
      byId.set(meta.id, list);
    } catch {
      // ignore malformed
    }
  }

  const mergedIds: string[] = [];
  const keptPaths: string[] = [];
  const removedPaths: string[] = [];

  for (const [id, group] of byId) {
    if (group.length <= 1) continue;

    // Prefer titled filename, then newer updated_at, then lexicographically stable relPath
    group.sort((a, b) => {
      if (a.titled !== b.titled) return a.titled ? -1 : 1;
      if (a.updatedAt !== b.updatedAt) {
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      return a.relPath.localeCompare(b.relPath);
    });

    const winner = group[0]!;
    let mergedText = fs.readFileSync(winner.absPath, "utf8");
    const losers = group.slice(1);

    for (const loser of losers) {
      try {
        const loserText = fs.readFileSync(loser.absPath, "utf8");
        const merged = mergeCanonicalJsonl(mergedText, loserText);
        mergedText = serializeCanonicalJsonl(merged);
      } catch {
        // Keep surviving mergedText if one duplicate is malformed
      }
    }

    writeFileAtomic(winner.absPath, mergedText);
    keptPaths.push(winner.relPath);
    mergedIds.push(id);

    for (const loser of losers) {
      if (fs.existsSync(loser.absPath)) {
        fs.unlinkSync(loser.absPath);
      }
      removedPaths.push(loser.relPath);
      const parentDir = path.dirname(loser.absPath);
      if (parentDir.endsWith(".subagents") && fs.existsSync(parentDir)) {
        try {
          if (fs.readdirSync(parentDir).length === 0) {
            fs.rmdirSync(parentDir);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    merged_ids: mergedIds,
    kept_paths: keptPaths,
    removed_paths: removedPaths,
  };
}

export function resolveManifestEntryById(
  vaultDir: string,
  idOrPrefix: string,
): { entry: ManifestEntry; abs_path: string; manifest: ManifestEntry[] } {
  const manifest = readManifest(vaultDir, true);
  const needle = idOrPrefix.trim().toLowerCase();
  if (!needle) {
    throw new Error(`No session matching "${idOrPrefix}" found in ${vaultDir}`);
  }
  let matches = manifest.filter(
    (e) =>
      e.id.toLowerCase() === needle ||
      e.id.toLowerCase().startsWith(needle) ||
      e.id.replace(/^ses_/, "").toLowerCase().startsWith(needle) ||
      e.native_id.toLowerCase() === needle ||
      e.native_id.toLowerCase().startsWith(needle),
  );

  if (matches.length > 1) {
    const exact = matches.filter(
      (e) =>
        e.id.toLowerCase() === needle ||
        e.native_id.toLowerCase() === needle,
    );
    if (exact.length === 1) {
      matches = exact;
    }
  }

  if (matches.length === 0) {
    throw new Error(`No session matching "${idOrPrefix}" found in ${vaultDir}`);
  }
  if (matches.length > 1) {
    const sample = matches
      .slice(0, 5)
      .map((m) => `${m.id} (${m.agent}, ${m.title ?? m.rel_path})`)
      .join("\n  ");
    throw new Error(
      `Ambiguous session prefix "${idOrPrefix}" matched ${matches.length} sessions:\n  ${sample}`,
    );
  }

  const entry = matches[0]!;
  return {
    entry,
    abs_path: path.join(vaultDir, entry.rel_path),
    manifest,
  };
}
