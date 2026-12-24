import React, { useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Scissors,
  SquareSlash,
} from "lucide-react";
import type { UserEvent } from "../../lib/types";
import { formatBytes, formatShortTime } from "../../lib/format";
import { SelectableEvent, useSelectionSeam } from "./SelectionSeam";
import { MarkdownContent } from "./MarkdownContent";

export interface UserCardProps {
  event: UserEvent;
  turnIndex: number;
}

const INTERRUPT_TEXT = "[Request interrupted by user for tool use]";
const CLAMP_CHAR_THRESHOLD = 1200;
const CLAMP_LINE_THRESHOLD = 18;

export const UserCard: React.FC<UserCardProps> = React.memo(
  ({ event, turnIndex }) => {
    const trimmed = event.text.trim();
    const isInterrupt = trimmed === INTERRUPT_TEXT;

    const needsClamp =
      !isInterrupt &&
      (event.text.length > CLAMP_CHAR_THRESHOLD ||
        event.text.split("\n").length > CLAMP_LINE_THRESHOLD);

    const [expanded, setExpanded] = useState(false);
    const seam = useSelectionSeam();

    if (isInterrupt) {
      return (
        <SelectableEvent
          eid={event.eid}
          eventType="user"
          seq={event.seq}
          branch={event.branch}
        >
          <div className="interrupt-pill">
            <SquareSlash size={13} />
            <span>Interrupted by user</span>
            {event.ts && (
              <span className="mono" style={{ opacity: 0.75 }}>
                · {formatShortTime(event.ts)}
              </span>
            )}
          </div>
        </SelectableEvent>
      );
    }

    return (
      <SelectableEvent
        eid={event.eid}
        eventType="user"
        seq={event.seq}
        branch={event.branch}
      >
        <div className="user-card">
          <div className="user-card-head">
            <span className="user-card-role">You</span>
            <span className="user-card-meta">
              {seam.mode === "none" &&
                seam.startSelectionWithTurn &&
                turnIndex > 0 && (
                  <button
                    type="button"
                    className="turn-quick-select-btn"
                    onClick={() => seam.startSelectionWithTurn?.(turnIndex)}
                    title="Select turns starting here to copy or save handoff (v)"
                  >
                    <Scissors size={11} />
                    <span>Select</span>
                  </button>
                )}
              {turnIndex > 0 && <span>#{turnIndex}</span>}
              {event.ts && <span>{formatShortTime(event.ts)}</span>}
            </span>
          </div>

          <div
            className={
              needsClamp && !expanded
                ? "user-card-body-wrap clamped"
                : "user-card-body-wrap"
            }
          >
            <MarkdownContent text={event.text} breaks />
            {needsClamp && !expanded && (
              <div className="user-card-fade">
                <button
                  type="button"
                  className="prompt-expand-btn"
                  onClick={() => setExpanded(true)}
                >
                  <ChevronDown size={13} />
                  <span>Show full prompt</span>
                </button>
              </div>
            )}
          </div>

          {needsClamp && expanded && (
            <div className="prompt-collapse-row">
              <button
                type="button"
                className="prompt-expand-btn"
                onClick={() => setExpanded(false)}
              >
                <ChevronUp size={13} />
                <span>Collapse prompt</span>
              </button>
            </div>
          )}

          {event.attachments && event.attachments.length > 0 && (
            <div className="user-attachments">
              {event.attachments.map((att, idx) => {
                const Icon =
                  att.kind === "image"
                    ? ImageIcon
                    : att.kind === "code"
                      ? FileCode2
                      : FileText;
                const label = att.name ?? att.path ?? att.kind;
                return (
                  <span
                    key={`${label}-${idx}`}
                    className="attachment-chip"
                    title={att.path ?? att.name}
                  >
                    <Icon size={13} />
                    <span>{label}</span>
                    {att.bytes !== undefined && (
                      <span className="mono" style={{ opacity: 0.7 }}>
                        {formatBytes(att.bytes)}
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </SelectableEvent>
    );
  },
);

UserCard.displayName = "UserCard";
