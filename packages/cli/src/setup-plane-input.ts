import type { AgentStateMessage } from "@cairn/contract";

import type { PlaneConnection } from "@cairn/host-service/plane-client";

/** Six of the feed's 5 s screen re-reads of a waiting pane (CAI-3252). */
export const INPUT_READING_WAIT_MILLISECONDS = 30_000;

/** Where the occurrence's latest reading sits in the plane history, when that reading is unknown. */
export function unknownReadingIndex(plane: PlaneConnection, nodeId: string, occurrenceId: string): number | undefined {
  const history = plane.history();
  const index = history.findLastIndex((message) => message.type === "agent.state"
    && message.nodeId === nodeId && message.occurrenceId === occurrenceId);
  const latest = history[index];
  return latest?.type === "agent.state" && latest.state === "unknown" ? index : undefined;
}

/**
 * A reading at or after fromIndex that remains known in the latest history. A spent
 * budget fails as "input state still unknown"; an agent that exits fails as "exited".
 */
export async function waitForKnownInput(plane: PlaneConnection, nodeId: string, occurrenceId: string,
  fromIndex: number, signal: AbortSignal): Promise<AgentStateMessage> {
  let lastReason: string | undefined;
  let nextIndex = fromIndex;
  try {
    for (;;) {
      signal.throwIfAborted();
      const reading = await plane.waitFor((message) => {
        if (message.type === "agent.gone" && message.nodeId === nodeId && message.occurrenceId === occurrenceId) {
          throw new Error(`exited (${message.reason})`);
        }
        if (message.type !== "agent.state" || message.nodeId !== nodeId || message.occurrenceId !== occurrenceId) return undefined;
        if (message.state !== "unknown") return message;
        lastReason = message.unknownReason;
        return undefined;
      }, signal, nextIndex);
      // One socket batch can replace a waiting reading before its resolved wait resumes.
      const unknownAt = unknownReadingIndex(plane, nodeId, occurrenceId);
      if (unknownAt === undefined) return reading;
      nextIndex = unknownAt;
    }
  } catch (error: unknown) {
    if (!signal.aborted) throw error;
    throw new Error(`input state still unknown after waiting up to ${String(INPUT_READING_WAIT_MILLISECONDS)} ms`
      + (lastReason === undefined ? "" : ` (last reason ${lastReason})`), { cause: error });
  }
}
