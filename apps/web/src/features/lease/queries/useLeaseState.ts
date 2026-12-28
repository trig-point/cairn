import {
  QueryClientContext,
  useQueries,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import {
  createUnclaimedLeaseState,
  LeaseStateStore,
  type LeaseKey,
  type LeaseState,
} from "../state.ts";
import { leaseQueryKeys } from "./queryKeys.ts";

export interface LeaseTransportContextValue {
  readonly store: LeaseStateStore;
  readonly claimLease: (key: LeaseKey) => boolean;
  readonly renewLease?: (key: LeaseKey, epoch: number) => boolean;
  readonly releaseLease: (key: LeaseKey, epoch: number) => boolean;
  /** Whether a click takes control in the same request on this connection. Absent means no. */
  readonly takeoverAvailable?: () => boolean;
}

export interface LeaseProviderProps {
  readonly value: LeaseTransportContextValue;
  readonly children: ReactNode;
}

const leaseTransportContext = createContext<LeaseTransportContextValue | null>(null);

/**
 * The provider, not each reader, copies store changes into the query cache: a lease event that
 * lands while no page reads that key must still reach the cached entry the next reader reuses.
 */
export function LeaseProvider({ value, children }: LeaseProviderProps): React.JSX.Element {
  const queryClient = useContext(QueryClientContext);
  const { store } = value;
  useEffect(() => queryClient === undefined ? undefined : store.subscribe((changedKey, state) => {
    queryClient.setQueryData(leaseQueryKeys.session(changedKey), state);
  }), [queryClient, store]);
  return createElement(leaseTransportContext.Provider, { value }, children);
}

export function useLeaseTransport(): LeaseTransportContextValue {
  const value = useContext(leaseTransportContext);
  if (value === null) {
    throw new Error("LeaseProvider is required before reading lease state");
  }
  return value;
}

/**
 * Whether this connection is still waiting for its lease replay. It is one answer for the whole
 * connection rather than one per key, because a refreshed tab has no state for the keys it holds.
 */
export function useResumeSettling(): boolean {
  const { store } = useLeaseTransport();
  const [settling, setSettling] = useState(() => store.isResumeSettling());
  useEffect(() => {
    setSettling(store.isResumeSettling());
    return store.onResumeSettlingChange(setSettling);
  }, [store]);
  return settling;
}

export function useLeaseStates(keys: readonly LeaseKey[]): readonly UseQueryResult<LeaseState, Error>[] {
  const { store } = useLeaseTransport();

  return useQueries({
    queries: keys.map((key) => ({
      queryKey: leaseQueryKeys.session(key),
      queryFn: () => store.get(key),
      // The store may already know this key, and a page that reads it as unclaimed may size it.
      initialData: () => store.get(key),
      staleTime: Number.POSITIVE_INFINITY,
    })),
  });
}

export function leaseStateMap(
  keys: readonly LeaseKey[],
  results: readonly UseQueryResult<LeaseState, Error>[],
): ReadonlyMap<string, LeaseState> {
  const states = new Map<string, LeaseState>();
  for (const [keyIndex, key] of keys.entries()) {
    states.set(
      `${key.nodeId}\u0000${key.sessionId}`,
      results[keyIndex]?.data ?? createUnclaimedLeaseState(),
    );
  }
  return states;
}
