import type { SessionAdapter } from "@xzctx/contract";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { GeminiCliAdapter } from "./gemini-cli.js";
import { OpenCodeAdapter } from "./opencode.js";
import { PiAdapter } from "./pi.js";
import { XzcodeAdapter } from "./xzcode.js";

export * from "./utils.js";
export * from "./pi-family.js";
export { XzcodeAdapter } from "./xzcode.js";
export { PiAdapter } from "./pi.js";
export { ClaudeCodeAdapter } from "./claude-code.js";
export { CodexAdapter } from "./codex.js";
export { AntigravityAdapter } from "./antigravity.js";
export { CursorAdapter, parseCursorEmbeddedTimestamp } from "./cursor.js";
export { OpenCodeAdapter } from "./opencode.js";
export { GeminiCliAdapter } from "./gemini-cli.js";

export function createDefaultAdapters(): SessionAdapter[] {
  return [
    new XzcodeAdapter(),
    new PiAdapter(),
    new ClaudeCodeAdapter(),
    new CodexAdapter(),
    new AntigravityAdapter(),
    new CursorAdapter(),
    new OpenCodeAdapter(),
    new GeminiCliAdapter(),
  ];
}

export function getAdaptersByFilter(agentFilter?: string): SessionAdapter[] {
  const all = createDefaultAdapters();
  if (!agentFilter) return all;
  const targets = new Set(
    agentFilter
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const matched = all.filter((a) => targets.has(a.agent));
  if (matched.length === 0) {
    throw new Error(
      `Unknown agent(s): "${agentFilter}". Available: ${all.map((a) => a.agent).join(", ")}`,
    );
  }
  return matched;
}
