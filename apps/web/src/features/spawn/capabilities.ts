import type { MachineFeed } from "../../shared/fleet/model.js";
import { SPAWN_ACTION_CAPABILITIES } from "@cairn/contract";
export { SPAWN_ACTION_CAPABILITIES } from "@cairn/contract";

export const DIRECTORY_LIST_ACTION_CAPABILITY = "directory.list" as const;

function machineSupportsAction(
  machineFeed: MachineFeed | undefined,
  actionCapability: string,
): boolean {
  if (machineFeed?.feed !== "live") {
    return false;
  }
  return machineFeed.actionCapabilities?.includes(actionCapability) === true;
}

export function machineSupportsSpawn(machineFeed: MachineFeed | undefined): boolean {
  return SPAWN_ACTION_CAPABILITIES.every((actionCapability) => (
    machineSupportsAction(machineFeed, actionCapability)
  ));
}

export function machineSupportsDirectoryListing(machineFeed: MachineFeed | undefined): boolean {
  return machineSupportsAction(machineFeed, DIRECTORY_LIST_ACTION_CAPABILITY);
}

export function missingSpawnCapability(machineFeed: MachineFeed | undefined): string | null {
  if (machineFeed?.feed !== "live" || machineSupportsSpawn(machineFeed)) {
    return null;
  }
  return machineFeed.reason ?? "This machine cannot act yet: its hello did not advertise the actions required to spawn.";
}

export function missingDirectoryCapability(machineFeed: MachineFeed | undefined): string | null {
  if (machineFeed?.feed !== "live" || machineSupportsDirectoryListing(machineFeed)) {
    return null;
  }
  return machineFeed.reason ?? "This machine cannot act yet: its hello did not advertise directory browsing.";
}
