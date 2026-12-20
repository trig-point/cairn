import { useState } from "react";

import type { Meta, StoryObj } from "@storybook/react-vite";

import {
  fleetParentRefKey,
  type AgentFeedStatusMessage,
  type AgentStateMessage,
} from "@cairn/contract";

import { FleetRail } from "./FleetRail.js";
import { StuckRowActions, type StuckRowActionsProps } from "./StuckRowActions.js";
import { railWidthBounds } from "../../../shared/railWidth.js";
import {
  reduceFleetMessage,
  type FleetFeedMessage,
} from "../../../shared/fleet/liveMapper.js";
import type { FleetSnapshot } from "../../../shared/fleet/model.js";
import { LiveFleetSource } from "../../../shared/fleet/liveSource.js";
import type { AgentSelection } from "../../../shared/fleet/selection.js";
import type {
  AgentReadings,
  AgentRow,
  FeedState,
  MachineFeed,
} from "../types.js";

const meta = {
  title: "Fleet/FleetRail",
  component: FleetRail,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof FleetRail>;

export default meta;

type Story = StoryObj<typeof meta>;

const staleTimestamp = "2026-09-02T20:41:00.000Z";
function createRow(
  id: string,
  name: string,
  overrides: Partial<AgentRow> = {},
): AgentRow {
  return {
    id,
    name,
    machine: "atlas",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "live",
    assignment: "waiting",
    quietSeconds: 12,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

/** A story lane names the machine its parent runs on, which the rail groups it under. */
function under(parentName: string, parentMachine: string): Pick<AgentRow, "parentId" | "parentRef"> {
  return {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: parentMachine, name: parentName },
  };
}

function groupOf(parentMachine: string, parentName: string): string {
  return fleetParentRefKey({ kind: "name", node: parentMachine, name: parentName });
}

function createLiveFeed(machine: string): MachineFeed {
  return { machine, feed: "live", since: null };
}

function createReadingRows(label: string, readings: AgentReadings): AgentRow[] {
  const groupId = `${label}-orch`;
  return [
    createRow(groupId, groupId, { ...readings, quietSeconds: 90 }),
    createRow(`${label}-lane`, `${label}-lane`, {
      ...under(groupId, "atlas"),
      ...readings,
      quietSeconds: 120,
    }),
  ];
}

type ScaleGroupOptions = Readonly<{
  staleLaneIndexes?: readonly number[];
  questionLaneIndexes?: readonly number[];
  blockedLaneIndexes?: readonly number[];
  idleLaneIndexes?: readonly number[];
  staleMachine?: string;
  orchestratorFeed?: FeedState;
  orchestratorAsOf?: string | null;
}>;

/** Scale-story lanes carry the pair a wire frame would have produced for that lane. */
function laneReadingsFor(
  lane: { isQuestion: boolean; isBlocked: boolean; isIdle: boolean },
): AgentReadings {
  if (lane.isQuestion) {
    return { liveness: "unknown", assignment: "question" };
  }
  if (lane.isBlocked) {
    return { liveness: "unknown", assignment: "blocked" };
  }
  if (lane.isIdle) {
    return { liveness: "idle", assignment: "waiting" };
  }
  return { liveness: "live", assignment: "waiting" };
}

function createScaleGroupRows(
  groupId: string,
  machine: string,
  laneCount: number,
  options: ScaleGroupOptions = {},
): AgentRow[] {
  const staleLaneIndexes = new Set(options.staleLaneIndexes ?? []);
  const questionLaneIndexes = new Set(options.questionLaneIndexes ?? []);
  const blockedLaneIndexes = new Set(options.blockedLaneIndexes ?? []);
  const idleLaneIndexes = new Set(options.idleLaneIndexes ?? []);
  const rows = [
    createRow(groupId, groupId, {
      machine,
      feed: options.orchestratorFeed ?? "live",
      asOf: options.orchestratorAsOf ?? null,
      quietSeconds: options.orchestratorFeed === "live" || options.orchestratorFeed === undefined ? 12 : null,
    }),
  ];

  for (let laneIndex = 0; laneIndex < laneCount; laneIndex += 1) {
    const isStale = staleLaneIndexes.has(laneIndex);
    const laneReadings = laneReadingsFor({
      isQuestion: questionLaneIndexes.has(laneIndex),
      isBlocked: blockedLaneIndexes.has(laneIndex),
      isIdle: idleLaneIndexes.has(laneIndex),
    });
    rows.push(
      createRow(`${groupId}-lane-${laneIndex + 1}`, `${groupId}-lane-${laneIndex + 1}`, {
        machine: isStale ? options.staleMachine ?? "foundry" : machine,
        ...under(groupId, machine),
        ...laneReadings,
        quietSeconds: isStale ? null : 3 + laneIndex * 11,
        asOf: isStale ? staleTimestamp : null,
        feed: isStale ? "dropped" : "live",
      }),
    );
  }

  return rows;
}

const homeRows: AgentRow[] = [
  createRow("atlas-orch", "atlas-orch", {
    machine: "orbit",
    quietSeconds: 12,
  }),
  createRow("billing-webhooks", "billing-webhooks", {
    machine: "orbit",
    ...under("atlas-orch", "orbit"),
    quietSeconds: 3,
  }),
  createRow("invoice-retry", "invoice-retry", {
    machine: "orbit",
    ...under("atlas-orch", "orbit"),
    liveness: "unknown",
    assignment: "question",
    quietSeconds: 240,
  }),
  createRow("pdf-renderer", "pdf-renderer", {
    machine: "orbit",
    ...under("atlas-orch", "orbit"),
    quietSeconds: 41,
  }),
  createRow("nightly-rollup", "nightly-rollup", {
    machine: "orbit",
    ...under("atlas-orch", "orbit"),
    liveness: "idle",
    assignment: "waiting",
    quietSeconds: 7440,
  }),
  createRow("migrate-sandbox", "migrate-sandbox", {
    machine: "orbit",
    ...under("atlas-orch", "orbit"),
    liveness: "unknown",
    assignment: "blocked",
    quietSeconds: 540,
  }),
  createRow("sanity-mailer", "sanity-mailer", {
    machine: "foundry",
    ...under("atlas-orch", "orbit"),
    asOf: staleTimestamp,
    feed: "dropped",
    quietSeconds: null,
  }),
  createRow("lattice-orch", "lattice-orch", {
    machine: "foundry",
    asOf: staleTimestamp,
    feed: "dropped",
    quietSeconds: null,
  }),
  createRow("schema-cleanup", "schema-cleanup", {
    machine: "foundry",
    ...under("lattice-orch", "foundry"),
    asOf: staleTimestamp,
    feed: "dropped",
    quietSeconds: null,
  }),
  createRow("docs-gardener", "docs-gardener", {
    machine: "foundry",
    ...under("lattice-orch", "foundry"),
    asOf: staleTimestamp,
    feed: "dropped",
    liveness: "unknown",
    assignment: "question",
    quietSeconds: null,
  }),
  createRow("ad-hoc-grep", "ad-hoc-grep", {
    machine: "orbit",
    quietSeconds: 19,
  }),
];

const homeMachineFeeds: MachineFeed[] = [
  createLiveFeed("orbit"),
  { machine: "foundry", feed: "dropped", since: "16:41" },
  { machine: "quarry", feed: "unreachable", since: "14:20" },
];

const scaleRows: AgentRow[] = [
  ...createScaleGroupRows("atlas-orch", "orbit", 6, {
    questionLaneIndexes: [1],
    blockedLaneIndexes: [4],
    idleLaneIndexes: [3],
    staleLaneIndexes: [5],
  }),
  ...createScaleGroupRows("harbor-orch", "orbit", 9, {
    staleLaneIndexes: [8],
  }),
  ...createScaleGroupRows("meridian-orch", "orbit", 11),
  ...createScaleGroupRows("kiln-orch", "orbit", 8),
  ...createScaleGroupRows("tangent-orch", "foundry", 6, {
    staleLaneIndexes: [0, 1, 2, 3, 4, 5],
    orchestratorFeed: "dropped",
    orchestratorAsOf: staleTimestamp,
  }),
  ...createScaleGroupRows("lattice-orch", "foundry", 2, {
    staleLaneIndexes: [0, 1],
    questionLaneIndexes: [1],
    orchestratorFeed: "dropped",
    orchestratorAsOf: staleTimestamp,
  }),
  createRow("unparented-one", "unparented-one", {
    machine: "orbit",
    quietSeconds: 720,
  }),
  createRow("unparented-two", "unparented-two", {
    machine: "orbit",
    quietSeconds: 45,
  }),
  createRow("unparented-three", "unparented-three", {
    machine: "orbit",
    quietSeconds: 65,
  }),
  createRow("unparented-four", "unparented-four", {
    machine: "orbit",
    quietSeconds: 90,
  }),
];

const scaleMachineFeeds: MachineFeed[] = [
  createLiveFeed("orbit"),
  { machine: "foundry", feed: "dropped", since: "16:41" },
  { machine: "quarry", feed: "unreachable", since: "14:20" },
];

const twoMachineRows: AgentRow[] = [
  createRow("orbit-orch", "orbit-orch", { machine: "orbit" }),
  createRow("orbit-lane", "orbit-lane", {
    machine: "orbit",
    ...under("orbit-orch", "orbit"),
  }),
  createRow("orbit-free-lane", "orbit-free-lane", {
    machine: "orbit",
    ...under("orbit-orch", "orbit"),
  }),
  createRow("foundry-orch", "foundry-orch", { machine: "foundry" }),
  createRow("foundry-lane", "foundry-lane", {
    machine: "foundry",
    ...under("foundry-orch", "foundry"),
  }),
];

const groupHeaderExpansionId = groupOf("atlas", "atlas-orchestrator");
const groupHeaderRows: AgentRow[] = [
  createRow("group-header-orchestrator", "atlas-orchestrator"),
  createRow("group-header-lane", "group-header-lane", {
    ...under("atlas-orchestrator", "atlas"),
  }),
];
const groupHeaderStoryArgs = {
  machineFeeds: [createLiveFeed("atlas")],
  rows: groupHeaderRows,
};
const unavailableGroupRows: AgentRow[] = [
  createRow("unavailable-orchestrator", "unavailable-orchestrator", { sessionId: null }),
  createRow("unavailable-lane", "unavailable-lane", {
    ...under("unavailable-orchestrator", "atlas"),
  }),
];

function GroupHeaderStory({
  initiallyExpanded,
  railWidth,
}: Readonly<{
  initiallyExpanded: boolean;
  railWidth: number;
}>): React.JSX.Element {
  const [expandedGroupIds, setExpandedGroupIds] = useState<string[]>(() => (
    initiallyExpanded ? [groupHeaderExpansionId] : []
  ));
  const [selection, setSelection] = useState<AgentSelection | null>(null);

  const handleGroupToggle = (groupId: string, isExpanded: boolean): void => {
    setExpandedGroupIds((currentGroupIds) => {
      const nextGroupIds = new Set(currentGroupIds);
      if (isExpanded) {
        nextGroupIds.add(groupId);
      } else {
        nextGroupIds.delete(groupId);
      }
      return [...nextGroupIds];
    });
  };

  return (
    <div className="min-h-[520px] w-[360px] bg-bg">
      <FleetRail
        expandedGroupIds={expandedGroupIds}
        machineFeeds={[createLiveFeed("atlas")]}
        onAgentSelect={(nextSelection) => setSelection(nextSelection)}
        onGroupToggle={handleGroupToggle}
        railWidth={railWidth}
        rows={groupHeaderRows}
        selection={selection}
      />
      <output data-selected-session={selection?.sessionId ?? "none"} data-testid="group-header-selected" />
    </div>
  );
}

export const GroupHeaderFullExpanded: Story = {
  args: groupHeaderStoryArgs,
  render: () => <GroupHeaderStory initiallyExpanded railWidth={railWidthBounds.default} />,
};

export const GroupHeaderFullCollapsed: Story = {
  args: groupHeaderStoryArgs,
  render: () => <GroupHeaderStory initiallyExpanded={false} railWidth={railWidthBounds.default} />,
};

export const GroupHeaderNarrowExpanded: Story = {
  args: groupHeaderStoryArgs,
  render: () => <GroupHeaderStory initiallyExpanded railWidth={railWidthBounds.minimum} />,
};

export const GroupHeaderNarrowCollapsed: Story = {
  args: groupHeaderStoryArgs,
  render: () => <GroupHeaderStory initiallyExpanded={false} railWidth={railWidthBounds.minimum} />,
};

export const GroupHeaderUnavailable: Story = {
  args: {
    expandedGroupIds: [groupOf("atlas", "unavailable-orchestrator")],
    machineFeeds: [createLiveFeed("atlas")],
    rows: unavailableGroupRows,
  },
};

export const LiveLive: Story = {
  args: {
    rows: createReadingRows("live", { liveness: "live", assignment: "waiting" }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "live-orch")],
  },
};

const stuckRows: AgentRow[] = [
  createRow("stuck-orch", "stuck-orch", { machine: "atlas" }),
  createRow("stuck-lane", "stuck-lane", {
    ...under("stuck-orch", "atlas"),
    sessionId: null,
    liveness: "starting",
    assignment: "waiting",
    quietSeconds: null,
    startingSeconds: 180,
  }),
];

function stuckStory(actions: Omit<StuckRowActionsProps, "occurrenceId" | "onKill" | "onForget">): Story {
  return {
    args: {
      rows: stuckRows,
      machineFeeds: [createLiveFeed("atlas")],
      expandedGroupIds: [groupOf("atlas", "stuck-orch")],
      renderStuckActions: (row) => (
        <StuckRowActions {...actions} occurrenceId={row.occurrenceId} onKill={() => undefined} onForget={() => undefined} />
      ),
    },
  };
}

export const StuckIdle: Story = stuckStory({
  kill: { canKill: true, busy: false, notice: null },
  forget: { canForget: true, busy: false, notice: null },
});

export const StuckBusy: Story = stuckStory({
  kill: { canKill: false, busy: true, notice: "kill sent; waiting for the pane to close" },
  forget: { canForget: true, busy: false, notice: null },
});

export const StuckRefused: Story = stuckStory({
  kill: { canKill: true, busy: false, notice: "kill did not go through: the request was refused" },
  forget: { canForget: true, busy: false, notice: null },
});

export const StuckDone: Story = stuckStory({
  kill: { canKill: false, busy: false, notice: null },
  forget: { canForget: false, busy: false, notice: "pane closed" },
});

export const ReadyStartingNoSession: Story = {
  args: {
    rows: [
      createRow("ready-orch", "ready-orch", { machine: "atlas" }),
      createRow("ready-lane", "ready-lane", {
        ...under("ready-orch", "atlas"),
        agentKind: "codex",
        sessionId: null,
        liveness: "starting",
        assignment: "waiting",
        quietSeconds: null,
        startingSeconds: 180,
        inputReady: true,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "ready-orch")],
  },
};

/** A sessionless Codex lane that has finished a turn: herdr never reported its session (CAI-2129). */
export const WorkedStartingNoSession: Story = {
  args: {
    rows: [
      createRow("worked-orch", "worked-orch", { machine: "atlas" }),
      createRow("worked-lane", "worked-lane", {
        ...under("worked-orch", "atlas"),
        agentKind: "codex",
        sessionId: null,
        liveness: "starting",
        assignment: "waiting",
        quietSeconds: null,
        startingSeconds: 180,
        inputReady: true,
        hasWorked: true,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "worked-orch")],
  },
};

export const LiveIdle: Story = {
  args: {
    rows: createReadingRows("idle", { liveness: "idle", assignment: "waiting" }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "idle-orch")],
  },
};

export const LiveQuestion: Story = {
  args: {
    rows: createReadingRows("question", { liveness: "unknown", assignment: "question" }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "question-orch")],
  },
};

export const LiveBlocked: Story = {
  args: {
    rows: createReadingRows("blocked", { liveness: "unknown", assignment: "blocked" }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "blocked-orch")],
  },
};

export const LiveLiveWithQuestion: Story = {
  args: {
    rows: createReadingRows("live-question", {
      liveness: "live",
      assignment: "question",
    }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "live-question-orch")],
  },
};

export const LiveLiveWithBlock: Story = {
  args: {
    rows: createReadingRows("live-blocked", {
      liveness: "live",
      assignment: "blocked",
    }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "live-blocked-orch")],
  },
};

export const IdleWithQuestion: Story = {
  args: {
    rows: createReadingRows("idle-question", {
      liveness: "idle",
      assignment: "question",
    }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "idle-question-orch")],
  },
};

export const IdleWithBlock: Story = {
  args: {
    rows: createReadingRows("idle-blocked", {
      liveness: "idle",
      assignment: "blocked",
    }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "idle-blocked-orch")],
  },
};

export const StartingLiveness: Story = {
  args: {
    rows: createReadingRows("starting", {
      liveness: "starting",
      assignment: "waiting",
    }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "starting-orch")],
  },
};

export const NarrowLiveWithQuestion: Story = {
  args: {
    rows: createReadingRows("narrow-live-question", {
      liveness: "live",
      assignment: "question",
    }),
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "narrow-live-question-orch")],
    railWidth: railWidthBounds.minimum,
  },
};

export const PendingSpawn: Story = {
  args: {
    rows: [
      createRow("atlas-orch", "atlas-orch", { machine: "orbit" }),
      createRow("child-agent", "child-agent", {
        machine: "orbit",
        ...under("atlas-orch", "orbit"),
        liveness: "pending",
        assignment: "waiting",
        quietSeconds: null,
      }),
    ],
    machineFeeds: [createLiveFeed("orbit")],
    expandedGroupIds: [groupOf("orbit", "atlas-orch")],
  },
};

export const StaleRow: Story = {
  args: {
    rows: [
      createRow("stale-orch", "stale-orch", {
        machine: "foundry",
        feed: "dropped",
        asOf: staleTimestamp,
        quietSeconds: null,
      }),
      createRow("stale-lane", "stale-lane", {
        machine: "foundry",
        ...under("stale-orch", "foundry"),
        feed: "dropped",
        asOf: staleTimestamp,
        quietSeconds: null,
      }),
    ],
    machineFeeds: [{ machine: "foundry", feed: "dropped", since: "16:41" }],
    expandedGroupIds: [groupOf("foundry", "stale-orch")],
  },
};

export const FrozenRollup: Story = {
  args: {
    rows: [
      createRow("frozen-orch", "frozen-orch", {
        machine: "foundry",
        feed: "dropped",
        asOf: staleTimestamp,
        quietSeconds: null,
      }),
      createRow("frozen-question", "frozen-question", {
        machine: "foundry",
        ...under("frozen-orch", "foundry"),
        feed: "dropped",
        asOf: staleTimestamp,
        liveness: "unknown",
        assignment: "question",
        quietSeconds: null,
      }),
      createRow("frozen-blocked", "frozen-blocked", {
        machine: "foundry",
        ...under("frozen-orch", "foundry"),
        feed: "dropped",
        asOf: staleTimestamp,
        liveness: "unknown",
        assignment: "blocked",
        quietSeconds: null,
      }),
    ],
    machineFeeds: [{ machine: "foundry", feed: "dropped", since: "16:41" }],
    expandedGroupIds: [],
  },
};

export const DroppedOrchestratorCollapsed: Story = {
  args: {
    rows: [
      createRow("dropped-orch", "dropped-orch", {
        machine: "foundry",
        feed: "dropped",
        asOf: staleTimestamp,
        quietSeconds: null,
      }),
      createRow("dropped-live-lane", "dropped-live-lane", {
        machine: "orbit",
        ...under("dropped-orch", "foundry"),
        quietSeconds: 246,
      }),
      createRow("dropped-stale-lane", "dropped-stale-lane", {
        machine: "foundry",
        ...under("dropped-orch", "foundry"),
        feed: "dropped",
        asOf: staleTimestamp,
        quietSeconds: null,
      }),
    ],
    machineFeeds: [
      createLiveFeed("orbit"),
      { machine: "foundry", feed: "dropped", since: "16:41" },
    ],
    expandedGroupIds: [],
  },
};

export const UnparentedGroup: Story = {
  args: {
    rows: [
      createRow("unparented-lane", "unparented-lane", {
        quietSeconds: 19,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: ["unparented"],
  },
};

export const NarrowUnparentedGroup: Story = {
  args: {
    rows: [
      createRow("unparented-lane", "unparented-lane", {
        quietSeconds: 19,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: ["unparented"],
    railWidth: railWidthBounds.minimum,
  },
};

export const UnreachableMachineFeed: Story = {
  args: {
    rows: [
      createRow("live-orch", "live-orch", {
        machine: "atlas",
      }),
      createRow("live-lane", "live-lane", {
        machine: "quarry",
        ...under("live-orch", "atlas"),
        feed: "unreachable",
        asOf: "2026-09-02T17:40:00.000Z",
        quietSeconds: null,
      }),
    ],
    machineFeeds: [
      createLiveFeed("atlas"),
      { machine: "quarry", feed: "unreachable", since: "13:40" },
    ],
    expandedGroupIds: [groupOf("atlas", "live-orch")],
  },
};

export const PendingOnUnreachableMachine: Story = {
  args: {
    rows: [
      createRow("live-orch", "live-orch", {
        machine: "atlas",
      }),
      createRow("pending-lane", "pending-lane", {
        machine: "quarry",
        ...under("live-orch", "atlas"),
        liveness: "pending",
        assignment: "waiting",
        feed: "unreachable",
        asOf: "2026-09-02T17:40:00.000Z",
        quietSeconds: null,
      }),
    ],
    machineFeeds: [
      createLiveFeed("atlas"),
      { machine: "quarry", feed: "unreachable", since: "13:40" },
    ],
    expandedGroupIds: [groupOf("atlas", "live-orch")],
  },
};

export const PendingUnderUnreachableParent: Story = {
  args: {
    rows: [
      createRow("parent-agent", "parent-agent", {
        machine: "quarry",
        feed: "unreachable",
        asOf: "2026-09-02T17:40:00.000Z",
        quietSeconds: null,
        isParentStub: true,
      }),
      createRow("pending-lane", "pending-lane", {
        machine: "quarry",
        ...under("parent-agent", "quarry"),
        liveness: "pending",
        assignment: "waiting",
        feed: "unreachable",
        asOf: "2026-09-02T17:40:00.000Z",
        quietSeconds: null,
      }),
    ],
    machineFeeds: [
      createLiveFeed("atlas"),
      { machine: "quarry", feed: "unreachable", since: "2026-09-02T17:40:00.000Z" },
    ],
    expandedGroupIds: [groupOf("quarry", "parent-agent")],
  },
};

export const SyntheticParentGroup: Story = {
  args: {
    rows: [
      createRow("corpus-lane", "cairn-web-cai-1804", {
        ...under("fable-corpus-orch", "atlas"),
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "fable-corpus-orch")],
  },
};

const orphanParentId = "11111111-1111-4111-8111-111111111111";
const orphanParentRef = { kind: "id", node: "atlas", id: orphanParentId } as const;

/** The recorded parent is gone and another orchestrator now carries its old name (CAI-2036). */
export const OrphanedLaneGroup: Story = {
  args: {
    rows: [
      createRow("namesake", "claude-cairn-orch", { role: "orchestrator" }),
      createRow("orphan-lane", "cairn-web-cai-2036", {
        parentId: orphanParentId,
        parentRef: orphanParentRef,
        parentLabel: "claude-cairn-orch",
      }),
      createRow("loose-lane", "hand-started-lane"),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [fleetParentRefKey(orphanParentRef), groupOf("atlas", "claude-cairn-orch"), "unparented"],
  },
};

/** The same lane after its parent comes back with the same Cairn ID under a new name. */
export const OrphanedLaneReturned: Story = {
  args: {
    rows: [
      createRow("namesake", "claude-cairn-orch", { role: "orchestrator" }),
      createRow("returned", "renamed-orch", { role: "orchestrator" }),
      createRow("orphan-lane", "cairn-web-cai-2036", { ...under("renamed-orch", "atlas") }),
      createRow("loose-lane", "hand-started-lane"),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "renamed-orch"), groupOf("atlas", "claude-cairn-orch"), "unparented"],
  },
};

/** A live parent on an unreachable machine keeps its plain name: the browser cannot prove it gone. */
export const LaneUnderUnreachableMachineParent: Story = {
  args: {
    rows: [
      createRow("remote-lane", "cairn-web-cai-2036", { ...under("claude-cairn-orch", "quarry") }),
    ],
    machineFeeds: [
      createLiveFeed("atlas"),
      { machine: "quarry", feed: "unreachable", since: "2026-09-30T02:00:00.000Z" },
    ],
    expandedGroupIds: [groupOf("quarry", "claude-cairn-orch")],
  },
};

export const FeedDroppedMachineFeed: Story = {
  args: {
    rows: createReadingRows("live", { liveness: "live", assignment: "waiting" }),
    machineFeeds: [
      createLiveFeed("atlas"),
      { machine: "orbit", feed: "dropped", since: "14:02" },
    ],
    expandedGroupIds: [groupOf("atlas", "live-orch")],
  },
};

export const SelectedRow: Story = {
  args: {
    rows: [
      ...createReadingRows("live", { liveness: "live", assignment: "waiting" }),
      createRow("question-orch", "question-orch", {
        quietSeconds: 240,
      }),
      createRow("question-lane", "question-lane", {
        ...under("question-orch", "atlas"),
        liveness: "unknown",
        assignment: "question",
        quietSeconds: 240,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [
      groupOf("atlas", "live-orch"),
      groupOf("atlas", "question-orch"),
    ],
    selection: { sessionId: "session-question-lane" },
  },
};

export const HomeRailExpanded: Story = {
  args: {
    rows: homeRows,
    machineFeeds: homeMachineFeeds,
    expandedGroupIds: [
      groupOf("orbit", "atlas-orch"),
      groupOf("foundry", "lattice-orch"),
      "unparented",
    ],
    selection: { sessionId: "session-atlas-orch" },
  },
};

export const ScaleRailCollapsed: Story = {
  args: {
    rows: scaleRows,
    machineFeeds: scaleMachineFeeds,
    expandedGroupIds: [groupOf("orbit", "atlas-orch")],
    selection: { sessionId: "session-atlas-orch" },
  },
};

export const TwoMachines: Story = {
  args: {
    rows: twoMachineRows,
    machineFeeds: [createLiveFeed("orbit"), createLiveFeed("foundry")],
    expandedGroupIds: [
      groupOf("orbit", "orbit-orch"),
      groupOf("foundry", "foundry-orch"),
    ],
  },
};

/** Orchestrators show their model in the same slot as their lanes, and an unknown one reads the same way too. */
export const OrchestratorModels: Story = {
  args: {
    rows: [
      createRow("claude-cairn-orch", "claude-cairn-orch", {
        role: "orchestrator",
        agentKind: "claude",
        model: "claude-opus-5-5",
        effort: "high",
        liveness: "idle",
        quietSeconds: 60,
      }),
      createRow("cairn-web-cai-2429", "cairn-web-cai-2429", {
        ...under("claude-cairn-orch", "atlas"),
        agentKind: "claude",
        model: "claude-opus-5-5",
        effort: "medium",
      }),
      createRow("codex-cairn-orch", "codex-cairn-orch", {
        ...under("claude-cairn-orch", "atlas"),
        agentKind: "codex",
        model: "gpt-6.1-sol",
        effort: "xhigh",
      }),
      createRow("meeting-orch", "meeting-orch", {
        role: "orchestrator",
        agentKind: "claude",
        liveness: "idle",
        quietSeconds: 240,
      }),
      createRow("meeting-lane", "meeting-lane", {
        ...under("meeting-orch", "atlas"),
        agentKind: "claude",
        liveness: "starting",
        sessionId: null,
        quietSeconds: null,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "claude-cairn-orch"), groupOf("atlas", "meeting-orch")],
  },
};

/** The same rows at the narrowest rail: effort goes, harness and model stay. */
export const OrchestratorModelsNarrow: Story = {
  args: {
    ...OrchestratorModels.args,
    railWidth: railWidthBounds.minimum,
  },
};

export const LongLaneName: Story = {
  args: {
    rows: [
      createRow("long-name-orch", "long-name-orch"),
      createRow(
        "long-name-lane",
        "reconcile-cross-machine-session-lease-state-before-reattachment",
        {
          ...under("long-name-orch", "atlas"),
          quietSeconds: 41,
        },
      ),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "long-name-orch")],
  },
};

const railDepartureMessages: FleetFeedMessage[] = [
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-departure-orch",
    nodeId: "atlas",
    agentId: "departure-orch",
    name: "departure-orch",
    sessionId: "session-departure-orch",
    paneId: "pane-departure-orch",
    parentAgentId: null,
    questionId: null,
    state: "running" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-departure-lane",
    nodeId: "atlas",
    agentId: "departure-lane",
    name: "departure-lane",
    sessionId: "session-departure-lane",
    paneId: "pane-departure-lane",
    parentAgentId: "departure-orch",
    parentRef: { kind: "name" as const, node: "atlas", value: "departure-orch" },
    questionId: null,
    state: "running" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-surviving-lane",
    nodeId: "atlas",
    agentId: "surviving-lane",
    name: "surviving-lane",
    sessionId: "session-surviving-lane",
    paneId: "pane-surviving-lane",
    parentAgentId: "departure-orch",
    parentRef: { kind: "name" as const, node: "atlas", value: "departure-orch" },
    questionId: null,
    state: "running" as const,
  },
  {
    type: "agent.gone" as const,
    occurrenceId: "occurrence-departure-lane",
    nodeId: "atlas",
    agentId: "departure-lane",
    sessionId: "session-departure-lane",
    paneId: "pane-departure-lane",
    reason: "pane-closed" as const,
  },
];

const railAfterDepartureSnapshot: FleetSnapshot = railDepartureMessages.reduce(
  (snapshot: FleetSnapshot, message) => reduceFleetMessage(snapshot, message, staleTimestamp),
  {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  },
);

export const RailAfterDeparture: Story = {
  args: {
    rows: railAfterDepartureSnapshot.agents,
    machineFeeds: railAfterDepartureSnapshot.feeds,
    expandedGroupIds: [groupOf("atlas", "departure-orch")],
  },
};

const startingRowMessages: FleetFeedMessage[] = [
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-starting-orch",
    nodeId: "atlas",
    agentId: "starting-orch",
    name: "starting-orch",
    sessionId: "session-starting-orch",
    paneId: "pane-starting-orch",
    parentAgentId: null,
    questionId: null,
    state: "running" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-starting-lane",
    nodeId: "atlas",
    agentId: "starting-lane",
    name: "docs-gardener",
    sessionId: null,
    paneId: "pane-starting-lane",
    parentAgentId: "starting-orch",
    questionId: null,
    state: "starting" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-running-lane",
    nodeId: "atlas",
    agentId: "running-lane",
    name: "invoice-retry",
    sessionId: "session-running-lane",
    paneId: "pane-running-lane",
    parentAgentId: "starting-orch",
    questionId: null,
    state: "running" as const,
  },
];

const startingRowSnapshot: FleetSnapshot = startingRowMessages.reduce(
  (snapshot: FleetSnapshot, message) => reduceFleetMessage(snapshot, message, staleTimestamp),
  {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  },
);

export const StartingRow: Story = {
  args: {
    rows: startingRowSnapshot.agents,
    machineFeeds: startingRowSnapshot.feeds,
    expandedGroupIds: [groupOf("atlas", "starting-orch")],
  },
};

const sessionReplacementSnapshot: FleetSnapshot = [
  {
    type: "agent.gone" as const,
    occurrenceId: "occurrence-running-lane",
    nodeId: "atlas",
    agentId: "running-lane",
    sessionId: "session-running-lane",
    paneId: "pane-running-lane",
    reason: "snapshot-absent" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-running-lane",
    nodeId: "atlas",
    agentId: "running-lane",
    name: "invoice-retry",
    sessionId: null,
    paneId: "pane-running-lane",
    parentAgentId: "starting-orch",
    questionId: null,
    state: "starting" as const,
  },
].reduce(
  (snapshot: FleetSnapshot, message: FleetFeedMessage) => (
    reduceFleetMessage(snapshot, message, staleTimestamp)
  ),
  startingRowSnapshot,
);

export const StartingAfterSessionReplacement: Story = {
  args: {
    rows: sessionReplacementSnapshot.agents,
    machineFeeds: sessionReplacementSnapshot.feeds,
    expandedGroupIds: [groupOf("atlas", "starting-orch")],
  },
};

const activityAgeMessages: FleetFeedMessage[] = [
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-working-age",
    nodeId: "atlas",
    agentId: "working-age",
    name: "working-agent",
    sessionId: "session-working-age",
    paneId: "pane-working-age",
    parentAgentId: null,
    questionId: null,
    changedAt: "2026-09-05T11:59:00.000Z",
    sidecarNow: "2026-09-05T12:00:00.000Z",
    state: "running" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-waiting-age",
    nodeId: "atlas",
    agentId: "waiting-age",
    name: "idle-agent",
    sessionId: "session-waiting-age",
    paneId: "pane-waiting-age",
    parentAgentId: null,
    questionId: null,
    changedAt: "2026-09-05T11:59:00.000Z",
    sidecarNow: "2026-09-05T12:00:00.000Z",
    state: "waiting" as const,
  },
];

// Fixed so ages render consistently on every run; without this, rows collapse to no age
// at all, which is the false fault CAI-1894 removed rather than genuine sidecar state.
const activityAgeReceivedAtMs = Date.parse("2026-09-05T12:00:00.000Z");

const activityAgeSnapshot: FleetSnapshot = activityAgeMessages.reduce(
  (snapshot: FleetSnapshot, message) => reduceFleetMessage(
    snapshot,
    message,
    staleTimestamp,
    activityAgeReceivedAtMs,
  ),
  {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  },
);

export const WorkingWithoutIdleAge: Story = {
  args: {
    rows: activityAgeSnapshot.agents,
    machineFeeds: activityAgeSnapshot.feeds,
  },
};

const blockedWaitMessages: FleetFeedMessage[] = [
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-blocked-wait",
    nodeId: "atlas",
    agentId: "blocked-wait",
    name: "blocked-agent",
    sessionId: "session-blocked-wait",
    paneId: "pane-blocked-wait",
    parentAgentId: null,
    questionId: "question-blocked-wait",
    changedAt: "2026-09-05T11:56:00.000Z",
    sidecarNow: "2026-09-05T12:00:00.000Z",
    state: "blocked" as const,
  },
  {
    type: "agent.state" as const,
    occurrenceId: "occurrence-question-wait",
    nodeId: "atlas",
    agentId: "question-wait",
    name: "question-agent",
    sessionId: "session-question-wait",
    paneId: "pane-question-wait",
    parentAgentId: null,
    questionId: "question-asked",
    changedAt: "2026-09-05T11:30:00.000Z",
    sidecarNow: "2026-09-05T12:00:00.000Z",
    state: "question" as const,
  },
];

const blockedWaitSnapshot: FleetSnapshot = blockedWaitMessages.reduce(
  (snapshot: FleetSnapshot, message) => reduceFleetMessage(
    snapshot,
    message,
    staleTimestamp,
    activityAgeReceivedAtMs,
  ),
  {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  },
);

/** How long each row has waited on the operator; previously reported as unavailable. */
export const BlockedWaitAge: Story = {
  args: {
    rows: blockedWaitSnapshot.agents,
    machineFeeds: blockedWaitSnapshot.feeds,
  },
};

/** One lane reports its harness and one has none recorded, so the empty slot is visible. */
export const HarnessLabels: Story = {
  args: {
    rows: [
      createRow("harness-orch", "harness-orch", { role: "orchestrator", agentKind: "claude" }),
      createRow("codex-lane", "codex-lane", {
        ...under("harness-orch", "atlas"),
        agentKind: "codex",
        quietSeconds: 60,
      }),
      createRow("unrecorded-harness-lane", "unrecorded-harness-lane", {
        ...under("harness-orch", "atlas"),
        quietSeconds: 60,
      }),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "harness-orch")],
  },
};

const restartedClaudeSession = "6bc22501-2b3e-4afe-8783-97b4bfa216d2";

function restartFrame(
  agentId: string,
  occurrenceId: string,
  changedAt: string,
  sidecarNow: string,
): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: "jetliner",
    agentId,
    name: "unnamed agent (w1:p1)",
    sessionId: restartedClaudeSession,
    paneId: "w1:p1",
    parentAgentId: null,
    questionId: null,
    occurrenceId,
    state: "waiting",
    agentKind: "claude",
    harness: "claude",
    changedAt,
    sidecarNow,
  };
}

const jetlinerAvailable: AgentFeedStatusMessage = {
  type: "agent.feed.status",
  nodeId: "jetliner",
  status: "feed-available",
};

/** The frames a page open since before the Windows host's herdr restart received on 2026-09-29 (CAI-2161). */
function snapshotAfterHerdrRestart(): FleetSnapshot {
  const source = new LiveFleetSource({ monotonicNow: () => 0, now: () => "2026-09-29T16:12:02.399Z" });
  source.receive(restartFrame(
    "term_65c7b0ec35c931",
    "2b6b5488-f064-42fe-b970-a0d9d0a22b38",
    "2026-09-29T05:15:52.138Z",
    "2026-09-29T16:08:00.000Z",
  ));
  source.receive(jetlinerAvailable);
  source.setTransportState("live");
  source.markTransportUnavailable();
  source.beginTransportRecovery();
  source.receive(restartFrame(
    "term_65c9ee2b956a11",
    "e8ecd0b1-6954-4884-8cd2-10c6ba6bbb3a",
    "2026-09-29T14:07:45.267Z",
    "2026-09-29T16:12:02.399Z",
  ));
  source.receive(jetlinerAvailable);
  source.setTransportState("live");
  return source.snapshot();
}

const afterHerdrRestart = snapshotAfterHerdrRestart();

export const AfterHerdrRestart: Story = {
  args: {
    rows: afterHerdrRestart.agents,
    machineFeeds: afterHerdrRestart.feeds,
    railWidth: railWidthBounds.default,
  },
};

const sharedSessionRows: AgentRow[] = [
  createRow("term_first", "resumed first (w1:p1)", {
    machine: "jetliner",
    sessionId: restartedClaudeSession,
    paneId: "w1:p1",
    occurrenceId: "occurrence-first",
    quietSeconds: 36_000,
  }),
  createRow("term_second", "resumed second (w2:p1)", {
    machine: "jetliner",
    sessionId: restartedClaudeSession,
    paneId: "w2:p1",
    occurrenceId: "occurrence-second",
    quietSeconds: 7_200,
  }),
];

function SharedSessionStory(): React.JSX.Element {
  const [selection, setSelection] = useState<AgentSelection | null>(null);
  return (
    <div className="min-h-[520px] w-[360px] bg-bg">
      <FleetRail
        machineFeeds={[createLiveFeed("jetliner")]}
        onAgentSelect={(nextSelection) => setSelection(nextSelection)}
        railWidth={railWidthBounds.default}
        rows={sharedSessionRows}
        selection={selection}
      />
      <output
        data-selected-occurrence={selection?.occurrenceId ?? "none"}
        data-testid="shared-session-selected"
      />
    </div>
  );
}

export const SharedSessionSelectsOneRow: Story = {
  args: {
    rows: sharedSessionRows,
    machineFeeds: [createLiveFeed("jetliner")],
  },
  render: () => <SharedSessionStory />,
};

export const PinnedMachine: Story = {
  args: {
    rows: [
      createRow("pinned-orch", "pinned-orch", { machine: "atlas" }),
      createRow("pinned-lane", "pinned-lane", { ...under("pinned-orch", "atlas"), machine: "jetliner" }),
      createRow("plain-lane", "plain-lane", { ...under("pinned-orch", "atlas"), machine: "atlas" }),
    ],
    machineFeeds: [createLiveFeed("atlas"), createLiveFeed("jetliner")],
    expandedGroupIds: [groupOf("atlas", "pinned-orch")],
    pinnedMachines: new Set(["jetliner"]),
  },
};

/** Two panes resumed onto one Claude session: each row names the other (CAI-2431). */
export const SharedConversation: Story = {
  args: {
    rows: [
      createRow("appweb-orch", "appweb-orch", { machine: "atlas", sessionId: "session-shared" }),
      createRow("test-flake-ts", "test-flake-ts", {
        ...under("appweb-orch", "atlas"),
        sessionId: "session-shared",
      }),
      createRow("other-lane", "other-lane", under("appweb-orch", "atlas")),
    ],
    machineFeeds: [createLiveFeed("atlas")],
    expandedGroupIds: [groupOf("atlas", "appweb-orch")],
  },
};

export const DirectorGroups: Story = {
  args: {
    rows: [
      createRow("director", "release-director", { role: "director" }),
      createRow("web", "web-orch", { role: "orchestrator", ...under("release-director", "atlas") }),
      createRow("api", "api-orch", { role: "orchestrator", ...under("release-director", "atlas"), machine: "boreal" }),
      createRow("web-lane", "fleet-rail", under("web-orch", "atlas")),
      createRow("api-lane", "fleet-feed", { ...under("api-orch", "boreal"), machine: "boreal" }),
    ],
    machineFeeds: [createLiveFeed("atlas"), createLiveFeed("boreal")],
  },
};
