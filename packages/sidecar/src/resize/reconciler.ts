/**
 * Level-triggered pane sizing (task 9.9, decision 24). Each pane occurrence keeps the size its
 * setter's page asked for, and on every event (a new desired size, a feed update, a fence
 * acknowledgement, a leg admission, an attempt's outcome) that size is compared with what the feed
 * reports. Rows are the daemon's; columns are this connector's applied-width record, which herdr
 * 0.9.x never reports itself, so a missing record counts as a mismatch and the columns stay
 * unconfirmed. At most one resize per occurrence is in flight, and nothing waits on a clock.
 *
 * The stored size is always the viewer's own. Which size goes to the pane is decided when it is
 * sent, because a pane that keeps one size takes that instead.
 *
 * An outcome never writes the observed size. It only clears the in-flight mark, and it acts for the
 * desired value it was sent for and never for a newer one.
 */
import { Deadline, NOT_ADMITTED, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type { ErrorMessage, PaneResizeMessage as AnyPaneResize, ServerMessage } from "@cairn/contract";
import type { PaneResizeActionResult } from "@cairn/contract/fleet";
import type {
  AuthorityCaller,
  AuthorityLeg,
  ControlReadiness,
  DispatchedSettlement,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import type { AgentFeedMessage } from "../feed/types.ts";
import { occurrenceLeaseKey, type LeaseKey, type LeaseRegistry } from "../lease/index.ts";
import {
  resolvePaneSizeTarget,
  viewerMayResize,
  type PaneSizeFeed,
  type PaneSizeTarget,
} from "./target.ts";

/** An agent pane's resize; a plain terminal's is the terminal view's. */
type PaneResizeMessage = Extract<AnyPaneResize, { nodeId: string }>;

export type PaneSizeSetter = Readonly<{
  message: PaneResizeMessage;
  ownerId: string;
  current?: (() => boolean) | undefined;
  /** Reaches the setter's page while its connection lives, and nothing after. */
  reply: (message: ServerMessage) => void;
}>;

export type TrackedResizeOutcome = Readonly<{ kind: string; confirmedRows?: number }>;

export type PaneSizeReconcilerOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch" | "controlReadiness">;
  leases: LeaseRegistry;
  feed: PaneSizeFeed;
  offeredCapabilitiesFor: (nodeId: string) => readonly string[];
  callDeadlineMs: number;
  /** The size to send in place of the viewer's: `asked` itself unless the pane keeps one. */
  sizeFor?: (nodeId: string, paneId: string, asked: PaneResizeMessage["geometry"]) => PaneResizeMessage["geometry"];
  onResizeStarted?: (
    request: PaneResizeMessage,
    outcome: Promise<TrackedResizeOutcome>,
  ) => void | Promise<void>;
  onDiagnostic?: (message: string) => void;
  clock?: MonotonicClock;
}>;

/** Rows and columns as the feed reports them; undefined is "missing", itself a value. */
type ObservedPair = Readonly<{ rows: number | undefined; columns: number | undefined }>;

type Desired = Readonly<{ desiredId: number; setter: PaneSizeSetter }>;

/** One stored size and what was sent for it, which differ while the pane keeps a size of its own. */
type Sent = Readonly<{ desiredId: number; geometry: PaneResizeMessage["geometry"] }>;

/** What a send was made under. */
type Attempt = Sent & Readonly<{ readiness: ControlReadiness; observed: ObservedPair }>;

type InFlight = Readonly<{
  desiredId: number;
  geometry: PaneResizeMessage["geometry"];
  leg: AuthorityLeg;
  setter: PaneSizeSetter;
  caller: AuthorityCaller;
  /** Undefined when the frame never reached the wire, so there is nothing to cancel. */
  requestId: string | undefined;
}>;

type OccurrenceState = {
  readonly key: string;
  readonly nodeId: string;
  readonly paneId: string;
  readonly occurrenceId: string;
  lastDesiredId: number;
  acknowledged: Sent | undefined;
  desired: Desired | undefined;
  attempt: Attempt | undefined;
  inFlight: InFlight | undefined;
  gone: boolean;
  capabilityStop: AuthorityLeg | undefined;
  revertStop: Sent | undefined;
};

const MISSING: ObservedPair = { rows: undefined, columns: undefined };

function occurrenceKey(nodeId: string, paneId: string, occurrenceId: string): string {
  return `${nodeId}\u0000${paneId}\u0000${occurrenceId}`;
}

function sameSent(sent: Sent | undefined, desiredId: number, { width, height }: PaneResizeMessage["geometry"]): boolean {
  return sent?.desiredId === desiredId && sent.geometry.width === width && sent.geometry.height === height;
}

function sameReadiness(left: ControlReadiness, right: ControlReadiness): boolean {
  return left.leg === right.leg && left.acknowledgedFence === right.acknowledgedFence;
}

function sameObserved(left: ObservedPair, right: ObservedPair): boolean {
  return left.rows === right.rows && left.columns === right.columns;
}

function refusalCode(reason: unknown): unknown {
  return typeof reason === "object" && reason !== null ? (reason as Readonly<{ code?: unknown }>).code : reason;
}

// Refusals the connector gives only for an unwritten resize: the budget ran out, the pane's
// occupant no longer matched or could not be read, or a cancel landed before the write.
const UNWRITTEN_REPLY_REFUSALS: ReadonlySet<string> = new Set([
  "budget-expired",
  "not-found",
  "transport-failed",
  "cancelled",
]);

/** What the local width record learns: `not-admitted` for a resize known never to have been written. */
export function trackedResizeOutcome(
  settlement: DispatchedSettlement<"pane.resize">,
): TrackedResizeOutcome {
  if (settlement.outcome === "ok") {
    const result: PaneResizeActionResult = settlement.result;
    const confirmedRows = result.confirmed === "rows" ? result.rows : undefined;
    return {
      kind: result.outcome === "applied" && confirmedRows !== undefined ? "applied" : "not-applied",
      ...(confirmedRows === undefined ? {} : { confirmedRows }),
    };
  }
  if (
    settlement.outcome === "unsupported"
    || (settlement.outcome === "refused"
      && (settlement.cause !== "reply" || UNWRITTEN_REPLY_REFUSALS.has(String(refusalCode(settlement.reason)))))
  ) {
    return { kind: NOT_ADMITTED };
  }
  return { kind: "not-applied" };
}

function resizedMessage(message: PaneResizeMessage, result: PaneResizeActionResult): ServerMessage {
  return {
    type: "pane.resized",
    requestId: message.requestId,
    nodeId: message.nodeId,
    paneId: message.paneId,
    geometry: { width: result.columns, height: result.rows },
    outcome: result.outcome ?? "applied",
    ...(result.requested === undefined
      ? {}
      : { requested: { width: result.requested.columns, height: result.requested.rows } }),
    ...(result.confirmed === undefined ? {} : { confirmed: result.confirmed }),
  };
}

export class PaneSizeReconciler {
  readonly #authority: PaneSizeReconcilerOptions["authority"];
  readonly #leases: LeaseRegistry;
  readonly #feed: PaneSizeFeed;
  readonly #offeredCapabilitiesFor: PaneSizeReconcilerOptions["offeredCapabilitiesFor"];
  readonly #callDeadlineMs: number;
  readonly #onResizeStarted: PaneSizeReconcilerOptions["onResizeStarted"];
  readonly #sizeFor: NonNullable<PaneSizeReconcilerOptions["sizeFor"]>;
  readonly #onDiagnostic: (message: string) => void;
  readonly #clock: MonotonicClock;
  readonly #occurrences = new Map<string, OccurrenceState>();
  readonly #observed = new Map<string, ObservedPair>();

  public constructor(options: PaneSizeReconcilerOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#leases = options.leases;
    this.#feed = options.feed;
    this.#offeredCapabilitiesFor = options.offeredCapabilitiesFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#onResizeStarted = options.onResizeStarted;
    this.#sizeFor = options.sizeFor ?? ((_nodeId, _paneId, asked) => asked);
    this.#onDiagnostic = options.onDiagnostic ?? ((): undefined => undefined);
    this.#clock = options.clock ?? monotonicNowMs;
  }

  public refuse(request: PaneResizeMessage, code: ErrorMessage["code"], message: string): ErrorMessage {
    this.#logOutcome(request, "refused", code);
    return { type: "error", requestId: request.requestId, code, message };
  }

  #logOutcome(request: PaneResizeMessage, outcome: string, reason?: string, connectorRequestId?: string): void {
    const connector = connectorRequestId === undefined ? "" : ` connectorRequestId=${JSON.stringify(connectorRequestId)}`;
    const detail = reason === undefined ? "" : ` reason=${JSON.stringify(reason)}`;
    this.#onDiagnostic(`pane.resize requestId=${JSON.stringify(request.requestId)} paneId=${JSON.stringify(request.paneId)}`
      + ` nodeId=${JSON.stringify(request.nodeId)}${connector} outcome=${outcome}${detail}`);
  }

  /** An admitted resize: the setter's size becomes the occurrence's desired size, even unchanged. */
  public desire(target: PaneSizeTarget, setter: PaneSizeSetter): void {
    const key = occurrenceKey(target.nodeId, target.paneId, target.occurrenceId);
    let occurrence = this.#occurrences.get(key);
    if (occurrence === undefined) {
      occurrence = {
        key,
        nodeId: target.nodeId,
        paneId: target.paneId,
        occurrenceId: target.occurrenceId,
        lastDesiredId: 0,
        acknowledged: undefined,
        desired: undefined,
        attempt: undefined,
        inFlight: undefined,
        gone: false,
        capabilityStop: undefined,
        revertStop: undefined,
      };
      this.#occurrences.set(key, occurrence);
    }
    occurrence.lastDesiredId += 1;
    occurrence.desired = { desiredId: occurrence.lastDesiredId, setter };
    this.#evaluate(occurrence);
  }

  /** A plain terminal's resize owns the pane, so no size an agent page asked for is applied again. */
  public forgetPane(nodeId: string, paneId: string): void {
    for (const occurrence of this.#occurrences.values()) {
      if (occurrence.nodeId === nodeId && occurrence.paneId === paneId) occurrence.desired = undefined;
    }
  }

  /** The size the pane takes changed with no new wish, as when it stops keeping one. */
  public sizeChanged(nodeId: string, paneId: string): void {
    for (const occurrence of [...this.#occurrences.values()]) {
      if (occurrence.nodeId === nodeId && occurrence.paneId === paneId) this.#evaluate(occurrence);
    }
  }

  public observeFeed(event: AgentFeedMessage): void {
    const message = event.message;
    if (message.type === "agent.state") {
      const key = occurrenceKey(event.nodeId, message.paneId, message.occurrenceId);
      this.#observed.set(key, { rows: message.nativeRows, columns: message.nativeColumns });
      const occurrence = this.#occurrences.get(key);
      if (occurrence !== undefined) {
        this.#evaluate(occurrence);
      }
      return;
    }
    if (message.type === "agent.gone") {
      const key = occurrenceKey(event.nodeId, message.paneId, message.occurrenceId);
      this.#observed.delete(key);
      const occurrence = this.#occurrences.get(key);
      if (occurrence === undefined) {
        return;
      }
      occurrence.gone = true;
      occurrence.desired = undefined;
      if (occurrence.inFlight === undefined) {
        this.#occurrences.delete(key);
      } else {
        this.#cancelInFlight(occurrence, occurrence.inFlight);
      }
    }
  }

  /** A fence acknowledgement or a leg admission on the machine: readiness may have changed. */
  public readinessChanged(nodeId: string): void {
    const leg = this.#authority.controlReadiness(nodeId).leg;
    for (const occurrence of [...this.#occurrences.values()]) {
      if (occurrence.nodeId !== nodeId) {
        continue;
      }
      if (occurrence.capabilityStop !== undefined && occurrence.capabilityStop !== leg) {
        occurrence.capabilityStop = undefined;
      }
      this.#evaluate(occurrence);
    }
  }

  public leaseChanged(key: LeaseKey): void {
    for (const occurrence of this.#occurrences.values()) {
      if (occurrence.nodeId !== key.nodeId || occurrence.desired === undefined) continue;
      const target = resolvePaneSizeTarget(this.#feed, occurrence.desired.setter.message);
      if (!target?.leaseKeys.some(({ sessionId }) => sessionId === key.sessionId)) continue;
      occurrence.attempt = undefined;
      this.#evaluate(occurrence);
    }
  }

  #evaluate(occurrence: OccurrenceState): void {
    const desired = occurrence.desired;
    if (occurrence.gone || occurrence.inFlight !== undefined || desired === undefined) {
      return;
    }
    const wish = desired.setter.message.geometry;
    const geometry = this.#sizeFor(occurrence.nodeId, occurrence.paneId, wish);
    if (sameSent(occurrence.revertStop, desired.desiredId, geometry)) {
      return;
    }
    const readiness = this.#authority.controlReadiness(occurrence.nodeId);
    const leg = readiness.leg;
    if (leg === undefined || readiness.acknowledgedFence === undefined || occurrence.capabilityStop === leg) {
      return;
    }
    if (!this.#offeredCapabilitiesFor(occurrence.nodeId).includes("pane.resize")) {
      return;
    }
    const observed = this.#observed.get(occurrence.key) ?? MISSING;
    const satisfied = observed.rows === geometry.height && observed.columns === geometry.width;
    if (satisfied && sameSent(occurrence.acknowledged, desired.desiredId, geometry)) {
      return;
    }
    const attempt = occurrence.attempt;
    if (
      !satisfied
      && attempt !== undefined
      && sameSent(attempt, desired.desiredId, geometry)
      // A kept size is sent once for each wish: only the setting's own tries answer one that keeps coming back.
      && (geometry !== wish || (sameReadiness(attempt.readiness, readiness) && sameObserved(attempt.observed, observed)))
    ) {
      return;
    }
    this.#reconcileSize(occurrence, desired, geometry, readiness, leg, observed, satisfied);
  }

  #reconcileSize(
    occurrence: OccurrenceState,
    desired: Desired,
    geometry: PaneResizeMessage["geometry"],
    readiness: ControlReadiness,
    leg: AuthorityLeg,
    observed: ObservedPair,
    satisfied: boolean,
  ): void {
    const { message, ownerId, reply, current } = desired.setter;
    if (current?.() === false) {
      occurrence.desired = undefined;
      reply(this.refuse(message, "unauthorized", "Operator sign-in required"));
      return;
    }
    const target = resolvePaneSizeTarget(this.#feed, message);
    if (target?.paneId !== occurrence.paneId || target.occurrenceId !== occurrence.occurrenceId) {
      // Listing lag, not a verdict: the intent stays unsent and the next feed event tries again.
      return;
    }
    const verdict = viewerMayResize(this.#leases, target, ownerId, message.epoch);
    if (verdict !== "allowed") {
      occurrence.desired = undefined;
      reply(this.refuse(message, verdict,
        `Owner ${ownerId} may not size pane ${message.paneId} on node ${message.nodeId}`));
      return;
    }
    if (satisfied) {
      occurrence.acknowledged = { desiredId: desired.desiredId, geometry };
      this.#logOutcome(message, "already-satisfied");
      reply(resizedMessage(message, { rows: geometry.height, columns: geometry.width }));
      return;
    }
    occurrence.attempt = { desiredId: desired.desiredId, geometry, readiness, observed };
    const caller: AuthorityCaller = {
      sessionKey: "sessionId" in message
        ? { nodeId: message.nodeId, sessionId: message.sessionId }
        : occurrenceLeaseKey(message.nodeId, message.occurrenceId),
      ownerId,
      epoch: message.epoch,
    };
    const wire: { requestId?: string } = {};
    const outcome = this.#authority.dispatch(
      message.nodeId,
      caller,
      "pane.resize",
      {
        paneId: message.paneId,
        columns: geometry.width,
        rows: geometry.height,
        occupant: target.occupant,
      },
      {
        deadline: Deadline.after(this.#callDeadlineMs, this.#clock),
        mutation: true,
        holderKeys: target.leaseKeys.map((key) => key.sessionId),
        onSent: (requestId) => {
          wire.requestId = requestId;
        },
      },
    );
    if (outcome.kind === "refused") {
      // Marked attempted, so only a reset event tries again; nothing re-runs the rule from here.
      this.#logOutcome(message, "refused", outcome.reason);
      return;
    }
    const inFlight: InFlight = {
      desiredId: desired.desiredId,
      geometry,
      leg,
      setter: desired.setter,
      caller,
      requestId: wire.requestId,
    };
    occurrence.inFlight = inFlight;
    const settled = outcome.settled.then(({ settlement }) => settlement);
    // The width record learns what was sent, not what the viewer wished.
    void this.#onResizeStarted?.({ ...message, geometry }, settled.then(trackedResizeOutcome));
    settled.then(
      (settlement) => this.#settle(occurrence, inFlight, settlement),
      (error: unknown) => {
        this.#settle(occurrence, inFlight, undefined, String(error));
      },
    );
  }

  // A size still in the connector's debounce window would reach whichever agent takes the pane
  // next. The connector drops a cancelled resize unwritten if the cancel lands before the window closes.
  #cancelInFlight(occurrence: OccurrenceState, inFlight: InFlight): void {
    if (inFlight.requestId === undefined) {
      return;
    }
    const pane = `pane ${occurrence.paneId} on ${occurrence.nodeId}`;
    const outcome = this.#authority.dispatch(
      occurrence.nodeId,
      inFlight.caller,
      "cancel",
      { targetRequestId: inFlight.requestId },
      { deadline: Deadline.after(this.#callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      this.#onDiagnostic(`${pane} departed; its resize could not be cancelled: ${outcome.reason}`);
      return;
    }
    void outcome.settled.then(
      ({ settlement }) => {
        if (settlement.outcome !== "ok" || !settlement.result.cancelled) {
          this.#onDiagnostic(`${pane} departed; its resize was not cancelled before it was sent`);
        }
      },
      (error: unknown) => {
        this.#onDiagnostic(`${pane} departed; its resize cancel failed: ${String(error)}`);
      },
    );
  }

  #settle(
    occurrence: OccurrenceState,
    inFlight: InFlight,
    settlement: DispatchedSettlement<"pane.resize"> | undefined,
    failure?: string,
  ): void {
    const request = inFlight.setter.message;
    if (settlement?.outcome === "ok") {
      this.#logOutcome(request, settlement.result.outcome ?? "applied", undefined, settlement.requestId);
    } else if (settlement?.outcome === "refused" || settlement?.outcome === "unsupported") {
      const reason = refusalCode(settlement.reason);
      this.#logOutcome(request, "refused", typeof reason === "string" ? reason : settlement.cause, settlement.requestId);
    } else {
      const cause = settlement?.cause ?? failure;
      this.#logOutcome(request, cause === "deadline" ? "timed-out" : "unsettled", cause, inFlight.requestId);
    }
    if (occurrence.inFlight !== inFlight) {
      return;
    }
    occurrence.inFlight = undefined;
    if (occurrence.gone) {
      this.#occurrences.delete(occurrence.key);
      return;
    }
    if (settlement !== undefined && occurrence.desired?.desiredId === inFlight.desiredId) {
      this.#applyOutcome(occurrence, inFlight, settlement);
    }
    this.#evaluate(occurrence);
  }

  /** Only for the value the outcome was sent for: a stop scoped to what it proves, and the reply. */
  #applyOutcome(
    occurrence: OccurrenceState,
    inFlight: InFlight,
    settlement: DispatchedSettlement<"pane.resize">,
  ): void {
    if (settlement.outcome === "ok") {
      const sent = { desiredId: inFlight.desiredId, geometry: inFlight.geometry };
      occurrence.acknowledged = sent;
      if (settlement.result.outcome === "reverted") {
        occurrence.revertStop = sent;
      }
      inFlight.setter.reply(resizedMessage(inFlight.setter.message, settlement.result));
      return;
    }
    if (
      settlement.outcome === "unsupported"
      && this.#authority.controlReadiness(occurrence.nodeId).leg === inFlight.leg
      && !this.#offeredCapabilitiesFor(occurrence.nodeId).includes("pane.resize")
    ) {
      occurrence.capabilityStop = inFlight.leg;
    }
  }
}
