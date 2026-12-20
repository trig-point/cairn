import type { AgentFeedStatusMessage, ServerMessage } from "@cairn/contract";

/** The slice of the smoke's frame queue this wait needs, so a fake can drive it. */
export interface FeedFrameSource {
  next(
    predicate: (message: ServerMessage) => boolean,
    operationName: string,
    timeoutMs?: number,
  ): Promise<ServerMessage>;
}

export interface FeedReadinessOptions {
  readonly nodeId: string;
  readonly deadlineMs?: number;
  readonly onStatus?: (status: AgentFeedStatusMessage) => void;
  readonly now?: () => number;
}

export function namesNode(frameNodeId: string | undefined, nodeId: string): boolean {
  return frameNodeId === undefined || frameNodeId === nodeId;
}

export function readinessTimeoutMessage(lastStatus: AgentFeedStatusMessage | null): string {
  const seen = lastStatus === null ? "none" : JSON.stringify(lastStatus);
  return `the node never reported feed-available; the last status frame seen was ${seen}`;
}

/**
 * Consumes every status frame for the node in arrival order until one reports
 * feed-available. Waiting for the first frame that reports available leaves the earlier
 * unavailable frame buffered, where the next wait picks it up as current.
 * A flap after this returns is the spawn's own error to report.
 */
export async function awaitConnectedNode(
  frames: FeedFrameSource,
  options: FeedReadinessOptions,
): Promise<AgentFeedStatusMessage> {
  const deadlineMs = options.deadlineMs ?? 120_000;
  const readClock = options.now ?? ((): number => Date.now());
  const startedAt = readClock();
  let lastStatus: AgentFeedStatusMessage | null = null;

  for (;;) {
    const remainingMs = deadlineMs - (readClock() - startedAt);
    if (remainingMs <= 0) {
      throw new Error(readinessTimeoutMessage(lastStatus));
    }

    let frame: ServerMessage;
    try {
      frame = await frames.next(
        (message) => message.type === "agent.feed.status"
          && namesNode(message.nodeId, options.nodeId),
        "agent.feed.status for the local node",
        remainingMs,
      );
    } catch {
      throw new Error(readinessTimeoutMessage(lastStatus));
    }

    if (frame.type !== "agent.feed.status") {
      throw new Error(`the frame source answered a status predicate with ${frame.type}`);
    }
    options.onStatus?.(frame);
    lastStatus = frame;
    if (frame.status === "feed-available") {
      return frame;
    }
  }
}
