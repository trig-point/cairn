import type { ClientMessage, ServerMessage } from "@cairn/contract";
import type { TerminalClient, TerminalView } from "../../shared/fleet/terminals.ts";
import { DisplayHold } from "../../shared/fleet/displayHold.ts";
import { PaneRecentStore } from "../recent-history/index.ts";
import { createClientRequestId } from "./hello.ts";

/** Longer than the sidecar's own open and list deadlines, so its answer arrives first. */
export const REPLY_WAIT_MS = 30_000;

export function createTerminalTransport(send: (text: string) => boolean) {
  const listeners = new Set<() => void>();
  const pending = new Map<string, Readonly<{ settle: (problem: string | null) => void; unconfirmed: string }>>();
  type Open = Readonly<{ id: string; end: (problem: string | null) => void }>;
  const opens = new Map<string, Open>();
  let view: TerminalView;
  const display = new DisplayHold<NonNullable<TerminalView>>();
  let connected = false;
  let listRequestId: string | undefined;
  const publish = (next: TerminalView): void => {
    view = next;
    if (next !== undefined) display.record(next);
    for (const listener of listeners) listener();
  };
  const removeClosed = (message: ServerMessage): void => {
    if (message.type === "terminal.closed" && view !== undefined) publish({ ...view, terminals: view.terminals.filter((terminal) => terminal.id !== message.id) });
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
  const recentStore = new PaneRecentStore();
  const reads = new Map<string, Readonly<{ nodeId: string; paneId: string }>>();
  const readRecent = (nodeId: string, paneId: string): string => {
    const requestId = createClientRequestId("terminal-recent");
    reads.set(requestId, { nodeId, paneId });
    recentStore.begin(requestId, nodeId, paneId);
    if (!connected || !post({ type: "terminal.recent.read", requestId, id: paneId })) recentStore.markNotSent(requestId, "Not sent");
    return requestId;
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
    display,
    canSend: () => connected && view !== undefined && view.denied !== true,
    recent: { store: recentStore, readRecent },
    subscribe(listener) {
      listeners.add(listener);
      askForList();
      return () => { listeners.delete(listener); };
    },
    view: () => view,
    open(fields) {
      const id = crypto.randomUUID();
      const requestId = createClientRequestId("terminal-open");
      if (!connected || !post({ type: "terminal.open", requestId, id, ...fields })) return Promise.resolve("Not sent");
      let end: Open["end"] = () => undefined;
      const answer = new Promise<string | null>((resolve) => {
        // A pending row proves nothing: the sidecar writes it before it asks the machine.
        const timer = setTimeout(() => end("Not confirmed. Check Terminals first."), REPLY_WAIT_MS);
        end = (problem) => {
          clearTimeout(timer);
          opens.delete(requestId);
          resolve(problem);
        };
      });
      opens.set(requestId, { id, end });
      askForList();
      return answer;
    },
    close: (id, stopUpdate) => ask({ type: "terminal.close", requestId: createClientRequestId("terminal-close"), id,
      ...(stopUpdate === undefined ? {} : { stopUpdate }) },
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
      recentStore.markConnectionLost();
      if (view !== undefined) publish(undefined);
    },
    receive(message: ServerMessage): boolean {
      if (message.type === "terminal.list") {
        if (message.requestId !== listRequestId) return true;
        publish({ terminals: message.terminals });
        endListed(message.terminals);
        return true;
      }
      if (message.type === "terminal.recent") {
        const read = reads.get(message.requestId);
        if (read === undefined) return true;
        const { text, truncated, coverage } = message;
        recentStore.receive({ type: "pane.recent", requestId: message.requestId, ...read, text, truncated,
          ...(coverage === undefined ? {} : { coverage }) });
        return true;
      }
      if (message.type !== "terminal.opened" && message.type !== "terminal.closed" && message.type !== "error") return false;
      if (message.requestId === undefined) return false;
      if (recentStore.receive(message)) return true;
      if (message.type === "error" && message.requestId === listRequestId) {
        publish(message.code === "unauthorized" ? { terminals: [], denied: true } : { terminals: view?.terminals ?? [], problem: message.message });
        return true;
      }
      const open = opens.get(message.requestId);
      if (open !== undefined) {
        answerOpen(open, message);
        return true;
      }
      const request = pending.get(message.requestId);
      if (request === undefined) return message.type !== "error";
      removeClosed(message);
      request.settle(message.type === "error" ? message.message : null);
      return true;
    },
  };
}
