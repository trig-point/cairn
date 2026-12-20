import type { FleetSource } from "./source.js";
import type {
  AgentAssignment,
  AgentLiveness,
  AgentReadings,
  AgentRow,
  FeedState,
  FleetSnapshot,
  MachineFeed,
} from "./model.js";

const droppedSince = "2026-09-03T20:41:00.000Z";
const unreachableSince = "2026-09-03T18:20:00.000Z";

function createAgent(
  id: string,
  name: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  const assignment = overrides.assignment ?? "waiting";
  return {
    id,
    name,
    machine: "orbit",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: assignment === "question" ? `question-${id}` : null,
    liveness: "live",
    assignment,
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

/** A fixture lane names the machine its parent runs on, which the rail groups it under. */
function underParent(
  parentName: string,
  parentMachine: string,
): Pick<AgentRow, "parentId" | "parentRef"> {
  return {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: parentMachine, name: parentName },
  };
}

function createFeed(
  machine: string,
  feed: FeedState = "live",
  since: string | null = null,
): MachineFeed {
  return { machine, feed, since };
}

function createBaseAgents(): AgentRow[] {
  return [
    createAgent("atlas-orch", "atlas-orch", { role: "orchestrator" }),
    createAgent("billing-webhooks", "billing-webhooks", {
      ...underParent("atlas-orch", "orbit"),
      quietSeconds: 3,
    }),
    createAgent("invoice-retry", "invoice-retry", {
      ...underParent("atlas-orch", "orbit"),
      quietSeconds: 240,
    }),
    createAgent("pdf-renderer", "pdf-renderer", {
      ...underParent("atlas-orch", "orbit"),
      quietSeconds: 41,
    }),
    createAgent("nightly-rollup", "nightly-rollup", {
      ...underParent("atlas-orch", "orbit"),
      liveness: "idle",
      quietSeconds: 7_440,
    }),
    createAgent("migrate-sandbox", "migrate-sandbox", {
      ...underParent("atlas-orch", "orbit"),
      quietSeconds: 540,
    }),
    createAgent("sanity-mailer", "sanity-mailer", {
      machine: "foundry",
      ...underParent("atlas-orch", "orbit"),
      quietSeconds: 19,
    }),
    createAgent("lattice-orch", "lattice-orch", {
      machine: "foundry",
      role: "orchestrator",
    }),
    createAgent("schema-cleanup", "schema-cleanup", {
      machine: "foundry",
      ...underParent("lattice-orch", "foundry"),
      quietSeconds: 45,
    }),
    createAgent("docs-gardener", "docs-gardener", {
      machine: "foundry",
      ...underParent("lattice-orch", "foundry"),
      quietSeconds: 90,
    }),
    createAgent("ad-hoc-grep", "ad-hoc-grep", {
      machine: "orbit",
      quietSeconds: 19,
    }),
  ];
}

function createSnapshot(
  agents: AgentRow[],
  feeds: MachineFeed[],
): FleetSnapshot {
  return {
    agents,
    feeds,
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

function createAllLiveSnapshot(): FleetSnapshot {
  return createSnapshot(createBaseAgents(), [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry"),
  ]);
}

function createOneFeedDroppedSnapshot(): FleetSnapshot {
  const agents = createBaseAgents().map((agent) => {
    if (agent.id === "docs-gardener") {
      return {
        ...agent,
        questionId: `question-${agent.id}`,
        liveness: "unknown" as const,
        assignment: "question" as const,
      };
    }
    if (agent.machine === "foundry" || agent.id === "invoice-retry") {
      return {
        ...agent,
        machine: "foundry",
        quietSeconds: null,
        asOf: droppedSince,
        feed: "dropped" as const,
      };
    }
    return agent;
  });

  agents.push(
    createAgent("quarry-lost", "quarry-lost", {
      machine: "quarry",
      quietSeconds: null,
      asOf: unreachableSince,
      feed: "unreachable",
    }),
  );

  return createSnapshot(agents, [
    createFeed("orbit"),
    createFeed("foundry", "dropped", droppedSince),
    createFeed("quarry", "unreachable", unreachableSince),
  ]);
}

function createOneMachineUnreachableSnapshot(): FleetSnapshot {
  const agents = createBaseAgents();
  agents.push(
    createAgent("quarry-lost", "quarry-lost", {
      machine: "quarry",
      quietSeconds: 42,
    }),
  );

  return createSnapshot(agents, [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry", "unreachable", unreachableSince),
  ]);
}

function createOrchestratorWithQuestionSnapshot(): FleetSnapshot {
  const agents = createBaseAgents().map((agent) => (
    agent.id === "invoice-retry"
      ? {
          ...agent,
          questionId: `question-${agent.id}`,
          liveness: "unknown" as const,
          assignment: "question" as const,
        }
      : agent
  ));

  return createSnapshot(agents, [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry"),
  ]);
}

function createStartingLaneSnapshot(): FleetSnapshot {
  const agents = createBaseAgents().map((agent) => (
    agent.id === "invoice-retry"
      ? {
          ...agent,
          sessionId: null,
          liveness: "starting" as const,
          assignment: "waiting" as const,
          quietSeconds: null,
          startingSeconds: 180,
        }
      : agent
  ));

  return createSnapshot(agents, [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry"),
  ]);
}

function createAgentFeedDroppedOnLiveMachineSnapshot(): FleetSnapshot {
  const agents = createBaseAgents().map((agent) => (
    agent.id === "invoice-retry"
      ? {
          ...agent,
          quietSeconds: null,
          asOf: droppedSince,
          feed: "dropped" as const,
        }
      : agent
  ));

  return createSnapshot(agents, [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry"),
  ]);
}

function createUnauthenticatedSnapshot(): FleetSnapshot {
  const snapshot = createAllLiveSnapshot();
  return {
    ...snapshot,
    transport: {
      state: "unauthenticated",
      since: "2026-09-14T10:00:00.000Z",
      reason: "The sidecar refused this sign-in (unauthorized).",
    },
  };
}

interface LargeGroupOptions {
  machine: string;
  questionLaneIndex?: number;
  blockedLaneIndex?: number;
  idleLaneIndex?: number;
}

function createLargeGroup(
  groupId: string,
  laneCount: number,
  options: LargeGroupOptions,
): AgentRow[] {
  const groupAgent = createAgent(groupId, groupId, {
    machine: options.machine,
    role: "orchestrator",
  });
  const lanes: AgentRow[] = [];

  for (let laneIndex = 0; laneIndex < laneCount; laneIndex += 1) {
    let liveness: AgentLiveness = "live";
    let assignment: AgentAssignment = "waiting";
    if (laneIndex === options.questionLaneIndex) {
      liveness = "unknown";
      assignment = "question";
    } else if (laneIndex === options.blockedLaneIndex) {
      liveness = "unknown";
      assignment = "blocked";
    } else if (laneIndex === options.idleLaneIndex) {
      liveness = "idle";
    }

    lanes.push(
      createAgent(`${groupId}-lane-${laneIndex + 1}`, `${groupId}-lane-${laneIndex + 1}`, {
        machine: options.machine,
        ...underParent(groupId, options.machine),
        liveness,
        assignment,
        quietSeconds: 3 + laneIndex * 11,
      }),
    );
  }

  return [groupAgent, ...lanes];
}

function createFleetOf52Snapshot(): FleetSnapshot {
  const agents = [
    ...createLargeGroup("atlas-orch", 6, {
      machine: "orbit",
      questionLaneIndex: 1,
      blockedLaneIndex: 4,
      idleLaneIndex: 3,
    }),
    ...createLargeGroup("harbor-orch", 9, { machine: "orbit" }),
    ...createLargeGroup("meridian-orch", 11, { machine: "orbit" }),
    ...createLargeGroup("kiln-orch", 8, { machine: "orbit" }),
    ...createLargeGroup("tangent-orch", 6, { machine: "foundry" }),
    ...createLargeGroup("lattice-orch", 2, {
      machine: "foundry",
      questionLaneIndex: 1,
    }),
    createAgent("unparented-one", "unparented-one", { quietSeconds: 720 }),
    createAgent("unparented-two", "unparented-two", { quietSeconds: 45 }),
    createAgent("unparented-three", "unparented-three", { quietSeconds: 65 }),
    createAgent("unparented-four", "unparented-four", { quietSeconds: 90 }),
  ];

  return createSnapshot(agents, [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry"),
  ]);
}

/**
 * Every pair the two readings can honestly hold at once.
 *
 * pending and starting never carry a demand, because no frame has named one yet, and the
 * wire only produces unknown liveness alongside a question or a block. The remaining ten
 * pairs are real, and the rail has to paint each one.
 */
const honestReadingPairs: readonly AgentReadings[] = [
  { liveness: "pending", assignment: "waiting" },
  { liveness: "starting", assignment: "waiting" },
  { liveness: "live", assignment: "waiting" },
  { liveness: "live", assignment: "question" },
  { liveness: "live", assignment: "blocked" },
  { liveness: "idle", assignment: "waiting" },
  { liveness: "idle", assignment: "question" },
  { liveness: "idle", assignment: "blocked" },
  { liveness: "unknown", assignment: "question" },
  { liveness: "unknown", assignment: "blocked" },
];

function createEveryReadingPairSnapshot(): FleetSnapshot {
  const orchestrator = createAgent("pairs-orch", "pairs-orch", { role: "orchestrator" });
  const lanes = honestReadingPairs.map((readings) => {
    const laneId = `${readings.liveness}-${readings.assignment}`;
    const hasSession = readings.liveness !== "pending" && readings.liveness !== "starting";
    return createAgent(laneId, laneId, {
      ...underParent("pairs-orch", "orbit"),
      ...readings,
      sessionId: hasSession ? `session-${laneId}` : null,
      quietSeconds: hasSession ? 30 : null,
    });
  });

  return createSnapshot([orchestrator, ...lanes], [
    createFeed("orbit"),
    createFeed("foundry"),
    createFeed("quarry"),
  ]);
}

export type FixtureScenario =
  | "allLive"
  | "oneFeedDropped"
  | "oneMachineUnreachable"
  | "orchestratorWithQuestion"
  | "startingLane"
  | "agentFeedDroppedOnLiveMachine"
  | "unauthenticated"
  | "everyReadingPair"
  | "fleetOf52";

const fixtureScenarios: Readonly<
  Record<FixtureScenario, () => FleetSnapshot>
> = {
  allLive: createAllLiveSnapshot,
  oneFeedDropped: createOneFeedDroppedSnapshot,
  oneMachineUnreachable: createOneMachineUnreachableSnapshot,
  orchestratorWithQuestion: createOrchestratorWithQuestionSnapshot,
  startingLane: createStartingLaneSnapshot,
  agentFeedDroppedOnLiveMachine: createAgentFeedDroppedOnLiveMachineSnapshot,
  unauthenticated: createUnauthenticatedSnapshot,
  everyReadingPair: createEveryReadingPairSnapshot,
  fleetOf52: createFleetOf52Snapshot,
};

export function createFixtureSnapshot(scenario: FixtureScenario): FleetSnapshot {
  return fixtureScenarios[scenario]();
}

function validateFixtureSnapshot(snapshot: FleetSnapshot): void {
  const feedMachines = new Set(snapshot.feeds.map((machineFeed) => machineFeed.machine));
  const agentWithoutFeed = snapshot.agents.find(
    (agent) => !feedMachines.has(agent.machine),
  );

  if (agentWithoutFeed !== undefined) {
    throw new Error(
      `Fixture agent "${agentWithoutFeed.id}" references machine "${agentWithoutFeed.machine}" without a feed.`,
    );
  }
}

export class FixtureFleetSource implements FleetSource {
  readonly scenario: FixtureScenario;
  private currentSnapshot: FleetSnapshot;
  private readonly listeners = new Set<(snapshot: FleetSnapshot) => void>();

  constructor(
    scenario: FixtureScenario = "allLive",
    snapshot: FleetSnapshot = createFixtureSnapshot(scenario),
  ) {
    this.scenario = scenario;
    validateFixtureSnapshot(snapshot);
    this.currentSnapshot = snapshot;
  }

  snapshot(): FleetSnapshot {
    return this.currentSnapshot;
  }

  subscribe(listener: (snapshot: FleetSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  push(snapshot: FleetSnapshot): void {
    validateFixtureSnapshot(snapshot);
    this.currentSnapshot = snapshot;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
