import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import type { StartAttempts } from "./actions/start-attempts.ts";

export type GeminiLaneRecords = Pick<StartAttempts, "hasGeminiGatewayLane" | "geminiGatewayConversation" | "startedConversation">;

/** A recorded conversation decides; otherwise only a gateway start in this very terminal does. */
function runsOnGateway(agent: RawAgentSnapshot, records: GeminiLaneRecords): boolean {
  const conversation = agent.agent_session?.kind === "id" ? agent.agent_session.value : undefined;
  if (conversation !== undefined && records.geminiGatewayConversation(conversation)) return true;
  if (conversation !== undefined && records.startedConversation(conversation)) return false;
  return records.hasGeminiGatewayLane(agent.pane_id, agent.terminal_id);
}

/** Marks each listed agy lane known to run on the gateway; an unmarked one is on its own sign-in or not known (CAI-7001). */
export function stampGeminiRoute(event: RawFeedEvent, records: GeminiLaneRecords | undefined,
  onDiagnostic: (message: string, error: unknown) => void): RawFeedEvent {
  if (event.event !== "agent.list" || records === undefined) return event;
  try {
    return { ...event, agents: event.agents.map((agent) => agent.agent === "agy" && runsOnGateway(agent, records)
      ? { ...agent, gemini_route: "gateway" as const } : agent) };
  } catch (error: unknown) {
    // The permission switch reads the conversation again at the click, so an unmarked lane is still refused there.
    onDiagnostic("Gemini lane routes could not be read.", error);
    return event;
  }
}
