import type { Meta, StoryObj } from "@storybook/react-vite";

import { fleetParentRefKey, type AgentStateMessage } from "@cairn/contract";

import { FleetRail } from "./FleetRail.js";
import { withoutScreenInference } from "../../../shared/fleet/inputReading.ts";
import { mapAgentStateMessage } from "../../../shared/fleet/liveMapper.js";
import type { AgentRow } from "../types.js";

/**
 * Every input reading the feed's screen inference can produce (CAI-2040), one lane each, under one
 * orchestrator. Each lane is mapped from its wire frame; the last is the page's own guard for a
 * sidecar too old to infer.
 */
const meta = {
  title: "Fleet/InputReadings",
  component: FleetRail,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof FleetRail>;

export default meta;

type Story = StoryObj<typeof meta>;

const machine = "atlas";
const orchestratorName = "claude-orch";
const sidecarNow = "2026-10-01T01:00:00.000Z";
const receivedAtMs = Date.parse(sidecarNow);
const orchestratorRef = { kind: "name", node: machine, name: orchestratorName } as const;

function frame(name: string, ageSeconds: number, overrides: Partial<AgentStateMessage>): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: machine,
    agentId: `term-${name}`,
    name,
    sessionId: `session-${name}`,
    paneId: `w1:${name}`,
    parentAgentId: null,
    questionId: null,
    occurrenceId: `occurrence-${name}`,
    agentKind: "codex",
    changedAt: new Date(receivedAtMs - ageSeconds * 1000).toISOString(),
    sidecarNow,
    state: "waiting",
    ...overrides,
  };
}

function laneRow(message: AgentStateMessage): AgentRow {
  return {
    ...mapAgentStateMessage(message, "live", receivedAtMs),
    parentId: `name:${orchestratorName}`,
    parentRef: orchestratorRef,
  };
}

const orchestrator: AgentRow = {
  ...mapAgentStateMessage(frame(orchestratorName, 90, { agentKind: "claude", state: "running" }), "live", receivedAtMs),
  role: "orchestrator",
};

const lanes: readonly AgentRow[] = [
  laneRow(frame("lane-waiting", 120, {})),
  laneRow(frame("lane-checking", 1, { state: "unknown", unknownReason: "screen-pending" })),
  laneRow(frame("lane-question", 45, { state: "question", questionId: "question-1" })),
  laneRow(frame("lane-blocked-pending", 2, { state: "blocked" })),
  laneRow(frame("lane-unreadable", 30, { state: "unknown", unknownReason: "screen-unreadable" })),
  laneRow(frame("lane-unparsed", 75, { state: "unknown", unknownReason: "screen-unparsed" })),
  laneRow(frame("lane-layout", 120, { state: "unknown", unknownReason: "prompt-unrecognized", agentKind: "claude" })),
  laneRow(frame("lane-not-read", 600, { state: "unknown", unknownReason: "not-observed", agentKind: undefined })),
  withoutScreenInference(laneRow(frame("lane-old-sidecar", 60, {}))),
];

function railStory(rows: readonly AgentRow[], railWidth?: number): Story {
  return {
    args: {
      rows: [orchestrator, ...rows],
      machineFeeds: [{ machine, feed: "live", since: null }],
      expandedGroupIds: [fleetParentRefKey(orchestratorRef)],
      ...(railWidth === undefined ? {} : { railWidth }),
    },
  };
}

export const EveryReading: Story = railStory(lanes);

/** The narrow band keeps both readings as dots, with the reason in the hidden text. */
export const EveryReadingNarrow: Story = railStory(lanes, 160);

/** Only quiet readings: the group summary counts none of them as needing the operator. */
export const QuietReadingsOnly: Story = railStory(lanes.filter((row) => (
  row.inputUnknownReason === "screen-pending" || row.inputUnknownReason === "not-observed"
)));
