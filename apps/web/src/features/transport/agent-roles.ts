import type { AgentRolesRequestMessage, ServerMessage } from "@cairn/contract";

import type { AgentRolesClient, AgentRolesView } from "../../shared/fleet/agent-roles.ts";
import { createClientRequestId } from "./hello.ts";

const REQUEST_DEADLINE_MS = 30_000;

export function createAgentRolesTransport(send: (text: string) => boolean) {
  let view: AgentRolesView = { kind: "loading" };
  let listDue = false;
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
  const listWhenShown = (): void => {
    if (!listDue || listeners.size === 0) return;
    listDue = false;
    request({ action: "list" }).catch((error: unknown) => {
      if (view.kind !== "loading") return;
      console.error("Agent roles did not load", error);
      publish({ kind: "unavailable" });
    });
  };
  const client: AgentRolesClient = {
    subscribe(listener) {
      listeners.add(listener);
      listWhenShown();
      return () => { listeners.delete(listener); };
    },
    view: () => view,
    change: (ref, role) => request(role === null ? { action: "clear", ref } : { action: "set", ref, role }),
  };
  return {
    client,
    connect(): void {
      listDue = true;
      publish({ kind: "loading" });
      listWhenShown();
    },
    disconnect(): void {
      listDue = false;
      for (const finish of [...pending.values()]) finish(new Error("Connection lost"));
      publish({ kind: "unavailable" });
    },
    receive(message: ServerMessage): boolean {
      if (message.type !== "agent.roles.snapshot" && message.type !== "error") return false;
      const finish = message.requestId === undefined ? undefined : pending.get(message.requestId);
      if (message.type === "error") {
        if (finish === undefined) return false;
        // Any refused request, not only the list, shows that the sign-in has expired.
        if (message.code === "unauthorized") publish({ kind: "signed-out" });
        finish(new Error(message.message));
        return true;
      }
      publish({ kind: "ready", entries: message.entries });
      finish?.();
      return true;
    },
  };
}
