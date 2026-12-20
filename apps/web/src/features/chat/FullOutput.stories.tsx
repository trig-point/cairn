import type { Meta, StoryObj } from "@storybook/react-vite";
import { useMemo } from "react";
import { expect, userEvent, within } from "storybook/test";

import { ChatPanel } from "./ChatView.tsx";
import { FullOutputScopeProvider } from "./FullOutput.tsx";
import type { FullOutputAvailability } from "./fullOutput.ts";
import type { TranscriptItem } from "./merge.ts";
import { storyNowMs, storySessionState } from "./storyFixtures.ts";
import {
  ChatTranscriptProvider,
  ChatTranscriptStore,
  type ChatTranscriptTransport,
  type TranscriptItemReadOutcome,
  type TranscriptItemReadRequest,
} from "./transport.ts";

type Scenario =
  | "clipped"
  | "reading"
  | "whole"
  | "no-capability"
  | "old-sidecar"
  | "output-unavailable"
  | "not-implemented"
  | "not-found-codex"
  | "earlier-session"
  | "too-soon"
  | "invalid-payload"
  | "failed-mid-read";

const earlierSessionId = "4b1f07c2-93aa-4d5e-b6c8-0e7d2a9f1c33";
const sessionId = "9c72a1d4-6b1e-4f0a-8c55-2f3e8d1b7a90";
const wholeOutput = Array.from(
  { length: 1_600 },
  (_, rowIndex) => `[build] step ${String(rowIndex + 1).padStart(4, "0")} compiled packages/billing/src/retry-${String(rowIndex % 7)}.ts`,
).join("\n");
const utf8 = new TextEncoder();
const wholeBytes = utf8.encode(wholeOutput).byteLength;
const clipBytes = 2_048;
const chunkBytes = 16_384;

function clippedCall(itemId: string): TranscriptItem {
  return {
    kind: "tool",
    itemId,
    revision: 1,
    recordedAt: "2026-09-29T16:46:00.000Z",
    toolName: "exec_command",
    inputSummary: "pnpm build --filter billing",
    text: wholeOutput.slice(0, clipBytes),
    clip: { clipped: true, shownBytes: clipBytes, totalBytes: wholeBytes },
    abandoned: false,
  };
}

const operatorAsk: TranscriptItem = {
  kind: "you",
  itemId: "item-ask",
  revision: 1,
  recordedAt: "2026-09-29T16:45:30.000Z",
  text: "Build the billing package and show me the log.",
  clip: { clipped: false },
  abandoned: false,
  sender: { kind: "operator", via: "web" },
};

function chunkAt(offset: number): TranscriptItemReadOutcome {
  const nextOffset = Math.min(offset + chunkBytes, wholeBytes);
  return { kind: "chunk", text: wholeOutput.slice(offset, nextOffset), nextOffset, totalBytes: wholeBytes, last: nextOffset === wholeBytes };
}

function refused(code: string, message: string, transcriptRefusal?: string): TranscriptItemReadOutcome {
  return { kind: "refused", code, message, ...(transcriptRefusal === undefined ? {} : { transcriptRefusal }) } as TranscriptItemReadOutcome;
}

/** What the scripted machine answers for each chunk read; undefined leaves the read unanswered. */
function answerFor(scenario: Scenario, request: TranscriptItemReadRequest): TranscriptItemReadOutcome | undefined {
  switch (scenario) {
    case "reading":
      return request.offset < chunkBytes * 3 ? chunkAt(request.offset) : undefined;
    case "whole":
      return chunkAt(request.offset);
    case "old-sidecar":
      return { kind: "unsupported", reason: "this page's sidecar speaks browser protocol 24, and full output needs 25" };
    case "output-unavailable":
      return refused("transcript-refused", "The machine's transcript reader refused the output read: output-unavailable.", "output-unavailable");
    case "not-implemented":
      return refused("not-implemented", "The machine does not serve the full output of a tool call.");
    case "not-found-codex":
      return refused("not-found", "The machine found no such item in that session.");
    case "earlier-session":
      return refused("not-found", "No agent on that machine lists that session.");
    case "too-soon":
      return refused("too-soon", "This connection is still reading an output from that session.");
    case "invalid-payload":
      return refused("internal", "The machine refused the output read: invalid-payload.");
    case "failed-mid-read":
      return request.offset < chunkBytes * 2
        ? chunkAt(request.offset)
        : { ...chunkAt(request.offset), totalBytes: wholeBytes + 512 } as TranscriptItemReadOutcome;
    case "clipped":
    case "no-capability":
      return undefined;
  }
}

function scriptedTransport(scenario: Scenario): ChatTranscriptTransport {
  let reads = 0;
  return {
    store: new ChatTranscriptStore(),
    readTranscript: () => null,
    readTranscriptItem: (request, onSettle) => {
      reads += 1;
      const answer = answerFor(scenario, request);
      if (answer !== undefined) {
        queueMicrotask(() => onSettle(answer));
      }
      return `story-item-${String(reads)}`;
    },
  };
}

function FullOutputStory({ scenario }: { scenario: Scenario }): React.JSX.Element {
  const transport = useMemo(() => scriptedTransport(scenario), [scenario]);
  const availability: FullOutputAvailability = scenario === "no-capability"
    ? { kind: "unavailable", reason: "the connector on orbit does not serve full output" }
    : { kind: "available" };
  const earlier = scenario === "earlier-session";
  const current = { sessionId, state: storySessionState(sessionId, { items: [operatorAsk, clippedCall("item-build")] }) };
  const segments = earlier
    ? [
      { segmentKey: "earlier", sessionId: earlierSessionId, state: storySessionState(earlierSessionId, { items: [clippedCall("item-old-build")] }) },
      { segmentKey: "current", ...current, state: storySessionState(sessionId, { items: [operatorAsk] }) },
    ]
    : [current];
  return (
    <ChatTranscriptProvider value={transport}>
      <FullOutputScopeProvider
        value={{ nodeId: "orbit", vendor: scenario === "not-found-codex" ? "codex" : "claude", currentSessionId: sessionId, availability }}
      >
        <ChatPanel
          agentName="invoice-retry"
          intervalMs={1_000}
          machine="orbit"
          nowMs={storyNowMs}
          segments={segments}
          sessionId={sessionId}
          toolRowsOpen
        />
      </FullOutputScopeProvider>
    </ChatTranscriptProvider>
  );
}

const meta = {
  title: "Chat/FullOutput",
  component: FullOutputStory,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <div className="h-screen bg-bg p-3">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof FullOutputStory>;

export default meta;

type Story = StoryObj<typeof meta>;

async function askForFullOutput(canvasElement: HTMLElement): Promise<void> {
  const canvas = within(canvasElement);
  const buttons = await canvas.findAllByRole("button", { name: "Show full output" });
  await userEvent.click(buttons[0] as HTMLElement);
}

function askedStory(scenario: Scenario, shows: string): Story {
  return {
    args: { scenario },
    play: async ({ canvasElement }) => {
      await askForFullOutput(canvasElement);
      await expect(await within(canvasElement).findByText(new RegExp(shows, "u"))).toBeInTheDocument();
    },
  };
}

/** A clipped call before the operator asks: the clip, its partial label and the control. */
export const ClippedWithControl: Story = { args: { scenario: "clipped" } };

export const Reading: Story = askedStory("reading", "Reading full output");

export const Whole: Story = askedStory("whole", "Hide full output");

export const UnavailableNoCapability: Story = askedStory("no-capability", "does not serve full output");

export const UnavailableOldSidecar: Story = askedStory("old-sidecar", "browser protocol 24");

export const RefusedOutputUnavailable: Story = askedStory("output-unavailable", "no whole output for this call");

export const RefusedNotImplemented: Story = askedStory("not-implemented", "does not serve full output");

export const RefusedNotFoundCodexScan: Story = askedStory("not-found-codex", "newest 1,000 items");

export const RefusedEarlierSession: Story = askedStory("earlier-session", "earlier session of this pane");

export const RefusedTooSoon: Story = askedStory("too-soon", "still unanswered");

export const RefusedInvalidPayload: Story = askedStory("invalid-payload", "refused the read as malformed");

export const FailedMidRead: Story = askedStory("failed-mid-read", "the read stopped after");
