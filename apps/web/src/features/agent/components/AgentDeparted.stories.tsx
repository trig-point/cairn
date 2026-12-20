import type { Meta, StoryObj } from "@storybook/react-vite";

import { AgentDeparted } from "./AgentDeparted.tsx";

const meta = {
  title: "Agent/AgentDeparted",
  component: AgentDeparted,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof AgentDeparted>;

export default meta;

type Story = StoryObj<typeof meta>;

export const DepartedPaneClosed: Story = {
  args: {
    departure: {
      machine: "orbit",
      sessionId: "session-docs-gardener",
      agentId: "docs-gardener",
      occurrenceId: "occurrence-docs-gardener",
      name: "docs-gardener",
      reason: "pane-closed",
    },
  },
};

export const DepartedSnapshotAbsent: Story = {
  args: {
    departure: {
      machine: "foundry",
      sessionId: "session-invoice-retry",
      agentId: "invoice-retry",
      occurrenceId: "occurrence-invoice-retry",
      name: "invoice-retry",
      reason: "snapshot-absent",
    },
  },
};

export const DepartedAfterKillRequest: Story = {
  args: {
    killState: "ending",
    departure: {
      machine: "orbit",
      sessionId: "session-flaky-suite",
      agentId: "flaky-suite",
      occurrenceId: "occurrence-flaky-suite",
      name: "flaky-suite",
      reason: "pane-closed",
    },
  },
};
