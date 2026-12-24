import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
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
  resolveMungedCwd,
  safeJsonObject,
  toIsoTimestamp,
  walkFiles,
} from "./utils.js";

const CURSOR_KNOWN_IGNORED_TYPES = new Set(["turn_ended", "turn_started"]);

// Embedded turn timestamps in Cursor CLI transcripts (referenced from vshulcz/deja-vu):
// `<timestamp>Sunday, Jul 26, 2026, 1:06 PM (UTC+3)</timestamp>`
const CURSOR_TURN_TIME_RE =
  /<timestamp>\s*(?:[A-Za-z]+,\s*)?([A-Za-z]{3,}\s+\d{1,2},\s+\d{4},\s+\d{1,2}:\d{2}\s*(?:AM|PM))\s*(?:\(UTC([+-]\d{1,2})(?::(\d{2}))?\))?\s*<\/timestamp>/i;

const MONTH_MAP: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

export function parseCursorEmbeddedTimestamp(text: string): string | undefined {
  const m = text.match(CURSOR_TURN_TIME_RE);
  if (!m || !m[1]) return undefined;
  const parts = m[1].match(
    /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4}),\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i,
  );
  if (!parts) return undefined;
  const month = MONTH_MAP[parts[1]!.toLowerCase()];
  if (month === undefined) return undefined;
  const day = Number(parts[2]);
  const year = Number(parts[3]);
  let hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const ampm = parts[6]!.toUpperCase();
  if (ampm === "PM" && hour < 12) hour += 12;
  if (ampm === "AM" && hour === 12) hour = 0;

  let offsetMinutes = 0;
  if (m[2]) {
    const h = Number(m[2]);
    const mins = m[3] ? Number(m[3]) : 0;
    offsetMinutes = h * 60 + (h < 0 ? -mins : mins);
  }
  const utcMs =
    Date.UTC(year, month, day, hour, minute, 0, 0) - offsetMinutes * 60_000;
  const d = new Date(utcMs);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function cleanCursorUserText(raw: string): string {
  return raw
    .replace(CURSOR_TURN_TIME_RE, "")
    .replace(/^\s*<user_query>\s*/i, "")
    .replace(/\s*<\/user_query>\s*$/i, "")
    .trim();
}

function sanitizeCallId(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  // txcript caveat: Cursor call IDs have been observed with literal newlines
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function defaultCursorUserDir(homeDir: string): string {
  if (process.env.CURSOR_DESKTOP_USER_DIR) {
    return process.env.CURSOR_DESKTOP_USER_DIR;
  }
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Cursor", "User");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Cursor", "User");
  }
  return path.join(homeDir, ".config", "Cursor", "User");
}

function loadWorkspaceStorageMap(userDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const wsRoot = path.join(userDir, "workspaceStorage");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(wsRoot, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const wsJson = path.join(wsRoot, ent.name, "workspace.json");
    try {
      const obj = JSON.parse(fs.readFileSync(wsJson, "utf8")) as Record<
        string,
        unknown
      >;
      const folder =
        typeof obj.folder === "string"
          ? obj.folder
          : typeof obj.workspace === "string"
            ? obj.workspace
            : undefined;
      if (folder?.startsWith("file://")) {
        map.set(ent.name, fileURLToPath(folder));
      } else if (folder && isAbsoluteAnyPlatform(folder)) {
        map.set(ent.name, folder);
      }
    } catch {
      // skip unreadable workspace.json
    }
  }
  return map;
}

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

async function openReadOnlySqlite(dbPath: string): Promise<SqliteDatabase | null> {
  if (!fs.existsSync(dbPath)) return null;
  try {
    const mod = (await import("node:sqlite")) as {
      DatabaseSync: new (
        location: string,
        options?: { readOnly?: boolean },
      ) => SqliteDatabase;
    };
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

interface ComposerHeaderCache {
  dbPath: string;
  composerId: string;
  workspaceId?: string;
  createdAt?: number;
  lastUpdatedAt?: number;
  isSubagent?: boolean;
  subagentTypeName?: string;
  headerJson?: Record<string, unknown>;
}

function extractCwdFromHeaderOrData(
  header: Record<string, unknown> | undefined,
  data: Record<string, unknown> | undefined,
  workspaceId: string | undefined,
  workspaceMap: Map<string, string>,
): string | undefined {
  for (const src of [header, data]) {
    if (!src) continue;
    const wsIdent = src.workspaceIdentifier as Record<string, unknown> | undefined;
    const wsUri = wsIdent?.uri as Record<string, unknown> | undefined;
    if (typeof wsUri?.fsPath === "string" && wsUri.fsPath) return wsUri.fsPath;
    if (typeof wsUri?.path === "string" && wsUri.path) return wsUri.path;

    const agentLoc = src.agentLocation as Record<string, unknown> | undefined;
    const envUri = (agentLoc?.environment as Record<string, unknown> | undefined)
      ?.uri as Record<string, unknown> | undefined;
    if (typeof envUri?.fsPath === "string" && envUri.fsPath) return envUri.fsPath;

    const repos = src.trackedGitRepos;
    if (Array.isArray(repos) && repos.length > 0) {
      const first = repos[0] as Record<string, unknown> | undefined;
      if (typeof first?.repoPath === "string" && first.repoPath) {
        return first.repoPath;
      }
    }
  }
  if (workspaceId && workspaceMap.has(workspaceId)) {
    return workspaceMap.get(workspaceId);
  }
  return undefined;
}

function extractParentIdFromComposer(
  header: Record<string, unknown> | undefined,
  data: Record<string, unknown> | undefined,
): string | undefined {
  for (const src of [data, header]) {
    if (!src) continue;
    for (const k of [
      "parentComposerId",
      "subagentParentComposerId",
      "parentConversationId",
    ]) {
      if (typeof src[k] === "string" && (src[k] as string).trim()) {
        return (src[k] as string).trim();
      }
    }
    const subInfo = src.subagentInfo as Record<string, unknown> | undefined;
    if (
      subInfo &&
      typeof subInfo.parentComposerId === "string" &&
      subInfo.parentComposerId.trim()
    ) {
      return subInfo.parentComposerId.trim();
    }
  }
  return undefined;
}

function parseBubbleEvents(
  bubble: Record<string, unknown>,
  events: RawEventInput[],
  state: {
    model?: string;
    cwdAbs?: string;
    createdAt?: string;
    updatedAt?: string;
    tokensIn: number;
    tokensOut: number;
    hasTokens: boolean;
  },
): void {
  const bId = typeof bubble.bubbleId === "string" ? bubble.bubbleId : undefined;
  const ts = toIsoTimestamp(bubble.createdAt ?? bubble.timestamp);
  if (ts) {
    if (!state.createdAt || ts < state.createdAt) state.createdAt = ts;
    if (!state.updatedAt || ts > state.updatedAt) state.updatedAt = ts;
  }
  if (
    !state.cwdAbs &&
    typeof bubble.workspaceProjectDir === "string" &&
    bubble.workspaceProjectDir
  ) {
    state.cwdAbs = bubble.workspaceProjectDir;
  }

  const modelInfo = bubble.modelInfo as Record<string, unknown> | undefined;
  if (
    modelInfo &&
    typeof modelInfo.modelName === "string" &&
    modelInfo.modelName &&
    modelInfo.modelName !== "default"
  ) {
    state.model = modelInfo.modelName;
  }

  const tokenCount = bubble.tokenCount as Record<string, unknown> | undefined;
  if (tokenCount) {
    const inp = Number(tokenCount.inputTokens ?? 0);
    const out = Number(tokenCount.outputTokens ?? 0);
    if (inp > 0 || out > 0) {
      state.tokensIn += inp;
      state.tokensOut += out;
      state.hasTokens = true;
    }
  }

  const bType = Number(bubble.type ?? 0);
  if (bType === 1) {
    const rawText =
      typeof bubble.text === "string" && bubble.text.trim()
        ? bubble.text
        : typeof bubble.rawText === "string"
          ? bubble.rawText
          : "";
    const cleaned = cleanCursorUserText(rawText);
    if (cleaned) {
      events.push({
        type: "user",
        ts,
        native_event_id: bId,
        text: cleaned,
      });
    }
    return;
  }

  if (bType === 2) {
    // Thinking block (skip signature-only empty thinking)
    const thinking = bubble.thinking as Record<string, unknown> | undefined;
    if (thinking && typeof thinking.text === "string" && thinking.text.trim()) {
      events.push({
        type: "thinking",
        ts,
        native_event_id: bId,
        text: thinking.text,
        model: state.model,
      });
    }

    // Assistant prose
    if (typeof bubble.text === "string" && bubble.text.trim()) {
      events.push({
        type: "assistant",
        ts,
        native_event_id: bId,
        text: bubble.text.trim(),
        model: state.model,
      });
    }

    // Tool call + paired result inside `toolFormerData` (Cursor desktop v3 schema)
    const tfd = bubble.toolFormerData as Record<string, unknown> | undefined;
    if (tfd && typeof tfd === "object") {
      const name =
        typeof tfd.name === "string" && tfd.name
          ? tfd.name
          : typeof tfd.tool === "number"
            ? `cursor_tool_${tfd.tool}`
            : "unknown";
      const callId = sanitizeCallId(
        typeof tfd.toolCallId === "string" ? tfd.toolCallId : undefined,
        `cur_${bId ?? events.length + 1}`,
      );
      const args = safeJsonObject(tfd.params ?? tfd.rawArgs);
      events.push({
        type: "tool_call",
        ts,
        native_event_id: bId,
        call_id: callId,
        name,
        args,
      });

      const status = typeof tfd.status === "string" ? tfd.status.toLowerCase() : "";
      if (status === "completed" || status === "error" || status === "cancelled") {
        const resultRaw = tfd.result;
        const resultText =
          typeof resultRaw === "string"
            ? resultRaw
            : resultRaw !== undefined && resultRaw !== null
              ? JSON.stringify(resultRaw)
              : "";
        events.push({
          type: "tool_result",
          ts,
          native_event_id: bId,
          call_id: callId,
          ok: status === "completed",
          text: resultText,
          tool_name: name,
        });
      }
    }
  }
}

export class CursorAdapter implements SessionAdapter {
  readonly agent = "cursor";

  private headersByComposer = new Map<string, ComposerHeaderCache>();
  private workspaceMapByUserDir = new Map<string, Map<string, string>>();
  private transcriptParentByChild = new Map<string, string>();
  private transcriptCwdByComposer = new Map<string, string>();
  private batchOpen = false;
  private cachedDbs = new Map<string, SqliteDatabase>();

  open(): void {
    this.batchOpen = true;
  }

  close(): void {
    this.batchOpen = false;
    for (const db of this.cachedDbs.values()) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
    this.cachedDbs.clear();
  }

  private async acquireReadOnlyDb(
    dbPath: string,
  ): Promise<{ db: SqliteDatabase; owned: boolean } | null> {
    if (this.batchOpen) {
      const existing = this.cachedDbs.get(dbPath);
      if (existing) return { db: existing, owned: false };
      const opened = await openReadOnlySqlite(dbPath);
      if (!opened) return null;
      this.cachedDbs.set(dbPath, opened);
      return { db: opened, owned: false };
    }
    const opened = await openReadOnlySqlite(dbPath);
    return opened ? { db: opened, owned: true } : null;
  }

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const home = resolveHome(opts?.homeDir);
    const transcriptRoots = opts?.roots ?? [
      path.join(home, ".cursor", "projects"),
    ];
    const userDir = defaultCursorUserDir(home);
    const vscdbPath = path.join(userDir, "globalStorage", "state.vscdb");

    // 1. Scan agent-transcripts first to capture subagent folder links & CLI-only transcripts
    const transcriptRefs: NativeSessionRef[] = [];
    for (const root of transcriptRoots) {
      for await (const filePath of walkFiles(root, (full, name) => {
        return (
          name.endsWith(".jsonl") &&
          full.includes(`${path.sep}agent-transcripts${path.sep}`)
        );
      })) {
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(filePath);
        } catch {
          continue;
        }
        const stem = path.basename(filePath, ".jsonl");
        const parentDirName = path.basename(path.dirname(filePath));
        const isSubagent = parentDirName === "subagents";
        const parentNativeId = isSubagent
          ? path.basename(path.dirname(path.dirname(filePath)))
          : undefined;
        if (parentNativeId) {
          this.transcriptParentByChild.set(stem, parentNativeId);
        }

        const parts = filePath.split(path.sep);
        const atIdx = parts.indexOf("agent-transcripts");
        const encodedProj = atIdx > 0 ? parts[atIdx - 1] : undefined;
        if (encodedProj) {
          const decoded = resolveMungedCwd(encodedProj);
          if (decoded) this.transcriptCwdByComposer.set(stem, decoded);
        }

        transcriptRefs.push({
          agent: this.agent,
          native_id: stem,
          source_path: filePath,
          mtime_ms: stat.mtimeMs,
          size_bytes: stat.size,
          parent_native_id: parentNativeId,
        });
      }
    }

    // 2. Discover Cursor desktop composers from globalStorage/state.vscdb (unless explicit roots exclude desktop)
    const discoveredFromDb = new Set<string>();
    if (!opts?.roots && fs.existsSync(vscdbPath)) {
      const wsMap = loadWorkspaceStorageMap(userDir);
      this.workspaceMapByUserDir.set(userDir, wsMap);

      const dbHandle = await this.acquireReadOnlyDb(vscdbPath);
      if (dbHandle) {
        const db = dbHandle.db;
        try {
          const tables = new Set(
            db
              .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
              .all()
              .map((r) => String(r.name ?? "")),
          );

          if (tables.has("cursorDiskKV")) {
            // Compute per-composer bubble byte totals + max rowid in one fast pass.
            // Keeping true epoch `mtime_ms` separate from `fingerprint` avoids distorting
            // timestamps while still detecting new bubbles when Cursor skips bumping lastUpdatedAt.
            const bubbleStatsByComposer = new Map<
              string,
              { count: number; totalBytes: number; maxRowId: number }
            >();
            for (const row of db
              .prepare(
                `SELECT substr(key, 10, instr(substr(key, 10), ':') - 1) AS cid, COUNT(*) AS cnt, COALESCE(SUM(length(value)), 0) AS bytes, COALESCE(MAX(rowid), 0) AS max_rid FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;' AND value IS NOT NULL GROUP BY cid`,
              )
              .all()) {
              const cid = typeof row.cid === "string" ? row.cid : "";
              if (!cid) continue;
              bubbleStatsByComposer.set(cid, {
                count: Number(row.cnt ?? 0),
                totalBytes: Number(row.bytes ?? 0),
                maxRowId: Number(row.max_rid ?? 0),
              });
            }

            if (tables.has("composerHeaders")) {
              const rows = db
                .prepare(
                  `SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isSubagent, value, subagentTypeName FROM composerHeaders ORDER BY COALESCE(lastUpdatedAt, createdAt, 0) DESC`,
                )
                .all();
              for (const r of rows) {
                const cid = typeof r.composerId === "string" ? r.composerId : "";
                if (!cid || cid === "empty-state-draft") continue;

                let valObj: Record<string, unknown> | undefined;
                if (typeof r.value === "string" && r.value.trim()) {
                  try {
                    valObj = JSON.parse(r.value) as Record<string, unknown>;
                  } catch {
                    // ignore
                  }
                }
                if (valObj?.isDraft === true) continue;

                const bStat = bubbleStatsByComposer.get(cid);
                let fingerprintBytes = bStat?.totalBytes ?? 0;
                if (!bStat || bStat.count === 0) {
                  const dataRow = db
                    .prepare(
                      `SELECT length(value) AS len, json_array_length(json_extract(value, '$.conversation')) AS conv_len FROM cursorDiskKV WHERE key = ?`,
                    )
                    .get(`composerData:${cid}`);
                  const convLen = Number(dataRow?.conv_len ?? 0);
                  if (convLen <= 0) continue;
                  fingerprintBytes = Number(dataRow?.len ?? 0);
                }

                const updatedMs = Number(r.lastUpdatedAt ?? r.createdAt ?? 0);
                const createdMs = Number(r.createdAt ?? updatedMs);
                const exactSizeBytes =
                  fingerprintBytes + (bStat ? bStat.count : 0);
                const fingerprint = `${updatedMs}:${bStat?.count ?? 0}:${fingerprintBytes}:${bStat?.maxRowId ?? 0}`;
                const headerCache: ComposerHeaderCache = {
                  dbPath: vscdbPath,
                  composerId: cid,
                  workspaceId:
                    typeof r.workspaceId === "string" ? r.workspaceId : undefined,
                  createdAt: createdMs || undefined,
                  lastUpdatedAt: updatedMs || undefined,
                  isSubagent: Number(r.isSubagent ?? 0) === 1,
                  subagentTypeName:
                    typeof r.subagentTypeName === "string" && r.subagentTypeName
                      ? r.subagentTypeName
                      : undefined,
                  headerJson: valObj,
                };
                this.headersByComposer.set(cid, headerCache);
                discoveredFromDb.add(cid);

                const parentNativeId =
                  this.transcriptParentByChild.get(cid) ??
                  extractParentIdFromComposer(valObj, undefined);

                yield {
                  agent: this.agent,
                  native_id: cid,
                  source_path: `${vscdbPath}#composer:${cid}`,
                  mtime_ms: updatedMs || createdMs || 0,
                  size_bytes: exactSizeBytes,
                  fingerprint,
                  parent_native_id: parentNativeId,
                  subagent_role: headerCache.subagentTypeName,
                };
              }
            } else {
              // Fallback for older Cursor DBs without composerHeaders table
              const rows = db
                .prepare(
                  `SELECT key, length(value) AS len, json_extract(value, '$.createdAt') AS createdAt, json_extract(value, '$.lastUpdatedAt') AS lastUpdatedAt FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;' AND value IS NOT NULL`,
                )
                .all();
              for (const r of rows) {
                const key = typeof r.key === "string" ? r.key : "";
                const cid = key.replace(/^composerData:/, "");
                if (!cid || cid === "empty-state-draft") continue;
                const bStat = bubbleStatsByComposer.get(cid);
                if (!bStat || bStat.count === 0) continue;
                const updatedMs = Number(r.lastUpdatedAt ?? r.createdAt ?? 0);
                const fingerprint = `${updatedMs}:${bStat.count}:${bStat.totalBytes}:${bStat.maxRowId}`;
                this.headersByComposer.set(cid, {
                  dbPath: vscdbPath,
                  composerId: cid,
                  createdAt: Number(r.createdAt ?? 0) || undefined,
                  lastUpdatedAt: updatedMs || undefined,
                });
                discoveredFromDb.add(cid);
                yield {
                  agent: this.agent,
                  native_id: cid,
                  source_path: `${vscdbPath}#composer:${cid}`,
                  mtime_ms: updatedMs || 0,
                  size_bytes: bStat.totalBytes + bStat.count,
                  fingerprint,
                  parent_native_id: this.transcriptParentByChild.get(cid),
                };
              }
            }
          }
        } finally {
          if (dbHandle.owned) db.close();
        }
      }
    }

    // 3. Yield transcript-only sessions not already superseded by richer state.vscdb entries
    for (const ref of transcriptRefs) {
      if (!discoveredFromDb.has(ref.native_id)) {
        yield ref;
      }
    }
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    const marker = "#composer:";
    const markerIdx = ref.source_path.indexOf(marker);
    if (markerIdx !== -1) {
      const dbPath = ref.source_path.slice(0, markerIdx);
      const cid = ref.source_path.slice(markerIdx + marker.length);
      return this.extractFromVscdb(dbPath, cid, ref);
    }
    return this.extractFromTranscriptJsonl(ref);
  }

  private async extractFromVscdb(
    dbPath: string,
    cid: string,
    ref: NativeSessionRef,
  ): Promise<RawExtractedSession | null> {
    const dbHandle = await this.acquireReadOnlyDb(dbPath);
    if (!dbHandle) return null;
    const db = dbHandle.db;

    const diag = createDiagnosticsTracker();
    try {
      const dataRow = db
        .prepare(`SELECT value FROM cursorDiskKV WHERE key = ?`)
        .get(`composerData:${cid}`);
      let dataObj: Record<string, unknown> | undefined;
      if (typeof dataRow?.value === "string" && dataRow.value.trim()) {
        diag.recordLine();
        try {
          dataObj = JSON.parse(dataRow.value) as Record<string, unknown>;
        } catch {
          diag.recordParseError();
        }
      }

      const headerCache = this.headersByComposer.get(cid);
      const headerJson = headerCache?.headerJson;
      const userDir = path.resolve(dbPath, "../..");
      const wsMap =
        this.workspaceMapByUserDir.get(userDir) ?? new Map<string, string>();

      // Read all bubble rows for this composer using indexed key range seek
      const bubblePrefix = `bubbleId:${cid}:`;
      const bubbleEnd = `bubbleId:${cid};`;
      const bubbleRows = db
        .prepare(
          `SELECT rowid, key, value FROM cursorDiskKV WHERE key >= ? AND key < ? AND value IS NOT NULL ORDER BY rowid ASC`,
        )
        .all(bubblePrefix, bubbleEnd);

      const bubblesById = new Map<string, Record<string, unknown>>();
      const orderedBubbles: Record<string, unknown>[] = [];
      let totalSourceBytes =
        typeof dataRow?.value === "string"
          ? Buffer.byteLength(dataRow.value, "utf8")
          : 0;

      for (const br of bubbleRows) {
        if (typeof br.value !== "string" || !br.value.trim()) continue;
        totalSourceBytes += Buffer.byteLength(br.value, "utf8");
        diag.recordLine();
        try {
          const parsed = JSON.parse(br.value) as Record<string, unknown>;
          const keyStr = typeof br.key === "string" ? br.key : "";
          const bid =
            typeof parsed.bubbleId === "string"
              ? parsed.bubbleId
              : keyStr.slice(bubblePrefix.length);
          if (bid) bubblesById.set(bid, parsed);
          orderedBubbles.push(parsed);
        } catch {
          diag.recordParseError();
        }
      }
      // Preserve deterministic ref.size_bytes from discover() so watermarks match on subsequent runs!

      // Determine canonical bubble order:
      // 1) `fullConversationHeadersOnly[].bubbleId` (modern Cursor v3+)
      // 2) inline `dataObj.conversation[]` (legacy Cursor composers)
      // 3) rowid/timestamp-ordered bubble rows
      let sequence: Record<string, unknown>[] = [];
      const fch = dataObj?.fullConversationHeadersOnly;
      if (Array.isArray(fch) && fch.length > 0 && bubblesById.size > 0) {
        const used = new Set<string>();
        for (const h of fch) {
          if (!h || typeof h !== "object") continue;
          const bid = (h as Record<string, unknown>).bubbleId;
          if (typeof bid === "string" && bubblesById.has(bid)) {
            sequence.push(bubblesById.get(bid)!);
            used.add(bid);
          }
        }
        // Append any trailing bubbles not yet listed in headers
        for (const [bid, b] of bubblesById) {
          if (!used.has(bid)) sequence.push(b);
        }
      } else if (orderedBubbles.length > 0) {
        sequence = orderedBubbles;
      } else if (Array.isArray(dataObj?.conversation)) {
        sequence = (dataObj.conversation as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === "object"),
        );
      }

      const events: RawEventInput[] = [];
      const modelCfg = dataObj?.modelConfig as Record<string, unknown> | undefined;
      const initialModel =
        modelCfg &&
        typeof modelCfg.modelName === "string" &&
        modelCfg.modelName !== "default"
          ? modelCfg.modelName
          : undefined;

      const state = {
        model: initialModel,
        cwdAbs:
          extractCwdFromHeaderOrData(
            headerJson,
            dataObj,
            headerCache?.workspaceId,
            wsMap,
          ) ?? this.transcriptCwdByComposer.get(cid),
        createdAt: toIsoTimestamp(
          headerCache?.createdAt ?? dataObj?.createdAt,
        ),
        updatedAt: toIsoTimestamp(
          headerCache?.lastUpdatedAt ?? dataObj?.lastUpdatedAt,
        ),
        tokensIn: 0,
        tokensOut: 0,
        hasTokens: false,
      };

      for (const bubble of sequence) {
        parseBubbleEvents(bubble, events, state);
      }

      const title =
        (typeof headerJson?.name === "string" && headerJson.name.trim()
          ? headerJson.name.trim()
          : undefined) ??
        (typeof dataObj?.name === "string" && dataObj.name.trim()
          ? dataObj.name.trim()
          : undefined) ??
        (typeof headerJson?.subtitle === "string" && headerJson.subtitle.trim()
          ? headerJson.subtitle.trim()
          : undefined);

      const parentNativeId =
        ref.parent_native_id ??
        this.transcriptParentByChild.get(cid) ??
        extractParentIdFromComposer(headerJson, dataObj);

      return {
        agent: this.agent,
        native_id: cid,
        model: state.model,
        cwd_abs: state.cwdAbs,
        title,
        lineage: parentNativeId
          ? {
              parent_native_id: parentNativeId,
              relation: "spawn",
              role: ref.subagent_role ?? headerCache?.subagentTypeName,
            }
          : undefined,
        tokens_in: state.hasTokens ? state.tokensIn : undefined,
        tokens_out: state.hasTokens ? state.tokensOut : undefined,
        created_at: state.createdAt,
        updated_at: state.updatedAt,
        events,
        diagnostics: diag.finish(),
      };
    } finally {
      if (dbHandle.owned) db.close();
    }
  }

  private async extractFromTranscriptJsonl(
    ref: NativeSessionRef,
  ): Promise<RawExtractedSession | null> {
    const events: RawEventInput[] = [];
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(ref.source_path);
    } catch {
      return null;
    }

    const parts = ref.source_path.split(path.sep);
    const atIdx = parts.indexOf("agent-transcripts");
    const encodedProj = atIdx > 0 ? parts[atIdx - 1] : undefined;
    const cwdAbs = encodedProj ? resolveMungedCwd(encodedProj) : undefined;

    const fallbackTs = new Date(stat.mtimeMs).toISOString();
    let currentTurnTs: string | undefined;
    let firstTs: string | undefined;
    let lastTs: string | undefined;

    const diag = createDiagnosticsTracker();
    for await (const rec of readJsonlRecords(ref.source_path, diag)) {
      const role = typeof rec.role === "string" ? rec.role : "";
      if (!role) {
        const recType = typeof rec.type === "string" ? rec.type : "";
        if (recType && !CURSOR_KNOWN_IGNORED_TYPES.has(recType)) {
          diag.recordUnknownType(recType);
        }
        continue;
      }

      const msg = rec.message as Record<string, unknown> | undefined;
      const content = msg?.content ?? rec.content;

      if (role === "user") {
        const textParts: string[] = [];
        if (typeof content === "string") {
          textParts.push(content);
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string") {
              textParts.push(b.text);
            }
          }
        }
        const rawCombined = textParts.join("\n");
        const parsedTs = parseCursorEmbeddedTimestamp(rawCombined);
        if (parsedTs) {
          currentTurnTs = parsedTs;
          if (!firstTs || parsedTs < firstTs) firstTs = parsedTs;
          if (!lastTs || parsedTs > lastTs) lastTs = parsedTs;
        }
        const cleaned = cleanCursorUserText(rawCombined);
        if (cleaned) {
          events.push({ type: "user", ts: currentTurnTs, text: cleaned });
        }
      } else if (role === "assistant") {
        if (typeof content === "string" && content.trim()) {
          events.push({
            type: "assistant",
            ts: currentTurnTs,
            text: content.trim(),
          });
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            const bt = typeof b.type === "string" ? b.type : "";
            if (
              bt === "thinking" &&
              typeof b.thinking === "string" &&
              b.thinking.trim()
            ) {
              events.push({
                type: "thinking",
                ts: currentTurnTs,
                text: b.thinking,
              });
            } else if (
              bt === "text" &&
              typeof b.text === "string" &&
              b.text.trim()
            ) {
              events.push({
                type: "assistant",
                ts: currentTurnTs,
                text: b.text,
              });
            } else if (bt === "tool_use") {
              const name = typeof b.name === "string" ? b.name : "unknown";
              const callId = sanitizeCallId(
                typeof b.id === "string" ? b.id : undefined,
                `cur_call_${events.length + 1}`,
              );
              events.push({
                type: "tool_call",
                ts: currentTurnTs,
                call_id: callId,
                name,
                args: safeJsonObject(b.input),
              });
            } else if (bt) {
              diag.recordUnknownBlock(`assistant:${bt}`);
            }
          }
        }
      }
    }

    const createdAt =
      firstTs ??
      (stat.birthtimeMs > 0
        ? new Date(stat.birthtimeMs).toISOString()
        : fallbackTs);
    const updatedAt = lastTs ?? fallbackTs;

    return {
      agent: this.agent,
      native_id: ref.native_id,
      cwd_abs: cwdAbs,
      lineage: ref.parent_native_id
        ? {
            parent_native_id: ref.parent_native_id,
            relation: "spawn",
          }
        : undefined,
      created_at: createdAt,
      updated_at: updatedAt,
      events,
      diagnostics: diag.finish(),
    };
  }
}
