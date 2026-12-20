import type { Meta, StoryObj } from "@storybook/react-vite";

import { ChatTranscriptProvider } from "../../chat/index.ts";
import { applyFeeds, dropUnreachable } from "../../../shared/fleet/derive.ts";
import type { RailGroupsSnapshot } from "../state/railGroupsStore.ts";
import type { RailGroupsControls } from "../state/useRailGroups.ts";
import { FleetDashboard, type FleetDashboardProps } from "./FleetDashboard.tsx";
import { dashboardStorySnapshot, dashboardStoryTranscripts } from "./dashboardStoryFleet.ts";

const meta = {
  title: "Fleet/FleetDashboard",
  component: FleetDashboard,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof FleetDashboard>;

export default meta;

type Story = StoryObj<typeof meta>;

const snapshot = dropUnreachable(applyFeeds(dashboardStorySnapshot()));

function railGroups(snapshotOverrides: Partial<RailGroupsSnapshot> = {}): RailGroupsControls {
  return {
    snapshot: { read: { kind: "missing" }, writable: true, notSaved: false, ...snapshotOverrides },
    apply: () => undefined,
  };
}

const baseArgs: FleetDashboardProps = {
  rows: snapshot.agents,
  machineFeeds: snapshot.feeds,
  railGroups: railGroups(),
  creatingGroup: false,
  onCreatingGroupChange: () => undefined,
  onAgentSelect: () => undefined,
  onPreSessionSelect: () => undefined,
};

function InnerScreen({ width, children }: { readonly width: number; readonly children: React.ReactNode }): React.JSX.Element {
  return <div style={{ width }}>{children}</div>;
}

export const Portrait: Story = {
  args: baseArgs,
  render: (args) => (
    <ChatTranscriptProvider value={dashboardStoryTranscripts()}>
      <InnerScreen width={984}><FleetDashboard {...args} /></InnerScreen>
    </ChatTranscriptProvider>
  ),
};

export const Landscape: Story = {
  args: baseArgs,
  render: (args) => (
    <ChatTranscriptProvider value={dashboardStoryTranscripts()}>
      <InnerScreen width={1092}><FleetDashboard {...args} /></InnerScreen>
    </ChatTranscriptProvider>
  ),
};

export const NamedGroup: Story = {
  args: {
    ...baseArgs,
    rows: snapshot.agents.map((row) => (row.name === "pwa-orch"
      ? { ...row, cairnAgentId: "5a0c8b73-6e9f-4b1a-93c4-cf1a0b9c8374" }
      : row)),
    railGroups: railGroups({
      read: {
        kind: "valid",
        document: {
          version: 2,
          revision: 1,
          groups: [{ id: "g-design", name: "design", memberIds: ["5a0c8b73-6e9f-4b1a-93c4-cf1a0b9c8374"], expanded: true }],
        },
      },
    }),
  },
  render: (args) => <InnerScreen width={984}><FleetDashboard {...args} /></InnerScreen>,
};

export const NamingANewGroup: Story = {
  args: { ...baseArgs, creatingGroup: true },
  render: (args) => <InnerScreen width={984}><FleetDashboard {...args} /></InnerScreen>,
};
