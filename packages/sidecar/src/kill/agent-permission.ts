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
    if (row.message.cairnAgentIdStatus === "store-unreadable") throw new Error("Cairn agent identity is unavailable");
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
  const agents = listedAgents(roster);
  const descendants = descendantsOf(agents, target);
  if (role !== "orchestrator") return plainLanePermission(message, herdrName(row) ?? row.message.name, role, descendants.length > 0);
  if (ports === undefined || message.callerPaneId === undefined) return { refused: "only the named director can stop an orchestrator" };
  return directorStopPermission(feed, context, message, message.callerPaneId, descendants, {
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
  descendants: ReturnType<typeof listedAgents>, ports: OrchestratorStop, diagnostics: (error: unknown) => void): StopPermission {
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
  const agents = listedAgents(roster);
  let crews;
  try {
    crews = ports.asks.readDirectedCrews();
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the directed crew list could not be read" };
  }
  const caller = roster.findIndex(entry => entry.nodeId === context.laneNodeId && entry.message.paneId === callerPaneId);
  const chain = parentChain(agents, target);
  const row = roster[target]!;
  try {
    const { cairnAgentId, cairnAgentIdStatus } = row.message;
    const startedByDirector = cairnAgentId != null && cairnAgentIdStatus === "bound"
      && ports.identities.startedByDirector(row.nodeId, cairnAgentId, director.ref);
    if (!startedByDirector && !chain.includes(caller) && !isDirectedCrew(agents, chain, crews)) {
      return { refused: "you do not direct this orchestrator" };
    }
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the start record could not be read" };
  }
  const unsafe = message.withLanesLeft === true ? undefined : unattendedLanes(feed, ports, roster, agents, target, descendants);
  if (unsafe !== undefined) return { refused: unsafe };
  const directorRow = roster[caller]!;
  return { actor: herdrName(directorRow) ?? directorRow.message.name };
}

const laneName = (agent: ReturnType<typeof listedAgents>[number]) => `${agent.herdrName ?? agent.name} on ${agent.nodeId}`;

function descendantsOf(agents: ReturnType<typeof listedAgents>, target: number): ReturnType<typeof listedAgents> {
  return agents.filter((_, index) => index !== target && parentChain(agents, index).includes(target));
}

function unattendedLanes(feed: Roster, ports: OrchestratorStop, roster: RosterRows, agents: ReturnType<typeof listedAgents>,
  target: number, descendants: ReturnType<typeof listedAgents>): string | undefined {
  const lanes = descendants.filter(agent => agent.role === undefined || agent.role === "lane").map(laneName).sort();
  if (lanes.length > 0) return `running lanes: ${lanes.join(", ")}`;
  const statuses = feed.getFeedStatuses();
  const machines = new Set([...(ports.machines?.() ?? []), ...statuses.map(({ nodeId }) => nodeId)]);
  const unavailable = [...machines].filter(node => !statuses.some(status => status.nodeId === node
    && status.message.status === "feed-available" && status.message.rosterComplete === true)).sort();
  if (unavailable.length > 0) return `agent list unavailable: ${unavailable.join(", ")}`;
  const uncertain = agents.flatMap((agent, index) => feed.parentRosterUnread(agent.nodeId, roster[index]!.message.agentId)
    || (index !== target && parentWalk(agents, index).end !== "top") ? [laneName(agent)] : []);
  return uncertain.length === 0 ? undefined : `parent links unavailable: ${uncertain.sort().join(", ")}`;
}
