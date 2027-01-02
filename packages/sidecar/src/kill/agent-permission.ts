import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { fleetParentRefFromWire, fleetParentRefKey, roleForAgentName, type AgentKillMessage, type AgentRole, type FleetParentRef } from "@cairn/contract";

import { herdrName, isDirectedCrew, listedAgents, parentChain, parentWalk, type ListedAgent } from "../agent-chain.ts";
import { agentRefs } from "../director-role.ts";
import type { crewTakenOff } from "../directed-crews.ts";
import type { FeedConsumer } from "../feed/index.ts";
import { checkNamedDirector, DIRECTOR_REFUSALS, type DirectorCheck } from "../named-director.ts";
import type { RouterHandlerContext } from "../router/router.ts";
import { toGroupable, type AgentRoleRef, type SenderIdentityStore } from "../sender-identity.ts";
import type { UnconfirmedStart } from "../spawn/reservations.ts";

type Roster = Pick<FeedConsumer, "getRoster" | "getUnlistedAgents" | "getFeedStatuses" | "parentRosterUnread" | "absenceProvenFor" | "parentRefAbsent">;
type RosterRows = ReturnType<Roster["getRoster"]>;
type Ancestry = ReturnType<typeof parentWalk>;
type CrewIdentity = Parameters<typeof crewTakenOff>[1][number];
type DirectorPorts = Parameters<typeof checkNamedDirector>[2];
export type OrchestratorStop = Readonly<{
  asks: DirectorPorts["asks"] & Readonly<{
    readDirectedCrews(): readonly string[];
    crewTakenOff(agents: Parameters<typeof crewTakenOff>[1]): boolean;
  }>;
  identities: DirectorPorts["identities"] & Pick<SenderIdentityStore, "startedByDirector" | "storedRoleForStop">;
  unconfirmedStart?(row: RosterRows[number]): UnconfirmedStart | undefined;
  machines?(): readonly string[];
}>;
export type StopPermission = (Readonly<{ refused: string }> | Readonly<{ actor?: string }>)
  & Readonly<{ action?: "lane-stop" | "orchestrator-stop" }>;
type StopRefusal = Extract<StopPermission, { refused: string }>;
const ROLE_RECORD_UNREADABLE = "the role record could not be read";
const UNPROVEN_TARGET_REFUSAL = `${PRODUCT_NAME} can't tell which agent this is. End it in its terminal, or use Kill in the app`;

export function agentStopPermission(message: AgentKillMessage, context: RouterHandlerContext, feed: Roster,
  ports: OrchestratorStop | undefined, diagnostics: (error: unknown) => void): StopPermission {
  const crewStop = message.callerScope === "crew";
  if (crewStop && (message.callerPaneId === undefined || ports === undefined)) {
    return { refused: "only the named director can stop a crew agent" };
  }
  const roster = feed.getRoster();
  const target = roster.findIndex(entry => entry.nodeId === message.nodeId && entry.message.agentId === message.agentId
    && entry.message.occurrenceId === message.occurrenceId && entry.message.paneId === message.paneId);
  const original = roster[target];
  if (original === undefined) return { refused: "the target agent list is unavailable" };
  const resolved = resolveTarget(original, roster, feed, ports, diagnostics);
  if ("refused" in resolved) return resolved;
  const { row, role, refs, fromStart, effectiveFeed, effectiveRoster } = resolved;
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
        return directorStopPermission(effectiveFeed, context, message, message.callerPaneId, checkPorts, diagnostics, { name, role });
      }
      if (fromStart && (checkPorts === undefined || message.callerPaneId === undefined)) {
        return { refused: "only the named director can stop an unconfirmed agent" };
      }
      const descendants = descendantsOf([...listedAgents(effectiveRoster), ...effectiveFeed.getUnlistedAgents()], target);
      return plainLanePermission(message, name, role, descendants.length > 0);
    }
    if (checkPorts === undefined || message.callerPaneId === undefined) return { refused: "only the named director can stop an orchestrator" };
    return directorStopPermission(effectiveFeed, context, message, message.callerPaneId, checkPorts, diagnostics);
  }
}

type ResolvedTarget = Readonly<{
  row: RosterRows[number];
  role: AgentRole | undefined;
  refs: readonly AgentRoleRef[];
  fromStart: boolean;
  effectiveFeed: Roster;
  effectiveRoster: RosterRows;
}>;

function resolveTarget(original: RosterRows[number], roster: RosterRows, feed: Roster,
  ports: OrchestratorStop | undefined, diagnostics: (error: unknown) => void): StopRefusal | ResolvedTarget {
  const status = original.message.cairnAgentIdStatus;
  if (status === "store-unreadable") {
    diagnostics(new Error(`${PRODUCT_NAME} agent identity is unavailable`));
    return { refused: ROLE_RECORD_UNREADABLE };
  }
  if (status !== "unproven") {
    const refs = agentRefs(toGroupable(original));
    try {
      const role = ports === undefined ? original.message.role : ports.identities.storedRoleForStop(refs);
      return { row: original, role, refs, fromStart: false, effectiveFeed: feed, effectiveRoster: roster };
    } catch (error: unknown) {
      diagnostics(error);
      return { refused: ROLE_RECORD_UNREADABLE };
    }
  }
  let start: UnconfirmedStart | undefined;
  try {
    start = ports?.unconfirmedStart?.(original);
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the start record could not be read" };
  }
  if (start === undefined) return { refused: UNPROVEN_TARGET_REFUSAL };
  let parentUnreadable: boolean;
  try {
    parentUnreadable = original.message.parentLinksUnavailable === true
      || feed.parentRosterUnread(original.nodeId, original.message.agentId, { includeAway: true });
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the fleet roster could not be checked" };
  }
  const hasListedParent = original.message.parentRef !== undefined || original.message.parentAgentId !== null;
  const { role: ignoredRole, ...baseMessage } = original.message;
  void ignoredRole;
  // Bound status stays local to this stop check and never mutates the feed row.
  const identityFields = start.cairnAgentId === undefined
    ? { cairnAgentId: null, cairnAgentIdStatus: "none" as const }
    : { cairnAgentId: start.cairnAgentId, cairnAgentIdStatus: "bound" as const };
  const withIdentity: RosterRows[number] = {
    nodeId: original.nodeId,
    message: {
      ...baseMessage,
      ...identityFields,
      ...(herdrName(original) === undefined ? { agentName: start.name } : {}),
      ...(!parentUnreadable && !hasListedParent && start.parentRef !== undefined
        ? { parentRef: start.parentRef, parentAgentId: start.parentAgentId } : {}),
    },
  };
  const refs = agentRefs(toGroupable(withIdentity));
  let savedRole: AgentRole | undefined;
  try {
    savedRole = ports === undefined ? original.message.role : ports.identities.storedRoleForStop(refs);
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: ROLE_RECORD_UNREADABLE };
  }
  const role = savedRole ?? start.role;
  const completed: RosterRows[number] = {
    nodeId: withIdentity.nodeId,
    message: role === undefined ? withIdentity.message : { ...withIdentity.message, role },
  };
  const substitute = (rows: RosterRows): RosterRows => rows.map(entry =>
    entry.nodeId === completed.nodeId && entry.message.paneId === completed.message.paneId
      && entry.message.occurrenceId === completed.message.occurrenceId ? completed : entry);
  const effectiveFeed: Roster = {
    getRoster: options => substitute(feed.getRoster(options)),
    getUnlistedAgents: () => feed.getUnlistedAgents(),
    getFeedStatuses: () => feed.getFeedStatuses(),
    parentRosterUnread: (nodeId, agentId, options) => feed.parentRosterUnread(nodeId, agentId, options),
    absenceProvenFor: nodeId => feed.absenceProvenFor(nodeId),
    parentRefAbsent: ref => feed.parentRefAbsent(ref),
  };
  return { row: completed, role, refs, fromStart: true, effectiveFeed, effectiveRoster: substitute(roster) };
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
  const blocked = directorStopRefusal(feed, ports, { director: director.ref, agents, caller, crews, lane }, diagnostics, target, message);
  if (blocked !== undefined) return { refused: blocked };
  const directorRow = roster[caller]!;
  return { actor: herdrName(directorRow) ?? directorRow.message.name };
}

type CrewStopCheck = Readonly<{
  director: AgentRoleRef; agents: readonly ListedAgent[];
  caller: number; crews: readonly string[]; lane: CrewLane | undefined;
}>;

function directorStopRefusal(feed: Roster, ports: OrchestratorStop, crew: CrewStopCheck, diagnostics: (error: unknown) => void,
  target: number, message: AgentKillMessage): string | undefined {
  const { agents, lane } = crew;
  const fleetUnavailable = checkFleet(feed, ports, diagnostics);
  if (fleetUnavailable !== undefined) return fleetUnavailable;
  const parentAbsent = lane === undefined ? undefined : (ref: FleetParentRef) => feed.parentRefAbsent(ref);
  const ancestry = parentWalk(agents, target, parentAbsent);
  // Unlisted agents count toward safety checks without granting crew authority.
  const unlisted = feed.getUnlistedAgents();
  const safetyAgents = [...agents, ...unlisted];
  const safetyWalk = (index: number) => parentWalk(safetyAgents, index, index < agents.length ? parentAbsent : undefined);
  const targetSafety = ancestry.end === "top" && unlisted.length > 0 ? safetyWalk(target) : ancestry;
  const unsafe = unreadParentLinks(diagnostics, () => lane === undefined
    ? unreadAncestry(feed, safetyAgents, targetSafety, target)
    : unreadFleetLinks(feed, safetyAgents, index => index === target ? targetSafety : safetyWalk(index)));
  if (unsafe !== undefined) return unsafe;
  const unauthorized = directorCrewRefusal(ports, crew, ancestry, diagnostics);
  if (unauthorized !== undefined) return unauthorized;
  if (lane !== undefined) {
    const permission = plainLanePermission(message, lane.name, lane.role, descendantsOf(safetyAgents, target).length > 0);
    return "refused" in permission ? permission.refused : undefined;
  }
  return message.withLanesLeft === true ? undefined : unattendedLanes(feed, ports, safetyAgents, target, diagnostics);
}

function identityUnread(status: ReturnType<typeof toGroupable>["cairnAgentIdStatus"]): boolean {
  return status === "unproven" || status === "store-unreadable";
}

function directorCrewRefusal(ports: OrchestratorStop, { director, agents, caller, crews, lane }: CrewStopCheck,
  { chain, departedParentRef }: Ancestry, diagnostics: (error: unknown) => void): string | undefined {
  const refused = lane === undefined ? "you do not direct this orchestrator" : "you do not direct this agent";
  // A departed terminal ID and its display label cannot identify the holder of a removal mark.
  if (departedParentRef?.kind === "id") return refused;
  const crewAgents = chain.filter(index => index !== caller).map(index => agents[index]!);
  const unreadable = crewAgents.find(agent => identityUnread(agent.cairnAgentIdStatus));
  if (unreadable !== undefined) {
    return unreadable.cairnAgentIdStatus === "unproven"
      ? `${PRODUCT_NAME} can't tell which agent parent ${laneName(unreadable)} is`
      : ROLE_RECORD_UNREADABLE;
  }
  try {
    const identities: CrewIdentity[] = crewAgents.map(agent => {
      const refs = agentRefs(agent);
      const stored = ports.identities.storedRoleForStop(refs);
      const role = stored ?? (agent === agents[chain[0]!] && lane === undefined ? "orchestrator" : undefined);
      const leadsCrew = role === "orchestrator" || (role === undefined && roleForAgentName(agent.herdrName ?? "") === "orchestrator");
      return { name: leadsCrew ? agent.herdrName : undefined, refs };
    });
    if (departedParentRef?.kind === "name") identities.push({ name: departedParentRef.name, refs: [] });
    else if (departedParentRef !== undefined) {
      const { kind, node, id } = departedParentRef;
      identities.push({ name: undefined, refs: [{ kind, node, value: id }] });
    }
    if (ports.asks.crewTakenOff(identities)) return refused;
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
  return checkFleet(feed, ports, diagnostics)
    ?? unreadParentLinks(diagnostics, () => unreadFleetLinks(feed, agents, index => parentWalk(agents, index), target));
}

function unreadParentLinks(diagnostics: (error: unknown) => void, read: () => string[]): string | undefined {
  try {
    const names = [...new Set(read())].sort();
    return names.length === 0 ? undefined : `parent links unavailable: ${names.join(", ")}`;
  } catch (error: unknown) {
    diagnostics(error);
    return "the fleet roster could not be checked";
  }
}

function unreadAncestry(feed: Roster, agents: readonly ListedAgent[], ancestry: Ancestry, target: number): string[] {
  const unread = ancestry.chain.map(index => agents[index]!).filter(agent => agent.linksUnreadable === true
    || feed.parentRosterUnread(agent.nodeId, agent.agentId, { includeAway: true })).map(laneName);
  return unread.length > 0 || ancestry.end === "top" ? unread : [laneName(agents[target]!)];
}

function unreadFleetLinks(feed: Roster, agents: readonly ListedAgent[], walk: (index: number) => Ancestry, except?: number): string[] {
  const unread = feed.getRoster().filter(({ nodeId, message }) => feed.parentRosterUnread(nodeId, message.agentId, { includeAway: true }))
    .map(entry => laneName({ ...toGroupable(entry), herdrName: herdrName(entry) }));
  return [...unread, ...agents.flatMap((agent, index) => index !== except && walk(index).end !== "top" ? [laneName(agent)] : [])];
}

function checkFleet(feed: Roster, ports: OrchestratorStop, diagnostics: (error: unknown) => void): string | undefined {
  try {
    const statuses = feed.getFeedStatuses();
    const machines = new Set([...(ports.machines?.() ?? []), ...statuses.map(({ nodeId }) => nodeId)]);
    const unavailable = [...machines].filter(node => !feed.absenceProvenFor(node) || !statuses.some(status => status.nodeId === node
      && status.message.status === "feed-available" && status.message.rosterComplete === true)).sort();
    return unavailable.length === 0 ? undefined : `agent list unavailable: ${unavailable.join(", ")}`;
  } catch (error: unknown) {
    diagnostics(error);
    return "the fleet roster could not be checked";
  }
}
