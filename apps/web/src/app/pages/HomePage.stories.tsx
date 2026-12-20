import type { Meta, StoryObj } from "@storybook/react-vite";

import { ChatTranscriptProvider } from "../../features/chat/index.ts";
import { dashboardStoryTranscripts } from "../../features/fleet/dashboard/dashboardStoryFleet.ts";
import { overviewStorySnapshot } from "../../features/fleet/overview/overviewStoryFleet.ts";
import { createPageStory } from "./storySupport.tsx";

const meta = {
  title: "App/Pages/HomePage",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const AllLiveNothingNeedsYou: Story = {
  render: () => createPageStory("/", "allLive"),
};

export const StuckStarts: Story = {
  render: () => createPageStory("/", "allLive", {
    stuckStarts: (command) => {
      const { nodeId } = command;
      const requestId = "fixture-request";
      if (command.type === "agent.spawn.stuck.list") {
        return Promise.resolve({ type: "agent.spawn.stuck.listed", requestId, nodeId,
          starts: [{ startAttemptId: "fixture-attempt", name: "Example lane", paneId: "pane-12" }] });
      }
      const { startAttemptId } = command;
      return Promise.resolve(command.confirmed
        ? { type: "agent.spawn.release.result", requestId, nodeId, startAttemptId, outcome: "operator-release" }
        : { type: "agent.spawn.release.result", requestId, nodeId, startAttemptId, outcome: "confirm",
          confirmationToken: "fixture-confirmation", message: "Could not verify the pane" });
    },
  }),
};

export const DroppedAndUnreachable: Story = {
  render: () => createPageStory("/", "oneFeedDropped"),
};

export const UnauthenticatedBoard: Story = {
  render: () => createPageStory("/", "unauthenticated"),
};

/** The approved overview design's fleet: on a desktop window, the overview spans the full width. */
export const FleetOverview: Story = {
  render: () => (
    <ChatTranscriptProvider value={dashboardStoryTranscripts()}>
      {createPageStory("/", "allLive", { snapshot: overviewStorySnapshot() })}
    </ChatTranscriptProvider>
  ),
};

/** The address names pwa-orch's card, so the overview scrolls to it and highlights it. */
export const FleetOverviewNamedCard: Story = {
  render: () => (
    <ChatTranscriptProvider value={dashboardStoryTranscripts()}>
      {createPageStory("/#pwa-orch@mac", "allLive", { snapshot: overviewStorySnapshot() })}
    </ChatTranscriptProvider>
  ),
};
