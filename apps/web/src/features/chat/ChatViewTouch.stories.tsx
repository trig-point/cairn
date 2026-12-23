import type { Meta, StoryObj } from "@storybook/react-vite";

import { ChatPanel, type ChatPanelProps } from "./AgentChat.tsx";
import type { TranscriptItem } from "./merge.ts";
import { storyNowMs, storySessionState } from "./storyFixtures.ts";

const meta = {
  title: "Chat/ChatPanel/Touch",
  component: ChatPanel,
  parameters: {
    layout: "fullscreen",
  },
  decorators: [
    (Story) => (
      <div className="h-screen bg-bg p-3">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ChatPanel>;

export default meta;

type Story = StoryObj<typeof meta>;

const sessionId = "4f1d8e2a-93c7-4b6e-a0d5-7c2e9b1f3a64";

const linkAndShortOutput: readonly TranscriptItem[] = [
  {
    kind: "you",
    itemId: "touch-001",
    revision: 1,
    recordedAt: "2026-10-12T09:00:00.000Z",
    text: "Where do the retry rules live?",
    clip: { clipped: false },
    abandoned: false,
    sender: { kind: "operator", via: "web" },
  },
  {
    kind: "agent",
    itemId: "touch-002",
    revision: 1,
    recordedAt: "2026-10-12T09:01:00.000Z",
    text: "They follow the [retry runbook](https://localhost/runbook). The billing tests pass.",
    clip: { clipped: false },
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "touch-003",
    revision: 1,
    recordedAt: "2026-10-12T09:01:30.000Z",
    toolName: "exec_command",
    inputSummary: "pnpm test --filter billing",
    text: "3 passed",
    clip: { clipped: false },
    abandoned: false,
  },
];

const args: ChatPanelProps = {
  machine: "orbit",
  agentName: "invoice-retry",
  sessionId,
  segments: [{ sessionId, state: storySessionState(sessionId, { items: linkAndShortOutput }) }],
  intervalMs: 1_000,
  nowMs: storyNowMs,
  toolCalls: true,
  toolRowsOpen: true,
  onShowToolCalls: () => undefined,
};

/** A link inside the agent's text and a one-line tool output, the two smallest things a finger may tap. */
export const LinkAndShortOutput: Story = { args };

const standaloneLink: readonly TranscriptItem[] = [
  {
    kind: "agent",
    itemId: "touch-101",
    revision: 1,
    recordedAt: "2026-10-12T09:02:00.000Z",
    text: "The retry rules are written up here:\n\n[open the retry steps](https://localhost/retry-steps)",
    clip: { clipped: false },
    abandoned: false,
  },
];

/** A link that is a paragraph by itself is not inside running text, so it takes the 44 px floor. */
export const StandaloneLink: Story = {
  args: { ...args, segments: [{ sessionId, state: storySessionState(sessionId, { items: standaloneLink }) }] },
};
