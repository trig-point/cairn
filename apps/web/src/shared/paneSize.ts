import { createContext } from "react";
import type { AgentStateMessage } from "@cairn/contract";

export type PaneSizeState = AgentStateMessage["paneSize"];

/** Resolves false when the host did not save the setting. */
export type SendPaneSize = (target: Readonly<{ nodeId: string; paneId: string; cairnAgentId: string }>, keep: boolean) => Promise<boolean>;

export const PaneSizeContext = createContext<SendPaneSize | null>(null);

/** True while the host keeps this pane's size, so a view sends none of its own. */
export function keepsSize(state: PaneSizeState): boolean {
  return state === "kept" || state === "setting" || state === "cannot-keep";
}

/** The line beside the switch. A press that was not saved belongs to the agent it was made for. */
export function fixedSizeNotice(state: PaneSizeState, notSavedFor: string | undefined, agent: string): string | undefined {
  if (notSavedFor === agent) return "Not saved";
  if (state === "unavailable") return "Not available on the host";
  return state === "cannot-keep" ? "Can't keep the size." : undefined;
}
