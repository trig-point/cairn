import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import type { StartAttempts } from "./actions/start-attempts.ts";

export type GeminiLaneRecords = Pick<StartAttempts, "runsOnGeminiGateway" | "rememberedGeminiRoute">;

function withoutGeminiRoutes(event: Extract<RawFeedEvent, { event: "agent.list" }>): RawFeedEvent {
  if (!event.agents.some((agent) => agent.gemini_route !== undefined)) return event;
  return { ...event, agents: event.agents.map(({ gemini_route: ignored, ...agent }) => { void ignored; return agent; }) };
}

function laneRoute(agent: RawAgentSnapshot, records: GeminiLaneRecords): "gateway" | "own-login" | undefined {
  if (agent.agent !== "agy") return undefined;
  const conversation = agent.agent_session?.kind === "id" ? agent.agent_session.value : undefined;
  if (conversation === undefined) {
    return records.runsOnGeminiGateway({ paneId: agent.pane_id, terminalId: agent.terminal_id }) ? "gateway" : undefined;
  }
  const route = records.rememberedGeminiRoute(conversation);
  return route === "gateway" || route === "own-login" ? route : undefined;
}

/** Stamps each listed agy lane with its confirmed route; absent always means not known. */
export function stampGeminiRoute(event: RawFeedEvent, records: GeminiLaneRecords | undefined,
  onDiagnostic: (message: string, error: unknown) => void): RawFeedEvent {
  if (event.event !== "agent.list") return event;
  if (records === undefined) return withoutGeminiRoutes(event);
  try {
    return { ...event, agents: event.agents.map(({ gemini_route: ignored, ...agent }) => {
      void ignored;
      const route = laneRoute(agent, records);
      return route === undefined ? agent : { ...agent, gemini_route: route };
    }) };
  } catch (error: unknown) {
    onDiagnostic("Gemini lane routes could not be read.", error);
    return withoutGeminiRoutes(event);
  }
}
