import React, { useEffect, useRef } from "react";
import { Loader2, Trash2, X } from "lucide-react";
import { getAgentMeta } from "../lib/agents";
import { formatCount, formatProjectName } from "../lib/format";

export interface DeleteTargetInfo {
  id: string;
  agent: string;
  title: string;
  projectId: string;
  turns: number;
  subagentCount: number;
}

export interface DeleteConfirmModalProps {
  target: DeleteTargetInfo | null;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const DeleteConfirmModal: React.FC<DeleteConfirmModalProps> = ({
  target,
  deleting,
  onCancel,
  onConfirm,
}) => {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!target) return;
    const timer = window.setTimeout(() => cancelBtnRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [target]);

  if (!target) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab" || !modalRef.current) return;
    const focusables = Array.from(
      modalRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const agentMeta = getAgentMeta(target.agent);
  const proj = formatProjectName(target.projectId);
  const shortId = target.id.replace(/^ses_/, "").slice(0, 8);

  return (
    <div
      className="confirm-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deleting) onCancel();
      }}
    >
      <div
        ref={modalRef}
        className="confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-confirm-title"
        aria-describedby="delete-confirm-desc"
        onKeyDown={handleKeyDown}
      >
        <div className="confirm-modal-head">
          <div className="confirm-modal-title-wrap">
            <span className="confirm-danger-badge" aria-hidden="true">
              <Trash2 size={14} />
            </span>
            <h2 id="delete-confirm-title" className="confirm-modal-title">
              Delete session from archive?
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onCancel}
            disabled={deleting}
            aria-label="Cancel delete"
          >
            <X size={15} />
          </button>
        </div>

        <div className="confirm-session-card">
          <div className="confirm-session-meta">
            <span
              className="agent-dot"
              style={{ backgroundColor: agentMeta.colorVar }}
            />
            <span>{agentMeta.label}</span>
            <span className="hero-meta-sep">·</span>
            <span>{proj.short}</span>
            <span className="hero-meta-sep">·</span>
            <span className="mono">{formatCount(target.turns, "turn")}</span>
          </div>
          <div className="confirm-session-title">{target.title}</div>
          {target.subagentCount > 0 && (
            <div className="confirm-subagent-note">
              Also removes {formatCount(target.subagentCount, "linked subagent")}.
            </div>
          )}
        </div>

        <p id="delete-confirm-desc" className="confirm-modal-desc">
          Removes this record from your vault and adds a tombstone so sync won’t
          re-import it. Native agent files are never modified — restore anytime
          with <code className="confirm-code">xzctx restore {shortId}</code>.
        </p>

        <div className="confirm-modal-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="confirm-cancel-btn"
            onClick={onCancel}
            disabled={deleting}
          >
            Cancel
          </button>
          <button
            type="button"
            className="confirm-delete-btn"
            onClick={onConfirm}
            disabled={deleting}
          >
            {deleting ? (
              <>
                <Loader2 size={13} className="spin" />
                <span>Deleting...</span>
              </>
            ) : (
              <>
                <Trash2 size={13} />
                <span>Delete</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
