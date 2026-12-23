import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationModel } from "../../lib/conversation";
import type { ManifestEntry, SubagentRefEvent } from "../../lib/types";
import { useSelectionSeam } from "./SelectionSeam";
import { TurnGroupView } from "./TurnGroupView";

const PROGRESSIVE_THRESHOLD = 60;
const INITIAL_WINDOW = 40;
const PAGE_STEP = 40;

export interface ConversationStreamProps {
  sessionId: string;
  model: ConversationModel;
  agent: string;
  sessionModel?: string;
  childrenList: ManifestEntry[];
  onOpenSubagent: (ref: SubagentRefEvent, childEntry?: ManifestEntry) => void;
  globalExpandAlt?: boolean;
  variant?: "canvas" | "drawer";
  /** Optional turn index requested via Inspector outline jump */
  jumpTarget?: { turnIndex: number; nonce: number } | null;
}

export const ConversationStream: React.FC<ConversationStreamProps> = ({
  sessionId,
  model,
  agent,
  sessionModel,
  childrenList,
  onOpenSubagent,
  globalExpandAlt,
  variant = "canvas",
  jumpTarget,
}) => {
  const seam = useSelectionSeam();
  const totalTurns = model.turns.length;
  const shouldWindow = totalTurns > PROGRESSIVE_THRESHOLD;

  const [visibleCount, setVisibleCount] = useState<number>(
    shouldWindow ? INITIAL_WINDOW : totalTurns,
  );
  const [highlightedTurn, setHighlightedTurn] = useState<number | null>(null);
  const handledJumpNonceRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  // Reset window cleanly when switching to a different session
  useEffect(() => {
    setVisibleCount(
      model.turns.length > PROGRESSIVE_THRESHOLD
        ? INITIAL_WINDOW
        : model.turns.length,
    );
    setHighlightedTurn(null);
    handledJumpNonceRef.current = null;
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [sessionId, model.turns.length]);

  // Cleanup highlight timer on unmount
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  // Expand window automatically if user jumps to a deep turn from Inspector Outline,
  // then scroll deterministically once the turn is committed in DOM (exactly once per nonce).
  useEffect(() => {
    if (!jumpTarget) return;
    if (handledJumpNonceRef.current === jumpTarget.nonce) return;

    const idx = model.turns.findIndex(
      (t) => t.turnIndex === jumpTarget.turnIndex,
    );
    if (idx < 0) return;

    if (idx >= visibleCount) {
      setVisibleCount(Math.min(model.turns.length, idx + 15));
      return;
    }

    handledJumpNonceRef.current = jumpTarget.nonce;

    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        const container = document.querySelector<HTMLElement>(".canvas-scroll");
        const el = container?.querySelector<HTMLElement>(
          `[data-turn-index="${jumpTarget.turnIndex}"]`,
        );
        if (!container || !el) return;

        const containerRect = container.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const targetTop = Math.max(
          0,
          container.scrollTop + (elRect.top - containerRect.top) - 16,
        );
        container.scrollTo({ top: targetTop, behavior: "smooth" });

        setHighlightedTurn(jumpTarget.turnIndex);
        if (highlightTimerRef.current !== null) {
          window.clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedTurn(null);
          highlightTimerRef.current = null;
        }, 1500);
      });
    });

    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [jumpTarget, model.turns, visibleCount]);

  const childrenById = useMemo(() => {
    const map = new Map<string, ManifestEntry>();
    for (const c of childrenList) {
      map.set(c.id, c);
    }
    return map;
  }, [childrenList]);

  if (totalTurns === 0) {
    return (
      <div
        style={{
          padding: "40px 16px",
          textAlign: "center",
          color: "var(--ink-muted)",
          fontSize: "var(--text-sm)",
        }}
      >
        No events to display for this retention profile.
      </div>
    );
  }

  const displayedTurns =
    visibleCount < totalTurns
      ? model.turns.slice(0, visibleCount)
      : model.turns;
  const remaining = totalTurns - displayedTurns.length;

  return (
    <div
      className={
        seam.mode === "range"
          ? "conversation-stream selection-active"
          : "conversation-stream"
      }
    >
      {displayedTurns.map((turn) => (
        <TurnGroupView
          key={`${sessionId}-t${turn.turnIndex}-${turn.firstEid}`}
          turn={turn}
          agent={agent}
          sessionModel={sessionModel}
          childrenById={childrenById}
          onOpenSubagent={onOpenSubagent}
          globalExpandAlt={globalExpandAlt}
          variant={variant}
          highlighted={highlightedTurn === turn.turnIndex}
        />
      ))}

      {remaining > 0 && (
        <div className="progressive-bar">
          <span className="tabular">
            Showing {displayedTurns.length} of {totalTurns} turns ({remaining}{" "}
            more)
          </span>
          <div className="progressive-actions">
            <button
              type="button"
              className="icon-btn icon-btn-bordered"
              onClick={() =>
                setVisibleCount((c) => Math.min(totalTurns, c + PAGE_STEP))
              }
            >
              Load next {Math.min(PAGE_STEP, remaining)} turns
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setVisibleCount(totalTurns)}
            >
              Show all {totalTurns}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
