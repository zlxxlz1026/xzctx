export type LineageRelation = "spawn" | "fork" | "continue";

export interface SessionLineage {
  parent_id: string;
  root_id: string;
  relation: LineageRelation;
  spawn_call_id?: string;
  role?: string;
}

export interface SessionStats {
  events: number;
  turns: number;
  tool_calls: number;
  subagents: number;
  tokens_in?: number;
  tokens_out?: number;
}

export interface SessionMeta {
  v: 1;
  type: "meta";
  id: string;
  native_id: string;
  agent: string;
  agent_version?: string;
  model?: string;
  device: string;
  project_id: string;
  cwd_rel?: string;
  git_branch?: string;
  git_commit?: string;
  lineage?: SessionLineage;
  title?: string;
  summary?: string;
  tags?: string[];
  files_touched?: string[];
  stats: SessionStats;
  profile: string;
  created_at: string;
  updated_at: string;
}

export type ToolCategory =
  | "read"
  | "write"
  | "exec"
  | "search"
  | "web"
  | "mcp"
  | "subagent"
  | "other";

export interface AttachmentRef {
  kind: "image" | "file" | "code";
  name?: string;
  path?: string;
  sha256?: string;
  bytes?: number;
}

export interface TruncationInfo {
  original_bytes: number;
  original_lines?: number;
  strategy: "head_tail" | "head" | "omitted";
}

export interface BaseEvent {
  eid: string;
  seq: number;
  ts?: string;
  parent_eid?: string;
  branch?: string;
}

export interface UserEvent extends BaseEvent {
  type: "user";
  text: string;
  attachments?: AttachmentRef[];
}

export interface ThinkingEvent extends BaseEvent {
  type: "thinking";
  text: string;
  model?: string;
  redacted?: boolean;
}

export interface AssistantEvent extends BaseEvent {
  type: "assistant";
  text: string;
  model?: string;
}

export interface ToolCallEvent extends BaseEvent {
  type: "tool_call";
  call_id: string;
  name: string;
  category?: ToolCategory;
  target?: string;
  args?: Record<string, unknown>;
}

export interface ToolResultEvent extends BaseEvent {
  type: "tool_result";
  call_id: string;
  ok: boolean;
  text?: string;
  truncated?: TruncationInfo;
  blob_ref?: string;
}

export interface SubagentRefEvent extends BaseEvent {
  type: "subagent_ref";
  call_id?: string;
  child_id: string;
  child_path: string;
  role?: string;
  prompt_brief?: string;
  summary?: string;
  status?: "completed" | "failed" | "running";
}

export type CheckpointKind =
  | "compaction"
  | "prune"
  | "context_edit"
  | "git_commit"
  | "model_switch"
  | "note";

export interface CheckpointEvent extends BaseEvent {
  type: "checkpoint";
  kind: CheckpointKind;
  text?: string;
  data?: Record<string, unknown>;
}

export type CanonicalEvent =
  | UserEvent
  | ThinkingEvent
  | AssistantEvent
  | ToolCallEvent
  | ToolResultEvent
  | SubagentRefEvent
  | CheckpointEvent;

export type EventType = CanonicalEvent["type"];

export interface ManifestEntry {
  id: string;
  native_id: string;
  agent: string;
  device: string;
  project_id: string;
  model?: string;
  git_branch?: string;
  title?: string;
  summary?: string;
  tags?: string[];
  files_touched?: string[];
  lineage?: SessionLineage;
  stats: SessionStats;
  created_at: string;
  updated_at: string;
  rel_path: string;
  file_bytes: number;
}

export interface DriftAlert {
  severity: "warn" | "error";
  code: string;
  agent: string;
  message: string;
  sample_path?: string;
  details?: Record<string, unknown>;
}

export interface AgentHealthState {
  agent: string;
  status: "ok" | "warn" | "error";
  discovered: number;
  collected: number;
  errors: number;
  alerts: DriftAlert[];
  last_checked: string;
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

export interface SyncStatus {
  in_progress: boolean;
  last_run_at: string | null;
  last_collected: number;
  last_error: string | null;
}

export interface TagStatsItem {
  tag: string;
  sessions: number;
  main_sessions: number;
}

export interface SessionAnnotationRecord {
  id: string;
  title?: string;
  note?: string;
  tags?: string[];
  updated_at: string;
  title_updated_at?: string;
  note_updated_at?: string;
  tags_updated_at?: string;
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

export type FileDriftStatus =
  | "unchanged"
  | "modified_committed"
  | "modified_uncommitted"
  | "modified_both"
  | "deleted"
  | "not_in_repo";

export interface FileDriftEntry {
  path: string;
  status: FileDriftStatus;
  commits_since?: number;
  last_commit?: string;
}

export interface GitDriftReport {
  checked: boolean;
  repo_root?: string;
  current_branch?: string;
  current_commit?: string;
  session_branch?: string;
  session_commit?: string;
  base_commit?: string;
  branch_changed?: boolean;
  stale_count: number;
  unchanged_count: number;
  files: FileDriftEntry[];
  reason?: string;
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
  sync?: SyncStatus;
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

export interface TombstoneRecord {
  id: string;
  agent: string;
  native_id: string;
  deleted_at: string;
  device: string;
  title?: string;
  parent_id?: string;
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

export interface AgentCollectStats {
  agent: string;
  discovered: number;
  collected: number;
  subagents: number;
  skipped_unchanged: number;
  skipped_empty: number;
  skipped_deleted?: number;
  errors: number;
  raw_bytes: number;
  vault_bytes: number;
}

export interface CollectReport {
  vault_dir: string;
  dry_run: boolean;
  profile: string;
  by_agent: AgentCollectStats[];
  alerts: DriftAlert[];
  totals: {
    discovered: number;
    collected: number;
    subagents: number;
    skipped_unchanged: number;
    skipped_empty: number;
    errors: number;
    raw_bytes: number;
    vault_bytes: number;
  };
}
