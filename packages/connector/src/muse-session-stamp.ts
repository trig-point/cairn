import { herdrAgentKindFor, herdrSessionSourceFor } from "@cairn/contract";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";

import type { ProviderTuple } from "./agent-identities.ts";

/** The one spelling of a Muse conversation, for the record and for the list. Herdr reports none. */
export function museTuple(conversation: string): ProviderTuple {
  return { agent: herdrAgentKindFor("muse"), source: herdrSessionSourceFor("muse"), kind: "id", value: conversation };
}

export type MuseSessionState =
  | Readonly<{ kind: "unproven" }>
  | Readonly<{ kind: "bound"; conversation: string }>
  | Readonly<{ kind: "none" }>;

export function museSessionStateOf(session: RawAgentSnapshot["agent_session"]): MuseSessionState {
  if (session === undefined) return { kind: "unproven" };
  return session === null ? { kind: "none" } : { kind: "bound", conversation: session.value };
}

/**
 * The listed agent with the session its Muse was proven to hold. Only a Muse row changes, and the
 * session is replaced rather than added, so applying this twice is applying it once. `null` is a
 * proven absence. The connector omits the raw Herdr null until it proves a session or its absence.
 */
export function withMuseSession(
  agent: RawAgentSnapshot, stateFor: (terminalId: string) => MuseSessionState,
): RawAgentSnapshot {
  if (agent.agent !== herdrAgentKindFor("muse")) return agent;
  const state = stateFor(agent.terminal_id);
  switch (state.kind) {
    case "unproven": {
      if (agent.agent_session === undefined) return agent;
      const unproven = { ...agent };
      delete unproven.agent_session;
      return unproven;
    }
    case "bound":
      return { ...agent, agent_session: museTuple(state.conversation) };
    case "none":
      return { ...agent, agent_session: null };
  }
}
