import { fleetParentRefFromWire, fleetParentRefKey, roleForAgentName, type AgentKillMessage, type AgentRole } from "@cairn/contract";

import { herdrName, isDirectedCrew, listedAgents, parentChain, parentWalk, type ListedAgent } from "../agent-chain.ts";
import { agentRefs } from "../director-role.ts";
import type { crewTakenOff } from "../directed-crews.ts";
import type { FeedConsumer } from "../feed/index.ts";
import { checkNamedDirector, DIRECTOR_REFUSALS, type DirectorCheck } from "../named-director.ts";
import type { RouterHandlerContext } from "../router/router.ts";
import { toGroupable, type AgentRoleRef, type SenderIdentityStore } from "../sender-identity.ts";

type Roster = Pick<FeedConsumer, "getRoster" | "getFeedStatuses" | "parentRosterUnread">;
type RosterRows = ReturnType<Roster["getRoster"]>;
type DirectorPorts = Parameters<typeof checkNamedDirector>[2];
export type OrchestratorStop = Readonly<{
  asks: DirectorPorts["asks"] & Readonly<{
    readDirectedCrews(): readonly string[];
    crewTakenOff(agents: Parameters<typeof crewTakenOff>[1]): boolean;
  }>;
  identities: DirectorPorts["identities"] & Pick<SenderIdentityStore, "startedByDirector" | "storedRoleForStop">;
  machines?(): readonly string[];
}>;
export type StopPermission = (Readonly<{ refused: string }> | Readonly<{ actor?: string }>)
  & Readonly<{ action?: "lane-stop" | "orchestrator-stop" }>;
type StopRefusal = Extract<StopPermission, { refused: string }>;

export function agentStopPermission(message: AgentKillMessage, context: RouterHandlerContext, feed: Roster,
  ports: OrchestratorStop | undefined, diagnostics: (error: unknown) => void): StopPermission {
  const crewStop = message.callerScope === "crew";
  if (crewStop && (message.callerPaneId === undefined || ports === undefined)) {
    return { refused: "only the named director can stop a crew agent" };
  }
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
  const result = permissionForRole(row, role);
  return crewStop ? { ...result, action: role === "orchestrator" ? "orchestrator-stop" : "lane-stop" } : result;

  function permissionForRole(row: RosterRows[number], role: AgentRole | undefined): StopPermission {
    if (message.callerPaneId !== undefined && context.laneNodeId === row.nodeId && message.callerPaneId === row.message.paneId) {
      return { refused: "cannot stop yourself" };
    }
    if (role === "director") return { refused: "cannot stop a director" };
    const designation = readStopDesignation(ports, refs, diagnostics);
    if ("refused" in designation) return designation;
    const checkPorts = ports === undefined ? undefined
      : { ...ports, asks: { ...ports.asks, readDirectorDesignation: () => designation.value } };
    if (role !== "orchestrator") {
      const name = herdrName(row) ?? row.message.name;
      if (/(?:^|[-_])director$/u.test(name.toLowerCase())) return { refused: "cannot stop a director" };
      if (crewStop && checkPorts !== undefined && message.callerPaneId !== undefined) {
        return directorStopPermission(feed, context, message, message.callerPaneId, checkPorts, diagnostics, { name, role });
      }
      const descendants = descendantsOf(listedAgents(roster), target);
      return plainLanePermission(message, name, role, descendants.length > 0);
    }
    if (checkPorts === undefined || message.callerPaneId === undefined) return { refused: "only the named director can stop an orchestrator" };
    return directorStopPermission(feed, context, message, message.callerPaneId, checkPorts, diagnostics);
  }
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
  if (hasDescendants || (role === undefined && roleForAgentName(name) === "orchestrator")) {
    return { refused: `run cairn director role set ${name} first` };
  }
  if (message.withLanesLeft === true) return { refused: "--with-lanes-left requires an orchestrator" };
  return message.callerPaneId === undefined || message.callerScope === "crew" ? {} : { refused: "the target is no longer an orchestrator" };
}

type CrewLane = Readonly<{ name: string; role: AgentRole | undefined }>;

function directorStopPermission(feed: Roster, context: RouterHandlerContext, message: AgentKillMessage, callerPaneId: string,
  ports: OrchestratorStop, diagnostics: (error: unknown) => void, lane?: CrewLane): StopPermission {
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
  const chain = parentWalk(agents, target).chain;
  const blocked = directorStopRefusal(feed, ports, { director: director.ref, agents, chain, caller, crews, lane }, diagnostics, target, message);
  if (blocked !== undefined) return { refused: blocked };
  const directorRow = roster[caller]!;
  return { actor: herdrName(directorRow) ?? directorRow.message.name };
}

type CrewStopCheck = Readonly<{
  director: AgentRoleRef; agents: readonly ListedAgent[]; chain: readonly number[];
  caller: number; crews: readonly string[]; lane: CrewLane | undefined;
}>;

function directorStopRefusal(feed: Roster, ports: OrchestratorStop, crew: CrewStopCheck, diagnostics: (error: unknown) => void,
  target: number, message: AgentKillMessage): string | undefined {
  const { agents, lane } = crew;
  if (lane !== undefined) {
    const unsafe = checkFleet(feed, ports, diagnostics) ?? unreadParentLinks(feed, agents, diagnostics);
    if (unsafe !== undefined) return unsafe;
  }
  const unauthorized = directorCrewRefusal(feed, ports, crew, diagnostics);
  if (unauthorized !== undefined) return unauthorized;
  if (lane !== undefined) {
    const permission = plainLanePermission(message, lane.name, lane.role, descendantsOf(agents, target).length > 0);
    return "refused" in permission ? permission.refused : undefined;
  }
  return message.withLanesLeft === true ? undefined : unattendedLanes(feed, ports, agents, target, diagnostics);
}

function identityUnread(status: ReturnType<typeof toGroupable>["cairnAgentIdStatus"]): boolean {
  return status === "unproven" || status === "store-unreadable";
}

function directorCrewRefusal(feed: Roster, ports: OrchestratorStop, { director, agents, chain, caller, crews, lane }: CrewStopCheck,
  diagnostics: (error: unknown) => void): string | undefined {
  const refused = lane === undefined ? "you do not direct this orchestrator" : "you do not direct this agent";
  try {
    if (ports.asks.crewTakenOff(chain.filter(index => index !== caller).map(index => {
      const agent = agents[index]!;
      return { name: agent.herdrName, refs: agentRefs(agent) };
    }))) return refused;
  } catch (error: unknown) {
    diagnostics(error);
    return "the directed crew list could not be read";
  }
  if (lane !== undefined && lane.role === undefined && roleForAgentName(lane.name) === "orchestrator"
    && crews.includes(lane.name) && isDirectedCrew(agents, chain, [lane.name], agent => agent === agents[chain[0]!])) {
    return `run cairn director role set ${lane.name} first`;
  }
  if (chain.includes(caller)) return undefined;
  const historical = historicalCrewPermission(ports, director, agents, chain, lane !== undefined, diagnostics);
  if (historical !== false) return historical;
  if (lane === undefined) {
    if (!chain.some(index => crews.includes(agents[index]?.herdrName ?? ""))) return refused;
    const unavailable = checkFleet(feed, ports, diagnostics);
    if (unavailable !== undefined) return unavailable;
  }
  try {
    return isDirectedCrew(agents, chain, crews, agent => storedOrchestrator(ports, agent)) ? undefined : refused;
  } catch (error: unknown) {
    diagnostics(error);
    return "the crew role could not be read";
  }
}

function storedOrchestrator(ports: OrchestratorStop, agent: ListedAgent): boolean {
  return !identityUnread(agent.cairnAgentIdStatus) && ports.identities.storedRoleForStop(agentRefs(agent)) === "orchestrator";
}

function historicalCrewPermission(ports: OrchestratorStop, director: AgentRoleRef, agents: readonly ListedAgent[],
  chain: readonly number[], lane: boolean, diagnostics: (error: unknown) => void): string | false | undefined {
  const started = (agent: (typeof agents)[number]) => agent.cairnAgentId != null && agent.cairnAgentIdStatus === "bound"
    && ports.identities.startedByDirector(agent.nodeId, agent.cairnAgentId, director);
  try {
    if (started(agents[chain[0]!]!)) return undefined;
    if (lane && chain.slice(1).some(index => {
      const ancestor = agents[index]!;
      return storedOrchestrator(ports, ancestor) && started(ancestor);
    })) return undefined;
  } catch (error: unknown) {
    diagnostics(error);
    return "the start record could not be read";
  }
  return false;
}

const laneName = (agent: ReturnType<typeof listedAgents>[number]) => `${agent.herdrName ?? agent.name} on ${agent.nodeId}`;

function descendantsOf(agents: readonly ListedAgent[], target: number): ListedAgent[] {
  return agents.filter((_, index) => index !== target && parentChain(agents, index).includes(target));
}

function unattendedLanes(feed: Roster, ports: OrchestratorStop, agents: readonly ListedAgent[],
  target: number, diagnostics: (error: unknown) => void): string | undefined {
  const lanes = descendantsOf(agents, target).filter(agent => agent.role === undefined || agent.role === "lane").map(laneName).sort();
  if (lanes.length > 0) return `running lanes: ${lanes.join(", ")}`;
  return checkFleet(feed, ports, diagnostics) ?? unreadParentLinks(feed, agents, diagnostics, target);
}

function unreadParentLinks(feed: Roster, agents: readonly ListedAgent[], diagnostics: (error: unknown) => void, except?: number): string | undefined {
  try {
    const unread = feed.getRoster().filter(({ nodeId, message }) => feed.parentRosterUnread(nodeId, message.agentId, { includeAway: true }))
      .map(entry => laneName({ ...toGroupable(entry), herdrName: herdrName(entry) }));
    const uncertain = agents.flatMap((agent, index) => index !== except && parentWalk(agents, index).end !== "top" ? [laneName(agent)] : []);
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
