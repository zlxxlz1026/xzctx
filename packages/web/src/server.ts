import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  exportToMarkdown,
  normalizeTags,
  projectSession,
  resolveProfile,
  serializeCanonicalJsonl,
  sliceCanonicalSession,
  type DriftAlert,
  type ManifestEntry,
  type SessionAnnotationRecord,
  type StarRecord,
} from "@xzctx/contract";
import {
  VaultLockError,
  applyAnnotationToEntry,
  applyAnnotationToSession,
  buildSessionHandoff,
  checkGitDriftForSession,
  collectSessions,
  deleteSession,
  findSessions,
  getAnnotationsPath,
  getManifestPath,
  getStarsPath,
  loadAnnotationMap,
  loadHealthSnapshot,
  loadStarMap,
  loadVaultConfig,
  mergeEffectiveTags,
  readManifest,
  resolveSessionById,
  resolveVaultDir,
  starSession,
  unstarSession,
  updateSessionAnnotation,
  type TagStatsItem,
} from "@xzctx/vault";
import type {
  AgentStatsItem,
  AnnotationUpdateResponse,
  DeleteSessionResponse,
  HandoffResponse,
  HealthSummary,
  MonthStatsItem,
  ProjectStatsItem,
  SessionDetailResponse,
  SessionListItem,
  SessionListResponse,
  StarToggleResponse,
  StatsResponse,
  SyncStatus,
  WebServerHandle,
  WebServerOptions,
} from "./types.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3456;
const MAX_PORT_FALLBACK_ATTEMPTS = 20;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_JSON_BODY_BYTES = 256 * 1024;

const DEFAULT_CLIENT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../client",
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const LOOPBACK_ORIGIN_RE =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const LOOPBACK_HOST_HEADER_RE =
  /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function isOriginAllowed(
  origin: string,
  boundHost: string,
  requestHostHeader?: string,
): boolean {
  if (LOOPBACK_ORIGIN_RE.test(origin)) return true;
  if (isLoopbackHost(boundHost)) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const originHost = parsed.host.toLowerCase();
    const reqHost = requestHostHeader?.trim().toLowerCase();
    if (reqHost && originHost === reqHost) return true;
    return parsed.hostname.toLowerCase() === boundHost.trim().toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Guard all state-mutating API endpoints (POST/PUT/DELETE) against cross-site
 * request forgery (CSRF) and DNS rebinding from untrusted browser origins.
 */
function validateMutatingRequest(
  req: http.IncomingMessage,
  boundHost: string,
): string | null {
  const secFetchSite = req.headers["sec-fetch-site"];
  if (
    typeof secFetchSite === "string" &&
    secFetchSite.trim().toLowerCase() === "cross-site"
  ) {
    return "Forbidden: cross-site mutating request blocked";
  }

  const hostHeader = req.headers.host;
  if (
    isLoopbackHost(boundHost) &&
    typeof hostHeader === "string" &&
    hostHeader.trim() &&
    !LOOPBACK_HOST_HEADER_RE.test(hostHeader.trim())
  ) {
    return `Forbidden: invalid Host header "${hostHeader}" for loopback server`;
  }

  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.trim()) {
    if (!isOriginAllowed(origin.trim(), boundHost, hostHeader)) {
      return `Forbidden: untrusted Origin "${origin}"`;
    }
    return null;
  }

  const referer = req.headers.referer;
  if (typeof referer === "string" && referer.trim()) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOriginAllowed(refOrigin, boundHost, hostHeader)) {
        return `Forbidden: untrusted Referer origin "${refOrigin}"`;
      }
    } catch {
      return "Forbidden: malformed Referer header";
    }
  }

  return null;
}

interface ManifestIndex {
  fingerprint: string | null;
  entries: ManifestEntry[];
  byId: Map<string, ManifestEntry>;
  childrenByParentId: Map<string, ManifestEntry[]>;
  subagentCountByParentId: Map<string, number>;
  projectIdsLower: Set<string>;
}

function getManifestFingerprint(manifestPath: string): string | null {
  try {
    const st = fs.statSync(manifestPath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

function entryMonth(entry: ManifestEntry): string {
  if (/^\d{4}-\d{2}/.test(entry.updated_at)) {
    return entry.updated_at.slice(0, 7);
  }
  if (/^\d{4}-\d{2}/.test(entry.created_at)) {
    return entry.created_at.slice(0, 7);
  }
  return "";
}

function buildManifestIndex(
  entries: ManifestEntry[],
  fingerprint: string | null,
): ManifestIndex {
  const sorted = [...entries].sort((a, b) =>
    b.updated_at.localeCompare(a.updated_at),
  );
  const byId = new Map<string, ManifestEntry>();
  const childrenByParentId = new Map<string, ManifestEntry[]>();
  const subagentCountByParentId = new Map<string, number>();
  const projectIdsLower = new Set<string>();

  for (const e of sorted) {
    byId.set(e.id, e);
    projectIdsLower.add(e.project_id.toLowerCase());
    const parentId = e.lineage?.parent_id;
    if (parentId) {
      const list = childrenByParentId.get(parentId) ?? [];
      list.push(e);
      childrenByParentId.set(parentId, list);
      if (e.lineage?.relation === "spawn") {
        subagentCountByParentId.set(
          parentId,
          (subagentCountByParentId.get(parentId) ?? 0) + 1,
        );
      }
    }
  }

  for (const list of childrenByParentId.values()) {
    list.sort((a, b) => {
      const cmp = a.created_at.localeCompare(b.created_at);
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });
  }

  return {
    fingerprint,
    entries: sorted,
    byId,
    childrenByParentId,
    subagentCountByParentId,
    projectIdsLower,
  };
}

function applyCorsHeaders(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  const origin = req.headers.origin;
  if (typeof origin === "string" && LOOPBACK_ORIGIN_RE.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  const bytes = Buffer.byteLength(payload, "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(bytes),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendText(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  method?: string,
  extraHeaders?: Record<string, string>,
): void {
  const bytes = Buffer.byteLength(body, "utf8");
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": String(bytes),
    ...extraHeaders,
  });
  if (method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new BodyTooLargeError("Request body exceeds 256KB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestError("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequestError("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

class BadRequestError extends Error {}
class BodyTooLargeError extends Error {}

function parsePositiveInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === null || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseBoolParam(raw: string | null, fallback: boolean): boolean {
  if (raw === null || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return fallback;
}

function buildHealthSummary(vaultDir: string): HealthSummary {
  const snap = loadHealthSnapshot(vaultDir);
  if (!snap) {
    return {
      status: "unknown",
      updated_at: null,
      alerts_count: 0,
      error_count: 0,
      warn_count: 0,
      alerts: [],
      agents: {},
    };
  }

  const alerts: DriftAlert[] = [];
  let hasErr = false;
  let hasWarn = false;
  for (const state of Object.values(snap.agents)) {
    if (state.status === "error") hasErr = true;
    if (state.status === "warn") hasWarn = true;
    for (const a of state.alerts) {
      alerts.push(a);
      if (a.severity === "error") hasErr = true;
      if (a.severity === "warn") hasWarn = true;
    }
  }
  const errorCount = alerts.filter((a) => a.severity === "error").length;
  const warnCount = alerts.filter((a) => a.severity === "warn").length;

  return {
    status: hasErr ? "error" : hasWarn ? "warn" : "ok",
    updated_at: snap.updated_at,
    alerts_count: alerts.length,
    error_count: errorCount,
    warn_count: warnCount,
    alerts,
    agents: snap.agents,
  };
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function hasPathTraversal(rawPath: string): {
  status: number;
  decoded?: string;
} {
  if (rawPath.includes("\\") || rawPath.includes("\0")) {
    return { status: 403 };
  }
  for (const seg of rawPath.split("/")) {
    if (seg === "..") return { status: 403 };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { status: 400 };
  }
  if (decoded.includes("\\") || decoded.includes("\0")) {
    return { status: 403 };
  }
  for (const seg of decoded.split("/")) {
    if (seg === "..") return { status: 403 };
  }
  return { status: 0, decoded };
}

function renderClientNotBuiltHtml(clientDir: string): string {
  const escapedDir = clientDir
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>xzctx web — UI not built</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 680px; margin: 64px auto; padding: 0 24px; color: #1f2328; line-height: 1.6; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-size: 0.92em; }
    pre { background: #f3f4f6; padding: 12px 16px; border-radius: 8px; overflow-x: auto; }
    a { color: #0969da; }
  </style>
</head>
<body>
  <h1>xzctx Web UI is not built yet</h1>
  <p>Expected static SPA entry at <code>${escapedDir}/index.html</code>.</p>
  <p>Build the frontend client bundle from the repository root:</p>
  <pre>npm run build:web</pre>
  <p>The JSON REST API is running and ready:</p>
  <ul>
    <li><a href="/api/stats">GET /api/stats</a></li>
    <li><a href="/api/sessions">GET /api/sessions</a></li>
  </ul>
</body>
</html>
`;
}

function serveStaticFile(
  filePath: string,
  resolvedClientDir: string,
  isAssetPath: boolean,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  // Verify symlinks cannot escape resolvedClientDir
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(resolvedClientDir);
    realTarget = fs.realpathSync(filePath);
  } catch {
    return false;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    sendText(res, 403, "text/plain; charset=utf-8", "Forbidden\n", req.method);
    return true;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const cacheControl =
    ext === ".html"
      ? "no-cache"
      : isAssetPath
        ? "public, max-age=31536000, immutable"
        : "public, max-age=300";

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(stat.size),
    "Cache-Control": cacheControl,
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  const stream = fs.createReadStream(realTarget);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end();
  });
  stream.pipe(res);
  return true;
}

interface WebAppCore {
  handler: http.RequestListener;
  triggerBackgroundSync: () => void;
}

function createWebAppCore(opts: WebServerOptions = {}): WebAppCore {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  const boundHost = opts.host ?? DEFAULT_HOST;
  const resolvedClientDir = path.resolve(opts.clientDir ?? DEFAULT_CLIENT_DIR);
  const collectImpl = opts.collectFn ?? collectSessions;

  let cachedIndex: ManifestIndex | null = null;
  let cachedStars: {
    fingerprint: string | null;
    map: Map<string, StarRecord>;
  } | null = null;
  let cachedAnnotations: {
    fingerprint: string | null;
    map: Map<string, SessionAnnotationRecord>;
  } | null = null;
  let collectInProgress = false;
  const syncStatus: SyncStatus = {
    in_progress: false,
    last_run_at: null,
    last_collected: 0,
    last_error: null,
  };

  async function runCollectExclusive(collectOpts: {
    agent?: string;
    profile?: string;
    force?: boolean;
  }) {
    collectInProgress = true;
    syncStatus.in_progress = true;
    syncStatus.last_error = null;
    try {
      const report = await collectImpl({
        vaultDir,
        agent: collectOpts.agent,
        profile: collectOpts.profile,
        force: collectOpts.force,
      });
      cachedIndex = null;
      syncStatus.last_run_at = new Date().toISOString();
      syncStatus.last_collected = report.totals.collected;
      return report;
    } catch (err) {
      syncStatus.last_run_at = new Date().toISOString();
      syncStatus.last_error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      collectInProgress = false;
      syncStatus.in_progress = false;
    }
  }

  function getManifestIndex(): ManifestIndex {
    const manifestPath = getManifestPath(vaultDir);
    const fp = getManifestFingerprint(manifestPath);
    if (cachedIndex && fp !== null && cachedIndex.fingerprint === fp) {
      return cachedIndex;
    }
    const entries = readManifest(vaultDir, true);
    const updatedFp = getManifestFingerprint(manifestPath);
    cachedIndex = buildManifestIndex(entries, updatedFp);
    return cachedIndex;
  }

  function getStarMap(): Map<string, StarRecord> {
    const starsPath = getStarsPath(vaultDir);
    const fp = getManifestFingerprint(starsPath);
    if (cachedStars && cachedStars.fingerprint === fp) {
      return cachedStars.map;
    }
    const map = loadStarMap(vaultDir);
    cachedStars = { fingerprint: fp, map };
    return map;
  }

  function getAnnotationMap(): Map<string, SessionAnnotationRecord> {
    const annPath = getAnnotationsPath(vaultDir);
    const fp = getManifestFingerprint(annPath);
    if (cachedAnnotations && cachedAnnotations.fingerprint === fp) {
      return cachedAnnotations.map;
    }
    const map = loadAnnotationMap(vaultDir);
    cachedAnnotations = { fingerprint: fp, map };
    return map;
  }

  function handleStats(res: http.ServerResponse): void {
    const index = getManifestIndex();
    const starMap = getStarMap();
    const annMap = getAnnotationMap();
    const byAgentMap = new Map<string, AgentStatsItem>();
    const byProjectMap = new Map<string, ProjectStatsItem>();
    const byMonthMap = new Map<string, MonthStatsItem>();
    const byTagMap = new Map<string, TagStatsItem>();

    let mainSessions = 0;
    let subagents = 0;
    let starredSessions = 0;
    let starredMainSessions = 0;
    let totalBytes = 0;
    let totalTurns = 0;
    let totalToolCalls = 0;
    let totalEvents = 0;
    let totalTokensIn = 0;
    let totalTokensOut = 0;

    for (const e of index.entries) {
      const isSub = e.lineage?.relation === "spawn";
      if (isSub) subagents += 1;
      else mainSessions += 1;
      if (starMap.has(e.id)) {
        starredSessions += 1;
        if (!isSub) starredMainSessions += 1;
      }

      totalBytes += e.file_bytes;
      totalTurns += e.stats.turns;
      totalToolCalls += e.stats.tool_calls;
      totalEvents += e.stats.events;
      totalTokensIn += e.stats.tokens_in ?? 0;
      totalTokensOut += e.stats.tokens_out ?? 0;

      const ag = byAgentMap.get(e.agent) ?? {
        agent: e.agent,
        sessions: 0,
        main_sessions: 0,
        subagents: 0,
        bytes: 0,
        turns: 0,
        tool_calls: 0,
      };
      ag.sessions += 1;
      if (isSub) ag.subagents += 1;
      else ag.main_sessions += 1;
      ag.bytes += e.file_bytes;
      ag.turns += e.stats.turns;
      ag.tool_calls += e.stats.tool_calls;
      byAgentMap.set(e.agent, ag);

      const proj = byProjectMap.get(e.project_id) ?? {
        project_id: e.project_id,
        sessions: 0,
        main_sessions: 0,
        subagents: 0,
        bytes: 0,
        turns: 0,
        latest_updated_at: e.updated_at,
      };
      proj.sessions += 1;
      if (isSub) proj.subagents += 1;
      else proj.main_sessions += 1;
      proj.bytes += e.file_bytes;
      proj.turns += e.stats.turns;
      if (e.updated_at > proj.latest_updated_at) {
        proj.latest_updated_at = e.updated_at;
      }
      byProjectMap.set(e.project_id, proj);

      const month = entryMonth(e);
      if (month) {
        const mo = byMonthMap.get(month) ?? {
          month,
          sessions: 0,
          main_sessions: 0,
          subagents: 0,
          bytes: 0,
        };
        mo.sessions += 1;
        if (isSub) mo.subagents += 1;
        else mo.main_sessions += 1;
        mo.bytes += e.file_bytes;
        byMonthMap.set(month, mo);
      }

      const tags = mergeEffectiveTags(e.tags, annMap.get(e.id)?.tags);
      for (const tag of tags) {
        const tg = byTagMap.get(tag) ?? {
          tag,
          sessions: 0,
          main_sessions: 0,
        };
        tg.sessions += 1;
        if (!isSub) tg.main_sessions += 1;
        byTagMap.set(tag, tg);
      }
    }

    const byAgent = Array.from(byAgentMap.values()).sort(
      (a, b) => b.sessions - a.sessions || a.agent.localeCompare(b.agent),
    );
    const byProject = Array.from(byProjectMap.values()).sort(
      (a, b) =>
        b.sessions - a.sessions ||
        b.latest_updated_at.localeCompare(a.latest_updated_at),
    );
    const byTag = Array.from(byTagMap.values()).sort(
      (a, b) => b.sessions - a.sessions || a.tag.localeCompare(b.tag),
    );
    const byMonth = Array.from(byMonthMap.values()).sort((a, b) =>
      b.month.localeCompare(a.month),
    );
    const months = byMonth.map((m) => m.month);

    const vaultCfg = loadVaultConfig(vaultDir);
    const profiles = Array.from(
      new Set(["default", "slim", "dialogue", ...Object.keys(vaultCfg.profiles)]),
    );

    const payload: StatsResponse = {
      vault_dir: vaultDir,
      totals: {
        sessions: index.entries.length,
        main_sessions: mainSessions,
        subagents,
        starred_sessions: starredSessions,
        starred_main_sessions: starredMainSessions,
        bytes: totalBytes,
        turns: totalTurns,
        tool_calls: totalToolCalls,
        events: totalEvents,
        tokens_in: totalTokensIn,
        tokens_out: totalTokensOut,
      },
      by_agent: byAgent,
      by_project: byProject,
      by_tag: byTag,
      months,
      by_month: byMonth,
      health: buildHealthSummary(vaultDir),
      sync: { ...syncStatus },
      profiles,
    };

    sendJson(res, 200, payload);
  }

  async function handleListSessions(
    url: URL,
    res: http.ServerResponse,
  ): Promise<void> {
    const index = getManifestIndex();
    const starMap = getStarMap();
    const annMap = getAnnotationMap();
    const q = url.searchParams.get("q")?.trim() || undefined;
    const agentParam = url.searchParams.get("agent")?.trim() || undefined;
    const projectParam = url.searchParams.get("project")?.trim() || undefined;
    const tagParam = url.searchParams.get("tag")?.trim() || undefined;
    const monthParam = url.searchParams.get("month")?.trim() || undefined;
    const includeSubagents = parseBoolParam(
      url.searchParams.get("includeSubagents"),
      false,
    );
    const starredOnly = parseBoolParam(
      url.searchParams.get("starred"),
      false,
    );
    const limit = parsePositiveInt(
      url.searchParams.get("limit"),
      DEFAULT_LIMIT,
      1,
      MAX_LIMIT,
    );
    const offset = parsePositiveInt(
      url.searchParams.get("offset"),
      0,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const sortMode = url.searchParams.get("sort")?.trim().toLowerCase();
    if (sortMode && sortMode !== "recent" && sortMode !== "turns") {
      sendJson(res, 400, {
        error: `Invalid sort value "${sortMode}". Expected "recent" or "turns".`,
      });
      return;
    }

    const agentSet = agentParam
      ? new Set(
          agentParam
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        )
      : undefined;

    const requiredTags = tagParam ? normalizeTags(tagParam.split(",")) : [];

    const projectLower = projectParam?.toLowerCase();
    const projectExact = Boolean(
      projectLower && index.projectIdsLower.has(projectLower),
    );

    const matchesProject = (entry: ManifestEntry): boolean => {
      if (!projectLower) return true;
      const pid = entry.project_id.toLowerCase();
      return projectExact ? pid === projectLower : pid.includes(projectLower);
    };

    const matchesMonth = (entry: ManifestEntry): boolean => {
      if (!monthParam) return true;
      const m = entryMonth(entry);
      return m === monthParam || entry.updated_at.startsWith(monthParam);
    };

    const matchesTags = (entry: ManifestEntry): boolean => {
      if (requiredTags.length === 0) return true;
      const eff = new Set(
        mergeEffectiveTags(entry.tags, annMap.get(entry.id)?.tags),
      );
      return requiredTags.every((t) => eff.has(t));
    };

    if (!q) {
      const filtered = index.entries.filter((e) => {
        if (!includeSubagents && e.lineage?.relation === "spawn") return false;
        if (starredOnly && !starMap.has(e.id)) return false;
        if (agentSet && !agentSet.has(e.agent.toLowerCase())) return false;
        if (!matchesProject(e)) return false;
        if (!matchesMonth(e)) return false;
        if (!matchesTags(e)) return false;
        return true;
      });

      if (sortMode === "turns") {
        filtered.sort(
          (a, b) =>
            b.stats.turns - a.stats.turns ||
            b.updated_at.localeCompare(a.updated_at),
        );
      }

      const slice = filtered.slice(offset, offset + limit);
      const items: SessionListItem[] = slice.map((rawEntry) => {
        const star = starMap.get(rawEntry.id);
        const ann = annMap.get(rawEntry.id);
        const entry = applyAnnotationToEntry(rawEntry, ann);
        return {
          ...entry,
          subagent_count: index.subagentCountByParentId.get(rawEntry.id) ?? 0,
          starred: Boolean(star),
          ...(star ? { starred_at: star.starred_at } : {}),
          ...(ann?.note ? { note: ann.note } : {}),
          ...(ann?.title ? { custom_title: ann.title } : {}),
          ...(ann?.title && rawEntry.title ? { original_title: rawEntry.title } : {}),
        };
      });

      const payload: SessionListResponse = {
        total: filtered.length,
        offset,
        limit,
        items,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (index.entries.length === 0) {
      sendJson(res, 200, {
        total: 0,
        offset,
        limit,
        items: [],
      } satisfies SessionListResponse);
      return;
    }

    const hits = await findSessions(vaultDir, {
      query: q,
      agent: agentParam,
      project: projectParam,
      tag: tagParam,
      includeSubagents,
      starred: starredOnly,
      limit: Math.max(index.entries.length, 1),
    });

    const filteredHits = hits.filter(
      (h) => matchesProject(h.entry) && matchesMonth(h.entry),
    );

    if (sortMode === "turns") {
      filteredHits.sort(
        (a, b) =>
          b.entry.stats.turns - a.entry.stats.turns ||
          b.entry.updated_at.localeCompare(a.entry.updated_at),
      );
    } else if (sortMode === "recent") {
      filteredHits.sort((a, b) =>
        b.entry.updated_at.localeCompare(a.entry.updated_at),
      );
    }

    const slice = filteredHits.slice(offset, offset + limit);
    const items: SessionListItem[] = slice.map((hit) => {
      const star = starMap.get(hit.entry.id);
      return {
        ...hit.entry,
        subagent_count: index.subagentCountByParentId.get(hit.entry.id) ?? 0,
        starred: Boolean(star),
        ...(star ? { starred_at: star.starred_at } : {}),
        ...(hit.note ? { note: hit.note } : {}),
        ...(hit.custom_title ? { custom_title: hit.custom_title } : {}),
        ...(hit.original_title ? { original_title: hit.original_title } : {}),
        snippets: hit.snippets,
        score: hit.score,
      };
    });

    const payload: SessionListResponse = {
      total: filteredHits.length,
      offset,
      limit,
      items,
    };
    sendJson(res, 200, payload);
  }

  function resolveAndProjectSession(
    rawId: string,
    profileParam: string | undefined,
  ):
    | {
        ok: true;
        entry: ManifestEntry;
        abs_path: string;
        originalEvents: ReturnType<typeof resolveSessionById>["session"]["events"];
        projected: ReturnType<typeof resolveSessionById>["session"];
      }
    | { ok: false; status: number; error: string } {
    const id = decodeSegment(rawId);
    if (!id || !id.trim()) {
      return { ok: false, status: 400, error: "Invalid session ID" };
    }

    let resolved: ReturnType<typeof resolveSessionById>;
    try {
      resolved = resolveSessionById(vaultDir, id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("No session matching")) {
        return { ok: false, status: 404, error: msg };
      }
      if (msg.startsWith("Ambiguous session prefix")) {
        return { ok: false, status: 409, error: msg };
      }
      return { ok: false, status: 500, error: msg };
    }

    let projected = resolved.session;
    if (profileParam) {
      const vaultCfg = loadVaultConfig(vaultDir);
      let prof;
      try {
        prof = resolveProfile(profileParam, vaultCfg.profiles);
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (prof.name !== resolved.session.meta.profile) {
        projected = projectSession(resolved.session, prof);
      }
    }

    return {
      ok: true,
      entry: resolved.entry,
      abs_path: resolved.abs_path,
      originalEvents: resolved.session.events,
      projected,
    };
  }

  function handleSessionDetail(
    rawId: string,
    url: URL,
    res: http.ServerResponse,
  ): void {
    const profileParam = url.searchParams.get("profile")?.trim() || undefined;
    const r = resolveAndProjectSession(rawId, profileParam);
    if (!r.ok) {
      sendJson(res, r.status, { error: r.error });
      return;
    }

    const index = getManifestIndex();
    const annMap = getAnnotationMap();
    const sessionId = r.projected.meta.id;
    const annotation = annMap.get(sessionId) ?? null;
    const annotatedSession = applyAnnotationToSession(
      r.projected,
      annotation ?? undefined,
    );
    const annotatedEntry = applyAnnotationToEntry(
      r.entry,
      annotation ?? undefined,
    );

    const parentId = annotatedSession.meta.lineage?.parent_id;
    const rawParent = parentId ? (index.byId.get(parentId) ?? null) : null;
    const parent = rawParent
      ? applyAnnotationToEntry(rawParent, annMap.get(rawParent.id))
      : null;

    const childMap = new Map<string, ManifestEntry>();
    for (const ch of index.childrenByParentId.get(sessionId) ?? []) {
      if (ch.id !== sessionId) {
        childMap.set(ch.id, applyAnnotationToEntry(ch, annMap.get(ch.id)));
      }
    }
    for (const ev of r.originalEvents) {
      if (ev.type === "subagent_ref" && ev.child_id !== sessionId) {
        const ch = index.byId.get(ev.child_id);
        if (ch) {
          childMap.set(ch.id, applyAnnotationToEntry(ch, annMap.get(ch.id)));
        }
      }
    }
    const children = Array.from(childMap.values()).sort((a, b) => {
      const cmp = a.created_at.localeCompare(b.created_at);
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });

    const star = getStarMap().get(sessionId);
    const payload: SessionDetailResponse = {
      meta: annotatedSession.meta,
      events: annotatedSession.events,
      entry: annotatedEntry,
      abs_path: r.abs_path,
      rel_path: r.entry.rel_path,
      profile: annotatedSession.meta.profile,
      starred: Boolean(star),
      ...(star ? { starred_at: star.starred_at } : {}),
      annotation,
      ...(r.entry.title ? { original_title: r.entry.title } : {}),
      parent,
      children,
    };
    sendJson(res, 200, payload);
  }

  async function handleSessionAnnotation(
    rawId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const id = decodeSegment(rawId);
    if (!id || !id.trim()) {
      sendJson(res, 400, { error: "Invalid session ID" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: err.message });
        return;
      }
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const patch: Parameters<typeof updateSessionAnnotation>[2] = {};
    if ("title" in body) {
      if (body.title !== null && typeof body.title !== "string") {
        sendJson(res, 400, { error: `"title" must be a string or null` });
        return;
      }
      patch.title = body.title;
    }
    if ("note" in body) {
      if (body.note !== null && typeof body.note !== "string") {
        sendJson(res, 400, { error: `"note" must be a string or null` });
        return;
      }
      patch.note = body.note;
    }
    const parseStrArray = (val: unknown, field: string): string[] | null => {
      if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
        sendJson(res, 400, { error: `"${field}" must be an array of strings` });
        return null;
      }
      return val;
    };
    if ("tags" in body && body.tags !== undefined) {
      const arr = parseStrArray(body.tags, "tags");
      if (!arr) return;
      patch.tags = arr;
    }
    if ("add_tags" in body && body.add_tags !== undefined) {
      const arr = parseStrArray(body.add_tags, "add_tags");
      if (!arr) return;
      patch.addTags = arr;
    }
    if ("remove_tags" in body && body.remove_tags !== undefined) {
      const arr = parseStrArray(body.remove_tags, "remove_tags");
      if (!arr) return;
      patch.removeTags = arr;
    }

    try {
      const result = updateSessionAnnotation(vaultDir, id, patch);
      cachedAnnotations = null;
      const payload: AnnotationUpdateResponse = {
        id: result.id,
        ...(result.effective_title ? { title: result.effective_title } : {}),
        ...(result.original_title ? { original_title: result.original_title } : {}),
        ...(result.custom_title ? { custom_title: result.custom_title } : {}),
        ...(result.note ? { note: result.note } : {}),
        tags: result.effective_tags,
        annotation: result.annotation,
        updated_at: result.updated_at,
      };
      sendJson(res, 200, payload);
    } catch (err) {
      if (err instanceof VaultLockError) {
        sendJson(res, 409, { error: err.message, in_progress: true });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("No session matching")) {
        sendJson(res, 404, { error: msg });
        return;
      }
      if (msg.startsWith("Ambiguous session prefix")) {
        sendJson(res, 409, { error: msg });
        return;
      }
      sendJson(res, 500, { error: msg });
    }
  }

  async function handleSessionHandoff(
    rawId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const id = decodeSegment(rawId);
    if (!id || !id.trim()) {
      sendJson(res, 400, { error: "Invalid session ID" });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: err.message });
        return;
      }
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const formatRaw =
      typeof body.format === "string" ? body.format.trim().toLowerCase() : "md";
    if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "jsonl") {
      sendJson(res, 400, {
        error: `Unsupported format "${formatRaw}". Expected "md" or "jsonl".`,
      });
      return;
    }
    const format: "md" | "jsonl" = formatRaw === "jsonl" ? "jsonl" : "md";

    const profile =
      typeof body.profile === "string" && body.profile.trim()
        ? body.profile.trim()
        : undefined;
    const turns =
      typeof body.turns === "string" && body.turns.trim()
        ? body.turns.trim()
        : undefined;
    let eids: string[] | undefined;
    if ("eids" in body && body.eids !== undefined) {
      if (!Array.isArray(body.eids) || !body.eids.every((x) => typeof x === "string")) {
        sendJson(res, 400, { error: `"eids" must be an array of strings` });
        return;
      }
      eids = body.eids;
    }
    const maxChars =
      typeof body.max_chars === "number" && Number.isFinite(body.max_chars) && body.max_chars > 0
        ? Math.floor(body.max_chars)
        : undefined;
    const maxTokens =
      typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens) && body.max_tokens > 0
        ? Math.floor(body.max_tokens)
        : undefined;
    const checkGit =
      typeof body.check_git === "boolean" ? body.check_git : true;

    try {
      const result = buildSessionHandoff(vaultDir, id, {
        profile,
        format,
        turns,
        eids,
        maxChars,
        maxTokens,
        checkGit,
      });
      const payload: HandoffResponse = {
        id: result.id,
        content: result.content,
        filename: result.filename,
        format: result.format,
        profile: result.profile,
        total_turns: result.total_turns,
        selected_turns: result.selected_turns,
        selected_events: result.selected_events,
        chars: result.chars,
        approx_tokens: result.approx_tokens,
        trimmed: result.trimmed,
        original_chars: result.original_chars,
        dropped_events: result.dropped_events,
        trim_notes: result.trim_notes,
        ...(result.git_drift ? { git_drift: result.git_drift } : {}),
      };
      sendJson(res, 200, payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("No session matching")) {
        sendJson(res, 404, { error: msg });
        return;
      }
      if (msg.startsWith("Ambiguous session prefix")) {
        sendJson(res, 409, { error: msg });
        return;
      }
      if (
        msg.startsWith("Invalid turn") ||
        msg.startsWith("Turn selector") ||
        msg.startsWith("Selection matched 0") ||
        msg.startsWith("Unknown retention profile") ||
        msg.startsWith("Budget too small")
      ) {
        sendJson(res, 400, { error: msg });
        return;
      }
      sendJson(res, 500, { error: msg });
    }
  }

  function handleSessionGitDrift(
    rawId: string,
    url: URL,
    res: http.ServerResponse,
  ): void {
    const r = resolveAndProjectSession(rawId, undefined);
    if (!r.ok) {
      sendJson(res, r.status, { error: r.error });
      return;
    }
    const turns = url.searchParams.get("turns")?.trim() || undefined;
    const eidsRaw = url.searchParams.get("eids")?.trim() || undefined;
    const eids = eidsRaw
      ? eidsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    try {
      const targetSession =
        turns || (eids && eids.length > 0)
          ? sliceCanonicalSession(r.projected, { turns, eids }).session
          : r.projected;
      const report = checkGitDriftForSession(vaultDir, targetSession);
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function handleSessionStar(
    rawId: string,
    wantStarred: boolean,
    res: http.ServerResponse,
  ): void {
    const id = decodeSegment(rawId);
    if (!id || !id.trim()) {
      sendJson(res, 400, { error: "Invalid session ID" });
      return;
    }

    try {
      if (wantStarred) {
        const result = starSession(vaultDir, id);
        cachedStars = null;
        const payload: StarToggleResponse = {
          id: result.entry.id,
          starred: true,
          starred_at: result.record.starred_at,
        };
        sendJson(res, 200, payload);
      } else {
        const result = unstarSession(vaultDir, id);
        cachedStars = null;
        const payload: StarToggleResponse = {
          id: result.id,
          starred: false,
        };
        sendJson(res, 200, payload);
      }
    } catch (err) {
      if (err instanceof VaultLockError) {
        sendJson(res, 409, { error: err.message, in_progress: true });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("No session matching")) {
        sendJson(res, 404, { error: msg });
        return;
      }
      if (msg.startsWith("Ambiguous session prefix")) {
        sendJson(res, 409, { error: msg });
        return;
      }
      sendJson(res, 500, { error: msg });
    }
  }

  function handleSessionDelete(
    rawId: string,
    res: http.ServerResponse,
  ): void {
    if (collectInProgress) {
      sendJson(res, 409, {
        error: "Collection already in progress — please retry in a moment",
        in_progress: true,
      });
      return;
    }

    const id = decodeSegment(rawId);
    if (!id || !id.trim()) {
      sendJson(res, 400, { error: "Invalid session ID" });
      return;
    }

    try {
      const result = deleteSession(vaultDir, id);
      cachedIndex = null;
      cachedStars = null;
      cachedAnnotations = null;
      const payload: DeleteSessionResponse = {
        id: result.target.id,
        deleted_ids: result.deleted.map((t) => t.id),
        deleted_count: result.deleted.length,
        tombstones: result.deleted,
      };
      sendJson(res, 200, payload);
    } catch (err) {
      if (err instanceof VaultLockError) {
        sendJson(res, 409, { error: err.message, in_progress: true });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("No session matching")) {
        sendJson(res, 404, { error: msg });
        return;
      }
      if (msg.startsWith("Ambiguous session prefix")) {
        sendJson(res, 409, { error: msg });
        return;
      }
      sendJson(res, 500, { error: msg });
    }
  }

  function handleSessionExport(
    rawId: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const formatRaw = (url.searchParams.get("format") ?? "md")
      .trim()
      .toLowerCase();
    if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "jsonl") {
      sendJson(res, 400, {
        error: `Unsupported format "${formatRaw}". Expected "md" or "jsonl".`,
      });
      return;
    }

    const profileParam = url.searchParams.get("profile")?.trim() || undefined;
    const turnsParam = url.searchParams.get("turns")?.trim() || undefined;
    const eidsRaw = url.searchParams.get("eids")?.trim() || undefined;
    const eidsList = eidsRaw
      ? eidsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const maxCharsParam = url.searchParams.get("maxChars");
    const maxTokensParam = url.searchParams.get("maxTokens");
    const maxChars = maxCharsParam
      ? parsePositiveInt(maxCharsParam, 0, 1, 10_000_000) || undefined
      : undefined;
    const maxTokens = maxTokensParam
      ? parsePositiveInt(maxTokensParam, 0, 1, 2_500_000) || undefined
      : undefined;
    const checkGit = parseBoolParam(url.searchParams.get("checkGit"), false);
    const isHandoff = parseBoolParam(url.searchParams.get("handoff"), false);

    const isJsonl = formatRaw === "jsonl";
    const contentType = isJsonl
      ? "application/x-ndjson; charset=utf-8"
      : "text/markdown; charset=utf-8";

    if (
      isHandoff ||
      turnsParam !== undefined ||
      (eidsList && eidsList.length > 0) ||
      maxChars !== undefined ||
      maxTokens !== undefined ||
      checkGit
    ) {
      const id = decodeSegment(rawId);
      if (!id || !id.trim()) {
        sendJson(res, 400, { error: "Invalid session ID" });
        return;
      }
      try {
        const result = buildSessionHandoff(vaultDir, id, {
          profile: profileParam,
          format: isJsonl ? "jsonl" : "md",
          turns: turnsParam,
          eids: eidsList,
          maxChars,
          maxTokens,
          checkGit,
        });
        const download = parseBoolParam(url.searchParams.get("download"), false);
        const disposition = `${download ? "attachment" : "inline"}; filename="${result.filename}"`;
        sendText(res, 200, contentType, result.content, req.method, {
          "Content-Disposition": disposition,
          "Cache-Control": "no-store",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.startsWith("No session matching")
          ? 404
          : msg.startsWith("Ambiguous session prefix")
            ? 409
            : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    const r = resolveAndProjectSession(rawId, profileParam);
    if (!r.ok) {
      sendJson(res, r.status, { error: r.error });
      return;
    }

    const ann = getAnnotationMap().get(r.projected.meta.id);
    const annotated = applyAnnotationToSession(r.projected, ann);
    const output = isJsonl
      ? serializeCanonicalJsonl(annotated)
      : exportToMarkdown(annotated, {
          title: ann?.title ?? annotated.meta.title,
          note: ann?.note,
          tags: mergeEffectiveTags(annotated.meta.tags, ann?.tags),
        });
    const ext = isJsonl ? "jsonl" : "md";

    const safeId = annotated.meta.id.replace(/[^A-Za-z0-9._-]/g, "_");
    const safeProfile = annotated.meta.profile.replace(
      /[^A-Za-z0-9._-]/g,
      "_",
    );
    const filename =
      safeProfile !== "default"
        ? `${safeId}.${safeProfile}.${ext}`
        : `${safeId}.${ext}`;

    const download = parseBoolParam(url.searchParams.get("download"), false);
    const disposition = `${download ? "attachment" : "inline"}; filename="${filename}"`;

    sendText(res, 200, contentType, output, req.method, {
      "Content-Disposition": disposition,
      "Cache-Control": "no-store",
    });
  }

  async function handleCollect(
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (collectInProgress) {
      sendJson(res, 409, {
        error: "Collection already in progress",
        in_progress: true,
      });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: err.message });
        return;
      }
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    // Re-check after awaiting request body stream
    if (collectInProgress) {
      sendJson(res, 409, {
        error: "Collection already in progress",
        in_progress: true,
      });
      return;
    }

    const agent =
      (typeof body.agent === "string" ? body.agent.trim() : undefined) ||
      url.searchParams.get("agent")?.trim() ||
      undefined;
    const profile =
      (typeof body.profile === "string" ? body.profile.trim() : undefined) ||
      url.searchParams.get("profile")?.trim() ||
      undefined;
    const force =
      typeof body.force === "boolean"
        ? body.force
        : parseBoolParam(url.searchParams.get("force"), false);

    try {
      const report = await runCollectExclusive({ agent, profile, force });
      sendJson(res, 200, report);
    } catch (err) {
      if (err instanceof VaultLockError) {
        sendJson(res, 409, { error: err.message, in_progress: true });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function handleStatic(
    rawPath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "text/plain; charset=utf-8", "Method Not Allowed\n", method, {
        Allow: "GET, HEAD",
      });
      return;
    }

    const check = hasPathTraversal(rawPath);
    if (check.status !== 0) {
      sendText(
        res,
        check.status,
        "text/plain; charset=utf-8",
        check.status === 403 ? "Forbidden\n" : "Bad Request\n",
        method,
      );
      return;
    }

    const decodedPath = check.decoded ?? "/";
    const indexPath = path.join(resolvedClientDir, "index.html");

    if (decodedPath !== "/") {
      const rel = decodedPath.replace(/^\/+/, "");
      const candidate = path.resolve(resolvedClientDir, rel);
      if (
        candidate !== resolvedClientDir &&
        !candidate.startsWith(resolvedClientDir + path.sep)
      ) {
        sendText(res, 403, "text/plain; charset=utf-8", "Forbidden\n", method);
        return;
      }

      const isAssetPath = decodedPath.startsWith("/assets/");
      if (serveStaticFile(candidate, resolvedClientDir, isAssetPath, req, res)) {
        return;
      }

      // Missing static assets (with extension or under /assets/) should 404, not fall back to HTML
      if (isAssetPath || path.posix.extname(decodedPath) !== "") {
        sendText(res, 404, "text/plain; charset=utf-8", "Not Found\n", method);
        return;
      }
    }

    if (serveStaticFile(indexPath, resolvedClientDir, false, req, res)) {
      return;
    }

    sendText(
      res,
      503,
      "text/html; charset=utf-8",
      renderClientNotBuiltHtml(resolvedClientDir),
      method,
      { "Cache-Control": "no-store" },
    );
  }

  const handler: http.RequestListener = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void => {
    applyCorsHeaders(req, res);

    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

    // Handle CORS preflight
    if (method === "OPTIONS") {
      res.writeHead(204, { "Content-Length": "0" });
      res.end();
      return;
    }

    const isApi = rawPath === "/api" || rawPath.startsWith("/api/");
    if (!isApi) {
      handleStatic(rawPath, req, res);
      return;
    }

    let url: URL;
    try {
      url = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    const pathname = url.pathname;

    const dispatch = async (): Promise<void> => {
      if (pathname === "/api/stats") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET, OPTIONS" });
          return;
        }
        handleStats(res);
        return;
      }

      if (pathname === "/api/sessions") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET, OPTIONS" });
          return;
        }
        await handleListSessions(url, res);
        return;
      }

      if (pathname === "/api/collect") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "Method not allowed" }, { Allow: "POST, OPTIONS" });
          return;
        }
        const csrfErr = validateMutatingRequest(req, boundHost);
        if (csrfErr) {
          sendJson(res, 403, { error: csrfErr });
          return;
        }
        await handleCollect(url, req, res);
        return;
      }

      const starMatch = /^\/api\/sessions\/([^/]+)\/star$/.exec(pathname);
      if (starMatch) {
        if (method === "PUT" || method === "POST" || method === "DELETE") {
          const csrfErr = validateMutatingRequest(req, boundHost);
          if (csrfErr) {
            sendJson(res, 403, { error: csrfErr });
            return;
          }
          handleSessionStar(starMatch[1]!, method !== "DELETE", res);
          return;
        }
        sendJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "PUT, POST, DELETE, OPTIONS" },
        );
        return;
      }

      const annMatch = /^\/api\/sessions\/([^/]+)\/annotation$/.exec(pathname);
      if (annMatch) {
        if (method === "PATCH" || method === "PUT" || method === "POST") {
          const csrfErr = validateMutatingRequest(req, boundHost);
          if (csrfErr) {
            sendJson(res, 403, { error: csrfErr });
            return;
          }
          await handleSessionAnnotation(annMatch[1]!, req, res);
          return;
        }
        sendJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "PATCH, PUT, POST, OPTIONS" },
        );
        return;
      }

      const handoffMatch = /^\/api\/sessions\/([^/]+)\/handoff$/.exec(pathname);
      if (handoffMatch) {
        if (method === "POST") {
          const csrfErr = validateMutatingRequest(req, boundHost);
          if (csrfErr) {
            sendJson(res, 403, { error: csrfErr });
            return;
          }
          await handleSessionHandoff(handoffMatch[1]!, req, res);
          return;
        }
        sendJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "POST, OPTIONS" },
        );
        return;
      }

      const gitDriftMatch = /^\/api\/sessions\/([^/]+)\/git-drift$/.exec(pathname);
      if (gitDriftMatch) {
        if (method === "GET") {
          handleSessionGitDrift(gitDriftMatch[1]!, url, res);
          return;
        }
        sendJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "GET, OPTIONS" },
        );
        return;
      }

      const exportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(pathname);
      if (exportMatch) {
        if (method !== "GET" && method !== "HEAD") {
          sendJson(
            res,
            405,
            { error: "Method not allowed" },
            { Allow: "GET, HEAD, OPTIONS" },
          );
          return;
        }
        handleSessionExport(exportMatch[1]!, url, req, res);
        return;
      }

      const detailMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (detailMatch) {
        if (method === "GET") {
          handleSessionDetail(detailMatch[1]!, url, res);
          return;
        }
        if (method === "DELETE") {
          const csrfErr = validateMutatingRequest(req, boundHost);
          if (csrfErr) {
            sendJson(res, 403, { error: csrfErr });
            return;
          }
          handleSessionDelete(detailMatch[1]!, res);
          return;
        }
        sendJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "GET, DELETE, OPTIONS" },
        );
        return;
      }

      sendJson(res, 404, { error: `Unknown API endpoint: ${pathname}` });
    };

    dispatch().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        res.end();
      }
    });
  };

  function triggerBackgroundSync(): void {
    if (collectInProgress) return;
    void runCollectExclusive({})
      .then((report) => {
        opts.onBackgroundSyncDone?.(report);
      })
      .catch((err: unknown) => {
        opts.onBackgroundSyncDone?.(null, err);
      });
  }

  return { handler, triggerBackgroundSync };
}

export function createWebAppHandler(
  opts: WebServerOptions = {},
): http.RequestListener {
  return createWebAppCore(opts).handler;
}

function listenOnce(
  server: http.Server,
  host: string,
  port: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address type"));
        return;
      }
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export async function startWebServer(
  opts: WebServerOptions = {},
): Promise<WebServerHandle> {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  const host = opts.host ?? DEFAULT_HOST;
  const requestedPort = opts.port ?? DEFAULT_PORT;
  const allowFallback =
    opts.portFallback ?? (opts.port === undefined && requestedPort > 0);

  const core = createWebAppCore({ ...opts, vaultDir });
  const server = http.createServer(core.handler);

  const maxAttempts =
    allowFallback && requestedPort > 0 ? MAX_PORT_FALLBACK_ATTEMPTS : 1;

  let boundPort: number | undefined;
  let lastErr: NodeJS.ErrnoException | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidatePort =
      requestedPort === 0 ? 0 : requestedPort + attempt;
    if (candidatePort > 65535) break;
    try {
      boundPort = await listenOnce(server, host, candidatePort);
      break;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      lastErr = e;
      if (e.code === "EADDRINUSE" && attempt + 1 < maxAttempts) {
        continue;
      }
      if (e.code === "EADDRINUSE") {
        throw new Error(
          `Port ${candidatePort} is already in use on ${host} (pass --port <n> to use another port)`,
        );
      }
      throw e;
    }
  }

  if (boundPort === undefined) {
    throw (
      lastErr ??
      new Error(
        `Failed to bind web server on ${host}:${requestedPort} after ${maxAttempts} attempts`,
      )
    );
  }

  const url = `http://${formatHostForUrl(host)}:${boundPort}`;
  if (!isLoopbackHost(host)) {
    process.stderr.write(
      `⚠ Warning: xzctx web is bound to non-loopback host "${host}" without authentication.\n` +
        `  Anyone reachable on this network can read, star, or delete sessions in ${vaultDir}.\n`,
    );
  }
  if (opts.syncOnStart) {
    core.triggerBackgroundSync();
  }
  return {
    server,
    host,
    port: boundPort,
    url,
    vaultDir,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
