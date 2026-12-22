import type { ClientMessage, ServerMessage } from "@cairn/contract";
import type { TerminalClient, TerminalView } from "../../shared/fleet/terminals.ts";
import { createClientRequestId } from "./hello.ts";

/** Longer than the sidecar's own open and list deadlines, so its answer arrives first. */
const REPLY_WAIT_MS = 30_000;

export function createTerminalTransport(send: (text: string) => boolean) {
  const listeners = new Set<() => void>();
  const pending = new Map<string, Readonly<{ settle: (problem: string | null) => void; unconfirmed: string }>>();
  let view: TerminalView;
  let connected = false;
  let listRequestId: string | undefined;
  const publish = (next: TerminalView): void => {
    view = next;
    for (const listener of listeners) listener();
  };
  const post = (message: ClientMessage): boolean => {
    try {
      return send(JSON.stringify(message));
    } catch (error: unknown) {
      console.error("Terminal request could not be sent", error);
      return false;
    }
  };
  /** Asked only once a page shows terminals, so a connection sends nothing for the others. */
  const askForList = (): void => {
    if (!connected || listRequestId !== undefined || listeners.size === 0) return;
    listRequestId = createClientRequestId("terminal-list");
    post({ type: "terminal.list.subscribe", requestId: listRequestId });
  };
  const ask = (message: ClientMessage & Readonly<{ requestId: string }>, unconfirmed: string): Promise<string | null> =>
    new Promise((resolve) => {
      const settle = (problem: string | null): void => {
        clearTimeout(timer);
        pending.delete(message.requestId);
        resolve(problem);
      };
      const timer = setTimeout(() => settle(unconfirmed), REPLY_WAIT_MS);
      pending.set(message.requestId, { settle, unconfirmed });
      if (!connected || !post(message)) settle("Not sent");
    });
  const client: TerminalClient = {
    subscribe(listener) {
      listeners.add(listener);
      askForList();
      return () => { listeners.delete(listener); };
    },
    view: () => view,
    open: (fields) => ask({ type: "terminal.open", requestId: createClientRequestId("terminal-open"), ...fields },
      "Terminal open not confirmed"),
    close: (id) => ask({ type: "terminal.close", requestId: createClientRequestId("terminal-close"), id },
      "Terminal close not confirmed"),
  };
  return {
    client,
    connect(): void {
      connected = true;
      listRequestId = undefined;
      askForList();
    },
    disconnect(): void {
      connected = false;
      listRequestId = undefined;
      for (const request of [...pending.values()]) request.settle(request.unconfirmed);
      if (view !== undefined) publish(undefined);
    },
    receive(message: ServerMessage): boolean {
      if (message.type === "terminal.list") {
        if (message.requestId === listRequestId) publish({ terminals: message.terminals });
        return true;
      }
      if (message.type !== "terminal.opened" && message.type !== "terminal.closed" && message.type !== "error") return false;
      if (message.requestId === undefined) return false;
      if (message.type === "error" && message.requestId === listRequestId) {
        publish(message.code === "unauthorized" ? undefined : { terminals: view?.terminals ?? [], problem: message.message });
        return true;
      }
      const request = pending.get(message.requestId);
      if (request === undefined) return message.type !== "error";
      // A pending row is not an end: the attempt keeps its ID until the terminal is open.
      request.settle(message.type === "error" ? message.message
        : message.type === "terminal.opened" && message.terminal.state === "pending" ? "Terminal is still opening" : null);
      return true;
    },
  };
}
