import { isGrokAccount, type AgentSessionsListedMessage, type ServerMessage } from "@cairn/contract";
import type { MachineFeed } from "../../shared/fleet/model.js";

export const SESSION_LIST_ACTION_CAPABILITY = "agent.sessions.list" as const;
const SESSION_LIST_KINDS = ["claude", "codex", "gemini", "muse"] as const;
export type SessionListKind = (typeof SESSION_LIST_KINDS)[number];

export type PastConversationsState =
  | { readonly kind: "pending" }
  | { readonly kind: "listed"; readonly listing: AgentSessionsListedMessage }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "unknown"; readonly message: string };

type ListKey = string;

function listKey(nodeId: string, kind: SessionListKind, workingDirectory: string): ListKey {
  return JSON.stringify([nodeId, kind, workingDirectory]);
}

export function isSessionListKind(kind: string): kind is SessionListKind {
  return (SESSION_LIST_KINDS as readonly string[]).includes(kind);
}

export function machineListsSessions(machineFeed: MachineFeed | undefined): boolean {
  return machineFeed?.feed === "live" && machineFeed.actionCapabilities?.includes(SESSION_LIST_ACTION_CAPABILITY) === true;
}

/** One request per machine, kind and directory; a newer request for the same key replaces the older one. */
export class PastConversationsStore {
  readonly #requests = new Map<string, { key: ListKey; state: PastConversationsState }>();
  readonly #requestIdsByKey = new Map<ListKey, string>();
  readonly #listeners = new Set<() => void>();

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public get(nodeId: string, kind: SessionListKind, workingDirectory: string): PastConversationsState | undefined {
    const requestId = this.#requestIdsByKey.get(listKey(nodeId, kind, workingDirectory));
    return requestId === undefined ? undefined : this.#requests.get(requestId)?.state;
  }

  public begin(requestId: string, nodeId: string, kind: SessionListKind, workingDirectory: string): void {
    const key = listKey(nodeId, kind, workingDirectory);
    const previousRequestId = this.#requestIdsByKey.get(key);
    if (previousRequestId !== undefined) this.#requests.delete(previousRequestId);
    this.#requests.set(requestId, { key, state: { kind: "pending" } });
    this.#requestIdsByKey.set(key, requestId);
    this.#publish();
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "agent.sessions.listed" && message.type !== "error") return false;
    if (message.requestId === undefined) return false;
    const request = this.#requests.get(message.requestId);
    if (request === undefined || request.state.kind !== "pending") return false;
    request.state = message.type === "agent.sessions.listed"
      ? { kind: "listed", listing: message }
      : { kind: "error", message: message.message };
    this.#publish();
    return true;
  }

  public markNotSent(requestId: string, message: string): void {
    const request = this.#requests.get(requestId);
    if (request === undefined || request.state.kind !== "pending") return;
    request.state = { kind: "unknown", message };
    this.#publish();
  }

  public markConnectionLost(message = "Connection lost while listing"): void {
    for (const request of this.#requests.values()) {
      if (request.state.kind === "pending") request.state = { kind: "unknown", message };
    }
    this.#publish();
  }

  #publish(): void {
    for (const listener of this.#listeners) listener();
  }
}

/** A resume waits for the list, which holds the key that it is billed to. */
export function savedChoiceReading(state: PastConversationsState | undefined, listed: boolean,
  { kind, resumeSessionId, workingDirectory }: Readonly<{ kind: string; resumeSessionId?: string | undefined; workingDirectory: string }>): boolean {
  // With no folder there is no list to ask for, so there is nothing to wait on.
  return listed && isSessionListKind(kind) && resumeSessionId !== undefined && workingDirectory.trim() !== ""
    && (state === undefined || state.kind === "pending");
}

/** openIn names the agent already running the conversation, which cannot be opened twice. */
type PastConversationOption = Readonly<{ sessionId: string; label: string; openIn?: string }>;

export type PastConversationsView = Readonly<{
  options: readonly PastConversationOption[];
  /** Short status lines under the dropdown, in display order. */
  notes: readonly string[];
}>;

export function relativeAge(lastActiveAt: string, now: Date): string {
  const elapsedMinutes = Math.max(0, Math.floor((now.getTime() - Date.parse(lastActiveAt)) / 60_000));
  if (elapsedMinutes < 1) return "just now";
  if (elapsedMinutes < 60) return `${elapsedMinutes} min ago`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours} h ago`;
  return `${Math.floor(elapsedHours / 24)} d ago`;
}

export function pastConversationsView(
  state: PastConversationsState | undefined,
  now: Date,
  openSessions: ReadonlyMap<string, string> = new Map(),
): PastConversationsView {
  if (state === undefined || state.kind === "pending") {
    return { options: [], notes: ["Loading conversations"] };
  }
  if (state.kind !== "listed") {
    return { options: [], notes: ["Could not list conversations", state.message] };
  }
  const { entries, olderCount, complete, unreadable } = state.listing;
  const notes: string[] = [];
  if (entries.length === 0 && olderCount === 0 && complete && unreadable === 0) {
    notes.push("No saved conversations for this folder");
  }
  if (!complete) {
    notes.push("List may be incomplete");
  } else if (olderCount > 0) {
    notes.push(`${olderCount} older not shown`);
  }
  if (unreadable > 0) {
    notes.push(`${unreadable} could not be read`);
  }
  return {
    options: entries.map((entry) => {
      const openIn = openSessions.get(entry.sessionId);
      const profile = entry.profileStatus === "unpinned" ? " · Unpinned"
        : entry.profileStatus === "unavailable" ? " · Profile unavailable" : "";
      const paid = entry.paidRecord === "unreadable" ? " · Paid record unreadable"
        : entry.paidKey === undefined ? "" : isGrokAccount(entry.paidKey) ? " · Grok account" : ` · Paid key: ${entry.paidKey}`;
      return openIn === undefined
        ? { sessionId: entry.sessionId, label: `${entry.title}${profile}${paid} · ${relativeAge(entry.lastActiveAt, now)}` }
        : { sessionId: entry.sessionId, label: `${entry.title}${profile}${paid} · Open in ${openIn}`, openIn };
    }),
    notes,
  };
}
