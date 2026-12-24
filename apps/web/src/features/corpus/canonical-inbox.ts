import { useMemo } from "react";

import { useFleetSnapshot } from "../fleet/index.ts";

const INBOX_ACTION_CAPABILITY = "corpus.inbox";

export type CanonicalInbox = Readonly<{ nodeId: string | undefined; advertisingCount: number; known: boolean }>;

/**
 * The connector offers the inbox actions only on the machine the config names canonical, so a live
 * feed advertising them is where the inbox lives. Two advertising machines is a misconfiguration;
 * the smallest id is used so the choice does not depend on feed order.
 */
export function useCanonicalInbox(): CanonicalInbox {
  const snapshot = useFleetSnapshot().data;
  return useMemo(() => {
    const advertising = (snapshot?.feeds ?? [])
      .filter((machineFeed) => machineFeed.feed === "live"
        && machineFeed.actionCapabilities?.includes(INBOX_ACTION_CAPABILITY) === true)
      .map((machineFeed) => machineFeed.machine)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    return { nodeId: advertising[0], advertisingCount: advertising.length, known: snapshot !== undefined };
  }, [snapshot]);
}
