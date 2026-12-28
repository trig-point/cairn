import { createContext } from "react";
import { PINNED_PANE_SIZE, type AgentStateMessage } from "@cairn/contract";
import type { PaneGeometry } from "./state-machine.ts";

export type PaneSizeState = AgentStateMessage["paneSize"];

export type SendPaneSize = (target: Readonly<{ nodeId: string; paneId: string; cairnAgentId: string }>, keep: boolean) => void;

export const PaneSizeContext = createContext<SendPaneSize | null>(null);

/** True while the host keeps this pane's size, so a view sends none of its own. */
export function keepsSize(state: PaneSizeState): boolean {
  return state === "kept" || state === "setting" || state === "cannot-keep";
}

/** The grid a view of a kept pane draws: the machine's own only when the size cannot be kept. */
export function keptGrid(state: PaneSizeState, native: PaneGeometry | undefined): PaneGeometry | undefined {
  if (!keepsSize(state)) return undefined;
  const kept = { width: PINNED_PANE_SIZE.columns, height: PINNED_PANE_SIZE.rows };
  return state === "cannot-keep" ? native ?? kept : kept;
}
