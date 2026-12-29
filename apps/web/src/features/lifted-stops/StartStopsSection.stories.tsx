import type { Meta, StoryObj } from "@storybook/react-vite";
import type { StartStopsSwitch } from "@cairn/contract/lifted-stops";

import { StartStopsSectionView } from "./StartStopsSection.tsx";

const meta = {
  title: "Settings/StartStopsSection",
  parameters: {
    layout: "padded",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

const noop = () => undefined;
const WHEN = "2026-12-29T18:15:00.000Z";
const OPERATOR = "operator@cairn.invalid";

function renderSection(props: Readonly<{
  startStops?: StartStopsSwitch | undefined;
  listError?: string | undefined;
  disabled?: boolean;
  changeError?: string | undefined;
}>): React.JSX.Element {
  return (
    <div className="bg-bg text-ink">
      <StartStopsSectionView
        startStops={props.startStops}
        listError={props.listError}
        disabled={props.disabled ?? false}
        changeError={props.changeError}
        onToggle={noop}
      />
    </div>
  );
}

export const NeverSwitchedOn: Story = {
  render: () => renderSection({ startStops: { state: "off", by: null, at: null } }),
};

export const SwitchedOn: Story = {
  render: () => renderSection({ startStops: { state: "on", by: OPERATOR, at: WHEN } }),
};

export const SwitchedOff: Story = {
  render: () => renderSection({ startStops: { state: "off", by: OPERATOR, at: WHEN } }),
};

export const NotReadable: Story = {
  render: () => renderSection({ startStops: { state: "not-read", by: null, at: null } }),
};

export const ListUnavailable: Story = {
  render: () => renderSection({ listError: "Stops can't be read" }),
};

export const Saving: Story = {
  render: () => renderSection({ startStops: { state: "off", by: OPERATOR, at: WHEN }, disabled: true }),
};

export const ChangeRefused: Story = {
  render: () => renderSection({
    startStops: { state: "off", by: OPERATOR, at: WHEN },
    changeError: "Operator sign-in required",
  }),
};

export const NarrowWidth: Story = {
  render: () => (
    <div className="w-[360px]">
      {renderSection({ startStops: { state: "on", by: OPERATOR, at: WHEN } })}
    </div>
  ),
};
