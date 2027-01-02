import { createContext, useContext, useSyncExternalStore } from "react";

import { useDisplayHold } from "../../../shared/fleet/displayHold.ts";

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
  const display = useDisplayHold(snapshot.read.kind === "valid" ? snapshot : undefined, store.display);
  return { snapshot: display.held && display.value !== undefined ? { ...display.value, writable: false } : snapshot, apply: store.apply };
}
