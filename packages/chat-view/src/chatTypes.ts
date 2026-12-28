import type { ErrorMessage, TranscriptPageMessage } from "@cairn/contract";

export type TranscriptItem = TranscriptPageMessage["items"][number];

/** The page's clock, replaced by a stepped clock in tests so no test waits on real time. */
export interface ChatClock {
  readonly now: () => number;
  /** Runs the callback after the delay and returns a function that cancels it. */
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
}

export interface ChatReadFailure {
  readonly code: ErrorMessage["code"] | "wrong-session";
  readonly message: string;
  readonly transcriptRefusal?: ErrorMessage["transcriptRefusal"];
  /** Set when a Muse conversation could not be read. */
  readonly museDown?: true;
}

export interface ChatSessionState {
  readonly sessionId: string;
  readonly status: "loading" | "ready" | "failed";
  readonly items: readonly TranscriptItem[];
  /** Items after which messages are missing, each shown with a marker. */
  readonly gapsAfter: readonly string[];
  /** Items whose next shown item no link places after them; empty unless placement has a bug. */
  readonly unlinkedAfter: readonly string[];
  /** True while the chat is reading older pages automatically to fill a gap. */
  readonly fillingGaps: boolean;
  readonly reachedStart: boolean;
  readonly loadingOlder: boolean;
  readonly failure: ChatReadFailure | null;
  /** Why the last read never reached the machine; the next read retries it. */
  readonly connectionNote: string | null;
  readonly newestRecordedAt: string | null;
  /** The send IDs waiting at the agent, when every waiting message is the operator's own. */
  readonly waiting?: readonly string[] | undefined;
}

/** A prompt the composer sent, as the chat echoes it until the session records it. */
export interface ChatSentPrompt {
  readonly sendId: string;
  readonly text: string;
  /** The browser's clock at the send, ISO 8601. */
  readonly sentAt: string;
  readonly statusLabel?: "Not sent" | "Not confirmed" | "Sending" | "Queued" | "Held";
  /** The browser's own copy of each image sent, as a `data:` URL, in the order sent. */
  readonly images?: readonly string[];
  /** Offered while the message waits at the agent and can be taken back. */
  readonly cancel?: Readonly<{ label: "Cancel" | "Cancel all"; press(): void }> | undefined;
}

/**
 * What the full output of one clipped call looks like to the operator. `unavailable` covers both a
 * machine that cannot serve the read and a read that stopped; either way no partial text is shown.
 */
export type FullOutputState =
  | { readonly kind: "idle" }
  | { readonly kind: "reading"; readonly bytesRead: number; readonly totalBytes: number | null }
  | { readonly kind: "whole"; readonly text: string; readonly totalBytes: number }
  | { readonly kind: "unavailable"; readonly reason: string };

/** What the footer shows: nothing, Working, waiting on the terminal, or one of the unknown readings. */
export type ChatFooterView =
  | "none"
  | "working"
  | "blocked"
  | "question"
  | "unknown"
  | "checking"
  | "not-observed"
  | "input-unknown";

/** The footer as drawn: the readings taken from the agent's screen bring their words from the app. */
export type ChatFooterStatus =
  | { readonly view: "none" }
  | { readonly view: Extract<ChatFooterView, "working" | "blocked" | "unknown"> }
  | {
    readonly view: Exclude<ChatFooterView, "none" | "working" | "blocked" | "unknown">;
    readonly title: string;
    readonly detail?: string | undefined;
  };
