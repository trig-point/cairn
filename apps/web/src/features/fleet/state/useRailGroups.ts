import { createContext, useContext, useSyncExternalStore } from "react";

import type { RailGroupsAction } from "../railGroups.ts";
import { RailGroupsStore, type RailGroupsSnapshot } from "./railGroupsStore.ts";

export interface RailGroupsControls {
  readonly snapshot: RailGroupsSnapshot;
  readonly apply: (action: RailGroupsAction) => void;
}

const unavailableStore = new RailGroupsStore(() => false);
export const RailGroupsContext = createContext<RailGroupsStore | undefined>(undefined);

export function useRailGroups(): RailGroupsControls {
  const store = useContext(RailGroupsContext) ?? unavailableStore;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return { snapshot, apply: store.apply };
}
