import React, { useEffect, useState } from "react";
import { ChevronRight, GitFork } from "lucide-react";
import { SelectableEvent } from "./SelectionSeam";

export interface AltBranchBlockProps {
  eventCount: number;
  eids: string[];
  globalExpand?: boolean;
  renderContent: () => React.ReactNode;
}

export const AltBranchBlock: React.FC<AltBranchBlockProps> = React.memo(
  ({ eventCount, eids, globalExpand, renderContent }) => {
    const [open, setOpen] = useState(Boolean(globalExpand));

    useEffect(() => {
      if (globalExpand !== undefined) {
        setOpen(globalExpand);
      }
    }, [globalExpand]);

    return (
      <SelectableEvent
        eids={eids}
        eventType="alt_branch"
        branch="alt"
      >
        <div className="alt-branch-box">
          <button
            type="button"
            className="alt-branch-trigger"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            <span
              style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
            >
              <GitFork size={13} />
              <span>Alternate branch (rewound)</span>
              <span className="alt-tag">ALT</span>
              <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>
                {eventCount} {eventCount === 1 ? "event" : "events"}
              </span>
            </span>
            <ChevronRight
              size={14}
              className={open ? "thinking-chevron open" : "thinking-chevron"}
            />
          </button>

          {open && <div className="alt-branch-content">{renderContent()}</div>}
        </div>
      </SelectableEvent>
    );
  },
);

AltBranchBlock.displayName = "AltBranchBlock";
