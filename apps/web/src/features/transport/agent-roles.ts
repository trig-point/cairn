import type { AgentRolesRequestMessage, ServerMessage } from "@cairn/contract";

import type { AgentRolesClient, AgentRolesView } from "../../shared/fleet/agent-roles.ts";
import { createClientRequestId } from "./hello.ts";

const REQUEST_DEADLINE_MS = 30_000;

export function createAgentRolesTransport(send: (text: string) => boolean) {
  let view: AgentRolesView = { kind: "unavailable" };
  const listeners = new Set<() => void>();
  const publish = (next: AgentRolesView): void => {
    view = next;
    for (const listener of listeners) listener();
  };
  const pending = new Map<string, (failure?: Error) => void>();
  const request = (operation: AgentRolesRequestMessage["operation"]): Promise<void> => {
    const requestId = createClientRequestId("agent-roles");
    return new Promise((resolve, reject) => {
      const finish = (failure?: Error): void => {
        clearTimeout(timer);
        pending.delete(requestId);
        if (failure === undefined) resolve();
        else reject(failure);
      };
      const timer = setTimeout(() => finish(new Error("Role request timed out")), REQUEST_DEADLINE_MS);
      pending.set(requestId, finish);
      try {
        if (!send(JSON.stringify({ type: "agent.roles.request", requestId, operation }))) finish(new Error("Not connected"));
      } catch (error) {
        finish(new Error("Not connected", { cause: error }));
      }
    });
  };
  const client: AgentRolesClient = {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    view: () => view,
    change: (ref, role) => request(role === null ? { action: "clear", ref } : { action: "set", ref, role }),
  };
  return {
    client,
    connect(): void {
      request({ action: "list" }).catch((error: Error) => {
        publish({ kind: error.cause === "unauthorized" ? "signed-out" : "unavailable", reason: error.message });
      });
    },
    disconnect(): void {
      for (const finish of [...pending.values()]) finish(new Error("Connection lost"));
      publish({ kind: "unavailable" });
    },
    receive(message: ServerMessage): boolean {
      if (message.type !== "agent.roles.snapshot" && message.type !== "error") return false;
      const finish = message.requestId === undefined ? undefined : pending.get(message.requestId);
      if (message.type === "error") {
        finish?.(new Error(message.message, { cause: message.code }));
        return finish !== undefined;
      }
      publish({ kind: "ready", entries: message.entries });
      finish?.();
      return true;
    },
  };
}
