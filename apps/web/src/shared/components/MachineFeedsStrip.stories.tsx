import type { Meta, StoryObj } from "@storybook/react-vite";

import { MachineFeedsStrip, type MachineFeed } from "./MachineFeedsStrip.tsx";

const meta = {
  title: "Shared/MachineFeedsStrip",
  component: MachineFeedsStrip,
} satisfies Meta<typeof MachineFeedsStrip>;

export default meta;

type Story = StoryObj<typeof meta>;

const allLiveFeeds: readonly MachineFeed[] = [
  { machine: "atlas", feed: "live", since: null },
  { machine: "orbit", feed: "live", since: null },
  { machine: "quarry", feed: "live", since: null },
];

export const AllLive: Story = {
  args: { feeds: allLiveFeeds },
};

export const DroppedAndUnreachable: Story = {
  args: {
    feeds: [
      { machine: "atlas", feed: "live", since: null },
      { machine: "foundry", feed: "dropped", since: "2026-09-02T20:41:00.000Z" },
      { machine: "quarry", feed: "unreachable", since: "2026-09-02T18:20:00.000Z" },
    ],
  },
};
