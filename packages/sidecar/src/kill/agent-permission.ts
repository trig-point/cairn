import { fleetParentRefFromWire, fleetParentRefKey, roleForAgentName, type AgentKillMessage, type AgentRole } from "@cairn/contract";

import { herdrName, isDirectedCrew, listedAgents, parentChain, parentWalk } from "../agent-chain.ts";
import { agentRefs } from "../director-role.ts";
import type { FeedConsumer } from "../feed/index.ts";
import { checkNamedDirector, DIRECTOR_REFUSALS, type DirectorCheck } from "../named-director.ts";
import type { RouterHandlerContext } from "../router/router.ts";
import { toGroupable, type AgentRoleRef, type SenderIdentityStore } from "../sender-identity.ts";

type Roster = Pick<FeedConsumer, "getRoster" | "getFeedStatuses" | "parentRosterUnread">;
type RosterRows = ReturnType<Roster["getRoster"]>;
type DirectorPorts = Parameters<typeof checkNamedDirector>[2];
export type OrchestratorStop = Readonly<{
  asks: DirectorPorts["asks"] & Readonly<{ readDirectedCrews(): readonly string[] }>;
  identities: DirectorPorts["identities"] & Pick<SenderIdentityStore, "startedByDirector" | "storedRoleForStop">;
  machines?(): readonly string[];
}>;
export type StopPermission = Readonly<{ refused: string }> | Readonly<{ actor?: string }>;
type StopRefusal = Extract<StopPermission, { refused: string }>;

export function agentStopPermission(message: AgentKillMessage, context: RouterHandlerContext, feed: Roster,
  ports: OrchestratorStop | undefined, diagnostics: (error: unknown) => void): StopPermission {
  const roster = feed.getRoster();
  const target = roster.findIndex(entry => entry.nodeId === message.nodeId && entry.message.agentId === message.agentId
    && entry.message.occurrenceId === message.occurrenceId && entry.message.paneId === message.paneId);
  const row = roster[target];
  if (row === undefined) return { refused: "the target agent list is unavailable" };
  const refs = agentRefs(toGroupable(row));
  let role;
  try {
    if (identityUnread(row.message.cairnAgentIdStatus)) throw new Error("Cairn agent identity is unavailable");
    role = ports === undefined ? row.message.role : ports.identities.storedRoleForStop(refs);
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the role record could not be read" };
  }
  if (message.callerPaneId !== undefined && context.laneNodeId === row.nodeId && message.callerPaneId === row.message.paneId) {
    return { refused: "cannot stop yourself" };
  }
  if (role === "director") return { refused: "cannot stop a director" };
  const designation = readStopDesignation(ports, refs, diagnostics);
  if ("refused" in designation) return designation;
  if (role !== "orchestrator") {
    const descendants = descendantsOf(listedAgents(roster), target);
    return plainLanePermission(message, herdrName(row) ?? row.message.name, role, descendants.length > 0);
  }
  if (ports === undefined || message.callerPaneId === undefined) return { refused: "only the named director can stop an orchestrator" };
  return directorStopPermission(feed, context, message, message.callerPaneId, {
    ...ports, asks: { ...ports.asks, readDirectorDesignation: () => designation.value },
  }, diagnostics);
}

function readStopDesignation(ports: OrchestratorStop | undefined, refs: readonly AgentRoleRef[],
  diagnostics: (error: unknown) => void): StopRefusal | {
    value: ReturnType<OrchestratorStop["asks"]["readDirectorDesignation"]>;
  } {
  try {
    const value = ports?.asks.readDirectorDesignation() ?? null;
    const keyOf = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
    if (value !== null && refs.some(ref => keyOf(ref) === keyOf(value.ref))) {
      return { refused: "cannot stop a director" };
    }
    return { value };
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the director record could not be read" };
  }
}

function plainLanePermission(message: AgentKillMessage, name: string, role: AgentRole | undefined, hasDescendants: boolean): StopPermission {
  if (/(?:^|[-_])director$/u.test(name.toLowerCase())) return { refused: "cannot stop a director" };
  if (hasDescendants || (role === undefined && roleForAgentName(name) === "orchestrator")) {
    return { refused: `run cairn director role set ${name} first` };
  }
  if (message.withLanesLeft === true) return { refused: "--with-lanes-left requires an orchestrator" };
  return message.callerPaneId === undefined ? {} : { refused: "the target is no longer an orchestrator" };
}

function directorStopPermission(feed: Roster, context: RouterHandlerContext, message: AgentKillMessage, callerPaneId: string,
  ports: OrchestratorStop, diagnostics: (error: unknown) => void): StopPermission {
  const roster: RosterRows = feed.getRoster({ completedOnly: true });
  const target = roster.findIndex(entry => entry.nodeId === message.nodeId && entry.message.occurrenceId === message.occurrenceId);
  if (target < 0) return { refused: `agent list unavailable: ${message.nodeId}` };
  let director: DirectorCheck;
  try {
    director = checkNamedDirector(context, callerPaneId, { ...ports, feed: { getRoster: () => roster } });
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the director record could not be read" };
  }
  if ("refused" in director) return { refused: DIRECTOR_REFUSALS[director.refused] };
  const agents = listedAgents(roster, entry => feed.parentRosterUnread(entry.nodeId, entry.message.agentId, { includeAway: true }));
  let crews;
  try {
    crews = ports.asks.readDirectedCrews();
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the directed crew list could not be read" };
  }
  const caller = roster.findIndex(entry => entry.nodeId === context.laneNodeId && entry.message.paneId === callerPaneId);
  const chain = parentChain(agents, target);
  const unauthorized = directorCrewRefusal(feed, ports, roster[target]!, director.ref, agents, chain, caller, crews, diagnostics);
  if (unauthorized !== undefined) return { refused: unauthorized };
  const unsafe = message.withLanesLeft === true ? undefined : unattendedLanes(feed, ports, agents, target, diagnostics);
  if (unsafe !== undefined) return { refused: unsafe };
  const directorRow = roster[caller]!;
  return { actor: herdrName(directorRow) ?? directorRow.message.name };
}

function identityUnread(status: ReturnType<typeof toGroupable>["cairnAgentIdStatus"]): boolean {
  return status === "unproven" || status === "store-unreadable";
}

function directorCrewRefusal(feed: Roster, ports: OrchestratorStop, row: RosterRows[number], director: AgentRoleRef,
  agents: ReturnType<typeof listedAgents>, chain: readonly number[], caller: number, crews: readonly string[],
  diagnostics: (error: unknown) => void): string | undefined {
  try {
    const { cairnAgentId, cairnAgentIdStatus } = row.message;
    if (chain.includes(caller)) return undefined;
    if (cairnAgentId != null && cairnAgentIdStatus === "bound" && ports.identities.startedByDirector(row.nodeId, cairnAgentId, director)) {
      return undefined;
    }
  } catch (error: unknown) {
    diagnostics(error);
    return "the start record could not be read";
  }
  if (!chain.some(index => crews.includes(agents[index]?.herdrName ?? ""))) return "you do not direct this orchestrator";
  const unavailable = checkFleet(feed, ports, diagnostics);
  if (unavailable !== undefined) return unavailable;
  try {
    return isDirectedCrew(agents, chain, crews, crew => !identityUnread(crew.cairnAgentIdStatus)
      && ports.identities.storedRoleForStop(agentRefs(crew)) === "orchestrator") ? undefined : "you do not direct this orchestrator";
  } catch (error: unknown) {
    diagnostics(error);
    return "the crew role could not be read";
  }
}

const laneName = (agent: ReturnType<typeof listedAgents>[number]) => `${agent.herdrName ?? agent.name} on ${agent.nodeId}`;

function descendantsOf(agents: ReturnType<typeof listedAgents>, target: number): ReturnType<typeof listedAgents> {
  return agents.filter((_, index) => index !== target && parentChain(agents, index).includes(target));
}

function unattendedLanes(feed: Roster, ports: OrchestratorStop, agents: ReturnType<typeof listedAgents>,
  target: number, diagnostics: (error: unknown) => void): string | undefined {
  const lanes = descendantsOf(agents, target).filter(agent => agent.role === undefined || agent.role === "lane").map(laneName).sort();
  if (lanes.length > 0) return `running lanes: ${lanes.join(", ")}`;
  const unavailable = checkFleet(feed, ports, diagnostics);
  if (unavailable !== undefined) return unavailable;
  try {
    const unread = feed.getRoster().filter(({ nodeId, message }) => feed.parentRosterUnread(nodeId, message.agentId, { includeAway: true }))
      .map(entry => laneName({ ...toGroupable(entry), herdrName: herdrName(entry) }));
    const uncertain = agents.flatMap((agent, index) => index !== target && parentWalk(agents, index).end !== "top" ? [laneName(agent)] : []);
    const names = [...new Set([...unread, ...uncertain])].sort();
    return names.length === 0 ? undefined : `parent links unavailable: ${names.join(", ")}`;
  } catch (error: unknown) {
    diagnostics(error);
    return "the fleet roster could not be checked";
  }
}

function checkFleet(feed: Roster, ports: OrchestratorStop, diagnostics: (error: unknown) => void): string | undefined {
  try {
    const statuses = feed.getFeedStatuses();
    const machines = new Set([...(ports.machines?.() ?? []), ...statuses.map(({ nodeId }) => nodeId)]);
    const unavailable = [...machines].filter(node => !statuses.some(status => status.nodeId === node
      && status.message.status === "feed-available" && status.message.rosterComplete === true)).sort();
    return unavailable.length === 0 ? undefined : `agent list unavailable: ${unavailable.join(", ")}`;
  } catch (error: unknown) {
    diagnostics(error);
    return "the fleet roster could not be checked";
  }
}
