import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { randomUUID } from "node:crypto";
import type { Deadline, MonotonicClock } from "@cairn/herdr-client";
import { monotonicNowMs } from "@cairn/herdr-client";
import { CANNOT_RUN_COMMANDS } from "@cairn/contract";
import type { AgentProfileAuthorizationStore } from "./agent-profile.ts";
import {
  PROCESS_OBSERVATION_ACTIONS,
  maxPaneReadLines,
  paneReadRowCount,
  sameAgentProfileIdentity,
  supportsHarnessEnd,
  type AgentProfileIdentity,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type PaneReadActionPayload,
  type UplinkActionName,
  type UplinkRefusalReason,
} from "@cairn/contract/fleet";

function requiresStartAttemptSupport(action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>): boolean {
  return (action === "workspace.create" && "attemptId" in payload && payload.attemptId !== undefined)
    || (action === "agent.start" && "attempt" in payload && payload.attempt !== undefined);
}

export type UplinkActionLeg = Readonly<{
  nodeId: string;
  credentialGeneration: number;
  protocolVersion?: number;
  conditionalPaneClose?: true | undefined;
  boundPrompt?: true;
  terminals?: true;
  terminalClose?: true;
  terminalRun?: true;
}>;

function supportsBoundPrompt(leg: UplinkActionLeg, action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>): boolean {
  return action !== "agent.prompt" || !("expectedAgent" in payload) || payload.expectedAgent === undefined
    || leg.boundPrompt === true;
}

/** An older connector drops an expected terminal ID while parsing and would write unchecked. */
function lacksTerminalSupport(leg: UplinkActionLeg, action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>): boolean {
  if (action === "terminal.close") return leg.terminalClose !== true;
  if (action === "terminal.run" || action === "terminal.run.read") return leg.terminalRun !== true;
  return leg.terminals !== true && (action === "terminal.open" || action === "terminal.list"
    || ("expectedTerminalId" in payload && payload.expectedTerminalId !== undefined));
}

function withUpdateNotice<Settlement extends object>(settled: Promise<Settlement>, leg: UplinkActionLeg,
  action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>): Promise<Settlement> {
  if (!lacksTerminalSupport(leg, action, payload)) return settled;
  const message = action === "terminal.run" ? CANNOT_RUN_COMMANDS : `Update ${PRODUCT_NAME} on ${leg.nodeId}`;
  return settled.then((settlement) => ({ ...settlement, message }));
}

type ActionBudgetRefusal = "deadline" | "budget-exhausted";
export type ActionSendRefusal = ActionBudgetRefusal | "not-authorized" | "stale-fence" | "operator-session-required" | "send-failed";
export type ActionSendCheck = (budgetRefusal: () => ActionBudgetRefusal | undefined) => ActionSendRefusal | undefined;

export type UplinkActionTransportResult =
  | Readonly<{ sent: true }>
  | Readonly<{ sent: false; reason: "socket-not-open" | ActionSendRefusal }>;

export type UplinkActionTimer = Readonly<{ cancel(): void }>;

export type UplinkActionSettlementCause =
  | ActionSendRefusal
  | "reply"
  | "no-control-connection"
  | "pending-set-full"
  | "observation-busy"
  | "socket-not-open"
  | "timer-unavailable"
  | "unsupported"
  | "leg-closed"
  | "replaced"
  | "revoked"
  | "shutdown"
  | "reply-over-cap";

type UplinkActionPayload<TAction extends UplinkActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];

type UplinkActionResult<TAction extends UplinkActionName> = Extract<
  ConnectorActionReplyFrame,
  Readonly<{ action: TAction; outcome: "ok" }>
>["result"];

export type UplinkActionSettlement<TAction extends UplinkActionName> =
  | Readonly<{
      requestId: string;
      action: TAction;
      outcome: "ok";
      cause: "reply";
      result: UplinkActionResult<TAction>;
    }>
  | Readonly<{
      requestId: string;
      action: TAction;
      outcome: "refused" | "unsupported";
      cause: UplinkActionSettlementCause;
      reason: UplinkRefusalReason | UplinkActionSettlementCause;
      /** What the caller shows the operator, when the machine itself has to change. */
      message?: string;
    }>
  | Readonly<{
      requestId: string;
      action: TAction;
      outcome: "unknown";
      cause: "reply" | "deadline" | "leg-closed" | "replaced" | "revoked" | "shutdown";
    }>;

export type MutationLeaseAuthority = Readonly<{
  keys: readonly Readonly<{
    sessionId: string | undefined;
    holder: Readonly<{ ownerId: string; epoch: number }> | undefined;
  }>[];
}>;

export type UnresolvedUplinkMutation = Readonly<{
  requestId: string;
  action: UplinkActionName;
  fence: number;
  credentialGeneration: number;
  daemonGeneration: number;
  leaseAuthority?: MutationLeaseAuthority;
}>;

export type UnresolvedLimit = "age-limit" | "count-limit";

export type UplinkActionDispatcherOptions = Readonly<{
  resolveControlLeg(nodeId: string): UplinkActionLeg | undefined;
  trySend(leg: UplinkActionLeg, frame: ConnectorActionRequestFrame,
    beforeSend?: () => ActionSendRefusal | undefined): UplinkActionTransportResult;
  initialTransitAllowanceMs: number;
  maximumTransitAllowanceMs?: number;
  minimumActionBudgetMs?: number;
  lateReplyGraceMs?: number;
  maxPendingActions: number;
  onUnresolvedLimit?: (nodeId: string, limit: UnresolvedLimit) => void;
  /** The kill report's reads count here, never in the per-node set a close is admitted against. */
  maxObservationActions?: number;
  now?: MonotonicClock;
  schedule?: (callback: () => void, delayMs: number) => UplinkActionTimer;
  requestId?: () => string;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

type CleanupCause = "deadline" | "leg-closed" | "replaced" | "revoked" | "shutdown";

type DeferredSettlement =
  | Readonly<{ kind: "reply"; frame: ConnectorActionReplyFrame }>
  | Readonly<{ kind: "cleanup"; cause: CleanupCause }>;

type PendingEntry = {
  readonly requestId: string;
  readonly nodeId: string;
  readonly leg: UplinkActionLeg;
  readonly credentialGeneration: number;
  readonly daemonGeneration: number;
  readonly fence: number;
  readonly action: UplinkActionName;
  readonly mutation: boolean;
  readonly deadline: Deadline;
  readonly sentAt: number;
  readonly resolve: (settlement: UplinkActionSettlement<UplinkActionName>) => void;
  timer: UplinkActionTimer | undefined;
  sent: boolean;
  sending: boolean;
  cancellationReserved?: true;
  deferred: DeferredSettlement | undefined;
  readonly onLateOk: ((settlement: UplinkActionSettlement<UplinkActionName>) => void) | undefined;
  readonly reportLateRefusal: boolean;
  /** For pane.read, the most rows its source may return; undefined for every other action. */
  readonly rowCap: number | undefined;
  readonly correlationId: string | undefined;
  readonly workspaceProfile: { identity: AgentProfileIdentity; granted: boolean } | undefined;
};

type UnresolvedEntry = UnresolvedUplinkMutation &
  Pick<PendingEntry, "leg" | "action" | "rowCap" | "workspaceProfile">;

const UNRESOLVED_MAX_AGE_MS = 60_000;

function workspaceProfileFor(action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>): PendingEntry["workspaceProfile"] {
  const identity = action === "workspace.create" && "profile" in payload ? payload.profile?.identity : undefined;
  return identity === undefined || identity === "malformed" ? undefined : { identity: { ...identity }, granted: false };
}

type LateReplyEntry = Readonly<{
  requestId: string;
  action: UplinkActionName;
  leg: UplinkActionLeg;
  sentAt: number;
  expiresAt: number;
  onLateOk: (settlement: UplinkActionSettlement<UplinkActionName>) => void;
  reportLateRefusal: boolean;
  timer: UplinkActionTimer;
}>;

type PublishedCapabilities = Readonly<{
  leg: UplinkActionLeg;
  actions: ReadonlySet<UplinkActionName>;
}>;

function defaultSchedule(callback: () => void, delayMs: number): UplinkActionTimer {
  const timer = setTimeout(callback, delayMs);
  return { cancel: () => clearTimeout(timer) };
}

export class UplinkActionDispatcher {
  private readonly resolveControlLeg: UplinkActionDispatcherOptions["resolveControlLeg"];
  private readonly trySend: UplinkActionDispatcherOptions["trySend"];
  private readonly initialTransitAllowanceMs: number;
  private readonly maximumTransitAllowanceMs: number;
  private readonly minimumActionBudgetMs: number;
  private readonly lateReplyGraceMs: number;
  private readonly maxPendingActions: number;
  private readonly maxObservationActions: number;
  private readonly now: MonotonicClock;
  private readonly schedule: NonNullable<UplinkActionDispatcherOptions["schedule"]>;
  private readonly nextRequestId: () => string;
  private readonly onDiagnostic: NonNullable<UplinkActionDispatcherOptions["onDiagnostic"]>;
  private readonly capabilities = new Map<string, PublishedCapabilities>();
  private readonly allowances = new Map<UplinkActionLeg, number>();
  private readonly lastPaneReadBudget = new WeakMap<UplinkActionLeg, number>();
  private readonly pendingByRequest = new Map<string, PendingEntry>();
  private readonly pendingByLeg = new Map<UplinkActionLeg, Set<string>>();
  private readonly pendingByNode = new Map<string, Set<string>>();
  private readonly observationsByNode = new Map<string, Set<string>>();
  private readonly unresolvedByNode = new Map<string, Map<string, UnresolvedEntry>>();
  private readonly unknownSentAtByNode = new Map<string, Map<string, number>>();
  private readonly unresolvedTimers = new Map<string, NodeJS.Timeout>();
  private readonly onUnresolvedLimit: UplinkActionDispatcherOptions["onUnresolvedLimit"];
  private readonly lateRepliesByRequest = new Map<string, LateReplyEntry>();
  private rejectedReplies = 0;

  public constructor(options: UplinkActionDispatcherOptions) {
    this.resolveControlLeg = options.resolveControlLeg;
    this.trySend = options.trySend;
    this.initialTransitAllowanceMs = options.initialTransitAllowanceMs;
    this.maximumTransitAllowanceMs = options.maximumTransitAllowanceMs ?? Number.MAX_SAFE_INTEGER;
    this.minimumActionBudgetMs = options.minimumActionBudgetMs ?? 1;
    this.lateReplyGraceMs = options.lateReplyGraceMs ?? 1;
    if (this.initialTransitAllowanceMs > this.maximumTransitAllowanceMs) {
      throw new RangeError("initialTransitAllowanceMs must not exceed maximumTransitAllowanceMs");
    }
    this.maxPendingActions = options.maxPendingActions;
    this.onUnresolvedLimit = options.onUnresolvedLimit;
    this.maxObservationActions = options.maxObservationActions ?? 2;
    this.now = options.now ?? monotonicNowMs;
    this.schedule = options.schedule ?? defaultSchedule;
    this.nextRequestId = options.requestId ?? randomUUID;
    this.onDiagnostic = options.onDiagnostic ?? (() => undefined);
  }

  public controlAdmitted(
    leg: UplinkActionLeg,
    capabilities: readonly UplinkActionName[],
  ): void {
    this.capabilities.set(leg.nodeId, { leg, actions: new Set(capabilities) });
    this.allowances.set(leg, this.initialTransitAllowanceMs);
  }

  public legGone(leg: UplinkActionLeg, reason: "leg-closed" | "replaced" | "revoked"): void {
    this.allowances.delete(leg);
    this.lastPaneReadBudget.delete(leg);
    if (this.capabilities.get(leg.nodeId)?.leg === leg) {
      this.capabilities.delete(leg.nodeId);
    }
    this.settleLeg(leg, reason);
    this.clearLateRepliesForLeg(leg);
  }

  public legsRevoked(legs: readonly UplinkActionLeg[]): void {
    for (const leg of legs) {
      this.legGone(leg, "revoked");
    }
  }

  public closeAll(reason: "shutdown"): void {
    for (const entry of [...this.pendingByRequest.values()]) {
      this.cleanup(entry, reason);
    }
    this.capabilities.clear();
    this.allowances.clear();
    for (const lateReply of this.lateRepliesByRequest.values()) {
      lateReply.timer.cancel();
    }
    this.lateRepliesByRequest.clear();
    for (const timer of this.unresolvedTimers.values()) clearTimeout(timer);
    this.unresolvedTimers.clear();
  }

  public dispatch<TAction extends UplinkActionName>(
    nodeId: string,
    action: TAction,
    payload: UplinkActionPayload<TAction>,
    options: Readonly<{
      deadline: Deadline;
      fence: number;
      daemonGeneration: number;
      mutation: boolean;
      leaseAuthority?: MutationLeaseAuthority;
      beforeSend?: ActionSendCheck;
      onLateOk?: (settlement: UplinkActionSettlement<TAction>) => void;
      /** Called with the request id once the frame is on the wire, so the caller can cancel it. */
      onSent?: (requestId: string) => void;
      /** The browser request this action serves, logged with an agent.prompt settlement. */
      correlationId?: string;
    }>,
  ): Promise<UplinkActionSettlement<TAction>> {
    const requestId = this.nextRequestId();
    const correlationId = options.correlationId;
    const startedAt = this.now();
    const leg = this.resolveControlLeg(nodeId);
    if (leg === undefined) {
      return this.localSettlement(requestId, action, "refused", "no-control-connection", correlationId, startedAt);
    }
    const published = this.capabilities.get(nodeId);
    // Older connectors drop the close condition while parsing the request.
    if (published?.leg !== leg || !published.actions.has(action)
      || (action === "agent.harness.end" && !supportsHarnessEnd(leg.protocolVersion ?? 0))
      || lacksTerminalSupport(leg, action, payload)
      || !supportsBoundPrompt(leg, action, payload)
      || (!published.actions.has("agent.start.attempt") && requiresStartAttemptSupport(action, payload))
      || (action === "pane.close" && "requireEmpty" in payload && payload.requireEmpty === true
        && leg.conditionalPaneClose !== true)) {
      const unsupported = this.localSettlement(requestId, action, "unsupported", "unsupported", correlationId, startedAt);
      return withUpdateNotice(unsupported, leg, action, payload);
    }
    const capacityRefusal = this.capacityRefusal(leg, action, payload);
    if (capacityRefusal !== undefined) {
      return this.localSettlement(requestId, action, "refused", capacityRefusal, correlationId, startedAt);
    }
    const remainingMs = options.deadline.remainingMs();
    const allowanceMs = this.allowances.get(leg) ?? this.initialTransitAllowanceMs;
    if (remainingMs <= 0) {
      return this.localSettlement(requestId, action, "refused", "deadline", correlationId, startedAt);
    }
    if (remainingMs < allowanceMs + this.minimumActionBudgetMs) {
      return this.localSettlement(requestId, action, "refused", "budget-exhausted", correlationId, startedAt);
    }
    const { promise: settlementPromise, resolve: resolveSettlement } =
      Promise.withResolvers<UplinkActionSettlement<UplinkActionName>>();
    const entry: PendingEntry = {
      requestId,
      nodeId,
      leg,
      credentialGeneration: leg.credentialGeneration,
      daemonGeneration: options.daemonGeneration,
      fence: options.fence,
      action,
      mutation: options.mutation,
      deadline: options.deadline,
      sentAt: this.now(),
      resolve: resolveSettlement,
      timer: undefined,
      sent: false,
      sending: true,
      deferred: undefined,
      onLateOk: options.onLateOk as PendingEntry["onLateOk"],
      reportLateRefusal: action === "agent.prompt" && "attachments" in payload && payload.attachments !== undefined
        && "verifySubmission" in payload && payload.verifySubmission === true,
      rowCap: paneReadRowCap(action, payload),
      correlationId,
      workspaceProfile: workspaceProfileFor(action, payload),
    };
    this.trackPending(entry);
    try {
      entry.timer = this.schedule(() => this.cleanup(entry, "deadline"), remainingMs);
    } catch (error: unknown) {
      entry.sending = false;
      this.onDiagnostic(`action ${requestId} timer could not be armed`, error);
      this.settleEntry(entry, {
        requestId,
        action,
        outcome: "refused",
        cause: "timer-unavailable",
        reason: "timer-unavailable",
      });
      return settlementPromise as Promise<UplinkActionSettlement<TAction>>;
    }
    if (entry.mutation) {
      this.unresolvedFor(nodeId).set(requestId, {
        requestId, fence: entry.fence, credentialGeneration: entry.credentialGeneration,
        daemonGeneration: entry.daemonGeneration, leg, action,
        rowCap: entry.rowCap, workspaceProfile: entry.workspaceProfile,
        ...(options.leaseAuthority === undefined ? {} : { leaseAuthority: options.leaseAuthority }),
      });
    }
    const writeBoundaryRemainingMs = options.deadline.remainingMs();
    const budgetMs = Math.floor(Math.max(0, writeBoundaryRemainingMs - allowanceMs));
    if (
      writeBoundaryRemainingMs <= 0
      || writeBoundaryRemainingMs < allowanceMs + this.minimumActionBudgetMs
      || budgetMs < this.minimumActionBudgetMs
    ) {
      entry.sending = false;
      const cause = writeBoundaryRemainingMs <= 0 ? "deadline" : "budget-exhausted";
      this.settleEntry(entry, {
        requestId,
        action,
        outcome: "refused",
        cause,
        reason: cause,
      });
      return settlementPromise as Promise<UplinkActionSettlement<TAction>>;
    }
    const frame = {
      type: "connector.action.request",
      requestId,
      nodeId,
      budgetMs,
      ...(action === "agent.prompt" ? { lateReplyGraceMs: this.lateReplyGraceMs } : {}),
      fence: options.fence,
      daemonGeneration: options.daemonGeneration,
      action,
      payload,
    } as ConnectorActionRequestFrame;
    const transport = this.trySend(leg, frame, this.boundSendCheck(options.beforeSend, options.deadline, allowanceMs));
    entry.sending = false;
    if (!transport.sent) {
      this.settleEntry(entry, {
        requestId,
        action,
        outcome: "refused",
        cause: transport.reason,
        reason: transport.reason,
      });
      return settlementPromise as Promise<UplinkActionSettlement<TAction>>;
    }
    this.reportBudget(frame, leg, allowanceMs);
    if (this.pendingByRequest.get(requestId) !== entry) {
      return settlementPromise as Promise<UplinkActionSettlement<TAction>>;
    }
    entry.sent = true;
    options.onSent?.(requestId);
    const deferred = entry.deferred;
    entry.deferred = undefined;
    if (deferred?.kind === "reply") {
      this.applyReply(entry, deferred.frame);
    } else if (deferred?.kind === "cleanup") {
      this.applyCleanup(entry, deferred.cause);
    }
    return settlementPromise as Promise<UplinkActionSettlement<TAction>>;
  }

  private reportBudget(frame: ConnectorActionRequestFrame, leg: UplinkActionLeg, allowanceMs: number): void {
    const { action, requestId, budgetMs } = frame;
    if (allowanceMs <= 0) return;
    if (action === "pane.read") {
      if (this.lastPaneReadBudget.get(leg) === budgetMs) return;
      this.lastPaneReadBudget.set(leg, budgetMs);
    }
    this.onDiagnostic(
      `action ${action} ${requestId} budget reduced to ${String(budgetMs)} ms by ${String(allowanceMs)} ms transit allowance on leg ${leg.nodeId} generation ${String(leg.credentialGeneration)}`,
    );
  }

  private checkUnresolvedLimit(nodeId: string): void {
    const unknown = this.unknownSentAtByNode.get(nodeId);
    if (this.onUnresolvedLimit === undefined || unknown === undefined) return;
    // Writes can lose their replies in a different order than they were sent.
    let oldestSentAt = Infinity;
    for (const sentAt of unknown.values()) oldestSentAt = Math.min(oldestSentAt, sentAt);
    const remaining = UNRESOLVED_MAX_AGE_MS - (this.now() - oldestSentAt);
    clearTimeout(this.unresolvedTimers.get(nodeId));
    this.unresolvedTimers.delete(nodeId);
    if (unknown.size >= this.maxPendingActions || remaining <= 0) {
      this.onUnresolvedLimit(nodeId, unknown.size >= this.maxPendingActions ? "count-limit" : "age-limit");
    } else {
      this.unresolvedTimers.set(nodeId, setTimeout(() => {
        this.unresolvedTimers.delete(nodeId);
        this.checkUnresolvedLimit(nodeId);
      }, Math.ceil(remaining)).unref());
    }
  }

  private capacityRefusal(leg: UplinkActionLeg, action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>) {
    if (PROCESS_OBSERVATION_ACTIONS.has(action)) {
      return (this.observationsByNode.get(leg.nodeId)?.size ?? 0) >= this.maxObservationActions ? "observation-busy" : undefined;
    }
    if ((this.pendingByNode.get(leg.nodeId)?.size ?? 0) >= this.maxPendingActions
      && !this.reserveApprovalCancellation(leg, action, payload)) return "pending-set-full";
    return undefined;
  }

  private reserveApprovalCancellation(leg: UplinkActionLeg, action: UplinkActionName, payload: UplinkActionPayload<UplinkActionName>): boolean {
    if (action !== "cancel" || !("targetRequestId" in payload)) return false;
    const target = this.pendingByRequest.get(payload.targetRequestId);
    if (target?.action !== "corpus.approval.save" || target.leg !== leg || !target.sent || target.cancellationReserved) return false;
    target.cancellationReserved = true;
    return true;
  }

  public replyReceived(leg: UplinkActionLeg, frame: ConnectorActionReplyFrame): void {
    const entry = this.pendingByRequest.get(frame.requestId);
    if (entry === undefined) {
      if (!this.applyLateReply(leg, frame)) {
        this.rejectReply(frame, "late or unknown");
      }
      return;
    }
    if (entry.leg !== leg || entry.action !== frame.action) {
      this.rejectReply(frame, "wrong leg or action");
      return;
    }
    if (entry.deadline.expired()) {
      if (!this.applyLateReply(leg, frame, entry)) this.rejectReply(frame, "deadline expired");
      return;
    }
    if (entry.sending) {
      if (entry.deferred === undefined) {
        entry.deferred = { kind: "reply", frame };
      } else {
        this.rejectReply(frame, "another settlement already arrived during send");
      }
      return;
    }
    this.applyReply(entry, frame);
  }

  public unresolvedMutations(nodeId: string): readonly UnresolvedUplinkMutation[] {
    return [...(this.unresolvedByNode.get(nodeId)?.values() ?? [])];
  }

  public resolveMutations(nodeId: string, acknowledgedFence: number): void {
    const unresolved = this.unresolvedByNode.get(nodeId);
    if (unresolved === undefined) return;
    for (const entry of unresolved.values()) {
      if (entry.fence < acknowledgedFence) this.clearUnresolved(nodeId, entry.requestId);
    }
  }

  public rejectedReplyCount(): number {
    return this.rejectedReplies;
  }

  public async authorizeWorkspaceProfile(
    leg: UplinkActionLeg,
    requestId: string,
    identity: AgentProfileIdentity,
    owns: (fence: number, daemonGeneration: number) => boolean,
    store: AgentProfileAuthorizationStore,
  ): Promise<boolean> {
    const entry = this.pendingByRequest.get(requestId);
    const profile = entry?.workspaceProfile;
    if (entry === undefined || profile === undefined || entry.leg !== leg || !sameAgentProfileIdentity(identity, profile.identity)) {
      return false;
    }
    const current = () => this.pendingByRequest.get(requestId) === entry && entry.sent && !entry.deadline.expired()
      && owns(entry.fence, entry.daemonGeneration);
    if (!current()) return false;
    if (profile.granted) return true;
    const granted = await store.withApproved(({ head }) => {
      if (!current() || head.epoch === null || head.revision === null
        || !sameAgentProfileIdentity(identity, { hostId: head.hostId, epoch: head.epoch, revision: head.revision })) return false;
      profile.granted = true;
      return true;
    });
    return granted && current();
  }

  public pendingCount(nodeId?: string): number {
    if (nodeId !== undefined) {
      return this.pendingByNode.get(nodeId)?.size ?? 0;
    }
    return this.pendingByRequest.size;
  }

  public observationCount(nodeId: string): number {
    return this.observationsByNode.get(nodeId)?.size ?? 0;
  }

  public transitAllowanceFor(nodeId: string): number | undefined {
    const leg = this.capabilities.get(nodeId)?.leg;
    return leg === undefined ? undefined : this.allowances.get(leg);
  }

  public armedTimerCount(): number {
    let armedTimers = 0;
    for (const entry of this.pendingByRequest.values()) {
      if (entry.timer !== undefined) {
        armedTimers += 1;
      }
    }
    return armedTimers;
  }

  private boundSendCheck(check: ActionSendCheck | undefined, deadline: Deadline,
    allowanceMs: number): (() => ActionSendRefusal | undefined) | undefined {
    if (check === undefined) return undefined;
    return () => check(() => {
      const remainingMs = deadline.remainingMs();
      if (remainingMs <= 0) return "deadline";
      return remainingMs < allowanceMs + this.minimumActionBudgetMs ? "budget-exhausted" : undefined;
    });
  }

  private localSettlement<TAction extends UplinkActionName>(
    requestId: string,
    action: TAction,
    outcome: "refused" | "unsupported",
    cause: UplinkActionSettlementCause,
    correlationId: string | undefined,
    startedAt: number,
  ): Promise<UplinkActionSettlement<TAction>> {
    const settlement = { requestId, action, outcome, cause, reason: cause };
    this.logPromptSettlement(settlement, correlationId, startedAt);
    return Promise.resolve(settlement);
  }

  private logPromptSettlement(
    settlement: UplinkActionSettlement<UplinkActionName>,
    correlationId: string | undefined,
    startedAt: number,
  ): void {
    if (settlement.action !== "agent.prompt") {
      return;
    }
    logPromptLine(this.onDiagnostic, promptSettlementLine({
      actionId: settlement.requestId,
      outcome: promptOutcome(settlement),
      code: promptCode(settlement),
      elapsedMs: this.now() - startedAt,
      correlationId,
    }));
  }

  private trackPending(entry: PendingEntry): void {
    this.pendingByRequest.set(entry.requestId, entry);
    this.entriesFor(this.pendingByLeg, entry.leg).add(entry.requestId);
    const nodeSet = PROCESS_OBSERVATION_ACTIONS.has(entry.action) ? this.observationsByNode : this.pendingByNode;
    this.entriesFor(nodeSet, entry.nodeId).add(entry.requestId);
  }

  private entriesFor<TKey>(map: Map<TKey, Set<string>>, key: TKey): Set<string> {
    const existing = map.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const entries = new Set<string>();
    map.set(key, entries);
    return entries;
  }

  private clearUnresolved(nodeId: string, requestId: string): void {
    const unresolved = this.unresolvedByNode.get(nodeId);
    unresolved?.delete(requestId);
    if (unresolved?.size === 0) this.unresolvedByNode.delete(nodeId);
    const unknown = this.unknownSentAtByNode.get(nodeId);
    unknown?.delete(requestId);
    if (unknown?.size !== 0) return;
    this.unknownSentAtByNode.delete(nodeId);
    clearTimeout(this.unresolvedTimers.get(nodeId));
    this.unresolvedTimers.delete(nodeId);
  }

  private trackUnknown(entry: PendingEntry): void {
    const { nodeId, requestId, sentAt } = entry;
    if (!this.unresolvedByNode.get(nodeId)?.has(requestId)) return;
    const unknown = this.unknownSentAtByNode.get(nodeId) ?? new Map<string, number>();
    unknown.set(requestId, sentAt);
    this.unknownSentAtByNode.set(nodeId, unknown);
    this.checkUnresolvedLimit(nodeId);
  }

  private unresolvedFor(nodeId: string): Map<string, UnresolvedEntry> {
    const existing = this.unresolvedByNode.get(nodeId);
    if (existing !== undefined) {
      return existing;
    }
    const unresolved = new Map<string, UnresolvedEntry>();
    this.unresolvedByNode.set(nodeId, unresolved);
    return unresolved;
  }

  private settleLeg(leg: UplinkActionLeg, cause: Exclude<CleanupCause, "deadline" | "shutdown">): void {
    for (const requestId of [...(this.pendingByLeg.get(leg) ?? [])]) {
      const entry = this.pendingByRequest.get(requestId);
      if (entry !== undefined) {
        this.cleanup(entry, cause);
      }
    }
  }

  private cleanup(entry: PendingEntry, cause: CleanupCause): void {
    if (this.pendingByRequest.get(entry.requestId) !== entry) {
      return;
    }
    if (entry.sending) {
      entry.deferred ??= { kind: "cleanup", cause };
      return;
    }
    this.applyCleanup(entry, cause);
  }

  private applyCleanup(entry: PendingEntry, cause: CleanupCause): void {
    if (entry.sent) {
      if (cause === "deadline") this.retainLateReply(entry);
      this.settleEntry(entry, {
        requestId: entry.requestId,
        action: entry.action,
        outcome: "unknown",
        cause,
      });
      return;
    }
    this.settleEntry(entry, {
      requestId: entry.requestId,
      action: entry.action,
      outcome: "refused",
      cause,
      reason: cause,
    });
  }

  private applyReply(entry: PendingEntry, frame: ConnectorActionReplyFrame): void {
    // A process-table read never teaches the allowance: its OS command time is not transit, and a
    // slow capture must not shrink the budget of the close that follows it. pane.readiness waits
    // between samples on the connector without counting the wait as execution (CAI-3242).
    if (!PROCESS_OBSERVATION_ACTIONS.has(entry.action) && entry.action !== "pane.readiness") {
      const roundTripMs = Math.max(0, this.now() - entry.sentAt);
      const allowanceMs = this.allowances.get(entry.leg) ?? this.initialTransitAllowanceMs;
      this.learnTransitAllowance(entry.leg, allowanceMs, roundTripMs, frame.executionDurationMs);
    }
    if (frame.outcome === "ok" && exceedsRowCap(entry, frame)) {
      this.settleEntry(entry, {
        requestId: entry.requestId,
        action: entry.action,
        outcome: "refused",
        cause: "reply-over-cap",
        reason: "reply-over-cap",
      });
      return;
    }
    const ungrantedWorkspace = frame.outcome === "ok" && entry.workspaceProfile?.granted === false;
    if (ungrantedWorkspace) this.rejectReply(frame, "workspace profile grant missing");
    if (frame.outcome === "unknown" || ungrantedWorkspace) {
      this.retainLateReply(entry);
      this.settleEntry(entry, {
        requestId: entry.requestId,
        action: entry.action,
        outcome: "unknown",
        cause: "reply",
      });
      return;
    }
    if (frame.outcome === "ok") {
      this.settleEntry(entry, {
        requestId: entry.requestId,
        action: entry.action,
        outcome: "ok",
        cause: "reply",
        result: frame.result,
      });
      return;
    }
    this.settleEntry(entry, {
      requestId: entry.requestId,
      action: entry.action,
      outcome: frame.outcome,
      cause: "reply",
      reason: frame.reason,
    });
  }

  private learnTransitAllowance(
    leg: UplinkActionLeg,
    allowanceMs: number,
    roundTripMs: number,
    executionDurationMs: number | undefined,
  ): void {
    if (executionDurationMs === undefined) {
      return;
    }
    const transitMs = Math.max(0, roundTripMs - executionDurationMs);
    this.allowances.set(
      leg,
      Math.min(this.maximumTransitAllowanceMs, Math.max(allowanceMs, transitMs)),
    );
  }

  private retainLateReply(entry: PendingEntry): void {
    if (entry.action !== "agent.prompt" || entry.onLateOk === undefined) {
      return;
    }
    const delayMs = this.lateReplyGraceMs;
    const expiresAt = this.now() + delayMs;
    if (delayMs <= 0) {
      return;
    }
    let timer: UplinkActionTimer;
    try {
      timer = this.schedule(() => this.clearLateReply(entry.requestId), delayMs);
    } catch (error: unknown) {
      this.onDiagnostic(`late reply grace for ${entry.requestId} could not be armed`, error);
      return;
    }
    this.lateRepliesByRequest.set(entry.requestId, {
      requestId: entry.requestId,
      action: entry.action,
      leg: entry.leg,
      sentAt: entry.sentAt,
      expiresAt,
      onLateOk: entry.onLateOk,
      reportLateRefusal: entry.reportLateRefusal,
      timer,
    });
  }

  private applyLateReply(leg: UplinkActionLeg, frame: ConnectorActionReplyFrame, expiredEntry?: PendingEntry): boolean {
    const unresolved = this.unresolvedByNode.get(leg.nodeId)?.get(frame.requestId);
    // The connector replies unsupported before it can issue a daemon write.
    const terminalRefusal = frame.outcome === "refused" || frame.outcome === "unsupported";
    const resolved = unresolved?.leg === leg && unresolved.action === frame.action
      && (terminalRefusal || (frame.outcome === "ok" && unresolved.workspaceProfile?.granted !== false
        && !exceedsRowCap(unresolved, frame)));
    // Apply terminal evidence before the deadline settlement can count the write as unknown.
    if (resolved) this.clearUnresolved(leg.nodeId, frame.requestId);
    if (expiredEntry !== undefined) this.cleanup(expiredEntry, "deadline");
    if (frame.action === "agent.start" && frame.outcome === "refused" && frame.reason.code === "stale-fence") {
      this.onDiagnostic(`${new Date().toISOString()} machine ${leg.nodeId} agent.start refused late: stale-fence request=${frame.requestId}`);
    }

    const retained = this.lateRepliesByRequest.get(frame.requestId);
    if (resolved && terminalRefusal && !retained?.reportLateRefusal) this.clearLateReply(frame.requestId);
    if (retained?.leg !== leg || retained.action !== frame.action
      || (frame.outcome !== "ok" && !(resolved && terminalRefusal && retained.reportLateRefusal))
      || this.now() > retained.expiresAt) return resolved;
    this.clearLateReply(frame.requestId);
    const allowanceMs = this.allowances.get(leg) ?? this.initialTransitAllowanceMs;
    this.learnTransitAllowance(
      leg,
      allowanceMs,
      Math.max(0, this.now() - retained.sentAt),
      frame.executionDurationMs,
    );
    try {
      const identity = { requestId: frame.requestId, action: frame.action, cause: "reply" } as const;
      if (frame.outcome === "ok") retained.onLateOk({ ...identity, outcome: "ok", result: frame.result });
      else if (frame.outcome === "refused" || frame.outcome === "unsupported") {
        retained.onLateOk({ ...identity, outcome: frame.outcome, reason: frame.reason });
      }
    } catch (error: unknown) {
      this.onDiagnostic(`late ok callback for ${frame.requestId} failed`, error);
    }
    return true;
  }

  private clearLateReply(requestId: string): void {
    const retained = this.lateRepliesByRequest.get(requestId);
    if (retained === undefined) {
      return;
    }
    this.lateRepliesByRequest.delete(requestId);
    retained.timer.cancel();
  }

  private clearLateRepliesForLeg(leg: UplinkActionLeg): void {
    for (const retained of this.lateRepliesByRequest.values()) {
      if (retained.leg === leg) {
        this.clearLateReply(retained.requestId);
      }
    }
  }

  private settleEntry(
    entry: PendingEntry,
    settlement: UplinkActionSettlement<UplinkActionName>,
  ): void {
    if (this.pendingByRequest.get(entry.requestId) !== entry) {
      return;
    }
    this.pendingByRequest.delete(entry.requestId);
    this.removeIndexEntry(this.pendingByLeg, entry.leg, entry.requestId);
    this.removeIndexEntry(this.pendingByNode, entry.nodeId, entry.requestId);
    this.removeIndexEntry(this.observationsByNode, entry.nodeId, entry.requestId);
    entry.timer?.cancel();
    entry.timer = undefined;
    this.logPromptSettlement(settlement, entry.correlationId, entry.sentAt);
    if (!entry.sent || settlement.outcome === "ok"
      || (settlement.cause === "reply" && (settlement.outcome === "refused" || settlement.outcome === "unsupported"))) {
      this.clearUnresolved(entry.nodeId, entry.requestId);
    }
    entry.resolve(settlement);
    if (settlement.outcome === "unknown" && settlement.cause !== "shutdown") this.trackUnknown(entry);
  }

  private removeIndexEntry<TKey>(map: Map<TKey, Set<string>>, key: TKey, requestId: string): void {
    const entries = map.get(key);
    entries?.delete(requestId);
    if (entries?.size === 0) {
      map.delete(key);
    }
  }

  private rejectReply(frame: ConnectorActionReplyFrame, reason: string): void {
    this.rejectedReplies += 1;
    this.onDiagnostic(`action reply ${frame.requestId} was discarded: ${reason}`);
  }
}

/** Request IDs come from the browser; anything not shaped like an ID could forge a line or carry text. */
function loggableId(value: string): string {
  return /^[A-Za-z0-9._:-]{1,128}$/u.test(value) ? value : "invalid";
}

export function promptSettlementLine(line: Readonly<{
  actionId: string | undefined;
  outcome: "accepted" | "refused" | "expired" | "unknown";
  code: string;
  elapsedMs: number;
  correlationId: string | undefined;
}>): string {
  const browserRequest = line.correlationId === undefined ? "" : ` browser request ${loggableId(line.correlationId)}`;
  return `action agent.prompt ${line.actionId === undefined ? "none" : loggableId(line.actionId)} settled ${line.outcome} `
    + `code ${loggableId(line.code)} after ${String(Math.max(0, Math.round(line.elapsedMs)))} ms${browserRequest}`;
}

/** A failing log sink never stops the settlement or reply it describes. */
export function logPromptLine(sink: (message: string) => void, line: string): void {
  try {
    sink(line);
  } catch {
    // Diagnostics are best effort.
  }
}

function promptOutcome(settlement: UplinkActionSettlement<UplinkActionName>): "accepted" | "refused" | "expired" | "unknown" {
  if (settlement.outcome === "ok") {
    return "accepted";
  }
  if (settlement.outcome === "unknown") {
    return "unknown";
  }
  return settlement.cause === "deadline" ? "expired" : "refused";
}

function promptCode(settlement: UplinkActionSettlement<UplinkActionName>): string {
  if (settlement.outcome === "ok") {
    return "none";
  }
  if (settlement.outcome === "unknown") {
    return settlement.cause;
  }
  return typeof settlement.reason === "string" ? settlement.reason : settlement.reason.code;
}

function paneReadRowCap(action: UplinkActionName, payload: unknown): number | undefined {
  if (action !== "pane.read") {
    return undefined;
  }
  return maxPaneReadLines((payload as PaneReadActionPayload).source);
}

// The connector trims to the cap, so a longer reply comes from a connector that did not.
function exceedsRowCap(entry: Pick<PendingEntry, "rowCap">, frame: ConnectorActionReplyFrame): boolean {
  return entry.rowCap !== undefined
    && frame.action === "pane.read"
    && frame.outcome === "ok"
    && paneReadRowCount(frame.result.text) > entry.rowCap;
}
