import type { Meta, StoryObj } from "@storybook/react-vite";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";

import {
  DEFAULT_CHAT_REFRESH_INTERVAL_MS,
  fleetSettingsView,
  type ChatRefreshInterval,
} from "../../features/settings/index.ts";
import { WaitingDocumentsNotice } from "../../features/corpus/waiting-documents.tsx";
import type { PublishApprovalReading } from "../../features/transport/index.ts";
import { SettingsPageContent } from "./SettingsPage.tsx";
import { createPageStory } from "./storySupport.tsx";

const meta = {
  title: "App/Pages/SettingsPage",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

function renderSettings(
  interval: ChatRefreshInterval,
  storageAvailable = true,
  initialCategory?: "appearance" | "display-chat",
): React.JSX.Element {
  return (
    <SettingsPageContent
      initialCategory={initialCategory}
      interval={interval}
      storageAvailable={storageAvailable}
      onIntervalChange={() => undefined}
    />
  );
}

export const Default: Story = {
  render: () => renderSettings(DEFAULT_CHAT_REFRESH_INTERVAL_MS),
};

export const FullPage: Story = {
  render: () => createPageStory("/settings", "allLive"),
};

export const ThemeDark: Story = {
  render: () => (
    <SettingsPageContent
      interval={DEFAULT_CHAT_REFRESH_INTERVAL_MS}
      storageAvailable
      themeChoice="dark"
      onIntervalChange={() => undefined}
    />
  ),
};

export const TwoSeconds: Story = {
  render: () => renderSettings(2_000, true, "display-chat"),
};

export const ZoomChosen: Story = {
  render: () => (
    <SettingsPageContent
      initialCategory="display-chat"
      interval={DEFAULT_CHAT_REFRESH_INTERVAL_MS}
      storageAvailable
      onIntervalChange={() => undefined}
      zoomPercent={125}
      onZoomChange={() => undefined}
    />
  ),
};

export const StorageUnavailable: Story = {
  render: () => renderSettings(DEFAULT_CHAT_REFRESH_INTERVAL_MS, false, "display-chat"),
};

export const WithFleetSettings: Story = {
  render: () => (
    <SettingsPageContent
      initialCategory="machines-fleet"
      fleetSettings={fleetSettingsView(
        [
          { machine: "mac", fleetDefaultsSource: { state: "ready", version: "2026-10-04.1" } },
          {
            machine: "jetliner",
            fleetSettings: {
              family: "models",
              appliedVersion: "2026-10-04.1",
              pinned: ["MODEL_LANE"],
              recordState: "present",
              freshness: "current",
            },
          },
        ],
        {
          defaults: [
            { key: "MODEL_LANE", value: "claude-sonnet-5-5" },
            { key: "EFFORT_LANE", value: "medium" },
          ],
        },
      )}
      interval={DEFAULT_CHAT_REFRESH_INTERVAL_MS}
      storageAvailable
      onIntervalChange={() => undefined}
    />
  ),
};

function renderApproval(reading: PublishApprovalReading, waiting?: string): React.JSX.Element {
  const control = { activate: () => () => undefined, read: () => reading, subscribe: () => () => undefined,
    save: () => undefined, refresh: () => undefined };
  const page = () => (
    <SettingsPageContent
      initialCategory="safety-access"
      interval={DEFAULT_CHAT_REFRESH_INTERVAL_MS}
      storageAvailable
      onIntervalChange={() => undefined}
      publishApproval={control}
      waitingDocuments={waiting === undefined ? undefined : <WaitingDocumentsNotice text={waiting} />}
    />
  );
  // The waiting line is a link, which needs a router.
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory() });
  return <RouterProvider router={router} />;
}

const ready = { kind: "ready", rootId: "a".repeat(64) } as const;

export const ApprovalOn: Story = {
  render: () => renderApproval({ ...ready, approvalRequired: true }),
};

export const ApprovalOffThreeWaiting: Story = {
  render: () => renderApproval({ ...ready, approvalRequired: false }, "3 documents still wait in the inbox"),
};

export const ApprovalOffUnproved: Story = {
  render: () => renderApproval({ ...ready, approvalRequired: false, unproved: "The rights check did not finish in time" },
    "3 documents still wait in the inbox"),
};

export const ApprovalOffListingFailed: Story = {
  render: () => renderApproval({ ...ready, approvalRequired: false }, "Could not list the inbox"),
};

export const StuckStarts: Story = {
  render: () => createPageStory("/settings#stuck-starts", "allLive", {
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
