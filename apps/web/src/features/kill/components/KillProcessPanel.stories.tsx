import type { Meta, StoryObj } from "@storybook/react-vite";

import { KillProcessPanel } from "./KillProcessPanel.tsx";

const meta = {
  title: "Kill/KillProcessPanel",
  component: KillProcessPanel,
  parameters: {
    layout: "padded",
  },
} satisfies Meta<typeof KillProcessPanel>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Pending: Story = {
  args: { view: { kind: "pending" } },
};

export const NotReceivedInTime: Story = {
  args: { view: { kind: "unavailable", sentence: "process report not received in time" } },
};

export const FullyRemoved: Story = {
  args: {
    view: {
      kind: "arrived",
      revision: 1,
      paneLine: "pane closed",
      verdictLine: "no captured process from this pane is still running",
      agentLine: "agent process gone",
      fullyRemoved: true,
      survivors: [],
      zombies: [],
      partialLine: null,
      gaps: [
        "a child that left the pane's process tree before the capture",
        "a process started after the capture",
        "a process running in another pane",
      ],
      sampledAt: "2026-09-27T21:00:00.000Z",
    },
  },
};

export const SurvivorWithPartialCoverage: Story = {
  args: {
    view: {
      kind: "arrived",
      revision: 1,
      paneLine: "departure not confirmed before the deadline",
      verdictLine: "processes still running",
      agentLine: "agent process not identified",
      fullyRemoved: false,
      survivors: [{ pid: 26108, basename: "node.exe", relation: "relationship to the agent unknown" }],
      zombies: [],
      partialLine: "coverage is partial: 1 not observed (unknown-deadline)",
      gaps: ["an agent outside the foreground or outside the shell's process tree"],
      sampledAt: "2026-09-27T21:00:00.000Z",
    },
  },
};

export const RevisedAfterConfirmation: Story = {
  args: {
    view: {
      kind: "arrived",
      revision: 2,
      paneLine: "agent left the pane list; pane end not seen",
      verdictLine: "processes still running",
      agentLine: "agent process gone",
      fullyRemoved: false,
      survivors: [{ pid: 51022, basename: "node", relation: "started by the agent" }],
      zombies: [{ pid: 51020, basename: "claude", relation: "the agent" }],
      partialLine: null,
      gaps: [],
      sampledAt: "2026-09-27T21:00:00.000Z",
    },
  },
};
