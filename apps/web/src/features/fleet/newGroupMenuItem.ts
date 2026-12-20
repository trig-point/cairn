import { useEffect } from "react";

import { RAIL_GROUPS_STATUS_TEXT, railGroupsStatus, railGroupsWritable, type RailGroupsSnapshot } from "./state/railGroupsStore.ts";
import { useFleetUiStore } from "./state/useFleetUiStore.ts";

/** An entry for the app bar menu, in the shape the shell lists after Spawn agent. */
export interface FleetMenuItem {
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled: boolean;
  readonly title?: string;
  readonly onlyWithRail: boolean;
}

/**
 * The app bar's New group entry: it opens the name field, and says why when groups cannot be saved.
 * `host` names what draws the field; the shell drops a rail-hosted entry wherever it draws no rail.
 */
export function newGroupMenuItem(snapshot: RailGroupsSnapshot, host: "rail" | "board"): FleetMenuItem {
  const status = railGroupsStatus(snapshot);
  return {
    label: "New group",
    disabled: !railGroupsWritable(snapshot),
    ...(status === null ? {} : { title: RAIL_GROUPS_STATUS_TEXT[status] }),
    onlyWithRail: host === "rail",
    onSelect: () => useFleetUiStore.getState().setCreatingGroup(true),
  };
}

/**
 * Closes the New group name field when the page that offered it goes away, so it never reopens
 * unasked on the next page. The page owns this rather than the rail or board, because those
 * swap on a range crossing while the page and an open field stay.
 */
export function useNewGroupClosesWithPage(): void {
  const setCreatingGroup = useFleetUiStore((state) => state.setCreatingGroup);
  useEffect(() => () => setCreatingGroup(false), [setCreatingGroup]);
}
