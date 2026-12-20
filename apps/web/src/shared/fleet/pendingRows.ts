import { fleetParentRefKey, type FleetParentRef } from "@cairn/contract";

import { agentIdentityRef, type AgentRow, type MachineFeed } from "./model.ts";

/**
 * A machine whose feed is unreachable keeps only what the browser still knows first-hand: the rows
 * it spawned itself, and whatever stands in for their parent. A parent on the OTHER machine is left
 * to the rollup, which can see that machine's rows.
 */
export function retainUnreachableAgents(
  agents: readonly AgentRow[],
  machineFeed: MachineFeed,
): AgentRow[] {
  const parentRefsByKey = new Map<string, FleetParentRef>();
  for (const agent of agents) {
    if (agent.machine !== machineFeed.machine
      || agent.liveness !== "pending"
      || agent.role === "director"
      || agent.parentRef === undefined
      || agent.parentRef.node !== machineFeed.machine) {
      continue;
    }
    parentRefsByKey.set(fleetParentRefKey(agent.parentRef), agent.parentRef);
  }
  // A row already on this machine answers the reference itself, whether or not it became a stub,
  // so synthesizing one as well would put two rows on the same identity.
  const machineIdentityKeys = new Set(
    agents
      .filter((agent) => agent.machine === machineFeed.machine)
      .map((agent) => fleetParentRefKey(agentIdentityRef(agent))),
  );
  const answeredKeys = new Set<string>();
  const nextAgents: AgentRow[] = [];

  for (const agent of agents) {
    if (agent.machine !== machineFeed.machine) {
      nextAgents.push(agent);
      continue;
    }
    if (agent.liveness === "pending") {
      nextAgents.push(withMachineFeed(agent, machineFeed));
      continue;
    }
    const identityKey = fleetParentRefKey(agentIdentityRef(agent));
    if (parentRefsByKey.has(identityKey)) {
      answeredKeys.add(identityKey);
      nextAgents.push(createParentStub(agent, machineFeed));
    }
  }

  for (const [parentKey, parentRef] of parentRefsByKey) {
    if (!answeredKeys.has(parentKey) && !machineIdentityKeys.has(parentKey)) {
      nextAgents.push(createSyntheticParentStub(parentRef, machineFeed));
    }
  }

  return nextAgents;
}

function withMachineFeed(agent: AgentRow, machineFeed: MachineFeed): AgentRow {
  return {
    ...agent,
    quietSeconds: null,
    asOf: machineFeed.since,
    feed: machineFeed.feed,
  };
}

function createParentStub(agent: AgentRow, machineFeed: MachineFeed): AgentRow {
  // The stub stands in for a parent, so it must not carry a parent of its own into the rollup.
  const withoutParent = { ...agent };
  delete withoutParent.parentRef;
  return {
    ...withMachineFeed(withoutParent, machineFeed),
    parentId: null,
    liveness: "unknown",
    assignment: "waiting",
    quietSecondsUnavailableReason: "unknown",
    isParentStub: true,
  };
}

function createSyntheticParentStub(
  parentRef: FleetParentRef,
  machineFeed: MachineFeed,
): AgentRow {
  const referenced = parentRef.kind === "name" ? parentRef.name : parentRef.id;
  const stubKey = fleetParentRefKey(parentRef);
  return {
    id: referenced,
    name: `${referenced} (${parentRef.node})`,
    machine: parentRef.node,
    parentId: null,
    identityRef: parentRef,
    sessionId: `parent-stub-${stubKey}`,
    paneId: `parent-stub-${stubKey}`,
    questionId: null,
    liveness: "unknown",
    assignment: "waiting",
    quietSeconds: null,
    asOf: machineFeed.since,
    feed: machineFeed.feed,
    isParentStub: true,
  };
}
