import type { AgentPermissionMode, AgentRole, CodexSpeed, ModelPair } from "@cairn/contract";
import { RESTART_STOP_WAIT_MS, RESTART_WRAP_UP_WAIT_MS } from "@cairn/contract/config-values";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { useLeaseKeepalive, useLeaseTransport, type LeaseKey, type LeaseTransportContextValue } from "../../lease/index.ts";
import { renameLeaseStep } from "../../rename/index.ts";
import { beginSwitch,
  restartDetail,
  awaitsRow,
  restartInFlight,
  holdsForSwitch,
  restartNotice,
  claimAfterSwitch,
  RestartStateStore,
  type RestartRecord,
  type RestartTarget, type RestartSubject } from "../state.ts";

export interface RestartTransportContextValue {
  readonly store: RestartStateStore;
  /** False when the frame could not be sent; the store already records why. */
  readonly sendRestart: (target: RestartTarget, epoch: number, permissionMode: AgentPermissionMode, forRole?: true, codexSpeed?: CodexSpeed, modelPair?: ModelPair) => boolean;
  /** False while the page is not connected. */
  readonly restartAvailable: () => boolean;
}

const restartTransportContext = createContext<RestartTransportContextValue | null>(null);

export function RestartProvider({
  value,
  children,
}: Readonly<{ value: RestartTransportContextValue; children: ReactNode }>): React.JSX.Element {
  return createElement(restartTransportContext.Provider, { value }, children, createElement(RestartLeaseDriver, { value }));
}

/** One step for a switch waiting on its lease: send under a granted lease, claim a free one once, or fail. */
function advanceSwitch(
  record: RestartRecord,
  restartTransport: RestartTransportContextValue,
  leaseTransport: LeaseTransportContextValue,
): void {
  const { store } = restartTransport;
  const lease = record.lease;
  if (record.status !== "claiming" || lease === undefined) {
    return;
  }
  const step = renameLeaseStep(leaseTransport.store.get(lease), record.claimSent === true,
    leaseTransport.takeoverAvailable?.() === true);
  switch (step.kind) {
    case "send":
      restartTransport.sendRestart(
        { nodeId: record.nodeId, agentId: record.agentId, occurrenceId: record.occurrenceId },
        step.epoch,
        record.permissionMode,
        record.forRole === undefined ? undefined : true,
        record.codexSpeed,
        record.modelPair,
      );
      return;
    case "claim":
      store.markClaimSent(record);
      if (!leaseTransport.claimLease(lease)) {
        store.fail(record, "not-sent");
      }
      return;
    case "wait":
      return;
    case "fail":
      store.fail(record, step.errorCode);
  }
}

/**
 * Advances every switch waiting on its lease from beside the provider, so a switch asked for on
 * one page still goes out after the operator moves to a page or layout without that agent's row.
 */
function RestartLeaseDriver({ value }: Readonly<{ value: RestartTransportContextValue }>): ReactNode {
  const leaseTransport = useLeaseTransport();
  const { store } = value;
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const records = useSyncExternalStore(subscribe, store.list, store.list);
  useEffect(() => {
    const { store } = value;
    // A step publishes before its claim goes out; a pass started inside it would read the claim as
    // refused, so it waits and runs once the step returns.
    let advancing = false;
    let changedMeanwhile = false;
    const advanceAll = (): void => {
      if (advancing) {
        changedMeanwhile = true;
        return;
      }
      advancing = true;
      try {
        do {
          changedMeanwhile = false;
          for (const listed of store.list()) {
            const record = store.get(listed);
            if (record !== undefined) {
              advanceSwitch(record, value, leaseTransport);
            }
          }
        } while (changedMeanwhile);
      } finally {
        advancing = false;
      }
    };
    // Subscribed first, so a grant that lands inside a claim call still advances the switch.
    const unsubscribeLease = leaseTransport.store.subscribe(advanceAll);
    const unsubscribeRestart = store.subscribe(advanceAll);
    advanceAll();
    return () => {
      unsubscribeLease();
      unsubscribeRestart();
    };
  }, [leaseTransport, value]);
  return records.map((record) => record.status === "sending" && record.lease !== undefined
    ? createElement(RestartLeaseKeepalive, { key: record.requestId, lease: record.lease })
    : null);
}

function RestartLeaseKeepalive({ lease }: Readonly<{ lease: LeaseKey }>): null {
  // A permission switch can outlive its screen while the agent wraps up and stops; after that the
  // lease is not needed, so an answer that never comes cannot hold the agent for good.
  useLeaseKeepalive(lease, true, RESTART_WRAP_UP_WAIT_MS + RESTART_STOP_WAIT_MS);
  return null;
}

export function useRestartTransport(): RestartTransportContextValue {
  const value = useContext(restartTransportContext);
  if (value === null) {
    throw new Error("RestartProvider is required before reading restart state");
  }
  return value;
}

export interface AgentRestartControl {
  readonly record: RestartRecord | undefined;
  readonly notice: string | null;
  readonly detail: string | undefined;
  readonly busy: boolean;
  readonly submit: (permissionMode: AgentPermissionMode, forRole?: AgentRole) => void;
  readonly submitSpeed: (speed: CodexSpeed) => void;
  readonly submitModel: (modelPair: ModelPair) => void;
  readonly reset: () => void;
}

/**
 * Switches an agent's permission mode under the session's input lease, claiming it first like any
 * other write. The lease ends while the agent is stopped, so a switch that worked claims it back
 * for this page, unless someone else took it meanwhile.
 */
export function useAgentRestart(subject: RestartSubject | undefined): AgentRestartControl {
  const restartTransport = useRestartTransport();
  const leaseTransport = useLeaseTransport();
  const store = restartTransport.store;
  const machine = subject?.machine;
  const agentId = subject?.id;
  const occurrenceId = subject?.occurrenceId;
  const sessionId = subject?.sessionId ?? null;
  const agentKind = subject?.agentKind;
  const agentName = subject?.name ?? "";
  const agentSwitch = subject?.agentSwitch;
  const away = subject?.away;
  const startedRole = subject?.startedRole;
  const bypass = subject?.bypass ?? false;
  const livePermissionMode = subject?.livePermissionMode;
  const codexSpeed = subject?.codexSpeed;
  const target = useMemo((): RestartTarget | undefined => (
    machine === undefined || agentId === undefined || occurrenceId === undefined
      ? undefined
      : { nodeId: machine, agentId, occurrenceId }
  ), [agentId, machine, occurrenceId]);
  const leaseKey = useMemo((): LeaseKey | undefined => (
    machine === undefined || sessionId === null ? undefined : { nodeId: machine, sessionId }
  ), [machine, sessionId]);
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): RestartRecord | undefined => (machine === undefined || agentId === undefined ? undefined : store.get({ nodeId: machine, agentId })),
    [agentId, machine, store],
  );
  const record = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const seenModelSwitch = useRef<Readonly<{ sessionId: string; id: string }> | undefined>(undefined);
  // The row remounts on the relaunch, so what to claim back lives in the store, not in this hook.
  useEffect(() => {
    if (machine === undefined || agentId === undefined) return;
    if (agentKind === "gemini") {
      const seen = seenModelSwitch.current;
      if (agentSwitch?.launch !== undefined && agentSwitch.state !== "closed" && sessionId !== null) {
        seenModelSwitch.current = { sessionId, id: agentSwitch.id };
      } else if (seen !== undefined && (agentSwitch === undefined || agentSwitch.state === "closed")) {
        seenModelSwitch.current = undefined;
        if (sessionId === seen.sessionId) claimAfterSwitch(leaseTransport, { nodeId: machine, sessionId });
      }
    }
    if (record === undefined || (record.modelPair === undefined && record.status !== "switching" && !awaitsRow(record))) return;
    const key = store.settleSwitch({ nodeId: machine, agentId }, { sessionId, agentSwitch, away, bypass, startedRole, livePermissionMode, codexSpeed });
    if (key !== undefined) claimAfterSwitch(leaseTransport, key);
  }, [agentId, agentKind, agentSwitch, away, bypass, codexSpeed, leaseTransport, livePermissionMode, machine, record, sessionId, startedRole, store]);

  const submit = useCallback((permissionMode: AgentPermissionMode, forRole?: AgentRole): void => {
    if (subject === undefined || target === undefined || leaseKey === undefined) {
      return;
    }
    if (!restartTransport.restartAvailable()) {
      store.begin(target, permissionMode, agentKind, agentName, undefined, forRole);
      store.fail(target, "not-connected");
      return;
    }
    beginSwitch(store, target, permissionMode, subject, leaseKey, forRole);
  }, [agentKind, agentName, leaseKey, restartTransport, store, subject, target]);

  const reset = useCallback((): void => {
    if (target !== undefined && !restartInFlight(record)) {
      store.clear(target);
    }
  }, [record, store, target]);

  const submitSpeed = (speed: CodexSpeed): void => {
    if (codexSpeed === undefined || target === undefined || leaseKey === undefined || speed === codexSpeed) return;
    if (store.begin(target, bypass ? "bypass" : "default", agentKind, agentName, leaseKey, undefined, speed)
      && !restartTransport.restartAvailable()) store.fail(target, "not-connected");
  };

  const submitModel = (modelPair: ModelPair): void => {
    if (target === undefined || leaseKey === undefined) return;
    if (store.begin(target, bypass ? "bypass" : "default", agentKind, agentName, leaseKey, undefined, undefined, modelPair, agentSwitch?.id)
      && !restartTransport.restartAvailable()) store.fail(target, "not-connected");
  };

  return {
    record,
    notice: restartNotice(record),
    detail: restartDetail(record),
    busy: restartInFlight(record) || holdsForSwitch(record),
    submit,
    submitSpeed,
    submitModel,
    reset,
  };
}
