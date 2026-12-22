import type { PaneResizeMessage as AnyPaneResize } from "@cairn/contract";
import type { PaneOccupant } from "@cairn/contract/fleet";
import { paneSizeVerdict, type PaneSizeVerdict } from "../connector-uplink/machine-authority.ts";
import { occurrenceLeaseKey, type LeaseKey, type LeaseRegistry } from "../lease/index.ts";

/** An agent pane's resize; a plain terminal's is the terminal view's. */
type PaneResizeMessage = Extract<AnyPaneResize, { nodeId: string }>;

/** The feed lookups a resize resolves its target through. */
export type PaneSizeFeed = Readonly<{
  locateSession(
    nodeId: string,
    sessionId: string,
  ): Readonly<{ paneId: string; occurrenceId: string; agentId: string }> | undefined;
  locateOccurrence(
    nodeId: string,
    occurrenceId: string,
  ): Readonly<{ paneId: string; sessionId: string | null; agentId: string }> | undefined;
}>;

/** The pane occurrence a resize names, and every lease key input to it can be held on. */
export type PaneSizeTarget = Readonly<{
  nodeId: string;
  paneId: string;
  occurrenceId: string;
  /** The agent the connector must still find in the pane when it writes the size. */
  occupant: PaneOccupant;
  leaseKeys: readonly LeaseKey[];
}>;

/**
 * Resolves through the message's own key and nothing else. A pane the key does not lead to is no
 * target, so a stale page naming a reused pane id cannot size whatever now sits in it.
 */
export function resolvePaneSizeTarget(
  feed: PaneSizeFeed,
  message: PaneResizeMessage,
): PaneSizeTarget | undefined {
  if ("sessionId" in message) {
    const located = feed.locateSession(message.nodeId, message.sessionId);
    if (located === undefined || located.paneId !== message.paneId) {
      return undefined;
    }
    return {
      nodeId: message.nodeId,
      paneId: located.paneId,
      occurrenceId: located.occurrenceId,
      occupant: { terminalId: located.agentId, sessionId: message.sessionId },
      leaseKeys: [
        occurrenceLeaseKey(message.nodeId, located.occurrenceId),
        { nodeId: message.nodeId, sessionId: message.sessionId },
      ],
    };
  }
  const located = feed.locateOccurrence(message.nodeId, message.occurrenceId);
  if (located === undefined || located.paneId !== message.paneId) {
    return undefined;
  }
  return {
    nodeId: message.nodeId,
    paneId: located.paneId,
    occurrenceId: message.occurrenceId,
    occupant: { terminalId: located.agentId, sessionId: located.sessionId },
    leaseKeys: [
      occurrenceLeaseKey(message.nodeId, message.occurrenceId),
      ...(located.sessionId === null ? [] : [{ nodeId: message.nodeId, sessionId: located.sessionId }]),
    ],
  };
}

/** Who holds the key now, read from the registry's own list so that reading refreshes nothing. */
export function leaseHolder(
  leases: LeaseRegistry,
  key: LeaseKey,
): Readonly<{ ownerId: string; epoch: number }> | undefined {
  return leases.heldLeases().find(
    (held) => held.key.nodeId === key.nodeId && held.key.sessionId === key.sessionId,
  );
}

/**
 * The pane size rule (decision 24), and the only place the registry side of it is decided: the
 * input holder's page sizes the pane, and with no holder any page may, so the last one wins.
 */
export function viewerMayResize(
  leases: LeaseRegistry,
  target: PaneSizeTarget,
  ownerId: string,
  epoch: number,
): PaneSizeVerdict {
  return paneSizeVerdict(target.leaseKeys.map((key) => leaseHolder(leases, key)), ownerId, epoch);
}
