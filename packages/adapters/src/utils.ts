import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import type { ExtractDiagnostics } from "@xzctx/contract";

export interface DiagnosticsTracker {
  recordLine(): void;
  recordParseError(): void;
  recordUnknownType(typeName: string): void;
  recordUnknownBlock(blockType: string): void;
  finish(): ExtractDiagnostics;
}

export function createDiagnosticsTracker(): DiagnosticsTracker {
  let totalLines = 0;
  let parseErrors = 0;
  const unknownTypes: Record<string, number> = {};
  const unknownBlocks: Record<string, number> = {};
  return {
    recordLine() {
      totalLines += 1;
    },
    recordParseError() {
      parseErrors += 1;
    },
    recordUnknownType(typeName: string) {
      unknownTypes[typeName] = (unknownTypes[typeName] ?? 0) + 1;
    },
    recordUnknownBlock(blockType: string) {
      unknownBlocks[blockType] = (unknownBlocks[blockType] ?? 0) + 1;
    },
    finish(): ExtractDiagnostics {
      return {
        total_lines: totalLines,
        parse_errors: parseErrors,
        unknown_record_types: unknownTypes,
        unknown_block_types: unknownBlocks,
      };
    },
  };
}

export async function* readJsonlRecords(
  filePath: string,
  diag?: DiagnosticsTracker,
): AsyncGenerator<Record<string, unknown>> {
  const fileStream = fs.createReadStream(filePath);
  let input: NodeJS.ReadableStream = fileStream;

  if (/\.zst(?:d)?$/i.test(filePath)) {
    const createZstd = (
      zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }
    ).createZstdDecompress;
    if (!createZstd) {
      fileStream.destroy();
      throw new Error(
        `Zstd-compressed JSONL (${path.basename(filePath)}) requires Node >= 22.15 with built-in zstd support.`,
      );
    }
    input = fileStream.pipe(createZstd());
  } else if (/\.gz$/i.test(filePath)) {
    input = fileStream.pipe(zlib.createGunzip());
  } else {
    fileStream.setEncoding("utf8");
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      diag?.recordLine();
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          yield parsed as Record<string, unknown>;
        } else {
          diag?.recordParseError();
        }
      } catch {
        diag?.recordParseError();
      }
    }
  } finally {
    rl.close();
    fileStream.destroy();
  }
}

export function toIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Distinguish seconds (< 1e12) vs milliseconds (>= 1e12)
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  return undefined;
}

export function safeJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return { input: value };
      }
    }
    return trimmed ? { input: value } : undefined;
  }
  return undefined;
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (typeof rec.text === "string") parts.push(rec.text);
      else if (typeof rec.content === "string") parts.push(rec.content);
    }
  }
  return parts.join("\n").trim();
}

export async function* walkFiles(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
  maxDepth = 8,
): AsyncGenerator<string> {
  async function* walk(dir: string, depth: number): AsyncGenerator<string> {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        yield* walk(full, depth + 1);
      } else if (ent.isFile() && predicate(full, ent.name)) {
        yield full;
      }
    }
  }
  if (fs.existsSync(rootDir)) {
    yield* walk(rootDir, 0);
  }
}

/**
 * Cross-platform absolute path check (POSIX `/...` or Windows `C:\...` / `C:/...`).
 */
export function isAbsoluteAnyPlatform(filePath: string): boolean {
  return filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath);
}

/**
 * Resolve a munged directory name (like "Users-alice-Desktop-workspace",
 * "-Users-alice-projects-my-app", or Windows "C--Users-alice-work-app")
 * back to an existing filesystem path by greedily matching real directories
 * at each level (handles hyphens, spaces, and Windows drive roots).
 */
export function resolveMungedCwd(munged: string): string | undefined {
  const cleaned = munged.replace(/^--+|--+$/g, "").replace(/^-+/, "");
  if (!cleaned) return undefined;

  let rootPrefix: string = path.sep;
  let remainder = cleaned;

  // Handle Windows drive-letter prefix (e.g. "C--Users-alice-app" or "C-Users-alice-app")
  const winDriveMatch = cleaned.match(/^([A-Za-z])(?:--|-)(.+)$/);
  if (winDriveMatch) {
    const driveRoot = `${winDriveMatch[1]!.toUpperCase()}:\\`;
    if (process.platform === "win32" || fs.existsSync(driveRoot)) {
      rootPrefix = driveRoot;
      remainder = winDriveMatch[2]!;
    }
  }

  const tokens = remainder.split("-").filter(Boolean);
  let current: string = rootPrefix;
  let idx = 0;

  while (idx < tokens.length) {
    let entries: string[];
    try {
      entries = fs.readdirSync(current);
    } catch {
      break;
    }

    let matchedNext: string | undefined;
    let matchedEnd = idx;

    // Try longest contiguous token span that matches a real entry (hyphen or space)
    for (let end = tokens.length; end > idx; end--) {
      const span = tokens.slice(idx, end);
      const hyphenCand = span.join("-");
      const spaceCand = span.join(" ");
      const hit = entries.find(
        (e) =>
          e === hyphenCand ||
          e === spaceCand ||
          e.replace(/[.\s]/g, "-") === hyphenCand,
      );
      if (hit) {
        matchedNext = path.join(current, hit);
        matchedEnd = end;
        break;
      }
    }

    if (!matchedNext) {
      // Fallback: join remaining tokens with OS separator
      const rest = tokens.slice(idx).join(path.sep);
      const guess = path.join(current, rest);
      return fs.existsSync(guess)
        ? guess
        : current === rootPrefix
          ? undefined
          : current;
    }

    current = matchedNext;
    idx = matchedEnd;
  }

  return current === rootPrefix ? undefined : current;
}

export function resolveHome(homeDir?: string): string {
  return homeDir ?? os.homedir();
}
