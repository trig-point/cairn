import { isValidAgentName } from "@cairn/contract";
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

import { occurrenceLeaseKey, useLeaseTransport, type LeaseKey } from "../../lease/index.ts";
import {
  renameInFlight,
  renameLeaseStep,
  renameNotice,
  RenameStateStore,
  type RenameRecord,
  type RenameTarget,
} from "../state.ts";

export interface RenameTransportContextValue {
  readonly store: RenameStateStore;
  /** False when the frame could not be sent; the store already records why. */
  readonly sendRename: (target: RenameTarget, epoch: number, name: string) => boolean;
}

export interface RenameProviderProps {
  readonly value: RenameTransportContextValue;
  readonly children: ReactNode;
}

const renameTransportContext = createContext<RenameTransportContextValue | null>(null);

export function RenameProvider({ value, children }: RenameProviderProps): React.JSX.Element {
  return createElement(renameTransportContext.Provider, { value }, children);
}

function useRenameTransport(): RenameTransportContextValue {
  const value = useContext(renameTransportContext);
  if (value === null) {
    throw new Error("RenameProvider is required before reading rename state");
  }
  return value;
}

function useRenameRecord(occurrenceId: string | undefined): RenameRecord | undefined {
  const { store } = useRenameTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): RenameRecord | undefined => (occurrenceId === undefined ? undefined : store.get(occurrenceId)),
    [occurrenceId, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** The agent a rename names: its launch, and its session when it has one, which picks the lease. */
export interface RenameSubject {
  readonly machine: string;
  readonly id: string;
  readonly occurrenceId?: string | undefined;
  readonly sessionId: string | null;
}

export interface AgentRenameControl {
  readonly record: RenameRecord | undefined;
  readonly notice: string | null;
  readonly busy: boolean;
  readonly submit: (name: string) => void;
  /** Passes the name the feed now reports to a rename waiting for it. */
  readonly confirmFromFeed: (feedName: string | undefined) => void;
  readonly reset: () => void;
}

function leaseKeyFor(subject: RenameSubject, occurrenceId: string): LeaseKey {
  return subject.sessionId === null
    ? occurrenceLeaseKey(subject.machine, occurrenceId, subject.id)
    : { nodeId: subject.machine, sessionId: subject.sessionId };
}

/**
 * Renames under the input lease, claiming it first when this browser does not hold it, like any
 * other write. The new name shows on the rail when the feed reports it, not when herdr answers.
 */
export function useAgentRename(subject: RenameSubject | undefined): AgentRenameControl {
  const renameTransport = useRenameTransport();
  const leaseTransport = useLeaseTransport();
  const occurrenceId = subject?.occurrenceId;
  const record = useRenameRecord(occurrenceId);
  const claimSent = useRef(false);
  const target = useMemo((): RenameTarget | undefined => (
    subject === undefined || occurrenceId === undefined
      ? undefined
      : { nodeId: subject.machine, agentId: subject.id, occurrenceId }
  ), [occurrenceId, subject]);
  const leaseKey = useMemo(
    () => (subject === undefined || occurrenceId === undefined ? undefined : leaseKeyFor(subject, occurrenceId)),
    [occurrenceId, subject],
  );

  const advance = useCallback((): void => {
    if (target === undefined || leaseKey === undefined) {
      return;
    }
    const current = renameTransport.store.get(target.occurrenceId);
    if (current?.status !== "claiming") {
      return;
    }
    const step = renameLeaseStep(leaseTransport.store.get(leaseKey), claimSent.current,
      leaseTransport.takeoverAvailable?.() === true);
    switch (step.kind) {
      case "send":
        renameTransport.sendRename(target, step.epoch, current.name);
        return;
      case "claim":
        claimSent.current = true;
        if (!leaseTransport.claimLease(leaseKey)) {
          renameTransport.store.fail(target.occurrenceId, "not-sent");
        }
        return;
      case "wait":
        return;
      case "fail":
        renameTransport.store.fail(target.occurrenceId, step.errorCode);
    }
  }, [leaseKey, leaseTransport, renameTransport, target]);

  useEffect(() => {
    if (record?.status !== "claiming") {
      return undefined;
    }
    advance();
    return leaseTransport.store.subscribe(() => advance());
  }, [advance, leaseTransport.store, record?.status]);

  const submit = useCallback((name: string): void => {
    if (target === undefined) {
      return;
    }
    if (!isValidAgentName(name)) {
      renameTransport.store.refuseLocally(target, name, "invalid-name");
      return;
    }
    if (leaseKey !== undefined && leaseTransport.store.get(leaseKey).resumePending === true) {
      renameTransport.store.begin(target, name);
      renameTransport.store.fail(target.occurrenceId, "machine-not-connected");
      return;
    }
    claimSent.current = false;
    renameTransport.store.begin(target, name);
  }, [leaseKey, leaseTransport.store, renameTransport.store, target]);

  const confirmFromFeed = useCallback((feedName: string | undefined): void => {
    if (target !== undefined) {
      renameTransport.store.confirmFromFeed(target.occurrenceId, feedName);
    }
  }, [renameTransport.store, target]);

  const reset = useCallback((): void => {
    if (target !== undefined) {
      renameTransport.store.clear(target.occurrenceId);
    }
  }, [renameTransport.store, target]);

  return {
    record,
    notice: renameNotice(record),
    busy: renameInFlight(record),
    submit,
    confirmFromFeed,
    reset,
  };
}
