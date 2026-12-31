import { resolveFleetParentRef, roleForAgentName, type AgentRole, type FleetParentRef } from "@cairn/contract";

import type { FeedConsumer } from "./feed/index.ts";
import { toGroupable } from "./sender-identity.ts";

export type ListedAgent = ReturnType<typeof toGroupable> & Readonly<{ herdrName?: string | undefined; linksUnreadable?: boolean }>;

type RosterEntry = ReturnType<FeedConsumer["getRoster"]>[number];

export const herdrName = ({ message }: RosterEntry): string | undefined => message.agentName ?? message.restoredName;

/** The listed agents in the roster's order. Unreadable parent links can leave a stale reference, so it is dropped. */
export function listedAgents(roster: readonly RosterEntry[], parentUnread: (entry: RosterEntry) => boolean = () => false): ListedAgent[] {
  return roster.map((entry) => {
    const { parentRef, ...agent } = toGroupable(entry);
    const unreadable = entry.message.parentLinksUnavailable === true || (parentRef === undefined && parentUnread(entry));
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

/**
 * Walks the agent and its parents. An unresolved reference ends the walk as unknown unless
 * the caller can prove its parent is absent. Unreadable links always remain unknown.
 */
export function parentWalk(agents: readonly ListedAgent[], at: number, parentAbsent?: (ref: FleetParentRef) => boolean):
  Readonly<{ chain: number[]; end: "top" | "circle" | "unknown"; departedParentRef?: FleetParentRef }> {
  const chain: number[] = [];
  let index = at;
  while (index >= 0 && !chain.includes(index)) {
    chain.push(index);
    const { parentRef, linksUnreadable } = agents[index]!;
    if (linksUnreadable === true) return { chain, end: "unknown" };
    if (parentRef === undefined) return { chain, end: "top" };
    const parent = resolveFleetParentRef(agents, parentRef);
    if (parent === undefined) {
      return parentAbsent?.(parentRef) === true
        ? { chain, end: "top", departedParentRef: parentRef }
        : { chain, end: "unknown" };
    }
    index = agents.indexOf(parent);
  }
  return { chain, end: index >= 0 ? "circle" : "top" };
}

export const parentChain = (agents: readonly ListedAgent[], at: number): number[] => parentWalk(agents, at).chain;

/** The feed carries only a saved role. Orchestrators mostly have none and are known by their name, as `cairn lane` reads it. */
export const roleOf = (agent: Pick<ListedAgent, "role" | "herdrName">): AgentRole => agent.role ?? roleForAgentName(agent.herdrName ?? "");

/** The designation wins before the saved role, name, or a live child can classify the agent. */
export function messageRole(agents: readonly (ListedAgent & { roleUnread?: boolean })[], at: number,
  designated: boolean): AgentRole | "unknown" {
  if (designated) return "director";
  const agent = agents[at];
  if (agent === undefined || agent.roleUnread === true) return "unknown";
  if (agent.role !== undefined) return agent.role === "lane" ? "lane" : "orchestrator";
  return roleOf(agent) === "orchestrator" || agents.some((_, index) => index !== at && parentChain(agents, index)[1] === at)
    ? "orchestrator" : "lane";
}

/** A crew name only gives authority when it belongs to one listed orchestrator. */
export function isDirectedCrew(agents: readonly ListedAgent[], chain: readonly number[], names: readonly string[],
  hasRole: (agent: ListedAgent) => boolean = agent => roleOf(agent) === "orchestrator"): boolean {
  return names.some(name => {
    const matches = agents.filter(agent => agent.herdrName === name);
    const [crew] = matches;
    return matches.length === 1 && crew !== undefined && chain.includes(agents.indexOf(crew)) && hasRole(crew);
  });
}
