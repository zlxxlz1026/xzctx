import {
  CanonicalEventSchema,
  SessionMetaSchema,
  StarRecordSchema,
  TombstoneRecordSchema,
  type CanonicalEvent,
  type CanonicalSession,
  type SessionMeta,
  type StarRecord,
  type TombstoneRecord,
} from "./schema.js";

/**
 * Serialize a CanonicalSession into strict single-line-per-record UTF-8 JSONL.
 * Line 1 is always `meta`; Lines 2+ are flat events.
 */
export function serializeCanonicalJsonl(session: CanonicalSession): string {
  const lines: string[] = [JSON.stringify(session.meta)];
  for (const ev of session.events) {
    lines.push(JSON.stringify(ev));
  }
  return `${lines.join("\n")}\n`;
}

export function parseMetaLine(line: string): SessionMeta {
  const raw = JSON.parse(line.trim());
  return SessionMetaSchema.parse(raw);
}

export function parseCanonicalJsonl(content: string): CanonicalSession {
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new Error("Empty canonical JSONL file");
  }
  const meta = parseMetaLine(lines[0]!);
  const events: CanonicalEvent[] = [];
  for (let i = 1; i < lines.length; i++) {
    const parsed = JSON.parse(lines[i]!);
    events.push(CanonicalEventSchema.parse(parsed));
  }
  return { meta, events };
}

/**
 * Deterministic semantic merger for two versions of the same Canonical JSONL file
 * (used as an automatic Git conflict resolver).
 * - Line 1 (meta): keeps newer `updated_at`, unions `files_touched` and `tags`, recalculates `stats`.
 * - Lines 2+: union by `eid`, stably sorted by `(ts, seq, eid)`, renumbered `seq = 1..N`.
 */
export function mergeCanonicalJsonl(
  localText: string,
  remoteText: string,
): CanonicalSession {
  const local = parseCanonicalJsonl(localText);
  const remote = parseCanonicalJsonl(remoteText);

  const eventMap = new Map<string, CanonicalEvent>();
  for (const ev of remote.events) {
    eventMap.set(ev.eid, ev);
  }
  for (const ev of local.events) {
    if (!eventMap.has(ev.eid)) {
      eventMap.set(ev.eid, ev);
    }
  }

  const mergedEvents = Array.from(eventMap.values()).sort((a, b) => {
    const ta = a.ts ?? "";
    const tb = b.ts ?? "";
    if (ta && tb && ta !== tb) return ta.localeCompare(tb);
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.eid.localeCompare(b.eid);
  });

  let turns = 0;
  let toolCalls = 0;
  let subagents = 0;
  const renumbered: CanonicalEvent[] = mergedEvents.map((ev, idx) => {
    if (ev.type === "user") turns += 1;
    if (ev.type === "tool_call") toolCalls += 1;
    if (ev.type === "subagent_ref") subagents += 1;
    return { ...ev, seq: idx + 1 };
  });

  const newer =
    local.meta.updated_at >= remote.meta.updated_at ? local.meta : remote.meta;
  const older = newer === local.meta ? remote.meta : local.meta;

  const filesTouched = Array.from(
    new Set([
      ...(older.files_touched ?? []),
      ...(newer.files_touched ?? []),
    ]),
  ).sort();
  const tags = Array.from(
    new Set([...(older.tags ?? []), ...(newer.tags ?? [])]),
  ).sort();

  const createdAt =
    local.meta.created_at <= remote.meta.created_at
      ? local.meta.created_at
      : remote.meta.created_at;

  const meta: SessionMeta = {
    ...older,
    ...newer,
    created_at: createdAt,
    updated_at: newer.updated_at,
    ...(filesTouched.length > 0 ? { files_touched: filesTouched } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    stats: {
      ...newer.stats,
      events: renumbered.length,
      turns,
      tool_calls: toolCalls,
      subagents,
    },
  };

  return { meta, events: renumbered };
}

/**
 * Render a CanonicalSession into concise Markdown (for human inspection or Markdown export).
 */
export function exportToMarkdown(session: CanonicalSession): string {
  const { meta, events } = session;
  const out: string[] = [];

  out.push(`# ${meta.title ?? meta.id}`);
  out.push("");
  out.push(`- **ID**: \`${meta.id}\` (native: \`${meta.native_id}\`)`);
  out.push(`- **Agent**: \`${meta.agent}\`${meta.model ? ` · **Model**: \`${meta.model}\`` : ""}`);
  out.push(`- **Project**: \`${meta.project_id}\`${meta.git_branch ? ` (\`${meta.git_branch}\`)` : ""}`);
  out.push(`- **Device**: \`${meta.device}\` · **Time**: ${meta.created_at} → ${meta.updated_at}`);
  if (meta.lineage) {
    out.push(
      `- **Lineage**: \`${meta.lineage.relation}\` from \`${meta.lineage.parent_id}\`${meta.lineage.role ? ` (${meta.lineage.role})` : ""}`,
    );
  }
  if (meta.files_touched && meta.files_touched.length > 0) {
    out.push(`- **Files**: ${meta.files_touched.slice(0, 20).map((f) => `\`${f}\``).join(", ")}`);
  }
  out.push("");
  out.push("---");
  out.push("");

  for (const ev of events) {
    const tsTag = ev.ts ? ` *(${ev.ts})*` : "";
    switch (ev.type) {
      case "user":
        out.push(`### User${tsTag}\n`);
        out.push(ev.text);
        out.push("");
        break;
      case "thinking":
        out.push(`<details><summary>Thinking${ev.model ? ` (${ev.model})` : ""}</summary>\n`);
        out.push(ev.text || "_[redacted]_");
        out.push("\n</details>\n");
        break;
      case "assistant":
        out.push(`### Assistant${ev.model ? ` (${ev.model})` : ""}${tsTag}\n`);
        out.push(ev.text);
        out.push("");
        break;
      case "tool_call":
        out.push(
          `- **Tool** \`${ev.name}\`${ev.category ? ` [${ev.category}]` : ""}${ev.target ? `: \`${ev.target}\`` : ""}`,
        );
        break;
      case "tool_result": {
        const badge = ev.ok ? "ok" : "ERROR";
        const trunc = ev.truncated
          ? ` (${ev.truncated.strategy}, ${ev.truncated.original_bytes}B)`
          : "";
        if (ev.text) {
          out.push(`  - Result [${badge}${trunc}]:`);
          out.push("  ```text");
          out.push(ev.text);
          out.push("  ```");
        } else {
          out.push(`  - Result [${badge}${trunc}]`);
        }
        break;
      }
      case "subagent_ref":
        out.push(
          `> **Subagent** ${ev.role ? `(${ev.role})` : ""}: \`${ev.child_path}\`${ev.summary ? `\n> ${ev.summary}` : ""}`,
        );
        out.push("");
        break;
      case "checkpoint":
        out.push(`> **[${ev.kind}]** ${ev.text ?? ""}`);
        out.push("");
        break;
    }
  }

  return `${out.join("\n").trimEnd()}\n`;
}

/**
 * Parse `tombstones.jsonl` into validated TombstoneRecord entries (deduplicated by `id`,
 * keeping the latest `deleted_at` if duplicate IDs appear). Malformed lines are skipped.
 */
export function parseTombstonesJsonl(content: string): TombstoneRecord[] {
  const byId = new Map<string, TombstoneRecord>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const rec = TombstoneRecordSchema.parse(JSON.parse(line));
      const prev = byId.get(rec.id);
      if (!prev || rec.deleted_at >= prev.deleted_at) {
        byId.set(rec.id, rec);
      }
    } catch {
      // Skip malformed line gracefully
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function serializeTombstonesJsonl(records: TombstoneRecord[]): string {
  const byId = new Map<string, TombstoneRecord>();
  for (const rec of records) {
    const prev = byId.get(rec.id);
    if (!prev || rec.deleted_at >= prev.deleted_at) {
      byId.set(rec.id, rec);
    }
  }
  const sorted = Array.from(byId.values()).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  if (sorted.length === 0) return "";
  return `${sorted.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

/**
 * Semantic conflict merger for `tombstones.jsonl`.
 * - Without `baseText` (or empty base, e.g. add/add conflict): exact set union by `id`.
 * - With `baseText` (3-way Git merge): preserves additions from both sides while honoring
 *   explicit restores (removals relative to base) on either side.
 */
export function mergeTombstonesJsonl(
  localText: string,
  remoteText: string,
  baseText = "",
): TombstoneRecord[] {
  const baseMap = new Map(parseTombstonesJsonl(baseText).map((r) => [r.id, r]));
  const localMap = new Map(parseTombstonesJsonl(localText).map((r) => [r.id, r]));
  const remoteMap = new Map(parseTombstonesJsonl(remoteText).map((r) => [r.id, r]));

  const allIds = new Set<string>([
    ...localMap.keys(),
    ...remoteMap.keys(),
  ]);

  const merged: TombstoneRecord[] = [];
  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);
    const base = baseMap.get(id);

    if (local && remote) {
      merged.push(local.deleted_at >= remote.deleted_at ? local : remote);
    } else if (local && !remote) {
      if (!base || local.deleted_at > base.deleted_at) merged.push(local);
    } else if (!local && remote) {
      if (!base || remote.deleted_at > base.deleted_at) merged.push(remote);
    }
  }

  return merged.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Parse `stars.jsonl` into validated StarRecord entries (deduplicated by `id`,
 * keeping the latest `starred_at`). Malformed lines are skipped.
 */
export function parseStarsJsonl(content: string): StarRecord[] {
  const byId = new Map<string, StarRecord>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const rec = StarRecordSchema.parse(JSON.parse(line));
      const prev = byId.get(rec.id);
      if (!prev || rec.starred_at >= prev.starred_at) {
        byId.set(rec.id, rec);
      }
    } catch {
      // Skip malformed line gracefully
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function serializeStarsJsonl(records: StarRecord[]): string {
  const byId = new Map<string, StarRecord>();
  for (const rec of records) {
    const prev = byId.get(rec.id);
    if (!prev || rec.starred_at >= prev.starred_at) {
      byId.set(rec.id, rec);
    }
  }
  const sorted = Array.from(byId.values()).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  if (sorted.length === 0) return "";
  return `${sorted.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

/**
 * Semantic conflict merger for `stars.jsonl`.
 * - Without `baseText` (add/add conflict): exact set union by `id`.
 * - With `baseText` (3-way Git merge): preserves new stars from both devices while honoring
 *   explicit unstars (removals relative to base) on either device.
 */
export function mergeStarsJsonl(
  localText: string,
  remoteText: string,
  baseText = "",
): StarRecord[] {
  const baseMap = new Map(parseStarsJsonl(baseText).map((r) => [r.id, r]));
  const localMap = new Map(parseStarsJsonl(localText).map((r) => [r.id, r]));
  const remoteMap = new Map(parseStarsJsonl(remoteText).map((r) => [r.id, r]));

  const allIds = new Set<string>([
    ...localMap.keys(),
    ...remoteMap.keys(),
  ]);

  const merged: StarRecord[] = [];
  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);
    const base = baseMap.get(id);

    if (local && remote) {
      merged.push(local.starred_at >= remote.starred_at ? local : remote);
    } else if (local && !remote) {
      if (!base || local.starred_at > base.starred_at) merged.push(local);
    } else if (!local && remote) {
      if (!base || remote.starred_at > base.starred_at) merged.push(remote);
    }
  }

  return merged.sort((a, b) => a.id.localeCompare(b.id));
}
