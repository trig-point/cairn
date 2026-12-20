import { createContext, createElement, useContext, type ReactNode } from "react";

import type { PaneReadCoverage, ServerMessage } from "@cairn/contract";

/**
 * One pane's recent-rows read, as the page knows it. A refusal keeps its code and reason, and a
 * read that never left the page is kept apart from one whose answer was lost, so neither can be
 * shown as an empty history.
 */
export type PaneRecentState =
  | { readonly kind: "pending" }
  | {
    readonly kind: "rows";
    readonly rows: readonly string[];
    readonly truncated: boolean;
    /** What the machine proved about older rows; absent from a connector that predates it. */
    readonly coverage?: PaneReadCoverage;
  }
  | { readonly kind: "refused"; readonly code: string; readonly message: string }
  | { readonly kind: "not-sent"; readonly reason: string }
  | { readonly kind: "no-answer"; readonly reason: string };

type PaneKey = `${string}\u0000${string}`;

function paneKey(nodeId: string, paneId: string): PaneKey {
  return `${nodeId}\u0000${paneId}`;
}

// Drawing sequences are removed rather than drawn: the view is plain text to read and copy, and a
// second terminal emulator would need its own size and reflow the rows it was given.
const terminalSequencePattern = new RegExp(
  [
    "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
    "\\u001b\\[[0-?]*[ -/]*[@-~]",
    "\\u001b[ -/]+[0-~]",
    "\\u001b[@-Z\\\\-_]",
    "[\\u0000-\\u0008\\u000b-\\u001f\\u007f]",
  ].join("|"),
  "gu",
);

/** The daemon's recent text as display rows: CRLF-separated, drawing sequences removed. */
export function recentRowsFromText(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const rows = text.split(/\r?\n/u).map((row) => row.replace(terminalSequencePattern, ""));
  // A final row separator ends the last row rather than starting an empty one.
  if (rows.length > 0 && rows[rows.length - 1] === "" && /\r?\n$/u.test(text)) {
    rows.pop();
  }
  return rows;
}

interface TrackedRead {
  readonly key: PaneKey;
  readonly nodeId: string;
  readonly paneId: string;
  state: PaneRecentState;
}

export class PaneRecentStore {
  readonly #reads = new Map<string, TrackedRead>();
  readonly #requestIdsByPane = new Map<PaneKey, string>();
  readonly #listeners = new Set<() => void>();

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public get(nodeId: string, paneId: string): PaneRecentState | undefined {
    const requestId = this.#requestIdsByPane.get(paneKey(nodeId, paneId));
    return requestId === undefined ? undefined : this.#reads.get(requestId)?.state;
  }

  /** Starts a read for the pane; an earlier read of the same pane can no longer settle it. */
  public begin(requestId: string, nodeId: string, paneId: string): void {
    const key = paneKey(nodeId, paneId);
    const previousRequestId = this.#requestIdsByPane.get(key);
    if (previousRequestId !== undefined) {
      this.#reads.delete(previousRequestId);
    }
    this.#reads.set(requestId, { key, nodeId, paneId, state: { kind: "pending" } });
    this.#requestIdsByPane.set(key, requestId);
    this.#publish();
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "pane.recent" && message.type !== "error") {
      return false;
    }
    if (message.requestId === undefined) {
      return false;
    }
    const read = this.#reads.get(message.requestId);
    if (read === undefined || read.state.kind !== "pending") {
      return false;
    }
    if (message.type === "pane.recent") {
      if (message.nodeId !== read.nodeId || message.paneId !== read.paneId) {
        read.state = {
          kind: "refused",
          code: "wrong-pane",
          message: `the answer named pane ${message.paneId} on ${message.nodeId}, not the pane that was read`,
        };
      } else {
        read.state = {
          kind: "rows",
          rows: recentRowsFromText(message.text),
          truncated: message.truncated,
          ...(message.coverage === undefined ? {} : { coverage: message.coverage }),
        };
      }
    } else {
      read.state = { kind: "refused", code: message.code, message: message.message };
    }
    this.#publish();
    return true;
  }

  public markNotSent(requestId: string, reason: string): boolean {
    return this.#settlePending(requestId, { kind: "not-sent", reason });
  }

  public markConnectionLost(reason = "the connection closed before the machine answered"): void {
    let changed = false;
    for (const read of this.#reads.values()) {
      if (read.state.kind === "pending") {
        read.state = { kind: "no-answer", reason };
        changed = true;
      }
    }
    if (changed) {
      this.#publish();
    }
  }

  public reset(): void {
    this.#reads.clear();
    this.#requestIdsByPane.clear();
    this.#publish();
  }

  #settlePending(requestId: string, state: PaneRecentState): boolean {
    const read = this.#reads.get(requestId);
    if (read === undefined || read.state.kind !== "pending") {
      return false;
    }
    read.state = state;
    this.#publish();
    return true;
  }

  #publish(): void {
    for (const listener of this.#listeners) listener();
  }
}

export interface PaneRecentTransportContextValue {
  readonly store: PaneRecentStore;
  /** Sends a recent read for the pane and returns its request ID, or null when none was begun. */
  readonly readRecent: (nodeId: string, paneId: string) => string | null;
}

/** A reader for a page with no sidecar connection: each read is shown as never sent. */
export function unconnectedRecentReader(store: PaneRecentStore): PaneRecentTransportContextValue["readRecent"] {
  let requestCount = 0;
  return (nodeId, paneId) => {
    requestCount += 1;
    const requestId = `pane-recent-unconnected-${String(requestCount)}`;
    store.begin(requestId, nodeId, paneId);
    store.markNotSent(requestId, "this page has no sidecar connection");
    return requestId;
  };
}

const offlineStore = new PaneRecentStore();
const offlinePaneRecentTransport: PaneRecentTransportContextValue = {
  store: offlineStore,
  readRecent: unconnectedRecentReader(offlineStore),
};

const PaneRecentTransportContext = createContext<PaneRecentTransportContextValue>(offlinePaneRecentTransport);

export function PaneRecentProvider({
  value,
  children,
}: {
  value: PaneRecentTransportContextValue;
  children: ReactNode;
}): React.JSX.Element {
  return createElement(PaneRecentTransportContext.Provider, { value }, children);
}

export function usePaneRecentTransport(): PaneRecentTransportContextValue {
  return useContext(PaneRecentTransportContext);
}
