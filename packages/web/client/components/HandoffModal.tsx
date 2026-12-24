import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  FileText,
  GitBranch,
  Loader2,
  Scissors,
  X,
} from "lucide-react";
import type { FileDriftStatus, HandoffResponse } from "../lib/types";
import { requestSessionHandoff } from "../lib/api";
import { formatTurnRanges } from "../lib/format";

export interface HandoffModalProps {
  open: boolean;
  sessionId: string;
  selectedEids: string[];
  /** When all selected turns are whole turns (no partial block exclusions), send turn ranges so switching profiles in modal genuinely includes/excludes tools & thinking. */
  selectedWholeTurnsSpec?: string | null;
  initialProfile: string;
  availableProfiles: string[];
  initialBudgetTokens: number | null;
  onClose: () => void;
  onNotify: (text: string, tone?: "default" | "success" | "error") => void;
}

const MODAL_BUDGET_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: "No cap", value: null },
  { label: "2k tok", value: 2000 },
  { label: "4k tok", value: 4000 },
  { label: "8k tok", value: 8000 },
  { label: "16k tok", value: 16000 },
];

function driftBadgeMeta(status: FileDriftStatus): {
  label: string;
  tone: "ok" | "warn" | "err" | "muted";
} {
  switch (status) {
    case "unchanged":
      return { label: "Unchanged", tone: "ok" };
    case "modified_committed":
      return { label: "Modified in Git", tone: "warn" };
    case "modified_uncommitted":
      return { label: "Uncommitted", tone: "warn" };
    case "modified_both":
      return { label: "Git + Uncommitted", tone: "err" };
    case "deleted":
      return { label: "Deleted", tone: "err" };
    case "not_in_repo":
      return { label: "External", tone: "muted" };
  }
}

export const HandoffModal: React.FC<HandoffModalProps> = ({
  open,
  sessionId,
  selectedEids,
  selectedWholeTurnsSpec,
  initialProfile,
  availableProfiles,
  initialBudgetTokens,
  onClose,
  onNotify,
}) => {
  const [format, setFormat] = useState<"md" | "jsonl">("md");
  const [profile, setProfile] = useState<string>(initialProfile);
  const [budgetTokens, setBudgetTokens] = useState<number | null>(
    initialBudgetTokens,
  );
  const [checkGit, setCheckGit] = useState<boolean>(true);
  const [driftExpanded, setDriftExpanded] = useState<boolean>(true);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HandoffResponse | null>(null);
  const [copied, setCopied] = useState(false);

  // Sync defaults whenever modal opens fresh
  useEffect(() => {
    if (!open) return;
    setProfile(initialProfile);
    setBudgetTokens(initialBudgetTokens);
    setCopied(false);
  }, [open, initialProfile, initialBudgetTokens]);

  // Fetch handoff preview live when parameters change
  useEffect(() => {
    if (!open || !sessionId || (selectedEids.length === 0 && !selectedWholeTurnsSpec)) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);

    void requestSessionHandoff(
      sessionId,
      {
        ...(selectedWholeTurnsSpec
          ? { turns: selectedWholeTurnsSpec }
          : { eids: selectedEids }),
        profile,
        format,
        max_tokens: budgetTokens ?? undefined,
        check_git: checkGit,
      },
      ctrl.signal,
    )
      .then((res) => {
        setResult(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoading(false);
        setResult(null);
        const rawMsg =
          err instanceof Error ? err.message : "Failed to generate handoff";
        if (rawMsg.startsWith("Selection matched 0 events")) {
          setError(
            `None of the selected blocks exist in the "${profile}" profile (e.g. thinking or tool blocks are omitted by "${profile}"). Switch to "default" or select whole turns.`,
          );
        } else {
          setError(rawMsg);
        }
      });

    return () => ctrl.abort();
  }, [
    open,
    sessionId,
    selectedEids,
    selectedWholeTurnsSpec,
    profile,
    format,
    budgetTokens,
    checkGit,
  ]);

  if (!open) return null;

  const handleCopy = () => {
    if (!result) return;
    void navigator.clipboard
      .writeText(result.content)
      .then(() => {
        setCopied(true);
        onNotify(
          `Copied ${result.format.toUpperCase()} handoff (~${result.approx_tokens.toLocaleString()} tok)`,
          "success",
        );
        window.setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {
        onNotify("Could not copy to clipboard", "error");
      });
  };

  const handleDownload = () => {
    if (!result) return;
    const mime =
      result.format === "jsonl"
        ? "application/x-ndjson;charset=utf-8"
        : "text/markdown;charset=utf-8";
    const blob = new Blob([result.content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onNotify(`Saved ${result.filename}`, "success");
  };

  const profiles =
    availableProfiles.length > 0
      ? availableProfiles
      : ["default", "slim", "dialogue"];
  const drift = result?.git_drift;

  return (
    <div
      className="handoff-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="handoff-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="handoff-modal-title"
      >
        {/* Header */}
        <div className="handoff-modal-head">
          <div className="handoff-head-left">
            <span className="handoff-head-badge" aria-hidden="true">
              <Scissors size={14} />
            </span>
            <div>
              <h2 id="handoff-modal-title" className="handoff-modal-title">
                Save & Handoff Selected Context
              </h2>
              <div className="handoff-modal-sub mono">
                {result
                  ? (() => {
                      const turnsLabel =
                        result.selected_turns.length === result.total_turns &&
                        result.total_turns > 0
                          ? `All ${result.total_turns} ${result.total_turns === 1 ? "turn" : "turns"}`
                          : result.selected_turns.length > 0
                            ? `Turns ${formatTurnRanges(result.selected_turns)} of ${result.total_turns}`
                            : `${result.selected_events} events`;
                      return `${turnsLabel} · ${result.selected_events} events · ${result.chars.toLocaleString()} chars (~${result.approx_tokens.toLocaleString()} tok)`;
                    })()
                  : `${selectedEids.length} selected events`}
              </div>
            </div>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close handoff preview"
          >
            <X size={16} />
          </button>
        </div>

        {/* Controls Toolbar */}
        <div className="handoff-toolbar">
          <div className="handoff-control-group">
            <span className="handoff-control-lbl">Format</span>
            <div className="profile-switcher" role="group" aria-label="Export format">
              <button
                type="button"
                className={
                  format === "md" ? "profile-seg-btn active" : "profile-seg-btn"
                }
                onClick={() => setFormat("md")}
              >
                <FileText size={11} style={{ marginRight: 4 }} />
                Markdown
              </button>
              <button
                type="button"
                className={
                  format === "jsonl" ? "profile-seg-btn active" : "profile-seg-btn"
                }
                onClick={() => setFormat("jsonl")}
              >
                <FileCode2 size={11} style={{ marginRight: 4 }} />
                JSONL
              </button>
            </div>
          </div>

          <div className="handoff-control-group">
            <span className="handoff-control-lbl">Profile</span>
            <div className="profile-switcher" role="group" aria-label="Profile">
              {profiles.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={
                    profile === p ? "profile-seg-btn active" : "profile-seg-btn"
                  }
                  onClick={() => setProfile(p)}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          <div className="handoff-control-group">
            <span className="handoff-control-lbl">Budget</span>
            <select
              className="compact-select mono"
              style={{ width: 96, height: 28 }}
              value={budgetTokens ?? ""}
              onChange={(e) =>
                setBudgetTokens(e.target.value ? Number(e.target.value) : null)
              }
              aria-label="Token budget cap"
            >
              {MODAL_BUDGET_OPTIONS.map((o) => (
                <option key={o.label} value={o.value ?? ""}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className={
              checkGit
                ? "handoff-git-toggle active"
                : "handoff-git-toggle"
            }
            onClick={() => setCheckGit((v) => !v)}
            aria-pressed={checkGit}
            title="Check whether touched repository files changed in Git since this session"
          >
            <GitBranch size={12} />
            <span>Git Drift</span>
          </button>
        </div>

        {/* Git Drift Panel & Trim Notice */}
        {result && (
          <div className="handoff-notices">
            {result.trimmed && (
              <div className="handoff-trim-banner">
                <span>
                  Trimmed from{" "}
                  <strong>{result.original_chars.toLocaleString()}</strong> →{" "}
                  <strong>{result.chars.toLocaleString()}</strong> chars
                  {result.trim_notes.length > 0
                    ? ` (${result.trim_notes.join(" · ")})`
                    : ""}
                </span>
              </div>
            )}

            {checkGit && drift && (
              <div
                className="handoff-drift-card"
                data-tone={
                  !drift.checked
                    ? "muted"
                    : drift.stale_count > 0
                      ? "warn"
                      : "ok"
                }
              >
                <button
                  type="button"
                  className="handoff-drift-head"
                  onClick={() => setDriftExpanded((v) => !v)}
                  aria-expanded={driftExpanded}
                >
                  <span className="handoff-drift-summary">
                    {!drift.checked ? (
                      <GitBranch size={13} />
                    ) : drift.stale_count > 0 ? (
                      <AlertTriangle size={13} />
                    ) : (
                      <CheckCircle2 size={13} />
                    )}
                    {!drift.checked ? (
                      <span>{drift.reason ?? "Git repo not checked"}</span>
                    ) : drift.files.length === 0 ? (
                      <span>
                        No workspace files touched in selected turns
                        {drift.current_branch ? ` (${drift.current_branch})` : ""}
                      </span>
                    ) : (
                      <span>
                        <strong>{drift.stale_count} changed</strong>
                        {" · "}
                        <span>{drift.unchanged_count} unchanged</span>
                        {drift.current_branch && (
                          <span className="mono" style={{ opacity: 0.78 }}>
                            {" · "}
                            {drift.current_branch}
                            {drift.current_commit ? ` @ ${drift.current_commit}` : ""}
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                  {drift.checked && drift.files.length > 0 && (
                    <span style={{ opacity: 0.7 }}>
                      {driftExpanded ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )}
                    </span>
                  )}
                </button>

                {driftExpanded && drift.checked && drift.files.length > 0 && (
                  <div className="handoff-drift-files">
                    {drift.files.map((f) => {
                      const badge = driftBadgeMeta(f.status);
                      return (
                        <div key={f.path} className="handoff-drift-file-row">
                          <span className="mono handoff-drift-path" title={f.path}>
                            {f.path}
                          </span>
                          <span className="handoff-drift-right">
                            {f.last_commit && (
                              <span
                                className="mono handoff-drift-commit"
                                title={f.last_commit}
                              >
                                {f.last_commit}
                              </span>
                            )}
                            <span
                              className="drift-status-pill"
                              data-tone={badge.tone}
                            >
                              {badge.label}
                            </span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Preview Well */}
        <div className="handoff-preview-wrap">
          {loading && !result ? (
            <div className="handoff-preview-loading">
              <Loader2 size={18} className="spin" />
              <span>Building handoff context...</span>
            </div>
          ) : error ? (
            <div className="handoff-preview-error">{error}</div>
          ) : (
            <pre
              className={
                loading
                  ? "handoff-preview-pre is-loading"
                  : "handoff-preview-pre"
              }
            >
              <code>{result?.content ?? ""}</code>
            </pre>
          )}
        </div>

        {/* Footer */}
        <div className="handoff-modal-foot">
          <span className="mono handoff-filename-hint">
            {result?.filename ?? ""}
          </span>

          <div className="handoff-foot-actions">
            <button
              type="button"
              className="confirm-cancel-btn"
              onClick={onClose}
            >
              Close
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-bordered"
              style={{ height: 34, padding: "0 13px" }}
              onClick={handleDownload}
              disabled={!result || loading}
            >
              <Download size={14} />
              <span>Download .{format}</span>
            </button>
            <button
              type="button"
              className="primary-btn"
              style={{ height: 34 }}
              onClick={handleCopy}
              disabled={!result || loading}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              <span>{copied ? "Copied!" : "Copy to Clipboard"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
