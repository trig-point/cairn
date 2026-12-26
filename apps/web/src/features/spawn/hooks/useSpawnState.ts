import { createContext, createElement, useContext, useEffect, useState, type ReactNode } from "react";

import {
  SpawnStateStore,
  type SpawnRecord,
  type SpawnDraft,
} from "../state.ts";

export interface SpawnTransportContextValue {
  readonly store: SpawnStateStore;
  readonly spawnAgent: (draft: SpawnDraft, previousRequestId?: string) => string | null;
}

export interface SpawnProviderProps {
  readonly value: SpawnTransportContextValue;
  readonly children: ReactNode;
}

const spawnTransportContext = createContext<SpawnTransportContextValue | null>(null);

export function SpawnProvider({ value, children }: SpawnProviderProps): React.JSX.Element {
  return createElement(spawnTransportContext.Provider, { value }, children);
}

export function useSpawnTransport(): SpawnTransportContextValue {
  const value = useContext(spawnTransportContext);
  if (value === null) {
    throw new Error("SpawnProvider is required before reading spawn state");
  }
  return value;
}

export function useSpawnRecord(requestId: string | null): SpawnRecord | undefined {
  const { store } = useSpawnTransport();
  const [record, setRecord] = useState<SpawnRecord | undefined>(() => (
    requestId === null ? undefined : store.get(requestId)
  ));

  useEffect(() => {
    const updateRecord = (): void => {
      setRecord(requestId === null ? undefined : store.get(requestId));
    };
    updateRecord();
    return store.subscribe(updateRecord);
  }, [requestId, store]);

  return record;
}

export function useSpawnStartsBeside(requestId: string | null): readonly SpawnRecord[] {
  const { store } = useSpawnTransport();
  const [records, setRecords] = useState<readonly SpawnRecord[]>(() => store.startsBeside(requestId));

  useEffect(() => {
    const update = (): void => setRecords(store.startsBeside(requestId));
    update();
    return store.subscribe(update);
  }, [requestId, store]);

  return records;
}
