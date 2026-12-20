import type { Meta, StoryObj } from "@storybook/react-vite";

import {
  DEFAULT_CHAT_REFRESH_INTERVAL_MS,
  fleetSettingsView,
  type ChatRefreshInterval,
} from "../../features/settings/index.ts";
import { SettingsPageContent } from "./SettingsPage.tsx";

const meta = {
  title: "App/Pages/SettingsPage",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

function renderSettings(interval: ChatRefreshInterval, storageAvailable = true): React.JSX.Element {
  return (
    <SettingsPageContent
      interval={interval}
      storageAvailable={storageAvailable}
      onIntervalChange={() => undefined}
    />
  );
}

export const Default: Story = {
  render: () => renderSettings(DEFAULT_CHAT_REFRESH_INTERVAL_MS),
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
  render: () => renderSettings(2_000),
};

export const ZoomChosen: Story = {
  render: () => (
    <SettingsPageContent
      interval={DEFAULT_CHAT_REFRESH_INTERVAL_MS}
      storageAvailable
      onIntervalChange={() => undefined}
      zoomPercent={125}
      onZoomChange={() => undefined}
    />
  ),
};

export const StorageUnavailable: Story = {
  render: () => renderSettings(DEFAULT_CHAT_REFRESH_INTERVAL_MS, false),
};

export const WithFleetSettings: Story = {
  render: () => (
    <SettingsPageContent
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
