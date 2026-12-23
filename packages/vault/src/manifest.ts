import fs from "node:fs";
import path from "node:path";
import {
  ManifestEntrySchema,
  parseMetaLine,
  type ManifestEntry,
} from "@xzctx/contract";
import { getManifestPath, getSessionsDir, writeFileAtomic } from "./config.js";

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

/**
 * Rebuild `.local/manifest.jsonl` from Line 1 of every session JSONL under `sessions/`.
 * Runs in tens of milliseconds for thousands of files and is completely disposable/local.
 */
export function rebuildManifest(vaultDir: string): ManifestEntry[] {
  const sessionsDir = getSessionsDir(vaultDir);
  const files: string[] = [];
  walkJsonlSync(sessionsDir, files);

  const entries: ManifestEntry[] = [];
  for (const filePath of files) {
    try {
      const stat = fs.statSync(filePath);
      const firstLine = readFirstLineSync(filePath);
      if (!firstLine) continue;
      const meta = parseMetaLine(firstLine);
      const relPath = path.relative(vaultDir, filePath).split(path.sep).join("/");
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
      });
    } catch {
      // Skip malformed files gracefully
    }
  }

  entries.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const payload =
    entries.length > 0
      ? `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`
      : "";
  writeFileAtomic(getManifestPath(vaultDir), payload);
  return entries;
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
      out.push(ManifestEntrySchema.parse(JSON.parse(line)));
    } catch {
      // ignore corrupted line
    }
  }
  return out;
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
