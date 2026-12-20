import type { DirectoryListingMessage, DirectoryResolvedMessage, ServerMessage } from "@cairn/contract";
import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from "react";
import { PastConversationsStore, type PastConversationsState, type SessionListKind } from "./pastConversations.ts";

export type DirectoryRequestState =
  | { readonly kind: "pending" }
  | { readonly kind: "listing"; readonly listing: DirectoryListingMessage }
  | { readonly kind: "error"; readonly code: string; readonly message: string }
  | { readonly kind: "unknown"; readonly message: string };

export type DirectoryResolveState =
  | { readonly kind: "pending" }
  | { readonly kind: "resolved"; readonly response: DirectoryResolvedMessage }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "unknown"; readonly message: string };

export type DirectoryKey = `${string}:${string}`;

export class DirectoryListingStore {
  readonly #requests = new Map<string, { key: DirectoryKey; state: DirectoryRequestState }>();
  readonly #requestIdsByKey = new Map<DirectoryKey, string>();
  readonly #listeners = new Set<() => void>();

  public get trackedRequestCount(): number {
    return this.#requests.size;
  }

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public get(nodeId: string, relativePath: string): DirectoryRequestState | undefined {
    const key: DirectoryKey = `${nodeId}:${relativePath}`;
    const requestId = this.#requestIdsByKey.get(key);
    return requestId === undefined ? undefined : this.#requests.get(requestId)?.state;
  }

  public begin(requestId: string, nodeId: string, relativePath: string): void {
    const key: DirectoryKey = `${nodeId}:${relativePath}`;
    const reusedRequest = this.#requests.get(requestId);
    if (reusedRequest !== undefined) this.#requestIdsByKey.delete(reusedRequest.key);
    const previousRequestId = this.#requestIdsByKey.get(key);
    if (previousRequestId !== undefined) this.#requests.delete(previousRequestId);
    this.#requests.set(requestId, { key, state: { kind: "pending" } });
    this.#requestIdsByKey.set(key, requestId);
    this.#publish();
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "directory.listing" && message.type !== "error") return false;
    if (message.requestId === undefined) return false;
    const request = this.#requests.get(message.requestId);
    if (request === undefined || request.state.kind !== "pending") return false;
    if (message.type === "directory.listing") {
      request.state = { kind: "listing", listing: message };
    } else {
      request.state = { kind: "error", code: message.code, message: message.message };
    }
    this.#publish();
    return true;
  }

  public markConnectionLost(reason = "connection lost while listing"): void {
    for (const request of this.#requests.values()) {
      if (request.state.kind === "pending") request.state = { kind: "unknown", message: reason };
    }
    this.#publish();
  }

  public markRequestUnknown(requestId: string, reason: string): boolean {
    const request = this.#requests.get(requestId);
    if (request === undefined || request.state.kind !== "pending") return false;
    request.state = { kind: "unknown", message: reason };
    this.#publish();
    return true;
  }

  public clear(): void {
    this.#requests.clear();
    this.#requestIdsByKey.clear();
    this.#publish();
  }

  public reset(reason = "session reset while listing"): void {
    const pendingRequests = [...this.#requests.entries()]
      .filter(([, request]) => request.state.kind === "pending");
    this.#requests.clear();
    this.#requestIdsByKey.clear();
    for (const [requestId, request] of pendingRequests) {
      this.#requests.set(requestId, { key: request.key, state: { kind: "unknown", message: reason } });
      this.#requestIdsByKey.set(request.key, requestId);
    }
    this.#publish();
  }

  #publish(): void {
    for (const listener of this.#listeners) listener();
  }
}

export class DirectoryResolveStore {
  readonly #requests = new Map<string, DirectoryResolveState>();
  readonly #listeners = new Set<() => void>();

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public get(requestId: string): DirectoryResolveState | undefined {
    return this.#requests.get(requestId);
  }

  public begin(requestId: string): void {
    this.#requests.set(requestId, { kind: "pending" });
    this.#publish();
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "directory.resolved" && message.type !== "error") return false;
    if (message.requestId === undefined || !this.#requests.has(message.requestId)) return false;
    this.#requests.set(message.requestId, message.type === "directory.resolved"
      ? { kind: "resolved", response: message }
      : { kind: "error", message: message.message });
    this.#publish();
    return true;
  }

  public markConnectionLost(reason = "connection lost while resolving"): void {
    for (const [requestId, state] of this.#requests) {
      if (state.kind === "pending") this.#requests.set(requestId, { kind: "unknown", message: reason });
    }
    this.#publish();
  }

  #publish(): void {
    for (const listener of this.#listeners) listener();
  }
}

export interface DirectoryTransportContextValue {
  readonly store: DirectoryListingStore;
  readonly resolveStore?: DirectoryResolveStore;
  readonly listDirectory: (nodeId: string, relativePath: string) => string | null;
  readonly resolveDirectory?: (nodeId: string, path: string) => string | null;
  readonly pastConversationsStore?: PastConversationsStore;
  readonly listSessions?: (nodeId: string, kind: SessionListKind, workingDirectory: string) => string | null;
}

const defaultDirectoryTransport: DirectoryTransportContextValue = {
  store: new DirectoryListingStore(),
  resolveStore: new DirectoryResolveStore(),
  listDirectory: () => null,
  resolveDirectory: () => null,
  pastConversationsStore: new PastConversationsStore(),
  listSessions: () => null,
};
const DirectoryTransportContext = createContext<DirectoryTransportContextValue>(defaultDirectoryTransport);

export function DirectoryProvider({ value, children }: { value: DirectoryTransportContextValue; children: ReactNode }): React.JSX.Element {
  return createElement(DirectoryTransportContext.Provider, { value }, children);
}

export function useDirectoryTransport(): DirectoryTransportContextValue {
  const context = useContext(DirectoryTransportContext);
  return context;
}

export function useDirectoryState(nodeId: string, relativePath: string): DirectoryRequestState | undefined {
  const transport = useDirectoryTransport();
  return useSyncExternalStore(
    transport.store.subscribe.bind(transport.store),
    () => transport.store.get(nodeId, relativePath),
    () => undefined,
  );
}

export function useDirectoryResolution(requestId: string | null): DirectoryResolveState | undefined {
  const transport = useDirectoryTransport();
  const resolveStore = transport.resolveStore ?? defaultDirectoryTransport.resolveStore!;
  return useSyncExternalStore(
    resolveStore.subscribe.bind(resolveStore),
    () => requestId === null ? undefined : resolveStore.get(requestId),
    () => undefined,
  );
}

export function usePastConversations(
  nodeId: string,
  kind: SessionListKind,
  workingDirectory: string,
): PastConversationsState | undefined {
  const transport = useDirectoryTransport();
  const store = transport.pastConversationsStore ?? defaultDirectoryTransport.pastConversationsStore!;
  return useSyncExternalStore(
    store.subscribe.bind(store),
    () => store.get(nodeId, kind, workingDirectory),
    () => undefined,
  );
}
