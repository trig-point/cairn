import { isDeepStrictEqual } from "node:util";

import {
  LAUNCH_ENVIRONMENT_STALE_AFTER_MILLISECONDS,
  type LaunchEnvironment,
  type LaunchRoutes,
} from "@cairn/contract";

export type LaunchStatus = Readonly<{
  launchRoutes: LaunchRoutes | undefined;
  launchEnvironment: LaunchEnvironment | undefined;
}>;

function isStale(environment: LaunchEnvironment | undefined): boolean {
  const age = environment?.observedAgeMilliseconds;
  return age !== undefined && age > LAUNCH_ENVIRONMENT_STALE_AFTER_MILLISECONDS;
}

/**
 * Whether a browser would read the machine's launch status differently. The key baseline's age
 * grows on every heartbeat, so only crossing the stale line counts, never the age alone (CAI-2049).
 */
export function launchStatusChanged(before: LaunchStatus, after: LaunchStatus): boolean {
  return !isDeepStrictEqual(before.launchRoutes, after.launchRoutes)
    || !isDeepStrictEqual(before.launchEnvironment?.anthropicApiKey, after.launchEnvironment?.anthropicApiKey)
    || isStale(before.launchEnvironment) !== isStale(after.launchEnvironment);
}
