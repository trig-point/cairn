import { AGENT_RESTARTS_REQUEST_MILLISECONDS, type ServerMessage } from "@cairn/contract";
import type { AgentRestartsClient, MachineRestarts } from "../../shared/fleet/agent-restarts.ts";
import { createClientRequestId } from "./hello.ts";

export function createAgentRestartsTransport(send: (text: string) => boolean) {
  let connected = false;
  const listeners = new Set<() => void>();
  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    for (const listener of listeners) listener();
  };
  const pending = new Map<string, (reply: MachineRestarts | Error) => void>();
  const request: AgentRestartsClient = (nodeId, dismiss, act) => {
    if (!connected) return Promise.reject(new Error("Not connected"));
    const requestId = createClientRequestId("agent-restarts");
    return new Promise((resolve, reject) => {
      const finish = (reply: MachineRestarts | Error) => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (reply instanceof Error) reject(reply);
        else if (reply.nodeId !== nodeId) reject(new Error("Unexpected reply"));
        else resolve(reply);
      };
      const timer = setTimeout(() => finish(new Error("Request timed out")), AGENT_RESTARTS_REQUEST_MILLISECONDS);
      pending.set(requestId, finish);
      try {
        if (send(JSON.stringify({ type: "agent.restarts.request", requestId, nodeId,
          ...(dismiss === undefined ? {} : { dismiss }), ...act }))) return;
      } catch (error) {
        finish(new Error("Request not sent", { cause: error }));
        return;
      }
      finish(new Error("Request not sent"));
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
      for (const finish of pending.values()) finish(new Error("Disconnected"));
    },
    receive(message: ServerMessage): boolean {
      if (message.type !== "agent.restarts.result" && message.type !== "error") return false;
      const finish = message.requestId === undefined ? undefined : pending.get(message.requestId);
      if (finish === undefined) return false;
      if (message.type === "error") finish(new Error(message.message));
      else finish(message.machines[0] ?? new Error("Unexpected reply"));
      return true;
    },
  };
}
