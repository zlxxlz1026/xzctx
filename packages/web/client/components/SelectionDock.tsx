import React from "react";
import {
  Check,
  Copy,
  FileOutput,
  Loader2,
  Scissors,
  X,
} from "lucide-react";

export interface SelectionDockProps {
  visible: boolean;
  totalTurns: number;
  selectedTurnCount: number;
  selectedEventCount: number;
  estimatedTokens: number;
  budgetTokens: number | null;
  copying: boolean;
  copied: boolean;
  onBudgetChange: (tokens: number | null) => void;
  onSelectAll: () => void;
  onSelectLastTurns: (count: number) => void;
  onClearSelection: () => void;
  onCopyHandoff: () => void;
  onOpenPreviewModal: () => void;
  onExit: () => void;
}

const BUDGET_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: "Full", value: null },
  { label: "2k", value: 2000 },
  { label: "4k", value: 4000 },
  { label: "8k", value: 8000 },
];

function formatApproxTokens(n: number): string {
  if (n >= 1000) return `~${(n / 1000).toFixed(1)}k tok`;
  return `~${n} tok`;
}

export const SelectionDock: React.FC<SelectionDockProps> = ({
  visible,
  totalTurns,
  selectedTurnCount,
  selectedEventCount,
  estimatedTokens,
  budgetTokens,
  copying,
  copied,
  onBudgetChange,
  onSelectAll,
  onSelectLastTurns,
  onClearSelection,
  onCopyHandoff,
  onOpenPreviewModal,
  onExit,
}) => {
  if (!visible) return null;

  const hasSelection = selectedEventCount > 0;
  const lastPickCount = Math.min(3, Math.max(1, totalTurns));

  return (
    <div
      className="selection-dock-anchor"
      role="region"
      aria-label="Conversation Segment Selection Bar"
    >
      <div className="selection-dock">
        {/* Left: Status badge + quick range picks */}
        <div className="selection-dock-left">
          <span className="selection-dock-badge">
            <Scissors size={12} />
            {hasSelection ? (
              <span className="tabular">
                <strong>{selectedTurnCount}</strong>{" "}
                {selectedTurnCount === 1 ? "turn" : "turns"}
                <span className="dock-sep">·</span>
                {selectedEventCount} ev
                <span className="dock-sep">·</span>
                {formatApproxTokens(estimatedTokens)}
              </span>
            ) : (
              <span>Click turns to select · Shift+Click range</span>
            )}
          </span>

          <div className="selection-dock-picks">
            <button
              type="button"
              className="dock-pick-btn"
              onClick={onSelectAll}
              title="Select all turns in this session"
            >
              All
            </button>
            {totalTurns > 1 && (
              <button
                type="button"
                className="dock-pick-btn"
                onClick={() => onSelectLastTurns(lastPickCount)}
                title={`Select the last ${lastPickCount} turns`}
              >
                Last {lastPickCount}
              </button>
            )}
            {hasSelection && (
              <button
                type="button"
                className="dock-pick-btn"
                onClick={onClearSelection}
                title="Clear selection"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Right: Budget cap + Copy + Preview/Save + Exit */}
        <div className="selection-dock-right">
          <div
            className="dock-budget-seg"
            role="group"
            aria-label="Token budget cap"
            title="Optional token budget trimming"
          >
            {BUDGET_OPTIONS.map((opt) => (
              <button
                key={opt.label}
                type="button"
                className={
                  budgetTokens === opt.value
                    ? "dock-budget-btn active"
                    : "dock-budget-btn"
                }
                onClick={() => onBudgetChange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="dock-secondary-btn"
            onClick={onOpenPreviewModal}
            disabled={!hasSelection}
            title="Preview handoff, inspect Git file drift, or download .md / .jsonl"
          >
            <FileOutput size={13} />
            <span>Preview</span>
          </button>

          <button
            type="button"
            className={
              copied ? "dock-primary-btn copied" : "dock-primary-btn"
            }
            onClick={onCopyHandoff}
            disabled={!hasSelection || copying}
            title="Copy selected conversation as agent handoff Markdown"
          >
            {copying ? (
              <Loader2 size={13} className="spin" />
            ) : copied ? (
              <Check size={13} />
            ) : (
              <Copy size={13} />
            )}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>

          <button
            type="button"
            className="dock-close-btn"
            onClick={onExit}
            title="Exit selection mode (Esc)"
            aria-label="Exit selection mode"
          >
            <X size={14} />
          </button>
        </div>
      </div>
    </div>
  );
};
