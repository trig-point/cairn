import type { ClientMessage, ServerMessage } from "@cairn/contract";
import type { TerminalClient, TerminalView } from "../../shared/fleet/terminals.ts";
import { createClientRequestId } from "./hello.ts";

/** Longer than the sidecar's own open and list deadlines, so its answer arrives first. */
const REPLY_WAIT_MS = 30_000;

export function createTerminalTransport(send: (text: string) => boolean) {
  const listeners = new Set<() => void>();
  const pending = new Map<string, Readonly<{ settle: (problem: string | null) => void; unconfirmed: string }>>();
  type Open = Readonly<{ id: string; answer: Promise<string | null>; end: (problem: string | null) => void }>;
  const opens = new Map<string, Open>();
  /** The last open not yet seen open; its ID goes with the same fields, so a retry opens no second terminal. */
  let attempt: Readonly<{ id: string; fields: string }> | undefined;
  const confirmed = (id: string): void => {
    if (attempt?.id === id) attempt = undefined;
  };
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
    // A waiting open asks too, so a reconnect can answer it on a page that shows no list.
    if (!connected || listRequestId !== undefined || (listeners.size === 0 && opens.size === 0)) return;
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
  const endListed = (rows: readonly Readonly<{ id: string; state: string }>[]): void => {
    for (const row of rows) {
      if (row.state !== "open") continue;
      confirmed(row.id);
      for (const open of [...opens.values()]) if (open.id === row.id) open.end(null);
    }
  };
  /** Neither a pending row nor an unconfirmed send is an end; the list or the wait answers those. */
  const answerOpen = (open: Open, message: ServerMessage): void => {
    if (message.type === "error") {
      if (message.code !== "delivery-unconfirmed") open.end(message.message);
    } else if (message.type === "terminal.opened" && message.terminal.state === "open") open.end(null);
  };
  const client: TerminalClient = {
    subscribe(listener) {
      listeners.add(listener);
      askForList();
      return () => { listeners.delete(listener); };
    },
    view: () => view,
    open(fields) {
      const key = JSON.stringify(fields);
      if (attempt?.fields !== key) attempt = { id: crypto.randomUUID(), fields: key };
      const { id } = attempt;
      const running = [...opens.values()].find((open) => open.id === id);
      if (running !== undefined) return running.answer;
      const requestId = createClientRequestId("terminal-open");
      if (!connected || !post({ type: "terminal.open", requestId, id, ...fields })) return Promise.resolve("Not sent");
      let end: Open["end"] = () => undefined;
      const answer = new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => end(view?.terminals.some((row) => row.id === id && row.state === "pending") === true
          ? "Terminal is still opening" : "Terminal open not confirmed"), REPLY_WAIT_MS);
        end = (problem) => {
          clearTimeout(timer);
          opens.delete(requestId);
          resolve(problem);
        };
      });
      opens.set(requestId, { id, answer, end });
      askForList();
      return answer;
    },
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
        if (message.requestId !== listRequestId) return true;
        publish({ terminals: message.terminals });
        endListed(message.terminals);
        return true;
      }
      if (message.type !== "terminal.opened" && message.type !== "terminal.closed" && message.type !== "error") return false;
      if (message.requestId === undefined) return false;
      if (message.type === "error" && message.requestId === listRequestId) {
        publish(message.code === "unauthorized" ? undefined : { terminals: view?.terminals ?? [], problem: message.message });
        return true;
      }
      if (message.type === "terminal.opened" && message.terminal.state === "open") confirmed(message.terminal.id);
      const open = opens.get(message.requestId);
      if (open !== undefined) {
        answerOpen(open, message);
        return true;
      }
      const request = pending.get(message.requestId);
      if (request === undefined) return message.type !== "error";
      request.settle(message.type === "error" ? message.message : null);
      return true;
    },
  };
}
