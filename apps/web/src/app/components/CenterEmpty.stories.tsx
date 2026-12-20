import type { Meta, StoryObj } from "@storybook/react-vite";

import { CenterEmpty, type MachineFeed } from "./CenterEmpty.tsx";

const meta = {
  title: "App/CenterEmpty",
  component: CenterEmpty,
} satisfies Meta<typeof CenterEmpty>;

export default meta;

type Story = StoryObj<typeof meta>;

const liveFeeds: readonly MachineFeed[] = [
  { machine: "atlas", feed: "live", since: null },
  { machine: "orbit", feed: "live", since: null },
];

export const WithFeedCaveats: Story = {
  args: {
    feeds: [
      { machine: "orbit", feed: "live", since: null },
      { machine: "foundry", feed: "dropped", since: "2026-09-02T20:41:00.000Z" },
      { machine: "quarry", feed: "unreachable", since: "2026-09-02T18:20:00.000Z" },
    ],
  },
};

export const AllFeedsLive: Story = {
  args: { feeds: liveFeeds },
};
