import type { AgentRow } from "../../shared/fleet/model.js";
import type { ChatFooterView } from "@cairn/chat-view/chatTypes";
import type { TranscriptItem } from "./merge.ts";

/**
 * What the feed says the agent is doing, as the chat's footer reads it. `unknown` means the feed
 * is not live and cannot say. The three input readings come from the feed's screen inference
 * (CAI-2040): `checking` while the first read is in flight, `not-observed` for a screen Cairn never
 * reads, and `input-unknown` when a finished read could not prove the agent waiting.
 */
export type ChatInputState =
  | "working"
  | "blocked"
  | "question"
  | "idle"
  | "unknown"
  | "checking"
  | "not-observed"
  | "input-unknown";

export type { ChatFooterView };

export function chatInputState(
  agent: Pick<AgentRow, "assignment" | "feed" | "inputUnknownReason">,
): ChatInputState {
  if (agent.feed !== "live") {
    return "unknown";
  }
  switch (agent.assignment) {
    case "unknown":
      return agent.inputUnknownReason === "screen-pending"
        ? "checking"
        : agent.inputUnknownReason === "not-observed" ? "not-observed" : "input-unknown";
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "question":
      return "question";
    case "waiting":
      return "idle";
  }
}

/** The thread as it stood when the feed said working, so a later item can be told apart from it. */
export interface WorkingBaseline {
  /** The newest item then; only items after it count as arrivals. Absent when nothing was shown. */
  readonly tailId: string | undefined;
  readonly knownIds: ReadonlySet<string>;
  /** Tool calls shown then without their output: the output arriving ends Working too. */
  readonly runningToolIds: ReadonlySet<string>;
}

function workingBaseline(items: readonly TranscriptItem[]): WorkingBaseline {
  return {
    tailId: items.at(-1)?.itemId,
    knownIds: new Set(items.map((item) => item.itemId)),
    runningToolIds: new Set(items.filter((item) => item.kind === "tool" && item.text === null).map((item) => item.itemId)),
  };
}

function newestReplyIndex(baseline: WorkingBaseline, items: readonly TranscriptItem[], toolCalls: boolean): number {
  const tailIndex = baseline.tailId === undefined ? -1 : items.findIndex((item) => item.itemId === baseline.tailId);
  return items.findLastIndex((item, index) => {
    if (item.kind === "tool") {
      if (!toolCalls || item.text === null) {
        return false;
      }
      return baseline.runningToolIds.has(item.itemId) || (index > tailIndex && !baseline.knownIds.has(item.itemId));
    }
    return item.kind === "agent" && index > tailIndex && !baseline.knownIds.has(item.itemId);
  });
}

export interface WorkingFooter {
  readonly view: ChatFooterView;
  /** Kept between renders; null until the thread is read while the feed says working. */
  readonly baseline: WorkingBaseline | null;
}

/**
 * The footer for this render. A reply hides Working, so feed lag after the final answer never
 * shows Working over it; any item landing after that reply while the feed still says working
 * (a tool call starting, the operator's next message) shows the agent kept going, so the baseline
 * moves up and Working returns.
 */
export function workingFooter(
  inputState: ChatInputState,
  previous: WorkingBaseline | null,
  threadRead: boolean,
  thread: readonly TranscriptItem[],
  toolCalls: boolean,
): WorkingFooter {
  // A taken-back message is no sign that the agent kept going.
  const items = thread.filter((item) => item.kind !== "you" || item.canceled !== true);
  if (inputState !== "working") {
    return { view: chatFooterView(inputState, false), baseline: null };
  }
  const baseline = previous ?? (threadRead ? workingBaseline(items) : null);
  if (baseline === null) {
    return { view: chatFooterView(inputState, false), baseline };
  }
  const replyIndex = newestReplyIndex(baseline, items, toolCalls);
  if (replyIndex === -1) {
    return { view: chatFooterView(inputState, false), baseline };
  }
  if (replyIndex < items.length - 1) {
    return { view: chatFooterView(inputState, false), baseline: workingBaseline(items) };
  }
  return { view: chatFooterView(inputState, true), baseline };
}

export function chatFooterView(inputState: ChatInputState, replyArrived: boolean): ChatFooterView {
  switch (inputState) {
    case "working":
      return replyArrived ? "none" : "working";
    case "blocked":
    case "question":
    case "unknown":
    case "checking":
    case "not-observed":
    case "input-unknown":
      return inputState;
    case "idle":
      return "none";
  }
}
