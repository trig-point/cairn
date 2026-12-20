import type { Meta, StoryObj } from "@storybook/react-vite";

import { NeedsYouStrip } from "./NeedsYouStrip.tsx";
import type { MachineFeed, NeedsYouItem } from "../fleet/model.js";

const meta = {
  title: "Shared/NeedsYouStrip/Touch",
  component: NeedsYouStrip,
} satisfies Meta<typeof NeedsYouStrip>;

export default meta;

type Story = StoryObj<typeof meta>;

const feeds: readonly MachineFeed[] = [
  { machine: "atlas", feed: "live", since: null },
  { machine: "orbit", feed: "live", since: null },
];

const agentNames = [
  "invoice-retry",
  "migrate-sandbox",
  "docs-gardener",
  "billing-webhooks",
  "release-notes",
  "flake-hunter",
  "schema-diff",
  "deploy-watch",
] as const;

const kinds = ["question", "blocked", "unknown"] as const;

const eightItems: readonly NeedsYouItem[] = agentNames.map((agentName, position) => {
  const kind = kinds[position % kinds.length] ?? "question";
  return {
    id: agentName,
    machine: "orbit",
    sessionId: `session-${agentName}`,
    agentName,
    kind,
    ...(kind === "unknown" ? { inputUnknownReason: "prompt-unrecognized" as const } : {}),
    ageSeconds: 60 * (position + 1),
    stale: false,
    asOf: null,
  };
});

/**
 * Eight agents waiting at once, some with an unknown input state and its Dismiss button. On a phone,
 * the inner screen and a desktop, no item or Dismiss button may shrink under a finger's width.
 */
export const EightItems: Story = {
  args: {
    feeds,
    items: eightItems,
    selectedSessionId: "session-invoice-retry",
  },
};
