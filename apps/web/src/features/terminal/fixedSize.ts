import { createContext } from "react";
import { PINNED_PANE_SIZE, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import { createClientRequestId } from "../transport/hello.ts";
import type { PaneGeometry } from "./state-machine.ts";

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

/** The grid a view of a kept pane draws: the machine's own only when the size cannot be kept. */
export function keptGrid(state: PaneSizeState, native: PaneGeometry | undefined): PaneGeometry | undefined {
  if (!keepsSize(state)) return undefined;
  const kept = { width: PINNED_PANE_SIZE.columns, height: PINNED_PANE_SIZE.rows };
  return state === "cannot-keep" ? native ?? kept : kept;
}

/** Sends the switch's presses and matches each answer to its press. */
export function createPaneSizeSender(send: (payload: string) => boolean) {
  const waiting = new Map<string, (saved: boolean) => void>();
  const press: SendPaneSize = (target, keep) => {
    const requestId = createClientRequestId("pane-size");
    if (!send(JSON.stringify({ type: "agent.pane-size.set", requestId, ...target, keep }))) return Promise.resolve(false);
    return new Promise((resolve) => { waiting.set(requestId, resolve); });
  };
  /** True when the message answered a press. */
  const receive = (message: ServerMessage): boolean => {
    if (message.type !== "agent.pane-size.set.result" && message.type !== "error") return false;
    const resolve = waiting.get(message.requestId ?? "");
    if (resolve === undefined) return false;
    waiting.delete(message.requestId!);
    resolve(message.type !== "error" && message.outcome === "done");
    return true;
  };
  return { press, receive };
}
