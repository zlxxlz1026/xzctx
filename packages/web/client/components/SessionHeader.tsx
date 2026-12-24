import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  FileCode2,
  Loader2,
  Moon,
  PanelLeft,
  PanelRight,
  Scissors,
  Star,
  Sun,
  Trash2,
} from "lucide-react";
import type { SessionDetailResponse } from "../lib/types";
import type { ThemeMode } from "../hooks/useTheme";
import { getAgentMeta } from "../lib/agents";
import { formatSessionTitle } from "../lib/format";
import { getSessionExportUrl } from "../lib/api";

const PROFILE_TOOLTIPS: Record<string, string> = {
  default: "Full record — all 7 event types, thinking, tool calls & results",
  slim: "Compact — hides thinking, strips tool args, keeps error results only",
  dialogue: "Clean conversation — user prompts, assistant replies & subagent refs",
};

export interface SessionHeaderProps {
  session: SessionDetailResponse | null;
  profile: string;
  availableProfiles: string[];
  profileLoading: boolean;
  sidebarCollapsed: boolean;
  inspectorOpen: boolean;
  theme: ThemeMode;
  copiedPath: boolean;
  copiedMarkdown: boolean;
  copyingMarkdown: boolean;
  selectionMode: boolean;
  selectedTurnCount: number;
  onToggleSidebar: () => void;
  onProfileChange: (profile: string) => void;
  onToggleStar: () => void;
  onToggleSelectionMode: () => void;
  onRequestDelete: () => void;
  onCopyPath: () => void;
  onCopyMarkdown: () => void;
  onToggleInspector: () => void;
  onToggleTheme: () => void;
}

export const SessionHeader: React.FC<SessionHeaderProps> = ({
  session,
  profile,
  availableProfiles,
  profileLoading,
  sidebarCollapsed,
  inspectorOpen,
  theme,
  copiedPath,
  copiedMarkdown,
  copyingMarkdown,
  selectionMode,
  selectedTurnCount,
  onToggleSidebar,
  onProfileChange,
  onToggleStar,
  onToggleSelectionMode,
  onRequestDelete,
  onCopyPath,
  onCopyMarkdown,
  onToggleInspector,
  onToggleTheme,
}) => {
  const [downloadOpen, setDownloadOpen] = useState(false);
  const downloadRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!downloadOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (
        downloadRef.current &&
        e.target instanceof Node &&
        !downloadRef.current.contains(e.target)
      ) {
        setDownloadOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setDownloadOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [downloadOpen]);

  const profiles =
    availableProfiles.length > 0
      ? availableProfiles
      : ["default", "slim", "dialogue"];

  const agentMeta = session ? getAgentMeta(session.meta.agent) : null;
  const title = session ? formatSessionTitle(session.meta) : "";

  return (
    <header className="session-header">
      <div className="session-header-left">
        <button
          type="button"
          className="icon-btn"
          onClick={onToggleSidebar}
          title={sidebarCollapsed ? "Show sidebar ([)" : "Hide sidebar ([)"}
          aria-label="Toggle sidebar"
        >
          <PanelLeft size={16} />
        </button>

        {session && agentMeta && (
          <>
            <span
              className="agent-pill"
              style={{
                background: agentMeta.pillBgVar,
                color: agentMeta.colorVar,
              }}
            >
              <span
                className="agent-dot"
                style={{
                  backgroundColor: agentMeta.colorVar,
                  width: 6,
                  height: 6,
                }}
              />
              <span>{agentMeta.label}</span>
            </span>

            <span className="session-header-title" title={title}>
              {title}
            </span>
          </>
        )}
      </div>

      <div className="session-header-right">
        {session && (
          <>
            {/* Retention Profile Segmented Switcher */}
            <div
              className="profile-switcher"
              role="group"
              aria-label="Retention profile"
            >
              {profiles.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={
                    profile === p ? "profile-seg-btn active" : "profile-seg-btn"
                  }
                  onClick={() => onProfileChange(p)}
                  title={PROFILE_TOOLTIPS[p] ?? `View with profile "${p}"`}
                >
                  {p}
                </button>
              ))}
              {profileLoading && (
                <Loader2
                  size={13}
                  className="spin"
                  style={{ margin: "0 5px", color: "var(--ink-muted)" }}
                />
              )}
            </div>

            {/* Star / Pin Toggle (shortcut: s) */}
            <button
              type="button"
              className={
                session.starred
                  ? "icon-btn icon-btn-bordered star-btn starred"
                  : "icon-btn icon-btn-bordered star-btn"
              }
              onClick={onToggleStar}
              title={
                session.starred
                  ? "Remove star from session (s)"
                  : "Star session to pin in sidebar (s)"
              }
              aria-label={session.starred ? "Unstar session" : "Star session"}
              aria-pressed={session.starred}
            >
              <Star
                size={14}
                fill={session.starred ? "currentColor" : "none"}
              />
            </button>

            {/* Select Conversation Segments for Handoff / Export (shortcut: v) */}
            <button
              type="button"
              className={
                selectionMode
                  ? "icon-btn icon-btn-bordered select-mode-btn active"
                  : "icon-btn icon-btn-bordered select-mode-btn"
              }
              onClick={onToggleSelectionMode}
              aria-pressed={selectionMode}
              title={
                selectionMode
                  ? "Exit segment selection mode (Esc)"
                  : "Select specific turns/segments to copy or save handoff (v)"
              }
            >
              <Scissors size={14} />
              <span className="copy-md-label">
                {selectionMode
                  ? selectedTurnCount > 0
                    ? `Selected (${selectedTurnCount})`
                    : "Selecting"
                  : "Select"}
              </span>
            </button>

            {/* Copy Absolute JSONL Path (for handing context directly to another Agent) */}
            <button
              type="button"
              className={
                copiedPath
                  ? "icon-btn icon-btn-bordered copy-success"
                  : "icon-btn icon-btn-bordered"
              }
              onClick={onCopyPath}
              title={`Copy absolute JSONL path (y)\n${session.abs_path}`}
            >
              {copiedPath ? <Check size={14} /> : <FileCode2 size={14} />}
              <span className="copy-md-label">
                {copiedPath ? "Copied" : "Copy Path"}
              </span>
            </button>

            {/* Copy Markdown */}
            <button
              type="button"
              className={
                copiedMarkdown
                  ? "icon-btn icon-btn-bordered copy-success copy-md-header-btn"
                  : "icon-btn icon-btn-bordered copy-md-header-btn"
              }
              onClick={onCopyMarkdown}
              disabled={copyingMarkdown}
              title="Copy session as Markdown (⌘⇧C)"
            >
              {copiedMarkdown ? <Check size={14} /> : <Copy size={14} />}
              <span className="copy-md-label copy-md-only-label">
                {copiedMarkdown ? "Copied" : "Copy MD"}
              </span>
            </button>

            {/* Download Dropdown */}
            <div className="dropdown-anchor" ref={downloadRef}>
              <button
                type="button"
                className={
                  downloadOpen
                    ? "icon-btn active"
                    : "icon-btn"
                }
                onClick={() => setDownloadOpen((v) => !v)}
                title="Export or download session"
                aria-label="Download export"
                aria-expanded={downloadOpen}
              >
                <Download size={15} />
              </button>

              {downloadOpen && (
                <div className="dropdown-menu" role="menu">
                  <button
                    type="button"
                    className="dropdown-item"
                    role="menuitem"
                    disabled={copyingMarkdown}
                    onClick={() => {
                      setDownloadOpen(false);
                      onCopyMarkdown();
                    }}
                  >
                    <span>Copy Markdown</span>
                    <span className="dropdown-item-ext">⌘⇧C</span>
                  </button>
                  <a
                    className="dropdown-item"
                    role="menuitem"
                    href={getSessionExportUrl(
                      session.meta.id,
                      "md",
                      profile,
                      true,
                    )}
                    download
                    onClick={() => setDownloadOpen(false)}
                  >
                    <span>Download Markdown</span>
                    <span className="dropdown-item-ext">.md</span>
                  </a>
                  <a
                    className="dropdown-item"
                    role="menuitem"
                    href={getSessionExportUrl(
                      session.meta.id,
                      "jsonl",
                      profile,
                      true,
                    )}
                    download
                    onClick={() => setDownloadOpen(false)}
                  >
                    <span>Download Canonical JSONL</span>
                    <span className="dropdown-item-ext">.jsonl</span>
                  </a>
                </div>
              )}
            </div>

            {/* Delete Session (Tombstone) */}
            <button
              type="button"
              className="icon-btn danger-icon-btn"
              onClick={onRequestDelete}
              title="Delete session from archive (reversible via xzctx restore)"
              aria-label="Delete session"
            >
              <Trash2 size={15} />
            </button>

            <span className="header-divider" />

            {/* Inspector Drawer Toggle */}
            <button
              type="button"
              className={inspectorOpen ? "icon-btn active" : "icon-btn"}
              onClick={onToggleInspector}
              title="Toggle Session Inspector (])"
              aria-label="Toggle Session Inspector"
              aria-pressed={inspectorOpen}
            >
              <PanelRight size={16} />
            </button>
          </>
        )}

        {/* Theme Toggle */}
        <button
          type="button"
          className="icon-btn"
          onClick={onToggleTheme}
          title={
            theme === "light"
              ? "Switch to Obsidian Studio (Dark)"
              : "Switch to Atelier Paper (Light)"
          }
          aria-label="Toggle color theme"
        >
          {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
        </button>
      </div>
    </header>
  );
};
