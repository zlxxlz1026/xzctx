import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  Loader2,
  RefreshCw,
  StickyNote,
  X,
} from "lucide-react";
import type {
  FileDriftEntry,
  FileDriftStatus,
  GitDriftReport,
  ManifestEntry,
  SessionDetailResponse,
  SubagentRefEvent,
} from "../lib/types";
import type { TurnOutlineItem } from "../lib/conversation";
import { buildConversationModel } from "../lib/conversation";
import {
  ApiError,
  fetchSessionDetail,
  fetchSessionGitDrift,
} from "../lib/api";
import { getAgentMeta } from "../lib/agents";
import {
  formatBytes,
  formatCompactNumber,
  formatCount,
  formatFullDateTime,
  formatProjectName,
  formatSessionTitle,
  formatShortTime,
  splitFilePath,
} from "../lib/format";
import { ConversationStream } from "./conversation/ConversationStream";

export type InspectorTab = "overview" | "files" | "subagents" | "turns";

export interface SubagentStackFrame {
  childId: string;
  refEvent?: SubagentRefEvent;
  childEntry?: ManifestEntry;
}

export interface InspectorDrawerProps {
  open: boolean;
  session: SessionDetailResponse | null;
  profile: string;
  outline: TurnOutlineItem[];
  subagentStack: SubagentStackFrame[];
  onCloseDrawer: () => void;
  onJumpToTurn: (turnIndex: number) => void;
  onOpenSubagentFromInspector: (child: ManifestEntry) => void;
  onPushNestedSubagent: (
    ref: SubagentRefEvent,
    childEntry?: ManifestEntry,
  ) => void;
  onPopSubagent: () => void;
  onJumpSubagentCrumb: (index: number) => void;
  onCloseSubagent: () => void;
  onPromoteSubagentToMain: (childId: string) => void;
  onCopyPath?: (absPath: string) => void;
  onSelectTagFilter?: (tag: string) => void;
}

function inspectorDriftPill(status: FileDriftStatus): {
  label: string;
  tone: "ok" | "warn" | "err" | "muted";
} {
  switch (status) {
    case "unchanged":
      return { label: "clean", tone: "ok" };
    case "modified_committed":
      return { label: "git mod", tone: "warn" };
    case "modified_uncommitted":
      return { label: "dirty", tone: "warn" };
    case "modified_both":
      return { label: "mod+dirty", tone: "err" };
    case "deleted":
      return { label: "deleted", tone: "err" };
    case "not_in_repo":
      return { label: "ext", tone: "muted" };
  }
}

function renderBreakablePath(text: string): React.ReactNode {
  const parts = text.split(/(?<=\/)/);
  if (parts.length <= 1) return text;
  return parts.map((seg, idx) => (
    <React.Fragment key={idx}>
      {seg}
      {idx < parts.length - 1 && <wbr />}
    </React.Fragment>
  ));
}

const CopyButtonSmall: React.FC<{ value: string; label?: string }> = ({
  value,
  label = "Copy",
}) => {
  const [copied, setCopied] = useState(false);

  const onCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <button
      type="button"
      className="meta-copy-btn"
      onClick={onCopy}
      title={copied ? "Copied!" : label}
      aria-label={label}
    >
      {copied ? (
        <Check size={13} style={{ color: "var(--status-ok)" }} />
      ) : (
        <Copy size={13} />
      )}
    </button>
  );
};

export const InspectorDrawer: React.FC<InspectorDrawerProps> = ({
  open,
  session,
  profile,
  outline,
  subagentStack,
  onCloseDrawer,
  onJumpToTurn,
  onOpenSubagentFromInspector,
  onPushNestedSubagent,
  onPopSubagent,
  onJumpSubagentCrumb,
  onCloseSubagent,
  onPromoteSubagentToMain,
  onCopyPath,
  onSelectTagFilter,
}) => {
  const [tab, setTab] = useState<InspectorTab>("overview");
  const [fileFilter, setFileFilter] = useState("");
  const [copiedSubPath, setCopiedSubPath] = useState(false);
  const [gitDrift, setGitDrift] = useState<GitDriftReport | null>(null);
  const [gitDriftLoading, setGitDriftLoading] = useState(false);

  // Mode B (Subagent Slide-Over) data fetching
  const activeFrame =
    subagentStack.length > 0
      ? subagentStack[subagentStack.length - 1]
      : undefined;
  const isSlideOver = Boolean(activeFrame);

  const [subSession, setSubSession] = useState<SessionDetailResponse | null>(
    null,
  );
  const [subLoading, setSubLoading] = useState(false);
  const [subError, setSubError] = useState<string | null>(null);

  useEffect(() => {
    setFileFilter("");
    setGitDrift(null);
    setGitDriftLoading(false);
  }, [session?.meta.id]);

  const handleCheckGitDrift = () => {
    if (!session || gitDriftLoading) return;
    setGitDriftLoading(true);
    void fetchSessionGitDrift(session.meta.id)
      .then((res) => {
        setGitDrift(res);
        setGitDriftLoading(false);
      })
      .catch(() => {
        setGitDriftLoading(false);
      });
  };

  const driftByPath = useMemo(() => {
    const map = new Map<string, FileDriftEntry>();
    const cwdRel = session?.meta.cwd_rel?.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    for (const f of gitDrift?.files ?? []) {
      map.set(f.path, f);
      const norm = f.path.replace(/\\/g, "/").replace(/^\.\//, "");
      map.set(norm, f);
      if (cwdRel && norm.startsWith(`${cwdRel}/`)) {
        map.set(norm.slice(cwdRel.length + 1), f);
      }
    }
    return map;
  }, [gitDrift, session?.meta.cwd_rel]);

  useEffect(() => {
    if (!activeFrame) {
      setSubSession(null);
      setSubError(null);
      setSubLoading(false);
      return;
    }

    const ctrl = new AbortController();
    setSubLoading(true);
    setSubError(null);

    void fetchSessionDetail(activeFrame.childId, profile, {
      signal: ctrl.signal,
    })
      .then((res) => {
        setSubSession(res);
        setSubLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setSubSession(null);
        setSubLoading(false);
        setSubError(
          err instanceof ApiError
            ? err.message
            : "Could not load subagent session from archive.",
        );
      });

    return () => ctrl.abort();
  }, [activeFrame?.childId, profile]);

  const subModel = useMemo(
    () => (subSession ? buildConversationModel(subSession.events) : null),
    [subSession],
  );

  // Clean & sort files touched (workspace-relative above external paths)
  const filesList = useMemo(() => {
    const raw = session?.meta.files_touched ?? [];
    const seen = new Set<string>();
    const parsed = raw
      .map(splitFilePath)
      .filter((f) => {
        if (!f.clean || seen.has(f.clean)) return false;
        seen.add(f.clean);
        return true;
      })
      .sort((a, b) => {
        if (a.isExternal !== b.isExternal) return a.isExternal ? 1 : -1;
        return a.clean.localeCompare(b.clean);
      });

    const q = fileFilter.trim().toLowerCase();
    if (!q) return parsed;
    return parsed.filter((f) => f.clean.toLowerCase().includes(q));
  }, [session?.meta.files_touched, fileFilter]);

  if (!open && !isSlideOver) return null;

  // =========================================================================
  // MODE B: Subagent Slide-Over Viewer
  // =========================================================================
  if (isSlideOver && activeFrame) {
    const displayTitle = subSession
      ? formatSessionTitle(subSession.meta)
      : activeFrame.childEntry
        ? formatSessionTitle(activeFrame.childEntry)
        : activeFrame.refEvent?.prompt_brief?.slice(0, 100) ||
          activeFrame.childId;

    const role =
      activeFrame.refEvent?.role ??
      subSession?.meta.lineage?.role ??
      activeFrame.childEntry?.lineage?.role ??
      "subagent";

    const status = activeFrame.refEvent?.status;
    const statusTone =
      status === "failed" ? "err" : status === "running" ? "warn" : "ok";

    const subAgentMeta = subSession
      ? getAgentMeta(subSession.meta.agent)
      : activeFrame.childEntry
        ? getAgentMeta(activeFrame.childEntry.agent)
        : null;

    return (
      <>
        {open && <div className="drawer-dock-spacer" aria-hidden="true" />}
        <div
          className="drawer-scrim"
          onClick={onCloseSubagent}
          aria-hidden="true"
        />
        <aside
          className="drawer-zone drawer-slideover"
          aria-label="Subagent Session Viewer"
        >
          <div className="slideover-head-wrap">
            <div className="slideover-topbar">
              <div className="slideover-breadcrumbs">
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onPopSubagent}
                  title="Back"
                  aria-label="Back"
                >
                  <ArrowLeft size={15} />
                </button>

                <button
                  type="button"
                  className="crumb-btn"
                  onClick={onCloseSubagent}
                  title="Return to parent session"
                >
                  Parent
                </button>

                {subagentStack.map((frame, idx) => {
                  const isLast = idx === subagentStack.length - 1;
                  const label =
                    frame.refEvent?.role ??
                    frame.childEntry?.lineage?.role ??
                    frame.childId.slice(0, 10);
                  return (
                    <React.Fragment key={`${frame.childId}-${idx}`}>
                      <ChevronRight size={12} style={{ flexShrink: 0 }} />
                      <button
                        type="button"
                        className="crumb-btn"
                        style={
                          isLast
                            ? { color: "var(--ink-primary)", fontWeight: 600 }
                            : undefined
                        }
                        onClick={() => onJumpSubagentCrumb(idx)}
                      >
                        {label}
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>

              <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                {subSession && (
                  <>
                    <button
                      type="button"
                      className={
                        copiedSubPath
                          ? "icon-btn icon-btn-bordered copy-success"
                          : "icon-btn icon-btn-bordered"
                      }
                      onClick={() => {
                        if (onCopyPath) {
                          onCopyPath(subSession.abs_path);
                          setCopiedSubPath(true);
                          window.setTimeout(() => setCopiedSubPath(false), 1800);
                        } else {
                          void navigator.clipboard
                            ?.writeText(subSession.abs_path)
                            .then(() => {
                              setCopiedSubPath(true);
                              window.setTimeout(() => setCopiedSubPath(false), 1800);
                            });
                        }
                      }}
                      title={`Copy subagent absolute JSONL path\n${subSession.abs_path}`}
                    >
                      {copiedSubPath ? <Check size={13} /> : <FileCode2 size={13} />}
                      <span>{copiedSubPath ? "Copied" : "Copy Path"}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-bordered"
                      onClick={() => onPromoteSubagentToMain(subSession.meta.id)}
                      title="Open this subagent session in the main reading canvas"
                    >
                      <span>Open in main view</span>
                      <ArrowUpRight size={13} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onCloseSubagent}
                  title="Close subagent viewer (Esc)"
                  aria-label="Close subagent viewer"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {subAgentMeta && (
                <span
                  className="agent-pill"
                  style={{
                    background: subAgentMeta.pillBgVar,
                    color: subAgentMeta.colorVar,
                  }}
                >
                  <span
                    className="agent-dot"
                    style={{
                      backgroundColor: subAgentMeta.colorVar,
                      width: 6,
                      height: 6,
                    }}
                  />
                  <span>{subAgentMeta.label}</span>
                </span>
              )}
              <span className="role-pill">
                <GitBranch size={11} />
                <span>{role}</span>
              </span>
              {status && (
                <span className="status-badge" data-tone={statusTone}>
                  {status}
                </span>
              )}
            </div>

            <h2 className="slideover-title">{displayTitle}</h2>

            {subSession && (
              <div className="slideover-meta-row">
                {[
                  subSession.meta.model,
                  formatCount(subSession.meta.stats.turns, "turn"),
                  formatCount(subSession.meta.stats.tool_calls, "tool"),
                  formatBytes(subSession.entry.file_bytes),
                  profile,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            )}
          </div>

          <div className="slideover-body">
            {subLoading ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div className="skeleton-card" />
                <div className="skeleton-line" style={{ width: "86%" }} />
                <div className="skeleton-line" style={{ width: "72%" }} />
                <div className="skeleton-line" style={{ width: "60%" }} />
              </div>
            ) : subError || !subSession || !subModel ? (
              <div
                style={{
                  padding: 18,
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-default)",
                  background: "var(--bg-chrome)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 14 }}>
                  Subagent transcript not found in archive
                </div>
                <div style={{ fontSize: 13, color: "var(--ink-secondary)" }}>
                  {subError ?? "The child session file is unavailable on disk."}
                </div>
                {activeFrame.refEvent?.prompt_brief && (
                  <div>
                    <div className="meta-kv-label" style={{ marginBottom: 4 }}>
                      Prompt Brief
                    </div>
                    <div style={{ fontSize: 13, color: "var(--ink-primary)", whiteSpace: "pre-wrap" }}>
                      {activeFrame.refEvent.prompt_brief}
                    </div>
                  </div>
                )}
                {activeFrame.refEvent?.summary && (
                  <div>
                    <div className="meta-kv-label" style={{ marginBottom: 4 }}>
                      Summary
                    </div>
                    <div style={{ fontSize: 13, color: "var(--ink-secondary)", whiteSpace: "pre-wrap" }}>
                      {activeFrame.refEvent.summary}
                    </div>
                  </div>
                )}
                {activeFrame.refEvent?.child_path && (
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                    Expected path: {activeFrame.refEvent.child_path}
                  </div>
                )}
              </div>
            ) : (
              <ConversationStream
                sessionId={subSession.meta.id}
                model={subModel}
                agent={subSession.meta.agent}
                sessionModel={subSession.meta.model}
                childrenList={subSession.children}
                onOpenSubagent={onPushNestedSubagent}
                variant="drawer"
              />
            )}
          </div>
        </aside>
      </>
    );
  }

  // =========================================================================
  // MODE A: Session Inspector
  // =========================================================================
  if (!session) return null;

  const { meta, entry, children } = session;
  const rawFilesCount = meta.files_touched?.length ?? 0;
  const projectFormatted = formatProjectName(meta.project_id);
  const hasTokens =
    meta.stats.tokens_in !== undefined || meta.stats.tokens_out !== undefined;

  return (
    <>
      <div
        className="inspector-overlay-scrim"
        onClick={onCloseDrawer}
        aria-hidden="true"
      />
      <aside className="drawer-zone" aria-label="Session Inspector">
      <div className="drawer-header">
        <div className="drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "overview"}
            className={tab === "overview" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => setTab("overview")}
          >
            Overview
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className={tab === "files" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => setTab("files")}
          >
            <span>Files</span>
            <span className="drawer-tab-count">{rawFilesCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "subagents"}
            className={tab === "subagents" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => setTab("subagents")}
          >
            <span>Subs</span>
            <span className="drawer-tab-count">{children.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "turns"}
            className={tab === "turns" ? "drawer-tab active" : "drawer-tab"}
            onClick={() => setTab("turns")}
          >
            <span>Turns</span>
            <span className="drawer-tab-count">{outline.length}</span>
          </button>
        </div>

        <button
          type="button"
          className="icon-btn"
          onClick={onCloseDrawer}
          title="Close Inspector (])"
          aria-label="Close Inspector"
        >
          <X size={15} />
        </button>
      </div>

      <div className="drawer-body">
        {tab === "overview" && (
          <>
            <div className="metrics-grid">
              <div className="metric-card">
                <div className="metric-val">
                  {meta.stats.turns.toLocaleString()}
                </div>
                <div className="metric-lbl">Turns</div>
              </div>
              <div className="metric-card">
                <div className="metric-val">
                  {meta.stats.tool_calls.toLocaleString()}
                </div>
                <div className="metric-lbl">Tool Calls</div>
              </div>
              <div className="metric-card">
                <div className="metric-val">
                  {children.length.toLocaleString()}
                </div>
                <div className="metric-lbl">Subagents</div>
              </div>
              <div className="metric-card">
                <div className="metric-val">
                  {hasTokens
                    ? `${formatCompactNumber(meta.stats.tokens_in)} / ${formatCompactNumber(meta.stats.tokens_out)}`
                    : formatBytes(entry.file_bytes)}
                </div>
                <div className="metric-lbl">
                  {hasTokens ? "Tokens (In / Out)" : "Archive Size"}
                </div>
              </div>
            </div>

            {session.annotation?.note && (
              <div className="meta-kv-row" style={{ marginBottom: 12 }}>
                <span className="meta-kv-label" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <StickyNote size={11} />
                  <span>Note</span>
                </span>
                <span
                  style={{
                    fontSize: 12.5,
                    lineHeight: 1.5,
                    color: "var(--ink-primary)",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {session.annotation.note}
                </span>
              </div>
            )}

            {meta.summary && (
              <div className="meta-kv-row" style={{ marginBottom: 12 }}>
                <span className="meta-kv-label">Summary</span>
                <span
                  style={{
                    fontSize: 12.5,
                    lineHeight: 1.5,
                    color: "var(--ink-secondary)",
                  }}
                >
                  {meta.summary}
                </span>
              </div>
            )}

            {meta.tags && meta.tags.length > 0 && (
              <div className="meta-kv-row" style={{ marginBottom: 12 }}>
                <span className="meta-kv-label">Tags</span>
                <div className="inspector-tags">
                  {meta.tags.map((t) => (
                    <button
                      key={t}
                      type="button"
                      className="inspector-tag inspector-tag-btn"
                      onClick={() => onSelectTagFilter?.(t)}
                      title={`Filter sidebar by #${t}`}
                    >
                      #{t}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="meta-kv-list">
              <div className="meta-kv-row">
                <span className="meta-kv-label">Session ID</span>
                <span className="meta-kv-value mono">
                  <span>{meta.id}</span>
                  <CopyButtonSmall value={meta.id} label="Copy session ID" />
                </span>
              </div>

              <div className="meta-kv-row">
                <span className="meta-kv-label">Native ID</span>
                <span className="meta-kv-value mono">
                  <span>{meta.native_id}</span>
                  <CopyButtonSmall value={meta.native_id} label="Copy native ID" />
                </span>
              </div>

              <div className="meta-kv-row">
                <span className="meta-kv-label">Agent & Model</span>
                <span className="meta-kv-value">
                  <span>
                    {getAgentMeta(meta.agent).label}
                    {meta.agent_version ? ` v${meta.agent_version}` : ""}
                    {meta.model ? ` · ${meta.model}` : ""}
                  </span>
                </span>
              </div>

              <div className="meta-kv-row">
                <span className="meta-kv-label">Project</span>
                <span className="meta-kv-value mono" title={projectFormatted.full}>
                  <span>{renderBreakablePath(projectFormatted.full)}</span>
                  <CopyButtonSmall
                    value={projectFormatted.full}
                    label="Copy project ID"
                  />
                </span>
              </div>

              {meta.cwd_rel && (
                <div className="meta-kv-row">
                  <span className="meta-kv-label">Working Directory</span>
                  <span className="meta-kv-value mono">
                    {renderBreakablePath(meta.cwd_rel)}
                  </span>
                </div>
              )}

              {(meta.git_branch || meta.git_commit) && (
                <div className="meta-kv-row">
                  <span className="meta-kv-label">Git</span>
                  <span className="meta-kv-value mono">
                    {[
                      meta.git_branch,
                      meta.git_commit ? meta.git_commit.slice(0, 8) : null,
                    ]
                      .filter(Boolean)
                      .join(" @ ")}
                  </span>
                </div>
              )}

              <div className="meta-kv-row">
                <span className="meta-kv-label">Device</span>
                <span className="meta-kv-value mono">{meta.device}</span>
              </div>

              <div className="meta-kv-row">
                <span className="meta-kv-label">Timestamps</span>
                <span className="meta-kv-value" style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    Created: {formatFullDateTime(meta.created_at)}
                  </span>
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    Updated: {formatFullDateTime(meta.updated_at)}
                  </span>
                </span>
              </div>

              <div className="meta-kv-row">
                <span className="meta-kv-label">Vault File ({formatBytes(entry.file_bytes)})</span>
                <span className="meta-kv-value mono" style={{ fontSize: 11.5 }}>
                  <span>{renderBreakablePath(session.rel_path)}</span>
                  <CopyButtonSmall
                    value={session.abs_path}
                    label="Copy absolute path"
                  />
                </span>
              </div>
            </div>
          </>
        )}

        {tab === "files" && (
          <>
            {rawFilesCount > 0 && (
              <div className="inspector-files-toolbar">
                <button
                  type="button"
                  className="inspector-drift-btn"
                  onClick={handleCheckGitDrift}
                  disabled={gitDriftLoading}
                  title="Check whether touched files changed in local Git since this session"
                >
                  {gitDriftLoading ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    <RefreshCw size={12} />
                  )}
                  <span>
                    {gitDrift ? "Re-check Git drift" : "Check Git drift"}
                  </span>
                </button>
                {gitDrift && (
                  <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                    {gitDrift.checked
                      ? `${gitDrift.stale_count} changed · ${gitDrift.unchanged_count} clean`
                      : "Repo not found"}
                  </span>
                )}
              </div>
            )}

            {rawFilesCount > 10 && (
              <input
                type="search"
                className="inspector-filter-input"
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
                placeholder={`Filter ${rawFilesCount} files...`}
                aria-label="Filter touched files"
              />
            )}

            {filesList.length === 0 ? (
              <div className="sidebar-empty">
                {rawFilesCount === 0
                  ? "No touched files recorded"
                  : "No matching files"}
              </div>
            ) : (
              <div className="file-list">
                {filesList.map((f) => {
                  const normClean = f.clean.replace(/\\/g, "/").replace(/^\.\//, "");
                  const driftEntry =
                    driftByPath.get(f.clean) ?? driftByPath.get(normClean);
                  const pill = driftEntry
                    ? inspectorDriftPill(driftEntry.status)
                    : null;
                  return (
                    <div key={f.clean} className="file-row">
                      <FileCode2
                        size={14}
                        style={{
                          color: "var(--ink-muted)",
                          marginTop: 2,
                          flexShrink: 0,
                        }}
                      />
                      <div className="file-row-text">
                        <div className="file-base-row">
                          <span className="file-base">{f.base}</span>
                          {pill && (
                            <span
                              className="drift-status-pill"
                              data-tone={pill.tone}
                              title={driftEntry?.last_commit}
                            >
                              {pill.label}
                            </span>
                          )}
                        </div>
                        {f.dir && (
                          <div className="file-dir">
                            {renderBreakablePath(f.dir)}
                          </div>
                        )}
                      </div>
                      <CopyButtonSmall value={f.clean} label="Copy file path" />
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {tab === "subagents" && (
          <>
            {children.length === 0 ? (
              <div className="sidebar-empty">
                No child subagents linked to this session
              </div>
            ) : (
              <div className="inspector-sub-list">
                {children.map((child) => (
                  <button
                    key={child.id}
                    type="button"
                    className="inspector-sub-card"
                    onClick={() => onOpenSubagentFromInspector(child)}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <span className="role-pill">
                        <GitBranch size={10} />
                        <span>{child.lineage?.role ?? "subagent"}</span>
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                        {formatShortTime(child.created_at)}
                      </span>
                    </div>
                    <div className="inspector-sub-title">
                      {formatSessionTitle(child)}
                    </div>
                    <div
                      className="mono"
                      style={{ fontSize: 11, color: "var(--ink-muted)" }}
                    >
                      {[
                        child.model,
                        formatCount(child.stats.turns, "turn"),
                        formatCount(child.stats.tool_calls, "tool"),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {tab === "turns" && (
          <>
            {outline.length === 0 ? (
              <div className="sidebar-empty">No user turns in this profile</div>
            ) : (
              <div className="turn-outline-list">
                {outline.map((item) => (
                  <button
                    key={`${item.turnIndex}-${item.eid}`}
                    type="button"
                    className="turn-outline-item"
                    onClick={() => onJumpToTurn(item.turnIndex)}
                  >
                    <span className="turn-outline-num">#{item.turnIndex}</span>
                    <span
                      className="turn-outline-text"
                      style={
                        item.isInterrupt
                          ? { fontStyle: "italic", color: "var(--ink-muted)" }
                          : undefined
                      }
                    >
                      {item.isInterrupt ? "Interrupted by user" : item.label}
                    </span>
                    {item.ts && (
                      <span className="turn-outline-time">
                        {formatShortTime(item.ts)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
    </>
  );
};
