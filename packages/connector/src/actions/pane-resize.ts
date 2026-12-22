import { PANE_RESIZE_DEBOUNCE_MS } from "@cairn/contract/config";
import type { PaneOccupant } from "@cairn/contract/fleet";
import type { PaneResizeOutcomeKind } from "../daemon/resize.ts";

/** The daemon's verdict in the executor's vocabulary: cells the action names, not wire geometry. */
export type PaneResizeSettlement = Readonly<{
  kind: PaneResizeOutcomeKind;
  geometry?: Readonly<{ columns: number; rows: number }>;
  requested?: Readonly<{ columns: number; rows: number }>;
  confirmed?: "rows";
  reason?: string;
}>;

export type PaneResizeRequest = Readonly<{
  paneId: string;
  columns: number;
  rows: number;
  /** The agent this size is for; a pane that holds another agent at flush time is not written. */
  occupant?: PaneOccupant;
  /** The terminal a plain pane must still hold; it replaces the occupant check. */
  expectedTerminalId?: string;
}>;

/** The pane's current agent as herdr lists it, or undefined when the pane holds none. */
export type PaneOccupantReader = (paneId: string) => Promise<PaneOccupant | undefined>;

/** The terminal herdr reports in a pane, or undefined when the pane is gone. */
export type PaneTerminalReader = (paneId: string) => Promise<string | undefined>;

export type PaneResizeApply = (request: PaneResizeRequest) => Promise<PaneResizeSettlement>;

export type PaneResizeTimer = (callback: () => void, delayMs: number) => () => void;

/** A caller's verdict, read after the debounce window and before any connection is opened. */
export type PaneResizeAdmission = Readonly<{
  admit: () => Readonly<{ kind: string }>;
  onAdmitted?: () => void;
}>;

/** Thrown to a caller its own admission turned away, carrying the verdict's code. */
export class PaneResizeNotAdmittedError extends Error {
  public readonly kind: string;

  public constructor(kind: string) {
    super(`pane resize was not admitted: ${kind}`);
    this.name = "PaneResizeNotAdmittedError";
    this.kind = kind;
  }
}

export type PaneResizeDebouncerOptions = Readonly<{
  apply: PaneResizeApply;
  readOccupant?: PaneOccupantReader;
  readTerminalId?: PaneTerminalReader;
  debounceMs?: number;
  timer?: PaneResizeTimer;
}>;

type Occupancy =
  | Readonly<{ kind: "unchecked" }>
  | Readonly<{ kind: "unread" }>
  | Readonly<{ kind: "read"; occupant: PaneOccupant | undefined }>;

/** The sidecar's own occurrence rule: a new terminal, or a changed or ended session, is another agent. */
export function sameOccupant(expected: PaneOccupant, current: PaneOccupant | undefined): boolean {
  return current !== undefined
    && current.terminalId === expected.terminalId
    && (expected.sessionId === null || current.sessionId === expected.sessionId);
}

function occupantRefusal(request: PaneResizeRequest, occupancy: Occupancy): string | undefined {
  if (request.occupant === undefined) {
    return undefined;
  }
  if (occupancy.kind !== "read") {
    return "transport-failed";
  }
  return sameOccupant(request.occupant, occupancy.occupant) ? undefined : "not-found";
}

type ResizeWaiter = {
  // Each waiter carries the size it asked for. The window collapses to one connection, but the
  // size that goes out has to be the newest ADMITTED waiter's, not simply the newest.
  readonly request: PaneResizeRequest;
  resolve: (outcome: PaneResizeSettlement) => void;
  reject: (error: Error) => void;
  admission: PaneResizeAdmission | undefined;
};

type PendingResize = {
  readonly waiters: ResizeWaiter[];
  cancelTimer: () => void;
};

function defaultTimer(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(handle);
  };
}

/**
 * herdr applies a client resize to the shared pty with no debounce of its own, and repeated
 * resize-reflow has lost scrollback in agent TUIs (herdrdev/herdr#2665). A drag therefore collapses
 * here, trailing, to one control connection at the last size the viewer settled on.
 */
export class PaneResizeDebouncer {
  private readonly apply: PaneResizeApply;
  private readonly readOccupant: PaneOccupantReader | undefined;
  private readonly readTerminalId: PaneTerminalReader | undefined;
  private readonly debounceMs: number;
  private readonly timer: PaneResizeTimer;
  private readonly pending = new Map<string, PendingResize>();
  // A pane's flush is held behind its predecessor. Without this, a resize arriving just after a
  // flush emptied the slot would open a second control connection against the first one.
  private readonly inFlight = new Map<string, Promise<void>>();

  public constructor(options: PaneResizeDebouncerOptions) {
    this.apply = options.apply;
    this.readOccupant = options.readOccupant;
    this.readTerminalId = options.readTerminalId;
    this.debounceMs = options.debounceMs ?? PANE_RESIZE_DEBOUNCE_MS;
    this.timer = options.timer ?? defaultTimer;
  }

  public resize(
    request: PaneResizeRequest,
    admission?: PaneResizeAdmission,
  ): Promise<PaneResizeSettlement> {
    return new Promise<PaneResizeSettlement>((resolve, reject) => {
      const waiter: ResizeWaiter = { request, resolve, reject, admission };
      const existing = this.pending.get(request.paneId);
      if (existing !== undefined) {
        existing.cancelTimer();
        existing.waiters.push(waiter);
        existing.cancelTimer = this.schedule(request.paneId);
        return;
      }
      const entry: PendingResize = {
        waiters: [waiter],
        cancelTimer: () => undefined,
      };
      this.pending.set(request.paneId, entry);
      entry.cancelTimer = this.schedule(request.paneId);
    });
  }

  private schedule(paneId: string): () => void {
    return this.timer(() => {
      void this.flush(paneId);
    }, this.debounceMs);
  }

  private async flush(paneId: string): Promise<void> {
    const entry = this.pending.get(paneId);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(paneId);
    const previous = this.inFlight.get(paneId);
    const run = this.runFlush(entry, previous);
    this.inFlight.set(paneId, run);
    await run;
    if (this.inFlight.get(paneId) === run) {
      this.inFlight.delete(paneId);
    }
  }

  private async readOccupancy(entry: PendingResize): Promise<Occupancy> {
    const first = entry.waiters[0];
    if (first === undefined || entry.waiters.every((waiter) => waiter.request.occupant === undefined)) {
      return { kind: "unchecked" };
    }
    if (this.readOccupant === undefined) {
      return { kind: "unread" };
    }
    try {
      return { kind: "read", occupant: await this.readOccupant(first.request.paneId) };
    } catch {
      // An occupant that cannot be read cannot be matched, so the size is refused unsent.
      return { kind: "unread" };
    }
  }

  private async terminalRefusals(entry: PendingResize): Promise<ReadonlyMap<ResizeWaiter, string>> {
    const checked = entry.waiters.filter((waiter) => waiter.request.expectedTerminalId !== undefined);
    const paneId = checked[0]!.request.paneId;
    let current: string | undefined;
    try {
      if (this.readTerminalId === undefined) return new Map(checked.map((waiter) => [waiter, "transport-failed"]));
      current = await this.readTerminalId(paneId);
    } catch {
      return new Map(checked.map((waiter) => [waiter, "transport-failed"]));
    }
    return new Map(checked.filter((waiter) => waiter.request.expectedTerminalId !== current).map((waiter) => [waiter, "not-found"]));
  }

  private async runFlush(
    entry: PendingResize,
    previous: Promise<void> | undefined,
  ): Promise<void> {
    if (previous !== undefined) {
      await previous;
    }
    // Read once the window has closed: a size queued for one agent must not reach a new agent
    // that took the pane meanwhile. herdr resizes by pane id alone, so the read-to-write gap remains.
    const occupancy = await this.readOccupancy(entry);
    // Awaited only when a waiter names a terminal, so a plain resize yields no extra turn.
    const replaced = entry.waiters.some((waiter) => waiter.request.expectedTerminalId !== undefined)
      ? await this.terminalRefusals(entry) : new Map<ResizeWaiter, string>();
    // Admission is read here, after the window and with nothing awaited before the connection
    // opens, so a cancel or a fence raise during the wait turns its caller away unsent.
    const admitted: ResizeWaiter[] = [];
    for (const waiter of entry.waiters) {
      const occupantVerdict = replaced.get(waiter) ?? occupantRefusal(waiter.request, occupancy);
      if (occupantVerdict !== undefined) {
        waiter.reject(new PaneResizeNotAdmittedError(occupantVerdict));
        continue;
      }
      const verdict = waiter.admission?.admit();
      if (verdict !== undefined && verdict.kind !== "ok") {
        waiter.reject(new PaneResizeNotAdmittedError(verdict.kind));
        continue;
      }
      admitted.push(waiter);
    }
    const newestAdmitted = admitted.at(-1);
    if (newestAdmitted === undefined) {
      return;
    }
    for (const waiter of admitted) {
      waiter.admission?.onAdmitted?.();
    }
    try {
      const outcome = await this.apply(newestAdmitted.request);
      for (const waiter of admitted) {
        // One connection answers the whole window; each waiter's reply names its own request
        // while kind is the newest request's verdict.
        waiter.resolve(outcome.requested === undefined
          ? outcome
          : {
              ...outcome,
              requested: { columns: waiter.request.columns, rows: waiter.request.rows },
            });
      }
    } catch (error: unknown) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const waiter of admitted) {
        waiter.reject(failure);
      }
    }
  }
}
