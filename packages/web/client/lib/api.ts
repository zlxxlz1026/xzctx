import type {
  AnnotationUpdateResponse,
  CollectReport,
  DeleteSessionResponse,
  GitDriftReport,
  HandoffResponse,
  SessionDetailResponse,
  SessionListResponse,
  StarToggleResponse,
  StatsResponse,
} from "./types";

export class ApiError extends Error {
  status: number;
  inProgress?: boolean;

  constructor(message: string, status: number, inProgress?: boolean) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.inProgress = inProgress;
  }
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    let inProgress: boolean | undefined;
    try {
      const data = (await res.json()) as { error?: string; in_progress?: boolean };
      if (data.error) msg = data.error;
      if (typeof data.in_progress === "boolean") inProgress = data.in_progress;
    } catch {
      // ignore json parse failure
    }
    throw new ApiError(msg, res.status, inProgress);
  }
  return (await res.json()) as T;
}

export interface SessionQueryParams {
  q?: string;
  agent?: string[];
  project?: string;
  tag?: string;
  month?: string;
  includeSubagents?: boolean;
  starred?: boolean;
  limit?: number;
  offset?: number;
  sort?: "recent" | "turns";
}

export function fetchStats(signal?: AbortSignal): Promise<StatsResponse> {
  return fetchJson<StatsResponse>("/api/stats", { signal });
}

export function fetchSessions(
  params: SessionQueryParams,
  signal?: AbortSignal,
): Promise<SessionListResponse> {
  const sp = new URLSearchParams();
  if (params.q && params.q.trim()) sp.set("q", params.q.trim());
  if (params.agent && params.agent.length > 0) {
    sp.set("agent", params.agent.join(","));
  }
  if (params.project) sp.set("project", params.project);
  if (params.tag) sp.set("tag", params.tag);
  if (params.month) sp.set("month", params.month);
  sp.set("includeSubagents", params.includeSubagents ? "true" : "false");
  if (params.starred) sp.set("starred", "true");
  sp.set("limit", String(params.limit ?? 50));
  sp.set("offset", String(params.offset ?? 0));
  if (params.sort) sp.set("sort", params.sort);

  return fetchJson<SessionListResponse>(`/api/sessions?${sp.toString()}`, {
    signal,
  });
}

// Lightweight in-memory LRU cache for instant switching between sessions, profiles & subagents
const SESSION_CACHE_CAP = 24;
const sessionCache = new Map<string, SessionDetailResponse>();
const exportCache = new Map<string, string>();

function sessionCacheKey(id: string, profile: string): string {
  return `${id}::${profile}`;
}

export function clearSessionCaches(): void {
  sessionCache.clear();
  exportCache.clear();
}

export function patchCachedSessionStar(
  id: string,
  starred: boolean,
  starredAt?: string,
): void {
  for (const [key, val] of sessionCache.entries()) {
    if (val.meta.id === id) {
      sessionCache.set(key, {
        ...val,
        starred,
        ...(starred && starredAt ? { starred_at: starredAt } : { starred_at: undefined }),
      });
    }
  }
}

export function patchCachedSessionAnnotation(
  res: AnnotationUpdateResponse,
): void {
  for (const [key, val] of sessionCache.entries()) {
    if (val.meta.id === res.id) {
      const nextTags = res.tags.length > 0 ? res.tags : undefined;
      sessionCache.set(key, {
        ...val,
        meta: {
          ...val.meta,
          title: res.title,
          tags: nextTags,
        },
        entry: {
          ...val.entry,
          title: res.title,
          tags: nextTags,
        },
        annotation: res.annotation,
        ...(res.original_title ? { original_title: res.original_title } : {}),
      });
    }
  }
  for (const key of exportCache.keys()) {
    if (key.startsWith(`${res.id}::`)) {
      exportCache.delete(key);
    }
  }
}

export function evictCachedSessions(ids: Iterable<string>): void {
  const idSet = new Set(ids);
  if (idSet.size === 0) return;
  for (const [key, val] of sessionCache.entries()) {
    if (idSet.has(val.meta.id)) {
      sessionCache.delete(key);
    } else if (val.children.some((c) => idSet.has(c.id))) {
      sessionCache.set(key, {
        ...val,
        children: val.children.filter((c) => !idSet.has(c.id)),
      });
    }
  }
  for (const key of exportCache.keys()) {
    const id = key.split("::")[0];
    if (id && idSet.has(id)) {
      exportCache.delete(key);
    }
  }
}

export function getCachedSession(
  id: string,
  profile: string,
): SessionDetailResponse | undefined {
  const key = sessionCacheKey(id, profile);
  const hit = sessionCache.get(key);
  if (hit) {
    // Refresh recency
    sessionCache.delete(key);
    sessionCache.set(key, hit);
  }
  return hit;
}

export async function fetchSessionDetail(
  id: string,
  profile: string,
  opts?: { signal?: AbortSignal; force?: boolean },
): Promise<SessionDetailResponse> {
  const key = sessionCacheKey(id, profile);
  if (!opts?.force) {
    const cached = getCachedSession(id, profile);
    if (cached) return cached;
  }

  const sp = new URLSearchParams();
  if (profile) sp.set("profile", profile);

  const data = await fetchJson<SessionDetailResponse>(
    `/api/sessions/${encodeURIComponent(id)}?${sp.toString()}`,
    { signal: opts?.signal },
  );

  sessionCache.set(key, data);
  if (sessionCache.size > SESSION_CACHE_CAP) {
    const oldest = sessionCache.keys().next().value;
    if (oldest !== undefined) sessionCache.delete(oldest);
  }

  return data;
}

export function getSessionExportUrl(
  id: string,
  format: "md" | "jsonl",
  profile: string,
  download = false,
): string {
  const sp = new URLSearchParams();
  sp.set("format", format);
  if (profile) sp.set("profile", profile);
  if (download) sp.set("download", "1");
  return `/api/sessions/${encodeURIComponent(id)}/export?${sp.toString()}`;
}

export async function fetchSessionExportText(
  id: string,
  format: "md" | "jsonl",
  profile: string,
): Promise<string> {
  const key = `${id}::${profile}::${format}`;
  const cached = exportCache.get(key);
  if (cached !== undefined) return cached;

  const url = getSessionExportUrl(id, format, profile, false);
  const res = await fetch(url);
  if (!res.ok) {
    throw new ApiError(`Export failed (${res.status})`, res.status);
  }
  const text = await res.text();
  exportCache.set(key, text);
  if (exportCache.size > 16) {
    const oldest = exportCache.keys().next().value;
    if (oldest !== undefined) exportCache.delete(oldest);
  }
  return text;
}

export async function triggerCollect(opts?: {
  agent?: string;
  profile?: string;
  force?: boolean;
}): Promise<CollectReport> {
  return fetchJson<CollectReport>("/api/collect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(opts ?? {}),
  });
}

export async function setSessionStarred(
  id: string,
  starred: boolean,
): Promise<StarToggleResponse> {
  return fetchJson<StarToggleResponse>(
    `/api/sessions/${encodeURIComponent(id)}/star`,
    { method: starred ? "PUT" : "DELETE" },
  );
}

export async function deleteSessionById(
  id: string,
): Promise<DeleteSessionResponse> {
  return fetchJson<DeleteSessionResponse>(
    `/api/sessions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export interface SessionAnnotationPatchPayload {
  title?: string | null;
  note?: string | null;
  tags?: string[];
  add_tags?: string[];
  remove_tags?: string[];
}

export async function updateSessionAnnotation(
  id: string,
  patch: SessionAnnotationPatchPayload,
): Promise<AnnotationUpdateResponse> {
  return fetchJson<AnnotationUpdateResponse>(
    `/api/sessions/${encodeURIComponent(id)}/annotation`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export interface HandoffRequestPayload {
  eids?: string[];
  turns?: string;
  profile?: string;
  format?: "md" | "jsonl";
  max_chars?: number;
  max_tokens?: number;
  check_git?: boolean;
}

export async function requestSessionHandoff(
  id: string,
  payload: HandoffRequestPayload,
  signal?: AbortSignal,
): Promise<HandoffResponse> {
  return fetchJson<HandoffResponse>(
    `/api/sessions/${encodeURIComponent(id)}/handoff`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    },
  );
}

export async function fetchSessionGitDrift(
  id: string,
  opts?: { eids?: string[]; turns?: string; signal?: AbortSignal },
): Promise<GitDriftReport> {
  const sp = new URLSearchParams();
  if (opts?.turns) sp.set("turns", opts.turns);
  if (opts?.eids && opts.eids.length > 0 && opts.eids.length <= 80) {
    sp.set("eids", opts.eids.join(","));
  }
  const qs = sp.toString();
  return fetchJson<GitDriftReport>(
    `/api/sessions/${encodeURIComponent(id)}/git-drift${qs ? `?${qs}` : ""}`,
    { signal: opts?.signal },
  );
}

export interface UrlAppState {
  sessionId: string | null;
  profile: string;
  subId: string | null;
}

export function readUrlState(): UrlAppState {
  const sp = new URLSearchParams(window.location.search);
  const sessionId = sp.get("session")?.trim() || null;
  const profile = sp.get("profile")?.trim() || "default";
  const subId =
    sp.get("sub")?.trim() || sp.get("subagent")?.trim() || null;
  return { sessionId, profile, subId };
}

export function writeUrlState(
  state: UrlAppState,
  mode: "replace" | "push" = "replace",
): void {
  const url = new URL(window.location.href);
  if (state.sessionId) {
    url.searchParams.set("session", state.sessionId);
  } else {
    url.searchParams.delete("session");
  }
  if (state.profile && state.profile !== "default") {
    url.searchParams.set("profile", state.profile);
  } else {
    url.searchParams.delete("profile");
  }
  url.searchParams.delete("subagent");
  if (state.subId) {
    url.searchParams.set("sub", state.subId);
  } else {
    url.searchParams.delete("sub");
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (mode === "push") {
    window.history.pushState(null, "", next);
  } else {
    window.history.replaceState(null, "", next);
  }
}
