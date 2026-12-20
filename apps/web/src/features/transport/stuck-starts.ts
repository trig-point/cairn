import type { ServerMessage } from "@cairn/contract";
import type { StuckStartsClient, StuckStartsReply } from "../../shared/fleet/stuck-starts.ts";
import { createClientRequestId } from "./hello.ts";

export function createStuckStartsTransport(send: (text: string) => boolean) {
  let connected = false;
  const listeners = new Set<() => void>();
  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    for (const listener of listeners) listener();
  };
  const pending = new Map<string, (reply: StuckStartsReply | Error) => void>();
  const request: StuckStartsClient = (command) => {
    if (!connected) return Promise.reject(new Error("Stuck starts unavailable"));
    const requestId = createClientRequestId("stuck-starts");
    const message = command.type === "agent.spawn.release"
      ? { ...command, requestId, checkPane: true }
      : { ...command, requestId };
    return new Promise((resolve, reject) => {
      const finish = (reply: StuckStartsReply | Error) => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (reply instanceof Error) reject(reply);
        else if (reply.nodeId !== command.nodeId
          || (command.type === "agent.spawn.release" && (reply.type !== "agent.spawn.release.result"
            || reply.startAttemptId !== command.startAttemptId))
          || (command.type === "agent.spawn.stuck.list" && reply.type !== "agent.spawn.stuck.listed")) {
          reject(new Error("Unexpected stuck starts reply"));
        } else resolve(reply);
      };
      const timer = setTimeout(() => finish(new Error("Stuck starts request timed out")), 30_000);
      pending.set(requestId, finish);
      try {
        if (send(JSON.stringify(message))) return;
      } catch (error) {
        finish(new Error("Stuck starts request failed", { cause: error }));
        return;
      }
      finish(new Error("Stuck starts request failed"));
    });
  };
  return {
    request,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    available: () => connected,
    connect() { setConnected(true); },
    disconnect() {
      setConnected(false);
      for (const finish of pending.values()) finish(new Error("Disconnected from stuck starts"));
    },
    receive(message: ServerMessage): boolean {
      if (message.type !== "agent.spawn.stuck.listed" && message.type !== "agent.spawn.release.result" && message.type !== "error") return false;
      const finish = message.requestId === undefined ? undefined : pending.get(message.requestId);
      if (finish === undefined) return false;
      finish(message.type === "error" ? new Error(message.message) : message);
      return true;
    },
  };
}
