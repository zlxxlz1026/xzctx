import fs from "node:fs";
import {
  normalizeTags,
  parseAnnotationsJsonl,
  serializeAnnotationsJsonl,
  type CanonicalSession,
  type ManifestEntry,
  type SessionAnnotationRecord,
} from "@xzctx/contract";
import { getAnnotationsPath, writeFileAtomic } from "./config.js";
import { withVaultLockSync } from "./lock.js";
import { readManifest, resolveManifestEntryById } from "./manifest.js";

export function loadAnnotations(vaultDir: string): SessionAnnotationRecord[] {
  const p = getAnnotationsPath(vaultDir);
  if (!fs.existsSync(p)) return [];
  try {
    return parseAnnotationsJsonl(fs.readFileSync(p, "utf8"));
  } catch {
    return [];
  }
}

export function loadAnnotationMap(
  vaultDir: string,
): Map<string, SessionAnnotationRecord> {
  return new Map(loadAnnotations(vaultDir).map((r) => [r.id, r]));
}

export function saveAnnotations(
  vaultDir: string,
  records: SessionAnnotationRecord[],
): void {
  writeFileAtomic(
    getAnnotationsPath(vaultDir),
    serializeAnnotationsJsonl(records),
  );
}

/**
 * Merge native/manifest tags with user-curated annotation tags cleanly.
 */
export function mergeEffectiveTags(
  baseTags: string[] | undefined,
  annotationTags: string[] | undefined,
): string[] {
  return normalizeTags([...(baseTags ?? []), ...(annotationTags ?? [])]);
}

/**
 * Overlay a SessionAnnotationRecord onto a ManifestEntry without mutating the original object.
 */
export function applyAnnotationToEntry(
  entry: ManifestEntry,
  annotation: SessionAnnotationRecord | undefined,
): ManifestEntry {
  if (!annotation) return entry;
  const effectiveTitle = annotation.title ?? entry.title;
  const effectiveTags = mergeEffectiveTags(entry.tags, annotation.tags);
  return {
    ...entry,
    ...(effectiveTitle ? { title: effectiveTitle } : {}),
    ...(effectiveTags.length > 0 ? { tags: effectiveTags } : {}),
  };
}

/**
 * Overlay a SessionAnnotationRecord onto a CanonicalSession's metadata (in-memory only;
 * immutable session JSONL files on disk are NEVER mutated).
 */
export function applyAnnotationToSession(
  session: CanonicalSession,
  annotation: SessionAnnotationRecord | undefined,
): CanonicalSession {
  if (!annotation) return session;
  const effectiveTitle = annotation.title ?? session.meta.title;
  const effectiveTags = mergeEffectiveTags(session.meta.tags, annotation.tags);
  return {
    ...session,
    meta: {
      ...session.meta,
      ...(effectiveTitle ? { title: effectiveTitle } : {}),
      ...(effectiveTags.length > 0 ? { tags: effectiveTags } : {}),
    },
  };
}

export interface SessionAnnotationPatch {
  /** Custom title override. Pass `null` or `""` to clear override and revert to original title. */
  title?: string | null;
  /** User remark/note. Pass `null` or `""` to clear note. */
  note?: string | null;
  /** Replace user-curated tags completely (empty array clears all user tags). */
  tags?: string[];
  /** Incrementally add tags. */
  addTags?: string[];
  /** Incrementally remove tags. */
  removeTags?: string[];
}

export interface UpdateAnnotationResult {
  id: string;
  entry: ManifestEntry;
  annotation: SessionAnnotationRecord | null;
  effective_title?: string;
  original_title?: string;
  custom_title?: string;
  note?: string;
  effective_tags: string[];
  updated_at: string;
}

export function updateSessionAnnotation(
  vaultDir: string,
  idOrPrefix: string,
  patch: SessionAnnotationPatch,
): UpdateAnnotationResult {
  return withVaultLockSync(vaultDir, "annotate", () => {
    const { entry } = resolveManifestEntryById(vaultDir, idOrPrefix);
    const records = loadAnnotations(vaultDir);
    const existing = records.find((r) => r.id === entry.id);
    const now = new Date().toISOString();

    let nextTitle = existing?.title;
    let nextTitleTs = existing?.title_updated_at ?? (existing?.title ? existing.updated_at : undefined);
    if (patch.title !== undefined) {
      const cleaned = patch.title === null ? "" : patch.title.trim();
      nextTitle = cleaned || undefined;
      nextTitleTs = now;
    }

    let nextNote = existing?.note;
    let nextNoteTs = existing?.note_updated_at ?? (existing?.note ? existing.updated_at : undefined);
    if (patch.note !== undefined) {
      const cleaned = patch.note === null ? "" : patch.note.trim();
      nextNote = cleaned || undefined;
      nextNoteTs = now;
    }

    let nextTags = existing?.tags ? [...existing.tags] : [];
    let nextTagsTs = existing?.tags_updated_at ?? (existing?.tags?.length ? existing.updated_at : undefined);
    const touchesTags =
      patch.tags !== undefined ||
      (patch.addTags && patch.addTags.length > 0) ||
      (patch.removeTags && patch.removeTags.length > 0);

    if (patch.tags !== undefined) {
      nextTags = normalizeTags(patch.tags);
    }
    if (patch.addTags && patch.addTags.length > 0) {
      nextTags = normalizeTags([...nextTags, ...patch.addTags]);
    }
    if (patch.removeTags && patch.removeTags.length > 0) {
      const toRemove = new Set(normalizeTags(patch.removeTags));
      nextTags = nextTags.filter((t) => !toRemove.has(t));
    }
    if (touchesTags) {
      nextTagsTs = now;
    }

    const others = records.filter((r) => r.id !== entry.id);
    let saved: SessionAnnotationRecord | null = null;
    if (nextTitle || nextNote || nextTags.length > 0) {
      saved = {
        id: entry.id,
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(nextNote ? { note: nextNote } : {}),
        ...(nextTags.length > 0 ? { tags: nextTags } : {}),
        updated_at: now,
        ...(nextTitleTs ? { title_updated_at: nextTitleTs } : {}),
        ...(nextNoteTs ? { note_updated_at: nextNoteTs } : {}),
        ...(nextTagsTs ? { tags_updated_at: nextTagsTs } : {}),
      };
      saveAnnotations(vaultDir, [...others, saved]);
    } else if (existing) {
      saveAnnotations(vaultDir, others);
    }

    const effectiveTags = mergeEffectiveTags(entry.tags, saved?.tags);
    const effectiveTitle = saved?.title ?? entry.title;

    return {
      id: entry.id,
      entry: applyAnnotationToEntry(entry, saved ?? undefined),
      annotation: saved,
      ...(effectiveTitle ? { effective_title: effectiveTitle } : {}),
      ...(entry.title ? { original_title: entry.title } : {}),
      ...(saved?.title ? { custom_title: saved.title } : {}),
      ...(saved?.note ? { note: saved.note } : {}),
      effective_tags: effectiveTags,
      updated_at: saved?.updated_at ?? now,
    };
  });
}

/**
 * Remove the given session IDs from `annotations.jsonl` if present.
 * Only writes `annotations.jsonl` when it already exists and at least one entry is removed.
 */
export function removeAnnotationIds(
  vaultDir: string,
  ids: Iterable<string>,
): number {
  const idSet = new Set(ids);
  if (idSet.size === 0) return 0;
  const p = getAnnotationsPath(vaultDir);
  if (!fs.existsSync(p)) return 0;
  const current = loadAnnotations(vaultDir);
  const next = current.filter((a) => !idSet.has(a.id));
  const removedCount = current.length - next.length;
  if (removedCount > 0) {
    saveAnnotations(vaultDir, next);
  }
  return removedCount;
}

export interface TagStatsItem {
  tag: string;
  sessions: number;
  main_sessions: number;
}

export function listVaultTags(vaultDir: string): TagStatsItem[] {
  const manifest = readManifest(vaultDir, true);
  const annMap = loadAnnotationMap(vaultDir);
  const counts = new Map<string, TagStatsItem>();

  for (const entry of manifest) {
    const isSub = entry.lineage?.relation === "spawn";
    const tags = mergeEffectiveTags(entry.tags, annMap.get(entry.id)?.tags);
    for (const tag of tags) {
      const cur = counts.get(tag) ?? { tag, sessions: 0, main_sessions: 0 };
      cur.sessions += 1;
      if (!isSub) cur.main_sessions += 1;
      counts.set(tag, cur);
    }
  }

  return Array.from(counts.values()).sort(
    (a, b) => b.sessions - a.sessions || a.tag.localeCompare(b.tag),
  );
}
