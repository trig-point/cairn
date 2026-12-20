import type { Meta, StoryObj } from "@storybook/react-vite";
import { useMemo } from "react";
import { expect, userEvent, waitFor } from "storybook/test";

import { AgentSurface, type TerminalChat } from "./AgentSurface.tsx";
import { PhoneChatWithQuestion, PhoneTerminalWorking } from "./AgentSurface.stories.tsx";
import {
  ChatTranscriptProvider,
  ChatTranscriptStore,
  type ChatTranscriptTransport,
  type TranscriptItem,
  type TranscriptItemReadOutcome,
} from "../../chat/index.ts";
import { AgentChat } from "../../chat/index.tsx";
import { LeaseProvider, LeaseStateStore } from "../../lease/index.ts";
import { RenameProvider, RenameStateStore } from "../../rename/index.ts";

const meta = {
  title: "Agent/AgentSurface/Phone touch",
  component: AgentSurface,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof AgentSurface>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The phone top bar with its rename field open. */
export const RenameOpen: Story = {
  ...PhoneTerminalWorking,
  decorators: [
    ...[PhoneTerminalWorking.decorators ?? []].flat(),
    (Story) => (
      <LeaseProvider value={{ store: new LeaseStateStore(), claimLease: () => false, releaseLease: () => false }}>
        <RenameProvider value={{ store: new RenameStateStore(), sendRename: () => false }}>
          <Story />
        </RenameProvider>
      </LeaseProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const rename = canvasElement.querySelector<HTMLButtonElement>("[data-rename-button]");
    if (rename === null) {
      throw new Error("the story draws no Rename button");
    }
    await userEvent.click(rename);
    await waitFor(() => expect(canvasElement.querySelector(".rename-field__input")).not.toBeNull());
  },
};

const sessionId = "6d2e9f41-0b7a-4c3d-9e85-1a4f7c2b8d60";
const wholeOutput = Array.from({ length: 400 }, (_, row) => `[build] step ${String(row + 1).padStart(3, "0")} compiled packages/billing`).join("\n");
const wholeBytes = new TextEncoder().encode(wholeOutput).byteLength;
const shownBytes = 1_024;

const clippedTranscript: readonly TranscriptItem[] = [
  {
    kind: "you",
    itemId: "phone-ask",
    revision: 1,
    recordedAt: "2026-10-12T09:00:00.000Z",
    text: "Build billing and show me the log.",
    clip: { clipped: false },
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "phone-build",
    revision: 1,
    recordedAt: "2026-10-12T09:00:20.000Z",
    toolName: "exec_command",
    inputSummary: "pnpm build --filter billing",
    text: wholeOutput.slice(0, shownBytes),
    clip: { clipped: true, shownBytes, totalBytes: wholeBytes },
    abandoned: false,
  },
];

/** A machine that answers the transcript read with the clipped call and every full-output read whole. */
function clippedOutputMachine(): ChatTranscriptTransport {
  let reads = 0;
  return {
    store: new ChatTranscriptStore(),
    readTranscript: (_request, onSettle) => {
      reads += 1;
      queueMicrotask(() => onSettle({ kind: "page", items: [...clippedTranscript], cursor: "older", reachedEnd: true }));
      return `phone-read-${String(reads)}`;
    },
    readTranscriptItem: (request, onSettle) => {
      reads += 1;
      const outcome: TranscriptItemReadOutcome = { kind: "chunk", text: wholeOutput.slice(request.offset), nextOffset: wholeBytes, totalBytes: wholeBytes, last: true };
      queueMicrotask(() => onSettle(outcome));
      return `phone-read-${String(reads)}`;
    },
  };
}

function WithClippedOutputMachine({ children }: { children: React.ReactNode }): React.JSX.Element {
  const transport = useMemo(clippedOutputMachine, []);
  return <ChatTranscriptProvider value={transport}>{children}</ChatTranscriptProvider>;
}

const clippedChat: TerminalChat = {
  tabLabel: "Chat",
  initialView: "chat",
  initialToolCalls: true,
  // The machine sits inside the chat slot so a test that mounts only the story's args still has it.
  render: ({ active, showTerminal, showToolCalls, toolCalls }) => (
    <WithClippedOutputMachine>
      <AgentChat
        active={active}
        agentName="invoice-retry"
        paneId="pane-invoice-retry"
        bare
        fullOutput={{ kind: "available" }}
        nodeId="orbit"
        onShowTerminal={showTerminal}
        onShowToolCalls={showToolCalls}
        sessionId={sessionId}
        toolCalls={toolCalls}
        vendor="claude"
      />
    </WithClippedOutputMachine>
  ),
};

const phoneChatArgs = PhoneChatWithQuestion.args;
if (phoneChatArgs?.terminal === undefined || phoneChatArgs.terminal === null) {
  throw new Error("PhoneChatWithQuestion has no terminal to put the chat in");
}

/** On the phone, a clipped tool call in the chat offers Show full output under its opened row. */
export const ClippedToolOutput: Story = {
  ...(PhoneChatWithQuestion.decorators === undefined ? {} : { decorators: PhoneChatWithQuestion.decorators }),
  args: { ...phoneChatArgs, terminal: { ...phoneChatArgs.terminal, chat: clippedChat } },
};
