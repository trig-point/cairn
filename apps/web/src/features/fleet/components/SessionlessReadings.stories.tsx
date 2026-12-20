import type { Meta, StoryObj } from "@storybook/react-vite";

import { fleetParentRefKey, type AgentStateMessage } from "@cairn/contract";

import { FleetRail } from "./FleetRail.js";
import { mapAgentStateMessage } from "../../../shared/fleet/liveMapper.js";
import type { AgentRow } from "../types.js";

/**
 * One story per row of the CAI-2160 mapping: what herdr reports about a Codex, as the sidecar
 * puts it on the wire, and how the rail reads it. Each lane is mapped from its wire frame.
 */
const meta = {
  title: "Fleet/SessionlessReadings",
  component: FleetRail,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof FleetRail>;

export default meta;

type Story = StoryObj<typeof meta>;

const machine = "atlas";
const orchestratorName = "codex-orch";
const sidecarNow = "2026-09-30T12:10:00.000Z";
const receivedAtMs = Date.parse(sidecarNow);

function laneFrame(ageSeconds: number, overrides: Partial<AgentStateMessage>): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: machine,
    agentId: "term-codex-lane",
    name: "codex-lane",
    sessionId: null,
    paneId: "w1:p1",
    parentAgentId: null,
    questionId: null,
    occurrenceId: "occurrence-codex-lane",
    agentKind: "codex",
    changedAt: new Date(receivedAtMs - ageSeconds * 1000).toISOString(),
    sidecarNow,
    state: "starting",
    ...overrides,
  };
}

function orchestratorRow(): AgentRow {
  return {
    ...mapAgentStateMessage(laneFrame(90, {
      agentId: "term-codex-orch",
      name: orchestratorName,
      sessionId: "session-codex-orch",
      paneId: "w1:p0",
      occurrenceId: "occurrence-codex-orch",
      state: "waiting",
    }), "live", receivedAtMs),
    role: "orchestrator",
  };
}

function readingStory(lane: AgentStateMessage): Story {
  return {
    args: {
      rows: [
        orchestratorRow(),
        {
          ...mapAgentStateMessage(lane, "live", receivedAtMs),
          parentId: `name:${orchestratorName}`,
          parentRef: { kind: "name", node: machine, name: orchestratorName },
        },
      ],
      machineFeeds: [{ machine, feed: "live", since: null }],
      expandedGroupIds: [fleetParentRefKey({ kind: "name", node: machine, name: orchestratorName })],
    },
  };
}

/** herdr: launch_pending true, agent_status unknown, interactive_ready absent. */
export const Launching: Story = readingStory(laneFrame(4, {}));

/** herdr never marks it ready for three minutes: still starting, and now stuck. */
export const NeverReadyStuck: Story = readingStory(laneFrame(180, {}));

/** herdr: agent_status idle, interactive_ready false. */
export const NotReady: Story = readingStory(laneFrame(4, { inputReady: false }));

/** herdr: agent_status idle, interactive_ready true, no session, never done: reads idle. */
export const ReadyAtPrompt: Story = readingStory(laneFrame(300, { inputReady: true }));

/** herdr reported done once with no session: the lane has run a turn (CAI-2129). */
export const WorkedNoSession: Story = readingStory(laneFrame(300, { inputReady: true, hasWorked: true }));

/** herdr reported the session: the lane reads its session state. */
export const SessionIdle: Story = readingStory(laneFrame(60, {
  sessionId: "session-codex-lane",
  state: "waiting",
  inputReady: true,
}));

/** A lane with a session that herdr reports blocked. */
export const SessionBlocked: Story = readingStory(laneFrame(60, {
  sessionId: "session-codex-lane",
  state: "blocked",
}));
