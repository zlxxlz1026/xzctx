export interface AgentMeta {
  id: string;
  label: string;
  shortTag: string;
  colorVar: string;
  pillBgVar: string;
}

const AGENT_REGISTRY: Record<string, AgentMeta> = {
  codex: {
    id: "codex",
    label: "Codex",
    shortTag: "CDX",
    colorVar: "var(--agent-codex)",
    pillBgVar: "var(--agent-codex-bg)",
  },
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    shortTag: "CC",
    colorVar: "var(--agent-claude-code)",
    pillBgVar: "var(--agent-claude-code-bg)",
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    shortTag: "CUR",
    colorVar: "var(--agent-cursor)",
    pillBgVar: "var(--agent-cursor-bg)",
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    shortTag: "AG",
    colorVar: "var(--agent-antigravity)",
    pillBgVar: "var(--agent-antigravity-bg)",
  },
  pi: {
    id: "pi",
    label: "Pi",
    shortTag: "PI",
    colorVar: "var(--agent-pi)",
    pillBgVar: "var(--agent-pi-bg)",
  },
  xzcode: {
    id: "xzcode",
    label: "xzcode",
    shortTag: "XZ",
    colorVar: "var(--agent-xzcode)",
    pillBgVar: "var(--agent-xzcode-bg)",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    shortTag: "OC",
    colorVar: "var(--agent-opencode)",
    pillBgVar: "var(--agent-opencode-bg)",
  },
  "gemini-cli": {
    id: "gemini-cli",
    label: "Gemini CLI",
    shortTag: "GEM",
    colorVar: "var(--agent-gemini-cli)",
    pillBgVar: "var(--agent-gemini-cli-bg)",
  },
};

export const KNOWN_AGENT_ORDER = [
  "codex",
  "claude-code",
  "cursor",
  "antigravity",
  "opencode",
  "gemini-cli",
  "pi",
  "xzcode",
] as const;

export function getAgentMeta(agentId: string): AgentMeta {
  const key = agentId.toLowerCase();
  const known = AGENT_REGISTRY[key];
  if (known) return known;
  return {
    id: agentId,
    label: agentId,
    shortTag: agentId.slice(0, 3).toUpperCase(),
    colorVar: "var(--agent-fallback)",
    pillBgVar: "var(--agent-fallback-bg)",
  };
}
