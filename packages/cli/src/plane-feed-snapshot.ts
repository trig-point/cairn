import type { ServerMessage } from "@cairn/contract";
import type { PlaneConnection } from "@cairn/host-service/plane-client";

/** Subscribes to the agent feed and resolves once the feed's initial replay is in the plane's history. */
export async function awaitFeedSnapshot(plane: PlaneConnection, { feedId, fenceId, nodeId, signal, fromIndex, onFeedError }: Readonly<{
  feedId: string; fenceId: string; nodeId: string; signal: AbortSignal; fromIndex?: number;
  onFeedError?: (message: Extract<ServerMessage, { type: "error" }>) => Error;
}>): Promise<void> {
  plane.send({ type: "agent.feed.subscribe", requestId: feedId });
  // The plane answers this release after the feed's initial replay, so its reply fences the snapshot.
  plane.send({ type: "lease.release", requestId: fenceId, nodeId, sessionId: fenceId, epoch: 1 });
  await plane.waitFor(message => {
    if (onFeedError !== undefined && message.type === "error" && message.requestId === feedId) throw onFeedError(message);
    return "requestId" in message && message.requestId === fenceId ? true : undefined;
  }, signal, fromIndex);
}
