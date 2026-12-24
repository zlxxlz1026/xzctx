import React, { createContext, useContext } from "react";
import type { TurnGroup } from "../../lib/conversation";

export interface SelectionSeamValue {
  mode: "none" | "range";
  selectedEids: ReadonlySet<string>;
  toggleEid?: (eid: string, opts?: { shiftKey?: boolean }) => void;
  toggleEids?: (eids: string[]) => void;
  toggleTurn?: (turn: TurnGroup, opts?: { shiftKey?: boolean }) => void;
  /** Quick-entry affordance from hover state when mode === "none" */
  startSelectionWithTurn?: (turnIndex: number) => void;
  renderTurnGutter?: (turn: TurnGroup) => React.ReactNode;
  renderEventGutter?: (eid: string) => React.ReactNode;
  renderBlockGutter?: (eids: string[], eventType: string) => React.ReactNode;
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
 * Phase-2 Selection Seam wrapper.
 * In reading mode (mode === "none"), emits stable data-* attributes with zero visual clutter.
 * In range selection mode (mode === "range"), renders clean block selection controls and highlights.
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

  const resolvedEids = eid ? [eid] : (eids ?? []);

  let dataSelected: string | undefined;
  if (seam.mode === "range" && resolvedEids.length > 0) {
    const selectedCount = resolvedEids.filter((id) =>
      seam.selectedEids.has(id),
    ).length;
    if (selectedCount === resolvedEids.length) dataSelected = "true";
    else if (selectedCount > 0) dataSelected = "partial";
  }

  const gutterNode =
    seam.mode === "range" && resolvedEids.length > 0
      ? seam.renderBlockGutter
        ? seam.renderBlockGutter(resolvedEids, eventType)
        : eid && seam.renderEventGutter
          ? seam.renderEventGutter(eid)
          : null
      : null;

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
      {gutterNode && <div className="event-gutter">{gutterNode}</div>}
      {children}
    </div>
  );
};
