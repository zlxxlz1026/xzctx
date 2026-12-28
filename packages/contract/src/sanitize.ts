import os from "node:os";
import path from "node:path";
import {
  CONTRACT_VERSION,
  type CanonicalEvent,
  type CanonicalSession,
  type EventType,
  type RawEventInput,
  type RawExtractedSession,
  type RetentionProfile,
  type SessionMeta,
  type ToolCategory,
  type TruncationInfo,
} from "./schema.js";
import { computeEventId, computeSessionId } from "./identity.js";

const ALL_EVENT_TYPES: EventType[] = [
  "user",
  "thinking",
  "assistant",
  "tool_call",
  "tool_result",
  "subagent_ref",
  "checkpoint",
];

export const BUILTIN_PROFILES: Record<string, RetentionProfile> = {
  default: {
    name: "default",
    include_types: [...ALL_EVENT_TYPES],
    keep_system_prompt: false,
    keep_thinking: true,
    max_thinking_bytes: 16_384,
    strip_file_body_in_args: true,
    max_inline_write_body_bytes: 1_536,
    max_tool_arg_value_bytes: 1_024,
    max_tool_result_bytes: {
      ok: 2_048,
      error: 8_192,
    },
    max_high_value_tool_result_bytes: 8_192,
    max_checkpoint_bytes: 24_576,
    tool_result_categories_omit: ["read"],
    only_error_tool_results: false,
    strip_tool_args: false,
    skip_empty_sessions: true,
    redact_secrets: true,
    strip_local_home_path: true,
  },
  slim: {
    name: "slim",
    include_types: [
      "user",
      "assistant",
      "tool_call",
      "tool_result",
      "subagent_ref",
      "checkpoint",
    ],
    keep_system_prompt: false,
    keep_thinking: false,
    max_thinking_bytes: 0,
    strip_file_body_in_args: true,
    max_inline_write_body_bytes: 0,
    max_tool_arg_value_bytes: 256,
    max_tool_result_bytes: {
      ok: 0,
      error: 4_096,
    },
    max_high_value_tool_result_bytes: 0,
    max_checkpoint_bytes: 8_192,
    tool_result_categories_omit: ["read", "search", "web", "write", "exec", "mcp", "other"],
    only_error_tool_results: true,
    strip_tool_args: true,
    skip_empty_sessions: true,
    redact_secrets: true,
    strip_local_home_path: true,
  },
  dialogue: {
    name: "dialogue",
    include_types: ["user", "assistant", "subagent_ref"],
    keep_system_prompt: false,
    keep_thinking: false,
    max_thinking_bytes: 0,
    strip_file_body_in_args: true,
    max_inline_write_body_bytes: 0,
    max_tool_arg_value_bytes: 0,
    max_tool_result_bytes: { ok: 0, error: 0 },
    max_high_value_tool_result_bytes: 0,
    max_checkpoint_bytes: 0,
    tool_result_categories_omit: ["read", "write", "exec", "search", "web", "mcp", "subagent", "other"],
    only_error_tool_results: true,
    strip_tool_args: true,
    skip_empty_sessions: true,
    redact_secrets: true,
    strip_local_home_path: true,
  },
};

export function resolveProfile(
  name: string | undefined,
  customProfiles?: Record<string, RetentionProfile>,
): RetentionProfile {
  const key = name ?? "default";
  if (customProfiles && customProfiles[key]) return customProfiles[key]!;
  if (BUILTIN_PROFILES[key]) return BUILTIN_PROFILES[key]!;
  throw new Error(`Unknown retention profile: "${key}"`);
}

export interface CustomRedactionRules {
  patterns?: string[];
  literals?: string[];
}

export interface SecretPatternDef {
  id: string;
  severity: "high" | "medium";
  re: RegExp;
  replacement: string;
}

export interface SecretScanMatch {
  rule: string;
  severity: "high" | "medium";
  sample: string;
}

// Deterministic high-signal secret & opaque-blob patterns
const SECRET_PATTERNS: SecretPatternDef[] = [
  {
    id: "private_key",
    severity: "high",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    id: "openai_anthropic_key",
    severity: "high",
    re: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    id: "stripe_key",
    severity: "high",
    re: /\b((?:sk_live|rk_live|whsec)_[A-Za-z0-9]{20,})\b/g,
    replacement: "[REDACTED_STRIPE_KEY]",
  },
  {
    id: "github_token",
    severity: "high",
    re: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    id: "gitlab_token",
    severity: "high",
    re: /\b(glpat-[A-Za-z0-9_-]{20,})\b/g,
    replacement: "[REDACTED_GITLAB_TOKEN]",
  },
  {
    id: "npm_token",
    severity: "high",
    re: /\b(npm_[A-Za-z0-9]{20,})\b/g,
    replacement: "[REDACTED_NPM_TOKEN]",
  },
  {
    id: "hf_token",
    severity: "high",
    re: /\b(hf_[A-Za-z0-9]{20,})\b/g,
    replacement: "[REDACTED_HF_TOKEN]",
  },
  {
    id: "aws_access_key",
    severity: "high",
    re: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  {
    id: "aws_secret_key",
    severity: "high",
    re: /((?:aws\\?[_-]?secret\\?[_-]?access\\?[_-]?key|aws\\?[_-]?session\\?[_-]?token)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?!\[REDACTED|process\.env\.|\$\{?)([A-Za-z0-9/+=]{30,})((?:\\?["'])?)/gi,
    replacement: "$1[REDACTED_AWS_SECRET]$3",
  },
  {
    id: "google_api_key",
    severity: "high",
    re: /\b(AIza[0-9A-Za-z_-]{35})\b/g,
    replacement: "[REDACTED_GOOGLE_KEY]",
  },
  {
    id: "slack_token",
    severity: "high",
    re: /\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    id: "jwt",
    severity: "high",
    re: /(?<![A-Za-z0-9])(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    id: "db_dsn",
    severity: "high",
    re: /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql):\/\/[^:\s/@"']+:)(?!\[REDACTED)([^@\s"'\\]+)(@)/gi,
    replacement: "$1[REDACTED]$3",
  },
  {
    id: "basic_auth",
    severity: "high",
    re: /(Authorization(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?\s*Basic\s+)(?!\[REDACTED)([A-Za-z0-9+/]{12,}={0,2})\b/gi,
    replacement: "$1[REDACTED_BASIC_AUTH]",
  },
  {
    id: "cookie_header",
    severity: "high",
    re: /((?:(?:^|[\r\n])\s*|["'])(?:Set-)?Cookie(?:["'])?\s*[:=]\s*["']?)(?!\[REDACTED)(?=[^\r\n"']*=)([^\r\n"']{16,})/gi,
    replacement: "$1[REDACTED_COOKIE]",
  },
  {
    id: "bearer_token",
    severity: "high",
    re: /(Bearer\s+)(?!\[REDACTED)([A-Za-z0-9._~+/=-]{16,})/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    id: "named_secret_kv",
    severity: "high",
    re: /((?:api\\?[_-]?key|api\\?[_-]?token|secret\\?[_-]?key|client\\?[_-]?secret|access\\?[_-]?token|auth\\?[_-]?token|refresh\\?[_-]?token|private\\?[_-]?token|bearer\\?[_-]?token|github\\?[_-]?token|bot\\?[_-]?token|password)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?!\[REDACTED|https?:\/\/|process\.env\.|\$\{?)([^\s"',;{}()[\]\\]{12,})((?:\\?["'])?)/gi,
    replacement: "$1[REDACTED]$3",
  },
  {
    id: "generic_token_kv",
    severity: "high",
    re: /((?:(?:^|[^A-Za-z0-9_]|\\[nrt])token)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)(?!\[REDACTED|https?:\/\/|process\.env\.|\$\{?)([^\s"',;{}()[\]\\]{16,})((?:\\?["'])?)/gi,
    replacement: "$1[REDACTED]$3",
  },
  {
    id: "fernet_encrypted_blob",
    severity: "medium",
    re: /\b(gAAAAA[A-Za-z0-9_-]{48,}=*)\b/g,
    replacement: "[encrypted_payload_omitted]",
  },
];

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileCustomRedactionRegexes(
  custom?: CustomRedactionRules,
): Array<{ id: string; re: RegExp; replacement: string }> {
  if (!custom) return [];
  const compiled: Array<{ id: string; re: RegExp; replacement: string }> = [];
  for (let i = 0; i < (custom.literals?.length ?? 0); i++) {
    const lit = custom.literals![i]?.trim();
    if (!lit) continue;
    compiled.push({
      id: `custom_literal_${i + 1}`,
      re: new RegExp(escapeRegexLiteral(lit), "g"),
      replacement: "[REDACTED_CUSTOM]",
    });
  }
  for (let i = 0; i < (custom.patterns?.length ?? 0); i++) {
    const pat = custom.patterns![i]?.trim();
    if (!pat) continue;
    try {
      compiled.push({
        id: `custom_pattern_${i + 1}`,
        re: new RegExp(pat, "g"),
        replacement: "[REDACTED_CUSTOM]",
      });
    } catch {
      // Ignore malformed user regex rather than crashing collection
    }
  }
  return compiled;
}

function maskSample(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= 10) return "[REDACTED_SAMPLE]";
  return `${flat.slice(0, 6)}...${flat.slice(-4)} (${flat.length} chars)`;
}

export function scanSecrets(
  text: string,
  custom?: CustomRedactionRules,
): SecretScanMatch[] {
  const matches: SecretScanMatch[] = [];
  for (const def of SECRET_PATTERNS) {
    def.re.lastIndex = 0;
    const m = def.re.exec(text);
    if (m) {
      matches.push({
        rule: def.id,
        severity: def.severity,
        sample: maskSample(m[0]),
      });
    }
    def.re.lastIndex = 0;
  }
  for (const c of compileCustomRedactionRegexes(custom)) {
    c.re.lastIndex = 0;
    const m = c.re.exec(text);
    if (m) {
      matches.push({
        rule: c.id,
        severity: "high",
        sample: maskSample(m[0]),
      });
    }
    c.re.lastIndex = 0;
  }
  return matches;
}

export function redactSecrets(
  text: string,
  custom?: CustomRedactionRules,
): string {
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, replacement);
  }
  for (const { re, replacement } of compileCustomRedactionRegexes(custom)) {
    re.lastIndex = 0;
    out = out.replace(re, replacement);
  }
  return out;
}

export function stripLocalHomePath(text: string, homeDir = os.homedir()): string {
  if (!homeDir || homeDir === "/") return text;
  const trimmed = homeDir.replace(/[\\/]+$/, "");
  if (!trimmed) return text;

  const isWinDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  const flags = isWinDrive ? "gi" : "g";

  const variants = new Set<string>([trimmed]);
  if (isWinDrive || trimmed.includes("\\")) {
    const fwd = trimmed.replace(/\\/g, "/");
    const back = trimmed.replace(/\//g, "\\");
    const jsonEscaped = back.replace(/\\/g, "\\\\");
    variants.add(jsonEscaped);
    variants.add(back);
    variants.add(fwd);
  }

  // Sort longest first so JSON double-backslash matches before single-backslash
  let out = text;
  for (const variant of Array.from(variants).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegexLiteral(variant), flags), "~");
  }
  return out;
}

export function cleanText(
  text: string,
  profile: RetentionProfile,
  homeDir = os.homedir(),
  customRedaction?: CustomRedactionRules,
): string {
  let out = text;
  if (profile.redact_secrets) out = redactSecrets(out, customRedaction);
  if (profile.strip_local_home_path) out = stripLocalHomePath(out, homeDir);
  return out;
}

function sliceUtf8Bytes(text: string, maxBytes: number, fromEnd = false): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  if (!fromEnd) {
    let end = maxBytes;
    // Back up across UTF-8 continuation bytes (10xxxxxx)
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString("utf8");
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

export function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

export function truncateHeadTail(
  text: string,
  maxBytes: number,
): { text: string; truncated?: TruncationInfo } {
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) return { text };

  const originalLines = countLines(text);
  if (maxBytes <= 0) {
    return {
      text: "",
      truncated: {
        original_bytes: originalBytes,
        original_lines: originalLines,
        strategy: "omitted",
      },
    };
  }

  const half = Math.floor(maxBytes / 2);
  const head = sliceUtf8Bytes(text, half, false);
  const tail = sliceUtf8Bytes(text, maxBytes - half, true);
  const omittedBytes = Math.max(0, originalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
  const combined = `${head}\n... [truncated ${omittedBytes} bytes / ${originalLines} total lines] ...\n${tail}`;
  return {
    text: combined,
    truncated: {
      original_bytes: originalBytes,
      original_lines: originalLines,
      strategy: "head_tail",
    },
  };
}

export function truncateHead(
  text: string,
  maxBytes: number,
): { text: string; truncated?: TruncationInfo } {
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) return { text };
  const originalLines = countLines(text);
  const head = sliceUtf8Bytes(text, maxBytes, false);
  return {
    text: `${head}\n... [truncated ${originalBytes - Buffer.byteLength(head, "utf8")} bytes]`,
    truncated: {
      original_bytes: originalBytes,
      original_lines: originalLines,
      strategy: "head",
    },
  };
}

const READ_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "readfile",
  "fs_read",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "cat",
  "open_file",
  "get_file",
  "read_many_files",
]);

const WRITE_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "writefile",
  "write_to_file",
  "fs_write",
  "edit",
  "edit_file",
  "editfile",
  "replace",
  "str_replace",
  "str_replace_editor",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "notebookedit",
  "create_file",
  "delete_file",
  "patch",
  "multiedit",
]);

const EXEC_TOOL_NAMES = new Set([
  "bash",
  "exec",
  "shell",
  "run_command",
  "command",
  "terminal",
  "exec_command",
  "run_shell_command",
  "send_command_input",
  "write_stdin",
]);

const HIGH_VALUE_RESULT_TOOL_NAMES = new Set([
  "exitplanmode",
  "enterplanmode",
  "askuserquestion",
  "ask_user_question",
  "notify_user",
  "agent",
  "task",
  "spawn_agent",
  "invoke_subagent",
  "subagent",
  "delegate",
]);

function isHighValueResultTool(category: ToolCategory, toolName?: string): boolean {
  if (category === "subagent") return true;
  if (!toolName) return false;
  const lower = toolName.trim().toLowerCase();
  const bare = lower.includes(":") ? lower.split(":").pop()! : lower;
  return HIGH_VALUE_RESULT_TOOL_NAMES.has(bare);
}

const SEARCH_TOOL_NAMES = new Set([
  "grep",
  "glob",
  "find",
  "ls",
  "list_dir",
  "find_by_name",
  "grep_search",
  "ripgrep",
  "codebase_search",
  "search_files",
  "semantic_search",
]);

const WEB_TOOL_NAMES = new Set([
  "websearch",
  "webfetch",
  "web_fetch",
  "web_search",
  "google_web_search",
  "search_web",
  "read_url_content",
  "fetch_url",
  "browser",
]);

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "spawn_agent",
  "invoke_subagent",
  "delegate_to_agent",
  "subagent",
  "delegate",
]);

export function classifyToolName(name: string): ToolCategory {
  const lower = name.trim().toLowerCase();
  const bare = lower.includes(":") ? lower.split(":").pop()! : lower;
  if (lower.startsWith("mcp__") || lower.startsWith("mcp_")) return "mcp";
  if (READ_TOOL_NAMES.has(bare)) return "read";
  if (WRITE_TOOL_NAMES.has(bare)) return "write";
  if (EXEC_TOOL_NAMES.has(bare)) return "exec";
  if (SEARCH_TOOL_NAMES.has(bare)) return "search";
  if (WEB_TOOL_NAMES.has(bare)) return "web";
  if (SUBAGENT_TOOL_NAMES.has(bare)) return "subagent";
  if (bare.includes("read") && bare.includes("file")) return "read";
  if (bare.includes("write") || bare.includes("edit") || bare.includes("patch")) return "write";
  if (bare.includes("bash") || bare.includes("shell") || bare.includes("command")) return "exec";
  if (bare.includes("grep") || bare.includes("glob") || bare.includes("search")) return "search";
  return "other";
}

function normalizeRelativeFileTarget(
  rawPath: string,
  repoRoot?: string,
  cwdAbs?: string,
  homeDir = os.homedir(),
): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;
  if (path.isAbsolute(trimmed)) {
    const bases = [repoRoot, cwdAbs].filter((b): b is string => Boolean(b));
    for (const base of bases) {
      const rel = path.relative(base, trimmed);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return rel.split(path.sep).join("/");
      }
    }
  }
  return stripLocalHomePath(trimmed, homeDir);
}

const FILE_PATH_ARG_KEYS = [
  "path",
  "Path",
  "file_path",
  "filePath",
  "TargetFile",
  "target_file",
  "filename",
  "AbsolutePath",
  "DirectoryPath",
];

const COMMAND_ARG_KEYS = [
  "command",
  "CommandLine",
  "cmd",
  "input",
  "script",
];

const QUERY_ARG_KEYS = ["pattern", "query", "Query", "url", "Url"];

function clipTargetOneLine(raw: string, maxChars = 140): string {
  const oneLine = raw.trim().replace(/\s+/g, " ");
  if (oneLine.length <= maxChars) return oneLine;
  const codePoints = Array.from(oneLine);
  return codePoints.length > maxChars
    ? `${codePoints.slice(0, maxChars).join("")}...`
    : oneLine;
}

export function extractToolTarget(
  category: ToolCategory,
  args: Record<string, unknown> | undefined,
  repoRoot?: string,
  cwdAbs?: string,
  homeDir = os.homedir(),
  profile?: RetentionProfile,
  customRedaction?: CustomRedactionRules,
): { target?: string; touchedFile?: string } {
  if (!args) return {};

  const cleanBeforeClip = (raw: string): string =>
    profile ? cleanText(raw, profile, homeDir, customRedaction) : raw;

  for (const k of FILE_PATH_ARG_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) {
      const normalized = normalizeRelativeFileTarget(v, repoRoot, cwdAbs, homeDir);
      const cleaned = cleanBeforeClip(normalized);
      const isFileOp = category === "read" || category === "write";
      return {
        target: cleaned,
        touchedFile: isFileOp ? cleaned : undefined,
      };
    }
  }

  if (category === "exec") {
    for (const k of COMMAND_ARG_KEYS) {
      const v = args[k];
      if (typeof v === "string" && v.trim()) {
        // Always redact BEFORE clipping to 140 chars so secrets crossing the cut boundary never leak partial prefixes
        return {
          target: clipTargetOneLine(cleanBeforeClip(v), 140),
        };
      }
    }
  }

  for (const k of QUERY_ARG_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) {
      return {
        target: clipTargetOneLine(cleanBeforeClip(v), 140),
      };
    }
  }

  return {};
}

const FILE_BODY_ARG_KEYS = new Set([
  "content",
  "Content",
  "file_text",
  "new_string",
  "old_string",
  "new_str",
  "old_str",
  "Replacement",
  "Target",
  "ReplacementContent",
  "TargetContent",
  "CodeContent",
  "patch",
  "diff",
  "edits",
  "Edits",
  "ReplacementChunks",
]);

function summarizeOmittedValue(val: unknown): Record<string, unknown> {
  if (typeof val === "string") {
    return {
      omitted: true,
      bytes: Buffer.byteLength(val, "utf8"),
      lines: countLines(val),
    };
  }
  const serialized = JSON.stringify(val) ?? "";
  return {
    omitted: true,
    bytes: Buffer.byteLength(serialized, "utf8"),
    items: Array.isArray(val) ? val.length : undefined,
  };
}

const SAFE_PLACEHOLDER_VALUES = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "nil",
  "empty",
  "unset",
]);

function isNonSecretPlaceholder(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (/^\[REDACTED/i.test(trimmed)) return true;
  if (SAFE_PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) return true;
  if (
    /^(?:\$\{?[A-Za-z_][A-Za-z0-9_.]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|process\.env\.[A-Za-z_][A-Za-z0-9_]*|os\.environ(?:\.get)?\([^)]*\)|env\.[A-Za-z_][A-Za-z0-9_]*)$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

function normalizeKeyName(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function singularizeKeyHint(normKey: string): string {
  if (normKey.endsWith("ies")) return `${normKey.slice(0, -3)}y`;
  if (normKey.endsWith("s") && !normKey.endsWith("ss")) {
    return normKey.slice(0, -1);
  }
  return normKey;
}

const AWS_SECRET_KEY_RE =
  /(?:^|_)aws_(?:secret_access_key|session_token)$/;
const AUTH_HEADER_KEY_RE = /^(?:proxy_)?authorization$/;
const COOKIE_KEY_RE = /^(?:set_)?cookie$/;
const NON_SECRET_TOKEN_KEY_RE =
  /(?:^|_)(?:page|next|next_page|prev|previous|cursor|continuation|pagination|cancel|cancellation|csrf_meta|max|min|prompt|completion|input|output|total|cached|reasoning)_token$/;
const STRICT_SECRET_KEY_RE =
  /(?:^|_)(?:api_key|api_token|api_secret|secret_key|client_secret|app_secret|signing_secret|webhook_secret|jwt_secret|shared_secret|session_secret|encryption_secret|master_secret|secret|access_key|access_token|auth_token|refresh_token|private_token|bearer_token|github_token|gitlab_token|npm_token|slack_token|bot_token|session_token|id_token|oauth_token|vault_token|personal_access_token|password|passwd|passphrase|private_key|signing_key|encryption_key|master_key|auth_key|service_key|secret_value|access_key_secret)(?:_(?:prod|production|dev|development|stage|staging|test|local|base|primary|secondary|default|main|v?\d+|value|val|raw|str|string|pem|b64|base64|hex))?$/;
const GENERIC_TOKEN_KEY_RE = /(?:^|_)token$/;
const SENSITIVE_CONTAINER_KEYS = new Set([
  "env",
  "envs",
  "environment",
  "header",
  "headers",
  "auth",
  "authentication",
  "credential",
  "credentials",
  "secret",
  "secrets",
]);

function isPlainHttpUrlWithoutCredentials(trimmed: string): boolean {
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return !parsed.username && !parsed.password;
  } catch {
    return !trimmed.includes("@");
  }
}

function cleanKeyedString(
  key: string | undefined,
  val: string,
  profile: RetentionProfile,
  homeDir: string,
  customRedaction?: CustomRedactionRules,
  insideSensitiveContainer = false,
): string {
  const cleaned = cleanText(val, profile, homeDir, customRedaction);
  if (!profile.redact_secrets || !key) return cleaned;

  const normKey = normalizeKeyName(key);
  const trimmed = cleaned.trim();
  if (!normKey || isNonSecretPlaceholder(cleaned)) return cleaned;

  // Handle `"KEY=VALUE"` entries inside `env` / `environment` arrays
  if (
    (normKey === "env" || normKey === "environment" || normKey === "env_var") &&
    !AUTH_HEADER_KEY_RE.test(normKey) &&
    !COOKIE_KEY_RE.test(normKey)
  ) {
    const kvMatch = /^([A-Za-z_][A-Za-z0-9_.-]{1,64})=(.+)$/s.exec(cleaned);
    if (kvMatch) {
      const innerKey = kvMatch[1]!;
      const innerVal = kvMatch[2]!;
      const redactedInner = cleanKeyedString(
        innerKey,
        innerVal,
        profile,
        homeDir,
        customRedaction,
        true,
      );
      if (redactedInner !== innerVal) {
        return `${innerKey}=${redactedInner}`;
      }
    }
  }

  if (AWS_SECRET_KEY_RE.test(normKey) && trimmed.length >= 8) {
    return "[REDACTED_AWS_SECRET]";
  }

  if (AUTH_HEADER_KEY_RE.test(normKey)) {
    if (/^\s*Basic\s+\S+/i.test(cleaned)) {
      return cleaned.replace(
        /^(\s*Basic\s+)(?!\[REDACTED).+$/i,
        "$1[REDACTED_BASIC_AUTH]",
      );
    }
    if (/^\s*Bearer\s+\S+/i.test(cleaned)) {
      return cleaned.replace(
        /^(\s*Bearer\s+)(?!\[REDACTED).+$/i,
        "$1[REDACTED_TOKEN]",
      );
    }
    const schemeMatch = /^(\s*[A-Za-z][A-Za-z0-9_-]{1,24}\s+)(\S{8,})$/.exec(
      cleaned,
    );
    if (schemeMatch) {
      return `${schemeMatch[1]}[REDACTED_TOKEN]`;
    }
    if (trimmed.length >= 8) {
      return "[REDACTED_TOKEN]";
    }
  }

  if (COOKIE_KEY_RE.test(normKey)) {
    if (cleaned.includes("=") || trimmed.length >= 12) {
      return "[REDACTED_COOKIE]";
    }
  }

  if (STRICT_SECRET_KEY_RE.test(normKey)) {
    if (!isPlainHttpUrlWithoutCredentials(trimmed) && trimmed.length >= 4) {
      return "[REDACTED]";
    }
  }

  if (
    GENERIC_TOKEN_KEY_RE.test(normKey) &&
    !NON_SECRET_TOKEN_KEY_RE.test(normKey) &&
    !isPlainHttpUrlWithoutCredentials(trimmed)
  ) {
    if (
      (insideSensitiveContainer && trimmed.length >= 6) ||
      (trimmed.length >= 12 && !/\s/.test(trimmed))
    ) {
      return "[REDACTED]";
    }
  }

  // Guarantee parity with line-based auditVault: if the JSON-encoded key:value pair
  // would still trigger a high-confidence secret rule, redact the value.
  const pairJson = `${JSON.stringify(key)}:${JSON.stringify(cleaned)}`;
  if (scanSecrets(pairJson, customRedaction).some((m) => m.severity === "high")) {
    return "[REDACTED]";
  }

  return cleaned;
}

function cleanNestedJsonValue(
  val: unknown,
  profile: RetentionProfile,
  homeDir: string,
  customRedaction?: CustomRedactionRules,
  keyHint?: string,
  insideSensitiveContainer = false,
): unknown {
  if (typeof val === "string") {
    return cleanKeyedString(
      keyHint,
      val,
      profile,
      homeDir,
      customRedaction,
      insideSensitiveContainer,
    );
  }
  if (Array.isArray(val)) {
    const normContainer = keyHint ? normalizeKeyName(keyHint) : "";
    const nextContainer =
      insideSensitiveContainer || SENSITIVE_CONTAINER_KEYS.has(normContainer);
    const itemKeyHint = normContainer
      ? singularizeKeyHint(normContainer)
      : undefined;
    return val.map((item) =>
      cleanNestedJsonValue(
        item,
        profile,
        homeDir,
        customRedaction,
        itemKeyHint,
        nextContainer,
      ),
    );
  }
  if (val && typeof val === "object") {
    const record = val as Record<string, unknown>;
    const entries = Object.entries(record);
    const normContainer = keyHint ? normalizeKeyName(keyHint) : "";
    const nextContainer =
      insideSensitiveContainer || SENSITIVE_CONTAINER_KEYS.has(normContainer);

    // Handle structured `{ name/key: "API_KEY", value: "..." }` entries
    const namedKey =
      typeof record.name === "string"
        ? record.name
        : typeof record.key === "string"
          ? record.key
          : undefined;
    const isKeyValuePairObj =
      Boolean(namedKey) &&
      (typeof record.value === "string" || typeof record.value === "number") &&
      entries.length <= 4;

    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      const effectiveKey = isKeyValuePairObj && k === "value" ? namedKey! : k;
      out[k] = cleanNestedJsonValue(
        v,
        profile,
        homeDir,
        customRedaction,
        effectiveKey,
        nextContainer,
      );
    }
    return out;
  }
  if (
    profile.redact_secrets &&
    keyHint &&
    typeof val === "number" &&
    Number.isFinite(val)
  ) {
    const normKey = normalizeKeyName(keyHint);
    const strVal = String(val);
    if (
      (STRICT_SECRET_KEY_RE.test(normKey) && strVal.length >= 6) ||
      scanSecrets(
        `${JSON.stringify(keyHint)}:${JSON.stringify(val)}`,
        customRedaction,
      ).some((m) => m.severity === "high")
    ) {
      return "[REDACTED]";
    }
  }
  return val;
}

export function sanitizeToolArgs(
  category: ToolCategory,
  args: Record<string, unknown> | undefined,
  profile: RetentionProfile,
  homeDir = os.homedir(),
  customRedaction?: CustomRedactionRules,
): Record<string, unknown> | undefined {
  if (!args || profile.strip_tool_args) return undefined;

  const inlineWriteLimit = profile.max_inline_write_body_bytes ?? 1_536;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (
      profile.strip_file_body_in_args &&
      category === "write" &&
      FILE_BODY_ARG_KEYS.has(k)
    ) {
      if (inlineWriteLimit > 0 && v !== undefined) {
        const cleanedVal = cleanNestedJsonValue(
          v,
          profile,
          homeDir,
          customRedaction,
          k,
        );
        const bytes =
          typeof cleanedVal === "string"
            ? Buffer.byteLength(cleanedVal, "utf8")
            : Buffer.byteLength(JSON.stringify(cleanedVal) ?? "", "utf8");
        if (bytes <= inlineWriteLimit) {
          out[k] = cleanedVal;
          continue;
        }
      }
      out[k] = summarizeOmittedValue(v);
      continue;
    }

    if (typeof v === "string") {
      // Always redact (with key context) BEFORE applying byte-length truncation
      const cleaned = cleanKeyedString(k, v, profile, homeDir, customRedaction);
      const bytes = Buffer.byteLength(cleaned, "utf8");
      if (bytes > profile.max_tool_arg_value_bytes) {
        if (profile.max_tool_arg_value_bytes <= 0) {
          out[k] = { omitted: true, bytes };
        } else {
          out[k] = truncateHead(cleaned, profile.max_tool_arg_value_bytes).text;
        }
      } else {
        out[k] = cleaned;
      }
    } else if (v !== undefined) {
      // Always redact nested objects/arrays (with key context) BEFORE omitting oversized values
      const cleanedVal = cleanNestedJsonValue(
        v,
        profile,
        homeDir,
        customRedaction,
        k,
      );
      const serialized = JSON.stringify(cleanedVal);
      if (serialized && Buffer.byteLength(serialized, "utf8") > profile.max_tool_arg_value_bytes * 2) {
        out[k] = summarizeOmittedValue(cleanedVal);
      } else {
        out[k] = cleanedVal;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const TITLE_NOISE_TAG_BLOCKS = [
  /<(?:ide_opened_file|ide_selection|system-reminder|system_instruction|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|environment_context|recommended_plugins)>[\s\S]*?<\/(?:ide_opened_file|ide_selection|system-reminder|system_instruction|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|environment_context|recommended_plugins)>/gi,
  /<\/?(?:user_query|USER_REQUEST|task|prompt|instructions?)>/gi,
];

/**
 * Normalize a raw explicit or first-prompt title by stripping IDE XML wrappers,
 * markdown heading hashes/quotes, and noisy boilerplate lines.
 */
export function cleanSessionTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let text = raw;
  for (const re of TITLE_NOISE_TAG_BLOCKS) {
    text = text.replace(re, "\n");
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) =>
      l
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s*/, "")
        .replace(/^[-*]\s+/, "")
        .trim(),
    )
    .filter(Boolean);

  if (lines.length === 0) return undefined;
  // Prefer the first non-fence, non-stack-frame line when possible
  const meaningful =
    lines.find(
      (l) =>
        !l.startsWith("```") &&
        !/^at\s+\S+\s+\(/.test(l) &&
        !/^[-=_]{3,}$/.test(l),
    ) ?? lines[0]!;
  const collapsed = meaningful.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > 100 ? `${collapsed.slice(0, 100)}…` : collapsed;
}

export function deriveTitle(
  explicitTitle: string | undefined,
  events: CanonicalEvent[],
): string | undefined {
  const cleanedExplicit = cleanSessionTitle(explicitTitle);
  if (cleanedExplicit) return cleanedExplicit;
  const firstUser = events.find(
    (e): e is Extract<CanonicalEvent, { type: "user" }> =>
      e.type === "user" && e.text.trim().length > 0,
  );
  return cleanSessionTitle(firstUser?.text);
}

export interface SanitizeContext {
  device: string;
  project_id: string;
  cwd_rel?: string;
  repo_root?: string;
  git_branch?: string;
  git_commit?: string;
  homeDir?: string;
  customRedaction?: CustomRedactionRules;
  isLocalNativeId?: boolean;
  resolvedLineage?: SessionMeta["lineage"];
  /** Optional map from child native_id -> { id, relPath } for populating subagent_ref */
  childSessionResolver?: (childNativeId: string) =>
    | { child_id: string; child_path: string; role?: string; summary?: string }
    | undefined;
}

export function sanitizeSession(
  raw: RawExtractedSession,
  ctx: SanitizeContext,
  profile: RetentionProfile = BUILTIN_PROFILES.default!,
): CanonicalSession | null {
  const homeDir = ctx.homeDir ?? os.homedir();
  const customRedaction = ctx.customRedaction;
  const allowedTypes = new Set<EventType>(profile.include_types);
  const omitCategories = new Set<ToolCategory>(profile.tool_result_categories_omit);

  const canonicalId = computeSessionId(
    raw.agent,
    raw.native_id,
    ctx.isLocalNativeId
      ? { device: ctx.device, createdAt: raw.created_at }
      : undefined,
  );

  // Track tool_call metadata so matching tool_result inherits category & target
  const callInfoById = new Map<
    string,
    { name: string; category: ToolCategory; target?: string }
  >();
  // Per-native-event-id sub-index counter & content-anchored occurrence counter so
  // inserting/dropping an earlier event never shifts subsequent eids.
  const nativeEventSubCounts = new Map<string, number>();
  const noIdOccurrenceCounts = new Map<string, number>();

  const touchedFiles = new Set<string>();
  const events: CanonicalEvent[] = [];

  let seq = 0;
  let turns = 0;
  let toolCalls = 0;
  let subagents = 0;
  let firstTs = raw.created_at;
  let lastTs = raw.updated_at;

  for (let idx = 0; idx < raw.events.length; idx++) {
    const ev = raw.events[idx]!;
    if (ev.ts) {
      if (!firstTs || ev.ts < firstTs) firstTs = ev.ts;
      if (!lastTs || ev.ts > lastTs) lastTs = ev.ts;
    }

    if (!allowedTypes.has(ev.type)) continue;
    if (ev.type === "thinking" && !profile.keep_thinking) continue;

    const baseFields = (textHint?: string) => {
      seq += 1;
      let subIndex: number | undefined;
      let occurrence: number | undefined;
      if (ev.native_event_id) {
        const subKey = `${ev.native_event_id}\0${ev.type}`;
        subIndex = nativeEventSubCounts.get(subKey) ?? 0;
        nativeEventSubCounts.set(subKey, subIndex + 1);
      } else {
        const occKey = `${ev.type}\0${ev.ts ?? ""}\0${(textHint ?? "").slice(0, 200)}`;
        occurrence = noIdOccurrenceCounts.get(occKey) ?? 0;
        noIdOccurrenceCounts.set(occKey, occurrence + 1);
      }
      const eid = computeEventId({
        nativeId: raw.native_id,
        nativeEventId: ev.native_event_id,
        subIndex,
        occurrence,
        seq,
        ts: ev.ts,
        type: ev.type,
        textHint,
      });
      return {
        eid,
        seq,
        ...(ev.ts ? { ts: ev.ts } : {}),
        ...(ev.parent_eid ? { parent_eid: ev.parent_eid } : {}),
        ...(ev.branch ? { branch: ev.branch } : {}),
      };
    };

    switch (ev.type) {
      case "user": {
        const text = cleanText(ev.text, profile, homeDir, customRedaction).trim();
        const cleanAttachments =
          ev.attachments && ev.attachments.length > 0
            ? ev.attachments.map((att) => ({
                ...att,
                ...(att.name
                  ? { name: cleanText(att.name, profile, homeDir, customRedaction) }
                  : {}),
                ...(att.path
                  ? {
                      path: cleanText(
                        normalizeRelativeFileTarget(
                          att.path,
                          ctx.repo_root,
                          raw.cwd_abs,
                          homeDir,
                        ),
                        profile,
                        homeDir,
                        customRedaction,
                      ),
                    }
                  : {}),
              }))
            : undefined;
        if (!text && !cleanAttachments) continue;
        turns += 1;
        events.push({
          ...baseFields(text),
          type: "user",
          text,
          ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
        });
        break;
      }

      case "thinking": {
        const cleaned = cleanText(ev.text, profile, homeDir, customRedaction).trim();
        if (!cleaned && !ev.redacted) continue;
        const { text } =
          profile.max_thinking_bytes > 0
            ? truncateHead(cleaned, profile.max_thinking_bytes)
            : { text: cleaned };
        events.push({
          ...baseFields(text),
          type: "thinking",
          text,
          ...(ev.model ? { model: ev.model } : {}),
          ...(ev.redacted ? { redacted: true } : {}),
        });
        break;
      }

      case "assistant": {
        const text = cleanText(ev.text, profile, homeDir, customRedaction).trim();
        if (!text) continue;
        events.push({
          ...baseFields(text),
          type: "assistant",
          text,
          ...(ev.model ? { model: ev.model } : {}),
        });
        break;
      }

      case "tool_call": {
        const category = ev.category ?? classifyToolName(ev.name);
        const extracted = extractToolTarget(
          category,
          ev.args,
          ctx.repo_root,
          raw.cwd_abs,
          homeDir,
          profile,
          customRedaction,
        );
        const target = ev.target
          ? cleanText(ev.target, profile, homeDir, customRedaction)
          : extracted.target;
        if (extracted.touchedFile) {
          touchedFiles.add(extracted.touchedFile);
        }
        callInfoById.set(ev.call_id, { name: ev.name, category, target });

        const cleanArgs = sanitizeToolArgs(
          category,
          ev.args,
          profile,
          homeDir,
          customRedaction,
        );
        toolCalls += 1;
        events.push({
          ...baseFields(`${ev.name}:${ev.call_id}:${target ?? ""}`),
          type: "tool_call",
          call_id: ev.call_id,
          name: ev.name,
          category,
          ...(target ? { target } : {}),
          ...(cleanArgs ? { args: cleanArgs } : {}),
        });
        break;
      }

      case "tool_result": {
        const callInfo = callInfoById.get(ev.call_id);
        const category =
          callInfo?.category ??
          (ev.tool_name ? classifyToolName(ev.tool_name) : "other");

        if (profile.only_error_tool_results && ev.ok) continue;

        const rawText = ev.text
          ? cleanText(ev.text, profile, homeDir, customRedaction)
          : "";
        const originalBytes = Buffer.byteLength(rawText, "utf8");
        const originalLines = countLines(rawText);

        // Contract rule: omit raw large file contents for configured categories (default: ["read"]) when ok
        if (ev.ok && omitCategories.has(category)) {
          events.push({
            ...baseFields(`${ev.call_id}:omitted`),
            type: "tool_result",
            call_id: ev.call_id,
            ok: true,
            ...(originalBytes > 0
              ? {
                  truncated: {
                    original_bytes: originalBytes,
                    original_lines: originalLines,
                    strategy: "omitted",
                  },
                }
              : {}),
          });
          break;
        }

        const toolName = callInfo?.name ?? ev.tool_name;
        const highValLimit = profile.max_high_value_tool_result_bytes ?? 8_192;
        const okLimit =
          profile.max_tool_result_bytes.ok > 0 &&
          isHighValueResultTool(category, toolName)
            ? Math.max(profile.max_tool_result_bytes.ok, highValLimit)
            : profile.max_tool_result_bytes.ok;
        const limit = ev.ok
          ? okLimit
          : profile.max_tool_result_bytes.error;
        const { text, truncated } = truncateHeadTail(rawText, limit);
        events.push({
          ...baseFields(`${ev.call_id}:${text}`),
          type: "tool_result",
          call_id: ev.call_id,
          ok: ev.ok,
          ...(text ? { text } : {}),
          ...(truncated ? { truncated } : {}),
        });
        break;
      }

      case "subagent_ref": {
        const resolved = ctx.childSessionResolver?.(ev.child_native_id);
        const childId =
          ev.child_id ??
          resolved?.child_id ??
          computeSessionId(raw.agent, ev.child_native_id);
        const childPath = ev.child_path ?? resolved?.child_path ?? `./${childId}.jsonl`;
        subagents += 1;
        events.push({
          ...baseFields(childId),
          type: "subagent_ref",
          ...(ev.call_id ? { call_id: ev.call_id } : {}),
          child_id: childId,
          child_path: childPath,
          ...(ev.role ?? resolved?.role ? { role: ev.role ?? resolved?.role } : {}),
          ...(ev.prompt_brief
            ? {
                prompt_brief: cleanText(
                  ev.prompt_brief,
                  profile,
                  homeDir,
                  customRedaction,
                ).slice(0, 300),
              }
            : {}),
          ...(ev.summary ?? resolved?.summary
            ? {
                summary: cleanText(
                  (ev.summary ?? resolved?.summary)!,
                  profile,
                  homeDir,
                  customRedaction,
                ).slice(0, 600),
              }
            : {}),
          ...(ev.status ? { status: ev.status } : {}),
        });
        break;
      }

      case "checkpoint": {
        const checkpointLimit = profile.max_checkpoint_bytes ?? 24_576;
        const cleaned = ev.text
          ? cleanText(ev.text, profile, homeDir, customRedaction)
          : undefined;
        const text =
          cleaned && checkpointLimit > 0
            ? truncateHead(cleaned, checkpointLimit).text
            : cleaned;
        const cleanedData = ev.data
          ? (cleanNestedJsonValue(
              ev.data,
              profile,
              homeDir,
              customRedaction,
            ) as Record<string, unknown>)
          : undefined;
        events.push({
          ...baseFields(`${ev.kind}:${text ?? ""}`),
          type: "checkpoint",
          kind: ev.kind,
          ...(text ? { text } : {}),
          ...(cleanedData ? { data: cleanedData } : {}),
        });
        break;
      }
    }
  }

  // Skip empty shells (e.g. single-line error turn_ended in Cursor)
  const hasDialogue = events.some(
    (e) => e.type === "user" || e.type === "assistant",
  );
  if (profile.skip_empty_sessions && !hasDialogue) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const createdAt = firstTs ?? nowIso;
  const updatedAt = lastTs ?? createdAt;

  const title = deriveTitle(
    raw.title ? cleanText(raw.title, profile, homeDir, customRedaction) : undefined,
    events,
  );
  const summary = raw.summary
    ? cleanText(raw.summary, profile, homeDir, customRedaction).slice(0, 600)
    : undefined;

  const filesTouchedArr = Array.from(touchedFiles).sort().slice(0, 200);

  const meta: SessionMeta = {
    v: CONTRACT_VERSION,
    type: "meta",
    id: canonicalId,
    native_id: raw.native_id,
    agent: raw.agent,
    ...(raw.agent_version ? { agent_version: raw.agent_version } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    device: ctx.device,
    project_id: ctx.project_id,
    ...(ctx.cwd_rel ? { cwd_rel: ctx.cwd_rel } : {}),
    ...(raw.git_branch ?? ctx.git_branch
      ? { git_branch: raw.git_branch ?? ctx.git_branch }
      : {}),
    ...(raw.git_commit ?? ctx.git_commit
      ? { git_commit: raw.git_commit ?? ctx.git_commit }
      : {}),
    ...(ctx.resolvedLineage ? { lineage: ctx.resolvedLineage } : {}),
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(filesTouchedArr.length > 0 ? { files_touched: filesTouchedArr } : {}),
    stats: {
      events: events.length,
      turns,
      tool_calls: toolCalls,
      subagents,
      ...(raw.tokens_in !== undefined ? { tokens_in: raw.tokens_in } : {}),
      ...(raw.tokens_out !== undefined ? { tokens_out: raw.tokens_out } : {}),
    },
    profile: profile.name,
    created_at: createdAt,
    updated_at: updatedAt,
  };

  return { meta, events };
}

/**
 * Project an already-sanitized CanonicalSession through a slimmer RetentionProfile
 * (e.g. `slim`, `dialogue`, or custom profile) for on-demand show/export.
 */
export function projectSession(
  session: CanonicalSession,
  profile: RetentionProfile,
): CanonicalSession {
  const allowed = new Set<EventType>(profile.include_types);
  const omitCats = new Set<ToolCategory>(profile.tool_result_categories_omit);
  const callInfoById = new Map<string, { cat: ToolCategory; name: string }>();

  const out: CanonicalEvent[] = [];
  let seq = 0;
  let turns = 0;
  let toolCalls = 0;
  let subagents = 0;

  for (const ev of session.events) {
    if (!allowed.has(ev.type)) continue;
    if (ev.type === "thinking" && !profile.keep_thinking) continue;

    if (ev.type === "tool_call") {
      const cat = ev.category ?? classifyToolName(ev.name);
      callInfoById.set(ev.call_id, { cat, name: ev.name });
      seq += 1;
      toolCalls += 1;
      out.push({
        ...ev,
        seq,
        args: profile.strip_tool_args
          ? undefined
          : sanitizeToolArgs(cat, ev.args, profile),
      });
      continue;
    }

    if (ev.type === "tool_result") {
      if (profile.only_error_tool_results && ev.ok) continue;
      const info = callInfoById.get(ev.call_id);
      const cat = info?.cat ?? "other";
      seq += 1;
      if (ev.ok && omitCats.has(cat)) {
        out.push({
          eid: ev.eid,
          seq,
          ...(ev.ts ? { ts: ev.ts } : {}),
          type: "tool_result",
          call_id: ev.call_id,
          ok: true,
          ...(ev.truncated ? { truncated: ev.truncated } : {}),
        });
      } else {
        const highValLimit = profile.max_high_value_tool_result_bytes ?? 8_192;
        const okLimit =
          profile.max_tool_result_bytes.ok > 0 &&
          isHighValueResultTool(cat, info?.name)
            ? Math.max(profile.max_tool_result_bytes.ok, highValLimit)
            : profile.max_tool_result_bytes.ok;
        const limit = ev.ok
          ? okLimit
          : profile.max_tool_result_bytes.error;
        const { text, truncated } = ev.text
          ? truncateHeadTail(ev.text, limit)
          : { text: undefined, truncated: ev.truncated };
        out.push({
          ...ev,
          seq,
          text: text || undefined,
          truncated: truncated ?? ev.truncated,
        });
      }
      continue;
    }

    if (ev.type === "checkpoint") {
      const checkpointLimit = profile.max_checkpoint_bytes ?? 24_576;
      const text =
        ev.text && checkpointLimit > 0
          ? truncateHead(ev.text, checkpointLimit).text
          : ev.text;
      seq += 1;
      out.push({ ...ev, seq, ...(text ? { text } : {}) });
      continue;
    }

    seq += 1;
    if (ev.type === "user") turns += 1;
    if (ev.type === "subagent_ref") subagents += 1;
    out.push({ ...ev, seq });
  }

  return {
    meta: {
      ...session.meta,
      profile: profile.name,
      stats: {
        ...session.meta.stats,
        events: out.length,
        turns,
        tool_calls: toolCalls,
        subagents,
      },
    },
    events: out,
  };
}

/**
 * Re-apply a RetentionProfile's redaction and home-path stripping rules to an
 * already-canonical event (e.g. a preserved foreign-device event during re-collect).
 * Returns `null` if the event is excluded by the target profile.
 */
export function reCleanCanonicalEvent(
  ev: CanonicalEvent,
  profile: RetentionProfile,
  homeDir = os.homedir(),
  customRedaction?: CustomRedactionRules,
): CanonicalEvent | null {
  const allowed = new Set<EventType>(profile.include_types);
  if (!allowed.has(ev.type)) return null;
  if (ev.type === "thinking" && !profile.keep_thinking) return null;

  switch (ev.type) {
    case "user": {
      const text = cleanText(ev.text, profile, homeDir, customRedaction).trim();
      const attachments = ev.attachments?.map((att) => ({
        ...att,
        ...(att.name
          ? { name: cleanText(att.name, profile, homeDir, customRedaction) }
          : {}),
        ...(att.path
          ? { path: cleanText(att.path, profile, homeDir, customRedaction) }
          : {}),
      }));
      if (!text && (!attachments || attachments.length === 0)) return null;
      return {
        ...ev,
        text,
        ...(attachments ? { attachments } : {}),
      };
    }

    case "thinking": {
      const cleaned = cleanText(ev.text, profile, homeDir, customRedaction).trim();
      if (!cleaned && !ev.redacted) return null;
      const text =
        profile.max_thinking_bytes > 0
          ? truncateHead(cleaned, profile.max_thinking_bytes).text
          : cleaned;
      return { ...ev, text };
    }

    case "assistant": {
      const text = cleanText(ev.text, profile, homeDir, customRedaction).trim();
      if (!text) return null;
      return { ...ev, text };
    }

    case "tool_call": {
      const category = ev.category ?? classifyToolName(ev.name);
      const target = ev.target
        ? cleanText(ev.target, profile, homeDir, customRedaction)
        : undefined;
      const args = sanitizeToolArgs(
        category,
        ev.args,
        profile,
        homeDir,
        customRedaction,
      );
      const next: CanonicalEvent = {
        eid: ev.eid,
        seq: ev.seq,
        ...(ev.ts ? { ts: ev.ts } : {}),
        ...(ev.parent_eid ? { parent_eid: ev.parent_eid } : {}),
        ...(ev.branch ? { branch: ev.branch } : {}),
        type: "tool_call",
        call_id: ev.call_id,
        name: ev.name,
        category,
        ...(target ? { target } : {}),
        ...(args ? { args } : {}),
      };
      return next;
    }

    case "tool_result": {
      if (profile.only_error_tool_results && ev.ok) return null;
      const text = ev.text
        ? cleanText(ev.text, profile, homeDir, customRedaction)
        : undefined;
      const next: CanonicalEvent = {
        eid: ev.eid,
        seq: ev.seq,
        ...(ev.ts ? { ts: ev.ts } : {}),
        ...(ev.parent_eid ? { parent_eid: ev.parent_eid } : {}),
        ...(ev.branch ? { branch: ev.branch } : {}),
        type: "tool_result",
        call_id: ev.call_id,
        ok: ev.ok,
        ...(text ? { text } : {}),
        ...(ev.truncated ? { truncated: ev.truncated } : {}),
        ...(ev.blob_ref ? { blob_ref: ev.blob_ref } : {}),
      };
      return next;
    }

    case "subagent_ref": {
      return {
        ...ev,
        ...(ev.prompt_brief
          ? {
              prompt_brief: cleanText(
                ev.prompt_brief,
                profile,
                homeDir,
                customRedaction,
              ).slice(0, 300),
            }
          : {}),
        ...(ev.summary
          ? {
              summary: cleanText(
                ev.summary,
                profile,
                homeDir,
                customRedaction,
              ).slice(0, 600),
            }
          : {}),
      };
    }

    case "checkpoint": {
      const checkpointLimit = profile.max_checkpoint_bytes ?? 24_576;
      const cleaned = ev.text
        ? cleanText(ev.text, profile, homeDir, customRedaction)
        : undefined;
      const text =
        cleaned && checkpointLimit > 0
          ? truncateHead(cleaned, checkpointLimit).text
          : cleaned;
      const data = ev.data
        ? (cleanNestedJsonValue(
            ev.data,
            profile,
            homeDir,
            customRedaction,
          ) as Record<string, unknown>)
        : undefined;
      return {
        eid: ev.eid,
        seq: ev.seq,
        ...(ev.ts ? { ts: ev.ts } : {}),
        ...(ev.parent_eid ? { parent_eid: ev.parent_eid } : {}),
        ...(ev.branch ? { branch: ev.branch } : {}),
        type: "checkpoint",
        kind: ev.kind,
        ...(text ? { text } : {}),
        ...(data ? { data } : {}),
      };
    }
  }
}
