import type { ServerMessage } from "@cairn/contract";
import { machineRosterComplete } from "../../shared/fleet/derive.ts";
import type { FleetSnapshot } from "../../shared/fleet/model.ts";

export interface KeyboardSessionKey {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly occurrenceId?: string;
  /** The occurrence a session write was aimed at. */
  readonly targetOccurrenceId?: string;
}

interface PendingKeyboardRequest {
  readonly key: KeyboardSessionKey;
  readonly onDelivery: KeyboardDeliveryListener | undefined;
  readonly guardedStop: boolean;
  readonly isStop: boolean;
  cancelDeadline: () => void;
}

/** What a failed send of the operator's input shows. */
export const NOT_SENT_NOTICE = "Not sent";
export const STOP_UNCONFIRMED_NOTICE = "Stop unconfirmed";
/** The words for input refused because the connection is down. */
export const NOT_CONNECTED_NOTICE = "Keyboard disconnected";

export type KeyboardOutcome =
  | { readonly kind: "accepted"; readonly at: string; readonly notice?: string }
  | { readonly kind: "refused"; readonly at: string; readonly reason: string };

export type KeyboardDeliveryListener = (delivery: "sent" | "not-sent" | "unknown") => void;

type KeyboardStateListener = (key: KeyboardSessionKey) => void;
type KeyboardDeadlineScheduler = (delayMs: number, callback: () => void) => () => void;

const KEYBOARD_REQUEST_DEADLINE_MS = 30_000;

interface KeyboardStateStoreOptions {
  readonly now?: () => string;
  readonly onProtocolError?: (error: Error) => void;
  readonly requestDeadlineMs?: number;
  readonly scheduleDeadline?: KeyboardDeadlineScheduler;
}

function keyboardStateKey(key: KeyboardSessionKey): string {
  return `${key.nodeId}\u0000${key.sessionId}`;
}

function isUnrefableTimer(timer: unknown): timer is { unref(): void } {
  return typeof timer === "object"
    && timer !== null
    && "unref" in timer
    && typeof timer.unref === "function";
}

function scheduleKeyboardDeadline(delayMs: number, callback: () => void): () => void {
  const timeout = setTimeout(callback, delayMs);
  if (isUnrefableTimer(timeout)) {
    timeout.unref();
  }
  return () => clearTimeout(timeout);
}

export class KeyboardStateStore {
  private readonly refusals = new Map<string, string>();
  private readonly pendingCounts = new Map<string, number>();
  private readonly outcomes = new Map<string, KeyboardOutcome>();
  // Kept apart from refusals so a socket closing never erases the only sign typed input went nowhere.
  private readonly droppedInput = new Map<string, KeyboardOutcome & { readonly kind: "refused" }>();
  // The launch each "Stop unconfirmed" notice is about; the tag lives as long as the notice.
  private readonly unconfirmedStops = new Map<string, KeyboardSessionKey>();
  private readonly pendingRequests = new Map<string, PendingKeyboardRequest>();
  private readonly listeners = new Set<KeyboardStateListener>();
  private readonly expiryListeners = new Set<(requestId: string) => void>();
  private readonly onProtocolError: (error: Error) => void;
  private readonly requestDeadlineMs: number;
  private readonly scheduleDeadline: KeyboardDeadlineScheduler;
  private readonly now: () => string;

  public constructor(options: KeyboardStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.onProtocolError = options.onProtocolError ?? (() => undefined);
    this.requestDeadlineMs = options.requestDeadlineMs ?? KEYBOARD_REQUEST_DEADLINE_MS;
    if (!Number.isInteger(this.requestDeadlineMs) || this.requestDeadlineMs <= 0) {
      throw new RangeError("requestDeadlineMs must be a positive integer");
    }
    this.scheduleDeadline = options.scheduleDeadline ?? scheduleKeyboardDeadline;
  }

  public subscribe(listener: KeyboardStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(key: KeyboardSessionKey): string | null {
    const stateKey = keyboardStateKey(key);
    return this.droppedInput.get(stateKey)?.reason ?? this.refusals.get(stateKey) ?? null;
  }

  /** Called with each request whose deadline passed before any answer. */
  public onRequestExpired(listener: (requestId: string) => void): () => void {
    this.expiryListeners.add(listener);
    return () => {
      this.expiryListeners.delete(listener);
    };
  }

  public isPending(requestId: string): boolean {
    return this.pendingRequests.has(requestId);
  }

  public pendingCount(key: KeyboardSessionKey): number {
    return this.pendingCounts.get(keyboardStateKey(key)) ?? 0;
  }

  public lastOutcome(key: KeyboardSessionKey): KeyboardOutcome | null {
    const stateKey = keyboardStateKey(key);
    return this.droppedInput.get(stateKey) ?? this.outcomes.get(stateKey) ?? null;
  }

  /**
   * The operator's input that did not land. Neither a lease change nor connection cleanup removes
   * it; the operator typing to that agent again does.
   */
  public markInputDropped(key: KeyboardSessionKey, reason: string): void {
    // A later dropped press never replaces an unconfirmed Stop.
    if (this.droppedInput.get(keyboardStateKey(key))?.reason === STOP_UNCONFIRMED_NOTICE) return;
    this.unconfirmedStops.delete(keyboardStateKey(key));
    this.droppedInput.set(keyboardStateKey(key), { kind: "refused", at: this.now(), reason });
    this.publish(key);
  }

  public begin(requestId: string, key: KeyboardSessionKey, onDelivery?: KeyboardDeliveryListener, guardedStop = false, isStop = guardedStop): boolean {
    if (this.pendingRequests.has(requestId)) {
      this.onProtocolError(new Error(`Keyboard request ${requestId} was already tracked`));
      return false;
    }
    const pendingRequest: PendingKeyboardRequest = { key, onDelivery, guardedStop, isStop, cancelDeadline: () => undefined };
    this.pendingRequests.set(requestId, pendingRequest);
    this.changePendingCount(pendingRequest, 1);
    this.publish(key);
    try {
      const cancelDeadline = this.scheduleDeadline(this.requestDeadlineMs, () => {
        if (this.pendingRequests.get(requestId) !== pendingRequest) {
          return;
        }
        this.pendingRequests.delete(requestId);
        this.changePendingCount(pendingRequest, -1);
        if (guardedStop) {
          this.markStopUnconfirmed(key);
        } else if (onDelivery === undefined) {
          this.markRefused(key, `keyboard request deadline exceeded after ${String(this.requestDeadlineMs)}ms`);
        } else {
          onDelivery("unknown");
        }
        for (const listener of this.expiryListeners) {
          listener(requestId);
        }
      });
      if (this.pendingRequests.get(requestId) === pendingRequest) {
        pendingRequest.cancelDeadline = cancelDeadline;
      } else {
        cancelDeadline();
      }
    } catch (error: unknown) {
      this.pendingRequests.delete(requestId);
      this.changePendingCount(pendingRequest, -1);
      this.publish(key);
      this.onProtocolError(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
    return true;
  }

  public receive(message: ServerMessage): boolean {
    if (message.type === "keys.accepted") {
      const pendingRequest = this.pendingRequests.get(message.requestId);
      if (pendingRequest === undefined) {
        return false;
      }
      if (
        pendingRequest.key.nodeId !== message.nodeId
        || ("sessionId" in message
          ? pendingRequest.key.sessionId !== message.sessionId
          : pendingRequest.key.occurrenceId !== message.occurrenceId)
      ) {
        this.onProtocolError(new Error(`Keyboard acknowledgement ${message.requestId} did not match its request`));
        return false;
      }
      this.settlePendingRequest(message.requestId, pendingRequest);
      if (pendingRequest.onDelivery !== undefined) {
        pendingRequest.onDelivery("sent");
        return true;
      }
      this.outcomes.set(keyboardStateKey(pendingRequest.key), {
        kind: "accepted",
        at: this.now(),
        ...(pendingRequest.guardedStop && message.deliveryNote !== undefined ? { notice: message.deliveryNote } : {}),
      });
      this.publish(pendingRequest.key);
      return true;
    }

    if (message.type !== "error" || message.requestId === undefined) {
      return false;
    }
    return this.markRequestRefused(
      message.requestId,
      `${message.code}: ${message.message}`,
      message.code === "delivery-unconfirmed" ? "unknown" : "not-sent",
    );
  }

  public markRequestRefused(requestId: string, reason: string, delivery: "not-sent" | "unknown" = "not-sent"): boolean {
    const pendingRequest = this.pendingRequests.get(requestId);
    if (pendingRequest === undefined) {
      return false;
    }
    this.settlePendingRequest(requestId, pendingRequest);
    if (pendingRequest.guardedStop && delivery === "unknown") {
      this.markStopUnconfirmed(pendingRequest.key);
    } else if (pendingRequest.onDelivery === undefined) {
      this.markRefused(pendingRequest.key, reason);
    } else {
      pendingRequest.onDelivery(delivery);
    }
    return true;
  }

  public markStopsUnconfirmed(): void {
    for (const [requestId, request] of this.pendingRequests) {
      if (request.guardedStop) this.markRequestRefused(requestId, STOP_UNCONFIRMED_NOTICE, "unknown");
    }
  }

  /**
   * Forgets Stops aimed at a launch the machine's complete list no longer has, and returns their
   * request ids. A list that is not complete says nothing about which launches ended.
   */
  public forgetDepartedStops(snapshot: FleetSnapshot, nodeId: string): readonly string[] {
    if (!machineRosterComplete(snapshot, nodeId)) return [];
    const listed = new Set(snapshot.agents.filter((agent) => agent.machine === nodeId).map((agent) => agent.occurrenceId));
    const departed = (key: KeyboardSessionKey): boolean =>
      key.nodeId === nodeId && key.targetOccurrenceId !== undefined && !listed.has(key.targetOccurrenceId);
    const forgotten: string[] = [];
    for (const [requestId, request] of this.pendingRequests) {
      if (request.isStop && departed(request.key)) {
        this.settlePendingRequest(requestId, request);
        forgotten.push(requestId);
        this.publish(request.key);
      }
    }
    for (const [stateKey, key] of this.unconfirmedStops) {
      if (departed(key)) {
        this.unconfirmedStops.delete(stateKey);
        this.droppedInput.delete(stateKey);
        this.publish(key);
      }
    }
    return forgotten;
  }

  public markRefused(key: KeyboardSessionKey, reason: string): void {
    const stateKey = keyboardStateKey(key);
    if (!this.refusals.has(stateKey)) {
      this.refusals.set(stateKey, reason);
    }
    this.outcomes.set(stateKey, { kind: "refused", at: this.now(), reason });
    this.publish(key);
  }

  /** The operator typed to this agent again, so earlier refusals stop showing. Requests in flight stay tracked. */
  public clearRefusals(key: KeyboardSessionKey): void {
    const stateKey = keyboardStateKey(key);
    this.unconfirmedStops.delete(stateKey);
    const droppedChanged = this.droppedInput.delete(stateKey);
    const refusalChanged = this.refusals.delete(stateKey);
    const outcomeChanged = this.outcomes.get(stateKey)?.kind === "refused" && this.outcomes.delete(stateKey);
    if (droppedChanged || refusalChanged || outcomeChanged) {
      this.publish(key);
    }
  }

  public reset(): void {
    const resetStateKeys = new Set([...this.refusals.keys(), ...this.outcomes.keys(), ...this.pendingCounts.keys()]);
    const resetKeys = Array.from(resetStateKeys).map((stateKey) => {
      const [nodeId, sessionId] = stateKey.split("\u0000");
      return { nodeId: nodeId ?? "", sessionId: sessionId ?? "" };
    });
    this.refusals.clear();
    this.outcomes.clear();
    this.pendingCounts.clear();
    for (const pendingRequest of this.pendingRequests.values()) {
      pendingRequest.cancelDeadline();
      pendingRequest.onDelivery?.("unknown");
    }
    this.pendingRequests.clear();
    for (const key of resetKeys) {
      this.publish(key);
    }
  }

  private markStopUnconfirmed(key: KeyboardSessionKey): void {
    this.markInputDropped(key, STOP_UNCONFIRMED_NOTICE);
    if (key.targetOccurrenceId !== undefined) {
      this.unconfirmedStops.set(keyboardStateKey(key), key);
    }
  }

  private publish(key: KeyboardSessionKey): void {
    for (const listener of this.listeners) {
      listener(key);
    }
  }

  private settlePendingRequest(requestId: string, pendingRequest: PendingKeyboardRequest): void {
    if (this.pendingRequests.get(requestId) !== pendingRequest) {
      return;
    }
    this.pendingRequests.delete(requestId);
    this.changePendingCount(pendingRequest, -1);
    pendingRequest.cancelDeadline();
  }

  private changePendingCount(request: PendingKeyboardRequest, change: 1 | -1): void {
    if (request.onDelivery !== undefined) {
      return;
    }
    const stateKey = keyboardStateKey(request.key);
    const nextCount = (this.pendingCounts.get(stateKey) ?? 0) + change;
    if (nextCount === 0) {
      this.pendingCounts.delete(stateKey);
    } else {
      this.pendingCounts.set(stateKey, nextCount);
    }
  }
}
