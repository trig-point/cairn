import {
  type AgentRow,
  type DepartedAgent,
  type FleetSnapshot,
  type MachineFeed,
  type NeedsYouItem,
  type SessionAgentRow,
} from "./model.ts";
import { retainUnreachableAgents } from "./pendingRows.ts";
import {
  departureMatchesSelection,
  rowMatchesSelection,
  type AgentSelection,
} from "./selection.ts";

function feedsByMachine(snapshot: FleetSnapshot): Map<string, FleetSnapshot["feeds"][number]> {
  return new Map(snapshot.feeds.map((machineFeed) => [machineFeed.machine, machineFeed]));
}

export function machineNamesFromFeeds(feeds: readonly MachineFeed[]): ReadonlyMap<string, string> {
  return new Map(feeds.map((feed) => [feed.machine, feed.machineName ?? feed.machine]));
}

export function hasDuplicateMachineName(nodeId: string, names: ReadonlyMap<string, string>): boolean {
  const name = (names.get(nodeId) ?? nodeId).toLowerCase();
  for (const [otherNode, otherName] of names) {
    if (otherNode !== nodeId && otherName.toLowerCase() === name) return true;
  }
  return false;
}

export function machineRosterComplete(snapshot: FleetSnapshot, machine: string): boolean {
  return snapshot.feeds.some((feed) => feed.machine === machine && feed.feed === "live" && feed.rosterComplete === true)
    && !snapshot.agents.some((agent) => agent.machine === machine && agent.rosterPending === true);
}

export function applyFeeds(snapshot: FleetSnapshot): FleetSnapshot {
  const machineFeeds = feedsByMachine(snapshot);

  return {
    agents: snapshot.agents.map((agent) => {
      const machineFeed = machineFeeds.get(agent.machine);
      if (machineFeed === undefined || machineFeed.feed === "live") {
        return agent;
      }

      return {
        ...agent,
        feed: machineFeed.feed,
        quietSeconds: null,
        asOf: machineFeed.since,
      };
    }),
    feeds: [...snapshot.feeds],
    departures: [...snapshot.departures],
    transport: { ...snapshot.transport },
  };
}

export function dropUnreachable(snapshot: FleetSnapshot): FleetSnapshot {
  const unreachableFeeds = snapshot.feeds.filter(
    (machineFeed) => machineFeed.feed === "unreachable",
  );
  let agents = [...snapshot.agents];
  for (const machineFeed of unreachableFeeds) {
    agents = retainUnreachableAgents(agents, machineFeed);
  }

  return {
    agents,
    feeds: [...snapshot.feeds],
    departures: [...snapshot.departures],
    transport: { ...snapshot.transport },
  };
}

/** A confirmed question or block gives the operator something to act on. */
export function waitsOnYou(agent: AgentRow): agent is SessionAgentRow & { assignment: "question" | "blocked" } {
  return agent.isParentStub !== true
    && agent.sessionId !== null
    && (agent.assignment === "question" || agent.assignment === "blocked");
}

export function needsYouItems(snapshot: FleetSnapshot): NeedsYouItem[] {
  const appliedSnapshot = applyFeeds(snapshot);
  const visibleSnapshot = dropUnreachable(appliedSnapshot);

  return visibleSnapshot.agents
    .filter(waitsOnYou)
    .map((agent) => {
      const stale = agent.feed !== "live";
      return {
        id: agent.id,
        machine: agent.machine,
        sessionId: agent.sessionId,
        agentName: agent.name,
        kind: agent.assignment,
        ageSeconds: agent.quietSeconds,
        stale,
        asOf: stale ? agent.asOf : null,
      };
    });
}

export function fleetForDisplay(snapshot: FleetSnapshot): FleetSnapshot {
  const picture = snapshot.display;
  return picture === undefined ? snapshot : { ...snapshot, agents: [...picture.agents], feeds: [...picture.feeds] };
}

export function needsYouForDisplay(snapshot: FleetSnapshot): NeedsYouItem[] {
  const held = snapshot.display?.heldMachines ?? [];
  return needsYouItems(fleetForDisplay(snapshot)).map((item) => held.includes(item.machine) ? { ...item, stale: item.stale || snapshot.transport.noticeDelay === "finished", asOf: item.asOf ?? snapshot.display?.agents.find((agent) => agent.machine === item.machine && agent.id === item.id)?.asOf ?? null } : item);
}

export function sessionLeaseKeys(
  agents: readonly AgentRow[],
): { readonly nodeId: string; readonly sessionId: string }[] {
  return agents
    .filter((agent): agent is SessionAgentRow => (
      agent.isParentStub !== true && agent.sessionId !== null
    ))
    .map((agent) => ({ nodeId: agent.machine, sessionId: agent.sessionId }));
}

/** A bare session id is a link that names no row, so the first row holding that session answers it. */
export function selectAgent(
  snapshot: FleetSnapshot,
  selection: string | AgentSelection,
): SessionAgentRow | null {
  const resolved = asSelection(selection);
  return snapshot.agents.find(
    (agent): agent is SessionAgentRow => rowMatchesSelection(agent, resolved),
  ) ?? null;
}

export function selectDeparture(
  snapshot: FleetSnapshot,
  selection: string | AgentSelection,
): DepartedAgent | null {
  if (selectAgent(snapshot, selection) !== null) {
    return null;
  }

  const resolved = asSelection(selection);
  return snapshot.departures.find(
    (departure) => departureMatchesSelection(departure, resolved),
  ) ?? null;
}

function asSelection(selection: string | AgentSelection): AgentSelection {
  return typeof selection === "string" ? { sessionId: selection } : selection;
}
