/**
 * The kill report (CAI-2039): one flow per accepted kill member, owned by a registry after the
 * handler returns. The close itself is untouched; this flow only reads the process table around it
 * and reports afterwards, never before its ack, with at most one revision.
 *
 * States: capturing, closing, accepted (awaiting the ack and the first report), report-sent,
 * revision-window, then cancelled or ended. Evidence that arrives while capturing or closing is
 * stored and only acted on once the close is accepted; a cancel discards it.
 */
import { agentKillReportSchema, type AgentKillReportMessage, type SupportedAgentKind } from "@cairn/contract";
import type { PaneProcessesActionResult } from "@cairn/contract/fleet";
import type {
  AttributedAgentGoneMessage,
  FeedMessageListener,
  FeedSubscription,
  KillDepartureKind,
  KillSettlement,
  PaneEndedEvent,
  PaneEndedListener,
} from "../feed/index.ts";
import type { AuthorityCaller } from "../connector-uplink/machine-authority.ts";
import {
  isFullyRemoved,
  killReportVerdict,
  type CaptureEvidence,
  type KillDeparture,
  type ReReadEvidence,
} from "./report-verdict.ts";

export type KillObservationPort = Readonly<{
  captureProcesses(request: Readonly<{
    nodeId: string;
    paneId: string;
    agentKind: SupportedAgentKind | "unknown";
    maxProcesses: number;
    caller: AuthorityCaller;
  }>): Promise<CaptureEvidence>;
  rereadProcesses(request: Readonly<{
    nodeId: string;
    pids: readonly number[];
    caller: AuthorityCaller;
  }>): Promise<ReReadEvidence>;
}>;

/** Bound to the connection that asked, like the stalled sender. */
export type KillReportChannel = Readonly<{
  connection: object;
  send(report: AgentKillReportMessage): void;
  onUnconfirmed?(cause: string): void;
}>;

export type KillReportFeedView = Readonly<{
  onPaneEnded(listener: PaneEndedListener): FeedSubscription;
  subscribe(listener: FeedMessageListener): FeedSubscription;
}>;

export type KillReportOptions = Readonly<{
  port: KillObservationPort;
  feed: KillReportFeedView;
  captureCapMs: number;
  capturesProcessesOnClose?: (nodeId: string) => boolean;
  /** Each read's own deadline; also what reportDueMs adds for the re-read. */
  observationBudgetMs: number;
  retentionMs: number;
  maxCapturedProcesses: number;
}>;

type Timer = (callback: () => void, delayMs: number) => () => void;

export type KillReportIdentity = Readonly<{
  requestId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  sessionId: string;
  paneId: string;
  ownerId: string;
}>;

type FlowState =
  | "capturing"
  | "closing"
  | "accepted"
  | "report-sent"
  | "revision-window"
  | "cancelled"
  | "ended";

type TimerEvidence = Readonly<{ feedAvailable: boolean }>;

function flowKey(identity: KillReportIdentity): string {
  return [identity.ownerId, identity.requestId, identity.occurrenceId].join("\u0000");
}

export class KillReportFlow {
  readonly #identity: KillReportIdentity;
  readonly #channel: KillReportChannel;
  readonly #options: KillReportOptions;
  readonly #caller: AuthorityCaller;
  readonly #clock: () => number;
  readonly #timer: Timer;
  readonly #deadlineMs: number;
  readonly #feedAvailable: () => boolean;
  readonly #onEnded: () => void;
  readonly #onDiagnostic: (message: string) => void;
  #state: FlowState = "capturing";
  #capture: CaptureEvidence | undefined;
  #captureOnClose = false;
  #writtenAtMs: number | undefined;
  #waitMs: number;
  #confirmed: KillDepartureKind | undefined;
  #stall: "departure-timeout" | "post-reset-occupant" | undefined;
  #timerFired: TimerEvidence | undefined;
  #paneClosedSeen = false;
  #paneExitedSeen = false;
  #finalizing = false;
  #ackSent = false;
  #held: AgentKillReportMessage | undefined;
  #revising = false;
  #removePaneListener: FeedSubscription | undefined;
  #removeGoneListener: FeedSubscription | undefined;
  #cancelFlowTimer: (() => void) | undefined;
  #cancelRetentionTimer: (() => void) | undefined;

  public constructor(options: Readonly<{
    identity: KillReportIdentity;
    channel: KillReportChannel;
    report: KillReportOptions;
    caller: AuthorityCaller;
    clock: () => number;
    timer: Timer;
    deadlineMs: number;
    feedAvailable: () => boolean;
    onEnded: () => void;
    onDiagnostic: (message: string) => void;
  }>) {
    this.#identity = options.identity;
    this.#channel = options.channel;
    this.#options = options.report;
    this.#caller = options.caller;
    this.#clock = options.clock;
    this.#timer = options.timer;
    this.#deadlineMs = options.deadlineMs;
    this.#waitMs = options.deadlineMs;
    this.#feedAvailable = options.feedAvailable;
    this.#onEnded = options.onEnded;
    this.#onDiagnostic = options.onDiagnostic;
    // Registered before the capture, so a pane that ends while the capture runs is still seen.
    this.#removePaneListener = options.report.feed.onPaneEnded((event) => {
      this.#paneEnded(event);
    });
  }

  public get state(): FlowState {
    return this.#state;
  }

  public get terminal(): boolean {
    return this.#state === "cancelled" || this.#state === "ended";
  }

  public get extraCaptureBudgetMs(): number {
    return this.#captureOnClose ? this.#options.captureCapMs : 0;
  }

  /**
   * The first of the capture settling and the cap expiring decides; the other is a no-op. A
   * capture that settles after the cap is ignored and recorded as late.
   */
  public async capture(agentKind: SupportedAgentKind | "unknown"): Promise<void> {
    if (this.#options.capturesProcessesOnClose?.(this.#identity.nodeId) === true) {
      this.#captureOnClose = true;
      this.#state = "closing";
      return;
    }
    const { promise, resolve } = Promise.withResolvers<CaptureEvidence>();
    let decided = false;
    const decide = (evidence: CaptureEvidence): void => {
      if (decided) {
        return;
      }
      decided = true;
      cancelCap();
      resolve(evidence);
    };
    const cancelCap = this.#timer(() => {
      decide({ kind: "unobserved", reason: "late" });
    }, this.#options.captureCapMs);
    this.#options.port.captureProcesses({
      nodeId: this.#identity.nodeId,
      paneId: this.#identity.paneId,
      agentKind,
      maxProcesses: this.#options.maxCapturedProcesses,
      caller: this.#caller,
    }).then(decide, (error: unknown) => {
      decide({ kind: "unobserved", reason: `failed: ${error instanceof Error ? error.message : String(error)}` });
    });
    this.#capture = await promise;
    this.#onDiagnostic(JSON.stringify({
      action: "kill-capture", requestId: this.#identity.requestId, agentKind, evidence: this.#capture,
    }));
    if (this.#state === "capturing") {
      this.#state = "closing";
    }
  }

  /** The write marker: the flow's own timer runs from here, with the feed up or down. */
  public markWritten(minimumWaitMs = 0): void {
    if (this.terminal || this.#writtenAtMs !== undefined) {
      return;
    }
    this.#writtenAtMs = this.#clock();
    this.#waitMs = Math.max(this.#deadlineMs, minimumWaitMs);
    this.#cancelFlowTimer = this.#timer(() => {
      this.#cancelFlowTimer = undefined;
      this.#timerFired = { feedAvailable: this.#feedAvailable() };
      this.#maybeFinalize();
    }, this.#waitMs);
  }

  public observeCloseCapture(capture: PaneProcessesActionResult | undefined): void {
    if (this.#state !== "closing") return;
    // A timed-out report read must not discard the close's successful pre-close observation.
    const legacyReadWasLate = this.#capture?.kind === "unobserved" && this.#capture.reason === "late";
    if ((this.#captureOnClose || legacyReadWasLate) && capture?.status === "observed" && capture.processes.length > 0
      && (!this.#captureOnClose || capture.processes.length <= this.#options.maxCapturedProcesses)) {
      this.#capture = { kind: "ok", capture };
      this.#onDiagnostic(JSON.stringify({ action: "kill-close-capture", requestId: this.#identity.requestId, evidence: this.#capture }));
    } else if (this.#captureOnClose) {
      const reason = capture?.status === "unobserved" ? capture.reason
        : capture?.status === "observed" && capture.processes.length > this.#options.maxCapturedProcesses ? "too-many-processes" : "close-capture-unavailable";
      this.#capture = { kind: "unobserved", reason };
      this.#onDiagnostic(JSON.stringify({ action: "kill-close-capture", requestId: this.#identity.requestId, evidence: this.#capture }));
    }
  }

  /** Every settlement the kill wait sees, including the one before the close reply. */
  public observeSettlement(settlement: KillSettlement): void {
    if (this.terminal) {
      return;
    }
    if (settlement.kind === "confirmed") {
      this.#confirmation(settlement.departure ?? "snapshot-absent");
      return;
    }
    this.#stall ??= settlement.evidence;
    this.#maybeFinalize();
  }

  /** Returns reportDueMs for the ack: the rest of the departure deadline plus one re-read. */
  public accepted(): number {
    if (this.#state !== "capturing" && this.#state !== "closing") {
      return 0;
    }
    this.#state = "accepted";
    const elapsedMs = this.#writtenAtMs === undefined ? 0 : this.#clock() - this.#writtenAtMs;
    this.#maybeFinalize();
    return Math.max(0, Math.floor(this.#waitMs - elapsedMs + this.#options.observationBudgetMs));
  }

  public ackSent(): void {
    if (this.#state !== "accepted" || this.#ackSent) {
      return;
    }
    this.#ackSent = true;
    this.#trySend();
  }

  /** A non-accepted close, a lost connection, an ack that never went out, or shutdown. */
  public cancel(): void {
    this.#terminate("cancelled");
  }

  #confirmation(departure: KillDepartureKind): void {
    this.#confirmed ??= departure;
    if (this.#state === "revision-window") {
      this.#revise();
      return;
    }
    this.#maybeFinalize();
  }

  #paneEnded(event: PaneEndedEvent): void {
    if (this.terminal || event.nodeId !== this.#identity.nodeId || event.paneId !== this.#identity.paneId) {
      return;
    }
    const occupant = event.occupantOccurrenceIds.includes(this.#identity.occurrenceId);
    const otherOfTheSameEnding = event.occupantOccurrenceIds.length === 0
      && (event.event === "pane.closed" ? this.#paneExitedSeen : this.#paneClosedSeen);
    if (!occupant && !otherOfTheSameEnding) {
      return;
    }
    if (event.event === "pane.closed") {
      this.#paneClosedSeen = true;
    } else {
      this.#paneExitedSeen = true;
    }
  }

  #maybeFinalize(): void {
    if (this.#state !== "accepted" || this.#finalizing) {
      return;
    }
    if (this.#confirmed === undefined && this.#stall === undefined && this.#timerFired === undefined) {
      return;
    }
    this.#finalizing = true;
    this.#cancelFlowTimer?.();
    this.#cancelFlowTimer = undefined;
    void this.#reportOnce(1);
  }

  async #reportOnce(revision: 1 | 2): Promise<void> {
    const capture = this.#capture ?? { kind: "unobserved", reason: "late" };
    let reread: ReReadEvidence = { kind: "not-requested" };
    if (capture.kind === "ok") {
      const pids = capture.capture.processes.map((member) => member.pid);
      try {
        reread = await this.#options.port.rereadProcesses({
          nodeId: this.#identity.nodeId,
          pids,
          caller: this.#caller,
        });
      } catch (error: unknown) {
        reread = { kind: "failed", reason: `failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    if (this.terminal) {
      return;
    }
    // One synchronous step from here: evidence that arrives after it counts for no report built now.
    this.#onDiagnostic(JSON.stringify({
      action: "kill-reread", requestId: this.#identity.requestId,
      evidence: reread.kind === "ok" ? { ...reread, rows: [...reread.rows.values()] } : reread,
    }));
    const report = this.#build(revision, capture, reread);
    if (revision === 1) {
      this.#held = report;
      this.#trySend();
      return;
    }
    this.#send(report);
    this.#terminate("ended");
  }

  #departure(): KillDeparture {
    if (this.#paneClosedSeen) {
      return { departure: "pane-closed-seen" };
    }
    if (this.#paneExitedSeen) {
      return { departure: "pane-exited-seen" };
    }
    if (this.#confirmed !== undefined) {
      return { departure: "snapshot-absent" };
    }
    if (this.#stall !== undefined) {
      return {
        departure: "not-confirmed",
        departureReason: this.#stall === "post-reset-occupant" ? "post-reset-occupant" : "stalled",
      };
    }
    return {
      departure: "not-confirmed",
      departureReason: this.#timerFired?.feedAvailable === false ? "feed-unavailable" : "deadline",
    };
  }

  #build(revision: 1 | 2, capture: CaptureEvidence, reread: ReReadEvidence): AgentKillReportMessage {
    const verdict = killReportVerdict(capture, reread);
    const agent = capture.kind === "ok" ? capture.capture.agent : undefined;
    const departure = this.#departure();
    const identity = this.#identity;
    return agentKillReportSchema.parse({
      type: "agent.kill.report",
      requestId: identity.requestId,
      nodeId: identity.nodeId,
      agentId: identity.agentId,
      occurrenceId: identity.occurrenceId,
      sessionId: identity.sessionId,
      paneId: identity.paneId,
      revision,
      departure: departure.departure,
      ...(departure.departureReason === undefined ? {} : { departureReason: departure.departureReason }),
      verdict: verdict.verdict,
      fullyRemoved: isFullyRemoved(verdict, departure),
      agentProcess: verdict.agentProcess,
      agentIdentified: verdict.agentIdentified,
      ...(agent?.kind === "identified" && agent.provider !== undefined ? { agentProvider: agent.provider } : {}),
      coverage: verdict.coverage,
      ...(verdict.captureReason === undefined ? {} : { captureReason: verdict.captureReason }),
      ...(verdict.rereadReason === undefined ? {} : { rereadReason: verdict.rereadReason }),
      unobservedCount: verdict.unobservedCount,
      survivors: verdict.survivors,
      zombies: verdict.zombies,
      ...(verdict.sampledAt === undefined ? {} : { sampledAt: verdict.sampledAt }),
      ...(verdict.rereadAt === undefined ? {} : { rereadAt: verdict.rereadAt }),
    });
  }

  #trySend(): void {
    const held = this.#held;
    if (this.#state !== "accepted" || !this.#ackSent || held === undefined) {
      return;
    }
    this.#held = undefined;
    this.#send(held);
    this.#state = "report-sent";
    if (held.departure !== "not-confirmed") {
      this.#terminate("ended");
      return;
    }
    this.#state = "revision-window";
    this.#cancelRetentionTimer = this.#timer(() => {
      this.#cancelRetentionTimer = undefined;
      if (!this.#revising) {
        this.#terminate("ended");
      }
    }, this.#options.retentionMs);
    this.#removeGoneListener = this.#options.feed.subscribe((message) => {
      if (message.message.type === "agent.gone") {
        this.#goneObserved(message as AttributedAgentGoneMessage);
      }
    });
    // A confirmation that landed while the first report was being built opens the revision at once.
    if (this.#confirmed !== undefined) {
      this.#revise();
    }
  }

  #goneObserved(gone: AttributedAgentGoneMessage): void {
    if (gone.nodeId !== this.#identity.nodeId || gone.message.occurrenceId !== this.#identity.occurrenceId) {
      return;
    }
    this.#confirmation(gone.message.reason === "pane-closed" ? "pane-ended" : "snapshot-absent");
  }

  #revise(): void {
    if (this.#state !== "revision-window" || this.#revising) {
      return;
    }
    this.#revising = true;
    void this.#reportOnce(2);
  }

  #send(report: AgentKillReportMessage): void {
    try {
      this.#channel.send(report);
    } catch (error: unknown) {
      this.#onDiagnostic(`kill report for ${report.requestId} could not be sent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #terminate(state: "cancelled" | "ended"): void {
    if (this.terminal) {
      return;
    }
    this.#state = state;
    this.#held = undefined;
    this.#cancelFlowTimer?.();
    this.#cancelFlowTimer = undefined;
    this.#cancelRetentionTimer?.();
    this.#cancelRetentionTimer = undefined;
    this.#removePaneListener?.();
    this.#removePaneListener = undefined;
    this.#removeGoneListener?.();
    this.#removeGoneListener = undefined;
    this.#onEnded();
  }
}

/** Owns every flow once the handler has returned; the kill wait never does. */
export class KillReportRegistry {
  readonly #byConnection = new Map<object, Map<string, KillReportFlow>>();

  public has(connection: object, identity: KillReportIdentity): boolean {
    return this.#byConnection.get(connection)?.has(flowKey(identity)) === true;
  }

  public add(connection: object, identity: KillReportIdentity, flow: KillReportFlow): void {
    const flows = this.#byConnection.get(connection) ?? new Map<string, KillReportFlow>();
    flows.set(flowKey(identity), flow);
    this.#byConnection.set(connection, flows);
  }

  public remove(connection: object, identity: KillReportIdentity, flow: KillReportFlow): void {
    const flows = this.#byConnection.get(connection);
    if (flows?.get(flowKey(identity)) !== flow) {
      return;
    }
    flows.delete(flowKey(identity));
    if (flows.size === 0) {
      this.#byConnection.delete(connection);
    }
  }

  public get(connection: object, identity: KillReportIdentity): KillReportFlow | undefined {
    return this.#byConnection.get(connection)?.get(flowKey(identity));
  }

  public cancelConnection(connection: object): void {
    for (const flow of [...(this.#byConnection.get(connection)?.values() ?? [])]) {
      flow.cancel();
    }
  }

  public cancelAll(): void {
    for (const connection of [...this.#byConnection.keys()]) {
      this.cancelConnection(connection);
    }
  }

  public get size(): number {
    let count = 0;
    for (const flows of this.#byConnection.values()) {
      count += flows.size;
    }
    return count;
  }
}
