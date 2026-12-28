import { z } from "zod";

export const CONTRACT_VERSION = 1 as const;

export const LineageRelationSchema = z.enum(["spawn", "fork", "continue"]);
export type LineageRelation = z.infer<typeof LineageRelationSchema>;

export const SessionLineageSchema = z.object({
  parent_id: z.string().min(1),
  root_id: z.string().min(1),
  relation: LineageRelationSchema,
  spawn_call_id: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
});
export type SessionLineage = z.infer<typeof SessionLineageSchema>;

export const SessionStatsSchema = z.object({
  events: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
  subagents: z.number().int().nonnegative(),
  tokens_in: z.number().int().nonnegative().optional(),
  tokens_out: z.number().int().nonnegative().optional(),
});
export type SessionStats = z.infer<typeof SessionStatsSchema>;

export const SessionMetaSchema = z.object({
  v: z.literal(CONTRACT_VERSION),
  type: z.literal("meta"),
  id: z.string().min(1),
  native_id: z.string().min(1),
  agent: z.string().min(1),
  agent_version: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  device: z.string().min(1),
  project_id: z.string().min(1),
  cwd_rel: z.string().optional(),
  git_branch: z.string().optional(),
  git_commit: z.string().optional(),
  lineage: SessionLineageSchema.optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  tags: z.array(z.string()).optional(),
  files_touched: z.array(z.string()).optional(),
  stats: SessionStatsSchema,
  profile: z.string().min(1),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});
export type SessionMeta = z.infer<typeof SessionMetaSchema>;

export const ToolCategorySchema = z.enum([
  "read",
  "write",
  "exec",
  "search",
  "web",
  "mcp",
  "subagent",
  "other",
]);
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

export const AttachmentRefSchema = z.object({
  kind: z.enum(["image", "file", "code"]),
  name: z.string().optional(),
  path: z.string().optional(),
  sha256: z.string().optional(),
  bytes: z.number().int().nonnegative().optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const TruncationInfoSchema = z.object({
  original_bytes: z.number().int().nonnegative(),
  original_lines: z.number().int().nonnegative().optional(),
  strategy: z.enum(["head_tail", "head", "omitted"]),
});
export type TruncationInfo = z.infer<typeof TruncationInfoSchema>;

const BaseEventShape = {
  eid: z.string().min(1),
  seq: z.number().int().positive(),
  ts: z.string().optional(),
  parent_eid: z.string().optional(),
  branch: z.string().optional(),
};

export const UserEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("user"),
  text: z.string(),
  attachments: z.array(AttachmentRefSchema).optional(),
});

export const ThinkingEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("thinking"),
  text: z.string(),
  model: z.string().optional(),
  redacted: z.boolean().optional(),
});

export const AssistantEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("assistant"),
  text: z.string(),
  model: z.string().optional(),
});

export const ToolCallEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("tool_call"),
  call_id: z.string().min(1),
  name: z.string().min(1),
  category: ToolCategorySchema.optional(),
  target: z.string().optional(),
  args: z.record(z.unknown()).optional(),
});

export const ToolResultEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("tool_result"),
  call_id: z.string().min(1),
  ok: z.boolean(),
  text: z.string().optional(),
  truncated: TruncationInfoSchema.optional(),
  blob_ref: z.string().optional(),
});

export const SubagentRefEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("subagent_ref"),
  call_id: z.string().optional(),
  child_id: z.string().min(1),
  child_path: z.string().min(1),
  role: z.string().optional(),
  prompt_brief: z.string().optional(),
  summary: z.string().optional(),
  status: z.enum(["completed", "failed", "running"]).optional(),
});

export const CheckpointEventSchema = z.object({
  ...BaseEventShape,
  type: z.literal("checkpoint"),
  kind: z.enum([
    "compaction",
    "prune",
    "context_edit",
    "git_commit",
    "model_switch",
    "note",
  ]),
  text: z.string().optional(),
  data: z.record(z.unknown()).optional(),
});

export const CanonicalEventSchema = z.discriminatedUnion("type", [
  UserEventSchema,
  ThinkingEventSchema,
  AssistantEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  SubagentRefEventSchema,
  CheckpointEventSchema,
]);
export type CanonicalEvent = z.infer<typeof CanonicalEventSchema>;
export type EventType = CanonicalEvent["type"];

export const EventTypeSchema = z.enum([
  "user",
  "thinking",
  "assistant",
  "tool_call",
  "tool_result",
  "subagent_ref",
  "checkpoint",
]);

export const RetentionProfileSchema = z.object({
  name: z.string().min(1),
  include_types: z.array(EventTypeSchema),
  keep_system_prompt: z.boolean().default(false),
  keep_thinking: z.boolean().default(true),
  max_thinking_bytes: z.number().int().nonnegative().default(16_384),
  strip_file_body_in_args: z.boolean().default(true),
  /** Small write/edit bodies up to this size (bytes) stay inline so surgical diffs remain readable. */
  max_inline_write_body_bytes: z.number().int().nonnegative().optional(),
  max_tool_arg_value_bytes: z.number().int().nonnegative().default(1_024),
  max_tool_result_bytes: z.object({
    ok: z.number().int().nonnegative().default(2_048),
    error: z.number().int().nonnegative().default(8_192),
  }),
  /** Higher byte cap for high-signal ok tool results (subagent outputs, plan docs). */
  max_high_value_tool_result_bytes: z.number().int().nonnegative().optional(),
  /** Byte cap for checkpoint / compaction summary text. */
  max_checkpoint_bytes: z.number().int().nonnegative().optional(),
  tool_result_categories_omit: z.array(ToolCategorySchema).default(["read"]),
  only_error_tool_results: z.boolean().default(false),
  strip_tool_args: z.boolean().default(false),
  skip_empty_sessions: z.boolean().default(true),
  redact_secrets: z.boolean().default(true),
  strip_local_home_path: z.boolean().default(true),
});
export type RetentionProfile = z.infer<typeof RetentionProfileSchema>;

export const ManifestEntrySchema = z.object({
  id: z.string(),
  native_id: z.string(),
  agent: z.string(),
  device: z.string(),
  project_id: z.string(),
  model: z.string().optional(),
  git_branch: z.string().optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  tags: z.array(z.string()).optional(),
  files_touched: z.array(z.string()).optional(),
  lineage: SessionLineageSchema.optional(),
  stats: SessionStatsSchema,
  created_at: z.string(),
  updated_at: z.string(),
  rel_path: z.string(),
  file_bytes: z.number().int().nonnegative(),
  file_mtime_ms: z.number().nonnegative().optional(),
});
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;

export const VaultConfigSchema = z.object({
  schema_version: z.literal(CONTRACT_VERSION),
  default_profile: z.string().default("default"),
  profiles: z.record(RetentionProfileSchema).default({}),
  /** Optional user-defined regex strings scrubbed by sanitizer & checked by `xzctx audit`. */
  redact_patterns: z.array(z.string()).default([]),
  /**
   * Deprecated in Git-tracked `vault.json`: sensitive literals MUST live in
   * `.local/redaction.json` so plaintext secrets are never synced to Git.
   * Kept optional only for backward-compatible parsing & `xzctx audit` detection.
   */
  redact_literals: z.array(z.string()).optional(),
});
export type VaultConfig = z.infer<typeof VaultConfigSchema>;

export const LocalRedactionConfigSchema = z.object({
  /** Local-only user-defined regex patterns scrubbed by sanitizer & checked by `xzctx audit` (never synced to Git). */
  redact_patterns: z.array(z.string()).default([]),
  /** Local-only exact sensitive strings (internal hosts, tokens, org slugs) scrubbed verbatim (never synced to Git). */
  redact_literals: z.array(z.string()).default([]),
});
export type LocalRedactionConfig = z.infer<typeof LocalRedactionConfigSchema>;

export const TombstoneRecordSchema = z.object({
  id: z.string().min(1),
  agent: z.string().min(1),
  native_id: z.string().min(1),
  deleted_at: z.string().min(1),
  device: z.string().min(1),
  title: z.string().optional(),
  parent_id: z.string().min(1).optional(),
  relation: LineageRelationSchema.optional(),
});
export type TombstoneRecord = z.infer<typeof TombstoneRecordSchema>;

export const StarRecordSchema = z.object({
  id: z.string().min(1),
  starred_at: z.string().min(1),
});
export type StarRecord = z.infer<typeof StarRecordSchema>;

export const SessionAnnotationRecordSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).optional(),
  note: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).optional(),
  updated_at: z.string().min(1),
  title_updated_at: z.string().min(1).optional(),
  note_updated_at: z.string().min(1).optional(),
  tags_updated_at: z.string().min(1).optional(),
});
export type SessionAnnotationRecord = z.infer<
  typeof SessionAnnotationRecordSchema
>;

export interface CanonicalSession {
  meta: SessionMeta;
  events: CanonicalEvent[];
}

export interface NativeSessionRef {
  agent: string;
  native_id: string;
  source_path: string;
  mtime_ms: number;
  size_bytes: number;
  /** Optional content/row fingerprint (e.g. SQLite rowid+count) for incremental change detection without distorting mtime_ms. */
  fingerprint?: string;
  /** Optional hint when the native ID is only unique per device (e.g. small integer). */
  is_local_id?: boolean;
  /** Optional pre-discovered parent native ID (e.g. folder-nested subagent). */
  parent_native_id?: string;
  /** Optional pre-discovered subagent role label. */
  subagent_role?: string;
}

export type RawEventInput =
  | {
      type: "user";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      text: string;
      attachments?: AttachmentRef[];
    }
  | {
      type: "thinking";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      text: string;
      model?: string;
      redacted?: boolean;
    }
  | {
      type: "assistant";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      text: string;
      model?: string;
    }
  | {
      type: "tool_call";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      call_id: string;
      name: string;
      category?: ToolCategory;
      target?: string;
      args?: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      call_id: string;
      ok: boolean;
      text?: string;
      tool_name?: string;
    }
  | {
      type: "subagent_ref";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      call_id?: string;
      child_native_id: string;
      child_id?: string;
      child_path?: string;
      role?: string;
      prompt_brief?: string;
      summary?: string;
      status?: "completed" | "failed" | "running";
    }
  | {
      type: "checkpoint";
      ts?: string;
      parent_eid?: string;
      branch?: string;
      native_event_id?: string;
      kind:
        | "compaction"
        | "prune"
        | "context_edit"
        | "git_commit"
        | "model_switch"
        | "note";
      text?: string;
      data?: Record<string, unknown>;
    };

export interface RawLineageHint {
  parent_native_id: string;
  relation: LineageRelation;
  spawn_call_id?: string;
  role?: string;
}

export interface ExtractDiagnostics {
  total_lines: number;
  parse_errors: number;
  unknown_record_types: Record<string, number>;
  unknown_block_types: Record<string, number>;
}

export type DriftAlertCode =
  | "EMPTY_ON_NON_TRIVIAL_FILE"
  | "UNKNOWN_SCHEMA_TYPE"
  | "PARSE_ERROR_SPIKE"
  | "EXTRACT_EXCEPTION"
  | "SOURCE_DROPPED_TO_ZERO"
  | "UNRECOGNIZED_SESSION_FILES";

export interface DriftAlert {
  severity: "warn" | "error";
  code: DriftAlertCode;
  agent: string;
  message: string;
  sample_path?: string;
  details?: Record<string, unknown>;
}

export interface RawExtractedSession {
  agent: string;
  native_id: string;
  agent_version?: string;
  model?: string;
  cwd_abs?: string;
  git_branch?: string;
  git_commit?: string;
  title?: string;
  summary?: string;
  lineage?: RawLineageHint;
  tokens_in?: number;
  tokens_out?: number;
  created_at?: string;
  updated_at?: string;
  events: RawEventInput[];
  diagnostics?: ExtractDiagnostics;
}

export interface DiscoverOptions {
  roots?: string[];
  homeDir?: string;
}

export interface SessionAdapter {
  readonly agent: string;
  discover(opts?: DiscoverOptions): AsyncIterable<NativeSessionRef>;
  extract(ref: NativeSessionRef): Promise<RawExtractedSession | null>;
  /** Optional lifecycle hooks for reusing read-only handles (e.g. SQLite) during a batch collection pass. */
  open?(): Promise<void> | void;
  close?(): Promise<void> | void;
  /** Optional probe to detect unrecognized file extensions (e.g. .jsonl.zst) in native dirs. */
  probeUnrecognizedFiles?(opts?: DiscoverOptions): Promise<string[]>;
}
