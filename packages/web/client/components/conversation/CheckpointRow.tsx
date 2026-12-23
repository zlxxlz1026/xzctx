import React, { useState } from "react";
import {
  ChevronRight,
  Cpu,
  GitCommitHorizontal,
  Layers,
  MessageSquareText,
  Scissors,
  SlidersHorizontal,
} from "lucide-react";
import type { CheckpointEvent } from "../../lib/types";
import { formatBytes, formatShortTime } from "../../lib/format";
import { SelectableEvent } from "./SelectionSeam";
import { MarkdownContent } from "./MarkdownContent";

export interface CheckpointRowProps {
  event: CheckpointEvent;
}

export const CheckpointRow: React.FC<CheckpointRowProps> = React.memo(
  ({ event }) => {
    const text = (event.text ?? "").trim();
    const isLong = text.length > 400;
    const isCompaction = event.kind === "compaction";
    const isAgentMessage =
      event.kind === "note" && event.data?.kind === "agent_message";

    const [open, setOpen] = useState(false);

    // Codex inter-agent message note card
    if (isAgentMessage) {
      const author =
        typeof event.data?.author === "string" ? event.data.author : "agent";
      const recipient =
        typeof event.data?.recipient === "string"
          ? event.data.recipient
          : "peer";
      const preview = text.replace(/\s+/g, " ").slice(0, 120);

      return (
        <SelectableEvent
          eid={event.eid}
          eventType="checkpoint"
          seq={event.seq}
          branch={event.branch}
        >
          <div className="note-card">
            <button
              type="button"
              className="note-card-head"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 7,
                  minWidth: 0,
                  flex: "1 1 auto",
                }}
              >
                <MessageSquareText size={13} style={{ flexShrink: 0 }} />
                <span className="mono" style={{ fontWeight: 600, flexShrink: 0 }}>
                  {author} → {recipient}
                </span>
                {!open && preview && (
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      opacity: 0.8,
                    }}
                  >
                    {preview}
                  </span>
                )}
              </span>
              <ChevronRight
                size={13}
                className={open ? "thinking-chevron open" : "thinking-chevron"}
              />
            </button>
            {open && text && (
              <div className="note-card-body">
                <MarkdownContent text={text} compact />
              </div>
            )}
          </div>
        </SelectableEvent>
      );
    }

    // Compaction divider (always collapsed by default, especially for 15KB+ summaries)
    if (isCompaction) {
      const byteSize = new TextEncoder().encode(text).length;
      return (
        <SelectableEvent
          eid={event.eid}
          eventType="checkpoint"
          seq={event.seq}
          branch={event.branch}
        >
          <div className="checkpoint-divider-wrap">
            <div className="checkpoint-rule-row">
              <span className="checkpoint-rule-line" />
              <button
                type="button"
                className="checkpoint-pill"
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
              >
                <Layers size={12} />
                <span>Compaction summary</span>
                {byteSize > 0 && (
                  <span className="mono" style={{ opacity: 0.75 }}>
                    · {formatBytes(byteSize)}
                  </span>
                )}
                {text && (
                  <ChevronRight
                    size={12}
                    className={open ? "thinking-chevron open" : "thinking-chevron"}
                  />
                )}
              </button>
              <span className="checkpoint-rule-line" />
            </div>

            {open && text && (
              <div className="checkpoint-card">
                <MarkdownContent text={text} compact />
              </div>
            )}
          </div>
        </SelectableEvent>
      );
    }

    // Model switch
    if (event.kind === "model_switch") {
      const modelLabel =
        (typeof event.data?.model === "string" && event.data.model) ||
        text ||
        "model changed";
      return (
        <SelectableEvent
          eid={event.eid}
          eventType="checkpoint"
          seq={event.seq}
          branch={event.branch}
        >
          <div className="checkpoint-rule-row">
            <span className="checkpoint-rule-line" />
            <span className="checkpoint-pill">
              <Cpu size={12} />
              <span>Model switched →</span>
              <span className="mono">{modelLabel}</span>
            </span>
            <span className="checkpoint-rule-line" />
          </div>
        </SelectableEvent>
      );
    }

    // Git commit
    if (event.kind === "git_commit") {
      const sha =
        typeof event.data?.commit === "string"
          ? event.data.commit.slice(0, 7)
          : typeof event.data?.sha === "string"
            ? event.data.sha.slice(0, 7)
            : undefined;
      return (
        <SelectableEvent
          eid={event.eid}
          eventType="checkpoint"
          seq={event.seq}
          branch={event.branch}
        >
          <div className="checkpoint-rule-row">
            <span className="checkpoint-rule-line" />
            <span className="checkpoint-pill">
              <GitCommitHorizontal size={13} />
              {sha && <span className="mono">{sha}</span>}
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {text || "Git commit"}
              </span>
            </span>
            <span className="checkpoint-rule-line" />
          </div>
        </SelectableEvent>
      );
    }

    // Prune / Context Edit / Generic Note
    const Icon =
      event.kind === "prune"
        ? Scissors
        : event.kind === "context_edit"
          ? SlidersHorizontal
          : MessageSquareText;

    const kindLabel =
      event.kind === "prune"
        ? "Context pruned"
        : event.kind === "context_edit"
          ? "Context edited"
          : "Note";

    const expandable = text.length > 140 || isLong;

    if (!expandable) {
      return (
        <SelectableEvent
          eid={event.eid}
          eventType="checkpoint"
          seq={event.seq}
          branch={event.branch}
        >
          <div className="checkpoint-rule-row">
            <span className="checkpoint-rule-line" />
            <span className="checkpoint-pill" title={text || kindLabel}>
              <Icon size={12} />
              <span>{kindLabel}</span>
              {text && (
                <span
                  style={{
                    opacity: 0.8,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  · {text}
                </span>
              )}
              {event.ts && (
                <span className="mono" style={{ opacity: 0.65 }}>
                  {formatShortTime(event.ts)}
                </span>
              )}
            </span>
            <span className="checkpoint-rule-line" />
          </div>
        </SelectableEvent>
      );
    }

    return (
      <SelectableEvent
        eid={event.eid}
        eventType="checkpoint"
        seq={event.seq}
        branch={event.branch}
      >
        <div className="checkpoint-divider-wrap">
          <div className="checkpoint-rule-row">
            <span className="checkpoint-rule-line" />
            <button
              type="button"
              className="checkpoint-pill"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
            >
              <Icon size={12} />
              <span>{kindLabel}</span>
              <span className="mono" style={{ opacity: 0.75 }}>
                · {formatBytes(new TextEncoder().encode(text).length)}
              </span>
              <ChevronRight
                size={12}
                className={open ? "thinking-chevron open" : "thinking-chevron"}
              />
            </button>
            <span className="checkpoint-rule-line" />
          </div>

          {open && (
            <div className="checkpoint-card">
              <MarkdownContent text={text} compact />
            </div>
          )}
        </div>
      </SelectableEvent>
    );
  },
);

CheckpointRow.displayName = "CheckpointRow";
