import type { SupportedAgentKind } from "../agent-kinds.ts";

/**
 * Who held a terminal, in the values an `agent.state` frame publishes for it. A missing value is
 * one the publisher did not send or the reader cannot know.
 */
export interface LaunchSeat {
  readonly machine: string | undefined;
  readonly agentId: string | undefined;
  readonly paneId: string | undefined;
  readonly name: string | undefined;
  readonly agentKind: SupportedAgentKind | undefined;
}

/**
 * Whether two launches are the same seat occupant, the only pair a session replacement link may
 * join (CAI-2219). Every value is compared as published, exactly, and a value missing on either
 * side is a mismatch: following the wrong agent is worse than showing a departure.
 */
export function sameLaunchSeat(previous: LaunchSeat, next: LaunchSeat): boolean {
  return samePublishedValue(previous.machine, next.machine)
    && samePublishedValue(previous.agentId, next.agentId)
    && samePublishedValue(previous.paneId, next.paneId)
    && samePublishedValue(previous.name, next.name)
    && samePublishedValue(previous.agentKind, next.agentKind);
}

function samePublishedValue(previous: string | undefined, next: string | undefined): boolean {
  return previous !== undefined && next !== undefined && previous === next;
}
