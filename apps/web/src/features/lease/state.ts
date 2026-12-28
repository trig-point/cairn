import type {
  LeaseGrantedMessage,
  LeaseRejectedMessage,
  LeaseReleasedMessage,
  LeaseTransferredMessage,
  ServerMessage,
} from "@cairn/contract";

export interface LeaseKey {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly occurrenceId?: string;
  readonly agentId?: string;
}

const OCCURRENCE_LEASE_KEY_PREFIX = "occurrence/";

/** The request id the sidecar gives the held leases a subscription opens with; no tab sends it. */
const HELD_LEASE_REPLAY_REQUEST_ID = "lease-replay";

/** The epoch the page last heard for the agent, or 1 when it never held it; a takeover replaces it. */
export function inputEpoch(leaseState: LeaseState): number {
  return Math.max(1, leaseState.epoch);
}

export function occurrenceLeaseKey(
  nodeId: string,
  occurrenceId: string,
  agentId?: string,
): LeaseKey {
  return {
    nodeId,
    sessionId: `${OCCURRENCE_LEASE_KEY_PREFIX}${occurrenceId}`,
    occurrenceId,
    ...(agentId === undefined ? {} : { agentId }),
  };
}

export type LeaseMessage =
  | LeaseGrantedMessage
  | LeaseRejectedMessage
  | LeaseReleasedMessage;

export type LeaseWireMessage = LeaseMessage | LeaseTransferredMessage;

type LeaseStaleReason = "stale-owner" | "expired" | "disconnected";
type LeaseUnknownReason = "connection-lost" | "request-refused";
type LeaseStateReason = LeaseStaleReason | LeaseUnknownReason;

type LeaseStateKind =
  | "unclaimed"
  | "yours"
  | "held-by-someone-else"
  | "stale-owner"
  | "lease-unknown"
  | "claim-pending"
  | "release-pending";

export interface LeaseState {
  readonly kind: LeaseStateKind;
  readonly ownerId: string | null;
  readonly epoch: number;
  readonly expiresAt: string | null;
  readonly expiresInMilliseconds?: number;
  readonly reason: LeaseStateReason | null;
  readonly requestId: string | null;
  readonly asOf: string | null;
  /** Set on a key a transfer has vacated: the lease now sits on this session. */
  readonly supersededBySessionId?: string;
  /**
   * Set while the connection is down on a key this tab held, and cleared as soon as the next
   * acknowledgement says whether the identity survived. Ownership is unknown either way; this
   * says whether it is still worth waiting, so the owner is not handed a claim control for a
   * lease the reconnect is about to give back.
   */
  readonly resumePending?: boolean;
}

export type LeaseSettleCancel = () => void;
export type LeaseSettleScheduler = (
  delayMs: number,
  callback: () => void,
) => LeaseSettleCancel;

/**
 * How long ownership controls stay withheld when a reconnect presented a resume token but no
 * replay arrived. The replay lands in milliseconds, so reaching this means the feed never came
 * back, and a tab with no connection is better off being offered the control than never seeing it.
 */
const RESUME_SETTLE_TIMEOUT_MILLISECONDS = 5_000;

export interface LeaseStateStoreOptions {
  readonly now?: () => string;
  readonly onProtocolError?: (error: Error) => void;
  readonly schedule?: LeaseSettleScheduler;
}

export type LeaseStateListener = (key: LeaseKey, state: LeaseState) => void;

export interface LeaseStateReductionContext {
  readonly currentOwnerId: string | null;
  readonly observedAt: string;
}

export function leaseStateKey(key: LeaseKey): string {
  return `${key.nodeId}\u0000${key.sessionId}`;
}

export function createUnclaimedLeaseState(asOf: string | null = null, epoch = 0): LeaseState {
  return {
    kind: "unclaimed",
    ownerId: null,
    epoch,
    expiresAt: null,
    reason: null,
    requestId: null,
    asOf,
  };
}

export function reduceLeaseState(
  currentState: LeaseState,
  message: LeaseMessage,
  context: LeaseStateReductionContext,
): LeaseState {
  switch (message.type) {
    case "lease.granted":
      return reduceGrantedState(currentState, message, context);
    case "lease.rejected":
      return reduceRejectedState(currentState, message, context);
    case "lease.released":
      return reduceReleasedState(currentState, message, context);
  }
}

export function isLeaseMessage(message: ServerMessage): message is LeaseWireMessage {
  return message.type === "lease.granted"
    || message.type === "lease.rejected"
    || message.type === "lease.released"
    || message.type === "lease.transferred";
}

export class LeaseStateStore {
  private readonly states = new Map<string, LeaseState>();
  private readonly pendingStates = new Map<string, LeaseState>();
  // What this connection's feed lists, per lease key: the launches naming it (CAI-2220). A replayed
  // grant is adopted only once the feed lists its key, and a departure ends the key here before
  // the board hears it, so no renewal can fire for a session that is gone.
  private readonly listingOccurrences = new Map<string, Set<string>>();
  private readonly departedKeys = new Set<string>();
  private readonly stagedGrants = new Map<string, LeaseGrantedMessage>();
  // A sidecar that restarted counts epochs from one again, so once this tab's socket closes, the
  // next grant or transfer for each key it knew applies at any epoch.
  private readonly epochFloorResetKeys = new Set<string>();
  private readonly listeners = new Set<LeaseStateListener>();
  private readonly now: () => string;
  private readonly onProtocolError: (error: Error) => void;
  private readonly schedule: LeaseSettleScheduler;
  private readonly settlingListeners = new Set<(settling: boolean) => void>();
  private currentOwnerId: string | null = null;
  private resumeSettling = false;
  // Set from a subscription until its replay is over, which is judged for ended holds only once.
  private replayAwaited = false;
  private cancelResumeSettle: LeaseSettleCancel | undefined;

  public constructor(options: LeaseStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.onProtocolError = options.onProtocolError ?? (() => undefined);
    this.schedule = options.schedule
      ?? ((delayMs, callback) => {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      });
  }

  public isResumeSettling(): boolean {
    return this.resumeSettling;
  }

  public onResumeSettlingChange(listener: (settling: boolean) => void): () => void {
    this.settlingListeners.add(listener);
    return () => {
      this.settlingListeners.delete(listener);
    };
  }

  /**
   * Starts the wait a reconnect opens when it presented a resume token. Until the replay lands,
   * this tab does not know what it owns, and a key with no state is unheard rather than unclaimed.
   */
  public beginResumeSettling(): void {
    this.cancelResumeSettle?.();
    this.cancelResumeSettle = this.schedule(
      RESUME_SETTLE_TIMEOUT_MILLISECONDS,
      () => this.stopAwaitingResumedLeases(),
    );
    this.publishResumeSettling(true);
  }

  public endResumeSettling(): void {
    this.cancelResumeSettle?.();
    this.cancelResumeSettle = undefined;
    this.publishResumeSettling(false);
  }

  /** The replay is over: a hold from an earlier connection that it did not name has ended. */
  public endRosterReplay(): void {
    if (this.replayAwaited) {
      this.replayAwaited = false;
      this.endUnnamedHolds();
    }
    this.stopAwaitingResumedLeases();
  }

  // A key still in the epoch reset set was not named, unless its grant is staged until the row is
  // listed. An ended key stays in the set, so a restarted host's later grant applies at any epoch.
  private endUnnamedHolds(): void {
    for (const keyValue of this.epochFloorResetKeys) {
      if (this.stagedGrants.has(keyValue)) continue;
      const currentState = this.states.get(keyValue);
      if (currentState?.kind !== "held-by-someone-else") continue;
      this.publish(parseLeaseStateKey(keyValue), createUnclaimedLeaseState(this.now(), currentState.epoch));
    }
  }

  /**
   * The wait is over, so a key the replay did not hand back to this tab with a listed session is no
   * longer awaited: its ownership remains unknown and the operator may claim again.
   */
  private stopAwaitingResumedLeases(): void {
    const observedAt = this.now();
    for (const [keyValue, currentState] of [...this.states]) {
      if (currentState.kind !== "lease-unknown" || currentState.resumePending !== true) {
        continue;
      }
      this.pendingStates.delete(keyValue);
      this.publish(parseLeaseStateKey(keyValue), {
        ...currentState,
        requestId: null,
        asOf: observedAt,
        resumePending: false,
      });
    }
    this.endResumeSettling();
  }

  /**
   * A new subscription replays held leases before its roster, so what an earlier connection
   * listed or saw depart does not apply to this one.
   */
  public beginRosterReplay(): void {
    this.replayAwaited = true;
    this.listingOccurrences.clear();
    this.departedKeys.clear();
    this.stagedGrants.clear();
  }

  /** The feed lists this key for one launch; a grant waiting on that listing is adopted now. */
  public observeListed(key: LeaseKey, occurrenceId: string): void {
    const keyValue = leaseStateKey(key);
    const occurrences = this.listingOccurrences.get(keyValue) ?? new Set<string>();
    occurrences.add(occurrenceId);
    this.listingOccurrences.set(keyValue, occurrences);
    this.departedKeys.delete(keyValue);
    const stagedGrant = this.stagedGrants.get(keyValue);
    if (stagedGrant === undefined) {
      return;
    }
    this.stagedGrants.delete(keyValue);
    const currentState = this.get(key);
    const nextState = this.reduceAfterReconnect(keyValue, currentState, stagedGrant, this.now());
    if (nextState !== currentState) {
      this.pendingStates.delete(keyValue);
      this.publish(key, nextState);
    }
  }

  /**
   * One launch has departed. Its occurrence key, and its session key unless another listed launch
   * still names that session, stop belonging to this tab, and a late grant for them is ignored.
   */
  public observeDeparted(nodeId: string, occurrenceId: string, sessionId: string | null): void {
    const departedKeys = [
      occurrenceLeaseKey(nodeId, occurrenceId),
      ...(sessionId === null ? [] : [{ nodeId, sessionId }]),
    ];
    for (const key of departedKeys) {
      const keyValue = leaseStateKey(key);
      const occurrences = this.listingOccurrences.get(keyValue);
      occurrences?.delete(occurrenceId);
      if (occurrences !== undefined && occurrences.size > 0) {
        continue;
      }
      this.listingOccurrences.delete(keyValue);
      this.departedKeys.add(keyValue);
      this.stagedGrants.delete(keyValue);
      const currentState = this.states.get(keyValue);
      if (currentState === undefined || !OWNER_SIDE_KINDS.has(currentState.kind)) {
        continue;
      }
      this.pendingStates.delete(keyValue);
      this.publish(key, createUnclaimedLeaseState(this.now(), currentState.epoch));
    }
  }

  private publishResumeSettling(settling: boolean): void {
    if (this.resumeSettling === settling) {
      return;
    }
    this.resumeSettling = settling;
    for (const listener of this.settlingListeners) {
      listener(settling);
    }
  }

  public get ownerId(): string | null {
    return this.currentOwnerId;
  }

  public get(key: LeaseKey): LeaseState {
    return this.states.get(leaseStateKey(key)) ?? createUnclaimedLeaseState();
  }

  public subscribe(listener: LeaseStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public beginClaim(key: LeaseKey, requestId: string): boolean {
    const currentState = this.get(key);
    if (currentState.kind === "claim-pending" || currentState.kind === "release-pending") {
      return false;
    }

    this.pendingStates.set(leaseStateKey(key), currentState);
    this.publish(key, {
      ...currentState,
      kind: "claim-pending",
      requestId,
      asOf: this.now(),
    });
    return true;
  }

  public beginRelease(key: LeaseKey, requestId: string, epoch: number): boolean {
    const currentState = this.get(key);
    if (currentState.kind !== "yours" || currentState.epoch !== epoch) {
      return false;
    }

    this.pendingStates.set(leaseStateKey(key), currentState);
    this.publish(key, {
      ...currentState,
      kind: "release-pending",
      requestId,
      asOf: this.now(),
    });
    return true;
  }

  public beginRenewal(key: LeaseKey, requestId: string, epoch: number): boolean {
    const currentState = this.get(key);
    if (
      currentState.kind !== "yours"
      || currentState.epoch !== epoch
      || currentState.requestId !== null
    ) {
      return false;
    }

    this.pendingStates.set(leaseStateKey(key), currentState);
    this.publish(key, {
      ...currentState,
      requestId,
      asOf: this.now(),
    });
    return true;
  }

  public markLeaseLost(key: LeaseKey, epoch: number): boolean {
    const currentState = this.get(key);
    if (currentState.kind !== "yours" || currentState.epoch !== epoch) {
      return false;
    }

    this.pendingStates.delete(leaseStateKey(key));
    this.publish(key, createUnclaimedLeaseState(this.now(), epoch));
    return true;
  }

  public refuseRequest(requestId: string): boolean {
    for (const keyValue of this.pendingStates.keys()) {
      const state = this.states.get(keyValue);
      if (state?.requestId !== requestId) continue;
      const key = parseLeaseStateKey(keyValue);
      if (state.kind === "claim-pending") return this.cancelRequest(key, requestId);
      this.pendingStates.delete(keyValue);
      this.publish(key, {
        ...state, kind: "lease-unknown", reason: "request-refused",
        expiresAt: null, requestId: null, asOf: this.now(),
      });
      return true;
    }
    return false;
  }

  public cancelRequest(key: LeaseKey, requestId: string): boolean {
    const currentState = this.get(key);
    if (currentState.requestId !== requestId) {
      return false;
    }

    const previousState = this.pendingStates.get(leaseStateKey(key));
    this.pendingStates.delete(leaseStateKey(key));
    const nextState = previousState === undefined
      ? createUnclaimedLeaseState(this.now(), currentState.epoch)
      : {
          ...previousState,
          requestId: null,
          asOf: this.now(),
        };
    this.publish(key, nextState);
    return true;
  }

  /**
   * The sidecar states this connection's owner id once, before any lease frame. Ownership is that
   * comparison and nothing else: a broadcast frame about someone else's lease can no longer be
   * read as this browser's own (CAI-1807).
   *
   * Getting the previous id back confirms only that the identity survived the disconnect, not that
   * the sessions it held did. Keys this tab held keep waiting, with no claim control offered, until
   * the replay and the roster say whether each one is still this tab's (CAI-2220).
   */
  public setConnectionIdentity(ownerId: string): void {
    const previousOwnerId = this.currentOwnerId;
    this.currentOwnerId = ownerId;
    if (previousOwnerId === ownerId) {
      return;
    }
    this.settleResumedLeases(ownerId);
  }

  // A different identity ends the wait on every held key, so the operator may claim again. The
  // same identity leaves the keys waiting while the replay and the roster resolve ownership.
  private settleResumedLeases(ownerId: string): void {
    const observedAt = this.now();
    for (const [keyValue, currentState] of [...this.states]) {
      if (currentState.kind !== "lease-unknown" || currentState.resumePending !== true) {
        continue;
      }
      if (currentState.ownerId === ownerId) {
        continue;
      }
      this.pendingStates.delete(keyValue);
      this.publish(parseLeaseStateKey(keyValue), {
        ...currentState,
        requestId: null,
        asOf: observedAt,
        resumePending: false,
      });
    }
  }

  public receive(message: LeaseWireMessage, observedAt = this.now()): boolean {
    const nodeId = message.nodeId;
    if (nodeId === undefined) {
      this.onProtocolError(new Error(`Lease message ${message.type} has no nodeId`));
      return false;
    }

    if (message.type === "lease.transferred") {
      return this.applyTransfer(message, nodeId, observedAt);
    }

    const key = "sessionId" in message
      ? { nodeId, sessionId: message.sessionId }
      : occurrenceLeaseKey(nodeId, message.occurrenceId);
    const keyValue = leaseStateKey(key);
    if (message.type === "lease.released") {
      this.stagedGrants.delete(keyValue);
      if (!this.states.has(keyValue)) {
        return false;
      }
    }
    const currentState = this.get(key);
    if (message.type === "lease.granted" && message.ownerId === this.currentOwnerId) {
      if (this.departedKeys.has(keyValue)) {
        return currentState.requestId === message.requestId
          && this.endPendingRequest(key, currentState, observedAt);
      }
      if (message.requestId === HELD_LEASE_REPLAY_REQUEST_ID && !this.listingOccurrences.has(keyValue)) {
        this.stagedGrants.set(keyValue, message);
        return false;
      }
    }
    const nextState = message.type === "lease.granted"
      ? this.reduceAfterReconnect(keyValue, currentState, message, observedAt)
      : reduceLeaseState(currentState, message, { currentOwnerId: this.currentOwnerId, observedAt });
    if (nextState === currentState) {
      return false;
    }

    this.pendingStates.delete(leaseStateKey(key));
    this.publish(key, nextState);
    return true;
  }

  /** Returns currentState itself when the grant changes nothing. */
  private reduceAfterReconnect(
    keyValue: string,
    currentState: LeaseState,
    message: LeaseGrantedMessage,
    observedAt: string,
  ): LeaseState {
    const floorReset = this.epochFloorResetKeys.has(keyValue);
    const comparedState = floorReset ? { ...currentState, epoch: 0 } : currentState;
    const nextState = reduceGrantedState(comparedState, message, { currentOwnerId: this.currentOwnerId, observedAt });
    if (nextState === comparedState) {
      return currentState;
    }
    this.epochFloorResetKeys.delete(keyValue);
    return nextState;
  }

  private endPendingRequest(key: LeaseKey, currentState: LeaseState, observedAt: string): boolean {
    this.pendingStates.delete(leaseStateKey(key));
    this.publish(key, createUnclaimedLeaseState(observedAt, currentState.epoch));
    return true;
  }

  public markConnectionLost(): void {
    const observedAt = this.now();
    this.currentOwnerId = null;
    for (const keyValue of this.states.keys()) {
      this.epochFloorResetKeys.add(keyValue);
    }
    for (const [keyValue, currentState] of this.states) {
      switch (currentState.kind) {
        case "claim-pending": {
          const previousState = this.pendingStates.get(keyValue)
            ?? createUnclaimedLeaseState(observedAt, currentState.epoch);
          this.pendingStates.delete(keyValue);
          const restoredState: LeaseState = previousState.kind === "yours"
            ? {
                ...previousState,
                kind: "lease-unknown",
                reason: "connection-lost",
                requestId: null,
                asOf: observedAt,
                resumePending: true,
              }
            : {
                ...previousState,
                requestId: null,
                asOf: observedAt,
              };
          const key = parseLeaseStateKey(keyValue);
          this.publish(key, restoredState);
          break;
        }
        case "yours":
        case "release-pending": {
          this.pendingStates.delete(keyValue);
          const key = parseLeaseStateKey(keyValue);
          this.publish(key, {
            ...currentState,
            kind: "lease-unknown",
            reason: "connection-lost",
            requestId: null,
            asOf: observedAt,
            resumePending: true,
          });
          break;
        }
      }
    }
  }

  public reset(): void {
    this.pendingStates.clear();
    this.epochFloorResetKeys.clear();
    this.beginRosterReplay();
    this.endResumeSettling();
    this.currentOwnerId = null;
    const resetKeys = Array.from(this.states.keys()).map(parseLeaseStateKey);
    for (const key of resetKeys) {
      this.publish(key, createUnclaimedLeaseState(this.now()));
    }
    this.states.clear();
  }

  private publish(key: LeaseKey, state: LeaseState): void {
    this.states.set(leaseStateKey(key), state);
    for (const listener of this.listeners) {
      listener(key, state);
    }
  }

  /** Both keys move in one call, so no subscriber renders the gap between them. */
  private applyTransfer(
    message: LeaseTransferredMessage,
    nodeId: string,
    observedAt: string,
  ): boolean {
    const destinationKey = { nodeId, sessionId: message.sessionId };
    const vacatedKey = "replacedOccurrenceId" in message
      ? occurrenceLeaseKey(nodeId, message.replacedOccurrenceId)
      : { nodeId, sessionId: message.replacedSessionId };
    const destinationKeyValue = leaseStateKey(destinationKey);
    if (message.epoch < this.get(destinationKey).epoch && !this.epochFloorResetKeys.has(destinationKeyValue)) {
      return false;
    }
    this.epochFloorResetKeys.delete(destinationKeyValue);

    const vacatedKeyValue = leaseStateKey(vacatedKey);
    const vacatedState = this.states.get(vacatedKeyValue);
    if (vacatedState !== undefined) {
      this.pendingStates.delete(vacatedKeyValue);
      this.publish(vacatedKey, {
        ...createUnclaimedLeaseState(observedAt, vacatedState.epoch),
        supersededBySessionId: message.sessionId,
      });
    }

    // A second move makes every pointer at the vacated session stale. Because a viewer follows
    // only one pointer, re-point them to the key that now holds the lease.
    if ("replacedSessionId" in message) {
      for (const [keyValue, staleState] of [...this.states]) {
        if (staleState.supersededBySessionId !== message.replacedSessionId) {
          continue;
        }
        this.publish(parseLeaseStateKey(keyValue), {
          ...staleState,
          supersededBySessionId: message.sessionId,
          asOf: observedAt,
        });
      }
    }

    this.pendingStates.delete(leaseStateKey(destinationKey));
    this.publish(destinationKey, {
      kind: message.ownerId === this.currentOwnerId ? "yours" : "held-by-someone-else",
      ownerId: message.ownerId,
      epoch: message.epoch,
      expiresAt: message.expiresAt,
      ...(message.expiresInMilliseconds === undefined
        ? {}
        : { expiresInMilliseconds: message.expiresInMilliseconds }),
      reason: null,
      requestId: null,
      asOf: observedAt,
    });
    return true;
  }
}

const OWNER_SIDE_KINDS: ReadonlySet<LeaseStateKind> = new Set([
  "yours",
  "claim-pending",
  "release-pending",
  "lease-unknown",
]);

function reduceGrantedState(
  currentState: LeaseState,
  message: LeaseGrantedMessage,
  context: LeaseStateReductionContext,
): LeaseState {
  if (
    message.epoch < currentState.epoch
    || (message.epoch === currentState.epoch
      && (message.ownerId !== currentState.ownerId || currentState.kind === "release-pending"))
  ) {
    return currentState;
  }

  const isYours = message.ownerId === context.currentOwnerId;
  return {
    kind: isYours ? "yours" : "held-by-someone-else",
    ownerId: message.ownerId,
    epoch: message.epoch,
    expiresAt: message.expiresAt,
    ...(message.expiresInMilliseconds === undefined
      ? {}
      : { expiresInMilliseconds: message.expiresInMilliseconds }),
    reason: null,
    requestId: null,
    asOf: context.observedAt,
  };
}

function reduceRejectedState(
  currentState: LeaseState,
  message: LeaseRejectedMessage,
  context: LeaseStateReductionContext,
): LeaseState {
  if (currentState.requestId !== message.requestId) {
    return currentState;
  }

  const rejectedEpoch = message.epoch ?? currentState.epoch;
  if (rejectedEpoch < currentState.epoch) {
    return currentState;
  }

  if (message.reason === "already-owned") {
    return {
      ...currentState,
      kind: "held-by-someone-else",
      ownerId: message.ownerId ?? currentState.ownerId,
      epoch: Math.max(currentState.epoch, rejectedEpoch),
      expiresAt: null,
      reason: null,
      requestId: null,
      asOf: context.observedAt,
    };
  }

  if (message.reason === "stale-owner") {
    return {
      ...currentState,
      kind: "stale-owner",
      ownerId: message.ownerId ?? currentState.ownerId,
      epoch: Math.max(currentState.epoch, rejectedEpoch),
      expiresAt: null,
      reason: "stale-owner",
      requestId: null,
      asOf: context.observedAt,
    };
  }

  return createUnclaimedLeaseState(context.observedAt, Math.max(currentState.epoch, rejectedEpoch));
}

function reduceReleasedState(
  currentState: LeaseState,
  message: LeaseReleasedMessage,
  context: LeaseStateReductionContext,
): LeaseState {
  if (message.epoch < currentState.epoch) {
    return currentState;
  }

  if (message.reason === "released") {
    return createUnclaimedLeaseState(context.observedAt, Math.max(currentState.epoch, message.epoch));
  }

  return {
    ...currentState,
    kind: "stale-owner",
    ownerId: currentState.ownerId,
    epoch: Math.max(currentState.epoch, message.epoch),
    expiresAt: null,
    reason: message.reason,
    requestId: null,
    asOf: context.observedAt,
  };
}

function parseLeaseStateKey(keyValue: string): LeaseKey {
  const separatorIndex = keyValue.indexOf("\u0000");
  if (separatorIndex === -1) {
    throw new Error("Lease state key is malformed");
  }

  return {
    nodeId: keyValue.slice(0, separatorIndex),
    sessionId: keyValue.slice(separatorIndex + 1),
    ...(keyValue.slice(separatorIndex + 1).startsWith(OCCURRENCE_LEASE_KEY_PREFIX)
      ? {
          occurrenceId: keyValue
            .slice(separatorIndex + 1)
            .slice(OCCURRENCE_LEASE_KEY_PREFIX.length),
        }
      : {}),
  };
}
