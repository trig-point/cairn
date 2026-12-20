import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useState } from "react";

import { NeedsYouStrip } from "./NeedsYouStrip.tsx";
import type { MachineFeed, NeedsYouItem } from "../fleet/model.js";

const meta = {
  title: "Shared/NeedsYouStrip",
  component: NeedsYouStrip,
} satisfies Meta<typeof NeedsYouStrip>;

export default meta;

type Story = StoryObj<typeof meta>;

const liveFeeds: readonly MachineFeed[] = [
  { machine: "atlas", feed: "live", since: null },
  { machine: "orbit", feed: "live", since: null },
];

const threeItemFeeds: readonly MachineFeed[] = [
  ...liveFeeds,
  { machine: "foundry", feed: "dropped", since: "2026-09-02T20:41:00.000Z" },
];

const threeItems: readonly NeedsYouItem[] = [
  {
    id: "invoice-retry",
    machine: "orbit",
    sessionId: "session-invoice-retry",
    agentName: "invoice-retry",
    kind: "question",
    ageSeconds: 240,
    stale: false,
    asOf: null,
  },
  {
    id: "migrate-sandbox",
    machine: "orbit",
    sessionId: "session-migrate-sandbox",
    agentName: "migrate-sandbox",
    kind: "blocked",
    ageSeconds: 540,
    stale: false,
    asOf: null,
  },
  {
    id: "docs-gardener",
    machine: "orbit",
    sessionId: "session-docs-gardener",
    agentName: "docs-gardener",
    kind: "question",
    ageSeconds: 0,
    stale: true,
    asOf: "2026-09-02T20:41:00.000Z",
  },
];

const staleItem: NeedsYouItem = {
  id: "docs-gardener",
  machine: "orbit",
  sessionId: "session-docs-gardener",
  agentName: "docs-gardener",
  kind: "question",
  ageSeconds: 0,
  stale: true,
  asOf: "2026-09-02T20:41:00.000Z",
};

export const ThreeItems: Story = {
  args: {
    feeds: threeItemFeeds,
    items: threeItems,
    selectedSessionId: "session-invoice-retry",
  },
};

export const StaleItem: Story = {
  args: {
    feeds: [{ machine: "foundry", feed: "dropped", since: "2026-09-02T20:41:00.000Z" }],
    items: [staleItem],
  },
};

export const ZeroWithDroppedFeed: Story = {
  args: {
    feeds: [
      { machine: "orbit", feed: "live", since: null },
      { machine: "foundry", feed: "dropped", since: "2026-09-02T20:41:00.000Z" },
      { machine: "quarry", feed: "unreachable", since: "2026-09-02T18:20:00.000Z" },
    ],
    items: [],
  },
};

/** Loud unknown input states join the strip with their reasons; pending checks never do (CAI-2040). */
export const InputUnknownItems: Story = {
  args: {
    items: [
      {
        id: "invoice-retry",
        machine: "orbit",
        sessionId: "session-invoice-retry",
        agentName: "invoice-retry",
        kind: "question",
        ageSeconds: 240,
        stale: false,
        asOf: null,
      },
      {
        id: "screen-unreadable",
        machine: "orbit",
        sessionId: "session-screen-unreadable",
        agentName: "ledger-sync",
        kind: "unknown",
        inputUnknownReason: "screen-unreadable",
        ageSeconds: 30,
        stale: false,
        asOf: null,
      },
      {
        id: "screen-unparsed",
        machine: "orbit",
        sessionId: "session-screen-unparsed",
        agentName: "codex-approval",
        kind: "unknown",
        inputUnknownReason: "screen-unparsed",
        ageSeconds: 75,
        stale: false,
        asOf: null,
      },
      {
        id: "prompt-unrecognized",
        machine: "orbit",
        sessionId: "session-prompt-unrecognized",
        agentName: "claude-after-update",
        kind: "unknown",
        inputUnknownReason: "prompt-unrecognized",
        ageSeconds: 120,
        stale: false,
        asOf: null,
      },
    ],
    feeds: liveFeeds,
  },
};

interface FlipStep {
  readonly items: readonly NeedsYouItem[];
  readonly holdMs: number;
}

/** Plays the steps in order, then starts again, so a story shows the strip moving. */
function FlippingStrip({ steps, reducedMotion }: { readonly steps: readonly FlipStep[]; readonly reducedMotion?: boolean }): React.JSX.Element {
  const [stepIndex, setStepIndex] = useState(0);
  const step = steps[stepIndex % steps.length] ?? { items: [], holdMs: 1_000 };
  useEffect(() => {
    const handle = setTimeout(() => setStepIndex((index) => index + 1), step.holdMs);
    return () => clearTimeout(handle);
  }, [step.holdMs, stepIndex]);
  return (
    <div>
      <NeedsYouStrip feeds={liveFeeds} items={step.items} {...(reducedMotion === undefined ? {} : { reducedMotion })} />
      <p className="px-5 py-2 text-step--1 text-ink-3">content below the strip</p>
    </div>
  );
}

const oneQuestion: readonly NeedsYouItem[] = threeItems.slice(0, 1);

/** The need arrives after a second; the strip waits half a second, then eases in. */
export const Entering: Story = {
  args: { feeds: liveFeeds, items: [] },
  render: () => <FlippingStrip steps={[{ items: [], holdMs: 1_000 }, { items: oneQuestion, holdMs: 3_000 }]} />,
};

/** Shown at first render; the need clears after a second and a half, and the strip eases out. */
export const Leaving: Story = {
  args: { feeds: liveFeeds, items: oneQuestion },
  render: () => <FlippingStrip steps={[{ items: oneQuestion, holdMs: 1_500 }, { items: [], holdMs: 2_500 }]} />,
};

/** A 300 ms flip is shorter than the show delay, so the strip never appears. */
export const BriefFlipIgnored: Story = {
  args: { feeds: liveFeeds, items: [] },
  render: () => <FlippingStrip steps={[{ items: [], holdMs: 1_500 }, { items: oneQuestion, holdMs: 300 }]} />,
};

/** With reduced motion the strip appears and leaves without easing. */
export const ReducedMotion: Story = {
  args: { feeds: liveFeeds, items: [] },
  render: () => (
    <FlippingStrip
      reducedMotion
      steps={[{ items: [], holdMs: 1_000 }, { items: oneQuestion, holdMs: 2_500 }]}
    />
  ),
};
