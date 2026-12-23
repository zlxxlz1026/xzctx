import React from "react";
import type { AssistantEvent } from "../../lib/types";
import { getAgentMeta } from "../../lib/agents";
import { formatShortTime } from "../../lib/format";
import { SelectableEvent } from "./SelectionSeam";
import { MarkdownContent } from "./MarkdownContent";

export interface AssistantBlockProps {
  event: AssistantEvent;
  agent: string;
  sessionModel?: string;
  showAttribution: boolean;
}

export const AssistantBlock: React.FC<AssistantBlockProps> = React.memo(
  ({ event, agent, sessionModel, showAttribution }) => {
    const agentMeta = getAgentMeta(agent);
    const displayModel = event.model ?? sessionModel;
    const isSyntheticEmpty =
      event.model === "<synthetic>" &&
      event.text.trim() === "No response requested.";

    return (
      <SelectableEvent
        eid={event.eid}
        eventType="assistant"
        seq={event.seq}
        branch={event.branch}
      >
        <div className="assistant-block">
          {showAttribution && (
            <div className="assistant-attribution">
              <span
                className="agent-dot"
                style={{ backgroundColor: agentMeta.colorVar }}
              />
              <span className="assistant-agent-name">{agentMeta.label}</span>
              {displayModel && displayModel !== "<synthetic>" && (
                <span className="assistant-model">{displayModel}</span>
              )}
              {event.ts && (
                <span className="assistant-model">
                  · {formatShortTime(event.ts)}
                </span>
              )}
            </div>
          )}

          {isSyntheticEmpty ? (
            <div className="assistant-synthetic">No response requested.</div>
          ) : (
            <MarkdownContent text={event.text} />
          )}
        </div>
      </SelectableEvent>
    );
  },
);

AssistantBlock.displayName = "AssistantBlock";
