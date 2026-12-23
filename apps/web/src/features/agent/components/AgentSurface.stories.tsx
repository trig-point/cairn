import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useState } from "react";
import { isSlashPrompt } from "@cairn/contract";
import { expect, userEvent, within } from "storybook/test";

import {
  AgentSurface,
  type AgentSurfaceProps,
  type KillEvidence,
  type TerminalFrameProps,
} from "./AgentSurface.tsx";
import { useTerminalPane } from "../../terminal/index.ts";
import type { AnswerRecord } from "../../answer/index.ts";
import type { LeaseState } from "../../lease/index.ts";
import {
  type AgentQuestion,
  type AgentRow,
  type MachineFeed,
  type RecentSend,
} from "../surfaceState.ts";
import { sendKeysForAgent } from "../sendKeysForAgent.ts";
import { ComposerDraftsFixture } from "./composerDraftsFixture.tsx";
import { AgentNameHeading } from "../../rename/index.tsx";
import { KeyboardStateStore } from "../../keyboard/index.ts";
import { SendStateStore, type SendTransportContextValue } from "../../send/index.ts";
import { chatSentPrompts, useChatTextSize, type TranscriptItem } from "../../chat/index.ts";
import { ChatPanel, ChatUnavailable } from "../../chat/index.tsx";

const meta = {
  title: "Agent/AgentSurface",
  component: AgentSurface,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof AgentSurface>;

export default meta;

type Story = StoryObj<typeof meta>;

const currentUser = "operator";
const leaseYoursState: LeaseState = {
  kind: "yours",
  ownerId: currentUser,
  epoch: 4,
  expiresAt: "2026-09-03T16:48:00.000Z",
  reason: null,
  requestId: null,
  asOf: "2026-09-03T16:43:00.000Z",
};
const leaseHeldState: LeaseState = {
  kind: "held-by-someone-else",
  ownerId: "another-operator",
  epoch: 4,
  expiresAt: "2026-09-03T16:48:00.000Z",
  reason: null,
  requestId: null,
  asOf: "2026-09-03T16:43:00.000Z",
};
const leaseUnclaimedState: LeaseState = {
  kind: "unclaimed",
  ownerId: null,
  epoch: 3,
  expiresAt: null,
  reason: null,
  requestId: null,
  asOf: "2026-09-03T16:43:00.000Z",
};
const leaseStaleOwnerState: LeaseState = {
  kind: "stale-owner",
  ownerId: "disconnected-operator",
  epoch: 5,
  expiresAt: null,
  reason: "disconnected",
  requestId: null,
  asOf: "2026-09-03T16:41:00.000Z",
};
const leaseUnknownState: LeaseState = {
  kind: "lease-unknown",
  ownerId: currentUser,
  epoch: 4,
  expiresAt: "2026-09-03T16:48:00.000Z",
  reason: "connection-lost",
  requestId: null,
  asOf: "2026-09-03T16:43:00.000Z",
};
const leaseClaimPendingState: LeaseState = {
  kind: "claim-pending",
  ownerId: null,
  epoch: 3,
  expiresAt: null,
  reason: null,
  requestId: "claim-story",
  asOf: "2026-09-03T16:43:00.000Z",
};
const leaseReleasePendingState: LeaseState = {
  kind: "release-pending",
  ownerId: currentUser,
  epoch: 4,
  expiresAt: "2026-09-03T16:48:00.000Z",
  reason: null,
  requestId: "release-story",
  asOf: "2026-09-03T16:43:00.000Z",
};
const liveMachineFeed: MachineFeed = {
  machine: "orbit",
  feed: "live",
  since: null,
};
const droppedMachineFeed: MachineFeed = {
  machine: "orbit",
  feed: "dropped",
  since: "2026-09-03T16:41:00",
};
const liveAgent: AgentRow = {
  id: "invoice-retry",
  name: "invoice-retry",
  machine: "orbit",
  parentId: "atlas-orch",
  sessionId: "session-invoice-retry",
  paneId: "pane-invoice-retry",
  questionId: null,
  liveness: "live",
  assignment: "waiting",
  quietSeconds: 240,
  asOf: null,
  feed: "live",
  occurrenceId: "occurrence-invoice-retry",
};
const claudePickerAgent: AgentRow = { ...liveAgent, agentKind: "claude" };
const codexPickerAgent: AgentRow = { ...liveAgent, agentKind: "codex" };
const launchlessAgent: AgentRow = (() => {
  const { occurrenceId: unusedOccurrenceId, ...rowWithoutLaunch } = liveAgent;
  void unusedOccurrenceId;
  return rowWithoutLaunch;
})();
const staleAgent: AgentRow = {
  ...liveAgent,
  quietSeconds: null,
  asOf: "2026-09-03T16:41:00",
  feed: "dropped",
};
const pendingQuestion: AgentQuestion = {
  id: "question-17",
};
const codexProseQuestion: AgentQuestion = {
  id: "question-31",
};
const panePlaceholder = (
  label: string,
): React.JSX.Element => (
  <div
    className="flex h-full min-h-0 items-start overflow-auto p-4 font-mono text-step--1"
    style={{
      backgroundColor: "var(--color-term-bg)",
      color: "var(--color-term-fg)",
    }}
  >
    <span>{label}</span>
  </div>
);
const attachedTerminal: TerminalFrameProps = {
  frameState: "attached",
  droppedOutput: false,
  paneContent: panePlaceholder("16:43:02  holding for an operator decision"),
  protocolError: null,
};
const killEvidence: KillEvidence = {
  runtime: "2h 04m",
  lastOutputAge: "12s",
  parent: "atlas-orch",
  boundedWaitSeconds: 30,
};
const killFolderAgent: AgentRow = { ...liveAgent, cwd: "/srv/work/invoices" };
const recentSends: RecentSend[] = [
  {
    id: "send-seen",
    requestId: "send-seen",
    kind: "prompt",
    nodeId: "orbit",
    sessionId: "session-invoice-retry",
    text: "review the webhook diff",
    sentAt: "2026-09-03T16:42:00",
    status: "seen",
  },
  {
    id: "send-waiting",
    requestId: "send-waiting",
    kind: "input",
    nodeId: "orbit",
    sessionId: "session-invoice-retry",
    text: "inspect the focused test output before continuing",
    sentAt: "2026-09-03T16:42:45",
    status: "sent",
  },
  {
    id: "send-missing",
    requestId: "send-missing",
    kind: "input",
    nodeId: "orbit",
    sessionId: "session-invoice-retry",
    text: "run the focused test suite and report the result",
    sentAt: "2026-09-03T16:40:00",
    status: "not-seen",
  },
  {
    id: "send-failed",
    requestId: "send-failed",
    kind: "prompt",
    nodeId: "orbit",
    sessionId: "session-invoice-retry",
    text: "send through the unsupported path",
    sentAt: "2026-09-03T16:39:00",
    status: "failed",
    errorCode: "not-implemented",
  },
  {
    id: "send-unknown",
    requestId: "send-unknown",
    kind: "prompt",
    nodeId: "orbit",
    sessionId: "session-invoice-retry",
    text: "wait for the lost socket outcome",
    sentAt: "2026-09-03T16:38:00",
    status: "unknown",
    unknownReason: "connection lost while pending",
  },
];
const staleRecentSends: RecentSend[] = [
  {
    id: "send-stale",
    requestId: "send-stale",
    kind: "input",
    nodeId: "orbit",
    sessionId: "session-invoice-retry",
    text: "confirm the dropped-feed send outcome",
    sentAt: "2026-09-03T16:40:00",
    status: "sent",
  },
];
const stopTransport: SendTransportContextValue = {
  store: new SendStateStore(),
  keyboardStore: new KeyboardStateStore(),
  sendInput: () => false,
  sendKeys: (key, epoch, data) => {
    if (
      key.nodeId !== liveAgent.machine
      || key.sessionId !== liveAgent.sessionId
      || epoch !== leaseYoursState.epoch
      || data !== "\u0003"
    ) {
      throw new Error("Stop did not use the selected agent's session.keys interrupt path");
    }
    return true;
  },
  sendPrompt: () => false,
};

function stopAgent(): boolean {
  return sendKeysForAgent(
    { machine: liveAgent.machine, sessionId: "session-invoice-retry" },
    liveAgent.feed,
    leaseYoursState,
    stopTransport,
    "\u0003",
  );
}

const answerRecordBase: AnswerRecord = {
  id: "answer-request",
  requestId: "answer-request",
  nodeId: "orbit",
  sessionId: "session-invoice-retry",
  agentId: "agent-invoice-retry",
  questionId: "question-17",
  answer: "Production",
  sentAt: "2026-09-03T16:42:00",
  status: "sent",
};

function createBaseProps(overrides: Partial<AgentSurfaceProps> = {}): AgentSurfaceProps {
  return {
    agent: liveAgent,
    machineFeed: liveMachineFeed,
    currentUser,
    leaseOwner: currentUser,
    leaseState: leaseYoursState,
    terminal: attachedTerminal,
    question: null,
    sends: recentSends,
    ...overrides,
  };
}

export const LiveQuestion: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question" },
    question: pendingQuestion,
    terminal: attachedTerminal,
  }),
};

/** Claude's menu has a "Type something." row, so the composer answers it instead of prompting. */
export const LiveQuestionWithTextField: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question", questionAcceptsText: true },
    question: { ...pendingQuestion, acceptsText: true },
    terminal: attachedTerminal,
  }),
};

function QuestionChangesMidDraftSurface(): React.JSX.Element {
  const [question, setQuestion] = useState<AgentQuestion | null>({ ...pendingQuestion, acceptsText: true });
  const [sends, setSends] = useState<readonly string[]>([]);
  const record = (send: string): void => {
    setSends((previousSends) => [...previousSends, send]);
  };
  return (
    <div className="grid h-screen min-h-0 grid-rows-[auto_minmax(0,1fr)]">
      <div className="flex gap-2 p-2">
        <button type="button" onClick={() => { setQuestion({ ...pendingQuestion, id: "question-18", acceptsText: true }); }}>
          Next question
        </button>
        <button type="button" onClick={() => { setQuestion(null); }}>
          Clear question
        </button>
        <output data-story-sends>{sends.join("|")}</output>
      </div>
      <AgentSurface
        {...createBaseProps({
          agent: {
            ...claudePickerAgent,
            liveness: "unknown",
            assignment: question === null ? "waiting" : "question",
            questionAcceptsText: question !== null,
          },
          question,
          terminal: attachedTerminal,
          onAnswer: (questionId, answer) => {
            record(`answer:${questionId}:${answer}`);
            return "request-1";
          },
          onSendPrompt: (prompt) => {
            record(`prompt:${prompt}`);
            return true;
          },
        })}
      />
    </div>
  );
}

/** A draft typed for one question is held when the question changes or goes away before send. */
export const QuestionChangesMidDraft: Story = {
  args: createBaseProps({ question: { ...pendingQuestion, acceptsText: true } }),
  render: () => <QuestionChangesMidDraftSurface />,
};

// The answer box is driven by the question state alone, so a Codex prose question reaches the same
// surface as a Claude one once the sidecar raises it (CAI-1881).
export const CodexProseQuestion: Story = {
  args: createBaseProps({
    agent: {
      ...codexPickerAgent,
      liveness: "live",
      assignment: "question",
      questionId: "question-31",
      quietSeconds: 5,
    },
    question: codexProseQuestion,
    terminal: attachedTerminal,
  }),
};

function PanelAnswerSurface({ agent, question }: { agent: AgentRow; question: AgentQuestion }): React.JSX.Element {
  const [answers, setAnswers] = useState<readonly string[]>([]);
  return (
    <div className="grid h-screen min-h-0 grid-rows-[auto_minmax(0,1fr)]">
      <output data-story-answers>{JSON.stringify(answers)}</output>
      <AgentSurface
        {...createBaseProps({
          agent,
          question,
          terminal: attachedTerminal,
          onAnswer: (questionId, answer, freeText) => {
            setAnswers((previousAnswers) => [
              ...previousAnswers,
              JSON.stringify({ questionId, answer, freeText: freeText ?? null }),
            ]);
            return "request-1";
          },
        })}
      />
    </div>
  );
}

/** The question panel's answer box records what it sends, for a Claude field and a Codex question. */
export const PanelAnswerClaudeTextField: Story = {
  args: createBaseProps({ question: { ...pendingQuestion, acceptsText: true } }),
  render: () => (
    <PanelAnswerSurface
      agent={{ ...claudePickerAgent, liveness: "unknown", assignment: "question", questionAcceptsText: true }}
      question={{ ...pendingQuestion, acceptsText: true }}
    />
  ),
};

export const PanelAnswerCodexQuestion: Story = {
  args: createBaseProps({ question: codexProseQuestion }),
  render: () => (
    <PanelAnswerSurface
      agent={{ ...codexPickerAgent, liveness: "live", assignment: "question", questionId: "question-31", quietSeconds: 5 }}
      question={codexProseQuestion}
    />
  ),
};

/** A refused keystroke and an input notice share the keyboard line, side by side. */
export const InputUnknownBesideRefusal: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "unknown", inputUnknownReason: "prompt-unrecognized", agentKind: "claude" },
    question: null,
    terminal: { ...attachedTerminal, keyboardRefusalReason: "Not sent" },
  }),
};

/** A finished read that could not prove the agent waiting: no answer box, the reason, and a warning. */
export const InputUnknownUnparsed: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "unknown", inputUnknownReason: "screen-unparsed" },
    question: null,
  }),
};

/** The first read is still in flight: a quiet line, no warning (CAI-2040, Fork P). */
export const InputCheckingScreen: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "unknown", inputUnknownReason: "screen-pending" },
    question: null,
  }),
};

export const LiveNoQuestion: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "live", assignment: "waiting", quietSeconds: 41 },
    question: null,
    sends: [],
  }),
  render: () => (
    <div className="h-screen min-h-0">
      <AgentSurface
        {...createBaseProps({
          agent: { ...liveAgent, liveness: "live", assignment: "waiting", quietSeconds: 41 },
          question: null,
          sends: [],
        })}
      />
    </div>
  ),
};

export const SlashPickerClaude: Story = {
  args: createBaseProps({
    agent: claudePickerAgent,
    question: null,
    sends: [],
  }),
};

export const SlashPickerCustom: Story = {
  args: createBaseProps({
    agent: { ...claudePickerAgent, slashCommands: [{ name: "/ship", description: "Ship this project" }] },
    machineFeed: { ...liveMachineFeed, slashCommands: {
      revision: "a".repeat(64),
      claude: [{ name: "/watch", description: "Watch the lane" }, { name: "/ship", description: "Ship changes" }],
      codex: [],
      muse: [],
    } },
    question: null,
    sends: [],
  }),
};

export const SlashPickerCodex: Story = {
  args: createBaseProps({
    agent: codexPickerAgent,
    question: null,
    sends: [],
  }),
};

function sentPromptStory(prompt: string): Story {
  return {
    args: createBaseProps({
      agent: claudePickerAgent,
      question: null,
      sends: [],
      onSendPrompt: () => true,
      promptSuccessNotice: "Sent",
    }),
    play: async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      await userEvent.type(canvas.getByRole("combobox", { name: "Message to the agent" }), prompt);
      const send = canvasElement.querySelector<HTMLButtonElement>('[data-walk="agent-send"]');
      await expect(send).not.toBeNull();
      if (send !== null) {
        await userEvent.click(send);
      }
      await expect(canvas.getByText("Sent", { exact: true })).toBeInTheDocument();
    },
  };
}

export const SlashCommandSent: Story = sentPromptStory("/compact ");

export const PromptSent: Story = sentPromptStory("review the webhook diff");

export const Desktop: Story = {
  args: createBaseProps({ question: null }),
  render: () => (
    <div className="h-screen min-h-0">
      <AgentSurface
        {...createBaseProps({
          agent: { ...liveAgent, liveness: "live", assignment: "waiting", quietSeconds: 41 },
          question: null,
        })}
      />
    </div>
  ),
};

export const IdleTimeUnavailable: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, quietSeconds: null },
    question: null,
    sends: [],
  }),
};

export const PendingSpawn: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "pending", assignment: "waiting" },
    question: null,
    sends: [],
  }),
};

export const LeaseHeldBySomeoneElse: Story = {
  args: createBaseProps({
    leaseOwner: leaseHeldState.ownerId,
    leaseState: leaseHeldState,
  }),
};

export const LeaseUnclaimed: Story = {
  args: createBaseProps({
    leaseOwner: leaseUnclaimedState.ownerId,
    leaseState: leaseUnclaimedState,
  }),
};

export const LeaseYours: Story = {
  args: createBaseProps({
    leaseOwner: leaseYoursState.ownerId,
    leaseState: leaseYoursState,
  }),
};

export const LeaseStaleOwner: Story = {
  args: createBaseProps({
    leaseOwner: leaseStaleOwnerState.ownerId,
    leaseState: leaseStaleOwnerState,
  }),
};

export const LeaseUnknown: Story = {
  args: createBaseProps({
    leaseOwner: leaseUnknownState.ownerId,
    leaseState: leaseUnknownState,
  }),
};

export const LeaseClaimPending: Story = {
  args: createBaseProps({
    leaseOwner: leaseClaimPendingState.ownerId,
    leaseState: leaseClaimPendingState,
  }),
};

export const LeaseReleasePending: Story = {
  args: createBaseProps({
    leaseOwner: leaseReleasePendingState.ownerId,
    leaseState: leaseReleasePendingState,
  }),
};

export const StaleDroppedFeed: Story = {
  args: createBaseProps({
    agent: staleAgent,
    machineFeed: droppedMachineFeed,
    question: null,
    sends: staleRecentSends,
    terminal: {
      ...attachedTerminal,
      frameState: "detached",
    },
  }),
};

export const TerminalAttached: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      protocolError: "Terminal stream is unavailable. Socket connection failed.",
    },
  }),
};

export const TerminalFailure: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      frameState: "detached",
      protocolError: "Terminal stream is unavailable. Socket connection failed.",
    },
  }),
};

export const TerminalFrameTooLarge: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      frameState: "detached",
      protocolError: "Terminal stream is unavailable. A frame was too large to send.",
    },
  }),
};

export const TerminalConnecting: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      frameState: "connecting",
    },
  }),
};

export const TerminalBackingOff: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      frameState: "backing-off",
    },
  }),
};

export const TerminalResyncing: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      frameState: "resyncing",
    },
  }),
};

export const TerminalDetached: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      frameState: "detached",
    },
  }),
};

export const TerminalDroppedOutput: Story = {
  args: createBaseProps({
    question: null,
    terminal: {
      ...attachedTerminal,
      droppedOutput: true,
    },
  }),
};

function TerminalPaneMountedSurface(): React.JSX.Element {
  const terminalPane = useTerminalPane({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
    url: "",
    enabled: false,
    initialData: new TextEncoder().encode("terminal adapter mounted in the pane slot\n"),
  });

  return (
    <AgentSurface
      {...createBaseProps({
        question: null,
        terminal: {
          frameState: terminalPane.frameState,
          droppedOutput: terminalPane.droppedOutput,
          paneContent: terminalPane.paneContent,
          protocolError: terminalPane.protocolError,
          keyRow: terminalPane.keyRow,
        },
      })}
    />
  );
}

export const TerminalPaneMounted: Story = {
  args: createBaseProps({ question: null }),
  render: () => <TerminalPaneMountedSurface />,
};

/** The machine refuses an image send whose text is this, after the composer has cleared. */
const REFUSED_IMAGE_PROMPT = "the machine refuses this";
/** The agent's input box keeps an image send whose text is this, so the draft stays cleared. */
const HELD_IMAGE_PROMPT = "the agent keeps this in its box";

function PromptWithImagesSurface(): React.JSX.Element {
  const [sends, setSends] = useState<readonly string[]>([]);
  const [records, setRecords] = useState<readonly RecentSend[]>([]);
  // The refusal lands a render after the send, as a connector's reply does.
  useEffect(() => {
    if (records.some((record) => record.status === "sent" && record.text === REFUSED_IMAGE_PROMPT)) {
      setRecords((current) => current.map((record) => (record.status === "sent"
        ? { ...record, status: "failed", errorCode: "internal", errorMessage: "Images could not be saved on the machine." }
        : record)));
    }
    if (records.some((record) => record.status === "sent" && record.text === HELD_IMAGE_PROMPT)) {
      setRecords((current) => current.map((record) => (record.status === "sent"
        ? { ...record, status: "unconfirmed", deliveryNote: "Still in the agent's input box" }
        : record)));
    }
  }, [records]);
  return (
    <div className="grid h-screen min-h-0 grid-rows-[auto_minmax(0,1fr)]">
      <output className="p-2" data-story-sends>{sends.join("|")}</output>
      <AgentSurface
        {...createBaseProps({
          agent: { ...claudePickerAgent, liveness: "live", assignment: "waiting" },
          question: null,
          sends: records,
          attachmentsAvailable: true,
          onSendPrompt: (prompt, attachments) => {
            if (isSlashPrompt(prompt) && attachments !== undefined) {
              return "Slash commands can't carry images.";
            }
            const imageNote = attachments === undefined ? "" : `:${String(attachments.length)} images:${attachments.map((attachment) => attachment.data.slice(0, 12)).join(",")}`;
            setSends((previousSends) => [...previousSends, `prompt:${prompt}${imageNote}`]);
            const requestId = `story-send-${String(records.length + 1)}`;
            setRecords((current) => [...current, {
              id: requestId,
              requestId,
              kind: "prompt",
              nodeId: "orbit",
              sessionId: "session-invoice-retry",
              text: prompt,
              ...(attachments === undefined ? {} : { attachmentCount: attachments.length }),
              sentAt: "2026-09-03T16:43:00",
              status: "sent",
            }]);
            return true;
          },
        })}
      />
    </div>
  );
}

/** Images go with a prompt by paste, drop or the picker, and show as thumbnails until sent. */
/** An image send whose delivery the machine could not confirm: the send line says so. */
export const ImageSendNotConfirmed: Story = {
  args: createBaseProps({
    question: null,
    sends: [
      ...recentSends,
      {
        id: "image-unconfirmed",
        requestId: "image-unconfirmed",
        kind: "prompt",
        nodeId: "orbit",
        sessionId: "session-invoice-retry",
        text: "compare these two screenshots",
        attachmentCount: 1,
        sentAt: "2026-09-03T16:42:50",
        status: "unconfirmed",
        deliveryNote: "Images sent; delivery unconfirmed.",
      },
    ],
  }),
};

export const PromptWithImages: Story = {
  args: createBaseProps({ question: null, attachmentsAvailable: true }),
  render: () => <PromptWithImagesSurface />,
};

/** One surface follows the open agent, as the agent page does; each pane keeps its own draft. */
export const SwitchAgentsWithDrafts: Story = {
  args: createBaseProps({ question: null, attachmentsAvailable: true }),
  render: () => <ComposerDraftsFixture />,
};

export const KillIdle: Story = {
  args: createBaseProps({
    question: null,
    killState: "idle",
  }),
};

export const KillConfirmation: Story = {
  args: createBaseProps({
    agent: killFolderAgent,
    question: null,
    killState: "confirming",
    killEvidence,
  }),
};

/** An agent whose feed row carries no working directory: the folder row is left out. */
export const KillConfirmationWithoutFolder: Story = {
  args: createBaseProps({
    question: null,
    killState: "confirming",
    killEvidence,
  }),
};

export const KillEnding: Story = {
  args: createBaseProps({
    question: null,
    killState: "ending",
    killEvidence,
  }),
};

export const KillDidNotTake: Story = {
  args: createBaseProps({
    question: null,
    killState: "did-not-take",
    killEvidence,
  }),
};

export const QuestionAnswerPending: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question" },
    question: pendingQuestion,
    answerRecord: answerRecordBase,
  }),
};

export const QuestionAnswerAccepted: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question" },
    question: pendingQuestion,
    answerRecord: { ...answerRecordBase, status: "accepted" },
  }),
};

export const QuestionAnswerPartialDelivery: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question" },
    question: pendingQuestion,
    answerRecord: { ...answerRecordBase, status: "partial" },
  }),
};

export const QuestionAnswerChanged: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question" },
    question: pendingQuestion,
    answerRecord: {
      ...answerRecordBase,
      status: "question-changed",
      errorCode: "question-stale",
      errorMessage: "The question changed before the answer was applied",
    },
  }),
};

export const KillUnavailableWithoutALaunch: Story = {
  args: createBaseProps({
    agent: launchlessAgent,
    question: null,
    sends: [],
  }),
};

export const KillRetryConfirmation: Story = {
  args: createBaseProps({
    agent: killFolderAgent,
    question: null,
    killState: "confirming",
    killEvidence: {
      ...killEvidence,
      previousAttempt: "the last attempt did not take after 30s: departure-timeout",
    },
  }),
};

export const StopIdle: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    onStop: stopAgent,
  }),
};

export const StopInFlight: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    keyboardPendingCount: 1,
    onStop: stopAgent,
  }),
};

export const StopAccepted: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    keyboardOutcome: { kind: "accepted", at: new Date().toISOString() },
    onStop: stopAgent,
  }),
};

export const StopRefused: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    keyboardOutcome: {
      kind: "refused",
      at: new Date().toISOString(),
      reason: "internal: Remote pane.keys was refused for machine mac: not-authorized",
    },
    onStop: stopAgent,
  }),
};

/** Stop, Attach image and Send prompt together, for dragging the prompt box taller. */
export const ComposerResize: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    attachmentsAvailable: true,
    onStop: stopAgent,
    onSendPrompt: () => true,
  }),
  render: (args) => (
    <div className="h-screen">
      <AgentSurface {...args} />
    </div>
  ),
};

/** A live question takes room above the terminal, so the prompt box has less to grow into. */
export const ComposerResizeWithQuestion: Story = {
  args: createBaseProps({
    agent: { ...liveAgent, liveness: "unknown", assignment: "question" },
    question: pendingQuestion,
    attachmentsAvailable: true,
    onSendPrompt: () => true,
  }),
  render: (args) => (
    <div className="h-screen">
      <AgentSurface {...args} />
    </div>
  ),
};

const chatSessionId = "9c72a1d4-6b1e-4f0a-8c55-2f3e8d1b7a90";
const chatNowMs = Date.parse("2026-09-03T16:43:05.000Z");
const chatItems: TranscriptItem[] = [
  {
    kind: "you",
    itemId: "chat-001",
    revision: 1,
    recordedAt: "2026-09-03T16:40:00.000Z",
    text: "Land the webhook handler behind a test-mode flag.",
    clip: { clipped: false },
    abandoned: false,
  },
  {
    kind: "tool",
    itemId: "chat-002",
    revision: 2,
    recordedAt: "2026-09-03T16:41:00.000Z",
    toolName: "exec_command",
    inputSummary: "pnpm test --filter billing",
    text: "PASS retry.test.ts (12 tests)\nPASS webhook.test.ts (8 tests)",
    clip: { clipped: false },
    abandoned: false,
  },
  {
    kind: "agent",
    itemId: "chat-003",
    revision: 1,
    recordedAt: "2026-09-03T16:43:02.000Z",
    text: "The handler is behind the flag and the retry tests pass. Holding for your decision on live keys.",
    clip: { clipped: false },
    abandoned: false,
  },
];
// The app gives the surface the full page height; a story has to give it one too.
function fullHeight(Story: () => React.JSX.Element): React.JSX.Element {
  return (
    <div className="h-screen">
      <Story />
    </div>
  );
}
/** The panel at the size Settings sets, as the agent page wires it. */
function SizedChatPanel(props: React.ComponentProps<typeof ChatPanel>): React.JSX.Element {
  return <ChatPanel {...props} textSize={useChatTextSize()} />;
}
function chatWith(echoSends: readonly RecentSend[]): NonNullable<TerminalFrameProps["chat"]> {
  return {
    tabLabel: "Chat",
    render: ({ showTerminal, showToolCalls, toolCalls }) => (
      <SizedChatPanel
        agentName={liveAgent.name}
        bare
        echoes={chatSentPrompts(echoSends)}
        intervalMs={1_000}
        machine={liveAgent.machine}
        nowMs={chatNowMs}
        onShowTerminal={showTerminal}
        onShowToolCalls={showToolCalls}
        toolCalls={toolCalls}
        segments={[{
          sessionId: chatSessionId,
          state: {
            sessionId: chatSessionId,
            status: "ready",
            items: chatItems,
            gapsAfter: [],
            unlinkedAfter: [],
            fillingGaps: false,
            reachedStart: true,
            loadingOlder: false,
            failure: null,
            connectionNote: null,
            newestRecordedAt: "2026-09-03T16:43:02.000Z",
          },
        }]}
        sessionId={chatSessionId}
      />
    ),
  };
}
const storyChat = chatWith([]);

export const ChatSwitcherOnTerminal: Story = {
  decorators: [fullHeight],
  args: createBaseProps({ terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } } }),
};

export const ChatShownOverTerminal: Story = {
  decorators: [fullHeight],
  args: createBaseProps({ terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "chat" } } }),
};

/** The switcher's Tool calls toggle off: the call becomes a marker, and the terminal keeps its size. */
export const ChatToolCallsOff: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "chat", initialToolCalls: false } },
  }),
};

/** A send seen in the pane: the chat still shows the prompt as sent, not yet received. */
export const ChatEchoPendingSeenInPane: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    sends: recentSends.filter((send) => send.status === "seen"),
    terminal: {
      ...attachedTerminal,
      chat: { ...chatWith(recentSends.filter((send) => send.status === "seen")), initialView: "chat" },
    },
  }),
};

/** On the Terminal side the toggle keeps its place in the row but does not show. */
export const ChatSwitcherOnTerminalToolCallsOff: Story = {
  decorators: [fullHeight],
  args: createBaseProps({ terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal", initialToolCalls: false } } }),
};

export const ChatUnavailableOnMachine: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    terminal: {
      ...attachedTerminal,
      chat: {
        tabLabel: "Chat · unavailable",
        initialView: "chat",
        render: ({ showTerminal }) => (
          <ChatUnavailable
            onShowTerminal={showTerminal}
            reason="Chat unavailable: the connector on orbit does not serve conversations yet. Use Terminal."
          />
        ),
      },
    },
  }),
};

const sessionlessCodexAgent: AgentRow = {
  ...codexPickerAgent,
  sessionId: null,
  liveness: "starting",
  quietSeconds: null,
  startingSeconds: 300,
};

/** A Codex up at its prompt with no session: the header reads idle, no session yet (CAI-2160). */
export const ReadyWithoutSession: Story = {
  args: createBaseProps({ agent: { ...sessionlessCodexAgent, inputReady: true }, question: null, sends: [] }),
};

/** A Codex herdr has not marked ready: the header still reads starting. */
export const StartingWithoutSession: Story = {
  args: createBaseProps({ agent: { ...sessionlessCodexAgent, startingSeconds: 4 }, question: null, sends: [] }),
};

const phoneQuestionAgent: AgentRow = {
  ...liveAgent,
  assignment: "question",
  questionId: pendingQuestion.id,
  harness: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  agentKind: "claude",
};
const phoneBlockedAgent: AgentRow = {
  ...liveAgent,
  assignment: "blocked",
  quietSeconds: 60,
  harness: "codex",
  model: "gpt-6-luna",
  effort: "max",
  agentKind: "codex",
};

/** The phone layout opens on Chat, with the question box at the foot above the composer. */
export const PhoneChatWithQuestion: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: phoneQuestionAgent,
    leaseOwner: null,
    leaseState: leaseUnclaimedState,
    question: pendingQuestion,
    attachmentsAvailable: true,
    onBack: () => undefined,
    backCount: 1,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialToolCalls: true } },
  }),
};

/** Another browser holds the input and takeover is off, so the phone draws no Kill and says nothing about it. */
export const PhoneKillHidden: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: launchlessAgent,
    leaseState: leaseHeldState,
    takeoverAvailable: false,
    onBack: () => undefined,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** A working agent on the phone, held by this browser, so the one-row composer shows Stop. */
export const PhoneTerminalWorking: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    nameHeading: <AgentNameHeading subject={liveAgent} displayName={liveAgent.name} currentName={liveAgent.name} canRename />,
    onStop: stopAgent,
    onBack: () => undefined,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** The phone's terminal reconnecting: the state line ends the orchestrator row. */
export const PhoneTerminalReconnecting: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    onBack: () => undefined,
    terminal: { ...attachedTerminal, frameState: "resyncing", chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** The phone's terminal after it dropped output. */
export const PhoneTerminalDroppedOutput: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: { ...liveAgent, assignment: "working" },
    onBack: () => undefined,
    terminal: { ...attachedTerminal, droppedOutput: true, chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** The longest top bar readings: an unread screen and no idle time, beside a long name. */
export const PhoneLongReadings: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: {
      ...liveAgent,
      name: "onboarding-beehive-join-retry",
      assignment: "unknown",
      inputUnknownReason: "not-observed",
      quietSeconds: null,
      quietSecondsUnavailableReason: "unknown",
    },
    attachmentsAvailable: true,
    onBack: () => undefined,
    backCount: 3,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** A kill already ending on a row with no launch id: the top bar says ending and draws no Kill button. */
export const PhoneKillEnding: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: launchlessAgent,
    killState: "ending",
    killEvidence,
    onBack: () => undefined,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** Kill confirm open on the phone, over the terminal, with a long folder. */
export const PhoneKillConfirm: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: killFolderAgent,
    killState: "confirming",
    killEvidence,
    onBack: () => undefined,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } },
  }),
};

/** The same top bar and view row over the terminal, held by this browser. */
export const PhoneTerminalBlocked: Story = {
  decorators: [fullHeight],
  args: createBaseProps({
    agent: phoneBlockedAgent,
    attachmentsAvailable: true,
    onBack: () => undefined,
    backCount: 1,
    terminal: { ...attachedTerminal, chat: { ...storyChat, initialView: "terminal" } },
  }),
};
