import type http from "node:http";
import type {
  CanonicalEvent,
  DriftAlert,
  GitDriftReport,
  ManifestEntry,
  SessionAnnotationRecord,
  SessionMeta,
  TombstoneRecord,
} from "@xzctx/contract";
import type {
  AgentHealthState,
  CollectOptions,
  CollectReport,
  TagStatsItem,
} from "@xzctx/vault";

export interface WebServerOptions {
  /** Vault directory path (defaults to resolveVaultDir()). */
  vaultDir?: string;
  /** Bind address (default: "127.0.0.1"). */
  host?: string;
  /** TCP port (default: 3456; pass 0 for ephemeral port). */
  port?: number;
  /**
   * When true and the requested port is in use (EADDRINUSE), automatically try
   * subsequent ports (up to +20). Defaults to true when `port` is omitted, and
   * false when `port` is explicitly provided.
   */
  portFallback?: boolean;
  /** Override static SPA directory (default: packages/web/dist/client). */
  clientDir?: string;
  /** Optional override for collectSessions (useful for testing). */
  collectFn?: (opts?: CollectOptions) => Promise<CollectReport>;
  /**
   * When true, trigger a non-blocking incremental `collectSessions` pass right
   * after the HTTP server starts listening (updates new sessions + schema drift health).
   * Defaults to false in library calls; `xzctx web` CLI enables it unless `--no-sync` is passed.
   */
  syncOnStart?: boolean;
  /** Optional callback fired when background startup sync completes or fails. */
  onBackgroundSyncDone?: (report: CollectReport | null, error?: unknown) => void;
}

export interface WebServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  vaultDir: string;
  close(): Promise<void>;
}

export interface AgentStatsItem {
  agent: string;
  sessions: number;
  main_sessions: number;
  subagents: number;
  bytes: number;
  turns: number;
  tool_calls: number;
}

export interface ProjectStatsItem {
  project_id: string;
  sessions: number;
  main_sessions: number;
  subagents: number;
  bytes: number;
  turns: number;
  latest_updated_at: string;
}

export interface MonthStatsItem {
  month: string;
  sessions: number;
  main_sessions: number;
  subagents: number;
  bytes: number;
}

export interface HealthSummary {
  status: "ok" | "warn" | "error" | "unknown";
  updated_at: string | null;
  alerts_count: number;
  error_count: number;
  warn_count: number;
  alerts: DriftAlert[];
  agents: Record<string, AgentHealthState>;
}

export interface SyncStatus {
  in_progress: boolean;
  last_run_at: string | null;
  last_collected: number;
  last_error: string | null;
}

export interface StatsResponse {
  vault_dir: string;
  totals: {
    sessions: number;
    main_sessions: number;
    subagents: number;
    starred_sessions: number;
    starred_main_sessions: number;
    bytes: number;
    turns: number;
    tool_calls: number;
    events: number;
    tokens_in: number;
    tokens_out: number;
  };
  by_agent: AgentStatsItem[];
  by_project: ProjectStatsItem[];
  by_tag: TagStatsItem[];
  months: string[];
  by_month: MonthStatsItem[];
  health: HealthSummary;
  sync: SyncStatus;
  profiles: string[];
}

export interface SessionListItem extends ManifestEntry {
  subagent_count: number;
  starred: boolean;
  starred_at?: string;
  note?: string;
  custom_title?: string;
  original_title?: string;
  snippets?: string[];
  score?: number;
}

export interface SessionListResponse {
  total: number;
  offset: number;
  limit: number;
  items: SessionListItem[];
}

export interface SessionDetailResponse {
  meta: SessionMeta;
  events: CanonicalEvent[];
  entry: ManifestEntry;
  abs_path: string;
  rel_path: string;
  profile: string;
  starred: boolean;
  starred_at?: string;
  annotation: SessionAnnotationRecord | null;
  original_title?: string;
  parent: ManifestEntry | null;
  children: ManifestEntry[];
}

export interface AnnotationUpdateResponse {
  id: string;
  title?: string;
  original_title?: string;
  custom_title?: string;
  note?: string;
  tags: string[];
  annotation: SessionAnnotationRecord | null;
  updated_at: string;
}

export interface HandoffResponse {
  id: string;
  content: string;
  filename: string;
  format: "md" | "jsonl";
  profile: string;
  total_turns: number;
  selected_turns: number[];
  selected_events: number;
  chars: number;
  approx_tokens: number;
  trimmed: boolean;
  original_chars: number;
  dropped_events: number;
  trim_notes: string[];
  git_drift?: GitDriftReport;
}

export interface StarToggleResponse {
  id: string;
  starred: boolean;
  starred_at?: string;
}

export interface DeleteSessionResponse {
  id: string;
  deleted_ids: string[];
  deleted_count: number;
  tombstones: TombstoneRecord[];
}

export interface ApiErrorResponse {
  error: string;
  in_progress?: boolean;
}
