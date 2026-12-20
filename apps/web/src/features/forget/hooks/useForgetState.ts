import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { ForgetStateStore, type ForgetRecord, type ForgetTarget } from "../state.ts";

export interface ForgetTransportContextValue {
  readonly store: ForgetStateStore;
  readonly sendForget: (target: ForgetTarget) => boolean;
}

export interface ForgetProviderProps {
  readonly value: ForgetTransportContextValue;
  readonly children: ReactNode;
}

const forgetTransportContext = createContext<ForgetTransportContextValue | null>(null);

export function ForgetProvider({ value, children }: ForgetProviderProps): React.JSX.Element {
  return createElement(forgetTransportContext.Provider, { value }, children);
}

export function useForgetTransport(): ForgetTransportContextValue {
  const value = useContext(forgetTransportContext);
  if (value === null) {
    throw new Error("ForgetProvider is required before reading forget state");
  }
  return value;
}

export function useForgetRecord(agentId: string | null): ForgetRecord | undefined {
  const { store } = useForgetTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): ForgetRecord | undefined => (agentId === null ? undefined : store.get(agentId)),
    [agentId, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
