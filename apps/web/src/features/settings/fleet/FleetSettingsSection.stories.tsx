import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { FleetSettingsSection } from "./FleetSettingsSection.tsx";
import {
  fleetSettingsView,
  type FleetSettingsActions,
  type FleetSettingsFeedInput,
  type FleetSettingsReading,
  type FleetSettingsRecordState,
  type FleetSettingsViewOptions,
} from "./model.ts";

const meta = {
  title: "Settings/FleetSettingsSection",
  parameters: {
    layout: "padded",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

const defaults = [
  { key: "MODEL_ORCHESTRATOR", value: "claude-opus-5-5" },
  { key: "MODEL_LANE", value: "claude-sonnet-5-5" },
  { key: "MODEL_REVIEW", value: "gpt-6.1-sol" },
  { key: "EFFORT_LANE", value: "medium" },
  { key: "EFFORT_REVIEW", value: "high" },
  { key: "POOL_REVIEW", value: "grok,muse,sol" },
];

const wiredActions: FleetSettingsActions = {
  onPin: () => undefined,
  onResetKey: () => undefined,
  onResetMachine: () => undefined,
  onEditDefault: () => undefined,
};

function reading(overrides: Partial<FleetSettingsReading> = {}): FleetSettingsReading {
  return {
    family: "models",
    appliedVersion: "2026-10-04.1",
    pinned: [],
    recordState: "present",
    freshness: "current",
    ...overrides,
  };
}

const hostFeed: FleetSettingsFeedInput = {
  machine: "mac",
  fleetSettings: reading(),
  fleetDefaultsSource: { state: "ready", version: "2026-10-04.1" },
};

const pinnedFeeds: FleetSettingsFeedInput[] = [
  hostFeed,
  { machine: "jetliner", fleetSettings: reading({ pinned: ["MODEL_LANE", "EFFORT_LANE"] }) },
  { machine: "fedora", fleetSettings: reading({ pinned: ["MODEL_LANE"] }) },
];

const pinValues = new Map([
  ["jetliner", [
    { key: "MODEL_LANE", local: "claude-opus-5-5", default: "claude-sonnet-5-5" },
    { key: "EFFORT_LANE", local: "high", default: "medium" },
  ]],
  ["fedora", [
    { key: "MODEL_LANE", local: "claude-haiku-4-5-20251001", default: "claude-sonnet-5-5" },
  ]],
]);

function renderSection(
  feeds: readonly FleetSettingsFeedInput[],
  options: FleetSettingsViewOptions,
  initialScope: string | null = null,
): React.JSX.Element {
  return (
    <div className="bg-bg text-ink">
      <FleetSettingsSection initialScope={initialScope} view={fleetSettingsView(feeds, options)} />
    </div>
  );
}

export const FleetScopeNoPins: Story = {
  render: () => renderSection(
    [hostFeed, { machine: "jetliner", fleetSettings: reading() }],
    { defaults, actions: wiredActions },
  ),
};

export const FleetScopeWithPins: Story = {
  render: () => renderSection(pinnedFeeds, { defaults, pinValues, actions: wiredActions }),
};

export const MachineScopeWithPin: Story = {
  render: () => renderSection(pinnedFeeds, { defaults, pinValues, actions: wiredActions }, "jetliner"),
};

function recordStateStory(recordState: FleetSettingsRecordState): Story {
  return {
    render: () => renderSection(
      [hostFeed, { machine: "jetliner", fleetSettings: reading({ recordState }) }],
      { defaults, actions: wiredActions },
      "jetliner",
    ),
  };
}

export const MachineScopeRecordPresent: Story = recordStateStory("present");
export const MachineScopeRecordAbsent: Story = recordStateStory("absent");
export const MachineScopeRecordUnreadable: Story = recordStateStory("unreadable");
export const MachineScopeRecordMalformed: Story = recordStateStory("malformed");
export const MachineScopeRecordFailed: Story = recordStateStory("failed");

export const MachineScopeNotReported: Story = {
  render: () => renderSection([hostFeed, { machine: "orbit" }], { defaults }, "orbit"),
};

export const MachineScopeStale: Story = {
  render: () => renderSection(
    [hostFeed, { machine: "jetliner", fleetSettings: reading({ pinned: ["MODEL_LANE"], freshness: "stale" }) }],
    { defaults, pinValues, actions: wiredActions },
    "jetliner",
  ),
};

export const ActionsUnwired: Story = {
  render: () => renderSection(pinnedFeeds, { defaults, pinValues }, "jetliner"),
};

export const ActionsWired: Story = {
  render: () => renderSection(pinnedFeeds, { defaults, pinValues, actions: wiredActions }, "jetliner"),
};

/** What the live page shows before values have a read path: pinned key names, nothing wired. */
export const LiveNamesOnly: Story = {
  render: () => renderSection(pinnedFeeds, {}),
};

export const DefaultsSourceNotReady: Story = {
  render: () => renderSection(
    [{ ...hostFeed, fleetDefaultsSource: { state: "unreadable", version: null } }],
    { defaults },
  ),
};

export const EmptyFleet: Story = {
  render: () => renderSection([], {}),
};

export const NarrowWidth: Story = {
  render: () => (
    <div className="w-[360px]">
      {renderSection(pinnedFeeds, { defaults, pinValues, actions: wiredActions }, "jetliner")}
    </div>
  ),
};

export const NarrowWidthFleetScope: Story = {
  render: () => (
    <div className="w-[360px]">
      {renderSection(pinnedFeeds, { defaults, pinValues, actions: wiredActions })}
    </div>
  ),
};

const resetMachineCalls: string[] = [];

/** Reset machine waits for one confirmation, and Cancel backs out without calling the handler. */
export const ResetMachineConfirms: Story = {
  render: () => renderSection(
    pinnedFeeds,
    {
      defaults,
      pinValues,
      actions: { ...wiredActions, onResetMachine: (machine) => resetMachineCalls.push(machine) },
    },
    "jetliner",
  ),
  play: async ({ canvasElement }) => {
    resetMachineCalls.length = 0;
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Reset machine to defaults" }));
    await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    await expect(resetMachineCalls).toEqual([]);
    await userEvent.click(canvas.getByRole("button", { name: "Reset machine to defaults" }));
    await userEvent.click(canvas.getByRole("button", { name: "Reset 2 pinned" }));
    await expect(resetMachineCalls).toEqual(["jetliner"]);
    await expect(canvas.getByRole("button", { name: "Reset machine to defaults" })).toBeInTheDocument();
  },
};
