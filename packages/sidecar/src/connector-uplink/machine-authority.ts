/**
 * Per-machine dispatch authority: the sidecar half of the remote execution fence.
 *
 * A single fence protects every write on a machine. Lease events raise it when a predecessor's
 * write could still reach the daemon, or when the lease registry and dispatch authority disagree.
 *
 * Two acknowledgement facts are tracked separately. `legAcknowledged` says the current control leg
 * has produced at least one validated acknowledgement, which is what makes `remoteGeneration`
 * known; reads need only that. `acknowledgedFence === fence` says the current mutation fence is
 * acknowledged; mutations need both, and lease-scoped mutations need the caller to be the holder.
 *
 * `remoteGeneration` is the connector's own daemon incarnation counter, learned only from a
 * validated `connector.fence.ack`. It is per connector process and therefore incomparable across
 * processes, so it is leg-scoped: reset when a control leg is admitted, taken at any value from the
 * first acknowledgement on that leg, and advanced only by strictly greater later ones. The
 * sidecar's own feed-connection counter is a different number and is never compared against it.
 */
import type { Deadline } from "@cairn/herdr-client";
import { isProfileSpawnRefusal, type ConnectorFenceFrame } from "@cairn/contract/fleet";
import type {
  ConnectorActionReplyFrame,
  ConnectorActionRequestFrame,
  ConnectorFenceAckFrame,
  UplinkActionName,
  UplinkRefusalCode,
  AgentStartActionResult,
  StartAttemptActionResult,
} from "@cairn/contract/fleet";
import type { LeaseCaller } from "../lease/index.ts";
import { logPromptLine, promptSettlementLine, type ActionSendCheck, type MutationLeaseAuthority, type UnresolvedLimit, type UnresolvedUplinkMutation } from "./action-dispatcher.ts";

/** A control leg as authority sees it: an opaque token compared by identity, never by value. */
export type AuthorityLeg = object;

function matchingControlLeg(current: AuthorityLeg | undefined, expected = current): AuthorityLeg | undefined {
  return current === expected ? current : undefined;
}

export type AuthorityHolder = Readonly<{
  sessionId: string;
  ownerId: string;
  epoch: number;
}>;

export type AuthorityCaller = LeaseCaller & Readonly<{ startOnly?: true }>;

export type AuthorityRaiseReason =
  | "lease-granted"
  | "lease-transferred"
  | "lease-released"
  | "lease-expired"
  | "credential-generation"
  | "control-admitted"
  | "unresolved-limit";

type FlushCause = UnresolvedLimit | "launch-recovery";

type RaiseDetail = "takeover" | "unresolved-write" | "expired" | "transfer"
  | "credential" | "control" | FlushCause | "mismatch";

type UnresolvedWrite = Pick<UnresolvedUplinkMutation, "requestId" | "action" | "fence" | "leaseAuthority">;

/** One key a lease event changed; a grant names the new holder, and any other loss names none. */
type KeyChange = Readonly<{
  sessionId: string;
  /** `mismatched` is a release that names a holder other than the one on record. */
  kind: "granted" | "released" | "moved" | "mismatched";
  holder?: Readonly<{ ownerId: string; epoch: number }>;
}>;

/** What a created workspace or a readiness proof is bound to, and what invalidates it. */
export type PaneEvidence = Readonly<{
  leg: AuthorityLeg;
  remoteGeneration: number;
  spawnCaller: AuthorityCaller | undefined;
  createRequestId: string | undefined;
}>;

export type FenceAckRejection =
  | "not-current-leg"
  | "fence-mismatch"
  | "stale-daemon-generation";

export type FenceAckVerdict =
  | Readonly<{ accepted: true; fence: number; remoteGeneration: number }>
  | Readonly<{ accepted: false; rejection: FenceAckRejection }>;

type ActionPayload<TAction extends UplinkActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];

type ActionResult<TAction extends UplinkActionName> = Extract<
  ConnectorActionReplyFrame,
  Readonly<{ action: TAction; outcome: "ok" }>
>["result"];

/**
 * The 7.5 dispatcher, narrowed to what authority needs. Authority forwards a fence and a daemon
 * generation it alone decides; the dispatcher carries both without interpreting either.
 */
export type AuthorityDispatcherPort = Readonly<{
  dispatch<TAction extends UplinkActionName>(
    nodeId: string,
    action: TAction,
    payload: ActionPayload<TAction>,
    options: Readonly<{
      deadline: Deadline;
      fence: number;
      daemonGeneration: number;
      mutation: boolean;
      leaseAuthority?: MutationLeaseAuthority;
      beforeSend?: ActionSendCheck;
      onLateOk?: (settlement: DispatchedSettlement<TAction>) => void;
      onSent?: (requestId: string) => void;
    }>,
  ): Promise<DispatchedSettlement<TAction>>;
  resolveMutations(
    nodeId: string,
    acknowledgedFence: number,
    acknowledgedGeneration: number,
  ): void;
  unresolvedMutations(nodeId: string): readonly UnresolvedWrite[];
}>;

export type DispatchedSettlement<TAction extends UplinkActionName> =
  | Readonly<{
      requestId: string;
      action: TAction;
      outcome: "ok";
      cause: string;
      result: ActionResult<TAction>;
    }>
  | Readonly<{
      requestId: string;
      action: TAction;
      outcome: "refused" | "unsupported";
      cause: string;
      reason: unknown;
    }>
  | Readonly<{ requestId: string; action: TAction; outcome: "unknown"; cause: string }>;

/**
 * Whether a created workspace or a readiness proof is bound to a remote incarnation. `unknown`
 * reaches the caller with its result intact and binds nothing: the work may well have happened, but
 * the leg or the daemon incarnation it was authorized under is gone, so nothing may rest on it.
 */
export type AuthorityProvenance = "bound" | "unknown" | "not-applicable";

type AuthoritySettlement<TAction extends UplinkActionName> = Readonly<{
  settlement: DispatchedSettlement<TAction>;
  provenance: AuthorityProvenance;
}>;

/**
 * The synchronous authorization decision. Only the dispatcher can confirm a send via `onSent`.
 */
export type AuthorityOutcome<TAction extends UplinkActionName> =
  | Readonly<{ kind: "refused"; reason: UplinkRefusalCode; diagnostic?: string }>
  | Readonly<{ kind: "dispatched"; settled: Promise<AuthoritySettlement<TAction>> }>;

export type PaneSizeVerdict = "allowed" | "no-lease" | "stale-owner";

/**
 * One message delivery into a pane moving through the dispatcher. `started` fires once the
 * frame is on the wire, so the typing it carries is under way; `settled` fires when that
 * request's settlement lands, whatever its outcome. A request refused before it was sent
 * fires neither, so observers see exactly the deliveries that can reach a pane.
 */
export type DeliveryEvent = Readonly<{
  kind: "started" | "settled";
  nodeId: string;
  paneId: string;
  action: UplinkActionName;
  requestId: string;
}>;

/**
 * Who may size a pane, decided over every key its lease can sit on: nobody holding allows anyone,
 * the one holder allows only its own owner and epoch, and two different holders allow nobody.
 */
export function paneSizeVerdict(
  holders: readonly (Readonly<{ ownerId: string; epoch: number }> | undefined)[],
  ownerId: string,
  epoch: number,
): PaneSizeVerdict {
  const distinct = new Map<string, Readonly<{ ownerId: string; epoch: number }>>();
  for (const holder of holders) {
    if (holder !== undefined) {
      distinct.set(`${holder.ownerId}\u0000${String(holder.epoch)}`, holder);
    }
  }
  const [onlyHolder, ...otherHolders] = [...distinct.values()];
  if (onlyHolder === undefined) {
    return "allowed";
  }
  if (otherHolders.length > 0 || onlyHolder.ownerId !== ownerId) {
    return "no-lease";
  }
  return onlyHolder.epoch === epoch ? "allowed" : "stale-owner";
}

/** A machine's leg and the fence it has acknowledged on it; the fence is absent until acknowledged. */
export type ControlReadiness = Readonly<{
  leg: AuthorityLeg | undefined;
  acknowledgedFence: number | undefined;
  daemonGeneration?: number | undefined;
}>;

export type FenceAcknowledgementWait = Readonly<{
  acknowledged: Promise<number>;
  currentFence(): number;
  cancel(): void;
}>;

export type LeaseTransition =
  | Readonly<{
      key: Readonly<{ nodeId: string; sessionId: string }>;
      kind: "granted" | "released";
      reason?: "released" | "expired" | "disconnected";
      ownerId: string;
      epoch: number;
    }>
  | Readonly<{
      fromKey: Readonly<{ nodeId: string; sessionId: string }>;
      toKey: Readonly<{ nodeId: string; sessionId: string }>;
      kind: "transferred";
      ownerId: string;
      epoch: number;
    }>;

export type LeaseEventSource = Readonly<{
  onLeaseEvent(listener: (event: LeaseTransition) => void): () => void;
}>;

export type MachineAuthorityRegistryOptions = Readonly<{
  /**
   * Absent until task 7.5's dispatcher is bound. An unbound registry still raises and validates
   * acknowledgements; it refuses every dispatch by name rather than appearing to send one.
   */
  dispatcher?: AuthorityDispatcherPort;
  updateHeldOn?: () => string | undefined;
  managedStartRefusal?: (nodeId: string, start: ManagedStart) => UplinkRefusalCode | undefined;
  /**
   * Sends one frame on the machine's current control leg, reporting whether the transport took it.
   * A raise nobody could be told about still stands: the fence has risen and nothing may dispatch.
   */
  sendOnControlLeg(nodeId: string, frame: ConnectorFenceFrame): boolean;
  onDiagnostic?: (message: string, error?: unknown) => void;
  onStartReply?: ((reply: StartReply) => void) | undefined;
}>;

type ActionAuthorityScope = "spawn" | "lease" | "view" | "read" | "operator";
type ActionEvidenceKind = "workspace" | "readiness" | "none";

/**
 * Which gate each action passes and whether its result can be bound to a remote incarnation.
 * pane.close remains lease-scoped. Without a leaseholder, dispatch admits the requester
 * whose create evidence names that pane, because spawn cleanup runs before a session lease exists.
 * Mutation is decided here rather than taken from the caller, so an under-declared write is still
 * fenced. Mutation testing cannot reach inside a const-asserted table, so a totality test in
 * `packages/sidecar/test/fleet-fence-authority.test.mts` writes every row out independently.
 */
const ACTION_AUTHORITY = {
  "bulk-move.hold": { mutation: true, scope: "spawn", evidence: "none" },
  "agent.start.attempt": { mutation: true, scope: "spawn", evidence: "none" },
  "lane.copy": { mutation: true, scope: "spawn", evidence: "none" },
  "lane.copies": { mutation: false, scope: "read", evidence: "none" },
  "workspace.create": { mutation: true, scope: "spawn", evidence: "workspace" },
  "agent.start": { mutation: true, scope: "spawn", evidence: "none" },
  "pane.input": { mutation: true, scope: "lease", evidence: "none" },
  "agent.prompt": { mutation: true, scope: "lease", evidence: "none" },
  "pane.keys": { mutation: true, scope: "lease", evidence: "none" },
  "pane.close": { mutation: true, scope: "lease", evidence: "none" },
  // The holder's page sizes the pane, else the last page that viewed it (decision 24).
  "pane.resize": { mutation: true, scope: "view", evidence: "none" },
  // A starting agent has no session and so no lease; the handler refuses one that has a session.
  "agent.forget": { mutation: true, scope: "spawn", evidence: "none" },
  // A write has no pane and no session to lease; the handler pins it to the canonical node.
  "review-round.write": { mutation: true, scope: "spawn", evidence: "none" },
  "review-round.checkpoint": { mutation: false, scope: "read", evidence: "none" },
  "corpus.write": { mutation: true, scope: "spawn", evidence: "none" },
  // The inbox rows are pinned to the canonical node and to an operator session by their handler.
  "corpus.inbox": { mutation: false, scope: "spawn", evidence: "none" },
  "corpus.approval.read": { mutation: false, scope: "spawn", evidence: "none" },
  "corpus.approval.save": { mutation: true, scope: "spawn", evidence: "none" },
  "corpus.promote": { mutation: true, scope: "spawn", evidence: "none" },
  "corpus.discard": { mutation: true, scope: "spawn", evidence: "none" },
  "pane.occupancy": { mutation: false, scope: "read", evidence: "none" },
  "pane.readiness": { mutation: false, scope: "read", evidence: "readiness" },
  "pane.read": { mutation: false, scope: "read", evidence: "none" },
  "directory.list": { mutation: false, scope: "read", evidence: "none" },
  "directory.resolve": { mutation: false, scope: "read", evidence: "none" },
  cancel: { mutation: false, scope: "read", evidence: "none" },
  // The kill report's reads: no fence, no lease, only the acknowledged leg every read needs.
  "pane.processes": { mutation: false, scope: "read", evidence: "none" },
  "process.status": { mutation: false, scope: "read", evidence: "none" },
  // The chat's reads carry no lease; the sidecar authorizes them against the machine's feed.
  "transcript.read": { mutation: false, scope: "read", evidence: "none" },
  "transcript.item.read": { mutation: false, scope: "read", evidence: "none" },
  "terminal.open": { mutation: true, scope: "operator", evidence: "none" },
  "terminal.list": { mutation: false, scope: "read", evidence: "none" },
  "terminal.close": { mutation: true, scope: "operator", evidence: "none" },
  "terminal.run": { mutation: true, scope: "operator", evidence: "none" },
  "terminal.run.read": { mutation: false, scope: "read", evidence: "none" },
  "agent.rename": { mutation: true, scope: "lease", evidence: "none" },
  "agent.parent.set": { mutation: true, scope: "lease", evidence: "none" },
  // It writes the machine's ticket record, not the pane, so an open lane's lease must not refuse it.
  "agent.ticket.set": { mutation: true, scope: "spawn", evidence: "none" },
  // The spawn form's list of past conversations reads session stores and changes nothing.
  "agent.sessions.list": { mutation: false, scope: "read", evidence: "none" },
  // Counts tokens in session files and changes nothing.
  "agent.sessions.tokens": { mutation: false, scope: "read", evidence: "none" },
  // A dismiss drops one of the connector's own marks and never reaches the daemon or a pane.
  "agent.restarts": { mutation: false, scope: "read", evidence: "none" },
  // The saved switch is the machine's own record, so an open lane's lease must not refuse it.
  // End also checks the live operator grant.
  "agent.switch": { mutation: true, scope: "spawn", evidence: "none" },
  // Reads a session's transcript for a permission switch; nothing reaches the daemon or a pane.
  "agent.settings.read": { mutation: false, scope: "read", evidence: "none" },
  "agent.paid-model.read": { mutation: false, scope: "read", evidence: "none" },
  "agent.command.proof": { mutation: false, scope: "read", evidence: "none" },
  "agent.compact.proof": { mutation: false, scope: "read", evidence: "none" },
  // Gateway keys touch the balancers and a key file, never the daemon or a pane, so no fence applies.
  "gateway.key.issue": { mutation: false, scope: "read", evidence: "none" },
  "gateway.key.store": { mutation: false, scope: "read", evidence: "none" },
  "gateway.keys.reconcile": { mutation: false, scope: "read", evidence: "none" },
  // Lists and changes the gateway's balancer accounts; no daemon or pane is touched, so no fence applies.
  "balancer.accounts": { mutation: false, scope: "read", evidence: "none" },
  "balancer.gatewayEndpoints": { mutation: false, scope: "read", evidence: "none" },
  "balancer.providerKeys": { mutation: false, scope: "read", evidence: "none" },
} as const satisfies Readonly<
  Record<
    UplinkActionName,
    Readonly<{ mutation: boolean; scope: ActionAuthorityScope; evidence: ActionEvidenceKind }>
  >
>;

// The operator's grant stands in for a lease: for a plain terminal, which has no session, and for a pane
// the operator set to keep one size. Only sidecar code passes it.
const OPERATOR_GRANT_ACTIONS: ReadonlySet<UplinkActionName> = new Set(["pane.input", "pane.resize"]);

/** The actions that type or paste a message into a pane; every other action leaves its screen alone. */
const DELIVERY_ACTIONS: ReadonlySet<UplinkActionName> = new Set(["agent.prompt", "pane.input", "pane.keys"]);

function deliveryPaneIdOf(action: UplinkActionName, payload: unknown): string | undefined {
  if (!DELIVERY_ACTIONS.has(action)) {
    return undefined;
  }
  const paneId = (payload as Readonly<{ paneId?: unknown }>).paneId;
  return typeof paneId === "string" && paneId.length > 0 ? paneId : undefined;
}

export const ACTION_AUTHORITY_TABLE: Readonly<
  Record<
    UplinkActionName,
    Readonly<{ mutation: boolean; scope: ActionAuthorityScope; evidence: ActionEvidenceKind }>
  >
> = ACTION_AUTHORITY;

export function isActionMutation(action: string, payload?: unknown): boolean {
  if (action === "agent.start.attempt" && (payload as { revoke?: unknown } | undefined)?.revoke === false) return false;
  return !Object.hasOwn(ACTION_AUTHORITY, action) || ACTION_AUTHORITY[action as UplinkActionName].mutation;
}

type MachineState = {
  fence: number;
  acknowledgedFence: number | undefined;
  legAcknowledged: boolean;
  remoteGeneration: number | undefined;
  readonly holders: Map<string, AuthorityHolder>;
  controlLeg: AuthorityLeg | undefined;
  readonly evidenceByPane: Map<string, PaneEvidence>;
  readonly evidenceByRequest: Map<string, PaneEvidence>;
  rejectedAcks: number;
};

/** The state a machine has before any leg: fence zero, nothing acknowledged, nothing proven. */
function freshMachineState(): MachineState {
  return {
    fence: 0,
    acknowledgedFence: undefined,
    legAcknowledged: false,
    remoteGeneration: undefined,
    holders: new Map(),
    controlLeg: undefined,
    evidenceByPane: new Map(),
    evidenceByRequest: new Map(),
    rejectedAcks: 0,
  };
}

/** A start or a workspace create, as the host is asked about it. */
export type ManagedStart = Readonly<{ action: string; paneId?: string; resumeSessionId?: string }>;

function operatorSendCheck(operatorCurrent: (() => boolean) | undefined): { beforeSend?: ActionSendCheck } {
  if (operatorCurrent === undefined) return {};
  return { beforeSend: (budgetRefusal) => operatorCurrent() ? budgetRefusal() : "operator-session-required" };
}

/** An ok reply to a start, or to a read of one, for a listener that only observes. */
export type StartReply =
  | Readonly<{ action: "agent.start"; payload: ActionPayload<"agent.start">; result: AgentStartActionResult }>
  | Readonly<{ action: "agent.start.attempt"; payload: ActionPayload<"agent.start.attempt">; result: StartAttemptActionResult }>;

export class MachineAuthorityRegistry {
  private readonly onStartReply: MachineAuthorityRegistryOptions["onStartReply"];
  private dispatcher: AuthorityDispatcherPort | undefined;
  private readonly managedStartRefusal: MachineAuthorityRegistryOptions["managedStartRefusal"];
  private readonly sendOnControlLeg: MachineAuthorityRegistryOptions["sendOnControlLeg"];
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private readonly machines = new Map<string, MachineState>();
  private readonly fenceAcknowledgedListeners = new Set<(nodeId: string) => void>();
  private readonly controlAdmittedListeners = new Set<(nodeId: string) => void>();
  private readonly deliveryListeners = new Set<(event: DeliveryEvent) => void>();
  private readonly deliveryRequests = new Map<string, DeliveryEvent>();

  private readonly updateHeldOn: MachineAuthorityRegistryOptions["updateHeldOn"];

  public constructor(options: MachineAuthorityRegistryOptions) {
    this.updateHeldOn = options.updateHeldOn;
    this.dispatcher = options.dispatcher;
    this.managedStartRefusal = options.managedStartRefusal;
    this.sendOnControlLeg = options.sendOnControlLeg;
    this.onDiagnostic = options.onDiagnostic ?? ((): undefined => undefined);
    this.onStartReply = options.onStartReply;
  }

  private reportStartReply(action: UplinkActionName, payload: unknown, settlement: Readonly<{ outcome: string; result?: unknown }>): void {
    if (settlement.outcome !== "ok" || (action !== "agent.start" && action !== "agent.start.attempt")) return;
    try {
      this.onStartReply?.({ action, payload, result: settlement.result } as StartReply);
    } catch (error: unknown) {
      this.onDiagnostic(`${action} reply observer failed`, error);
    }
  }

  /** Installed when the action dispatcher is composed, which happens after this registry exists. */
  public bindDispatcher(dispatcher: AuthorityDispatcherPort): void {
    this.dispatcher = dispatcher;
  }

  /** A lease change raises the fence only when an unresolved write depends on a key that changed. */
  public observeLeases(leases: LeaseEventSource): () => void {
    return leases.onLeaseEvent((event) => {
      if (event.kind === "transferred") {
        this.observeTransfer(event);
        return;
      }
      const { nodeId, sessionId } = event.key;
      const state = this.stateOf(nodeId);
      const holder = state.holders.get(sessionId);
      const matches = holder?.ownerId === event.ownerId && holder.epoch === event.epoch;
      if (event.kind === "granted") {
        // A renewal preserves the authority under which every write was sent.
        if (matches) return;
        const { ownerId, epoch } = event;
        state.holders.set(sessionId, { sessionId, ownerId, epoch });
        const write = this.dependentWrite(nodeId, { sessionId, kind: "granted", holder: { ownerId, epoch } });
        if (write !== undefined) {
          this.raise(nodeId, "lease-granted", holder === undefined ? "unresolved-write" : "takeover", sessionId, { write });
        }
        return;
      }
      if (matches) state.holders.delete(sessionId);
      // A release that does not match the holder on record is no clean end of that key.
      const clean = event.reason === "expired" || matches && (event.reason === "released" || event.reason === "disconnected");
      const write = this.dependentWrite(nodeId, { sessionId, kind: clean ? "released" : "mismatched" });
      if (write === undefined) return;
      const detail = event.reason === "expired" ? "expired" : clean ? "unresolved-write" : "mismatch";
      this.raise(nodeId, detail === "expired" ? "lease-expired" : "lease-released", detail, sessionId, { write });
    });
  }

  private observeTransfer({ fromKey, toKey, ownerId, epoch }: Extract<LeaseTransition, { kind: "transferred" }>): void {
      this.stateOf(fromKey.nodeId).holders.delete(fromKey.sessionId);
      this.stateOf(toKey.nodeId).holders.set(toKey.sessionId, { sessionId: toKey.sessionId, ownerId, epoch });
      const left: KeyChange = { sessionId: fromKey.sessionId, kind: "moved" };
      const taken: KeyChange = { sessionId: toKey.sessionId, kind: "granted", holder: { ownerId, epoch } };
      const sameNode = fromKey.nodeId === toKey.nodeId;
      const fromWrite = this.dependentWrite(fromKey.nodeId, left);
      if (!sameNode && fromWrite !== undefined) {
        this.raise(fromKey.nodeId, "lease-transferred", "transfer", fromKey.sessionId, { write: fromWrite });
      }
      const toWrite = this.dependentWrite(toKey.nodeId, taken);
      const write = toWrite ?? (sameNode ? fromWrite : undefined);
      if (write !== undefined) {
        this.raise(toKey.nodeId, "lease-transferred", "transfer",
          toWrite === undefined ? fromKey.sessionId : toKey.sessionId, { write });
      }
  }

  private dependentWrite(nodeId: string, change: KeyChange): UnresolvedWrite | undefined {
    return this.dispatcher?.unresolvedMutations(nodeId).find((write) => writeDependsOn(write, change, this.stateOf(nodeId).holders));
  }

  public flushUnresolvedMutations(nodeId: string, cause: FlushCause): void {
    const state = this.stateOf(nodeId);
    if (state.acknowledgedFence === state.fence) this.raise(nodeId, "unresolved-limit", cause);
  }

  /**
   * Called on the registry commit, before the revoked legs are swept, so a rotated machine's fence
   * has already risen by the time its old leg is torn down.
   */
  public credentialGenerationChanged(nodeIds: Iterable<string>): void {
    for (const nodeId of nodeIds) {
      this.raise(nodeId, "credential-generation", "credential");
    }
  }

  /**
   * A new control leg is a new authority context: the previous leg's acknowledgement proves nothing
   * about this one, and nothing proven under it survives.
   */
  public controlAdmitted(nodeId: string, leg: AuthorityLeg, memberLaunchId?: string): number {
    const state = this.stateOf(nodeId);
    state.controlLeg = leg;
    state.legAcknowledged = false;
    state.remoteGeneration = undefined;
    state.evidenceByPane.clear();
    state.evidenceByRequest.clear();
    const fence = this.raise(nodeId, "control-admitted", "control", undefined, { memberLaunchId });
    this.notify(this.controlAdmittedListeners, nodeId);
    return fence;
  }

  /** Called after each accepted acknowledgement, once the registry already reflects it. */
  public onFenceAcknowledged(listener: (nodeId: string) => void): () => void {
    this.fenceAcknowledgedListeners.add(listener);
    return () => this.fenceAcknowledgedListeners.delete(listener);
  }

  /** Called after each admitted control leg, once its fence has been raised. */
  public onControlAdmitted(listener: (nodeId: string) => void): () => void {
    this.controlAdmittedListeners.add(listener);
    return () => this.controlAdmittedListeners.delete(listener);
  }

  /**
   * Called when a pane delivery starts typing and when it settles, on host and remote machines
   * alike: every such write reaches its pane through this registry, so one observation covers
   * every path that can type into a pane.
   */
  public onDelivery(listener: (event: DeliveryEvent) => void): () => void {
    this.deliveryListeners.add(listener);
    return () => this.deliveryListeners.delete(listener);
  }

  private notifyDelivery(event: DeliveryEvent): void {
    for (const listener of [...this.deliveryListeners]) {
      try {
        listener(event);
      } catch (error: unknown) {
        this.onDiagnostic(`delivery observer failed for ${event.action} into ${event.paneId} on ${event.nodeId}`, error);
      }
    }
  }

  private settleDelivery(requestId: string): void {
    const started = this.deliveryRequests.get(requestId);
    if (started === undefined) {
      return;
    }
    this.deliveryRequests.delete(requestId);
    this.notifyDelivery({ ...started, kind: "settled" });
  }

  /** Mutations may go out only while the fence is acknowledged on the current leg. */
  public controlReadiness(nodeId: string): ControlReadiness {
    const state = this.machines.get(nodeId);
    const acknowledged = state?.controlLeg !== undefined
      && state.legAcknowledged
      && state.acknowledgedFence === state.fence;
    return {
      leg: state?.controlLeg,
      acknowledgedFence: acknowledged ? state.acknowledgedFence : undefined,
      daemonGeneration: state?.remoteGeneration,
    };
  }

  public ownsMutation(nodeId: string, leg: AuthorityLeg, fence: number, daemonGeneration: number): boolean {
    const state = this.machines.get(nodeId);
    return state?.controlLeg === leg && state.fence === fence && state.acknowledgedFence === fence
      && state.remoteGeneration === daemonGeneration;
  }

  /** Resolves for the current fence only; a newer raise keeps the signal pending. */
  public waitForCurrentFenceAcknowledgement(nodeId: string): FenceAcknowledgementWait | undefined {
    const state = this.stateOf(nodeId);
    if (state.controlLeg === undefined) {
      return undefined;
    }
    if (state.legAcknowledged && state.acknowledgedFence === state.fence) {
      return {
        acknowledged: Promise.resolve(state.fence),
        currentFence: () => this.stateOf(nodeId).fence,
        cancel: () => undefined,
      };
    }

    let resolveAcknowledged: (fence: number) => void = () => undefined;
    let completed = false;
    let unsubscribeAcknowledged: () => void = () => undefined;
    let unsubscribeControlAdmitted: () => void = () => undefined;
    const acknowledged = new Promise<number>((resolve) => {
      resolveAcknowledged = resolve;
    });
    const cancel = (): void => {
      if (completed) {
        return;
      }
      completed = true;
      unsubscribeAcknowledged();
      unsubscribeControlAdmitted();
    };
    const resolveWhenCurrentFenceIsAcknowledged = (changedNodeId: string): void => {
      if (completed || changedNodeId !== nodeId) {
        return;
      }
      const currentState = this.stateOf(nodeId);
      if (
        currentState.controlLeg === undefined
        || !currentState.legAcknowledged
        || currentState.acknowledgedFence !== currentState.fence
      ) {
        return;
      }
      completed = true;
      unsubscribeAcknowledged();
      unsubscribeControlAdmitted();
      resolveAcknowledged(currentState.fence);
    };
    unsubscribeAcknowledged = this.onFenceAcknowledged(resolveWhenCurrentFenceIsAcknowledged);
    unsubscribeControlAdmitted = this.onControlAdmitted(resolveWhenCurrentFenceIsAcknowledged);
    resolveWhenCurrentFenceIsAcknowledged(nodeId);
    return {
      acknowledged,
      currentFence: () => this.stateOf(nodeId).fence,
      cancel,
    };
  }

  public legGone(nodeId: string, leg: AuthorityLeg): void {
    const state = this.machines.get(nodeId);
    if (state === undefined || state.controlLeg !== leg) {
      return;
    }
    state.controlLeg = undefined;
    state.legAcknowledged = false;
    state.remoteGeneration = undefined;
    state.evidenceByPane.clear();
    state.evidenceByRequest.clear();
  }

  /** The value a new leg's hello.ack carries, which initializes the leg and confers no authority. */
  public announcedFence(nodeId: string): number {
    return this.stateOf(nodeId).fence;
  }

  public fenceAcknowledged(
    nodeId: string,
    leg: AuthorityLeg,
    frame: ConnectorFenceAckFrame,
  ): FenceAckVerdict {
    const state = this.stateOf(nodeId);
    if (state.controlLeg !== leg) {
      return this.rejectAck(state, nodeId, "not-current-leg");
    }
    if (frame.fence !== state.fence) {
      return this.rejectAck(state, nodeId, "fence-mismatch");
    }
    if (state.remoteGeneration !== undefined && frame.daemonGeneration < state.remoteGeneration) {
      return this.rejectAck(state, nodeId, "stale-daemon-generation");
    }
    if (state.remoteGeneration !== undefined && frame.daemonGeneration > state.remoteGeneration) {
      // A new daemon incarnation: a pane id proven under the previous one satisfies nothing.
      state.evidenceByPane.clear();
      state.evidenceByRequest.clear();
    }
    state.acknowledgedFence = frame.fence;
    state.legAcknowledged = true;
    state.remoteGeneration = frame.daemonGeneration;
    this.dispatcher?.resolveMutations(nodeId, frame.fence, frame.daemonGeneration);
    this.notify(this.fenceAcknowledgedListeners, nodeId);
    return { accepted: true, fence: frame.fence, remoteGeneration: frame.daemonGeneration };
  }

  private paneWriteAllowed: ((nodeId: string, paneId: string, ownerId: string, action: UplinkActionName) => boolean) | undefined;

  public usePaneWriteCheck(check: (nodeId: string, paneId: string, ownerId: string, action: UplinkActionName) => boolean): void {
    this.paneWriteAllowed = check;
  }

  private heldDispatchRefusal(nodeId: string, caller: AuthorityCaller, action: UplinkActionName) {
    const heldNode = this.updateHeldOn?.();
    if (heldNode === undefined || (nodeId === heldNode && caller.startOnly === true
      && ["workspace.create", "pane.readiness", "agent.start", "pane.close", "pane.occupancy"].includes(action))) return undefined;
    return { reason: "busy", diagnostic: "sidecar is still starting" } as const;
  }

  /**
   * Authorizes and enqueues in one synchronous turn: nothing may be awaited between the check and
   * the dispatcher's send, or a fence raise could slip between them and the write would go out
   * under an authority that no longer holds.
   */
  public dispatch<TAction extends UplinkActionName>(
    nodeId: string,
    caller: AuthorityCaller,
    action: TAction,
    payload: ActionPayload<TAction>,
    options: Readonly<{
      deadline: Deadline;
      mutation: boolean;
      onLateOk?: (settlement: DispatchedSettlement<TAction>) => void;
      /** Called with the request id once the frame is on the wire, so the caller can cancel it. */
      onSent?: (requestId: string) => void;
      beforeDispatch?: () => void;
      expectedLeg?: AuthorityLeg;
      restartOperatorCurrent?: () => boolean;
      /** Every lease key the target pane can be held on; a view-scoped action needs them all. */
      holderKeys?: readonly string[];
      /** An operator-scoped action goes out only while this holds; it is asked again at send. */
      operatorGrant?: () => boolean;
      /** The browser request this action serves, logged with an agent.prompt outcome. */
      correlationId?: string;
    }>,
  ): AuthorityOutcome<TAction> {
    const dispatcher = this.dispatcher;
    if (dispatcher === undefined) {
      if (action === "agent.prompt") this.promptNotDispatched("not-connected", 0, options.correlationId);
      return { kind: "refused", reason: "not-connected" };
    }
    const state = this.stateOf(nodeId);
    const rule = ACTION_AUTHORITY[action] ?? { scope: "spawn", evidence: "none" };
    // End carries only a switch ID, so the sidecar cannot distinguish a paid switch at this boundary.
    const switchEnd = action === "agent.switch" && (payload as { step?: string }).step === "end";
    const scope = switchEnd || options.operatorGrant !== undefined && OPERATOR_GRANT_ACTIONS.has(action) ? "operator" : rule.scope;
    const mutation = isActionMutation(action, payload) || options.mutation;
    const refusal = this.heldDispatchRefusal(nodeId, caller, action) ?? this.refuseDispatch(
      nodeId,
      state,
      caller,
      action,
      payload,
      scope,
      mutation,
      options,
    );
    if (refusal !== undefined) {
      this.logFencedStart(nodeId, action, refusal.reason, undefined);
      if (action === "agent.prompt") this.promptNotDispatched(refusal.reason, 0, options.correlationId);
      return { kind: "refused", ...refusal };
    }
    const remoteGeneration = state.remoteGeneration;
    const capturedLeg = matchingControlLeg(state.controlLeg, options.expectedLeg);
    if (remoteGeneration === undefined || capturedLeg === undefined) {
      if (action === "agent.prompt") this.promptNotDispatched("stale-daemon-generation", 0, options.correlationId);
      return { kind: "refused", reason: "stale-daemon-generation" };
    }
    const startRefusal = this.refuseManagedStart(nodeId, { ...(payload as Omit<ManagedStart, "action">), action });
    if (startRefusal !== undefined) return { kind: "refused", reason: startRefusal };
    const fence = state.fence;
    options.beforeDispatch?.();
    const leaseAuthority = mutation ? mutationLeaseAuthority(state, caller, scope, action, options) : undefined;
    const sendCheck = operatorSendCheck(options.restartOperatorCurrent);
    const closeEvidence = action === "pane.close"
      ? state.evidenceByPane.get((payload as Readonly<{ paneId: string }>).paneId)
      : undefined;
    const deliveryPaneId = deliveryPaneIdOf(action, payload);
    const settlementPromise = dispatcher.dispatch(nodeId, action, payload, {
      deadline: options.deadline,
      fence,
      daemonGeneration: remoteGeneration,
      mutation,
      ...(leaseAuthority === undefined ? {} : { leaseAuthority }),
      beforeSend: (budgetRefusal) => {
        const sameRoute = state.controlLeg === capturedLeg && state.remoteGeneration === remoteGeneration;
        if (!sameRoute
          || (mutation && (state.fence !== fence || this.refuseDispatch(
            nodeId, state, caller, action, payload, scope, mutation, options) !== undefined))) {
          return "not-authorized";
        }
        return sendCheck.beforeSend === undefined ? budgetRefusal() : sendCheck.beforeSend(budgetRefusal);
      },
      ...(options.onLateOk === undefined ? {} : { onLateOk: options.onLateOk }),
      ...(options.onSent === undefined && deliveryPaneId === undefined ? {} : {
        onSent: (requestId: string) => {
          // The caller's own sent hook runs first: if it throws, nothing is recorded, so the
          // settlement can never arrive for a delivery nobody started counting.
          options.onSent?.(requestId);
          if (deliveryPaneId !== undefined) {
            const started: DeliveryEvent = { kind: "started", nodeId, paneId: deliveryPaneId, action, requestId };
            this.deliveryRequests.set(requestId, started);
            this.notifyDelivery(started);
          }
        },
      }),
      ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
    });
    return {
      kind: "dispatched",
      settled: settlementPromise.then((settlement) => {
        this.settleDelivery(settlement.requestId);
        const provenance = this.bindEvidence(
          nodeId,
          rule.evidence,
          {
            leg: capturedLeg,
            remoteGeneration,
            spawnCaller: undefined,
            createRequestId: undefined,
          },
          caller,
          payload,
          settlement,
        );
        this.retireClosedPaneEvidence(nodeId, action, payload, settlement, closeEvidence);
        this.reportStartReply(action, payload, settlement);
        if (settlement.outcome === "refused") this.logFencedStart(nodeId, action, settlement.reason, settlement.requestId);
        return { settlement, provenance };
      }),
    };
  }

  private logFencedStart(nodeId: string, action: UplinkActionName, reason: unknown, requestId: string | undefined): void {
    if (action !== "agent.start" || !refusedByFence(reason)) return;
    this.onDiagnostic(`${new Date().toISOString()} machine ${nodeId} agent.start refused: stale-fence request=${requestId ?? "-"}`);
  }

  private refuseManagedStart(nodeId: string, start: ManagedStart): UplinkRefusalCode | undefined {
    return start.action === "workspace.create" || start.action === "agent.start"
      ? this.managedStartRefusal?.(nodeId, start) : undefined;
  }

  /** The settlement line for an agent.prompt that ended before the dispatcher gave it an action id. */
  public promptNotDispatched(code: string, elapsedMs: number, correlationId: string | undefined): void {
    logPromptLine(this.onDiagnostic, promptSettlementLine({ actionId: undefined, outcome: "refused", code, elapsedMs, correlationId }));
  }

  public holderOf(nodeId: string, sessionId: string): AuthorityHolder | undefined {
    return this.stateOf(nodeId).holders.get(sessionId);
  }

  public evidenceForPane(nodeId: string, paneId: string): PaneEvidence | undefined {
    return this.stateOf(nodeId).evidenceByPane.get(paneId);
  }

  public evidenceForRequest(nodeId: string, requestId: string): PaneEvidence | undefined {
    return this.stateOf(nodeId).evidenceByRequest.get(requestId);
  }

  public rejectedAckCount(nodeId: string): number {
    return this.stateOf(nodeId).rejectedAcks;
  }

  /** What a test and a diagnostic read; every field is a copy, so nothing outside can move it. */
  public inspect(nodeId: string): Readonly<{
    fence: number;
    acknowledgedFence: number | undefined;
    legAcknowledged: boolean;
    remoteGeneration: number | undefined;
    holders: ReadonlyMap<string, AuthorityHolder>;
    hasControlLeg: boolean;
    provenPaneIds: readonly string[];
  }> {
    const state = this.stateOf(nodeId);
    return {
      fence: state.fence,
      acknowledgedFence: state.acknowledgedFence,
      legAcknowledged: state.legAcknowledged,
      remoteGeneration: state.remoteGeneration,
      holders: new Map(state.holders),
      hasControlLeg: state.controlLeg !== undefined,
      provenPaneIds: [...state.evidenceByPane.keys()],
    };
  }

  public availableCapabilities(
    nodeId: string,
    capabilities: readonly UplinkActionName[],
  ): readonly UplinkActionName[] {
    const state = this.stateOf(nodeId);
    if (state.legAcknowledged && state.acknowledgedFence === state.fence) {
      return [...capabilities];
    }
    // Parent assignment waits for the current fence in its handler; lease turnover does not remove support.
    return capabilities.filter((capability) => capability === "agent.parent.set" || !ACTION_AUTHORITY[capability].mutation);
  }

  /**
   * One raise, one send. The fence rises whether or not a leg is there to hear it, because what it
   * means is that nothing dispatched under the old value may be written any more.
   */
  private raise(nodeId: string, reason: AuthorityRaiseReason, detail: RaiseDetail, sessionId?: string,
    { write, memberLaunchId }: Readonly<{ write?: UnresolvedWrite; memberLaunchId?: string | undefined }> = {}): number {
    const state = this.stateOf(nodeId);
    const fence = state.fence + 1;
    state.fence = fence;
    state.acknowledgedFence = undefined;
    this.onDiagnostic(`${new Date().toISOString()} machine ${nodeId} fence raised to ${state.fence} on ${reason} sub-reason=${detail} lease-key=${sessionId === undefined ? "-" : JSON.stringify(sessionId)}${write === undefined ? "" : ` write=${write.action} request=${write.requestId}`}`);
    if (state.controlLeg === undefined) {
      return fence;
    }
    // A newer raise supersedes an older one by carrying a higher value on the same leg; only the
    // current fence is ever acknowledgeable, so a superseded acknowledgement is rejected on arrival.
    this.sendOnControlLeg(nodeId, { type: "connector.fence", nodeId, fence,
      ...(memberLaunchId === undefined ? {} : { memberLaunchId }) });
    return fence;
  }

  private stateOf(nodeId: string): MachineState {
    const existing = this.machines.get(nodeId);
    if (existing !== undefined) {
      return existing;
    }
    const created = freshMachineState();
    this.machines.set(nodeId, created);
    return created;
  }

  private notify(listeners: ReadonlySet<(nodeId: string) => void>, nodeId: string): void {
    for (const listener of [...listeners]) {
      try {
        listener(nodeId);
      } catch (error: unknown) {
        this.onDiagnostic(`machine ${nodeId} authority listener failed`, error);
      }
    }
  }

  private rejectAck(
    state: MachineState,
    nodeId: string,
    rejection: FenceAckRejection,
  ): FenceAckVerdict {
    state.rejectedAcks += 1;
    this.onDiagnostic(`machine ${nodeId} fence acknowledgement rejected as ${rejection}`);
    return { accepted: false, rejection };
  }

  /**
   * Gate order: a machine nobody is connected to, then a leg that has proven nothing, then the
   * mutation fence, then the lease holder.
   */
  private refuseDispatch(
    nodeId: string,
    state: MachineState,
    caller: AuthorityCaller,
    action: UplinkActionName,
    payload: unknown,
    scope: ActionAuthorityScope,
    mutation: boolean,
    { holderKeys, operatorGrant }: Readonly<{ holderKeys?: readonly string[]; operatorGrant?: () => boolean }>,
  ): Readonly<{ reason: UplinkRefusalCode; diagnostic?: string }> | undefined {
    // The whole session key identifies the lease. A caller holding node-a's lease for a session id
    // that also exists on node-b would otherwise authorize a write to the wrong machine.
    if (caller.sessionKey.nodeId !== nodeId) {
      return { reason: "not-authorized" };
    }
    if (state.controlLeg === undefined) {
      return { reason: "not-connected" };
    }
    if (!state.legAcknowledged) {
      return { reason: "stale-fence" };
    }
    if (!mutation) {
      return undefined;
    }
    const { paneId } = payload as { paneId?: string };
    if (paneId !== undefined && this.paneWriteAllowed?.(nodeId, paneId, caller.ownerId, action) === false) {
      return { reason: "not-authorized" };
    }
    if (state.acknowledgedFence !== state.fence) {
      return { reason: "stale-fence" };
    }
    if (scope !== "lease") {
      return refuseUnleased(scope, state, caller, holderKeys, operatorGrant);
    }
    const sessionId = caller.sessionKey.sessionId;
    const holder = state.holders.get(sessionId);
    if (
      holder !== undefined &&
      holder.ownerId === caller.ownerId &&
      holder.epoch === caller.epoch
    ) {
      return undefined;
    }
    // Without the pane's lease keys, any lease on the machine could be its own.
    const paneUnheld = holderKeys === undefined ? state.holders.size === 0 : holderKeys.every(key => !state.holders.has(key));
    if (paneUnheld && action === "pane.close") {
      const paneId = (payload as Readonly<{ paneId?: unknown }>).paneId;
      const evidence = typeof paneId === "string" ? state.evidenceByPane.get(paneId) : undefined;
      if (evidence?.spawnCaller !== undefined && sameCaller(evidence.spawnCaller, caller)) {
        return undefined;
      }
    }
    return {
      reason: "not-authorized",
      diagnostic: holder === undefined
        ? `no lease holder for session ${sessionId}`
        : `session ${sessionId} is held by ${holder.ownerId} (epoch ${String(holder.epoch)})`,
    };
  }

  /**
   * Binds only when the leg that authorized the request is still current and the remote incarnation
   * has not moved. Anything else reaches the caller with its result and proves nothing.
   */
  private bindEvidence<TAction extends UplinkActionName>(
    nodeId: string,
    evidenceKind: ActionEvidenceKind,
    captured: PaneEvidence,
    caller: AuthorityCaller,
    payload: ActionPayload<TAction>,
    settlement: DispatchedSettlement<TAction>,
  ): AuthorityProvenance {
    if (evidenceKind === "none") {
      return "not-applicable";
    }
    const state = this.stateOf(nodeId);
    if (
      state.controlLeg !== captured.leg ||
      state.remoteGeneration !== captured.remoteGeneration
    ) {
      return "unknown";
    }
    if (settlement.outcome !== "ok") {
      const reason = settlement.outcome === "refused" ? settlement.reason : undefined;
      return settlement.action === "workspace.create"
        && typeof reason === "object" && reason !== null
        && "code" in reason && (reason.code === "node-version-unavailable" || reason.code === "node-pin-unavailable"
          || reason.code === "source-held" || isProfileSpawnRefusal(reason.code))
        ? "bound" : "unknown";
    }
    const paneId = provenPaneId(evidenceKind, payload, settlement);
    if (paneId === undefined) {
      return "unknown";
    }
    const previousEvidence = state.evidenceByPane.get(paneId);
    if (
      evidenceKind === "workspace"
      && previousEvidence?.leg === captured.leg
      && previousEvidence.remoteGeneration === captured.remoteGeneration
      && previousEvidence.createRequestId !== undefined
    ) {
      return "unknown";
    }
    const inheritedSpawnCaller = previousEvidence?.leg === captured.leg
      && previousEvidence.remoteGeneration === captured.remoteGeneration
      ? previousEvidence.spawnCaller
      : undefined;
    const inheritedCreateRequestId = previousEvidence?.leg === captured.leg
      && previousEvidence.remoteGeneration === captured.remoteGeneration
      ? previousEvidence.createRequestId
      : undefined;
    const evidence: PaneEvidence = {
      leg: captured.leg,
      remoteGeneration: captured.remoteGeneration,
      spawnCaller: evidenceKind === "workspace" ? caller : inheritedSpawnCaller,
      createRequestId: evidenceKind === "workspace"
        ? settlement.requestId
        : inheritedCreateRequestId,
    };
    state.evidenceByPane.set(paneId, evidence);
    state.evidenceByRequest.set(settlement.requestId, evidence);
    return "bound";
  }

  private retireClosedPaneEvidence<TAction extends UplinkActionName>(
    nodeId: string,
    action: TAction,
    payload: ActionPayload<TAction>,
    settlement: DispatchedSettlement<TAction>,
    capturedEvidence: PaneEvidence | undefined,
  ): void {
    if (action !== "pane.close" || settlement.outcome !== "ok") {
      return;
    }
    const paneId = (payload as Readonly<{ paneId?: unknown }>).paneId;
    if (typeof paneId !== "string") {
      return;
    }
    const state = this.stateOf(nodeId);
    const currentEvidence = state.evidenceByPane.get(paneId);
    if (
      capturedEvidence?.createRequestId !== undefined
      && currentEvidence?.createRequestId === capturedEvidence.createRequestId
    ) {
      state.evidenceByPane.delete(paneId);
    }
  }
}

function mutationLeaseAuthority(
  state: MachineState, caller: AuthorityCaller, scope: ActionAuthorityScope, action: UplinkActionName,
  { holderKeys }: Readonly<{ holderKeys?: readonly string[] }>,
): MutationLeaseAuthority | undefined {
  const checked = (holderKeys ?? []).map(id => ({ sessionId: id || undefined, holder: state.holders.get(id) }));
  if (scope === "view") return { keys: checked };
  if (scope !== "lease") return undefined;
  const own = { sessionId: caller.sessionKey.sessionId || undefined, holder: { ownerId: caller.ownerId, epoch: caller.epoch } };
  // The caller's own key stays first: a close is judged by whether it is still held.
  return { keys: action === "pane.close" ? [own, ...checked] : [own] };
}

/** Whether the unresolved write may no longer be written after this change to a key. */
function writeDependsOn({ action, leaseAuthority }: UnresolvedWrite, change: KeyChange,
  holders: ReadonlyMap<string, AuthorityHolder>): boolean {
  if (leaseAuthority === undefined) return false;
  if (action === "pane.close") {
    // Losing a lease takes no pane, and the session's own end releases its key under a running close.
    if (change.kind === "released") return false;
    // Without its own lease a close cannot tell under which key the pane was taken.
    if (change.kind !== "mismatched" && !holdsOwnKey(leaseAuthority, holders)) return true;
  }
  if (leaseAuthority.keys.length === 0) return true;
  return leaseAuthority.keys.some(({ sessionId, holder }) => {
    if (sessionId === undefined) return true;
    if (sessionId !== change.sessionId) return false;
    return change.holder === undefined || holder?.ownerId !== change.holder.ownerId || holder.epoch !== change.holder.epoch;
  });
}

function holdsOwnKey({ keys: [own] }: MutationLeaseAuthority, holders: ReadonlyMap<string, AuthorityHolder>): boolean {
  const held = own?.sessionId === undefined ? undefined : holders.get(own.sessionId);
  return held !== undefined && held.ownerId === own?.holder?.ownerId && held.epoch === own.holder.epoch;
}

function refusedByFence(reason: unknown): boolean {
  return (typeof reason === "object" && reason !== null && "code" in reason ? reason.code : reason) === "stale-fence";
}

function refuseUnleased(
  scope: ActionAuthorityScope, state: MachineState, caller: AuthorityCaller,
  holderKeys: readonly string[] | undefined, operatorGrant: (() => boolean) | undefined,
): Readonly<{ reason: UplinkRefusalCode; diagnostic?: string }> | undefined {
  if (scope === "view") return refuseView(state, caller, holderKeys);
  if (scope !== "operator" || operatorGrant?.() === true) return undefined;
  return { reason: "not-authorized", diagnostic: "no operator grant" };
}

function refuseView(
  state: MachineState,
  caller: AuthorityCaller,
  holderKeys: readonly string[] | undefined,
): Readonly<{ reason: UplinkRefusalCode; diagnostic?: string }> | undefined {
  if (holderKeys === undefined || holderKeys.length === 0) {
    return { reason: "not-authorized", diagnostic: "a view-scoped action names no lease keys" };
  }
  const verdict = paneSizeVerdict(
    holderKeys.map((sessionId) => state.holders.get(sessionId)),
    caller.ownerId,
    caller.epoch,
  );
  return verdict === "allowed"
    ? undefined
    : { reason: "not-authorized", diagnostic: `pane size refused as ${verdict}` };
}

function sameCaller(left: AuthorityCaller, right: AuthorityCaller): boolean {
  return left.sessionKey.nodeId === right.sessionKey.nodeId
    && left.sessionKey.sessionId === right.sessionKey.sessionId
    && left.ownerId === right.ownerId
    && left.epoch === right.epoch;
}

/** The pane a proof is about: the one a workspace created, or the one a readiness read named. */
function provenPaneId(
  evidenceKind: ActionEvidenceKind,
  payload: unknown,
  settlement: Readonly<{ outcome: "ok"; result: unknown }>,
): string | undefined {
  if (evidenceKind === "workspace") {
    const result = settlement.result as Readonly<{ paneId?: unknown }>;
    return typeof result.paneId === "string" ? result.paneId : undefined;
  }
  const target = payload as Readonly<{ paneId?: unknown }>;
  return typeof target.paneId === "string" ? target.paneId : undefined;
}
