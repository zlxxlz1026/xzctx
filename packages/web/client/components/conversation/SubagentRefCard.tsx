import React from "react";
import { ArrowRight, GitBranch } from "lucide-react";
import type { ManifestEntry, SubagentRefEvent } from "../../lib/types";
import { getAgentMeta } from "../../lib/agents";
import {
  formatBytes,
  formatCount,
  parseSubagentSummary,
} from "../../lib/format";
import { SelectableEvent } from "./SelectionSeam";

export interface SubagentRefCardProps {
  event: SubagentRefEvent;
  agent: string;
  childEntry?: ManifestEntry;
  onOpenSubagent: (ref: SubagentRefEvent, childEntry?: ManifestEntry) => void;
}

export const SubagentRefCard: React.FC<SubagentRefCardProps> = React.memo(
  ({ event, agent, childEntry, onOpenSubagent }) => {
    const agentMeta = getAgentMeta(childEntry?.agent ?? agent);
    const display = parseSubagentSummary(event, childEntry);

    const statusTone =
      event.status === "failed"
        ? "err"
        : event.status === "running"
          ? "warn"
          : "ok";

    return (
      <SelectableEvent
        eid={event.eid}
        eventType="subagent_ref"
        seq={event.seq}
        branch={event.branch}
      >
        <button
          type="button"
          className="subagent-card"
          style={
            {
              "--subagent-accent": agentMeta.colorVar,
            } as React.CSSProperties
          }
          onClick={() => onOpenSubagent(event, childEntry)}
        >
          <div className="subagent-card-top">
            <span className="subagent-card-badges">
              <span className="role-pill">
                <GitBranch size={11} />
                <span>{display.role}</span>
              </span>
              {event.status && (
                <span className="status-badge" data-tone={statusTone}>
                  {event.status}
                </span>
              )}
              {display.badges.map((b, idx) => (
                <span
                  key={`${b.label}-${idx}`}
                  className="status-badge"
                  data-tone={b.tone}
                >
                  {b.label}
                </span>
              ))}
            </span>

            <span className="subagent-inspect-cta">
              <span>Inspect subagent</span>
              <ArrowRight size={13} className="subagent-inspect-arrow" />
            </span>
          </div>

          <div className="subagent-card-title">{display.title}</div>

          {display.preview && (
            <div className="subagent-card-preview">{display.preview}</div>
          )}

          {childEntry && (
            <div className="subagent-card-foot">
              {[
                childEntry.model,
                formatCount(childEntry.stats.turns, "turn"),
                formatCount(childEntry.stats.tool_calls, "tool"),
                formatBytes(childEntry.file_bytes),
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          )}
        </button>
      </SelectableEvent>
    );
  },
);

SubagentRefCard.displayName = "SubagentRefCard";
