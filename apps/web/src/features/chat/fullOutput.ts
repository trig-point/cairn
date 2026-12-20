import type { TranscriptItemReadOutcome, TranscriptItemReadRequest } from "./transport.ts";

/**
 * What the full output of one clipped call looks like to the operator. `unavailable` covers both a
 * machine that cannot serve the read and a read that stopped; either way no partial text is shown.
 */
export type FullOutputState =
  | { readonly kind: "idle" }
  | { readonly kind: "reading"; readonly bytesRead: number; readonly totalBytes: number | null }
  | { readonly kind: "whole"; readonly text: string; readonly totalBytes: number }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Whether the machine can serve the read at all, decided before anything is sent. */
export type FullOutputAvailability =
  | { readonly kind: "available" }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface FullOutputReaderOptions {
  readonly request: Omit<TranscriptItemReadRequest, "offset">;
  readonly machine: string;
  readonly availability: FullOutputAvailability;
  /** False for a call from a session the pane no longer lists, which the sidecar refuses as not found. */
  readonly currentSession: boolean;
  readonly readItem: (request: TranscriptItemReadRequest, onSettle: (outcome: TranscriptItemReadOutcome) => void) => string | null;
  readonly abandonRead: (requestId: string) => void;
}

export interface FullOutputReader {
  /** Starts the read from offset 0; does nothing unless the reader is idle. */
  readonly start: () => void;
  /** Ends the read: a reply that arrives later changes nothing. */
  readonly dispose: () => void;
  readonly getState: () => FullOutputState;
  readonly subscribe: (listener: () => void) => () => void;
}

const utf8 = new TextEncoder();
const CODEX_SCAN_ITEMS = 1_000;

function utf8Bytes(text: string): number {
  return utf8.encode(text).byteLength;
}

function progress(bytesRead: number, totalBytes: number | null): string {
  return totalBytes === null ? "" : ` after ${bytesRead.toLocaleString()} of ${totalBytes.toLocaleString()} bytes`;
}

/** A plain reason for each refusal the sidecar or machine can give an item read; never a path. */
function describeItemRefusal(
  outcome: Extract<TranscriptItemReadOutcome, { kind: "refused" }>,
  machine: string,
  vendor: TranscriptItemReadRequest["vendor"],
  currentSession: boolean,
): string {
  switch (outcome.code) {
    case "transcript-refused":
      switch (outcome.transcriptRefusal) {
        case "output-unavailable":
          return `${machine} has no whole output for this call: it is still running, it is not a tool call, or its output was not recorded whole`;
        case "vendor-unsupported":
        case "reader-version-unsupported":
          return `the connector on ${machine} cannot read this agent's transcripts`;
        default:
          return `the transcript reader on ${machine} is unavailable`;
      }
    case "not-implemented":
      return `the connector on ${machine} does not serve full output`;
    case "not-found":
      if (!currentSession) {
        return "this call is from an earlier session of this pane";
      }
      return vendor === "codex"
        ? `${machine} could not find this call; Codex looks back only over its newest ${CODEX_SCAN_ITEMS.toLocaleString()} items`
        : `${machine} could not find this call`;
    case "too-soon":
      return "another full-output read of this session was still unanswered";
    case "machine-not-connected":
      return `${machine} is not connected`;
    case "reply-over-cap":
      return `${machine} sent a chunk larger than the reply limit`;
    case "wrong-item":
      return "the answer named a different call than the one that was read";
    case "unknown-message-type":
      return "this page's sidecar does not serve full output";
    case "internal":
      // The sidecar folds the machine's invalid-payload into internal, naming it last in the message.
      return outcome.message.endsWith(": invalid-payload.")
        ? `${machine} refused the read as malformed`
        : `${machine} refused the read`;
    default:
      return `the read was refused (${outcome.code})`;
  }
}

/**
 * Reads a clipped call's full output one chunk at a time, in offset order from 0, until a chunk says
 * it is the last. Any reply that breaks the chunk rules stops the read rather than showing a
 * truncated text as the whole.
 */
export function createFullOutputReader(options: FullOutputReaderOptions): FullOutputReader {
  let state: FullOutputState = { kind: "idle" };
  let disposed = false;
  let pendingRequestId: string | null = null;
  const listeners = new Set<() => void>();
  const parts: string[] = [];
  let bytesRead = 0;
  let firstTotal: number | null = null;

  const setState = (next: FullOutputState): void => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const stop = (why: string): void => {
    parts.length = 0;
    setState({ kind: "unavailable", reason: `the read stopped${progress(bytesRead, firstTotal)}: ${why}` });
  };

  const settleChunk = (offset: number, chunk: Extract<TranscriptItemReadOutcome, { kind: "chunk" }>): void => {
    if (firstTotal !== null && chunk.totalBytes !== firstTotal) {
      stop(`the output changed size from ${firstTotal.toLocaleString()} to ${chunk.totalBytes.toLocaleString()} bytes`);
      return;
    }
    firstTotal = chunk.totalBytes;
    if (chunk.nextOffset > chunk.totalBytes) {
      stop(`the machine pointed past the end of the output, at byte ${chunk.nextOffset.toLocaleString()}`);
      return;
    }
    // Only an empty output's single last chunk may leave the offset where it was.
    const emptyLast = chunk.last && chunk.nextOffset === offset && offset === chunk.totalBytes;
    if (chunk.nextOffset <= offset && !emptyLast) {
      stop(`the machine's next offset did not move past byte ${offset.toLocaleString()}`);
      return;
    }
    parts.push(chunk.text);
    bytesRead += utf8Bytes(chunk.text);
    if (!chunk.last) {
      setState({ kind: "reading", bytesRead, totalBytes: chunk.totalBytes });
      readFrom(chunk.nextOffset);
      return;
    }
    if (bytesRead !== chunk.totalBytes) {
      stop(`the chunks came to ${bytesRead.toLocaleString()} bytes, not the ${chunk.totalBytes.toLocaleString()} the machine reported`);
      return;
    }
    const text = parts.join("");
    parts.length = 0;
    setState({ kind: "whole", text, totalBytes: chunk.totalBytes });
  };

  const settle = (offset: number, outcome: TranscriptItemReadOutcome): void => {
    pendingRequestId = null;
    if (disposed) {
      return;
    }
    switch (outcome.kind) {
      case "chunk":
        settleChunk(offset, outcome);
        return;
      case "refused": {
        const reason = describeItemRefusal(outcome, options.machine, options.request.vendor, options.currentSession);
        if (offset === 0) {
          setState({ kind: "unavailable", reason });
        } else {
          stop(reason);
        }
        return;
      }
      case "unsupported":
        setState({ kind: "unavailable", reason: outcome.reason });
        return;
      case "not-sent":
        stop(`it could not be sent: ${outcome.reason}`);
        return;
      case "no-answer":
        stop(outcome.reason);
        return;
    }
  };

  const readFrom = (offset: number): void => {
    // A synchronous settle clears pendingRequestId before readItem returns, so keep only a live id.
    let settledAlready = false;
    const requestId = options.readItem({ ...options.request, offset }, (outcome) => {
      settledAlready = true;
      settle(offset, outcome);
    });
    if (!settledAlready && !disposed) {
      pendingRequestId = requestId;
    }
  };

  return {
    start: () => {
      if (disposed || state.kind !== "idle") {
        return;
      }
      if (options.availability.kind === "unavailable") {
        setState({ kind: "unavailable", reason: options.availability.reason });
        return;
      }
      setState({ kind: "reading", bytesRead: 0, totalBytes: null });
      readFrom(0);
    },
    dispose: () => {
      disposed = true;
      listeners.clear();
      if (pendingRequestId !== null) {
        options.abandonRead(pendingRequestId);
        pendingRequestId = null;
      }
    },
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
