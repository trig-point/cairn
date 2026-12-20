import { createContext, createElement, useCallback, useContext, useSyncExternalStore, type ReactNode } from "react";

import type { FleetSnapshot } from "./model.js";

export interface FleetSource {
  snapshot(): FleetSnapshot;
  subscribe(listener: (snapshot: FleetSnapshot) => void): () => void;
}

const fleetSourceContext = createContext<FleetSource | null>(null);

export interface FleetSourceProviderProps {
  source: FleetSource;
  children: ReactNode;
}

export function FleetSourceProvider({
  source,
  children,
}: FleetSourceProviderProps): React.JSX.Element {
  return createElement(fleetSourceContext.Provider, { value: source }, children);
}

export function useFleetSource(): FleetSource {
  const source = useContext(fleetSourceContext);
  if (source === null) {
    throw new Error("FleetSourceProvider is required before reading fleet state");
  }
  return source;
}

/** For chrome that also renders without a fleet, such as Storybook. */
export function useOptionalFleetSource(): FleetSource | null {
  return useContext(fleetSourceContext);
}

export function useUnreachableCorpusHost(nodeId: string | undefined): string | undefined {
  const source = useContext(fleetSourceContext);
  const subscribe = useCallback((listener: () => void) => source?.subscribe(listener) ?? (() => undefined), [source]);
  const reading = useCallback(() => {
    const feeds = source?.snapshot().feeds;
    return feeds?.find((feed) => feed.machine === nodeId)?.corpusHost?.nodeId
      ?? feeds?.find((feed) => feed.corpusHost?.nodeId === nodeId)?.corpusHost?.nodeId;
  }, [source, nodeId]);
  return useSyncExternalStore(subscribe, reading, reading);
}
