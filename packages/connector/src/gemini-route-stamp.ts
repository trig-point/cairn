import type { RawFeedEvent } from "@cairn/contract/fleet";
import type { StartAttempts } from "./actions/start-attempts.ts";

export type GeminiLaneRecords = Pick<StartAttempts, "runsOnGeminiGateway">;

/** Marks each listed agy lane known to run on the gateway; an unmarked one is on its own sign-in or not known (CAI-7001). */
export function stampGeminiRoute(event: RawFeedEvent, records: GeminiLaneRecords | undefined,
  onDiagnostic: (message: string, error: unknown) => void): RawFeedEvent {
  if (event.event !== "agent.list" || records === undefined) return event;
  try {
    return { ...event, agents: event.agents.map((agent) => agent.agent === "agy" && records.runsOnGeminiGateway({
      paneId: agent.pane_id, terminalId: agent.terminal_id,
      ...(agent.agent_session?.kind === "id" ? { conversation: agent.agent_session.value } : {}),
    })
      ? { ...agent, gemini_route: "gateway" as const } : agent) };
  } catch (error: unknown) {
    // The permission switch reads the conversation again at the click, so an unmarked lane is still refused there.
    onDiagnostic("Gemini lane routes could not be read.", error);
    return event;
  }
}
