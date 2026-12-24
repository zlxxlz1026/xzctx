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
  resolveHome,
  safeJsonObject,
  toIsoTimestamp,
  walkFiles,
} from "./utils.js";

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

function getTableColumns(db: SqliteDatabase, tableName: string): Set<string> {
  try {
    return new Set(
      db
        .prepare(`PRAGMA table_info(${tableName})`)
        .all()
        .map((r) => String(r.name ?? "")),
    );
  } catch {
    return new Set();
  }
}

function toEpochMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function stringifyPayload(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function defaultOpenCodeDataDirs(homeDir: string): string[] {
  const dirs: string[] = [];
  if (process.env.OPENCODE_DATA?.trim()) {
    dirs.push(path.resolve(process.env.OPENCODE_DATA.trim()));
  }
  if (process.env.XDG_DATA_HOME?.trim()) {
    dirs.push(path.join(path.resolve(process.env.XDG_DATA_HOME.trim()), "opencode"));
  }
  dirs.push(path.join(homeDir, ".local", "share", "opencode"));
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    dirs.push(path.join(localAppData, "opencode"));
  }
  return Array.from(new Set(dirs));
}

const OPENCODE_KNOWN_IGNORED_PARTS = new Set([
  "step-start",
  "step-finish",
  "snapshot",
  "patch",
  "agent",
  "retry",
  "source-url",
]);

const OPENCODE_KNOWN_V2_IGNORED_TYPES = new Set([
  "system",
  "synthetic",
  "idle",
  "agent-switched",
  "model-switched",
  "step-start",
  "step-finish",
  "snapshot",
  "patch",
]);

function extractModelFromRecord(obj: Record<string, unknown> | undefined): string | undefined {
  if (!obj) return undefined;
  const direct = obj.modelID ?? obj.model_id;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const m = obj.model;
  if (typeof m === "string" && m.trim()) {
    if (m.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(m) as Record<string, unknown>;
        return extractModelFromRecord(parsed);
      } catch {
        return m.trim();
      }
    }
    return m.trim();
  }
  if (m && typeof m === "object") {
    const rec = m as Record<string, unknown>;
    for (const k of ["modelID", "id", "model", "name"]) {
      if (typeof rec[k] === "string" && (rec[k] as string).trim()) {
        return (rec[k] as string).trim();
      }
    }
  }
  return undefined;
}

function buildFileAttachment(part: Record<string, unknown>): AttachmentRef {
  const mime = typeof part.mime === "string" ? part.mime.toLowerCase() : "";
  const url = typeof part.url === "string" ? part.url : undefined;
  const filename =
    typeof part.filename === "string" && part.filename.trim()
      ? part.filename.trim()
      : undefined;
  const source = part.source as Record<string, unknown> | undefined;
  const sourcePath =
    typeof source?.path === "string" && source.path.trim()
      ? source.path.trim()
      : url && !url.startsWith("data:")
        ? url
        : undefined;
  const kind: AttachmentRef["kind"] = mime.startsWith("image/")
    ? "image"
    : "file";
  const bytes =
    url && url.startsWith("data:")
      ? Math.round((url.length * 3) / 4)
      : undefined;
  return {
    kind,
    ...(filename ? { name: filename } : {}),
    ...(sourcePath ? { path: sourcePath } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

interface ExtractState {
  model?: string;
  agentRole?: string;
  tokensIn: number;
  tokensOut: number;
  hasTokens: boolean;
  createdAt?: string;
  updatedAt?: string;
}

function accumulateMessageTokens(
  msgData: Record<string, unknown>,
  state: ExtractState,
): void {
  const tokens = msgData.tokens as Record<string, unknown> | undefined;
  if (!tokens || typeof tokens !== "object") return;
  const inp = Number(tokens.input ?? 0);
  const out = Number(tokens.output ?? 0);
  const reasoning = Number(tokens.reasoning ?? 0);
  const cache = tokens.cache as Record<string, unknown> | undefined;
  const cacheRead = Number(cache?.read ?? 0);
  const cacheWrite = Number(cache?.write ?? 0);
  const totalIn = inp + cacheRead + cacheWrite;
  const totalOut = out + reasoning;
  if (totalIn > 0 || totalOut > 0) {
    state.tokensIn += totalIn;
    state.tokensOut += totalOut;
    state.hasTokens = true;
  }
}

function processV1MessageAndParts(
  msgId: string,
  msgData: Record<string, unknown>,
  msgTs: string | undefined,
  parts: Array<{ id: string; ts?: string; data: Record<string, unknown> }>,
  events: RawEventInput[],
  state: ExtractState,
  diag: ReturnType<typeof createDiagnosticsTracker>,
): void {
  const role = typeof msgData.role === "string" ? msgData.role.toLowerCase() : "";
  if (role === "system") return;

  const msgModel = extractModelFromRecord(msgData);
  if (msgModel) state.model = msgModel;
  if (typeof msgData.agent === "string" && msgData.agent.trim()) {
    state.agentRole = msgData.agent.trim();
  }
  accumulateMessageTokens(msgData, state);

  const isCompactionSummaryMsg =
    msgData.summary === true || msgData.mode === "compaction";

  const pendingUserAttachments: AttachmentRef[] = [];
  const userTextChunks: Array<{ id: string; ts?: string; text: string }> = [];
  const deferredAfterUser: RawEventInput[] = [];
  const pushTarget = role === "user" ? deferredAfterUser : events;

  for (const partItem of parts) {
    const p = partItem.data;
    const pType = typeof p.type === "string" ? p.type : "";
    const pTs = partItem.ts ?? msgTs;
    const evId = partItem.id || msgId;

    if (pType === "text") {
      if (p.ignored === true) continue;
      const text = typeof p.text === "string" ? p.text.trim() : "";
      if (!text) continue;

      if (isCompactionSummaryMsg) {
        pushTarget.push({
          type: "checkpoint",
          kind: "compaction",
          ts: pTs,
          native_event_id: evId,
          text,
        });
        continue;
      }

      if (role === "user") {
        if (p.synthetic === true) continue;
        userTextChunks.push({ id: evId, ts: pTs, text });
      } else if (role === "assistant") {
        events.push({
          type: "assistant",
          ts: pTs,
          native_event_id: evId,
          text,
          model: msgModel ?? state.model,
        });
      }
      continue;
    }

    if (pType === "reasoning") {
      const text = typeof p.text === "string" ? p.text.trim() : "";
      if (text) {
        pushTarget.push({
          type: "thinking",
          ts: pTs,
          native_event_id: evId,
          text,
          model: msgModel ?? state.model,
        });
      }
      continue;
    }

    if (pType === "file") {
      const att = buildFileAttachment(p);
      if (role === "user") {
        pendingUserAttachments.push(att);
      } else {
        const label = att.path ?? att.name ?? att.kind;
        events.push({
          type: "checkpoint",
          kind: "note",
          ts: pTs,
          native_event_id: evId,
          text: `[attachment:${att.kind}] ${label}`,
        });
      }
      continue;
    }

    if (pType === "compaction") {
      const text =
        (typeof p.text === "string" && p.text.trim()) ||
        (typeof p.summary === "string" && p.summary.trim()) ||
        "Context compacted";
      pushTarget.push({
        type: "checkpoint",
        kind: "compaction",
        ts: pTs,
        native_event_id: evId,
        text,
      });
      continue;
    }

    if (pType === "subtask") {
      const childId =
        (typeof p.sessionId === "string" && p.sessionId.trim()) ||
        (typeof p.sessionID === "string" && p.sessionID.trim()) ||
        undefined;
      const promptBrief =
        typeof p.prompt === "string"
          ? p.prompt
          : typeof p.description === "string"
            ? p.description
            : undefined;
      const subRole = typeof p.agent === "string" ? p.agent : undefined;
      if (childId) {
        pushTarget.push({
          type: "subagent_ref",
          ts: pTs,
          native_event_id: evId,
          child_native_id: childId,
          ...(subRole ? { role: subRole } : {}),
          ...(promptBrief ? { prompt_brief: promptBrief.slice(0, 300) } : {}),
          status: "completed",
        });
      } else if (promptBrief) {
        pushTarget.push({
          type: "checkpoint",
          kind: "note",
          ts: pTs,
          native_event_id: evId,
          text: `[subtask${subRole ? `:${subRole}` : ""}] ${promptBrief}`,
        });
      }
      continue;
    }

    if (pType === "tool") {
      const name =
        (typeof p.tool === "string" && p.tool.trim()) ||
        (typeof p.name === "string" && p.name.trim()) ||
        "unknown";
      const st = (p.state && typeof p.state === "object"
        ? (p.state as Record<string, unknown>)
        : undefined);
      const callId =
        (typeof p.callID === "string" && p.callID.trim()) ||
        (typeof st?.callID === "string" && st.callID.trim()) ||
        evId;
      const args = safeJsonObject(st?.input ?? p.input);
      const stTime = st?.time as Record<string, unknown> | undefined;
      const callTs = toIsoTimestamp(stTime?.start) ?? pTs;
      const endTs = toIsoTimestamp(stTime?.end) ?? pTs;

      if (typeof st?.reasoning === "string" && st.reasoning.trim()) {
        pushTarget.push({
          type: "thinking",
          ts: callTs,
          native_event_id: evId,
          text: st.reasoning.trim(),
          model: msgModel ?? state.model,
        });
      }

      pushTarget.push({
        type: "tool_call",
        ts: callTs,
        native_event_id: evId,
        call_id: callId,
        name,
        args,
      });

      const status =
        typeof st?.status === "string" ? st.status.toLowerCase() : "";
      const metaObj = st?.metadata as Record<string, unknown> | undefined;
      const spawnedChildId =
        (typeof metaObj?.sessionId === "string" && metaObj.sessionId.trim()) ||
        (typeof metaObj?.sessionID === "string" && metaObj.sessionID.trim()) ||
        (typeof metaObj?.childSessionId === "string" &&
          metaObj.childSessionId.trim()) ||
        undefined;

      if (spawnedChildId) {
        const subRole =
          (typeof args?.subagent_type === "string" && args.subagent_type.trim()) ||
          (typeof args?.agent === "string" && args.agent.trim()) ||
          undefined;
        const promptBrief =
          (typeof args?.description === "string" && args.description.trim()) ||
          (typeof args?.prompt === "string" && args.prompt.trim()) ||
          undefined;
        const summary = stringifyPayload(st?.output ?? st?.error).trim();
        pushTarget.push({
          type: "subagent_ref",
          ts: endTs,
          native_event_id: evId,
          call_id: callId,
          child_native_id: spawnedChildId,
          ...(subRole ? { role: subRole } : {}),
          ...(promptBrief ? { prompt_brief: promptBrief.slice(0, 300) } : {}),
          ...(summary ? { summary: summary.slice(0, 600) } : {}),
          status:
            status === "error" || status === "failed"
              ? "failed"
              : status === "running" || status === "pending"
                ? "running"
                : "completed",
        });
      } else if (
        status === "completed" ||
        status === "error" ||
        status === "failed"
      ) {
        const ok = status === "completed" && !st?.error;
        const text = ok
          ? stringifyPayload(st?.output)
          : stringifyPayload(st?.error ?? st?.output);
        pushTarget.push({
          type: "tool_result",
          ts: endTs,
          native_event_id: evId,
          call_id: callId,
          ok,
          text,
          tool_name: name,
        });
      }
      continue;
    }

    if (pType && !OPENCODE_KNOWN_IGNORED_PARTS.has(pType)) {
      diag.recordUnknownBlock(pType);
    }
  }

  if (role === "user" && (userTextChunks.length > 0 || pendingUserAttachments.length > 0)) {
    const combinedText = userTextChunks.map((c) => c.text).join("\n\n").trim();
    const firstChunk = userTextChunks[0];
    events.push({
      type: "user",
      ts: firstChunk?.ts ?? msgTs,
      native_event_id: firstChunk?.id ?? msgId,
      text: combinedText,
      ...(pendingUserAttachments.length > 0
        ? { attachments: pendingUserAttachments }
        : {}),
    });
  }
  if (deferredAfterUser.length > 0) {
    events.push(...deferredAfterUser);
  }
}

export class OpenCodeAdapter implements SessionAdapter {
  readonly agent = "opencode";

  private batchOpen = false;
  private cachedDbs = new Map<string, SqliteDatabase>();
  private legacyMetaBySessionPath = new Map<
    string,
    { storageDir: string; sessionObj: Record<string, unknown> }
  >();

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

  private resolveCandidates(opts?: DiscoverOptions): {
    dbPaths: string[];
    storageDirs: string[];
  } {
    const dbPaths: string[] = [];
    const storageDirs: string[] = [];

    const roots =
      opts?.roots ?? defaultOpenCodeDataDirs(resolveHome(opts?.homeDir));
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(root);
      } catch {
        continue;
      }
      if (st.isFile()) {
        if (/\.(?:db|sqlite|sqlite3)$/i.test(root)) {
          dbPaths.push(root);
        }
        continue;
      }
      const defaultDb = path.join(root, "opencode.db");
      if (fs.existsSync(defaultDb)) {
        dbPaths.push(defaultDb);
      }
      // Also scan channel-named OpenCode SQLite DBs (e.g. opencode-beta.db) or custom *.db files
      try {
        const extraDbs = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((ent) => ent.isFile() && ent.name.endsWith(".db"))
          .map((ent) => path.join(root, ent.name))
          .sort();
        for (const p of extraDbs) {
          dbPaths.push(p);
        }
      } catch {
        // ignore
      }
      const storageDir = path.join(root, "storage");
      if (fs.existsSync(path.join(storageDir, "session"))) {
        storageDirs.push(storageDir);
      } else if (fs.existsSync(path.join(root, "session"))) {
        storageDirs.push(root);
      }
    }

    return {
      dbPaths: Array.from(new Set(dbPaths)),
      storageDirs: Array.from(new Set(storageDirs)),
    };
  }

  async *discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef> {
    const { dbPaths, storageDirs } = this.resolveCandidates(opts);
    const seenIds = new Set<string>();

    for (const dbPath of dbPaths) {
      const dbHandle = await this.acquireReadOnlyDb(dbPath);
      if (!dbHandle) continue;
      const db = dbHandle.db;
      try {
        const tables = new Set(
          db
            .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
            .all()
            .map((r) => String(r.name ?? "")),
        );

        // 1) OpenCode v1 schema: session + message + part
        if (tables.has("session") && tables.has("message")) {
          const sCols = getTableColumns(db, "session");
          const hasPart = tables.has("part");

          const msgStats = new Map<
            string,
            { count: number; bytes: number; maxRid: number }
          >();
          for (const row of db
            .prepare(
              `SELECT session_id, COUNT(*) AS cnt, COALESCE(SUM(length(data)), 0) AS bytes, COALESCE(MAX(rowid), 0) AS max_rid FROM message GROUP BY session_id`,
            )
            .all()) {
            const sid = typeof row.session_id === "string" ? row.session_id : "";
            if (!sid) continue;
            msgStats.set(sid, {
              count: Number(row.cnt ?? 0),
              bytes: Number(row.bytes ?? 0),
              maxRid: Number(row.max_rid ?? 0),
            });
          }

          const partStats = new Map<
            string,
            { count: number; bytes: number; maxRid: number }
          >();
          if (hasPart) {
            const pCols = getTableColumns(db, "part");
            const partStatsSql = pCols.has("session_id")
              ? `SELECT session_id, COUNT(*) AS cnt, COALESCE(SUM(length(data)), 0) AS bytes, COALESCE(MAX(rowid), 0) AS max_rid FROM part GROUP BY session_id`
              : `SELECT m.session_id AS session_id, COUNT(*) AS cnt, COALESCE(SUM(length(p.data)), 0) AS bytes, COALESCE(MAX(p.rowid), 0) AS max_rid FROM part p INNER JOIN message m ON p.message_id = m.id GROUP BY m.session_id`;
            for (const row of db.prepare(partStatsSql).all()) {
              const sid =
                typeof row.session_id === "string" ? row.session_id : "";
              if (!sid) continue;
              partStats.set(sid, {
                count: Number(row.cnt ?? 0),
                bytes: Number(row.bytes ?? 0),
                maxRid: Number(row.max_rid ?? 0),
              });
            }
          }

          const selectFields = [
            "id",
            sCols.has("parent_id") ? "parent_id" : "NULL AS parent_id",
            sCols.has("time_created") ? "time_created" : "0 AS time_created",
            sCols.has("time_updated") ? "time_updated" : "0 AS time_updated",
            sCols.has("agent") ? "agent" : "NULL AS agent",
          ];
          const rows = db
            .prepare(
              `SELECT ${selectFields.join(", ")} FROM session ORDER BY COALESCE(time_updated, time_created, 0) DESC`,
            )
            .all();

          for (const r of rows) {
            const sid = typeof r.id === "string" ? r.id : "";
            if (!sid || seenIds.has(sid)) continue;
            const ms = msgStats.get(sid);
            const ps = partStats.get(sid);
            if ((!ms || ms.count === 0) && (!ps || ps.count === 0)) continue;

            seenIds.add(sid);
            const updatedMs =
              toEpochMs(r.time_updated) || toEpochMs(r.time_created);
            const totalBytes = (ms?.bytes ?? 0) + (ps?.bytes ?? 0);
            const sizeBytes = totalBytes + (ms?.count ?? 0) + (ps?.count ?? 0);
            const fingerprint = `v1:${updatedMs}:${ms?.count ?? 0}:${ps?.count ?? 0}:${totalBytes}:${ms?.maxRid ?? 0}:${ps?.maxRid ?? 0}`;
            const parentId =
              typeof r.parent_id === "string" && r.parent_id.trim()
                ? r.parent_id.trim()
                : undefined;
            const role =
              typeof r.agent === "string" && r.agent.trim()
                ? r.agent.trim()
                : undefined;

            yield {
              agent: this.agent,
              native_id: sid,
              source_path: `${dbPath}#session:${sid}`,
              mtime_ms: updatedMs,
              size_bytes: sizeBytes,
              fingerprint,
              parent_native_id: parentId,
              subagent_role: parentId ? role : undefined,
            };
          }
        }

        // 2) OpenCode v2 schema: session_v2 + session_message
        if (tables.has("session_v2") && tables.has("session_message")) {
          const sCols = getTableColumns(db, "session_v2");
          const msgStats = new Map<
            string,
            { count: number; bytes: number; maxRid: number }
          >();
          for (const row of db
            .prepare(
              `SELECT session_id, COUNT(*) AS cnt, COALESCE(SUM(length(data)), 0) AS bytes, COALESCE(MAX(rowid), 0) AS max_rid FROM session_message GROUP BY session_id`,
            )
            .all()) {
            const sid = typeof row.session_id === "string" ? row.session_id : "";
            if (!sid) continue;
            msgStats.set(sid, {
              count: Number(row.cnt ?? 0),
              bytes: Number(row.bytes ?? 0),
              maxRid: Number(row.max_rid ?? 0),
            });
          }

          const selectFields = [
            "id",
            sCols.has("parent_id") ? "parent_id" : "NULL AS parent_id",
            sCols.has("time_created") ? "time_created" : "0 AS time_created",
            sCols.has("time_updated") ? "time_updated" : "0 AS time_updated",
            sCols.has("agent") ? "agent" : "NULL AS agent",
          ];
          const rows = db
            .prepare(
              `SELECT ${selectFields.join(", ")} FROM session_v2 ORDER BY COALESCE(time_updated, time_created, 0) DESC`,
            )
            .all();

          for (const r of rows) {
            const sid = typeof r.id === "string" ? r.id : "";
            if (!sid || seenIds.has(sid)) continue;
            const ms = msgStats.get(sid);
            if (!ms || ms.count === 0) continue;

            seenIds.add(sid);
            const updatedMs =
              toEpochMs(r.time_updated) || toEpochMs(r.time_created);
            const sizeBytes = ms.bytes + ms.count;
            const fingerprint = `v2:${updatedMs}:${ms.count}:${ms.bytes}:${ms.maxRid}`;
            const parentId =
              typeof r.parent_id === "string" && r.parent_id.trim()
                ? r.parent_id.trim()
                : undefined;
            const role =
              typeof r.agent === "string" && r.agent.trim()
                ? r.agent.trim()
                : undefined;

            yield {
              agent: this.agent,
              native_id: sid,
              source_path: `${dbPath}#session_v2:${sid}`,
              mtime_ms: updatedMs,
              size_bytes: sizeBytes,
              fingerprint,
              parent_native_id: parentId,
              subagent_role: parentId ? role : undefined,
            };
          }
        }
      } finally {
        if (dbHandle.owned) db.close();
      }
    }

    // 3) Legacy JSON file storage fallback (`storage/session/<project>/ses_*.json`)
    for (const storageDir of storageDirs) {
      const sessionRoot = path.join(storageDir, "session");
      for await (const fp of walkFiles(
        sessionRoot,
        (_full, name) => name.endsWith(".json"),
        4,
      )) {
        let obj: Record<string, unknown>;
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(fp);
          obj = JSON.parse(await fs.promises.readFile(fp, "utf8")) as Record<
            string,
            unknown
          >;
        } catch {
          continue;
        }
        const sid =
          typeof obj.id === "string" && obj.id.trim()
            ? obj.id.trim()
            : path.basename(fp, ".json");
        if (!sid || seenIds.has(sid)) continue;

        const msgDir = path.join(storageDir, "message", sid);
        let msgCount = 0;
        let partCount = 0;
        let msgBytes = stat.size;
        let latestMtime = stat.mtimeMs;
        if (fs.existsSync(msgDir)) {
          try {
            for (const ent of fs.readdirSync(msgDir, { withFileTypes: true })) {
              if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
              const mst = fs.statSync(path.join(msgDir, ent.name));
              msgCount += 1;
              msgBytes += mst.size;
              if (mst.mtimeMs > latestMtime) latestMtime = mst.mtimeMs;

              const msgIdStem = ent.name.slice(0, -".json".length);
              const partDir = path.join(storageDir, "part", msgIdStem);
              if (fs.existsSync(partDir)) {
                try {
                  for (const pent of fs.readdirSync(partDir, { withFileTypes: true })) {
                    if (!pent.isFile() || !pent.name.endsWith(".json")) continue;
                    const pst = fs.statSync(path.join(partDir, pent.name));
                    partCount += 1;
                    msgBytes += pst.size;
                    if (pst.mtimeMs > latestMtime) latestMtime = pst.mtimeMs;
                  }
                } catch {
                  // ignore
                }
              }
            }
          } catch {
            // ignore
          }
        }
        if (msgCount === 0) continue;

        seenIds.add(sid);
        this.legacyMetaBySessionPath.set(fp, { storageDir, sessionObj: obj });

        const timeObj = obj.time as Record<string, unknown> | undefined;
        const updatedMs = Math.max(
          toEpochMs(timeObj?.updated ?? obj.time_updated),
          latestMtime,
        );
        const parentId =
          (typeof obj.parentID === "string" && obj.parentID.trim()) ||
          (typeof obj.parent_id === "string" && obj.parent_id.trim()) ||
          undefined;

        yield {
          agent: this.agent,
          native_id: sid,
          source_path: fp,
          mtime_ms: updatedMs,
          size_bytes: msgBytes,
          fingerprint: `legacy:${updatedMs}:${msgCount}:${partCount}:${msgBytes}`,
          parent_native_id: parentId,
        };
      }
    }
  }

  async extract(ref: NativeSessionRef): Promise<RawExtractedSession | null> {
    const v1Marker = "#session:";
    const v1Idx = ref.source_path.indexOf(v1Marker);
    if (v1Idx !== -1) {
      return this.extractV1Sqlite(
        ref.source_path.slice(0, v1Idx),
        ref.source_path.slice(v1Idx + v1Marker.length),
        ref,
      );
    }

    const v2Marker = "#session_v2:";
    const v2Idx = ref.source_path.indexOf(v2Marker);
    if (v2Idx !== -1) {
      return this.extractV2Sqlite(
        ref.source_path.slice(0, v2Idx),
        ref.source_path.slice(v2Idx + v2Marker.length),
        ref,
      );
    }

    return this.extractLegacyStorage(ref);
  }

  private async extractV1Sqlite(
    dbPath: string,
    sessionId: string,
    ref: NativeSessionRef,
  ): Promise<RawExtractedSession | null> {
    const dbHandle = await this.acquireReadOnlyDb(dbPath);
    if (!dbHandle) return null;
    const db = dbHandle.db;
    const diag = createDiagnosticsTracker();

    try {
      const tables = new Set(
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
          .all()
          .map((r) => String(r.name ?? "")),
      );
      const sCols = getTableColumns(db, "session");
      const mCols = getTableColumns(db, "message");
      const hasPart = tables.has("part");
      const pCols = hasPart ? getTableColumns(db, "part") : new Set<string>();

      const sessionSelect = [
        "id",
        sCols.has("project_id") ? "project_id" : "NULL AS project_id",
        sCols.has("parent_id") ? "parent_id" : "NULL AS parent_id",
        sCols.has("title") ? "title" : "NULL AS title",
        sCols.has("directory") ? "directory" : "NULL AS directory",
        sCols.has("version") ? "version" : "NULL AS version",
        sCols.has("model") ? "model" : "NULL AS model",
        sCols.has("agent") ? "agent" : "NULL AS agent",
        sCols.has("time_created") ? "time_created" : "NULL AS time_created",
        sCols.has("time_updated") ? "time_updated" : "NULL AS time_updated",
      ];
      const sessRow = db
        .prepare(`SELECT ${sessionSelect.join(", ")} FROM session WHERE id = ?`)
        .get(sessionId);
      if (!sessRow) return null;

      let cwdAbs =
        typeof sessRow.directory === "string" && sessRow.directory.trim()
          ? sessRow.directory.trim()
          : undefined;
      if (
        !cwdAbs &&
        tables.has("project") &&
        typeof sessRow.project_id === "string" &&
        sessRow.project_id.trim()
      ) {
        const projCols = getTableColumns(db, "project");
        if (projCols.has("worktree")) {
          const projRow = db
            .prepare(`SELECT worktree FROM project WHERE id = ?`)
            .get(sessRow.project_id);
          if (typeof projRow?.worktree === "string" && projRow.worktree.trim()) {
            cwdAbs = projRow.worktree.trim();
          }
        }
      }

      const msgOrder = mCols.has("time_created")
        ? "ORDER BY time_created ASC, id ASC, rowid ASC"
        : "ORDER BY rowid ASC";
      const msgRows = db
        .prepare(
          `SELECT id, ${mCols.has("time_created") ? "time_created" : "NULL AS time_created"}, data FROM message WHERE session_id = ? ${msgOrder}`,
        )
        .all(sessionId);

      const partsByMsgId = new Map<
        string,
        Array<{ id: string; ts?: string; data: Record<string, unknown> }>
      >();

      if (hasPart) {
        const partOrder = pCols.has("time_created")
          ? "ORDER BY time_created ASC, id ASC, rowid ASC"
          : "ORDER BY rowid ASC";
        const partRows = pCols.has("session_id")
          ? db
              .prepare(
                `SELECT id, message_id, ${pCols.has("time_created") ? "time_created" : "NULL AS time_created"}, data FROM part WHERE session_id = ? ${partOrder}`,
              )
              .all(sessionId)
          : db
              .prepare(
                `SELECT p.id, p.message_id, ${pCols.has("time_created") ? "p.time_created" : "NULL AS time_created"}, p.data FROM part p INNER JOIN message m ON p.message_id = m.id WHERE m.session_id = ? ${partOrder.replace(/time_created/g, "p.time_created").replace(/id ASC/g, "p.id ASC").replace(/rowid/g, "p.rowid")}`,
              )
              .all(sessionId);

        for (const pr of partRows) {
          if (typeof pr.data !== "string" || !pr.data.trim()) continue;
          diag.recordLine();
          try {
            const parsed = JSON.parse(pr.data) as Record<string, unknown>;
            const mid = typeof pr.message_id === "string" ? pr.message_id : "";
            if (!mid) continue;
            const list = partsByMsgId.get(mid) ?? [];
            list.push({
              id: typeof pr.id === "string" ? pr.id : `prt_${list.length}`,
              ts: toIsoTimestamp(pr.time_created),
              data: parsed,
            });
            partsByMsgId.set(mid, list);
          } catch {
            diag.recordParseError();
          }
        }
      }

      const events: RawEventInput[] = [];
      const state: ExtractState = {
        model: extractModelFromRecord(sessRow),
        agentRole:
          typeof sessRow.agent === "string" && sessRow.agent.trim()
            ? sessRow.agent.trim()
            : undefined,
        tokensIn: 0,
        tokensOut: 0,
        hasTokens: false,
        createdAt: toIsoTimestamp(sessRow.time_created),
        updatedAt: toIsoTimestamp(sessRow.time_updated),
      };

      for (const mr of msgRows) {
        if (typeof mr.data !== "string" || !mr.data.trim()) continue;
        diag.recordLine();
        let msgData: Record<string, unknown>;
        try {
          msgData = JSON.parse(mr.data) as Record<string, unknown>;
        } catch {
          diag.recordParseError();
          continue;
        }
        const mid = typeof mr.id === "string" ? mr.id : `msg_${events.length}`;
        const timeObj = msgData.time as Record<string, unknown> | undefined;
        const msgTs =
          toIsoTimestamp(timeObj?.created ?? mr.time_created) ?? undefined;
        if (msgTs) {
          if (!state.createdAt || msgTs < state.createdAt) {
            state.createdAt = msgTs;
          }
          if (!state.updatedAt || msgTs > state.updatedAt) {
            state.updatedAt = msgTs;
          }
        }

        const msgParts = partsByMsgId.get(mid) ?? [];
        if (msgParts.length > 0) {
          processV1MessageAndParts(
            mid,
            msgData,
            msgTs,
            msgParts,
            events,
            state,
            diag,
          );
        } else if (typeof msgData.content === "string" && msgData.content.trim()) {
          // Fallback if a message stored inline content without part rows
          const role =
            typeof msgData.role === "string" ? msgData.role.toLowerCase() : "";
          if (role === "user") {
            events.push({
              type: "user",
              ts: msgTs,
              native_event_id: mid,
              text: msgData.content.trim(),
            });
          } else if (role === "assistant") {
            events.push({
              type: "assistant",
              ts: msgTs,
              native_event_id: mid,
              text: msgData.content.trim(),
              model: extractModelFromRecord(msgData) ?? state.model,
            });
          }
        }
      }

      const parentId =
        (typeof sessRow.parent_id === "string" && sessRow.parent_id.trim()) ||
        ref.parent_native_id ||
        undefined;

      return {
        agent: this.agent,
        native_id: sessionId,
        agent_version:
          typeof sessRow.version === "string" && sessRow.version.trim()
            ? sessRow.version.trim()
            : undefined,
        model: state.model,
        cwd_abs: cwdAbs,
        title:
          typeof sessRow.title === "string" && sessRow.title.trim()
            ? sessRow.title.trim()
            : undefined,
        lineage: parentId
          ? {
              parent_native_id: parentId,
              relation: "spawn",
              role: ref.subagent_role ?? state.agentRole,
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

  private async extractV2Sqlite(
    dbPath: string,
    sessionId: string,
    ref: NativeSessionRef,
  ): Promise<RawExtractedSession | null> {
    const dbHandle = await this.acquireReadOnlyDb(dbPath);
    if (!dbHandle) return null;
    const db = dbHandle.db;
    const diag = createDiagnosticsTracker();

    try {
      const tables = new Set(
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
          .all()
          .map((r) => String(r.name ?? "")),
      );
      const sCols = getTableColumns(db, "session_v2");
      const mCols = getTableColumns(db, "session_message");

      const sessionSelect = [
        "id",
        sCols.has("project_id") ? "project_id" : "NULL AS project_id",
        sCols.has("parent_id") ? "parent_id" : "NULL AS parent_id",
        sCols.has("title") ? "title" : "NULL AS title",
        sCols.has("directory") ? "directory" : "NULL AS directory",
        sCols.has("version") ? "version" : "NULL AS version",
        sCols.has("model") ? "model" : "NULL AS model",
        sCols.has("agent") ? "agent" : "NULL AS agent",
        sCols.has("time_created") ? "time_created" : "NULL AS time_created",
        sCols.has("time_updated") ? "time_updated" : "NULL AS time_updated",
      ];
      const sessRow = db
        .prepare(
          `SELECT ${sessionSelect.join(", ")} FROM session_v2 WHERE id = ?`,
        )
        .get(sessionId);
      if (!sessRow) return null;

      let cwdAbs =
        typeof sessRow.directory === "string" && sessRow.directory.trim()
          ? sessRow.directory.trim()
          : undefined;
      if (
        !cwdAbs &&
        tables.has("project") &&
        typeof sessRow.project_id === "string" &&
        sessRow.project_id.trim()
      ) {
        const projCols = getTableColumns(db, "project");
        if (projCols.has("worktree")) {
          const projRow = db
            .prepare(`SELECT worktree FROM project WHERE id = ?`)
            .get(sessRow.project_id);
          if (typeof projRow?.worktree === "string" && projRow.worktree.trim()) {
            cwdAbs = projRow.worktree.trim();
          }
        }
      }

      const orderClause = mCols.has("seq")
        ? "ORDER BY seq ASC, rowid ASC"
        : mCols.has("time_created")
          ? "ORDER BY time_created ASC, rowid ASC"
          : "ORDER BY rowid ASC";
      const msgRows = db
        .prepare(
          `SELECT ${mCols.has("id") ? "id" : "rowid AS id"}, ${mCols.has("type") ? "type" : "NULL AS type"}, ${mCols.has("time_created") ? "time_created" : "NULL AS time_created"}, data FROM session_message WHERE session_id = ? ${orderClause}`,
        )
        .all(sessionId);

      const events: RawEventInput[] = [];
      const state: ExtractState = {
        model: extractModelFromRecord(sessRow),
        agentRole:
          typeof sessRow.agent === "string" && sessRow.agent.trim()
            ? sessRow.agent.trim()
            : undefined,
        tokensIn: 0,
        tokensOut: 0,
        hasTokens: false,
        createdAt: toIsoTimestamp(sessRow.time_created),
        updatedAt: toIsoTimestamp(sessRow.time_updated),
      };

      for (const mr of msgRows) {
        if (typeof mr.data !== "string" || !mr.data.trim()) continue;
        diag.recordLine();
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(mr.data) as Record<string, unknown>;
        } catch {
          diag.recordParseError();
          continue;
        }
        const mid = String(mr.id ?? `m2_${events.length}`);
        const ts =
          toIsoTimestamp(
            (data.time as Record<string, unknown> | undefined)?.created ??
              mr.time_created,
          ) ?? undefined;
        if (ts) {
          if (!state.createdAt || ts < state.createdAt) state.createdAt = ts;
          if (!state.updatedAt || ts > state.updatedAt) state.updatedAt = ts;
        }

        const msgModel = extractModelFromRecord(data);
        if (msgModel) state.model = msgModel;
        accumulateMessageTokens(data, state);

        const rawRole =
          (typeof data.role === "string" && data.role.toLowerCase()) ||
          (typeof mr.type === "string" && mr.type.toLowerCase()) ||
          "";

        if (OPENCODE_KNOWN_V2_IGNORED_TYPES.has(rawRole)) continue;

        if (rawRole === "compaction") {
          const text =
            typeof data.content === "string"
              ? data.content
              : typeof data.summary === "string"
                ? data.summary
                : "Context compacted";
          events.push({
            type: "checkpoint",
            kind: "compaction",
            ts,
            native_event_id: mid,
            text,
          });
          continue;
        }

        if (rawRole === "shell") {
          const cmd =
            typeof data.command === "string"
              ? data.command
              : typeof data.input === "string"
                ? data.input
                : "";
          const callId = `sh_${mid}`;
          events.push({
            type: "tool_call",
            ts,
            native_event_id: mid,
            call_id: callId,
            name: "bash",
            args: cmd ? { command: cmd } : undefined,
          });
          const outText = stringifyPayload(data.output ?? data.content);
          const exitCode =
            typeof data.exitCode === "number" ? data.exitCode : 0;
          events.push({
            type: "tool_result",
            ts,
            native_event_id: mid,
            call_id: callId,
            ok: exitCode === 0 && !data.error,
            text: outText,
            tool_name: "bash",
          });
          continue;
        }

        if (rawRole === "user" || rawRole === "assistant") {
          const stateObj =
            data.state && typeof data.state === "object"
              ? (data.state as Record<string, unknown>)
              : undefined;
          const content =
            data.content ??
            data.text ??
            stateObj?.content ??
            stateObj?.text;
          const directAttachments: AttachmentRef[] = [];
          const rawFiles = Array.isArray(data.attachments)
            ? data.attachments
            : Array.isArray(data.files)
              ? data.files
              : [];
          for (const rf of rawFiles) {
            if (rf && typeof rf === "object") {
              directAttachments.push(
                buildFileAttachment(rf as Record<string, unknown>),
              );
            }
          }
          if (typeof content === "string") {
            const trimmed = content.trim();
            if (trimmed || (rawRole === "user" && directAttachments.length > 0)) {
              events.push(
                rawRole === "user"
                  ? {
                      type: "user",
                      ts,
                      native_event_id: mid,
                      text: trimmed,
                      ...(directAttachments.length > 0
                        ? { attachments: directAttachments }
                        : {}),
                    }
                  : {
                      type: "assistant",
                      ts,
                      native_event_id: mid,
                      text: trimmed,
                      model: msgModel ?? state.model,
                    },
              );
            }
            continue;
          }
          if (Array.isArray(content)) {
            const textParts: string[] = [];
            const attachments: AttachmentRef[] = [...directAttachments];
            for (let i = 0; i < content.length; i++) {
              const blk = content[i];
              if (typeof blk === "string") {
                if (blk.trim()) textParts.push(blk.trim());
                continue;
              }
              if (!blk || typeof blk !== "object") continue;
              const b = blk as Record<string, unknown>;
              const bt = typeof b.type === "string" ? b.type : "";
              if (bt === "text") {
                if (typeof b.text === "string" && b.text.trim()) {
                  textParts.push(b.text.trim());
                }
              } else if (bt === "reasoning" || bt === "thinking") {
                const rt =
                  typeof b.text === "string"
                    ? b.text
                    : typeof b.thinking === "string"
                      ? b.thinking
                      : "";
                if (rt.trim()) {
                  events.push({
                    type: "thinking",
                    ts,
                    native_event_id: mid,
                    text: rt.trim(),
                    model: msgModel ?? state.model,
                  });
                }
              } else if (
                bt === "tool-call" ||
                bt === "tool_use" ||
                bt === "tool"
              ) {
                const name =
                  (typeof b.toolName === "string" && b.toolName) ||
                  (typeof b.tool === "string" && b.tool) ||
                  (typeof b.name === "string" && b.name) ||
                  "unknown";
                const callId =
                  (typeof b.toolCallId === "string" && b.toolCallId) ||
                  (typeof b.callID === "string" && b.callID) ||
                  (typeof b.id === "string" && b.id) ||
                  `${mid}_tc_${i}`;
                const st = b.state as Record<string, unknown> | undefined;
                const args = safeJsonObject(b.args ?? b.input ?? st?.input);
                events.push({
                  type: "tool_call",
                  ts,
                  native_event_id: mid,
                  call_id: callId,
                  name,
                  args,
                });
                if (st && (st.status === "completed" || st.status === "error")) {
                  events.push({
                    type: "tool_result",
                    ts,
                    native_event_id: mid,
                    call_id: callId,
                    ok: st.status === "completed" && !st.error,
                    text: stringifyPayload(st.error ?? st.output),
                    tool_name: name,
                  });
                }
              } else if (bt === "tool-result" || bt === "tool_result") {
                const callId =
                  (typeof b.toolCallId === "string" && b.toolCallId) ||
                  (typeof b.callID === "string" && b.callID) ||
                  `${mid}_tr_${i}`;
                events.push({
                  type: "tool_result",
                  ts,
                  native_event_id: mid,
                  call_id: callId,
                  ok: b.isError !== true,
                  text: stringifyPayload(b.result ?? b.output ?? b.content),
                  tool_name:
                    typeof b.toolName === "string" ? b.toolName : undefined,
                });
              } else if (bt === "file" || bt === "image") {
                attachments.push(buildFileAttachment(b));
              } else if (bt && !OPENCODE_KNOWN_IGNORED_PARTS.has(bt)) {
                diag.recordUnknownBlock(bt);
              }
            }
            if (textParts.length > 0 || attachments.length > 0) {
              const joined = textParts.join("\n\n").trim();
              if (rawRole === "user") {
                events.push({
                  type: "user",
                  ts,
                  native_event_id: mid,
                  text: joined,
                  ...(attachments.length > 0 ? { attachments } : {}),
                });
              } else if (joined) {
                events.push({
                  type: "assistant",
                  ts,
                  native_event_id: mid,
                  text: joined,
                  model: msgModel ?? state.model,
                });
              }
            }
          }
          continue;
        }

        if (rawRole) {
          diag.recordUnknownType(rawRole);
        }
      }

      const parentId =
        (typeof sessRow.parent_id === "string" && sessRow.parent_id.trim()) ||
        ref.parent_native_id ||
        undefined;

      return {
        agent: this.agent,
        native_id: sessionId,
        agent_version:
          typeof sessRow.version === "string" && sessRow.version.trim()
            ? sessRow.version.trim()
            : undefined,
        model: state.model,
        cwd_abs: cwdAbs,
        title:
          typeof sessRow.title === "string" && sessRow.title.trim()
            ? sessRow.title.trim()
            : undefined,
        lineage: parentId
          ? {
              parent_native_id: parentId,
              relation: "spawn",
              role: ref.subagent_role ?? state.agentRole,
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

  private async extractLegacyStorage(
    ref: NativeSessionRef,
  ): Promise<RawExtractedSession | null> {
    const diag = createDiagnosticsTracker();
    let cached = this.legacyMetaBySessionPath.get(ref.source_path);
    if (!cached) {
      if (!fs.existsSync(ref.source_path)) return null;
      try {
        const obj = JSON.parse(
          fs.readFileSync(ref.source_path, "utf8"),
        ) as Record<string, unknown>;
        // .../storage/session/<projectId>/ses_*.json -> storageDir is 2 dirs up from <projectId>
        const storageDir = path.resolve(ref.source_path, "../../..");
        cached = { storageDir, sessionObj: obj };
      } catch {
        diag.recordLine();
        diag.recordParseError();
        return null;
      }
    }

    const { storageDir, sessionObj } = cached;
    const sid = ref.native_id;
    const msgDir = path.join(storageDir, "message", sid);
    if (!fs.existsSync(msgDir)) return null;

    const msgs: Array<{ id: string; created: number; data: Record<string, unknown> }> = [];
    for (const ent of fs.readdirSync(msgDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      diag.recordLine();
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(msgDir, ent.name), "utf8"),
        ) as Record<string, unknown>;
        const id =
          typeof parsed.id === "string"
            ? parsed.id
            : path.basename(ent.name, ".json");
        const timeObj = parsed.time as Record<string, unknown> | undefined;
        const created = toEpochMs(timeObj?.created ?? parsed.time_created);
        msgs.push({ id, created, data: parsed });
      } catch {
        diag.recordParseError();
      }
    }
    msgs.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));

    const timeObj = sessionObj.time as Record<string, unknown> | undefined;
    const state: ExtractState = {
      model: extractModelFromRecord(sessionObj),
      tokensIn: 0,
      tokensOut: 0,
      hasTokens: false,
      createdAt: toIsoTimestamp(timeObj?.created ?? sessionObj.time_created),
      updatedAt: toIsoTimestamp(timeObj?.updated ?? sessionObj.time_updated),
    };
    const events: RawEventInput[] = [];

    for (const m of msgs) {
      const partDir = path.join(storageDir, "part", m.id);
      const parts: Array<{
        id: string;
        created: number;
        ts?: string;
        data: Record<string, unknown>;
      }> = [];
      if (fs.existsSync(partDir)) {
        for (const ent of fs.readdirSync(partDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
          diag.recordLine();
          try {
            const pObj = JSON.parse(
              fs.readFileSync(path.join(partDir, ent.name), "utf8"),
            ) as Record<string, unknown>;
            const pid =
              typeof pObj.id === "string"
                ? pObj.id
                : path.basename(ent.name, ".json");
            const pTime = pObj.time as Record<string, unknown> | undefined;
            const created = toEpochMs(pTime?.start ?? pObj.time_created);
            parts.push({
              id: pid,
              created,
              ts: toIsoTimestamp(pTime?.start ?? pObj.time_created),
              data: pObj,
            });
          } catch {
            diag.recordParseError();
          }
        }
        parts.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
      }

      const msgTs = toIsoTimestamp(m.created || undefined);
      if (msgTs) {
        if (!state.createdAt || msgTs < state.createdAt) {
          state.createdAt = msgTs;
        }
        if (!state.updatedAt || msgTs > state.updatedAt) {
          state.updatedAt = msgTs;
        }
      }
      processV1MessageAndParts(m.id, m.data, msgTs, parts, events, state, diag);
    }

    const parentId =
      (typeof sessionObj.parentID === "string" && sessionObj.parentID.trim()) ||
      (typeof sessionObj.parent_id === "string" && sessionObj.parent_id.trim()) ||
      ref.parent_native_id ||
      undefined;

    return {
      agent: this.agent,
      native_id: sid,
      agent_version:
        typeof sessionObj.version === "string" && sessionObj.version.trim()
          ? sessionObj.version.trim()
          : undefined,
      model: state.model,
      cwd_abs:
        typeof sessionObj.directory === "string" && sessionObj.directory.trim()
          ? sessionObj.directory.trim()
          : undefined,
      title:
        typeof sessionObj.title === "string" && sessionObj.title.trim()
          ? sessionObj.title.trim()
          : undefined,
      lineage: parentId
        ? {
            parent_native_id: parentId,
            relation: "spawn",
            role: ref.subagent_role ?? state.agentRole,
          }
        : undefined,
      tokens_in: state.hasTokens ? state.tokensIn : undefined,
      tokens_out: state.hasTokens ? state.tokensOut : undefined,
      created_at: state.createdAt,
      updated_at: state.updatedAt,
      events,
      diagnostics: diag.finish(),
    };
  }
}
