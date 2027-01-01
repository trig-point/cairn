/**
 * Terminating a named launch through the one seam the daemon exposes: closing its pane, under the
 * session lease. Two things are kept strictly apart here. The daemon result says whether the close
 * was written and accepted, and is delivered exactly once to the requester. Death is the feed's
 * agent.gone for the same occurrence, which routinely arrives first, because the daemon emits
 * pane.closed inside close_pane before its own response returns.
 */
import {
  agentKillAckSchema,
  agentKillStalledSchema,
  errorSchema,
  type AgentKillAckMessage,
  type AgentKillMessage,
  type AgentKillStalledMessage,
  type ErrorMessage,
  type SupportedAgentKind,
} from "@cairn/contract";
import type { PaneProcessesActionResult } from "@cairn/contract/fleet";
import {
  monotonicNowMs,
  type DaemonAdmissionValidator,
  type DaemonAdmissionVerdict,
} from "../daemon/index.ts";
import type {
  AttributedAgentFeedStatusMessage,
  KillSettlement,
  KillTargetRecord,
  PendingKillHandlers,
  PendingKillMembership,
  PendingKillTarget,
} from "../feed/index.ts";
import type { AuthorityCaller } from "../connector-uplink/machine-authority.ts";
import { occurrenceLeaseKey, type LeaseKey, type LeaseRegistry } from "../lease/index.ts";
import type { AgentInputOrder } from "../restart/index.ts";
import {
  KillReportFlow,
  KillReportRegistry,
  type KillReportChannel,
  type KillReportIdentity,
  type KillReportOptions,
} from "./report-flow.ts";

export type { KillReportChannel, KillReportOptions } from "./report-flow.ts";

export const FEED_LOST_BEFORE_KILL_WRITE = "feed-lost-before-kill-write";

export type KillClock = () => number;
export type KillTimer = (callback: () => void, delayMs: number) => () => void;

/**
 * What only the adapter can classify, because only it sees the daemon client's error taxonomy.
 * Whether a failure was pre-write or post-write is the handler's call, from its own write marker.
 */
export type KillCloseOutcome =
  | Readonly<{ kind: "accepted"; processCapture?: PaneProcessesActionResult }>
  | Readonly<{ kind: "refused"; daemonCode: string; message: string }>
  | Readonly<{ kind: "stale-target"; message: string; feedChanged?: true }>
  | Readonly<{
      kind: "admission-refused";
      verdict: Exclude<DaemonAdmissionVerdict, { readonly kind: "ok" }>;
      message: string;
    }>
  | Readonly<{ kind: "not-connected"; message: string }>
  | Readonly<{ kind: "unknown"; message: string }>
  | Readonly<{ kind: "failed"; message: string }>;

export class KillCapabilityAbsent extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "KillCapabilityAbsent";
  }
}

export type KillCloseRequest = Readonly<{
  nodeId: string;
  paneId: string;
  extraCaptureBudgetMs?: number;
  processCapture?: Readonly<{ agentKind: SupportedAgentKind | "unknown"; maxProcesses: number }>;
  expectedGeneration: number | undefined;
  caller: AuthorityCaller;
  admission: DaemonAdmissionValidator;
  /**
   * Runs when the transport accepts the close frame;
   * minimumWaitMs is how long the dispatched close may take to settle.
   */
  onWriteAttempted: (minimumWaitMs?: number) => void;
}>;

export interface KillDaemonPort {
  closePane(request: KillCloseRequest): Promise<KillCloseOutcome>;
}

/** The consumer surface a kill needs; FeedConsumer satisfies it. */
export interface KillFeedView {
  getFeedStatuses(): readonly AttributedAgentFeedStatusMessage[];
  feedGenerationFor(nodeId: string): number | undefined;
  lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined;
  registerPendingKill(
    nodeId: string,
    target: PendingKillTarget,
    memberId: string,
    handlers: PendingKillHandlers,
  ): PendingKillMembership | undefined;
}

/**
 * Bound to the connection that made the request, not looked up by owner when the report is due.
 * A later connection can carry the same ownerId, and it never asked for this kill.
 */
export type KillStalledSender = (message: AgentKillStalledMessage) => void;

/**
 * An explicit stop's way to take the lease. The router binds it to the requesting connection:
 * `claim` moves the lease to that owner and returns its new epoch, or the refusal to send.
 */
export type KillTakeover = Readonly<{
  isLive(): boolean;
  claim(key: LeaseKey): Readonly<{ epoch: number }> | ErrorMessage;
}>;

type TakeoverTurn = Readonly<{
  takeover: KillTakeover;
  /** The session whose input chain this turn holds, as the record had it when the turn was queued. */
  reservedSessionId: string | undefined;
}>;

export type SessionKillHandlerOptions = Readonly<{
  feed: KillFeedView;
  leases: LeaseRegistry;
  port: KillDaemonPort;
  /** Orders an explicit stop with the agent's input frames; absent, a stop runs at once. */
  inAgentOrder?: AgentInputOrder;
  /** How long one member waits for a departure once its own write is attempted. */
  deadlineMs: number;
  /** Absent, a kill sends no process report and its ack carries no reportDueMs. */
  report?: KillReportOptions;
  clock?: KillClock;
  timer?: KillTimer;
  onDiagnostic?: (message: string) => void;
}>;

type KillAdmission = Readonly<{
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  paneId: string;
  /** The lease's session id: the record's session, or its occurrence key when it has none. */
  sessionId: string;
  recordSessionId: string | undefined;
  ownerId: string;
  epoch: number;
  requestId: string;
}>;

type AdmittedTarget = Readonly<{
  admission: KillAdmission;
  record: KillTargetRecord;
  current: (() => boolean) | undefined;
  refusal: (() => string | undefined) | undefined;
}>;

type AdmissionOutcome =
  | Readonly<{ kind: "admitted"; target: AdmittedTarget }>
  | Readonly<{ kind: "refused"; error: ErrorMessage }>;

/** The consumer's member key plus the entry key it lives under. */
function attemptKeyFor(admission: KillAdmission): string {
  return [
    admission.ownerId,
    admission.requestId,
    admission.agentId,
    admission.occurrenceId,
  ].join("\u0000");
}

function createError(
  requestId: string,
  code: ErrorMessage["code"],
  message: string,
  daemonCode?: string,
): ErrorMessage {
  return errorSchema.parse({
    type: "error",
    requestId,
    code,
    message,
    ...(daemonCode === undefined ? {} : { daemonCode }),
  });
}

/** The pre-write verdicts keep their own names; folding them into kill-not-sent would report a
 * transport failure for a lease the requester lost. */
function admissionVerdictError(
  requestId: string,
  admission: KillAdmission,
  verdict: Exclude<DaemonAdmissionVerdict, { readonly kind: "ok" }>,
): ErrorMessage {
  if (verdict.kind === "no-lease") {
    return createError(
      requestId,
      "no-lease",
      `Owner ${admission.ownerId} does not hold the lease for session ${admission.sessionId} on node ${admission.nodeId}`,
    );
  }
  if (verdict.kind === "stale-owner") {
    return createError(
      requestId,
      "stale-owner",
      `Kill epoch ${String(admission.epoch)} is stale for session ${admission.sessionId} on node ${admission.nodeId}; current owner is ${verdict.ownerId} and current epoch is ${String(verdict.epoch)}`,
    );
  }
  return createError(
    requestId,
    "target-not-found",
    `Occurrence ${admission.occurrenceId} of agent ${admission.agentId} on node ${admission.nodeId} is no longer the announced occupant of pane ${admission.paneId}`,
  );
}

export class SessionKillHandler {
  readonly #feed: KillFeedView;
  readonly #leases: LeaseRegistry;
  readonly #port: KillDaemonPort;
  readonly #inAgentOrder: AgentInputOrder;
  readonly #deadlineMs: number;
  readonly #clock: KillClock;
  readonly #timer: KillTimer;
  readonly #onDiagnostic: (message: string) => void;
  readonly #report: KillReportOptions | undefined;
  readonly #reportFlows = new KillReportRegistry();
  /** Joining an attempt already here is what keeps one request to one write and one settlement. */
  readonly #liveAttempts = new Map<string, Promise<AgentKillAckMessage | ErrorMessage>>();

  public constructor(options: SessionKillHandlerOptions) {
    if (!Number.isInteger(options.deadlineMs) || options.deadlineMs <= 0) {
      throw new RangeError("deadlineMs must be a positive integer");
    }
    this.#feed = options.feed;
    this.#leases = options.leases;
    this.#port = options.port;
    this.#inAgentOrder = options.inAgentOrder ?? (async (_nodeId, _sessionId, _occurrenceId, operation) => await operation());
    this.#deadlineMs = options.deadlineMs;
    this.#report = options.report;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      return () => {
        clearTimeout(handle);
      };
    });
    this.#onDiagnostic = options.onDiagnostic ?? ((): void => undefined);
  }

  /**
   * Returns as soon as the daemon result or a refusal is known. The observation outlives this
   * call, so a later stalled report is a separate send and the router's serial dispatcher is
   * never held open by a wait that can run for the whole deadline.
   */
  public async handleClientMessage(
    message: AgentKillMessage,
    ownerId: string,
    sendStalled: KillStalledSender,
    reports?: KillReportChannel,
    takeover?: KillTakeover,
    current?: () => boolean,
    refusal?: () => string | undefined,
  ): Promise<AgentKillAckMessage | ErrorMessage> {
    if (takeover === undefined) {
      return this.#handle(message, ownerId, sendStalled, reports, undefined, current, refusal);
    }
    // The recorded session picks the chains, never the request's claim; the turn checks it again.
    const reservedSessionId = this.#feed.lookupKillTarget(message.nodeId, message.agentId)?.sessionId;
    return this.#inAgentOrder(
      message.nodeId,
      reservedSessionId,
      message.occurrenceId,
      () => this.#handle(message, ownerId, sendStalled, reports, { takeover, reservedSessionId }, current, refusal),
    );
  }

  async #handle(
    message: AgentKillMessage,
    ownerId: string,
    sendStalled: KillStalledSender,
    reports: KillReportChannel | undefined,
    turn: TakeoverTurn | undefined,
    current: (() => boolean) | undefined,
    refusal: (() => string | undefined) | undefined,
  ): Promise<AgentKillAckMessage | ErrorMessage> {
    if (turn?.takeover.isLive() === false) {
      this.#onDiagnostic(`kill ${message.requestId} dropped: the requester disconnected before its turn`);
      return createError(message.requestId, "no-lease", "The requester disconnected before the stop was admitted");
    }
    if (current?.() === false) return createError(message.requestId, "unauthorized", "Operator sign-in required");
    const outcome = this.#admit(message, ownerId, turn, () => current?.() !== false && turn?.takeover.isLive() !== false, refusal);
    if (outcome.kind === "refused") {
      return outcome.error;
    }
    // A retry whose lease went stale while the first attempt was in flight is still refused.
    const attemptKey = attemptKeyFor(outcome.target.admission);
    const liveAttempt = this.#liveAttempts.get(attemptKey);
    if (liveAttempt !== undefined) {
      // A joiner gets today's result and no report, so its ack promises none.
      return withoutReportDue(await liveAttempt);
    }
    // The key is held for the MEMBER's life, not the daemon call's. The two end at different
    // moments, and a key dropped at the earlier one leaves the consumer's member behind.
    let forgotten = false;
    const forget = (): void => {
      if (forgotten) {
        return;
      }
      forgotten = true;
      this.#liveAttempts.delete(attemptKey);
    };
    const flow = this.#createFlow(outcome.target, reports);
    const attempt = this.#closeReported(outcome.target, sendStalled, forget, flow, reports?.onUnconfirmed);
    this.#liveAttempts.set(attemptKey, attempt);
    try {
      return await attempt;
    } catch (error: unknown) {
      forget();
      throw error;
    }
  }

  /** The router calls this right after the ack went out; a held report follows it. */
  public ackSent(connection: object, ownerId: string, response: AgentKillAckMessage | ErrorMessage): void {
    this.#flowFor(connection, ownerId, response)?.ackSent();
  }

  /** The ack could not be sent, so no report may follow it. */
  public ackNotSent(connection: object, ownerId: string, response: AgentKillAckMessage | ErrorMessage): void {
    this.#flowFor(connection, ownerId, response)?.cancel();
  }

  public connectionClosed(connection: object): void {
    this.#reportFlows.cancelConnection(connection);
  }

  public close(): void {
    this.#reportFlows.cancelAll();
  }

  public get reportFlowCount(): number {
    return this.#reportFlows.size;
  }

  #flowFor(
    connection: object,
    ownerId: string,
    response: AgentKillAckMessage | ErrorMessage,
  ): KillReportFlow | undefined {
    if (response.type !== "agent.kill.ack" || response.reportDueMs === undefined) {
      return undefined;
    }
    return this.#reportFlows.get(connection, {
      requestId: response.requestId,
      ownerId,
      nodeId: response.nodeId,
      agentId: response.agentId,
      occurrenceId: response.occurrenceId,
      sessionId: response.sessionId,
      paneId: response.paneId,
    });
  }

  /** No flow while one is still live for the same key: that kill gets today's result only. */
  #createFlow(target: AdmittedTarget, reports: KillReportChannel | undefined): KillReportFlow | undefined {
    const options = this.#report;
    if (options === undefined || reports === undefined) {
      return undefined;
    }
    const admission = target.admission;
    const identity: KillReportIdentity = {
      requestId: admission.requestId,
      nodeId: admission.nodeId,
      agentId: admission.agentId,
      occurrenceId: admission.occurrenceId,
      sessionId: admission.sessionId,
      paneId: admission.paneId,
      ownerId: admission.ownerId,
    };
    if (this.#reportFlows.has(reports.connection, identity)) {
      return undefined;
    }
    const flow: KillReportFlow = new KillReportFlow({
      identity,
      channel: reports,
      report: options,
      caller: callerFor(admission),
      clock: this.#clock,
      timer: this.#timer,
      deadlineMs: this.#deadlineMs,
      feedAvailable: () => this.#feedAvailable(admission.nodeId),
      onEnded: () => {
        this.#reportFlows.remove(reports.connection, identity, flow);
      },
      onDiagnostic: this.#onDiagnostic,
    });
    this.#reportFlows.add(reports.connection, identity, flow);
    return flow;
  }

  /** Only an accepted close keeps its flow; every other result drops it with all it holds. */
  async #closeReported(
    target: AdmittedTarget,
    sendStalled: KillStalledSender,
    onMemberFinished: () => void,
    flow: KillReportFlow | undefined,
    onUnconfirmed: KillReportChannel["onUnconfirmed"],
  ): Promise<AgentKillAckMessage | ErrorMessage> {
    let response: AgentKillAckMessage | ErrorMessage;
    try {
      if (flow !== undefined) {
        await flow.capture(target.record.agentKind ?? "unknown");
      }
      response = await this.#close(target, sendStalled, onMemberFinished, flow, onUnconfirmed);
    } catch (error: unknown) {
      flow?.cancel();
      throw error;
    }
    if (flow === undefined || flow.terminal) {
      return response;
    }
    if (response.type !== "agent.kill.ack" || response.daemonResult !== "accepted") {
      flow.cancel();
      return response;
    }
    return agentKillAckSchema.parse({ ...response, reportDueMs: flow.accepted() });
  }

  /**
   * The approach's admission order, in that order and no other, entirely before any daemon write.
   * A record with no session is admitted only under its own occurrence lease, which is exactly
   * who could already drive that pane; any other session id is target-has-no-session.
   */
  #admit(message: AgentKillMessage, ownerId: string, turn: TakeoverTurn | undefined,
    current: (() => boolean) | undefined, refusal: (() => string | undefined) | undefined): AdmissionOutcome {
    const statuses = this.#feed.getFeedStatuses();
    const machineStatus = statuses.find((status) => status.nodeId === message.nodeId);
    if (machineStatus === undefined) {
      return {
        kind: "refused",
        error: createError(
          message.requestId,
          "machine-not-connected",
          `Node ${message.nodeId} is not a connected machine`,
        ),
      };
    }
    if (machineStatus.message.status !== "feed-available") {
      // A request during feed loss is never target-not-found: the records were cleared, so their
      // absence says nothing about whether the target exists.
      return {
        kind: "refused",
        error: createError(
          message.requestId,
          "feed-unavailable",
          `The feed for node ${message.nodeId} is unavailable, so the kill target cannot be identified`,
        ),
      };
    }

    const record = this.#feed.lookupKillTarget(message.nodeId, message.agentId);
    const notFound: AdmissionOutcome = {
      kind: "refused",
      error: createError(
        message.requestId,
        "target-not-found",
        `No announced occurrence ${message.occurrenceId} of agent ${message.agentId} occupies pane ${message.paneId} on node ${message.nodeId}`,
      ),
    };
    if (
      record === undefined
      || !record.announced
      || record.occurrenceId !== message.occurrenceId
      || record.paneId !== message.paneId
    ) {
      // An unannounced record emits no wire departure, so closing one could only end in a
      // stalled report for a death nobody would ever be told about.
      return notFound;
    }
    const leaseSessionId = record.sessionId
      ?? occurrenceLeaseKey(message.nodeId, record.occurrenceId).sessionId;
    if (record.sessionId === undefined && message.sessionId !== leaseSessionId) {
      return {
        kind: "refused",
        error: createError(
          message.requestId,
          "target-has-no-session",
          `Occurrence ${message.occurrenceId} of agent ${message.agentId} on node ${message.nodeId} has no session, so no session lease can authorize killing it`,
        ),
      };
    }
    if (record.sessionId !== undefined && record.sessionId !== message.sessionId) {
      return notFound;
    }
    if (turn !== undefined && record.sessionId !== turn.reservedSessionId) {
      // The chains held for this turn no longer cover the agent's input.
      return notFound;
    }
    const denied = refusal?.();
    if (denied !== undefined) return { kind: "refused", error: createError(message.requestId, "unauthorized", denied) };

    // The lease moves only after every binding above has held, and a refusal that follows it is
    // still a refusal: taking the lease is not a stop.
    let epoch = message.epoch;
    if (turn !== undefined) {
      const claimed = turn.takeover.claim({ nodeId: message.nodeId, sessionId: leaseSessionId });
      if ("type" in claimed) {
        return { kind: "refused", error: claimed };
      }
      epoch = claimed.epoch;
    }
    const admission: KillAdmission = {
      nodeId: message.nodeId,
      agentId: message.agentId,
      occurrenceId: message.occurrenceId,
      paneId: message.paneId,
      // The lease is keyed on the session the RECORD holds, never the one the request claimed,
      // so a valid lease on another session cannot authorize a kill through a forged field.
      sessionId: leaseSessionId,
      recordSessionId: record.sessionId,
      ownerId,
      epoch,
      requestId: message.requestId,
    };
    const verdict = this.#authorize(admission);
    if (verdict.kind !== "ok") {
      return {
        kind: "refused",
        error: admissionVerdictError(message.requestId, admission, verdict),
      };
    }
    return { kind: "admitted", target: { admission, record, current, refusal } };
  }

  #leaseKey(admission: KillAdmission): LeaseKey {
    return { nodeId: admission.nodeId, sessionId: admission.sessionId };
  }

  #authorize(admission: KillAdmission): DaemonAdmissionVerdict {
    const authorization = this.#leases.authorizeSessionMutation(
      this.#leaseKey(admission),
      admission.ownerId,
      admission.epoch,
    );
    if (authorization.ok) {
      return { kind: "ok" };
    }
    if (authorization.reason === "no-lease") {
      return { kind: "no-lease" };
    }
    if (authorization.ownerId === undefined || authorization.epoch === undefined) {
      throw new Error("stale-owner authorization must include the current owner and epoch");
    }
    return { kind: "stale-owner", ownerId: authorization.ownerId, epoch: authorization.epoch };
  }

  /** Repeats the whole admission at the write boundary, because a lease can change while the
   * socket connects and a replacement can be observed between the lookup and the frame. */
  #revalidate(target: AdmittedTarget): DaemonAdmissionVerdict {
    const admission = target.admission;
    if (target.current?.() === false) {
      this.#onDiagnostic(`kill ${admission.requestId} refused at the write: the requester disconnected`);
      return { kind: "no-lease" };
    }
    const statuses = this.#feed.getFeedStatuses();
    const machineStatus = statuses.find((status) => status.nodeId === admission.nodeId);
    if (machineStatus === undefined || machineStatus.message.status !== "feed-available") {
      return { kind: "not-found" };
    }
    const record = this.#feed.lookupKillTarget(admission.nodeId, admission.agentId);
    if (
      record === undefined
      || !record.announced
      || record.occurrenceId !== admission.occurrenceId
      || record.paneId !== admission.paneId
      || record.sessionId !== admission.recordSessionId
    ) {
      return { kind: "not-found" };
    }
    return this.#authorize(admission);
  }

  async #close(
    target: AdmittedTarget,
    sendStalled: KillStalledSender,
    onMemberFinished: () => void,
    flow: KillReportFlow | undefined,
    onUnconfirmed: KillReportChannel["onUnconfirmed"],
  ): Promise<AgentKillAckMessage | ErrorMessage> {
    const admission = target.admission;
    // Two connections can send the same requestId, so the owner is part of the member key.
    const memberId = `${admission.ownerId}\u0000${admission.requestId}`;
    const pendingTarget: PendingKillTarget = {
      agentId: admission.agentId,
      occurrenceId: admission.occurrenceId,
      paneId: admission.paneId,
      sessionId: admission.recordSessionId,
      generation: target.record.generation,
      terminalId: target.record.terminalId,
      agentStatus: target.record.agentStatus,
    };
    const wait = new KillWait(
      admission,
      this.#clock,
      this.#timer,
      this.#deadlineMs,
      sendStalled,
      () => this.#feedAvailable(admission.nodeId),
      this.#onDiagnostic,
      onMemberFinished,
      (settlement) => {
        flow?.observeSettlement(settlement);
      },
    );
    const membership = this.#feed.registerPendingKill(
      admission.nodeId,
      pendingTarget,
      memberId,
      {
        onSettled: (settlement) => {
          wait.settle(settlement);
        },
        onCancelled: () => {
          wait.cancel();
        },
      },
    );
    if (membership === undefined) {
      // No member was ever registered, so nothing will release one.
      onMemberFinished();
      return createError(
        admission.requestId,
        "machine-not-connected",
        `Node ${admission.nodeId} is not a connected machine`,
      );
    }
    wait.attach(membership);

    // The entry is registered before the write because the daemon publishes pane.closed inside
    // close_pane, before its response returns: a wait armed after the call would miss the
    // departure it exists to observe.
    const secondRead = this.#feed.lookupKillTarget(admission.nodeId, admission.agentId);
    if (
      secondRead === undefined
      || !secondRead.announced
      || secondRead.occurrenceId !== admission.occurrenceId
      || secondRead.paneId !== admission.paneId
      || secondRead.sessionId !== admission.recordSessionId
    ) {
      wait.abandon();
      if (!this.#feedAvailable(admission.nodeId) || this.#feed.feedGenerationFor(admission.nodeId) !== target.record.generation) onUnconfirmed?.(FEED_LOST_BEFORE_KILL_WRITE);
      return createError(
        admission.requestId,
        "target-not-found",
        `Occurrence ${admission.occurrenceId} of agent ${admission.agentId} on node ${admission.nodeId} departed before the close could be written`,
      );
    }

    const extraCaptureBudgetMs = flow?.extraCaptureBudgetMs ?? 0;
    const maxProcesses = this.#report?.maxCapturedProcesses;
    let outcome: KillCloseOutcome;
    let denied: string | undefined;
    let feedLostAtWrite = false;
    try {
      outcome = await this.#port.closePane({
        nodeId: admission.nodeId,
        paneId: admission.paneId,
        expectedGeneration: secondRead.generation,
        ...(extraCaptureBudgetMs > 0 && maxProcesses !== undefined ? {
          extraCaptureBudgetMs,
          processCapture: { agentKind: target.record.agentKind ?? "unknown", maxProcesses },
        } : {}),
        caller: callerFor(admission),
        admission: { admit: () => {
          denied = undefined;
          const verdict = this.#revalidate(target);
          if (verdict.kind !== "ok" && (!this.#feedAvailable(admission.nodeId)
            || this.#feed.feedGenerationFor(admission.nodeId) !== target.record.generation)) feedLostAtWrite = true;
          if (verdict.kind !== "ok") return verdict;
          denied = target.refusal?.();
          return denied === undefined ? verdict : { kind: "no-lease" };
        } },
        onWriteAttempted: (minimumWaitMs) => {
          // The wait's timer is armed first, so at a shared deadline its stall is seen before the
          // flow's own timer fires.
          wait.markWritten(minimumWaitMs);
          flow?.markWritten(minimumWaitMs);
        },
      });
    } catch (error: unknown) {
      if (error instanceof KillCapabilityAbsent) {
        wait.abandon();
        return createError(admission.requestId, "validation-failed", error.message);
      }
      throw error;
    }
    if (outcome.kind === "accepted") {
      flow?.observeCloseCapture(outcome.processCapture);
    }
    if ((outcome.kind === "stale-target" && outcome.feedChanged === true)
      || (outcome.kind === "admission-refused" && feedLostAtWrite)) onUnconfirmed?.(FEED_LOST_BEFORE_KILL_WRITE);
    if (outcome.kind === "admission-refused" && denied !== undefined) {
      wait.abandon();
      return createError(admission.requestId, "unauthorized", denied);
    }
    const response = this.#classify(target, wait, outcome);
    if (response.type === "agent.kill.ack" && response.daemonResult === "unknown" && "message" in outcome) {
      onUnconfirmed?.(outcome.message);
    }
    return response;
  }

  #classify(
    target: AdmittedTarget,
    wait: KillWait,
    outcome: KillCloseOutcome,
  ): AgentKillAckMessage | ErrorMessage {
    const admission = target.admission;
    if (outcome.kind === "accepted") {
      return agentKillAckSchema.parse({
        type: "agent.kill.ack",
        requestId: admission.requestId,
        nodeId: admission.nodeId,
        agentId: admission.agentId,
        occurrenceId: admission.occurrenceId,
        sessionId: admission.sessionId,
        paneId: admission.paneId,
        daemonResult: "accepted",
      });
    }
    if (outcome.kind === "refused") {
      // An explicit refusal is proof the daemon decided rather than acted, so this member has
      // nothing to observe. The shared entry stays for whoever else is still waiting.
      wait.abandon();
      return createError(
        admission.requestId,
        "kill-refused-by-daemon",
        `The daemon refused to close pane ${admission.paneId} on node ${admission.nodeId}: ${outcome.message}`,
        outcome.daemonCode,
      );
    }
    if (outcome.kind === "stale-target") {
      wait.abandon();
      return createError(
        admission.requestId,
        "target-not-found",
        `Pane ${admission.paneId} on node ${admission.nodeId} was proven under a feed generation the daemon has left behind, so it names nothing now: ${outcome.message}`,
      );
    }
    if (outcome.kind === "admission-refused") {
      wait.abandon();
      return admissionVerdictError(admission.requestId, admission, outcome.verdict);
    }
    if (outcome.kind === "not-connected") {
      wait.abandon();
      return createError(
        admission.requestId,
        "machine-not-connected",
        outcome.message,
      );
    }
    if (!wait.written) {
      // Nothing reached the socket, so there is no close to observe the consequences of.
      wait.abandon();
      return createError(
        admission.requestId,
        "kill-not-sent",
        `The close for pane ${admission.paneId} on node ${admission.nodeId} failed before any write: ${outcome.message}`,
      );
    }
    return agentKillAckSchema.parse({
      type: "agent.kill.ack",
      requestId: admission.requestId,
      nodeId: admission.nodeId,
      agentId: admission.agentId,
      occurrenceId: admission.occurrenceId,
      sessionId: admission.sessionId,
      paneId: admission.paneId,
      daemonResult: "unknown",
    });
  }

  #feedAvailable(nodeId: string): boolean {
    return this.#feed.getFeedStatuses().some((status) =>
      status.nodeId === nodeId && status.message.status === "feed-available");
  }
}

function callerFor(admission: KillAdmission): AuthorityCaller {
  return {
    sessionKey: { nodeId: admission.nodeId, sessionId: admission.sessionId },
    ownerId: admission.ownerId,
    epoch: admission.epoch,
  };
}

function withoutReportDue(response: AgentKillAckMessage | ErrorMessage): AgentKillAckMessage | ErrorMessage {
  if (response.type !== "agent.kill.ack") {
    return response;
  }
  const { reportDueMs, ...ack } = response;
  return reportDueMs === undefined ? response : ack;
}

/**
 * One member's observation. It holds the deadline, the write marker and the single-delivery
 * guard; the consumer's pending set decides settlement so that "at most one settlement" is
 * enforced in one place for every path that can reach it.
 */
class KillWait {
  readonly #admission: KillAdmission;
  readonly #clock: KillClock;
  readonly #timer: KillTimer;
  readonly #deadlineMs: number;
  readonly #sendStalled: KillStalledSender;
  readonly #feedAvailable: () => boolean;
  readonly #onDiagnostic: (message: string) => void;
  readonly #onFinished: () => void;
  readonly #observe: (settlement: KillSettlement) => void;
  #membership: PendingKillMembership | undefined;
  #cancelTimer: (() => void) | undefined;
  #writtenAtMs: number | undefined;
  #finished = false;
  #lateWriteDiagnosticEmitted = false;

  public constructor(
    admission: KillAdmission,
    clock: KillClock,
    timer: KillTimer,
    deadlineMs: number,
    sendStalled: KillStalledSender,
    feedAvailable: () => boolean,
    onDiagnostic: (message: string) => void,
    onFinished: () => void,
    observe: (settlement: KillSettlement) => void,
  ) {
    this.#admission = admission;
    this.#clock = clock;
    this.#timer = timer;
    this.#deadlineMs = deadlineMs;
    this.#sendStalled = sendStalled;
    this.#feedAvailable = feedAvailable;
    this.#onDiagnostic = onDiagnostic;
    this.#onFinished = onFinished;
    this.#observe = observe;
  }

  public get written(): boolean {
    return this.#writtenAtMs !== undefined;
  }

  public attach(membership: PendingKillMembership): void {
    this.#membership = membership;
  }

  /** The daemon port marks each send once, so a later member cannot restart its deadline. */
  public markWritten(minimumWaitMs = 0): void {
    if (this.#finished) {
      if (!this.#lateWriteDiagnosticEmitted) {
        this.#lateWriteDiagnosticEmitted = true;
        this.#onDiagnostic(
          `kill wait for occurrence ${this.#admission.occurrenceId} received a late write marker`,
        );
      }
      return;
    }
    this.#writtenAtMs = this.#clock();
    this.#membership?.markWriteAttempted();
    this.#cancelTimer = this.#timer(() => {
      this.#cancelTimer = undefined;
      this.#expire();
    }, Math.max(this.#deadlineMs, minimumWaitMs));
  }

  public settle(settlement: KillSettlement): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    this.#observe(settlement);
    if (settlement.kind === "confirmed") {
      // The departure is the confirmation; there is no kill message for it.
      this.#release();
      return;
    }
    this.#report(settlement.evidence);
    this.#release();
  }

  /**
   * Shutdown, not a decision. The timer is cancelled and nothing is reported, because the
   * observation ended without ever reaching an answer.
   */
  public cancel(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    this.#membership = undefined;
    this.#finish();
  }

  /** Removes this member without settling it, so another member's wait is untouched. */
  public abandon(): void {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    this.#release();
  }

  #report(evidence: AgentKillStalledMessage["evidence"]): void {
    const admission = this.#admission;
    const message = agentKillStalledSchema.parse({
      type: "agent.kill.stalled",
      requestId: admission.requestId,
      nodeId: admission.nodeId,
      agentId: admission.agentId,
      occurrenceId: admission.occurrenceId,
      sessionId: admission.sessionId,
      paneId: admission.paneId,
      waitedMs: Math.max(0, Math.floor(this.#clock() - (this.#writtenAtMs ?? this.#clock()))),
      evidence,
    });
    this.#sendStalled(message);
  }

  #expire(): void {
    if (!this.#feedAvailable()) {
      // A deadline that expires with no feed emits nothing and changes no state. The reconnect
      // decision table settles this member on the first completed snapshot after recovery.
      return;
    }
    this.#membership!.remove();
    this.#membership = undefined;
    this.#observe({ kind: "stalled", evidence: "departure-timeout" });
    this.#report("departure-timeout");
    this.#finish();
  }

  #release(): void {
    this.#membership?.remove();
    this.#membership = undefined;
    this.#finish();
  }

  /** The member's life ends exactly once, whichever path ended it. */
  #finish(): void {
    if (this.#finished) {
      return;
    }
    this.#finished = true;
    this.#onFinished();
  }
}
