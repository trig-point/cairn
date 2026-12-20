import type { SessionActivitySource } from "./index.ts";
import type { FeedMessageListener, FeedSubscription, RawRecordObserver } from "../feed/types.ts";

/**
 * Reads a session's working state from the agent.state records the browser also receives, so a
 * prompt is called started on the same evidence the fleet view shows. A starting agent's records
 * all read as starting on that wire, so its prompt reads the raw herdr status of its terminal.
 */
export function feedSessionActivity(
  feed: Readonly<{
    subscribe(listener: FeedMessageListener): FeedSubscription;
    observeRawRecords(nodeId: string, observer: RawRecordObserver): FeedSubscription;
  }>,
): SessionActivitySource {
  return {
    watchSession: (nodeId, sessionId, listener, occurrence) => feed.subscribe((attributed) => {
      if (attributed.nodeId !== nodeId) {
        return;
      }
      const { message } = attributed;
      if (message.type === "agent.gone" && message.occurrenceId === occurrence?.occurrenceId) {
        occurrence.onDeparted();
        return;
      }
      if (
        message.type === "agent.state"
        && message.sessionId === sessionId
        && (occurrence === undefined || message.occurrenceId === occurrence.occurrenceId)
      ) {
        // A background reading is a turn that already ended, so a prompt's own turn must still start.
        listener(message.state === "running" && message.background !== true, message.state === "waiting");
      }
    }),
    watchAgent: (nodeId, agentId, listener) => feed.observeRawRecords(nodeId, (observation) => {
      if (observation.record.terminal_id === agentId) {
        listener(observation.record.agent_status === "working");
      }
    }),
  };
}
