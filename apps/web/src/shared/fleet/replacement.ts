import { sameLaunchSeat, type LaunchSeat } from "@cairn/contract";

import { machineRosterComplete, selectAgent } from "./derive.ts";
import type { AgentRow, DepartedAgent, FleetSnapshot, SessionAgentRow } from "./model.ts";
import { departureMatchesSelection, type AgentSelection } from "./selection.ts";

/**
 * What the agent route shows once a session replacement is taken into account (CAI-2219).
 *
 * - `agent`: a listed row, either the one the route names or the live end of the replacement
 *   chain from it (`followed`), whose identity every action on the page then uses.
 * - `changing`: the route's launch was replaced and its successor has no session yet, or has not
 *   been listed yet. Nothing is actionable; `departure` is the replaced launch when this browser
 *   saw it leave, and null when only the successor's own link names it.
 * - `departed` and `not-found`: as before, including a replacement whose successor never arrived.
 */
export type AgentRouteTarget =
  | { readonly kind: "agent"; readonly agent: SessionAgentRow; readonly followed: boolean }
  | { readonly kind: "changing"; readonly departure: DepartedAgent | null }
  | { readonly kind: "departed"; readonly departure: DepartedAgent }
  | { readonly kind: "not-found" };

export function resolveAgentRoute(snapshot: FleetSnapshot, selection: AgentSelection): AgentRouteTarget {
  const exact = selectAgent(snapshot, selection);
  if (exact !== null) {
    return { kind: "agent", agent: exact, followed: false };
  }
  const departures = snapshot.departures.filter((departure) => departureMatchesSelection(departure, selection));
  const [departure] = departures;
  if (departure === undefined) {
    const successor = successorNamingRoute(snapshot, selection);
    return successor.kind === "not-found" ? returningSessionTarget(snapshot, selection) : successor;
  }
  // A bare session link that matches several launches names none of them, so it follows nothing.
  return departures.length === 1 ? followReplacement(snapshot, departure) : { kind: "departed", departure };
}

function returningSessionTarget(snapshot: FleetSnapshot, selection: AgentSelection): AgentRouteTarget {
  const { machine, occurrenceId, sessionId, unreadable } = selection;
  if (unreadable === true || machine === undefined || occurrenceId === undefined || !usableSessionId(sessionId)
    || !machineRosterComplete(snapshot, machine)) {
    return { kind: "not-found" };
  }
  const localRows = snapshot.agents.filter((row) => row.machine === machine);
  if (localRows.some((row) => row.occurrenceId === occurrenceId)) {
    return { kind: "not-found" };
  }
  const matches = localRows.filter((row): row is SessionAgentRow => row.sessionId === sessionId);
  const [agent] = matches;
  return agent !== undefined && matches.length === 1
    ? { kind: "agent", agent, followed: true }
    : { kind: "not-found" };
}

function followReplacement(snapshot: FleetSnapshot, routeDeparture: DepartedAgent): AgentRouteTarget {
  const visited = new Set<string>();
  let current = routeDeparture;
  for (;;) {
    visited.add(current.occurrenceId);
    if (!usableLink(current)) {
      // A switch's return may arrive with no link; its conversation still names it.
      return (current.switched === true ? returnedFromSwitch(snapshot, current) : undefined) ?? { kind: "departed", departure: current };
    }
    const target = linkTarget(snapshot, current);
    if (target === undefined) {
      return current.successorMissing === true
        ? { kind: "departed", departure: current }
        : { kind: "changing", departure: routeDeparture };
    }
    if (!sameLaunchSeat(departureSeat(current), target.seat)) {
      return { kind: "departed", departure: current };
    }
    if (target.kind === "listed") {
      return successorTarget(target.agent, current, routeDeparture);
    }
    if (visited.has(target.departure.occurrenceId)) {
      return { kind: "departed", departure: current };
    }
    current = target.departure;
  }
}

function returnedFromSwitch(snapshot: FleetSnapshot, { machine, sessionId }: DepartedAgent): AgentRouteTarget | undefined {
  const matches = snapshot.agents.filter((row): row is SessionAgentRow => row.machine === machine && row.sessionId === sessionId);
  const [agent] = matches;
  return agent !== undefined && matches.length === 1 ? { kind: "agent", agent, followed: true } : undefined;
}

type LinkTarget =
  | { readonly kind: "listed"; readonly agent: AgentRow; readonly seat: LaunchSeat }
  | { readonly kind: "departed"; readonly departure: DepartedAgent; readonly seat: LaunchSeat };

/**
 * The launch a departure's link names, found by identity alone (machine, terminal, occurrence), so a
 * successor that changed seat is found and then refused rather than missed and waited for.
 */
function linkTarget(snapshot: FleetSnapshot, departure: DepartedAgent): LinkTarget | undefined {
  const occurrenceId = departure.replacedBy?.occurrenceId;
  const agent = snapshot.agents.find((candidate) => candidate.machine === departure.machine
    && candidate.id === departure.agentId
    && candidate.occurrenceId === occurrenceId);
  if (agent !== undefined) {
    return { kind: "listed", agent, seat: rowSeat(agent) };
  }
  const departed = snapshot.departures.find((candidate) => candidate.machine === departure.machine
    && candidate.agentId === departure.agentId
    && candidate.occurrenceId === occurrenceId);
  return departed === undefined ? undefined : { kind: "departed", departure: departed, seat: departureSeat(departed) };
}

/** A same-seat successor row both sides agree on: the link's session if it named one, and its own back-link. */
function successorTarget(
  successor: AgentRow,
  predecessor: DepartedAgent,
  routeDeparture: DepartedAgent,
): AgentRouteTarget {
  const linkSession = predecessor.replacedBy?.sessionId;
  const backLink = successor.replaces;
  if (
    (backLink !== undefined && backLink.occurrenceId !== predecessor.occurrenceId)
    || (linkSession !== undefined && successor.sessionId !== linkSession)
  ) {
    return { kind: "departed", departure: predecessor };
  }
  if (successor.sessionId === null) {
    return { kind: "changing", departure: routeDeparture };
  }
  if (!usableSessionId(successor.sessionId) || (successor.sessionId === predecessor.sessionId && predecessor.switched !== true)) {
    return { kind: "departed", departure: predecessor };
  }
  return { kind: "agent", agent: { ...successor, sessionId: successor.sessionId }, followed: true };
}

/**
 * A browser that never saw the departure (a reload, a second tab) still has the successor's own
 * link to the launch it replaced. Only one listed row may claim the route; two name neither.
 */
function successorNamingRoute(snapshot: FleetSnapshot, selection: AgentSelection): AgentRouteTarget {
  if (selection.unreadable === true) {
    return { kind: "not-found" };
  }
  const successors = snapshot.agents.filter((agent) => {
    const replaced = agent.replaces;
    return replaced !== undefined
      && usableSessionId(replaced.sessionId)
      && replaced.sessionId === selection.sessionId
      && (selection.machine === undefined || agent.machine === selection.machine)
      && (selection.occurrenceId === undefined || replaced.occurrenceId === selection.occurrenceId)
      && (selection.agentId === undefined || agent.id === selection.agentId);
  });
  const [successor] = successors;
  if (successor === undefined || successors.length > 1) {
    return { kind: "not-found" };
  }
  if (successor.sessionId === null) {
    return { kind: "changing", departure: null };
  }
  if (!usableSessionId(successor.sessionId) || successor.sessionId === selection.sessionId) {
    return { kind: "not-found" };
  }
  return { kind: "agent", agent: { ...successor, sessionId: successor.sessionId }, followed: true };
}

function rowSeat(row: AgentRow): LaunchSeat {
  return {
    machine: row.machine,
    agentId: row.id,
    paneId: row.paneId,
    name: row.publishedName ?? row.name,
    agentKind: row.agentKind,
  };
}

function departureSeat(departure: DepartedAgent): LaunchSeat {
  return {
    machine: departure.machine,
    agentId: departure.agentId,
    paneId: departure.paneId,
    // The name is the published one only when the departing row was held, which is when the
    // departure took its board slot; otherwise it is the terminal id standing in for a name.
    name: departure.boardIndex === undefined ? undefined : (departure.publishedName ?? departure.name),
    agentKind: departure.agentKind,
  };
}

function usableLink(departure: DepartedAgent): boolean {
  const link = departure.replacedBy;
  return link !== undefined
    && departure.sessionId !== null
    && usableSessionId(departure.sessionId)
    && link.occurrenceId.trim().length > 0
    && link.occurrenceId !== departure.occurrenceId
    && (link.sessionId === undefined
      || (usableSessionId(link.sessionId) && (link.sessionId !== departure.sessionId || departure.switched === true)));
}

function usableSessionId(sessionId: string): boolean {
  return sessionId.trim().length > 0;
}
