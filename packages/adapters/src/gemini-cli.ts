import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AttachmentRef,
  DiscoverOptions,
  NativeSessionRef,
  RawEventInput,
  RawExtractedSession,
  SessionAdapter,
} from "@xzctx/contract";
import {
  createDiagnosticsTracker,
  isAbsoluteAnyPlatform,
  readJsonlRecords,
  resolveHome,
  safeJsonObject,
  toIsoTimestamp,
} from "./utils.js";

const GEMINI_KNOWN_IGNORED_TYPES = new Set(["system", "info"]);
const GEMINI_RECOGNIZED_CHAT_EXTS = new Set([".json", ".jsonl", ".tmp", ".bak"]);

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function defaultGeminiDir(homeDir: string): string {
  if (process.env.GEMINI_CLI_HOME?.trim()) {
    return path.resolve(process.env.GEMINI_CLI_HOME.trim());
  }
  return path.join(homeDir, ".gemini");
}

interface ProjectLookupMaps {
  bySlug: Map<string, string>;
  byHash: Map<string, string>;
}

function loadGeminiProjectsMap(geminiDir: string): ProjectLookupMaps {
  const bySlug = new Map<string, string>();
  const byHash = new Map<string, string>();
  const projectsFile = path.join(geminiDir, "projects.json");
  if (!fs.existsSync(projectsFile)) return { bySlug, byHash };

  try {
    const parsed = JSON.parse(fs.readFileSync(projectsFile, "utf8")) as Record<
      string,
      unknown
    >;
    const projects =
      parsed.projects && typeof parsed.projects === "object"
        ? (parsed.projects as Record<string, unknown>)
        : parsed;
    for (const [absPath, slugVal] of Object.entries(projects)) {
      if (!isAbsoluteAnyPlatform(absPath)) continue;
      if (typeof slugVal === "string" && slugVal.trim()) {
        bySlug.set(slugVal.trim(), absPath);
      }
      byHash.set(sha256Hex(absPath), absPath);
      byHash.set(sha256Hex(path.resolve(absPath)), absPath);
    }
  } catch {
    // ignore malformed projects.json
  }
  return { bySlug, byHash };
}

function readProjectRootMarker(projectTmpDir: string): string | undefined {
  const markerPath = path.join(projectTmpDir, ".project_root");
  if (!fs.existsSync(markerPath)) return undefined;
  try {
    const raw = fs.readFileSync(markerPath, "utf8").trim();
    if (raw && isAbsoluteAnyPlatform(raw)) return raw;
  } catch {
    // ignore
  }
  return undefined;
}

function stringifyVal(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

interface ExtractedGeminiContent {
  text: string;
  thoughts: string[];
  attachments: AttachmentRef[];
}

function extractGeminiContent(content: unknown): ExtractedGeminiContent {
  if (typeof content === "string") {
    return { text: content.trim(), thoughts: [], attachments: [] };
  }
  if (!Array.isArray(content)) {
    if (content && typeof content === "object") {
      const rec = content as Record<string, unknown>;
      if (typeof rec.text === "string") {
        return { text: rec.text.trim(), thoughts: [], attachments: [] };
      }
    }
    return { text: "", thoughts: [], attachments: [] };
  }

  const textParts: string[] = [];
  const thoughts: string[] = [];
  const attachments: AttachmentRef[] = [];

  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) textParts.push(item.trim());
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const part = item as Record<string, unknown>;

    if (typeof part.text === "string") {
      const trimmed = part.text.trim();
      if (!trimmed) continue;
      if (part.thought === true) {
        thoughts.push(trimmed);
      } else {
        textParts.push(trimmed);
      }
      continue;
    }

    if (part.inlineData && typeof part.inlineData === "object") {
      const inline = part.inlineData as Record<string, unknown>;
      const mime =
        typeof inline.mimeType === "string" ? inline.mimeType.toLowerCase() : "";
      const dataStr = typeof inline.data === "string" ? inline.data : "";
      attachments.push({
        kind: mime.startsWith("image/") ? "image" : "file",
        ...(mime ? { name: mime } : {}),
        ...(dataStr ? { bytes: Math.round((dataStr.length * 3) / 4) } : {}),
      });
      continue;
    }

    if (part.fileData && typeof part.fileData === "object") {
      const fd = part.fileData as Record<string, unknown>;
      const mime =
        typeof fd.mimeType === "string" ? fd.mimeType.toLowerCase() : "";
      const uri = typeof fd.fileUri === "string" ? fd.fileUri : undefined;
      attachments.push({
        kind: mime.startsWith("image/") ? "image" : "file",
        ...(uri ? { path: uri } : {}),
      });
    }
  }

  return {
    text: textParts.join("\n").trim(),
    thoughts,
    attachments,
  };
}

function extractToolResultText(
  result: unknown,
  resultDisplay: unknown,
): string {
  if (typeof result === "string" && result.trim()) return result;

  // Gemini API format: array of `{ functionResponse: { id, name, response: { output, error } } }`
  if (Array.isArray(result)) {
    const pieces: string[] = [];
    for (const entry of result) {
      if (typeof entry === "string") {
        if (entry.trim()) pieces.push(entry);
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const fr = rec.functionResponse as Record<string, unknown> | undefined;
      const resp = fr?.response as Record<string, unknown> | undefined;
      if (resp) {
        if (typeof resp.output === "string" && resp.output.trim()) {
          pieces.push(resp.output);
        } else if (typeof resp.error === "string" && resp.error.trim()) {
          pieces.push(resp.error);
        } else if (typeof resp.content === "string" && resp.content.trim()) {
          pieces.push(resp.content);
        } else {
          pieces.push(stringifyVal(resp));
        }
      } else if (typeof rec.text === "string" && rec.text.trim()) {
        pieces.push(rec.text);
      } else {
        pieces.push(stringifyVal(rec));
      }
    }
    const joined = pieces.join("\n").trim();
    if (joined) return joined;
  } else if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    const fr = rec.functionResponse as Record<string, unknown> | undefined;
    const resp = (fr?.response ?? rec.response ?? rec) as Record<
      string,
      unknown
    >;
    if (typeof resp.output === "string" && resp.output.trim()) {
      return resp.output;
    }
    if (typeof resp.error === "string" && resp.error.trim()) {
      return resp.error;
    }
    const s = stringifyVal(resp);
    if (s && s !== "{}") return s;
  }

  if (typeof resultDisplay === "string" && resultDisplay.trim()) {
    return resultDisplay;
  }
  if (resultDisplay && typeof resultDisplay === "object") {
    const disp = resultDisplay as Record<string, unknown>;
    if (typeof disp.fileDiff === "string" && disp.fileDiff.trim()) {
      return disp.fileDiff;
    }
    if (typeof disp.output === "string" && disp.output.trim()) {
      return disp.output;
    }
    return stringifyVal(disp);
  }
  return "";
}

function toolResultHasError(result: unknown): boolean {
  if (Array.isArray(result)) {
    for (const entry of result) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const fr = rec.functionResponse as Record<string, unknown> | undefined;
      const resp = fr?.response as Record<string, unknown> | undefined;
      if (resp && resp.error !== undefined && resp.error !== null && resp.error !== false && resp.error !== "") {
        return true;
      }
      if (rec.error !== undefined && rec.error !== null && rec.error !== false && rec.error !== "") {
        return true;
      }
    }
    return false;
  }
  if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    const fr = rec.functionResponse as Record<string, unknown> | undefined;
    const resp = (fr?.response ?? rec.response ?? rec) as Record<string, unknown>;
    return (
      resp.error !== undefined &&
      resp.error !== null &&
      resp.error !== false &&
      resp.error !== ""
    );
  }
  return false;
}

function inferCwdFromToolArgs(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args) return undefined;
  for (const k of [
    "file_path",
    "path",
    "absolute_path",
    "dir_path",
    "directory",
    "cwd",
  ]) {
    const v = args[k];
    if (typeof v !== "string" || !isAbsoluteAnyPlatform(v)) continue;
    if (v.replace(/\\/g, "/").includes("/.gemini/")) continue;
    try {
      if (fs.existsSync(v)) {
        return fs.statSync(v).isDirectory() ? v : path.dirname(v);
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function isCompactionNotice(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("history compressed") ||
    lower.includes("context compressed") ||
    lower.includes("compacted") ||
    lower.includes("/compress")
  );
}

interface ParsedMessageEntry {
  record: Record<string, unknown>;
  branch?: string;
}

interface SessionMetadataEnvelope {
  sessionId?: string;
  projectHash?: string;
  startTime?: string;
  lastUpdated?: string;
  title?: string;
  summary?: string;
  cwd?: string;
  kind?: string;
  parentSessionId?: string;
  agentRole?: string;
}

export class GeminiCliAdapter implements SessionAdapter {
  readonly agent = "gemini-cli";

  private projectsByGeminiDir = new Map<string, ProjectLookupMaps>();
  private cwdBySourcePath = new Map<string, string>();

  private findChatsDirs(opts?: DiscoverOptions): Array<{
    chatsDir: string;
    projectTmpDir: string;
    geminiDir: string;
  }> {
    const found: Array<{
      chatsDir: string;
      projectTmpDir: string;
      geminiDir: string;
    }> = [];

    if (opts?.roots) {
      for (const root of opts.roots) {
        if (!fs.existsSync(root)) continue;
        // Case 1: root itself is a `chats` directory
        if (path.basename(root) === "chats") {
          const projectTmpDir = path.dirname(root);
          found.push({
            chatsDir: root,
            projectTmpDir,
            geminiDir: path.dirname(path.dirname(projectTmpDir)),
          });
          continue;
        }
        // Case 2: root is a project tmp dir containing `chats/`
        const directChats = path.join(root, "chats");
        if (fs.existsSync(directChats)) {
          found.push({
            chatsDir: directChats,
            projectTmpDir: root,
            geminiDir: path.dirname(path.dirname(root)),
          });
          continue;
        }
        // Case 3: root is `.gemini/tmp` or `.gemini`
        const tmpRoot = fs.existsSync(path.join(root, "tmp"))
          ? path.join(root, "tmp")
          : root;
        const geminiDir =
          tmpRoot === root ? path.dirname(root) : root;
        try {
          for (const ent of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const projTmp = path.join(tmpRoot, ent.name);
            const cDir = path.join(projTmp, "chats");
            if (fs.existsSync(cDir)) {
              found.push({ chatsDir: cDir, projectTmpDir: projTmp, geminiDir });
            }
          }
        } catch {
          // ignore
        }
      }
      return found;
    }

    const geminiDir = defaultGeminiDir(resolveHome(opts?.homeDir));
    const tmpDir = path.join(geminiDir, "tmp");
    if (!fs.existsSync(tmpDir)) return found;

    try {
      for (const ent of fs.readdirSync(tmpDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const projTmp = path.join(tmpDir, ent.name);
        const cDir = path.join(projTmp, "chats");
        if (fs.existsSync(cDir)) {
          found.push({ chatsDir: cDir, projectTmpDir: projTmp, geminiDir });
        }
      }
    } catch {
      // ignore
    }
    return found;
  }

  async probeUnrecognizedFiles(opts?: DiscoverOptions): Promise<string[]> {
    const unrecognized: string[] = [];
    for (const { chatsDir } of this.findChatsDirs(opts)) {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile() || ent.name.startsWith(".")) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!GEMINI_RECOGNIZED_CHAT_EXTS.has(ext)) {
          unrecognized.push(path.join(chatsDir, ent.name));
        }
      }
    }
    return unrecognized;
  }

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const chatsDirs = this.findChatsDirs(opts);
    const byNativeId = new Map<
      string,
      { filePath: string; isJsonl: boolean; stat: fs.Stats }
    >();

    for (const { chatsDir, projectTmpDir, geminiDir } of chatsDirs) {
      let projMaps = this.projectsByGeminiDir.get(geminiDir);
      if (!projMaps) {
        projMaps = loadGeminiProjectsMap(geminiDir);
        this.projectsByGeminiDir.set(geminiDir, projMaps);
      }

      const dirSlug = path.basename(projectTmpDir);
      const resolvedDirCwd =
        readProjectRootMarker(projectTmpDir) ??
        projMaps.bySlug.get(dirSlug) ??
        projMaps.byHash.get(dirSlug);

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      // Deduplicate session-<...>.jsonl vs session-<...>.json by stem first (prefer .jsonl)
      const byStem = new Map<
        string,
        { filePath: string; isJsonl: boolean; stat: fs.Stats }
      >();

      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const isJsonl = ent.name.endsWith(".jsonl");
        const isJson = ent.name.endsWith(".json");
        if (!isJsonl && !isJson) continue;
        // Skip non-session audit/checkpoint logs
        if (ent.name === "logs.json" || ent.name.startsWith("checkpoint-")) {
          continue;
        }
        const full = path.join(chatsDir, ent.name);
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(full);
        } catch {
          continue;
        }
        const stem = isJsonl
          ? ent.name.slice(0, -".jsonl".length)
          : ent.name.slice(0, -".json".length);

        const prev = byStem.get(stem);
        if (!prev || (isJsonl && !prev.isJsonl)) {
          byStem.set(stem, { filePath: full, isJsonl, stat });
        }
      }

      for (const [stem, info] of byStem) {
        if (resolvedDirCwd) {
          this.cwdBySourcePath.set(info.filePath, resolvedDirCwd);
        }
        const nativeId = await this.peekSessionId(info.filePath, info.isJsonl, stem);
        const existing = byNativeId.get(nativeId);
        if (
          !existing ||
          (info.isJsonl && !existing.isJsonl) ||
          (info.isJsonl === existing.isJsonl &&
            info.stat.mtimeMs > existing.stat.mtimeMs)
        ) {
          byNativeId.set(nativeId, info);
        }
      }
    }

    for (const [nativeId, info] of byNativeId) {
      yield {
        agent: this.agent,
        native_id: nativeId,
        source_path: info.filePath,
        mtime_ms: info.stat.mtimeMs,
        size_bytes: info.stat.size,
      };
    }
  }

  private async peekSessionId(
    filePath: string,
    isJsonl: boolean,
    fallbackStem: string,
  ): Promise<string> {
    try {
      const fd = await fs.promises.open(filePath, "r");
      try {
        const buf = Buffer.alloc(4096);
        const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString("utf8");
        if (isJsonl) {
          const firstLine = head.split(/\r?\n/, 1)[0]?.trim();
          if (firstLine) {
            try {
              const obj = JSON.parse(firstLine) as Record<string, unknown>;
              if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
                return obj.sessionId.trim();
              }
            } catch {
              // fall through to regex peek
            }
          }
        }
        const m = head.match(/"sessionId"\s*:\s*"([^"]+)"/);
        if (m?.[1]) return m[1];
      } finally {
        await fd.close();
      }
    } catch {
      // fallback
    }
    return fallbackStem;
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    if (!fs.existsSync(ref.source_path)) return null;
    const isJsonl = ref.source_path.endsWith(".jsonl");
    const diag = createDiagnosticsTracker();

    const metaEnv: SessionMetadataEnvelope = {};
    const messageEntries: ParsedMessageEntry[] = [];

    if (isJsonl) {
      const activeIndexById = new Map<string, number>();

      for await (const rec of readJsonlRecords(ref.source_path, diag)) {
        // Handle $set metadata / checkpoint directive
        if (rec.$set && typeof rec.$set === "object" && !Array.isArray(rec.$set)) {
          const patch = rec.$set as Record<string, unknown>;
          if (typeof patch.sessionId === "string") metaEnv.sessionId = patch.sessionId;
          if (typeof patch.summary === "string") metaEnv.summary = patch.summary;
          if (typeof patch.title === "string") metaEnv.title = patch.title;
          if (typeof patch.startTime === "string") metaEnv.startTime = patch.startTime;
          if (typeof patch.lastUpdated === "string") {
            metaEnv.lastUpdated = patch.lastUpdated;
          }
          if (typeof patch.projectHash === "string") {
            metaEnv.projectHash = patch.projectHash;
          }
          if (typeof patch.cwd === "string") metaEnv.cwd = patch.cwd;
          if (typeof patch.projectRoot === "string") metaEnv.cwd = patch.projectRoot;
          if (typeof patch.kind === "string") metaEnv.kind = patch.kind;
          if (Array.isArray(patch.messages)) {
            // Bulk replacement checkpoint: mark prior active entries as alt and append replaced messages
            for (const entry of messageEntries) {
              if (!entry.branch) {
                entry.branch = "alt";
                const eid = entry.record.id;
                if (typeof eid === "string") activeIndexById.delete(eid);
              }
            }
            for (const m of patch.messages) {
              if (!m || typeof m !== "object" || Array.isArray(m)) continue;
              const mRec = m as Record<string, unknown>;
              const idx = messageEntries.length;
              messageEntries.push({ record: mRec });
              if (typeof mRec.id === "string") activeIndexById.set(mRec.id, idx);
            }
          }
          continue;
        }

        // Handle $patch directive: update existing message(s) in-place or mark removed IDs as branch="alt"
        if (rec.$patch && typeof rec.$patch === "object" && !Array.isArray(rec.$patch)) {
          const patch = rec.$patch as Record<string, unknown>;
          if (Array.isArray(patch.removeIds)) {
            for (const rid of patch.removeIds) {
              if (typeof rid !== "string") continue;
              const idx = activeIndexById.get(rid);
              if (idx !== undefined) {
                messageEntries[idx]!.branch = "alt";
                activeIndexById.delete(rid);
              }
            }
          }
          const targetId =
            (typeof patch.id === "string" && patch.id.trim()) ||
            (typeof patch.messageId === "string" && patch.messageId.trim()) ||
            (typeof rec.id === "string" && rec.id.trim()) ||
            undefined;
          if (targetId && activeIndexById.has(targetId)) {
            const idx = activeIndexById.get(targetId)!;
            const fields =
              patch.fields && typeof patch.fields === "object" && !Array.isArray(patch.fields)
                ? (patch.fields as Record<string, unknown>)
                : patch;
            const { removeIds: _rm, messageId: _mid, ...rest } = fields;
            messageEntries[idx] = {
              ...messageEntries[idx]!,
              record: { ...messageEntries[idx]!.record, ...rest },
            };
          }
          continue;
        }

        // Handle $rewindTo directive: drop targetId AND every subsequent active message (tag as branch="alt")
        if (typeof rec.$rewindTo === "string" && rec.$rewindTo.trim()) {
          const targetId = rec.$rewindTo.trim();
          const targetIdx = activeIndexById.get(targetId);
          if (targetIdx !== undefined) {
            for (let i = targetIdx; i < messageEntries.length; i++) {
              const entry = messageEntries[i]!;
              if (!entry.branch) {
                entry.branch = "alt";
                const eid = entry.record.id;
                if (typeof eid === "string") activeIndexById.delete(eid);
              }
            }
          }
          continue;
        }

        const recType = typeof rec.type === "string" ? rec.type : "";
        // Session header record (line 1 metadata)
        if (
          recType === "session_metadata" ||
          (!recType && typeof rec.sessionId === "string")
        ) {
          if (typeof rec.sessionId === "string") metaEnv.sessionId = rec.sessionId;
          if (typeof rec.projectHash === "string") {
            metaEnv.projectHash = rec.projectHash;
          }
          if (typeof rec.startTime === "string") metaEnv.startTime = rec.startTime;
          if (typeof rec.lastUpdated === "string") {
            metaEnv.lastUpdated = rec.lastUpdated;
          }
          if (typeof rec.title === "string") metaEnv.title = rec.title;
          if (typeof rec.summary === "string") metaEnv.summary = rec.summary;
          if (typeof rec.cwd === "string") metaEnv.cwd = rec.cwd;
          if (typeof rec.projectRoot === "string") metaEnv.cwd = rec.projectRoot;
          if (typeof rec.kind === "string") metaEnv.kind = rec.kind;
          if (typeof rec.parentSessionId === "string") {
            metaEnv.parentSessionId = rec.parentSessionId;
          }
          if (typeof rec.agentRole === "string") metaEnv.agentRole = rec.agentRole;
          continue;
        }

        // Message record (possibly an in-place update of an earlier active message ID)
        const msgId = typeof rec.id === "string" ? rec.id : undefined;
        if (msgId && activeIndexById.has(msgId)) {
          const existingIdx = activeIndexById.get(msgId)!;
          messageEntries[existingIdx] = {
            ...messageEntries[existingIdx]!,
            record: { ...messageEntries[existingIdx]!.record, ...rec },
          };
        } else {
          const idx = messageEntries.length;
          messageEntries.push({ record: rec });
          if (msgId) activeIndexById.set(msgId, idx);
        }
      }
    } else {
      diag.recordLine();
      let parsed: unknown;
      try {
        parsed = JSON.parse(await fs.promises.readFile(ref.source_path, "utf8"));
      } catch {
        diag.recordParseError();
        return null;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        diag.recordParseError();
        return null;
      }
      const doc = parsed as Record<string, unknown>;
      if (typeof doc.sessionId === "string") metaEnv.sessionId = doc.sessionId;
      if (typeof doc.projectHash === "string") {
        metaEnv.projectHash = doc.projectHash;
      }
      if (typeof doc.startTime === "string") metaEnv.startTime = doc.startTime;
      if (typeof doc.lastUpdated === "string") {
        metaEnv.lastUpdated = doc.lastUpdated;
      }
      if (typeof doc.title === "string") metaEnv.title = doc.title;
      if (typeof doc.summary === "string") metaEnv.summary = doc.summary;
      if (typeof doc.cwd === "string") metaEnv.cwd = doc.cwd;
      if (typeof doc.projectRoot === "string") metaEnv.cwd = doc.projectRoot;
      if (typeof doc.kind === "string") metaEnv.kind = doc.kind;
      if (typeof doc.parentSessionId === "string") {
        metaEnv.parentSessionId = doc.parentSessionId;
      }
      if (typeof doc.agentRole === "string") metaEnv.agentRole = doc.agentRole;

      if (Array.isArray(doc.messages)) {
        for (const m of doc.messages) {
          if (m && typeof m === "object" && !Array.isArray(m)) {
            messageEntries.push({ record: m as Record<string, unknown> });
          }
        }
      }
    }

    // Resolve CWD via metadata -> cached project_root/projects.json -> projectHash lookup -> tool args
    const projectTmpDir = path.dirname(path.dirname(ref.source_path));
    const geminiDir = path.dirname(path.dirname(projectTmpDir));
    let projMaps = this.projectsByGeminiDir.get(geminiDir);
    if (!projMaps) {
      projMaps = loadGeminiProjectsMap(geminiDir);
      this.projectsByGeminiDir.set(geminiDir, projMaps);
    }

    let cwdAbs =
      metaEnv.cwd ??
      this.cwdBySourcePath.get(ref.source_path) ??
      readProjectRootMarker(projectTmpDir) ??
      projMaps.bySlug.get(path.basename(projectTmpDir)) ??
      (metaEnv.projectHash ? projMaps.byHash.get(metaEnv.projectHash) : undefined);

    const events: RawEventInput[] = [];
    let model: string | undefined;
    let createdAt = toIsoTimestamp(metaEnv.startTime);
    let updatedAt = toIsoTimestamp(metaEnv.lastUpdated);
    let tokensIn = 0;
    let tokensOut = 0;
    let hasTokens = false;

    for (const entry of messageEntries) {
      const msg = entry.record;
      const branch = entry.branch;
      const msgType =
        typeof msg.type === "string"
          ? msg.type.toLowerCase()
          : typeof msg.role === "string"
            ? msg.role.toLowerCase()
            : "";
      const msgId = typeof msg.id === "string" ? msg.id : undefined;
      const ts = toIsoTimestamp(msg.timestamp ?? msg.createdAt);
      if (ts) {
        if (!createdAt || ts < createdAt) createdAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }

      if (msgType === "user") {
        const displayExtracted =
          msg.displayContent !== undefined
            ? extractGeminiContent(msg.displayContent)
            : { text: "", thoughts: [], attachments: [] };
        const extracted = extractGeminiContent(msg.content);
        const text = displayExtracted.text || extracted.text;
        const attachments =
          displayExtracted.attachments.length > 0
            ? displayExtracted.attachments
            : extracted.attachments;
        if (text || attachments.length > 0) {
          events.push({
            type: "user",
            ts,
            ...(branch ? { branch } : {}),
            native_event_id: msgId,
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
          });
        }
        continue;
      }

      if (msgType === "gemini" || msgType === "model" || msgType === "assistant") {
        if (typeof msg.model === "string" && msg.model.trim()) {
          model = msg.model.trim();
        }
        const tok = msg.tokens as Record<string, unknown> | undefined;
        if (tok && typeof tok === "object") {
          const inp =
            Number(tok.input ?? 0) +
            Number(tok.cached ?? 0) +
            Number(tok.tool ?? 0);
          const out = Number(tok.output ?? 0) + Number(tok.thoughts ?? 0);
          if (inp > 0 || out > 0) {
            tokensIn += inp;
            tokensOut += out;
            hasTokens = true;
          }
        }

        // 1) Explicit `thoughts[]` array
        if (Array.isArray(msg.thoughts)) {
          for (const th of msg.thoughts) {
            if (typeof th === "string" && th.trim()) {
              events.push({
                type: "thinking",
                ts,
                ...(branch ? { branch } : {}),
                native_event_id: msgId,
                text: th.trim(),
                model,
              });
            } else if (th && typeof th === "object") {
              const tObj = th as Record<string, unknown>;
              const subj =
                typeof tObj.subject === "string" ? tObj.subject.trim() : "";
              const desc =
                typeof tObj.description === "string"
                  ? tObj.description.trim()
                  : "";
              const combined =
                subj && desc ? `**${subj}**\n${desc}` : subj || desc;
              if (combined) {
                events.push({
                  type: "thinking",
                  ts: toIsoTimestamp(tObj.timestamp) ?? ts,
                  ...(branch ? { branch } : {}),
                  native_event_id: msgId,
                  text: combined,
                  model,
                });
              }
            }
          }
        }

        // 2) Inline thought parts inside `content`
        const extracted = extractGeminiContent(msg.content);
        for (const inlineThought of extracted.thoughts) {
          events.push({
            type: "thinking",
            ts,
            ...(branch ? { branch } : {}),
            native_event_id: msgId,
            text: inlineThought,
            model,
          });
        }

        // 3) Tool calls & paired results (`toolCalls[]`)
        if (Array.isArray(msg.toolCalls)) {
          for (let i = 0; i < msg.toolCalls.length; i++) {
            const rawTc = msg.toolCalls[i];
            if (!rawTc || typeof rawTc !== "object") continue;
            const tc = rawTc as Record<string, unknown>;
            const name =
              typeof tc.name === "string" && tc.name.trim()
                ? tc.name.trim()
                : "unknown";
            const callId =
              typeof tc.id === "string" && tc.id.trim()
                ? tc.id.trim()
                : `${msgId ?? "gem"}_tc_${i}`;
            const tcTs = toIsoTimestamp(tc.timestamp) ?? ts;
            const args = safeJsonObject(tc.args ?? tc.input);
            if (!cwdAbs) cwdAbs = inferCwdFromToolArgs(args);

            events.push({
              type: "tool_call",
              ts: tcTs,
              ...(branch ? { branch } : {}),
              native_event_id: msgId,
              call_id: callId,
              name,
              args,
            });

            const status =
              typeof tc.status === "string" ? tc.status.toLowerCase() : "";
            const hasResult =
              tc.result !== undefined || tc.resultDisplay !== undefined;
            if (
              hasResult ||
              status === "success" ||
              status === "completed" ||
              status === "error" ||
              status === "failed" ||
              status === "cancelled"
            ) {
              const ok =
                status !== "error" &&
                status !== "failed" &&
                status !== "cancelled" &&
                !toolResultHasError(tc.result);
              const resText = extractToolResultText(
                tc.result,
                tc.resultDisplay,
              );
              events.push({
                type: "tool_result",
                ts: tcTs,
                ...(branch ? { branch } : {}),
                native_event_id: msgId,
                call_id: callId,
                ok,
                text: resText,
                tool_name: name,
              });
            }
          }
        }

        // 4) Assistant prose response
        if (extracted.text) {
          events.push({
            type: "assistant",
            ts,
            ...(branch ? { branch } : {}),
            native_event_id: msgId,
            text: extracted.text,
            model,
          });
        }
        continue;
      }

      if (msgType === "error" || msgType === "warning" || msgType === "info") {
        const text = extractGeminiContent(msg.content).text;
        if (text && isCompactionNotice(text)) {
          events.push({
            type: "checkpoint",
            kind: "compaction",
            ts,
            ...(branch ? { branch } : {}),
            native_event_id: msgId,
            text,
          });
        } else if ((msgType === "error" || msgType === "warning") && text) {
          events.push({
            type: "checkpoint",
            kind: "note",
            ts,
            ...(branch ? { branch } : {}),
            native_event_id: msgId,
            text: `[${msgType}] ${text}`,
          });
        }
        continue;
      }

      if (msgType && !GEMINI_KNOWN_IGNORED_TYPES.has(msgType)) {
        diag.recordUnknownType(msgType);
      }
    }

    const parentId = metaEnv.parentSessionId ?? ref.parent_native_id;
    return {
      agent: this.agent,
      native_id: metaEnv.sessionId ?? ref.native_id,
      model,
      cwd_abs: cwdAbs,
      title: metaEnv.title,
      summary: metaEnv.summary,
      lineage: parentId
        ? {
            parent_native_id: parentId,
            relation: "spawn",
            role: metaEnv.agentRole ?? ref.subagent_role,
          }
        : undefined,
      tokens_in: hasTokens ? tokensIn : undefined,
      tokens_out: hasTokens ? tokensOut : undefined,
      created_at: createdAt,
      updated_at: updatedAt,
      events,
      diagnostics: diag.finish(),
    };
  }
}
