import type { RawFeedEvent } from "@cairn/contract/fleet";
import type { StartAttempts } from "./actions/start-attempts.ts";

export type GeminiLaneRecords = Pick<StartAttempts, "hasGeminiGatewayLane" | "geminiGatewayConversation">;

/** Marks each listed agy lane that runs on the gateway; an unmarked one is on its own sign-in (CAI-7001). */
export function stampGeminiRoute(event: RawFeedEvent, records: GeminiLaneRecords | undefined,
  onDiagnostic: (message: string, error: unknown) => void): RawFeedEvent {
  if (event.event !== "agent.list" || records === undefined) return event;
  try {
    return { ...event, agents: event.agents.map((agent) => agent.agent === "agy" && (records.hasGeminiGatewayLane(agent.pane_id)
      || (agent.agent_session?.kind === "id" && records.geminiGatewayConversation(agent.agent_session.value)))
      ? { ...agent, gemini_route: "gateway" as const } : agent) };
  } catch (error: unknown) {
    // The permission switch reads the conversation again at the click, so an unmarked lane is still refused there.
    onDiagnostic("Gemini lane routes could not be read.", error);
    return event;
  }
}
