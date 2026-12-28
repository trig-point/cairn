import { resolveFleetParentRef, roleForAgentName, type AgentRole } from "@cairn/contract";

import type { FeedConsumer } from "./feed/index.ts";
import { toGroupable } from "./sender-identity.ts";

export type ListedAgent = ReturnType<typeof toGroupable> & Readonly<{ herdrName?: string | undefined; linksUnreadable?: boolean }>;

type RosterEntry = ReturnType<FeedConsumer["getRoster"]>[number];

export const herdrName = ({ message }: RosterEntry): string | undefined => message.agentName ?? message.restoredName;

/** The listed agents in the roster's order. Unreadable parent links can leave a stale reference, so it is dropped. */
export function listedAgents(roster: readonly RosterEntry[]): ListedAgent[] {
  return roster.map((entry) => {
    const { parentRef, ...agent } = toGroupable(entry);
    const unreadable = entry.message.parentLinksUnavailable === true;
    return { ...agent, herdrName: herdrName(entry), linksUnreadable: unreadable,
      ...(unreadable || parentRef === undefined ? {} : { parentRef }) };
  });
}

/** The agent at `at`, then each parent above it, as indexes. */
export function parentChain(agents: readonly ListedAgent[], at: number): number[] {
  const chain: number[] = [];
  for (let index = at; index >= 0 && !chain.includes(index);) {
    chain.push(index);
    const parentRef = agents[index]!.parentRef;
    const parent = parentRef === undefined ? undefined : resolveFleetParentRef(agents, parentRef);
    index = parent === undefined ? -1 : agents.indexOf(parent);
  }
  return chain;
}

/** The feed carries only a saved role. Orchestrators mostly have none and are known by their name, as `cairn lane` reads it. */
export const roleOf = (agent: Pick<ListedAgent, "role" | "herdrName">): AgentRole => agent.role ?? roleForAgentName(agent.herdrName ?? "");
