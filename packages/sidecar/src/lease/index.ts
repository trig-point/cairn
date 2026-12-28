/**
 * Synchronous session lease transitions with epoch fencing. Listener calls are isolated;
 * exceptions are collected into an AggregateError after delivery. A microtask passes the error to
 * the configured reporter after the transition returns; the default reporter throws it. Sidecar
 * wiring installs a logging reporter; the throwing default protects library callers that do not
 * configure one.
 */
import {
  agentStateSchema,
  leaseGrantedSchema,
  leaseRejectedSchema,
  leaseReleasedSchema,
  leaseTransferredSchema,
  sessionKeysSchema,
  type AgentGoneMessage,
  type ErrorMessage,
  type AgentStateMessage,
  type LeaseGrantedMessage,
  type LeaseRejectedMessage,
  type LeaseReleasedMessage,
  type LeaseTransferredMessage,
} from "@cairn/contract";

export interface LeaseKey {
  readonly nodeId: string;
  readonly sessionId: string;
}

export type LeaseCaller = Readonly<{ sessionKey: LeaseKey; ownerId: string; epoch: number }>;

export const OCCURRENCE_LEASE_KEY_PREFIX = "occurrence/";

export function occurrenceLeaseKey(nodeId: string, occurrenceId: string): LeaseKey {
  return { nodeId, sessionId: `${OCCURRENCE_LEASE_KEY_PREFIX}${occurrenceId}` };
}

export function occurrenceIdFromLeaseKey(key: LeaseKey): string | undefined {
  return key.sessionId.startsWith(OCCURRENCE_LEASE_KEY_PREFIX)
    ? key.sessionId.slice(OCCURRENCE_LEASE_KEY_PREFIX.length)
    : undefined;
}

export type LeaseClock = () => number;
export type LeaseCancel = () => void;
export type LeaseScheduler = (delayMs: number, callback: () => void) => LeaseCancel;
export type LeaseListenerErrorReporter = (error: AggregateError) => void;

export interface LeaseRegistryOptions {
  readonly ttlMs: number;
  readonly clock?: LeaseClock;
  readonly schedule?: LeaseScheduler;
  readonly onListenerError?: LeaseListenerErrorReporter;
}

export type LeaseClaimResult = LeaseGrantedMessage | LeaseRejectedMessage;

/** Moves the agent's lease to the asking connection, or says why it cannot. */
export type LeaseTakeover = (key: LeaseKey) => Readonly<{ epoch: number }> | ErrorMessage;

/** The write at the epoch its takeover gave it; unchanged when the sender may not take over. */
export function afterTakeover<M extends Readonly<{ epoch: number }>>(message: M, key: LeaseKey,
  takeover: LeaseTakeover | undefined): M | ErrorMessage {
  const step = takeover?.(key);
  if (step === undefined) return message;
  return "code" in step ? step : { ...message, epoch: step.epoch };
}

/** takeover moves a lease another owner holds to the claimant; without it that claim is refused. */
export type LeaseClaimOptions = Readonly<{ takeover?: boolean; refresh?: boolean }>;
export type LeaseReleaseResult = LeaseReleasedMessage | LeaseRejectedMessage;

export type LeaseAuthorization =
  | { readonly ok: true; readonly ownerId: string; readonly epoch: number }
  | {
      readonly ok: false;
      readonly reason: "no-lease" | "stale-owner";
      readonly ownerId?: string;
      readonly epoch?: number;
    };

export type LeaseTransitionEvent =
  | {
      readonly key: LeaseKey;
      readonly kind: "granted";
      readonly ownerId: string;
      readonly epoch: number;
      readonly expiresAt: string;
      readonly wireMessage: LeaseGrantedMessage;
    }
  | {
      readonly key: LeaseKey;
      readonly kind: "released";
      readonly reason: "released" | "expired" | "disconnected";
      readonly ownerId: string;
      readonly epoch: number;
      readonly wireMessage: LeaseReleasedMessage;
    }
  | {
      readonly fromKey: LeaseKey;
      readonly toKey: LeaseKey;
      readonly kind: "transferred";
      readonly ownerId: string;
      readonly epoch: number;
      readonly expiresAt: string;
      readonly wireMessage: LeaseTransferredMessage;
    };

export type LeaseTransferResult =
  | {
      /** The holder came with the lease; "superseded" means the destination's own owner kept it. */
      readonly outcome: "carried" | "superseded";
      readonly ownerId: string;
      readonly epoch: number;
      readonly expiresAt: string;
      readonly wireMessage: LeaseTransferredMessage;
    }
  | { readonly outcome: "source-not-held"; readonly reason: "no-lease" | "stale-owner" };

export type LeaseEventListener = (event: LeaseTransitionEvent) => void;

export type HeldLease = Readonly<{
  key: LeaseKey;
  ownerId: string;
  epoch: number;
  wireMessage: LeaseGrantedMessage;
}>;

type OccurrenceFeedObservation = Readonly<{
  nodeId: string;
  message: AgentStateMessage | AgentGoneMessage;
}>;

/**
 * What the feed lists for one machine: every session and sessionless launch on its last completed
 * roster, or undefined when the machine has never completed one.
 */
export type LeaseRosterReader = (
  nodeId: string,
) => readonly Readonly<{ occurrenceId: string; sessionId: string | undefined }>[] | undefined;

type CarriedLease = Readonly<{
  key: LeaseKey;
  occurrenceId: string;
  /** Absent between a release and the next claim: the key is where input lives, held or not. */
  holder: Readonly<{ ownerId: string; epoch: number }> | undefined;
}>;

function replacedLeaseAddress(
  key: LeaseKey,
): Readonly<{ replacedOccurrenceId: string }> | Readonly<{ replacedSessionId: string }> {
  const occurrenceId = occurrenceIdFromLeaseKey(key);
  return occurrenceId === undefined
    ? { replacedSessionId: key.sessionId }
    : { replacedOccurrenceId: occurrenceId };
}

/**
 * Follows the input route of a launch occurrence: from the occurrence key onto the session key
 * when the session starts, and off whichever key holds it when the agent departs. The association
 * outlives any one lease on that key, so a session reclaimed after an expiry or a disconnect is
 * still released at departure rather than lingering until its TTL expires.
 *
 * A lease claimed straight onto a session has no association, so departure and every completed
 * roster also release any hold on a target the feed no longer lists (CAI-2220). The old hold is
 * never moved to a successor session.
 */
export class OccurrenceLeaseLifecycle {
  readonly #leases: LeaseRegistry;
  readonly #carriedLeases = new Map<string, CarriedLease>();
  readonly #removeLeaseListener: LeaseCancel;
  readonly #onOwnerRelease: (
    ownerId: string,
    nodeId: string,
    message: LeaseReleasedMessage,
  ) => void;
  readonly #rosterFor: LeaseRosterReader;

  public constructor(
    leases: LeaseRegistry,
    onOwnerRelease: (ownerId: string, nodeId: string, message: LeaseReleasedMessage) => void,
    rosterFor: LeaseRosterReader = () => undefined,
  ) {
    this.#leases = leases;
    this.#onOwnerRelease = onOwnerRelease;
    this.#rosterFor = rosterFor;
    this.#removeLeaseListener = leases.onLeaseEvent((event) => this.#trackLeaseEvent(event));
  }

  /**
   * Whether a claim or renewal on this key must be refused: the machine's last completed roster
   * lists no such target. A machine that has not yet completed a roster refuses nothing.
   */
  public refusesClaim(key: LeaseKey): boolean {
    const roster = this.#rosterFor(key.nodeId);
    return roster !== undefined && !rosterListsKey(roster, key);
  }

  /** Releases every hold on this machine that its completed roster no longer lists. */
  public reconcileRoster(nodeId: string): void {
    const roster = this.#rosterFor(nodeId);
    if (roster === undefined) {
      return;
    }
    for (const heldLease of this.#leases.heldLeases()) {
      if (heldLease.key.nodeId !== nodeId || rosterListsKey(roster, heldLease.key)) {
        continue;
      }
      const occurrenceId = occurrenceIdFromLeaseKey(heldLease.key)
        ?? this.#carriedOccurrenceId(heldLease.key);
      this.#releaseHolder(
        heldLease.key,
        heldLease.ownerId,
        heldLease.epoch,
        occurrenceId === undefined
          ? `session-ended-${heldLease.key.sessionId}`
          : `occurrence-ended-${occurrenceId}`,
      );
    }
  }

  public observe(observation: OccurrenceFeedObservation): void {
    if (observation.message.type === "agent.state") {
      if (observation.message.sessionId === null) {
        return;
      }
      this.#moveToSession(
        observation.nodeId,
        observation.message.occurrenceId,
        observation.message.sessionId,
      );
      return;
    }
    this.#release(observation.nodeId, observation.message.occurrenceId);
    this.#releaseDeparted(observation.nodeId, observation.message);
  }

  public close(): void {
    this.#removeLeaseListener();
    this.#carriedLeases.clear();
  }

  #trackLeaseEvent(event: LeaseTransitionEvent): void {
    if (event.kind === "transferred") {
      this.#updateCarriedLease(event.fromKey, (carried) => ({
        ...carried,
        key: event.toKey,
        holder: { ownerId: event.ownerId, epoch: event.epoch },
      }));
      return;
    }
    if (event.kind === "released") {
      // The key keeps its occurrence. Whoever claims it next must be released on departure.
      this.#updateCarriedLease(event.key, (carried) => ({ ...carried, holder: undefined }));
      return;
    }
    const occurrenceId = occurrenceIdFromLeaseKey(event.key);
    if (occurrenceId !== undefined) {
      this.#carriedLeases.set(this.#occurrenceKeyValue(event.key.nodeId, occurrenceId), {
        key: event.key,
        occurrenceId,
        holder: { ownerId: event.ownerId, epoch: event.epoch },
      });
      return;
    }
    this.#updateCarriedLease(event.key, (carried) => ({
      ...carried,
      holder: { ownerId: event.ownerId, epoch: event.epoch },
    }));
  }

  #updateCarriedLease(
    key: LeaseKey,
    nextCarriedLease: (carried: CarriedLease) => CarriedLease,
  ): void {
    const keyValue = this.#keyValue(key);
    for (const [occurrenceKeyValue, carried] of this.#carriedLeases) {
      if (this.#keyValue(carried.key) !== keyValue) {
        continue;
      }
      this.#carriedLeases.set(occurrenceKeyValue, nextCarriedLease(carried));
    }
  }

  #moveToSession(nodeId: string, occurrenceId: string, sessionId: string): void {
    const occurrenceKeyValue = this.#occurrenceKeyValue(nodeId, occurrenceId);
    const carried = this.#carriedLeases.get(occurrenceKeyValue);
    if (carried === undefined || carried.key.sessionId === sessionId) {
      return;
    }
    const sessionKey: LeaseKey = { nodeId, sessionId };
    if (carried.holder === undefined) {
      this.#carriedLeases.set(occurrenceKeyValue, { ...carried, key: sessionKey });
      return;
    }
    const result = this.#leases.transfer(
      carried.key,
      sessionKey,
      carried.holder.ownerId,
      carried.holder.epoch,
    );
    if (result.outcome !== "source-not-held") {
      return;
    }
    // The registry disagrees about who holds the source, so follow the route without a holder
    // and let the next claim on the session key determine who to release at departure.
    this.#carriedLeases.set(occurrenceKeyValue, { key: sessionKey, occurrenceId, holder: undefined });
  }

  #release(nodeId: string, occurrenceId: string): void {
    const occurrenceKeyValue = this.#occurrenceKeyValue(nodeId, occurrenceId);
    const carried = this.#carriedLeases.get(occurrenceKeyValue);
    if (carried === undefined) {
      return;
    }
    this.#carriedLeases.delete(occurrenceKeyValue);
    if (carried.holder === undefined) {
      return;
    }
    this.#releaseHolder(
      carried.key,
      carried.holder.ownerId,
      carried.holder.epoch,
      `occurrence-ended-${carried.occurrenceId}`,
    );
  }

  // Covers what the association cannot see: a session claimed directly, never through its launch.
  #releaseDeparted(nodeId: string, departure: AgentGoneMessage): void {
    const departedKeys: LeaseKey[] = [occurrenceLeaseKey(nodeId, departure.occurrenceId)];
    const roster = this.#rosterFor(nodeId);
    const sessionStillListed = roster?.some((target) => (
      target.sessionId === departure.sessionId && target.occurrenceId !== departure.occurrenceId
    )) === true;
    if (departure.sessionId !== null && !sessionStillListed) {
      departedKeys.push({ nodeId, sessionId: departure.sessionId });
    }
    const departedKeyValues = new Set(departedKeys.map((key) => this.#keyValue(key)));
    for (const heldLease of this.#leases.heldLeases()) {
      if (departedKeyValues.has(this.#keyValue(heldLease.key))) {
        this.#releaseHolder(
          heldLease.key,
          heldLease.ownerId,
          heldLease.epoch,
          `occurrence-ended-${departure.occurrenceId}`,
        );
      }
    }
  }

  // The owner is told directly because the registry's broadcast skips the owner of a release.
  #releaseHolder(key: LeaseKey, ownerId: string, epoch: number, requestId: string): void {
    const result = this.#leases.release(key, ownerId, epoch, requestId);
    if (result.type !== "lease.released") {
      return;
    }
    this.#onOwnerRelease(ownerId, key.nodeId, this.#releaseMessage(key, result));
  }

  #carriedOccurrenceId(key: LeaseKey): string | undefined {
    const keyValue = this.#keyValue(key);
    for (const carried of this.#carriedLeases.values()) {
      if (this.#keyValue(carried.key) === keyValue) {
        return carried.occurrenceId;
      }
    }
    return undefined;
  }

  #keyValue(key: LeaseKey): string {
    return `${key.nodeId}\u0000${key.sessionId}`;
  }

  #occurrenceKeyValue(nodeId: string, occurrenceId: string): string {
    return this.#keyValue(occurrenceLeaseKey(nodeId, occurrenceId));
  }

  #releaseMessage(
    key: LeaseKey,
    result: LeaseReleasedMessage,
  ): LeaseReleasedMessage {
    const occurrenceId = occurrenceIdFromLeaseKey(key);
    if (occurrenceId === undefined || !("sessionId" in result)) {
      return result;
    }
    const { sessionId: ignoredSessionId, ...messageWithoutSession } = result;
    void ignoredSessionId;
    return leaseReleasedSchema.parse({ ...messageWithoutSession, occurrenceId });
  }
}

function rosterListsKey(
  roster: NonNullable<ReturnType<LeaseRosterReader>>,
  key: LeaseKey,
): boolean {
  const occurrenceId = occurrenceIdFromLeaseKey(key);
  return occurrenceId === undefined
    ? roster.some((target) => target.sessionId === key.sessionId)
    : roster.some((target) => target.occurrenceId === occurrenceId);
}

export class LeaseListenerReentrancyError extends Error {
  public constructor() {
    super("lease transitions cannot run from a lease event listener");
    this.name = "LeaseListenerReentrancyError";
  }
}

interface LeaseRecord {
  epoch: number;
  ownerId: string | undefined;
  generation: number;
  expiresAt: string | undefined;
  cancelExpiry: LeaseCancel | undefined;
}

interface PreparedRelease {
  readonly leaseRecord: LeaseRecord;
  readonly wireMessage: LeaseReleasedMessage;
  readonly event: LeaseTransitionEvent;
}

function scheduleTimeout(delayMs: number, callback: () => void): LeaseCancel {
  const timeoutHandle = setTimeout(callback, delayMs);
  return () => clearTimeout(timeoutHandle);
}

function throwListenerError(error: AggregateError): void {
  throw error;
}

/**
 * Names the replayed grants a subscription opens with. It is deliberately not a client request id:
 * no client asked for these, and a reused client id would settle a reply the client is waiting on.
 */
export const HELD_LEASE_REPLAY_REQUEST_ID = "lease-replay";

export class LeaseRegistry {
  readonly #ttlMs: number;
  readonly #clock: LeaseClock;
  readonly #schedule: LeaseScheduler;
  readonly #onListenerError: LeaseListenerErrorReporter;
  readonly #recordsByNode = new Map<string, Map<string, LeaseRecord>>();
  readonly #listeners = new Set<LeaseEventListener>();
  #isEmitting = false;

  public constructor(options: LeaseRegistryOptions) {
    if (!Number.isSafeInteger(options.ttlMs) || options.ttlMs <= 0) {
      throw new RangeError("ttlMs must be a positive integer");
    }
    this.#ttlMs = options.ttlMs;
    this.#clock = options.clock ?? Date.now;
    this.#schedule = options.schedule ?? scheduleTimeout;
    this.#onListenerError = options.onListenerError ?? throwListenerError;
  }

  public onLeaseEvent(listener: LeaseEventListener): LeaseCancel {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  public claim(
    key: LeaseKey,
    ownerId: string,
    requestId: string,
    options: LeaseClaimOptions = {},
  ): LeaseClaimResult {
    this.#assertNotEmitting();
    this.#validateKeyAndOwner(key, ownerId);
    const leaseRecord = this.#findLiveRecord(key);
    if (leaseRecord !== undefined && leaseRecord.ownerId !== undefined) {
      if (leaseRecord.ownerId !== ownerId && options.takeover === true) {
        return this.#grantNextEpoch(key, leaseRecord, ownerId, requestId);
      }
      if (leaseRecord.ownerId === ownerId) {
        if (options.refresh !== false) return this.#refreshGrant(key, leaseRecord, ownerId, requestId);
        return leaseGrantedSchema.parse({
          type: "lease.granted", requestId, sessionId: key.sessionId, ownerId, epoch: leaseRecord.epoch,
          expiresAt: leaseRecord.expiresAt,
          expiresInMilliseconds: Math.max(1, Date.parse(leaseRecord.expiresAt!) - this.#clock()),
        });
      }
      return leaseRejectedSchema.parse({
        type: "lease.rejected",
        requestId,
        sessionId: key.sessionId,
        reason: "already-owned",
        ownerId: leaseRecord.ownerId,
        epoch: leaseRecord.epoch,
      });
    }

    return this.#grantNextEpoch(key, leaseRecord, ownerId, requestId);
  }

  /**
   * Every new holder gets the next epoch, a takeover included: that advance is what refuses the
   * previous holder's in-flight input as stale.
   */
  #grantNextEpoch(
    key: LeaseKey,
    leaseRecord: LeaseRecord | undefined,
    ownerId: string,
    requestId: string,
  ): LeaseGrantedMessage {
    const nextEpoch = (leaseRecord?.epoch ?? 0) + 1;
    const expiresAt = new Date(this.#clock() + this.#ttlMs).toISOString();
    const wireMessage = leaseGrantedSchema.parse({
      type: "lease.granted",
      requestId,
      sessionId: key.sessionId,
      ownerId,
      epoch: nextEpoch,
      expiresAt,
      expiresInMilliseconds: this.#ttlMs,
    });
    const claimedRecord = leaseRecord ?? this.#recordFor(key);
    claimedRecord.epoch = nextEpoch;
    claimedRecord.ownerId = ownerId;
    this.#armExpiry(key, claimedRecord, ownerId, expiresAt);
    this.#emit([{
      key: { ...key },
      kind: "granted",
      ownerId,
      epoch: nextEpoch,
      expiresAt,
      wireMessage,
    }]);
    return wireMessage;
  }

  public renew(key: LeaseKey, ownerId: string, epoch: number, requestId: string): LeaseClaimResult {
    this.#assertNotEmitting();
    this.#validateKeyAndOwner(key, ownerId);
    const record = this.#findLiveRecord(key);
    const authorization = this.#checkAuthorization(record, ownerId, epoch);
    return authorization.ok
      ? this.#refreshGrant(key, record!, ownerId, requestId)
      : this.#rejectLease(key, requestId, authorization);
  }

  #refreshGrant(key: LeaseKey, record: LeaseRecord, ownerId: string, requestId: string): LeaseGrantedMessage {
    const expiresAt = this.#armExpiry(key, record, ownerId);
    const wireMessage = leaseGrantedSchema.parse({
      type: "lease.granted", requestId, sessionId: key.sessionId, ownerId, epoch: record.epoch,
      expiresAt, expiresInMilliseconds: this.#ttlMs,
    });
    this.#emit([{ key: { ...key }, kind: "granted", ownerId, epoch: record.epoch, expiresAt, wireMessage }]);
    return wireMessage;
  }

  #rejectLease(key: LeaseKey, requestId: string, authorization: Extract<LeaseAuthorization, { ok: false }>): LeaseRejectedMessage {
    return leaseRejectedSchema.parse({
      type: "lease.rejected", requestId, sessionId: key.sessionId, reason: authorization.reason,
      ...(authorization.ownerId === undefined ? {} : { ownerId: authorization.ownerId }),
      ...(authorization.epoch === undefined ? {} : { epoch: authorization.epoch }),
    });
  }

  public release(
    key: LeaseKey,
    ownerId: string,
    epoch: number,
    requestId: string,
  ): LeaseReleaseResult {
    this.#assertNotEmitting();
    this.#validateKeyAndOwner(key, ownerId);
    const leaseRecord = this.#findLiveRecord(key);
    const authorization = this.#checkAuthorization(leaseRecord, ownerId, epoch);
    if (!authorization.ok) return this.#rejectLease(key, requestId, authorization);
    const preparedRelease = this.#prepareRelease(
      key,
      leaseRecord!,
      ownerId,
      "released",
      requestId,
    );
    this.#commitRelease(preparedRelease.leaseRecord);
    this.#emit([preparedRelease.event]);
    return preparedRelease.wireMessage;
  }

  /**
   * Moves the input route from one key onto a session key in one transition, so nobody watching
   * sees the source released while the destination is still unowned. The holder comes along when
   * the destination is free or already theirs; when another owner holds it, the source is released
   * and the transition names that owner instead, because the route moved either way.
   */
  public transfer(
    fromKey: LeaseKey,
    toKey: LeaseKey,
    ownerId: string,
    epoch: number,
  ): LeaseTransferResult {
    this.#assertNotEmitting();
    this.#validateKeyAndOwner(fromKey, ownerId);
    this.#validateKeyAndOwner(toKey, ownerId);
    if (occurrenceIdFromLeaseKey(toKey) !== undefined) {
      throw new Error("A lease transfer destination must be a session key");
    }
    if (fromKey.nodeId === toKey.nodeId && fromKey.sessionId === toKey.sessionId) {
      throw new Error("A lease transfer needs two different keys");
    }
    const sourceRecord = this.#findLiveRecord(fromKey);
    const authorization = this.#checkAuthorization(sourceRecord, ownerId, epoch);
    if (!authorization.ok) {
      return { outcome: "source-not-held", reason: authorization.reason };
    }
    const destinationRecord = this.#findLiveRecord(toKey);
    const destinationOwnerId = destinationRecord?.ownerId;
    const keepsDestinationOwner = destinationOwnerId !== undefined && destinationOwnerId !== ownerId;
    if (keepsDestinationOwner && destinationRecord?.expiresAt === undefined) {
      throw new Error("A held lease has no expiry to report");
    }
    const outcome = keepsDestinationOwner ? "superseded" : "carried";
    const nextOwnerId = keepsDestinationOwner ? destinationOwnerId : ownerId;
    const nextEpoch = destinationOwnerId === undefined
      ? (destinationRecord?.epoch ?? 0) + 1
      : destinationRecord!.epoch;
    const expiresAt = keepsDestinationOwner
      ? destinationRecord!.expiresAt!
      : new Date(this.#clock() + this.#ttlMs).toISOString();
    const wireMessage = leaseTransferredSchema.parse({
      type: "lease.transferred",
      sessionId: toKey.sessionId,
      ...replacedLeaseAddress(fromKey),
      ownerId: nextOwnerId,
      epoch: nextEpoch,
      expiresAt,
      expiresInMilliseconds: this.#ttlMs,
    });
    this.#commitRelease(sourceRecord!);
    if (!keepsDestinationOwner) {
      const claimedRecord = destinationRecord ?? this.#recordFor(toKey);
      claimedRecord.epoch = nextEpoch;
      claimedRecord.ownerId = ownerId;
      this.#armExpiry(toKey, claimedRecord, ownerId, expiresAt);
    }
    this.#emit([{
      fromKey: { ...fromKey },
      toKey: { ...toKey },
      kind: "transferred",
      ownerId: nextOwnerId,
      epoch: nextEpoch,
      expiresAt,
      wireMessage,
    }]);
    return { outcome, ownerId: nextOwnerId, epoch: nextEpoch, expiresAt, wireMessage };
  }

  /**
   * The gate every lease-fenced mutation passes, whatever it mutates. Input and kill differ in
   * what they do afterwards, never in who is allowed to do it, so they share one epoch check and
   * one expiry refresh rather than each growing a method the other has to be kept in step with.
   */
  public authorizeSessionMutation(
    key: LeaseKey,
    ownerId: string,
    epoch: number,
  ): LeaseAuthorization {
    return this.#authorizeAndRefresh(key, ownerId, epoch);
  }

  public authorizeInput(key: LeaseKey, ownerId: string, epoch: number): LeaseAuthorization {
    return this.authorizeSessionMutation(key, ownerId, epoch);
  }

  public touch(key: LeaseKey, ownerId: string, epoch: number): LeaseAuthorization {
    return this.#authorizeAndRefresh(key, ownerId, epoch);
  }

  #authorizeAndRefresh(
    key: LeaseKey,
    ownerId: string,
    epoch: number,
  ): LeaseAuthorization {
    this.#assertNotEmitting();
    this.#validateKeyAndOwner(key, ownerId);
    const leaseRecord = this.#findLiveRecord(key);
    const authorization = this.#checkAuthorization(leaseRecord, ownerId, epoch);
    if (authorization.ok) {
      this.#armExpiry(key, leaseRecord!, ownerId);
    }
    return authorization;
  }

  /**
   * Every lease somebody currently holds, as the grant frame that states it. A client that
   * connects after a grant was broadcast has no other way to learn who holds what.
   */
  public heldLeases(): readonly HeldLease[] {
    const held: HeldLease[] = [];
    const now = this.#clock();
    for (const [nodeId, recordsBySession] of this.#recordsByNode) {
      for (const [sessionId, leaseRecord] of recordsBySession) {
        if (leaseRecord.ownerId === undefined || leaseRecord.expiresAt === undefined
          || Date.parse(leaseRecord.expiresAt) <= now) {
          continue;
        }
        held.push({
          key: { nodeId, sessionId },
          ownerId: leaseRecord.ownerId,
          epoch: leaseRecord.epoch,
          wireMessage: leaseGrantedSchema.parse({
            type: "lease.granted",
            requestId: HELD_LEASE_REPLAY_REQUEST_ID,
            sessionId,
            ownerId: leaseRecord.ownerId,
            epoch: leaseRecord.epoch,
            expiresAt: leaseRecord.expiresAt,
            // Replay gives the keepalive the remaining lifetime so it renews before expiry.
            expiresInMilliseconds: Date.parse(leaseRecord.expiresAt) - now,
          }),
        });
      }
    }
    return held;
  }

  public disconnect(ownerId: string): LeaseReleasedMessage[] {
    this.#assertNotEmitting();
    agentStateSchema.shape.agentId.parse(ownerId);
    const preparedReleases: PreparedRelease[] = [];
    for (const [nodeId, recordsBySession] of this.#recordsByNode) {
      for (const [sessionId, leaseRecord] of recordsBySession) {
        if (leaseRecord.ownerId === ownerId) {
          preparedReleases.push(
            this.#prepareRelease(
              { nodeId, sessionId },
              leaseRecord,
              ownerId,
              "disconnected",
            ),
          );
        }
      }
    }
    for (const preparedRelease of preparedReleases) {
      this.#commitRelease(preparedRelease.leaseRecord);
    }
    this.#emit(preparedReleases.map((preparedRelease) => preparedRelease.event));
    return preparedReleases.map((preparedRelease) => preparedRelease.wireMessage);
  }

  #recordFor(key: LeaseKey): LeaseRecord {
    let recordsBySession = this.#recordsByNode.get(key.nodeId);
    if (recordsBySession === undefined) {
      recordsBySession = new Map<string, LeaseRecord>();
      this.#recordsByNode.set(key.nodeId, recordsBySession);
    }
    let leaseRecord = recordsBySession.get(key.sessionId);
    if (leaseRecord === undefined) {
      leaseRecord = {
        epoch: 0,
        ownerId: undefined,
        generation: 0,
        expiresAt: undefined,
        cancelExpiry: undefined,
      };
      recordsBySession.set(key.sessionId, leaseRecord);
    }
    return leaseRecord;
  }

  #findRecord(key: LeaseKey): LeaseRecord | undefined {
    return this.#recordsByNode.get(key.nodeId)?.get(key.sessionId);
  }

  #findLiveRecord(key: LeaseKey): LeaseRecord | undefined {
    const record = this.#findRecord(key);
    if (record?.ownerId !== undefined && record.expiresAt !== undefined && Date.parse(record.expiresAt) <= this.#clock()) {
      this.#expire(key, record, record.ownerId);
    }
    return record;
  }

  #expire(key: LeaseKey, record: LeaseRecord, ownerId: string): void {
    const preparedRelease = this.#prepareRelease(key, record, ownerId, "expired");
    this.#commitRelease(record);
    this.#emit([preparedRelease.event]);
  }

  #checkAuthorization(
    leaseRecord: LeaseRecord | undefined,
    ownerId: string,
    epoch: number,
  ): LeaseAuthorization {
    if (leaseRecord?.ownerId === undefined) {
      return { ok: false, reason: "no-lease" };
    }
    if (epoch !== leaseRecord.epoch) {
      return {
        ok: false,
        reason: "stale-owner",
        ownerId: leaseRecord.ownerId,
        epoch: leaseRecord.epoch,
      };
    }
    if (ownerId !== leaseRecord.ownerId) {
      return {
        ok: false,
        reason: "no-lease",
        ownerId: leaseRecord.ownerId,
        epoch: leaseRecord.epoch,
      };
    }
    return { ok: true, ownerId, epoch };
  }

  #validateKeyAndOwner(key: LeaseKey, ownerId: string): void {
    sessionKeysSchema.shape.nodeId.parse(key.nodeId);
    sessionKeysSchema.shape.sessionId.parse(key.sessionId);
    agentStateSchema.shape.agentId.parse(ownerId);
  }

  #assertNotEmitting(): void {
    if (this.#isEmitting) {
      throw new LeaseListenerReentrancyError();
    }
  }

  #armExpiry(
    key: LeaseKey,
    leaseRecord: LeaseRecord,
    ownerId: string,
    expiresAt = new Date(this.#clock() + this.#ttlMs).toISOString(),
  ): string {
    leaseRecord.cancelExpiry?.();
    leaseRecord.generation += 1;
    const capturedEpoch = leaseRecord.epoch;
    const capturedGeneration = leaseRecord.generation;
    leaseRecord.expiresAt = expiresAt;
    leaseRecord.cancelExpiry = this.#schedule(this.#ttlMs, () => {
      const currentRecord = this.#findRecord(key);
      if (
        currentRecord === undefined ||
        currentRecord.epoch !== capturedEpoch ||
        currentRecord.generation !== capturedGeneration ||
        currentRecord.ownerId !== ownerId
      ) {
        return;
      }
      this.#expire(key, currentRecord, ownerId);
    });
    return expiresAt;
  }

  #prepareRelease(
    key: LeaseKey,
    leaseRecord: LeaseRecord,
    ownerId: string,
    reason: "released" | "expired" | "disconnected",
    requestId?: string,
  ): PreparedRelease {
    const wireMessage = leaseReleasedSchema.parse({
      type: "lease.released",
      ...(requestId === undefined ? {} : { requestId }),
      sessionId: key.sessionId,
      epoch: leaseRecord.epoch,
      reason,
    });
    return {
      leaseRecord,
      wireMessage,
      event: {
        key: { ...key },
        kind: "released",
        reason,
        ownerId,
        epoch: leaseRecord.epoch,
        wireMessage,
      },
    };
  }

  #commitRelease(leaseRecord: LeaseRecord): void {
    leaseRecord.cancelExpiry?.();
    leaseRecord.cancelExpiry = undefined;
    leaseRecord.generation += 1;
    leaseRecord.ownerId = undefined;
    leaseRecord.expiresAt = undefined;
  }

  #emit(events: readonly LeaseTransitionEvent[]): void {
    const listenerErrors: unknown[] = [];
    const listeners = [...this.#listeners];
    this.#isEmitting = true;
    try {
      for (const event of events) {
        for (const listener of listeners) {
          try {
            listener(event);
          } catch (error) {
            listenerErrors.push(error);
          }
        }
      }
    } finally {
      this.#isEmitting = false;
    }
    if (listenerErrors.length > 0) {
      const listenerError = new AggregateError(listenerErrors, "lease event listeners failed");
      queueMicrotask(() => this.#onListenerError(listenerError));
    }
  }
}
