import React, { createContext, useContext } from "react";
import type { TurnGroup } from "../../lib/conversation";

export interface SelectionSeamValue {
  mode: "none" | "range";
  selectedEids: ReadonlySet<string>;
  toggleEid?: (eid: string, opts?: { shiftKey?: boolean }) => void;
  toggleTurn?: (turnIndex: number, eids: string[]) => void;
  renderTurnGutter?: (turn: TurnGroup) => React.ReactNode;
  renderEventGutter?: (eid: string) => React.ReactNode;
}

const DEFAULT_SEAM: SelectionSeamValue = {
  mode: "none",
  selectedEids: new Set<string>(),
};

export const SelectionSeamContext =
  createContext<SelectionSeamValue>(DEFAULT_SEAM);

export function useSelectionSeam(): SelectionSeamValue {
  return useContext(SelectionSeamContext);
}

export interface SelectableEventProps {
  eid?: string;
  eids?: string[];
  eventType: string;
  seq?: number;
  branch?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Phase-2 Extensibility Seam wrapper.
 * In Phase 1 (mode === "none"), emits stable data-* attributes with zero visual clutter.
 * In Phase 2 (mode === "range"), renders the selection gutter and selected indicator cleanly.
 */
export const SelectableEvent: React.FC<SelectableEventProps> = ({
  eid,
  eids,
  eventType,
  seq,
  branch,
  className,
  children,
}) => {
  const seam = useSelectionSeam();

  let dataSelected: string | undefined;
  if (seam.mode === "range") {
    if (eid) {
      if (seam.selectedEids.has(eid)) dataSelected = "true";
    } else if (eids && eids.length > 0) {
      const selectedCount = eids.filter((id) =>
        seam.selectedEids.has(id),
      ).length;
      if (selectedCount === eids.length) dataSelected = "true";
      else if (selectedCount > 0) dataSelected = "partial";
    }
  }

  return (
    <div
      className={className ? `event-node ${className}` : "event-node"}
      data-eid={eid}
      data-eids={!eid && eids ? eids.join(",") : undefined}
      data-event-type={eventType}
      data-seq={seq}
      data-branch={branch ?? "main"}
      data-selected={dataSelected}
    >
      {seam.mode === "range" && eid && seam.renderEventGutter && (
        <div className="event-gutter">{seam.renderEventGutter(eid)}</div>
      )}
      {children}
    </div>
  );
};
