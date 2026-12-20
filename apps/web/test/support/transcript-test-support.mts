import assert from "node:assert/strict";

import {
  ChatTranscriptStore,
  type ChatClock,
  type ChatTranscriptTransport,
  type TranscriptReadOutcome,
  type TranscriptReadRequest,
} from "../../src/features/chat/index.ts";
import {
  lastOutputRefreshKey,
  lastOutputTarget,
  type LastOutputRow,
  type LastOutputStore,
  type LastOutputTarget,
} from "../../src/features/fleet/lastOutput.ts";
import type { MachineFeed } from "../../src/shared/fleet/model.ts";

/** A clock that only moves when the test steps it; scheduled callbacks run in time order. */
export class SteppedClock implements ChatClock {
  #nowMs = 0;
  #nextId = 0;
  readonly #tasks = new Map<number, { readonly atMs: number; readonly callback: () => void }>();

  public readonly now = (): number => this.#nowMs;

  public readonly schedule = (callback: () => void, delayMs: number): (() => void) => {
    this.#nextId += 1;
    const taskId = this.#nextId;
    this.#tasks.set(taskId, { atMs: this.#nowMs + delayMs, callback });
    return () => this.#tasks.delete(taskId);
  };

  /** Scheduled callbacks that have neither run nor been cancelled. */
  public get pendingTasks(): number {
    return this.#tasks.size;
  }

  public advance(stepMs: number): void {
    const targetMs = this.#nowMs + stepMs;
    for (;;) {
      let nextTaskId: number | undefined;
      let nextAtMs = Number.POSITIVE_INFINITY;
      for (const [taskId, task] of this.#tasks) {
        if (task.atMs <= targetMs && task.atMs < nextAtMs) {
          nextTaskId = taskId;
          nextAtMs = task.atMs;
        }
      }
      if (nextTaskId === undefined) {
        break;
      }
      const task = this.#tasks.get(nextTaskId);
      this.#tasks.delete(nextTaskId);
      this.#nowMs = nextAtMs;
      task?.callback();
    }
    this.#nowMs = targetMs;
  }
}

export type PageItems = Extract<TranscriptReadOutcome, { kind: "page" }>["items"];

export function agentItem(
  text: string,
  itemId = "agent-1",
  options: { readonly abandoned?: boolean; readonly clipped?: boolean } = {},
): PageItems[number] {
  return {
    kind: "agent",
    itemId,
    revision: 1,
    recordedAt: null,
    text,
    clip: options.clipped === true ? { clipped: true, shownBytes: text.length, totalBytes: 40_000 } : { clipped: false },
    abandoned: options.abandoned === true,
  };
}

export function youItem(text: string): PageItems[number] {
  return { kind: "you", itemId: "you-1", revision: 1, recordedAt: null, text, clip: { clipped: false }, abandoned: false };
}

export function toolItem(itemId = "tool-1"): PageItems[number] {
  return {
    kind: "tool",
    itemId,
    revision: 1,
    recordedAt: null,
    toolName: "Bash",
    inputSummary: "pnpm test",
    text: "ok",
    clip: { clipped: false },
    abandoned: false,
  };
}

/** A page read backward, so `items` runs newest first. */
export function page(items: PageItems, reachedEnd = true, cursor = "older"): TranscriptReadOutcome {
  return { kind: "page", items, cursor, reachedEnd };
}

export function row(overrides: Partial<LastOutputRow> = {}): LastOutputRow {
  return {
    machine: "mac",
    sessionId: "session-a",
    agentKind: "claude",
    assignment: "waiting",
    liveness: "idle",
    changedAt: "2026-10-11T05:00:00.000Z",
    ...overrides,
  };
}

/** A live feed whose connector serves transcript reads. */
export function liveFeed(machine: string): MachineFeed {
  return { machine, feed: "live", since: null, actionCapabilities: ["transcript.read"] };
}

export function targetOf(agent: LastOutputRow, machineFeed: MachineFeed = liveFeed(agent.machine)): LastOutputTarget {
  const target = lastOutputTarget(agent, machineFeed);
  assert.ok(target !== null, "the row has a transcript to read");
  return target;
}

export function watchRow(store: LastOutputStore, agent: LastOutputRow): () => void {
  return store.watch(targetOf(agent), lastOutputRefreshKey(agent), agent.assignment === "working");
}

/** packages/sidecar/src/transcript/index.ts: one connection reads one session at most once per 500 ms. */
export const SIDECAR_READ_FLOOR_MS = 500;

/** A transcript store that records each abandoned request, telling `onAbandon` first. */
export class RecordingStore extends ChatTranscriptStore {
  public readonly abandoned: string[] = [];
  readonly #onAbandon: (requestId: string) => void;

  public constructor(onAbandon: (requestId: string) => void = () => undefined) {
    super();
    this.#onAbandon = onAbandon;
  }

  public override abandon(requestId: string): void {
    this.#onAbandon(requestId);
    this.abandoned.push(requestId);
    super.abandon(requestId);
  }
}

export interface DispatchedRead {
  readonly requestId: string;
  readonly request: TranscriptReadRequest;
  readonly settle: (outcome: TranscriptReadOutcome) => void;
}

/** `async` leaves the answer to the test; `sync-not-sent` answers not-sent at once; `not-begun` sends nothing. */
export type FloorTransportMode = "async" | "sync-not-sent" | "not-begun";

export interface FloorTransportOptions {
  /** Last dispatch time per `nodeId\u0000sessionId`, as if read before the test began. */
  readonly alreadyReadAtMs?: ReadonlyMap<string, number>;
  readonly onDispatch?: (read: DispatchedRead) => void;
  readonly onAbandon?: (requestId: string) => void;
}

export function floorKeyOf(request: Pick<TranscriptReadRequest, "nodeId" | "sessionId">): string {
  return `${request.nodeId}\u0000${request.sessionId}`;
}

/**
 * A transport that refuses a read of a session dispatched before the floor has passed since the last
 * one on the same machine, the way the sidecar does, and logs the refusal in `tooSoon`; a refusal does
 * not move the floor. A session in `contended` is refused as too soon every time, as if another reader
 * kept winning the floor; those refusals are not logged.
 */
export function floorTransport(clock: ChatClock, options: FloorTransportOptions = {}) {
  const dispatched: DispatchedRead[] = [];
  const tooSoon: string[] = [];
  const contended = new Set<string>();
  const lastDispatchAtMs = new Map(options.alreadyReadAtMs);
  const transcriptStore = new RecordingStore(options.onAbandon);
  const control = { mode: "async" as FloorTransportMode };
  let requestCount = 0;
  const transport: Pick<ChatTranscriptTransport, "readTranscript" | "store"> = {
    store: transcriptStore,
    readTranscript: (request, onSettle) => {
      if (control.mode === "not-begun") {
        return null;
      }
      requestCount += 1;
      const requestId = `read-${String(requestCount)}`;
      if (contended.has(request.sessionId)) {
        onSettle({ kind: "refused", code: "too-soon", message: "another reader read that session" });
        return requestId;
      }
      const floorKey = floorKeyOf(request);
      const previous = lastDispatchAtMs.get(floorKey);
      if (previous !== undefined && clock.now() - previous < SIDECAR_READ_FLOOR_MS) {
        tooSoon.push(request.sessionId);
        onSettle({ kind: "refused", code: "too-soon", message: "read that session less than 500 ms ago" });
        return requestId;
      }
      lastDispatchAtMs.set(floorKey, clock.now());
      const read: DispatchedRead = { requestId, request, settle: onSettle };
      dispatched.push(read);
      options.onDispatch?.(read);
      if (control.mode === "sync-not-sent") {
        onSettle({ kind: "not-sent", reason: "the socket was not ready" });
      }
      return requestId;
    },
  };
  return { transport, transcriptStore, dispatched, tooSoon, contended, control };
}
