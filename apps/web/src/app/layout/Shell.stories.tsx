import type { Meta, StoryObj } from "@storybook/react-vite";

import { CenterEmpty } from "../components/CenterEmpty.tsx";
import { AuthProvider } from "../auth.ts";
import { MachineFeedsStrip, NeedsYouStrip } from "../../shared/index.ts";
import { Shell } from "./Shell.tsx";

const meta = {
  title: "App/Shell",
  component: Shell,
} satisfies Meta<typeof Shell>;

export default meta;

type Story = StoryObj<typeof meta>;

function SlotPlaceholder({ label }: { label: string }): React.JSX.Element {
  return (
    <div className="flex min-h-12 items-center border border-dashed border-border-strong bg-bg-sunk px-4 py-3 text-step--1 text-ink-2">
      {label}
    </div>
  );
}

const composedFeeds = [
  { machine: "atlas", feed: "live" as const, since: null },
  { machine: "orbit", feed: "live" as const, since: null },
];

const composedItems = [
  {
    id: "invoice-retry",
    machine: "orbit",
    sessionId: "session-invoice-retry",
    agentName: "invoice-retry",
    kind: "question" as const,
    ageSeconds: 41,
    stale: false,
    asOf: null,
  },
];

export const At1280: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="h-[720px] w-[1280px] bg-bg">
      <Shell
        bottomStrip={<SlotPlaceholder label="machine-feeds strip slot" />}
        center={<SlotPlaceholder label="center slot" />}
        rail={<SlotPlaceholder label="rail slot" />}
        topStrip={<SlotPlaceholder label="needs-you strip slot" />}
      />
    </div>
  ),
};

export const At1920: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="h-[720px] w-[1920px] bg-bg">
      <Shell
        bottomStrip={<SlotPlaceholder label="machine-feeds strip slot" />}
        center={<SlotPlaceholder label="center slot" />}
        rail={<SlotPlaceholder label="rail slot" />}
        topStrip={<SlotPlaceholder label="needs-you strip slot" />}
      />
    </div>
  ),
};

export const ComposedChrome: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="h-[720px] w-[1280px] bg-bg">
      <Shell
        bottomStrip={<MachineFeedsStrip feeds={composedFeeds} />}
        center={<CenterEmpty feeds={composedFeeds} />}
        rail={<SlotPlaceholder label="rail slot" />}
        topStrip={
          <NeedsYouStrip
            feeds={composedFeeds}
            items={composedItems}
            onSelect={() => undefined}
          />
        }
      />
    </div>
  ),
};

export const SignedInWithPassphrase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="h-[720px] w-[1280px] bg-bg">
      <AuthProvider value={{ token: "fixture-token" }}>
        <Shell
          center={<SlotPlaceholder label="center slot" />}
          rail={<SlotPlaceholder label="rail slot" />}
        />
      </AuthProvider>
    </div>
  ),
};

export const SignedInThroughAccess: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <div className="h-[720px] w-[1280px] bg-bg">
      <AuthProvider value={{ accessSession: true }}>
        <Shell
          center={<SlotPlaceholder label="center slot" />}
          rail={<SlotPlaceholder label="rail slot" />}
        />
      </AuthProvider>
    </div>
  ),
};
