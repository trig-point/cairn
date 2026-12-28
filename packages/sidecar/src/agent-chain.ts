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

type AgentIdentity = Pick<ListedAgent, "nodeId" | "agentKind" | "sessionId" | "cairnAgentId" | "cairnAgentIdStatus">;
type SavedIdentity = Readonly<{ node: string; agentKind: string; sessionId: string; cairnAgentId?: string }>;

/** Whether a listed agent is the saved one: by its bound Cairn ID, or without one by machine, kind and conversation. */
export function sameAgent(saved: SavedIdentity, agent: AgentIdentity): boolean {
  return saved.cairnAgentId === undefined
    ? agent.nodeId === saved.node && agent.agentKind === saved.agentKind && agent.sessionId === saved.sessionId
    : agent.cairnAgentId === saved.cairnAgentId && agent.cairnAgentIdStatus === "bound";
}

/** A row whose Cairn ID could not be settled may be a saved agent that has one. */
export function mayBeAgent(saved: SavedIdentity, agent: AgentIdentity): boolean {
  return saved.cairnAgentId !== undefined && agent.cairnAgentIdStatus !== "bound" && (agent.sessionId === saved.sessionId
    || agent.cairnAgentId === saved.cairnAgentId
    || ((agent.cairnAgentId ?? undefined) === undefined && (agent.cairnAgentIdStatus === "unproven" || agent.cairnAgentIdStatus === "store-unreadable")));
}

/** The agent at `at`, then each parent above it, as indexes. `circle` says a link led back into the chain. */
export function parentWalk(agents: readonly ListedAgent[], at: number): Readonly<{ chain: number[]; circle: boolean }> {
  const chain: number[] = [];
  let index = at;
  while (index >= 0 && !chain.includes(index)) {
    chain.push(index);
    const parentRef = agents[index]!.parentRef;
    const parent = parentRef === undefined ? undefined : resolveFleetParentRef(agents, parentRef);
    index = parent === undefined ? -1 : agents.indexOf(parent);
  }
  return { chain, circle: index >= 0 };
}

export const parentChain = (agents: readonly ListedAgent[], at: number): number[] => parentWalk(agents, at).chain;

/** The feed carries only a saved role. Orchestrators mostly have none and are known by their name, as `cairn lane` reads it. */
export const roleOf = (agent: Pick<ListedAgent, "role" | "herdrName">): AgentRole => agent.role ?? roleForAgentName(agent.herdrName ?? "");
