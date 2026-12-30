import { herdrAgentKindFor, herdrSessionSourceFor } from "@cairn/contract";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";

import type { ProviderTuple } from "./agent-identities.ts";

/** The one spelling of a Muse conversation, for the record and for the list. Herdr reports none. */
export function museTuple(conversation: string): ProviderTuple {
  return { agent: herdrAgentKindFor("muse"), source: herdrSessionSourceFor("muse"), kind: "id", value: conversation };
}

/**
 * The listed agent with the session its Muse was proven to hold. Only a Muse row changes, and the
 * session is replaced rather than added, so applying this twice is applying it once. `null` is a
 * proven absence. The connector omits the raw Herdr null until it proves a session or its absence.
 */
export function withMuseSession(
  agent: RawAgentSnapshot, proven: (terminalId: string) => string | null | undefined, omitUnprovenNull = false,
): RawAgentSnapshot {
  if (agent.agent !== herdrAgentKindFor("muse")) return agent;
  const conversation = proven(agent.terminal_id);
  if (conversation === undefined) {
    if (!omitUnprovenNull || agent.agent_session !== null) return agent;
    const unproven = { ...agent };
    delete unproven.agent_session;
    return unproven;
  }
  return { ...agent, agent_session: conversation === null ? null : museTuple(conversation) };
}
