export type HeartbeatPolicy = Readonly<{
  /** A leg paused for its peer cannot read its own answers, so it is excused while that peer reads. */
  excusePausedLeg: boolean;
}>;

export const MODEL_HEARTBEAT_POLICY: HeartbeatPolicy = { excusePausedLeg: true };

export type HeartbeatLeg = Readonly<{
  awaitingPong: boolean;
  awaitingNonce: string | undefined;
  pausedForPeer: boolean;
  peer: Readonly<{ pausedForPeer: boolean }> | undefined;
}>;

/** Whether a leg still owing a pong or a heartbeat acknowledgement at its deadline is down. */
export function heartbeatMissed(leg: HeartbeatLeg, policy: HeartbeatPolicy): boolean {
  if (!leg.awaitingPong && leg.awaitingNonce === undefined) return false;
  return !(policy.excusePausedLeg && leg.pausedForPeer && leg.peer !== undefined && !leg.peer.pausedForPeer);
}
