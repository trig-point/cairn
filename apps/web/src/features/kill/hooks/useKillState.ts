import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import {
  KillStateStore,
  type KillRecord,
  type KillSendRequest,
} from "../state.ts";

interface KillSessionKey {
  readonly nodeId: string;
  readonly sessionId: string;
}

export interface KillTransportContextValue {
  readonly store: KillStateStore;
  readonly takeoverAvailable?: () => boolean;
  readonly sendKill: (
    key: KillSessionKey,
    epoch: number,
    target: KillSendRequest,
    takeover?: boolean,
  ) => boolean;
}

export interface KillProviderProps {
  readonly value: KillTransportContextValue;
  readonly children: ReactNode;
}

const killTransportContext = createContext<KillTransportContextValue | null>(null);

export function KillProvider({ value, children }: KillProviderProps): React.JSX.Element {
  const { store } = value;
  useEffect(() => {
    if (typeof document === "undefined") {
      return undefined;
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        store.resume();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [store]);
  return createElement(killTransportContext.Provider, { value }, children);
}

export function useKillTransport(): KillTransportContextValue {
  const value = useContext(killTransportContext);
  if (value === null) {
    throw new Error("KillProvider is required before reading kill state");
  }
  return value;
}

export function useKillRecord(occurrenceId: string | null): KillRecord | undefined {
  const { store } = useKillTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): KillRecord | undefined => (occurrenceId === null ? undefined : store.get(occurrenceId)),
    [occurrenceId, store],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
