import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";

import { FleetSettingsSection } from "./FleetSettingsSection.tsx";
import { fleetSettingsView, type FleetSettingsFeedInput } from "./model.ts";

const meta = {
  title: "Settings/FleetSettingsSection/Touch",
  parameters: {
    layout: "padded",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

const feeds: readonly FleetSettingsFeedInput[] = [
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
];

const view = fleetSettingsView(feeds, {
  defaults: [{ key: "MODEL_LANE", value: "claude-sonnet-5-5" }],
  pinValues: new Map([["jetliner", [{ key: "MODEL_LANE", local: "claude-opus-5-5", default: "claude-sonnet-5-5" }]]]),
  actions: { onPin: () => undefined },
});

/** A machine's pin with its value editor open: the field, Save and Cancel are all finger targets. */
export const ValueEditorOpen: Story = {
  render: () => (
    <div className="bg-bg text-ink">
      <FleetSettingsSection initialScope="jetliner" view={view} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Pin MODEL_LANE on jetliner" }));
    await canvas.findByRole("textbox", { name: "Pin MODEL_LANE on jetliner" });
  },
};
