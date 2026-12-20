import type { Meta, StoryObj } from "@storybook/react-vite";

import { fleetParentRefKey } from "@cairn/contract";

import { FleetRail } from "./FleetRail.js";
import type { RailGroup } from "../railGroups.ts";
import type { RailGroupsRead, RailGroupsSnapshot } from "../state/railGroupsStore.ts";
import type { RailGroupsControls } from "../state/useRailGroups.ts";
import type { AgentRow, MachineFeed } from "../types.js";

const meta = {
  title: "Fleet/FleetRail/Groups",
  component: FleetRail,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof FleetRail>;

export default meta;

type Story = StoryObj<typeof meta>;

function createRow(id: string, name: string, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id,
    name,
    agentName: name,
    machine: "mac",
    parentId: null,
    sessionId: `session-${id}`,
    paneId: `pane-${id}`,
    questionId: null,
    liveness: "idle",
    assignment: "waiting",
    quietSeconds: 40,
    asOf: null,
    feed: "live",
    ...overrides,
  };
}

function laneOf(id: string, name: string, parentName: string): AgentRow {
  return createRow(id, name, {
    parentId: `name:${parentName}`,
    parentRef: { kind: "name", node: "mac", name: parentName },
    role: "lane",
    liveness: "live",
    assignment: "working",
  });
}

const cairnIds = {
  cairnOrch: "0b5d3c2e-1f4a-4c6b-9d8e-7a6b5c4d3e2f",
  onboardingOrch: "1c6e4d3f-2a5b-4d7c-8e9f-8b7c6d5e4f30",
  corpusOrch: "2d7f5e40-3b6c-4e8d-a0f1-9c8d7e6f5041",
  flake: "3e8a6f51-4c7d-4f9e-b1a2-ad9e8f7a6152",
} as const;

// meeting-orch and scratch were started by hand in herdr, so they have no Cairn id and stay ungrouped.
const fleet: AgentRow[] = [
  createRow("term_1", "claude-cairn-orch", { role: "orchestrator", cairnAgentId: cairnIds.cairnOrch }),
  laneOf("term_2", "cairn-web-cai-2422", "claude-cairn-orch"),
  createRow("term_3", "claude-onboarding-orch", { role: "orchestrator", cairnAgentId: cairnIds.onboardingOrch }),
  createRow("term_4", "claude-corpus-orch", { role: "orchestrator", cairnAgentId: cairnIds.corpusOrch }),
  createRow("term_5", "meeting-orch", { role: "orchestrator" }),
  createRow("term_6", "test-flake-ts", { liveness: "unknown", assignment: "question", cairnAgentId: cairnIds.flake }),
  createRow("term_7", "scratch"),
];

const machineFeeds: MachineFeed[] = [{ machine: "mac", feed: "live", since: null }];

const cairnGroup: RailGroup = {
  id: "g-cairn",
  name: "cairn",
  memberIds: [cairnIds.cairnOrch, cairnIds.onboardingOrch, cairnIds.corpusOrch],
  expanded: true,
};

const acmeGroup: RailGroup = {
  id: "g-cg",
  name: "acme web",
  memberIds: [cairnIds.flake],
  expanded: true,
};

function controls(read: RailGroupsRead, overrides: Partial<RailGroupsSnapshot> = {}): RailGroupsControls {
  return {
    snapshot: { read, writable: true, notSaved: false, ...overrides },
    apply: () => undefined,
  };
}

function withGroups(groups: readonly RailGroup[], overrides: Partial<RailGroupsSnapshot> = {}): RailGroupsControls {
  return controls({ kind: "valid", document: { version: 2, revision: 3, groups } }, overrides);
}

const orchestratorGroupIds = [fleetParentRefKey({ kind: "name", node: "mac", name: "claude-cairn-orch" })];

export const Expanded: Story = {
  args: {
    rows: fleet,
    machineFeeds,
    expandedGroupIds: orchestratorGroupIds,
    railGroups: withGroups([cairnGroup, acmeGroup]),
  },
};

export const CollapsedNeedsYou: Story = {
  args: {
    rows: fleet,
    machineFeeds,
    railGroups: withGroups([{ ...cairnGroup, expanded: false }, { ...acmeGroup, expanded: false }]),
  },
};

export const EmptyGroup: Story = {
  args: {
    rows: fleet,
    machineFeeds,
    railGroups: withGroups([{ id: "g-new", name: "new work", memberIds: [], expanded: true }]),
  },
};

export const MemberNotRunning: Story = {
  args: {
    rows: fleet,
    machineFeeds,
    railGroups: withGroups([{ id: "g-gone", name: "paused work", memberIds: ["4f9b7a62-5d8e-4a0f-82b3-be0f9a8b7263"], expanded: true }]),
  },
};

export const SharedCairnId: Story = {
  args: {
    rows: [...fleet, createRow("term_8", "test-flake-copy", { cairnAgentId: cairnIds.flake })],
    machineFeeds,
    railGroups: withGroups([acmeGroup]),
  },
};

export const NoGroupsYet: Story = {
  args: { rows: fleet, machineFeeds, railGroups: controls({ kind: "missing" }) },
};

export const StorageBlocked: Story = {
  args: { rows: fleet, machineFeeds, railGroups: controls({ kind: "unreadable" }) },
};

export const HostUnavailable: Story = {
  args: { rows: fleet, machineFeeds, railGroups: withGroups([cairnGroup], { writable: false }) },
};

export const NotSaved: Story = {
  args: { rows: fleet, machineFeeds, railGroups: withGroups([cairnGroup, acmeGroup], { notSaved: true }) },
};
