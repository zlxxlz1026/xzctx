import React from "react";
import type { RenderBlock, TurnGroup } from "../../lib/conversation";
import type { ManifestEntry, SubagentRefEvent } from "../../lib/types";
import { useSelectionSeam } from "./SelectionSeam";
import { UserCard } from "./UserCard";
import { AssistantBlock } from "./AssistantBlock";
import { ThinkingDisclosure } from "./ThinkingDisclosure";
import { ActivityGroup } from "./ActivityGroup";
import { SubagentRefCard } from "./SubagentRefCard";
import { CheckpointRow } from "./CheckpointRow";
import { AltBranchBlock } from "./AltBranchBlock";

export interface TurnGroupViewProps {
  turn: TurnGroup;
  agent: string;
  sessionModel?: string;
  childrenById: ReadonlyMap<string, ManifestEntry>;
  onOpenSubagent: (ref: SubagentRefEvent, childEntry?: ManifestEntry) => void;
  globalExpandAlt?: boolean;
  variant?: "canvas" | "drawer";
  highlighted?: boolean;
}

function renderBlockList(
  blocks: RenderBlock[],
  opts: {
    turnIndex: number;
    agent: string;
    sessionModel?: string;
    childrenById: ReadonlyMap<string, ManifestEntry>;
    onOpenSubagent: (ref: SubagentRefEvent, childEntry?: ManifestEntry) => void;
    globalExpandAlt?: boolean;
    branchContext?: string;
  },
): React.ReactNode {
  let seenAssistant = false;
  let prevAssistantModel: string | undefined;

  return blocks.map((block, idx) => {
    switch (block.kind) {
      case "user":
        return (
          <UserCard
            key={`u-${block.event.eid}`}
            event={block.event}
            turnIndex={opts.turnIndex}
          />
        );

      case "assistant": {
        const model = block.event.model ?? opts.sessionModel;
        const showAttribution =
          !seenAssistant || (model !== undefined && model !== prevAssistantModel);
        seenAssistant = true;
        prevAssistantModel = model;

        return (
          <AssistantBlock
            key={`a-${block.event.eid}`}
            event={block.event}
            agent={opts.agent}
            sessionModel={opts.sessionModel}
            showAttribution={showAttribution}
          />
        );
      }

      case "thinking_group":
        return (
          <ThinkingDisclosure
            key={`t-${block.eids[0] ?? idx}`}
            events={block.events}
            mergedText={block.mergedText}
            preview={block.preview}
            redacted={block.redacted}
            eids={block.eids}
            branch={opts.branchContext}
          />
        );

      case "activity_group":
        return (
          <ActivityGroup
            key={`act-${block.eids[0] ?? idx}`}
            items={block.items}
            errorCount={block.errorCount}
            summaryLabel={block.summaryLabel}
            categoryCounts={block.categoryCounts}
            eids={block.eids}
            branch={opts.branchContext}
          />
        );

      case "subagent_ref": {
        const childEntry = opts.childrenById.get(block.event.child_id);
        return (
          <SubagentRefCard
            key={`sub-${block.event.eid}`}
            event={block.event}
            agent={opts.agent}
            childEntry={childEntry}
            onOpenSubagent={opts.onOpenSubagent}
          />
        );
      }

      case "checkpoint":
        return (
          <CheckpointRow
            key={`cp-${block.event.eid}`}
            event={block.event}
          />
        );

      case "alt_branch":
        return (
          <AltBranchBlock
            key={`alt-${block.eids[0] ?? idx}`}
            eventCount={block.eventCount}
            eids={block.eids}
            globalExpand={opts.globalExpandAlt}
            renderContent={() =>
              renderBlockList(block.blocks, {
                ...opts,
                branchContext: "alt",
              })
            }
          />
        );
    }
  });
}

export const TurnGroupView: React.FC<TurnGroupViewProps> = React.memo(
  ({
    turn,
    agent,
    sessionModel,
    childrenById,
    onOpenSubagent,
    globalExpandAlt,
    variant = "canvas",
    highlighted = false,
  }) => {
    const seam = useSelectionSeam();
    let turnSelected: string | undefined;
    if (seam.mode === "range" && turn.allEids.length > 0) {
      const count = turn.allEids.filter((id) =>
        seam.selectedEids.has(id),
      ).length;
      if (count === turn.allEids.length) turnSelected = "true";
      else if (count > 0) turnSelected = "partial";
    }

    const classes = [
      "turn-group",
      variant === "drawer" ? "drawer-variant" : "",
      highlighted ? "turn-highlight-pulse" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <section
        className={classes}
        data-turn-index={turn.turnIndex}
        data-turn-start-eid={turn.firstEid}
        data-turn-end-eid={turn.lastEid}
        data-selected={turnSelected}
      >
        {seam.mode === "range" && seam.renderTurnGutter && (
          <div className="event-gutter">{seam.renderTurnGutter(turn)}</div>
        )}
        {renderBlockList(turn.blocks, {
          turnIndex: turn.turnIndex,
          agent,
          sessionModel,
          childrenById,
          onOpenSubagent,
          globalExpandAlt,
        })}
      </section>
    );
  },
);

TurnGroupView.displayName = "TurnGroupView";
