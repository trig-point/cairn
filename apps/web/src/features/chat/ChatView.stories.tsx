import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";

import { ChatPanel, ChatUnavailable, type ChatPanelProps } from "./AgentChat.tsx";
import { CHAT_HISTORY_ITEM_CAP } from "./controller.ts";
import { ChatEchoStore, echoAnchor, matchEchoes, type ChatSentPrompt } from "./echo.ts";
import { emptyTranscriptThread, mergeTranscriptRun, orderedTranscript, type TranscriptItem, type TranscriptRun } from "./merge.ts";
import {
  storyAbandonedBranch,
  storyConversation,
  storyDividerThread,
  storyNowMs,
  storySessionState,
} from "./storyFixtures.ts";

const meta = {
  title: "Chat/ChatPanel",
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

const sessionId = "9c72a1d4-6b1e-4f0a-8c55-2f3e8d1b7a90";
const baseArgs: ChatPanelProps = {
  machine: "orbit",
  agentName: "invoice-retry",
  sessionId,
  segments: [{ sessionId, state: storySessionState(sessionId) }],
  intervalMs: 1_000,
  nowMs: storyNowMs,
};

export const Conversation: Story = {
  args: baseArgs,
};

function threadArgs(items: readonly TranscriptItem[], toolCalls: boolean, toolRowsOpen = false): ChatPanelProps {
  return {
    ...baseArgs,
    toolCalls,
    toolRowsOpen,
    onShowToolCalls: () => undefined,
    segments: [{ sessionId, state: storySessionState(sessionId, { items }) }],
  };
}

/** The pinned footer, one story per state; the idle agent's footer adds nothing. */
export const FooterWorking: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "working", onShowTerminal: () => undefined },
};

export const FooterWaitingBlocked: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "blocked", onShowTerminal: () => undefined },
};

export const FooterWaitingQuestion: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "question", onShowTerminal: () => undefined },
};

export const FooterUnknown: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "unknown", onShowTerminal: () => undefined },
};

/** The feed's screen inference (CAI-2040): a pending check is quiet; a finished read without proof is loud. */
export const FooterCheckingScreen: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "checking", onShowTerminal: () => undefined },
};

export const FooterScreenNotRead: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "not-observed", onShowTerminal: () => undefined },
};

export const FooterInputUnknownUnreadable: Story = {
  args: {
    ...threadArgs(storyConversation, true),
    footer: "input-unknown",
    inputUnknownReason: "screen-unreadable",
    onShowTerminal: () => undefined,
  },
};

export const FooterInputUnknownUnparsed: Story = {
  args: {
    ...threadArgs(storyConversation, true),
    footer: "input-unknown",
    inputUnknownReason: "screen-unparsed",
    onShowTerminal: () => undefined,
  },
};

export const FooterInputUnknownPromptLayout: Story = {
  args: {
    ...threadArgs(storyConversation, true),
    footer: "input-unknown",
    inputUnknownReason: "prompt-unrecognized",
    agentKind: "codex",
    onShowTerminal: () => undefined,
  },
};

export const FooterIdle: Story = {
  args: { ...threadArgs(storyConversation, true), footer: "none", onShowTerminal: () => undefined },
};

const echoText = "Also check that a duplicate webhook cannot charge twice.";
const storyEcho = { sendId: "send-story-1", text: echoText, sentAt: "2026-09-29T16:47:02.000Z" } as const;
const recordedEcho: TranscriptItem = {
  kind: "you",
  itemId: "story-recorded-echo",
  revision: 1,
  recordedAt: "2026-09-29T16:47:03.000Z",
  text: echoText,
  clip: { clipped: false },
  abandoned: false,
  sender: { kind: "operator", via: "web" },
};

/** Sent from the composer and not yet in the session's record: plain, on the operator's side. */
export const EchoPending: Story = {
  args: { ...threadArgs(storyConversation, true), echoes: [storyEcho], footer: "working", onShowTerminal: () => undefined },
};

function restoredEchoes(): readonly ChatSentPrompt[] {
  const store = new ChatEchoStore();
  const scope = { nodeId: "orbit", vendor: "claude", paneId: "pane-invoice-retry" } as const;
  store.pending(scope, [], storyConversation, sessionId);
  store.pending(scope, [storyEcho], storyConversation, sessionId);
  store.pending({ ...scope, paneId: "another-pane" }, [], [], "another-session");
  return store.pending(scope, [storyEcho], storyConversation, sessionId);
}

export const EchoRestoredAfterAgentSwitch: Story = {
  args: { ...threadArgs(storyConversation, true), echoes: restoredEchoes(), footer: "working", onShowTerminal: () => undefined },
};

/** The recorded message took the echo's place. */
export const EchoReplaced: Story = {
  args: threadArgs([...storyConversation, recordedEcho], true),
};

function mergedTwice(): readonly TranscriptItem[] {
  const opened: TranscriptRun = {
    items: storyConversation,
    links: storyConversation.slice(1).map((item, index) => ({
      earlierId: (storyConversation[index] as TranscriptItem).itemId,
      laterId: item.itemId,
      adjacent: true,
    })),
  };
  const lastId = storyConversation.at(-1)?.itemId ?? "";
  const pollReply: TranscriptRun = {
    items: [recordedEcho],
    links: [{ earlierId: lastId, laterId: recordedEcho.itemId, adjacent: true }],
  };
  const thread = mergeTranscriptRun(mergeTranscriptRun(mergeTranscriptRun(emptyTranscriptThread, opened), pollReply), pollReply);
  return orderedTranscript(thread).items;
}

/** Two poll replies both carried the recorded message; it shows once, where the echo was. */
export const EchoDuplicatedPollReply: Story = {
  args: threadArgs(mergedTwice(), true),
};

const imageEcho = { sendId: "send-story-image", text: "just did it again", sentAt: "2026-09-29T16:47:02.000Z" } as const;
const recordedImagePrompt: TranscriptItem = {
  kind: "you",
  itemId: "story-recorded-image-prompt",
  revision: 1,
  recordedAt: "2026-09-29T16:47:04.000Z",
  text: "[Image #1] [Image #2]just did it again\nAttached image:\nAttached image:\n[image]\n[image]",
  clip: { clipped: false },
  abandoned: false,
  sender: { kind: "operator", via: "web" },
};
const imageThread = [...storyConversation, recordedImagePrompt];
const imageEchoPairs = matchEchoes(new Map(), [imageEcho], new Map([[imageEcho.sendId, echoAnchor(storyConversation)]]), imageThread);

/** A prompt sent with two images, once Claude Code has recorded it with its image tokens. */
export const EchoImagePromptRecorded: Story = {
  args: { ...threadArgs(imageThread, true), echoes: imageEchoPairs.has(imageEcho.sendId) ? [] : [imageEcho] },
};

const toolCallByInput = (inputSummary: string): TranscriptItem[] =>
  storyConversation.filter((item) => item.kind === "tool" && item.inputSummary === inputSummary);

/** Every tool row starts collapsed to its name and input; a click on the row opens its output. */
export const ToolCallsOn: Story = {
  args: threadArgs(storyConversation, true),
};

export const ToolCallsExpanded: Story = {
  args: threadArgs(storyConversation, true, true),
};

/** The chat's own text size, chosen in the switcher row; the smallest and largest steps. */
export const TextSizeSmallest: Story = {
  args: { ...threadArgs(storyConversation, true, true), textSize: 11 },
};

export const TextSizeLargest: Story = {
  args: { ...threadArgs(storyConversation, true, true), textSize: 20 },
};

/** Each run of hidden calls leaves one centred marker; clicking it turns the toggle on. */
export const ToolCallsOffWithMarkers: Story = {
  args: threadArgs(storyConversation, false),
};

export const ClippedOutput: Story = {
  args: threadArgs([...toolCallByInput("cat build.log"), storyConversation[11]].filter((item) => item !== undefined), true, true),
};

/** The command collapsed to one line, as the chat first shows it. */
export const ThousandRowCollapsed: Story = {
  args: threadArgs([storyConversation[7], ...toolCallByInput("seq 1 1000"), storyConversation[11]].filter((item) => item !== undefined), true),
};

/** Expanded, all 1,000 rows sit in the call's own scrolling box, and the reply below stays on screen. */
export const ThousandRowOutput: Story = {
  args: threadArgs([storyConversation[7], ...toolCallByInput("seq 1 1000"), storyConversation[11]].filter((item) => item !== undefined), true, true),
};

export const DividersToolCallsOn: Story = {
  args: threadArgs(storyDividerThread, true),
};

export const DividersToolCallsOff: Story = {
  args: threadArgs(storyDividerThread, false),
};

export const AbandonedAboveRewind: Story = {
  args: threadArgs(storyAbandonedBranch, true),
};

export const AbandonedAboveRewindToolCallsOff: Story = {
  args: threadArgs(storyAbandonedBranch, false),
};

export const RunningTool: Story = {
  args: threadArgs([storyConversation[8], ...toolCallByInput("pnpm test --filter billing")].filter((item) => item !== undefined), true, true),
};

export const OlderPagesToLoad: Story = {
  args: {
    ...baseArgs,
    segments: [{ sessionId, state: storySessionState(sessionId, { reachedStart: false }) }],
  },
};

const cappedHistory: readonly TranscriptItem[] = Array.from({ length: CHAT_HISTORY_ITEM_CAP }, (_slot, position) => (
  position % 2 === 0
    ? {
      kind: "you",
      itemId: `capped-${String(position)}`,
      revision: 1,
      recordedAt: new Date(storyNowMs - (CHAT_HISTORY_ITEM_CAP - position) * 1_000).toISOString(),
      text: `Message ${String(position + 1)} of the latest ${String(CHAT_HISTORY_ITEM_CAP)}`,
      clip: { clipped: false },
      abandoned: false,
      sender: { kind: "operator", via: "web" },
    }
    : {
      kind: "agent",
      itemId: `capped-${String(position)}`,
      revision: 1,
      recordedAt: new Date(storyNowMs - (CHAT_HISTORY_ITEM_CAP - position) * 1_000).toISOString(),
      text: `Message ${String(position + 1)} of the latest ${String(CHAT_HISTORY_ITEM_CAP)}`,
      clip: { clipped: false },
      abandoned: false,
    }
));

export const OlderHistoryCapped: Story = {
  args: {
    ...baseArgs,
    segments: [{ sessionId, state: storySessionState(sessionId, { items: cappedHistory, reachedStart: false }) }],
  },
};

export const LoadingOlderPage: Story = {
  args: {
    ...baseArgs,
    segments: [{ sessionId, state: storySessionState(sessionId, { reachedStart: false, loadingOlder: true }) }],
  },
};

export const Reading: Story = {
  args: {
    ...baseArgs,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, { status: "loading", items: [], reachedStart: false, newestRecordedAt: null }),
    }],
  },
};

export const ReadingWithoutConnection: Story = {
  args: {
    ...baseArgs,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, {
        status: "loading",
        items: [],
        reachedStart: false,
        newestRecordedAt: null,
        connectionNote: "the socket was not ready",
      }),
    }],
  },
};

export const NotRefreshed: Story = {
  args: {
    ...baseArgs,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, { connectionNote: "the connection closed before the machine answered" }),
    }],
  },
};

export const NoConversationYetCodex: Story = {
  args: { ...baseArgs, agentName: "codex-lane", sessionId: null, segments: [] },
};

export const EmptySession: Story = {
  args: {
    ...baseArgs,
    segments: [{ sessionId, state: storySessionState(sessionId, { items: [], newestRecordedAt: null }) }],
  },
};

export const ReadFailed: Story = {
  args: {
    ...baseArgs,
    onRetry: () => undefined,
    onShowTerminal: () => undefined,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, {
        status: "failed",
        failure: {
          code: "transcript-refused",
          transcriptRefusal: "reader-unavailable",
          message: "the machine's transcript reader is unavailable",
        },
      }),
    }],
  },
};

export const ConnectorDoesNotServe: Story = {
  args: {
    ...baseArgs,
    onRetry: () => undefined,
    onShowTerminal: () => undefined,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, {
        status: "failed",
        items: [],
        failure: { code: "not-implemented", message: "the machine does not advertise transcript.read" },
      }),
    }],
  },
};

export const SessionChanged: Story = {
  args: {
    ...baseArgs,
    sessionId: "4f1e0b27-9a3d-4c8e-b6d2-71a5c0e9f318",
    segments: [
      { sessionId, state: storySessionState(sessionId, { items: storyConversation.slice(6, 9) }) },
      {
        sessionId: "4f1e0b27-9a3d-4c8e-b6d2-71a5c0e9f318",
        state: storySessionState("4f1e0b27-9a3d-4c8e-b6d2-71a5c0e9f318", {
          reachedStart: true,
          items: [{
            kind: "you",
            itemId: "cleared-001",
            revision: 1,
            recordedAt: "2026-09-29T16:47:05.000Z",
            text: "Start over: write the retry backoff table first.",
            clip: { clipped: false },
            abandoned: false,
            sender: { kind: "operator", via: "web" },
          }],
        }),
      },
    ],
  },
};

export const MessagesMissing: Story = {
  args: {
    ...baseArgs,
    onLoadMissing: () => undefined,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, { gapsAfter: ["item-008"], fillingGaps: false }),
    }],
  },
};

export const LoadingMissingMessages: Story = {
  args: {
    ...baseArgs,
    segments: [{
      sessionId,
      state: storySessionState(sessionId, { gapsAfter: ["item-008"], fillingGaps: true }),
    }],
  },
};

export const MachineCannotServeChat: Story = {
  args: baseArgs,
  render: () => (
    <ChatUnavailable
      onShowTerminal={() => undefined}
      reason="Chat unavailable: the connector on orbit does not serve conversations yet. Use Terminal."
    />
  ),
};

/** Scrolled up to read history while a new reply arrives: the view holds and offers Jump to latest. */
function NewMessagesWhileScrolledUp(): React.JSX.Element {
  const [items, setItems] = useState<readonly TranscriptItem[]>(storyConversation.slice(0, -1));
  useEffect(() => {
    const log = document.querySelector<HTMLElement>("[data-chat-log]");
    if (log !== null) {
      log.scrollTop = 0;
      log.dispatchEvent(new Event("scroll"));
    }
    setItems(storyConversation);
  }, []);
  return (
    <ChatPanel
      {...baseArgs}
      segments={[{ sessionId, state: storySessionState(sessionId, { items }) }]}
    />
  );
}

export const JumpToLatest: Story = {
  args: baseArgs,
  render: () => <NewMessagesWhileScrolledUp />,
};

const senderIdentityThread: readonly TranscriptItem[] = [
  { kind: "you", itemId: "sender-op-web", revision: 1, recordedAt: "2026-09-29T16:40:00.000Z", text: "Check the retry window before merging.", clip: { clipped: false }, abandoned: false, sender: { kind: "operator", via: "web" } },
  { kind: "you", itemId: "sender-op-ask", revision: 1, recordedAt: "2026-09-29T16:41:00.000Z", text: "Keep test mode enabled for this PR.", clip: { clipped: false }, abandoned: false, sender: { kind: "operator", via: "ask" } },
  { kind: "you", itemId: "sender-director", revision: 1, recordedAt: "2026-09-29T16:42:00.000Z", text: "Pause merge until the release cut finishes.", clip: { clipped: false }, abandoned: false, sender: { kind: "director", relation: "your", name: "cairn-director", machine: "worker-a" } },
  { kind: "you", itemId: "sender-orch", revision: 1, recordedAt: "2026-09-29T16:43:00.000Z", text: "Run the retry tests and report back.", clip: { clipped: false }, abandoned: false, sender: { kind: "orchestrator", relation: "your", name: "billing-orch", machine: "orbit" } },
  { kind: "you", itemId: "sender-lane", revision: 1, recordedAt: "2026-09-29T16:44:00.000Z", text: "Shared fixture updated on worker-b.", clip: { clipped: false }, abandoned: false, sender: { kind: "lane", name: "audit-lane", machine: "worker-b" } },
  { kind: "you", itemId: "sender-auto", revision: 1, recordedAt: "2026-09-29T16:45:00.000Z", text: "Nightly check requested a status line.", clip: { clipped: false }, abandoned: false, sender: { kind: "automation", machine: "orbit" } },
  { kind: "you", itemId: "sender-unverified", revision: 1, recordedAt: "2026-09-29T16:46:00.000Z", text: "Typed directly in the terminal without a sidecar record.", clip: { clipped: false }, abandoned: false },
  { kind: "agent", itemId: "sender-reply", revision: 1, recordedAt: "2026-09-29T16:47:00.000Z", text: "Retry window verified and tests are green.", clip: { clipped: false }, abandoned: false },
];

/** Verified operator prompts sit on the right; incoming agents, automation, and unverified prompts sit on the left. */
export const SenderIdentities: Story = {
  args: threadArgs(senderIdentityThread, true),
};
