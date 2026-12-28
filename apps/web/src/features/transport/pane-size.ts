import type { ServerMessage } from "@cairn/contract";
import type { SendPaneSize } from "../../shared/paneSize.ts";
import { createClientRequestId } from "./hello.ts";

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
