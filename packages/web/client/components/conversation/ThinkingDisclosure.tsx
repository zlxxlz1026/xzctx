import React, { useState } from "react";
import { ChevronRight, Lock, Sparkles } from "lucide-react";
import type { ThinkingEvent } from "../../lib/types";
import { SelectableEvent } from "./SelectionSeam";
import { MarkdownContent } from "./MarkdownContent";

export interface ThinkingDisclosureProps {
  events: ThinkingEvent[];
  mergedText: string;
  preview: string;
  redacted: boolean;
  eids: string[];
  branch?: string;
}

export const ThinkingDisclosure: React.FC<ThinkingDisclosureProps> = React.memo(
  ({ events, mergedText, preview, redacted, eids, branch }) => {
    const [open, setOpen] = useState(false);
    const singleEvent = events.length === 1 ? events[0] : undefined;

    if (redacted) {
      return (
        <SelectableEvent
          eid={singleEvent?.eid}
          eids={singleEvent ? undefined : eids}
          eventType={singleEvent ? "thinking" : "thinking_group"}
          seq={singleEvent?.seq}
          branch={branch ?? singleEvent?.branch}
        >
          <div className="thinking-redacted">
            <Lock size={12} />
            <span>Thought redacted by provider</span>
          </div>
        </SelectableEvent>
      );
    }

    if (!mergedText) return null;

    return (
      <SelectableEvent
        eid={singleEvent?.eid}
        eids={singleEvent ? undefined : eids}
        eventType={singleEvent ? "thinking" : "thinking_group"}
        seq={singleEvent?.seq}
        branch={branch ?? singleEvent?.branch}
      >
        <div className="thinking-block">
          <button
            type="button"
            className="thinking-trigger"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            <Sparkles size={13} style={{ flexShrink: 0 }} />
            <span className="thinking-label">Thought</span>
            {!open && preview && (
              <span className="thinking-preview">{preview}</span>
            )}
            <ChevronRight
              size={14}
              className={open ? "thinking-chevron open" : "thinking-chevron"}
            />
          </button>

          {open && (
            <div className="thinking-body">
              <MarkdownContent text={mergedText} compact />
            </div>
          )}
        </div>
      </SelectableEvent>
    );
  },
);

ThinkingDisclosure.displayName = "ThinkingDisclosure";
