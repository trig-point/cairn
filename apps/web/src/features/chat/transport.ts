import { createContext, createElement, useContext, type ReactNode } from "react";

import type {
  ErrorMessage,
  ServerMessage,
  TranscriptItemChunkMessage,
  TranscriptItemReadMessage,
  TranscriptPageMessage,
  TranscriptReadMessage,
} from "@cairn/contract";

export type TranscriptReadRequest = Omit<TranscriptReadMessage, "type" | "requestId">;
export type TranscriptItemReadRequest = Omit<TranscriptItemReadMessage, "type" | "requestId">;

/**
 * How one transcript read settled. A read that never left the page and one whose answer was lost
 * are kept apart from a refusal, because only a refusal is the machine's word on the chat.
 */
export type TranscriptReadOutcome =
  | {
    readonly kind: "page";
    readonly items: TranscriptPageMessage["items"];
    readonly cursor: string;
    readonly reachedEnd: boolean;
    readonly waiting?: readonly string[];
  }
  | {
    readonly kind: "refused";
    readonly code: ErrorMessage["code"] | "wrong-session";
    readonly message: string;
    readonly transcriptRefusal?: ErrorMessage["transcriptRefusal"];
  }
  | { readonly kind: "not-sent"; readonly reason: string }
  | { readonly kind: "no-answer"; readonly reason: string };

/**
 * How one chunk read of a clipped call's full output settled. `unsupported` means the page has not
 * finished connecting to its sidecar, so nothing was sent.
 */
export type TranscriptItemReadOutcome =
  | {
    readonly kind: "chunk";
    readonly text: string;
    readonly nextOffset: number;
    readonly totalBytes: number;
    readonly last: boolean;
  }
  | {
    readonly kind: "refused";
    readonly code: ErrorMessage["code"] | "wrong-item";
    readonly message: string;
    readonly transcriptRefusal?: ErrorMessage["transcriptRefusal"];
  }
  | { readonly kind: "unsupported"; readonly reason: string }
  | { readonly kind: "not-sent"; readonly reason: string }
  | { readonly kind: "no-answer"; readonly reason: string };

type SettleListener = (outcome: TranscriptReadOutcome) => void;
type ItemSettleListener = (outcome: TranscriptItemReadOutcome) => void;
type UnansweredOutcome = Extract<TranscriptReadOutcome, { kind: "not-sent" | "no-answer" }>;

type PendingRead =
  | { readonly kind: "page"; readonly request: TranscriptReadRequest; readonly onSettle: SettleListener }
  | { readonly kind: "item"; readonly request: TranscriptItemReadRequest; readonly onSettle: ItemSettleListener };

function refusalOf(message: ErrorMessage): {
  readonly kind: "refused";
  readonly code: ErrorMessage["code"];
  readonly message: string;
  readonly transcriptRefusal?: ErrorMessage["transcriptRefusal"];
} {
  return {
    kind: "refused",
    code: message.code,
    message: message.message,
    ...(message.transcriptRefusal === undefined ? {} : { transcriptRefusal: message.transcriptRefusal }),
  };
}

function chunkOutcome(request: TranscriptItemReadRequest, message: TranscriptItemChunkMessage): TranscriptItemReadOutcome {
  if (message.nodeId !== request.nodeId || message.sessionId !== request.sessionId || message.itemId !== request.itemId) {
    return { kind: "refused", code: "wrong-item", message: "the answer named a different call than the one that was read" };
  }
  return {
    kind: "chunk",
    text: message.text,
    nextOffset: message.nextOffset,
    totalBytes: message.totalBytes,
    last: message.last,
  };
}

const MAX_ABANDONED_READS = 128;

/** Routes each transcript reply to the read that asked for it, by request ID. */
export class ChatTranscriptStore {
  readonly #pending = new Map<string, PendingRead>();
  readonly #abandoned = new Set<string>();

  public begin(requestId: string, request: TranscriptReadRequest, onSettle: SettleListener): void {
    this.#pending.set(requestId, { kind: "page", request, onSettle });
  }

  public beginItem(requestId: string, request: TranscriptItemReadRequest, onSettle: ItemSettleListener): void {
    this.#pending.set(requestId, { kind: "item", request, onSettle });
  }

  /** How many reads are waiting for a reply. */
  public get pendingCount(): number {
    return this.#pending.size;
  }

  /** Forgets a read its caller has ended; pass `ignoreLatePage` only for the losing first-read hedge. */
  public abandon(requestId: string, ignoreLatePage = false): void {
    if (this.#pending.delete(requestId) && ignoreLatePage) {
      if (this.#abandoned.size >= MAX_ABANDONED_READS) {
        const oldest = this.#abandoned.values().next().value;
        if (oldest !== undefined) this.#abandoned.delete(oldest);
      }
      this.#abandoned.add(requestId);
    }
  }

  /** False for an abandoned read's late page or a wrong-session reply, so it never settles a prompt. */
  public acceptsPage(message: TranscriptPageMessage): boolean {
    if (message.requestId !== undefined && this.#abandoned.has(message.requestId)) return false;
    const read = message.requestId === undefined ? undefined : this.#pending.get(message.requestId);
    if (read !== undefined && read.kind === "page") {
      return message.nodeId === read.request.nodeId && message.sessionId === read.request.sessionId;
    }
    return true;
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "transcript.page" && message.type !== "transcript.item.chunk" && message.type !== "error") {
      return false;
    }
    if (message.requestId === undefined) {
      return false;
    }
    const read = this.#pending.get(message.requestId);
    if (read === undefined) {
      this.#abandoned.delete(message.requestId);
      return false;
    }
    if (read.kind === "item") {
      if (message.type === "transcript.page") {
        return false;
      }
      this.#pending.delete(message.requestId);
      read.onSettle(message.type === "error" ? refusalOf(message) : chunkOutcome(read.request, message));
      return true;
    }
    if (message.type === "transcript.item.chunk") {
      return false;
    }
    this.#pending.delete(message.requestId);
    if (message.type === "error") {
      read.onSettle(refusalOf(message));
    } else if (message.nodeId !== read.request.nodeId || message.sessionId !== read.request.sessionId) {
      read.onSettle({
        kind: "refused",
        code: "wrong-session",
        message: `the answer named session ${message.sessionId} on ${message.nodeId}, not the session that was read`,
      });
    } else {
      read.onSettle({
        kind: "page",
        items: message.items,
        cursor: message.cursor,
        reachedEnd: message.reachedEnd,
        ...(message.waiting === undefined ? {} : { waiting: message.waiting }),
      });
    }
    return true;
  }

  public markNotSent(requestId: string, reason: string): boolean {
    return this.#settle(requestId, { kind: "not-sent", reason });
  }

  public markConnectionLost(reason = "the connection closed before the machine answered"): void {
    const pending = [...this.#pending.keys()];
    for (const requestId of pending) {
      this.#settle(requestId, { kind: "no-answer", reason });
    }
  }

  /** Settles every pending read as unanswered, so nothing waits on a reply that can no longer come. */
  public reset(): void {
    this.#abandoned.clear();
    this.markConnectionLost("the page signed out before the machine answered");
  }

  #settle(requestId: string, outcome: UnansweredOutcome): boolean {
    const read = this.#pending.get(requestId);
    if (read === undefined) {
      return false;
    }
    this.#pending.delete(requestId);
    read.onSettle(outcome);
    return true;
  }
}

export interface ChatTranscriptTransport {
  readonly store: ChatTranscriptStore;
  /** Sends a transcript read and returns its request ID, or null when none was begun. */
  readonly readTranscript: (request: TranscriptReadRequest, onSettle: SettleListener) => string | null;
  /** Sends one chunk read of a call's full output, the same way; null when nothing was begun. */
  readonly readTranscriptItem?: (request: TranscriptItemReadRequest, onSettle: ItemSettleListener) => string | null;
}

/**
 * Why this page's sidecar connection cannot carry a full-output read, or null when it can. An
 * unknown version means no connection has said hello yet.
 */
export function itemReadProtocolGap(negotiatedVersion: number | undefined): string | null {
  if (negotiatedVersion === undefined) {
    return "this page has not finished connecting to its sidecar";
  }
  return null;
}

/** A reader for a page with no sidecar connection: each read settles as never sent. */
function unconnectedTranscriptReader(store: ChatTranscriptStore): ChatTranscriptTransport["readTranscript"] {
  let requestCount = 0;
  return (request, onSettle) => {
    requestCount += 1;
    const requestId = `transcript-unconnected-${String(requestCount)}`;
    store.begin(requestId, request, onSettle);
    store.markNotSent(requestId, "this page has no sidecar connection");
    return requestId;
  };
}

function unconnectedItemReader(store: ChatTranscriptStore): NonNullable<ChatTranscriptTransport["readTranscriptItem"]> {
  let requestCount = 0;
  return (request, onSettle) => {
    requestCount += 1;
    const requestId = `transcript-item-unconnected-${String(requestCount)}`;
    store.beginItem(requestId, request, onSettle);
    store.markNotSent(requestId, "this page has no sidecar connection");
    return requestId;
  };
}

const offlineStore = new ChatTranscriptStore();
const offlineTranscriptTransport: ChatTranscriptTransport = {
  store: offlineStore,
  readTranscript: unconnectedTranscriptReader(offlineStore),
  readTranscriptItem: unconnectedItemReader(offlineStore),
};

const ChatTranscriptContext = createContext<ChatTranscriptTransport>(offlineTranscriptTransport);

export function ChatTranscriptProvider({
  value,
  children,
}: {
  value: ChatTranscriptTransport;
  children: ReactNode;
}): React.JSX.Element {
  return createElement(ChatTranscriptContext.Provider, { value }, children);
}

export function useChatTranscriptTransport(): ChatTranscriptTransport {
  return useContext(ChatTranscriptContext);
}
