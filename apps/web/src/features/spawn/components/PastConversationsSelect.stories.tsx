import type { Meta, StoryObj } from "@storybook/react-vite";
import type { AgentSessionsListedMessage } from "@cairn/contract";

import { PastConversationsList } from "./PastConversationsSelect.tsx";

const NOW = new Date("2026-10-07T12:00:00.000Z");

const meta = {
  title: "Spawn/PastConversations",
  component: PastConversationsList,
  args: { state: undefined, now: NOW, value: "", openSessions: new Map(), onChange: () => undefined },
} satisfies Meta<typeof PastConversationsList>;

export default meta;

type Story = StoryObj<typeof meta>;

function listed(overrides: Partial<AgentSessionsListedMessage> = {}): AgentSessionsListedMessage {
  return {
    type: "agent.sessions.listed",
    requestId: "sessions-story",
    nodeId: "mac",
    kind: "claude",
    workingDirectory: "/srv/work/project",
    entries: [
      { sessionId: "session-a", title: "Claude cairn orchestrator handoff", lastActiveAt: "2026-10-07T11:55:00.000Z" },
      { sessionId: "session-b", title: "Review CAI-2417 approach gate", lastActiveAt: "2026-10-07T06:12:00.000Z" },
      { sessionId: "session-c", title: "Use codex-chat-orch in herdr", lastActiveAt: "2026-09-29T21:02:59.000Z" },
    ],
    olderCount: 0,
    complete: true,
    unreadable: 0,
    ...overrides,
  };
}

export const Loading: Story = {};

export const Listed: Story = { args: { state: { kind: "listed", listing: listed() } } };

export const Chosen: Story = { args: { state: { kind: "listed", listing: listed() }, value: "session-b" } };

export const OneAlreadyOpen: Story = {
  args: { state: { kind: "listed", listing: listed() }, openSessions: new Map([["session-a", "claude-cairn-orch"]]) },
};

export const OlderNotShown: Story = { args: { state: { kind: "listed", listing: listed({ olderCount: 34 }) } } };

export const Incomplete: Story = { args: { state: { kind: "listed", listing: listed({ olderCount: 980, complete: false }) } } };

export const SomeUnreadable: Story = { args: { state: { kind: "listed", listing: listed({ unreadable: 2 }) } } };

export const Empty: Story = { args: { state: { kind: "listed", listing: listed({ entries: [] }) } } };

export const StoreUnreadable: Story = {
  args: { state: { kind: "error", message: "Codex conversations could not be read on this machine" } },
};
