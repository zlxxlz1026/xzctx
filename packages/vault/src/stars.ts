import fs from "node:fs";
import {
  parseStarsJsonl,
  serializeStarsJsonl,
  type ManifestEntry,
  type StarRecord,
} from "@xzctx/contract";
import { getStarsPath, writeFileAtomic } from "./config.js";
import { withVaultLockSync } from "./lock.js";
import { resolveManifestEntryById } from "./manifest.js";

export function loadStars(vaultDir: string): StarRecord[] {
  const p = getStarsPath(vaultDir);
  if (!fs.existsSync(p)) return [];
  try {
    return parseStarsJsonl(fs.readFileSync(p, "utf8"));
  } catch {
    return [];
  }
}

export function loadStarMap(vaultDir: string): Map<string, StarRecord> {
  return new Map(loadStars(vaultDir).map((r) => [r.id, r]));
}

export function saveStars(vaultDir: string, records: StarRecord[]): void {
  writeFileAtomic(getStarsPath(vaultDir), serializeStarsJsonl(records));
}

export interface StarSessionResult {
  entry: ManifestEntry;
  record: StarRecord;
  already_starred: boolean;
}

export function starSession(
  vaultDir: string,
  idOrPrefix: string,
): StarSessionResult {
  return withVaultLockSync(vaultDir, "star", () => {
    const { entry } = resolveManifestEntryById(vaultDir, idOrPrefix);
    const stars = loadStars(vaultDir);
    const existing = stars.find((s) => s.id === entry.id);
    if (existing) {
      return { entry, record: existing, already_starred: true };
    }
    const record: StarRecord = {
      id: entry.id,
      starred_at: new Date().toISOString(),
    };
    saveStars(vaultDir, [...stars, record]);
    return { entry, record, already_starred: false };
  });
}

export interface UnstarSessionResult {
  id: string;
  removed: boolean;
  entry?: ManifestEntry;
}

export function unstarSession(
  vaultDir: string,
  idOrPrefix: string,
): UnstarSessionResult {
  return withVaultLockSync(vaultDir, "unstar", () => {
    const stars = loadStars(vaultDir);
    let targetId: string;
    let resolvedEntry: ManifestEntry | undefined;

    try {
      const { entry } = resolveManifestEntryById(vaultDir, idOrPrefix);
      targetId = entry.id;
      resolvedEntry = entry;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.startsWith("No session matching")) {
        throw err;
      }
      const needle = idOrPrefix.trim().toLowerCase();
      const starMatches = needle
        ? stars.filter(
            (s) =>
              s.id.toLowerCase() === needle ||
              s.id.toLowerCase().startsWith(needle) ||
              s.id.replace(/^ses_/, "").toLowerCase().startsWith(needle),
          )
        : [];
      if (starMatches.length === 0) {
        throw err;
      }
      if (starMatches.length > 1) {
        const sample = starMatches
          .slice(0, 5)
          .map((m) => m.id)
          .join("\n  ");
        throw new Error(
          `Ambiguous session prefix "${idOrPrefix}" matched ${starMatches.length} starred sessions:\n  ${sample}`,
        );
      }
      targetId = starMatches[0]!.id;
    }

    const next = stars.filter((s) => s.id !== targetId);
    const removed = next.length !== stars.length;
    if (removed) {
      saveStars(vaultDir, next);
    }
    return {
      id: targetId,
      removed,
      ...(resolvedEntry ? { entry: resolvedEntry } : {}),
    };
  });
}

/**
 * Remove the given session IDs from `stars.jsonl` if present.
 * Only writes `stars.jsonl` when it already exists and at least one entry is removed.
 */
export function removeStarIds(
  vaultDir: string,
  ids: Iterable<string>,
): number {
  const idSet = new Set(ids);
  if (idSet.size === 0) return 0;
  const p = getStarsPath(vaultDir);
  if (!fs.existsSync(p)) return 0;
  const current = loadStars(vaultDir);
  const next = current.filter((s) => !idSet.has(s.id));
  const removedCount = current.length - next.length;
  if (removedCount > 0) {
    saveStars(vaultDir, next);
  }
  return removedCount;
}
