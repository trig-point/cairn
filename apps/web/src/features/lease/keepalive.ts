import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from "react";

import {
  LeaseStateStore,
  type LeaseKey,
} from "./state.ts";
import { useLeaseTransport } from "./queries/useLeaseState.ts";

export type LeaseKeepaliveCancel = () => void;
export type LeaseKeepaliveScheduler = (
  delayMs: number,
  callback: () => void,
) => LeaseKeepaliveCancel;

export interface LeaseKeepaliveControllerOptions {
  readonly key: LeaseKey;
  readonly store: LeaseStateStore;
  readonly renewLease: (key: LeaseKey, epoch: number) => boolean;
  readonly now?: () => number;
  readonly schedule?: LeaseKeepaliveScheduler;
  readonly onError?: (error: Error) => void;
  /** No renewal goes out this long after the controller was made. */
  readonly holdForMs?: number | undefined;
}

function scheduleKeepalive(delayMs: number, callback: () => void): LeaseKeepaliveCancel {
  const timeoutHandle = setTimeout(callback, delayMs);
  return () => clearTimeout(timeoutHandle);
}

export interface LeaseKeepaliveRuntime {
  readonly now: () => number;
  readonly schedule: LeaseKeepaliveScheduler;
}

const defaultKeepaliveRuntime: LeaseKeepaliveRuntime = {
  now: Date.now,
  schedule: scheduleKeepalive,
};

const keepaliveRuntimeContext = createContext<LeaseKeepaliveRuntime>(defaultKeepaliveRuntime);

export function LeaseKeepaliveRuntimeProvider({
  value,
  children,
}: {
  readonly value: LeaseKeepaliveRuntime | undefined;
  readonly children: ReactNode;
}): React.JSX.Element {
  return createElement(
    keepaliveRuntimeContext.Provider,
    { value: value ?? defaultKeepaliveRuntime },
    children,
  );
}

const MINIMUM_KEEPALIVE_DELAY_MS = 1_000;

function delayFromLifetime(lifetimeMs: number): number {
  return Math.min(
    lifetimeMs,
    Math.max(MINIMUM_KEEPALIVE_DELAY_MS, Math.floor(lifetimeMs / 3)),
  );
}

export class LeaseKeepaliveController {
  readonly #key: LeaseKey;
  readonly #store: LeaseStateStore;
  readonly #renewLease: (key: LeaseKey, epoch: number) => boolean;
  readonly #now: () => number;
  readonly #schedule: LeaseKeepaliveScheduler;
  readonly #onError: (error: Error) => void;
  readonly #holdEndsAt: number;
  #cancelScheduled: LeaseKeepaliveCancel | undefined;
  #unsubscribe: LeaseKeepaliveCancel | undefined;

  public constructor(options: LeaseKeepaliveControllerOptions) {
    this.#key = options.key;
    this.#store = options.store;
    this.#renewLease = options.renewLease;
    this.#now = options.now ?? Date.now;
    this.#schedule = options.schedule ?? scheduleKeepalive;
    this.#onError = options.onError ?? console.error;
    this.#holdEndsAt = options.holdForMs === undefined ? Infinity : this.#now() + options.holdForMs;
  }

  public start(): void {
    if (this.#unsubscribe !== undefined) {
      return;
    }
    this.#unsubscribe = this.#store.subscribe((changedKey) => {
      if (changedKey.nodeId === this.#key.nodeId && changedKey.sessionId === this.#key.sessionId) {
        this.#reschedule();
      }
    });
    this.#reschedule();
  }

  /**
   * Replaces a renewal timer that a hidden page may have throttled with one set from elapsed time,
   * already due if the page was away for the lifetime of the lease.
   */
  public resume(): void {
    if (this.#unsubscribe === undefined) {
      this.start();
      return;
    }
    this.#reschedule();
  }

  public stop(): void {
    this.#cancelRenewal();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  #cancelRenewal(): void {
    this.#cancelScheduled?.();
    this.#cancelScheduled = undefined;
  }

  #reschedule(): void {
    this.#cancelRenewal();
    const state = this.#store.get(this.#key);
    if (state.kind !== "yours" || state.expiresAt === null || state.requestId !== null) {
      return;
    }
    const nowMs = this.#now();
    const observedAt = state.asOf === null ? nowMs : Date.parse(state.asOf);
    const observedAtMs = Number.isFinite(observedAt) ? observedAt : nowMs;
    let lifetimeMs = state.expiresInMilliseconds;
    if (lifetimeMs === undefined) {
      const expiresAtMs = Date.parse(state.expiresAt);
      if (!Number.isFinite(expiresAtMs)) {
        this.#onError(new Error(`Lease expiry is not a timestamp: ${state.expiresAt}`));
        return;
      }
      lifetimeMs = expiresAtMs - observedAtMs;
    }
    const elapsedMs = Math.max(0, nowMs - observedAtMs);
    const delayMs = lifetimeMs > 0
      ? Math.max(0, delayFromLifetime(lifetimeMs) - elapsedMs)
      : MINIMUM_KEEPALIVE_DELAY_MS;
    this.#cancelScheduled = this.#schedule(delayMs, () => {
      this.#cancelScheduled = undefined;
      if (this.#now() < this.#holdEndsAt) this.#renewLease(this.#key, state.epoch);
    });
  }
}

export function useLeaseKeepalive(key: LeaseKey | null, renewWhenHidden = false, holdForMs?: number): void {
  const { store, renewLease } = useLeaseTransport();
  const runtime = useContext(keepaliveRuntimeContext);
  const nodeId = key?.nodeId;
  const sessionId = key?.sessionId;
  const occurrenceId = key?.occurrenceId;
  const agentId = key?.agentId;

  useEffect(() => {
    if (renewLease === undefined || nodeId === undefined || sessionId === undefined) {
      return;
    }
    const controller = new LeaseKeepaliveController({
      key: {
        nodeId,
        sessionId,
        ...(occurrenceId === undefined ? {} : { occurrenceId }),
        ...(agentId === undefined ? {} : { agentId }),
      },
      store,
      now: runtime.now,
      schedule: runtime.schedule,
      renewLease,
      holdForMs,
    });
    const updateVisibility = (): void => {
      if (document.visibilityState === "visible") {
        controller.resume();
      } else if (renewWhenHidden) {
        controller.start();
      } else {
        controller.stop();
      }
    };
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => {
      document.removeEventListener("visibilitychange", updateVisibility);
      controller.stop();
    };
  }, [
    agentId,
    holdForMs,
    renewLease,
    renewWhenHidden,
    nodeId,
    occurrenceId,
    runtime,
    sessionId,
    store,
  ]);
}

/**
 * Gives a lease back when the page that held it is left for good. A refresh unloads without unmounting,
 * and a key that is only missing for a moment is still the page's own. `keep` is asked at release time.
 */
export function useLeaseReleaseOnLeave(key: LeaseKey | null, keep: () => boolean): void {
  const { store, releaseLease } = useLeaseTransport();
  const held = useRef<Readonly<{ key: LeaseKey; keep: () => boolean }> | null>(null);
  const release = useRef<() => void>(() => undefined);
  release.current = () => {
    if (held.current === null || held.current.keep()) return;
    const state = store.get(held.current.key);
    if (state.kind === "yours") releaseLease(held.current.key, state.epoch);
  };
  const { nodeId, sessionId, occurrenceId, agentId } = key ?? {};
  useEffect(() => {
    if (nodeId === undefined || sessionId === undefined) return;
    if (held.current !== null && (held.current.key.nodeId !== nodeId || held.current.key.sessionId !== sessionId)) release.current();
    held.current = {
      key: { nodeId, sessionId, ...(occurrenceId === undefined ? {} : { occurrenceId }), ...(agentId === undefined ? {} : { agentId }) },
      keep,
    };
  });
  useEffect(() => () => release.current(), []);
}
