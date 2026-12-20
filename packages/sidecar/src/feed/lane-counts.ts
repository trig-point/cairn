import type { DaemonAgentStatus, MachineLoadSample, PushCheckObservation } from "@cairn/contract/fleet";
import type { GitHubActionsActivity } from "../github-actions.ts";
import type { ReviewCapacityReport } from "../connector-uplink/review-capacity.ts";
import {
  displayedLiveness,
  fleetParentRefFromWire,
  groupFleetAgents,
  isReadyWithoutSession,
  type AgentStateMessage,
  type FleetParentRef,
} from "@cairn/contract";

export type LaneCountInventory = Readonly<{
  nodeId: string;
  complete: boolean;
  agents: readonly AgentStateMessage[];
  sessionId: string | null;
  sequence: number | null;
  retained?: readonly AgentStateMessage[];
}>;

export type LaneCounts = Readonly<{
  machines: readonly Readonly<{ machine: string; liveLanes: number | null }>[];
  total: number | null;
}>;

function laneRow(machine: string, agent: AgentStateMessage) {
  return {
    id: agent.agentId,
    occurrenceId: agent.occurrenceId,
    machine,
    name: agent.name,
    paneId: agent.paneId,
    liveness: agent.state === "running" ? "live" as const : agent.state,
    inputReady: agent.inputReady === true,
    hasWorked: agent.hasWorked === true,
    sessionId: agent.sessionId,
    ...(agent.agentName === undefined ? {} : { agentName: agent.agentName }),
    ...(agent.agentKind === undefined ? {} : { agentKind: agent.agentKind }),
    ...(agent.cairnAgentId === undefined || agent.cairnAgentId === null ? {} : { cairnAgentId: agent.cairnAgentId }),
    ...(agent.cairnAgentIdStatus === undefined ? {} : { cairnAgentIdStatus: agent.cairnAgentIdStatus }),
    ...(agent.parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(agent.parentRef) }),
    ...(agent.role === undefined ? {} : { role: agent.role }),
  };
}

type LaneRow = ReturnType<typeof laneRow> & { identityRef?: FleetParentRef; isParentStub?: boolean };

function parentStub(reference: FleetParentRef): LaneRow {
  const name = reference.kind === "name" ? reference.name : reference.id;
  return {
    id: name,
    occurrenceId: "",
    name,
    machine: reference.node,
    paneId: "",
    liveness: "unknown",
    sessionId: null,
    inputReady: false,
    hasWorked: false,
    identityRef: reference,
    isParentStub: true,
    role: "orchestrator",
  };
}

function lanesByMachine(
  rows: readonly LaneRow[],
  include: (lane: LaneRow) => boolean = (lane) => displayedLiveness(lane) === "live",
): Map<string, Set<LaneRow>> {
  const groups = groupFleetAgents(rows, parentStub);
  const reading = new Map<string, Set<LaneRow>>();
  for (const { lanes } of groups) {
    for (const lane of lanes) {
      if (lane.isParentStub !== true && include(lane)) {
        const known = reading.get(lane.machine) ?? new Set<LaneRow>();
        known.add(lane);
        reading.set(lane.machine, known);
      }
    }
  }
  return reading;
}

function sameLanes(current: ReadonlySet<LaneRow>, withRetained: ReadonlySet<LaneRow>): boolean {
  return current.size === withRetained.size && [...current].every((lane) => withRetained.has(lane));
}

export function countLiveLanes(inventory: readonly LaneCountInventory[]): LaneCounts {
  const rows: LaneRow[] = inventory.flatMap(({ nodeId, agents }) => agents.map((agent) => laneRow(nodeId, agent)));
  const retainedRows: LaneRow[] = inventory.flatMap(({ nodeId, retained }) =>
    retained?.map((agent) => laneRow(nodeId, agent)) ?? []);
  const live = lanesByMachine(rows);
  // A retained child can change whether a parent on another machine counts as a lane.
  const withRetained = retainedRows.length === 0 ? live : lanesByMachine([...rows, ...retainedRows]);
  const empty = new Set<LaneRow>();
  const machines = inventory.map(({ nodeId, complete }) => {
    const current = live.get(nodeId) ?? empty;
    return {
      machine: nodeId,
      liveLanes: complete && sameLanes(current, withRetained.get(nodeId) ?? empty) ? current.size : null,
    };
  });
  let total: number | null = machines.length === 0 ? null : 0;
  for (const { liveLanes } of machines) {
    total = total === null || liveLanes === null ? null : total + liveLanes;
  }
  return { machines, total };
}

export type InventoryActivity = Readonly<{
  sequence: number;
  status: DaemonAgentStatus;
  occurrenceId: string | undefined;
  receivedAt: number;
}>;

export type OccupancyInventory = LaneCountInventory & Readonly<{
  receivedAt: number | undefined;
  activity: ReadonlyMap<string, InventoryActivity>;
  launches: Readonly<{ incomplete: boolean; credits: ReadonlyMap<string, string> }>;
  launchRevision: number;
}>;
export type LoadObservation = Readonly<{ sessionId: string; receivedAt: number; sample: MachineLoadSample }>;

function freshLoad(observation: LoadObservation | undefined, ageMs: number | null, maxAgeMs: number): MachineLoadSample | null {
  return observation !== undefined && ageMs !== null && ageMs <= maxAgeMs ? observation.sample : null;
}

export function laneLoadAllowsStart(observation: LoadObservation | undefined, now: number, maxAgeMs: number): boolean | undefined {
  const load = freshLoad(observation, observation === undefined ? null : now - observation.receivedAt, maxAgeMs);
  if (load === null) return undefined;
  // Load average counts runnable work, so its saturation point scales with the CPU count.
  if (!load.loadAverageUnsupported) {
    if (load.loadAverage === null || load.cpuCount === null) return undefined;
    return load.loadAverage[0] < load.cpuCount;
  }
  return load.cpuBusy === null ? undefined : load.cpuBusy < 1;
}

function occupied(live: ReadonlySet<LaneRow>, all: ReadonlySet<LaneRow>, credits: ReadonlyMap<string, string>): Set<string> {
  return new Set([
    ...credits.keys(),
    ...[...live].map(({ occurrenceId }) => occurrenceId),
    ...[...all].filter(isReadyWithoutSession).map(({ occurrenceId }) => occurrenceId),
  ]);
}

function activityCount<Reading>(
  readings: readonly Reading[],
  status: (reading: Reading) => DaemonAgentStatus,
  active: (status: DaemonAgentStatus) => boolean,
): number | null {
  let count = 0;
  for (const reading of readings) {
    const current = status(reading);
    if (current === "unknown") return null;
    if (active(current)) count += 1;
  }
  return count;
}

function nodeOccupancy(
  inventory: OccupancyInventory,
  laneSets: { live: ReadonlySet<LaneRow>; retainedLive: ReadonlySet<LaneRow>; all: ReadonlySet<LaneRow>; retainedAll: ReadonlySet<LaneRow> },
  fresh: boolean,
  activityIsFresh: (reading: { receivedAt: number }) => boolean,
) {
  const { live, retainedLive, all, retainedAll } = laneSets;
  const { incomplete, credits } = inventory.launches;
  const current = occupied(live, all, credits);
  const possible = occupied(retainedLive, retainedAll, credits);
  const slotOccupancy = fresh && !incomplete && current.size === possible.size
    && [...current].every((occurrenceId) => possible.has(occurrenceId)) ? current.size : null;
  const status = (reading: InventoryActivity | undefined) =>
    reading !== undefined && activityIsFresh(reading) ? reading.status : "unknown";
  return {
    liveLanes: fresh && sameLanes(live, retainedLive) ? live.size : null,
    liveAgents: fresh ? inventory.activity.size : null,
    activeAgents: fresh ? activityCount([...inventory.activity.values()], status, (value) => value === "working") : null,
    blockedAgents: fresh ? activityCount([...inventory.activity.values()], status, (value) => value === "blocked") : null,
    activitySequence: fresh ? [...inventory.activity.values()].reduce(
      (sequence, reading) => Math.max(sequence, reading.sequence), inventory.sequence ?? 0,
    ) : null,
    idleLanes: fresh && sameLanes(all, retainedAll)
      ? activityCount([...all], (row) => status(inventory.activity.get(row.paneId)), (value) => value === "idle" || value === "done")
      : null,
    slotOccupancy,
    occupiedIds: slotOccupancy === null ? [] : [...current],
    launchCredits: slotOccupancy === null ? [] : [...credits].map(([occurrenceId, requestId]) => ({ occurrenceId, requestId })),
  };
}

export function inventoryIsFresh(receivedAt: number | undefined, now: number, maxInventoryAge: number): boolean {
  return receivedAt !== undefined && now - receivedAt <= maxInventoryAge;
}

export function readFleetOccupancy(
  inventory: readonly OccupancyInventory[],
  loads: readonly (readonly [string, LoadObservation])[],
  now: number,
  maxInventoryAge: number,
  maxLoadAge: number,
  pushChecks: readonly (readonly [string, PushCheckObservation])[] = [],
  maxPushCheckAge = maxLoadAge,
) {
  const fresh = (entry: OccupancyInventory): boolean => entry.complete && inventoryIsFresh(entry.receivedAt, now, maxInventoryAge);
  const rows = inventory.flatMap((entry) => fresh(entry) ? entry.agents.map((agent) => laneRow(entry.nodeId, agent)) : []);
  const retained = inventory.flatMap((entry) =>
    [...(entry.retained ?? []), ...(fresh(entry) ? [] : entry.agents)].map((agent) => laneRow(entry.nodeId, agent)));
  const withRetained = [...rows, ...retained];
  const live = lanesByMachine(rows);
  const retainedLive = lanesByMachine(withRetained);
  const all = lanesByMachine(rows, (row) => row.sessionId !== null || row.hasWorked || row.inputReady);
  const retainedAll = lanesByMachine(withRetained, (row) => row.sessionId !== null || row.hasWorked || row.inputReady);
  const empty = new Set<LaneRow>();
  const versions = Object.fromEntries(inventory.map((entry) => [entry.nodeId, {
    sessionId: entry.sessionId, sequence: entry.sequence, complete: fresh(entry),
    ageMs: entry.receivedAt === undefined ? null : now - entry.receivedAt,
  }]));
  const readings = new Map(inventory.map((entry) => [entry.nodeId, nodeOccupancy(entry, {
    live: live.get(entry.nodeId) ?? empty, retainedLive: retainedLive.get(entry.nodeId) ?? empty,
    all: all.get(entry.nodeId) ?? empty, retainedAll: retainedAll.get(entry.nodeId) ?? empty,
  }, fresh(entry), ({ receivedAt }) => now - receivedAt <= maxInventoryAge)]));
  const owners = new Map<string, string>();
  const conflicting = new Set<string>();
  for (const [nodeId, reading] of readings) {
    for (const occurrenceId of reading.occupiedIds) {
      const owner = owners.get(occurrenceId);
      if (owner === undefined) owners.set(occurrenceId, nodeId);
      else if (owner !== nodeId) {
        conflicting.add(owner);
        conflicting.add(nodeId);
      }
    }
  }
  const loadsByNode = new Map(loads);
  const pushChecksByNode = new Map(pushChecks);
  const nodeIds = new Set([...readings.keys(), ...loadsByNode.keys(), ...pushChecksByNode.keys()]);
  const nodes = Object.fromEntries([...nodeIds].map((nodeId) => {
    const observation = loadsByNode.get(nodeId);
    const ageMs = observation === undefined ? null : now - observation.receivedAt;
    const load = freshLoad(observation, ageMs, maxLoadAge);
    const pushCheck = pushChecksByNode.get(nodeId);
    const pushCheckAgeMs = pushCheck === undefined ? null : now - pushCheck.receivedAt;
    const recentPushChecks = pushCheckAgeMs !== null && pushCheckAgeMs <= maxPushCheckAge ? pushCheck?.sample : undefined;
    const { liveLanes = null, liveAgents = null, activeAgents = null, blockedAgents = null, activitySequence = null, idleLanes = null, slotOccupancy = null, launchCredits = [] } = readings.get(nodeId) ?? {};
    return [nodeId, {
      liveLanes, liveAgents, activeAgents, blockedAgents, activitySequence, idleLanes,
      slotOccupancy: conflicting.has(nodeId) ? null : slotOccupancy,
      launchCredits: conflicting.has(nodeId) ? [] : launchCredits,
      load, loadAgeMs: ageMs, loadSessionId: observation?.sessionId ?? null, loadSequence: observation?.sample.sequence ?? null,
      loadUnavailable: load !== null ? null : observation === undefined ? "missing" : "expired",
      runningPushChecks: recentPushChecks?.count ?? null,
      pushCheckUnavailable: recentPushChecks === undefined ? (pushCheck === undefined ? "missing" : "expired") : recentPushChecks.unavailable,
      pushCheckAgeMs,
      pushCheckSequence: pushCheck?.sample.sequence ?? null,
      pushCheckSessionId: pushCheck?.sessionId ?? null,
    }];
  }));
  return { nodes, versions, launchRevision: inventory[0]?.launchRevision ?? 0 };
}

type FleetOccupancy = ReturnType<typeof readFleetOccupancy>;

type ActionsActivity = ReturnType<GitHubActionsActivity["read"]>;
export type FleetOccupancyReport = FleetOccupancy & {
  nodes: Record<string, FleetOccupancy["nodes"][string] & {
    githubActions: ActionsActivity["nodes"][string];
    reviewCapacity: ReviewCapacityReport;
  }>;
  githubActions: ActionsActivity["fleet"];
};
