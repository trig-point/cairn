import type { AgentStateMessage, SupportedAgentKind } from "@cairn/contract";
import { hasEmptyPromptRecognizer, isWaitingStatus } from "../answer/index.ts";
import type { DaemonAgentStatus } from "./types.ts";

/**
 * What the latest fenced screen read of one waiting run saw (CAI-2040). not-read covers the window
 * before the first read completes; not-observed means this feed has no reader at all.
 */
export type ScreenReadOutcome =
  | Readonly<{ kind: "not-read" }>
  | Readonly<{ kind: "not-observed" }>
  | Readonly<{ kind: "read-failed" }>
  | Readonly<{ kind: "question"; questionId: string; acceptsFreeText?: boolean; needsOpen?: boolean }>
  | Readonly<{ kind: "empty-prompt" }>
  | Readonly<{ kind: "turn-running" }>
  | Readonly<{ kind: "background-running" }>
  | Readonly<{ kind: "unrecognized" }>;

type InputUnknownReason = NonNullable<AgentStateMessage["unknownReason"]>;

/** The sessionful readings an inference can produce for a resting daemon status. */
export type InputInference =
  | Readonly<{ state: "waiting" | "blocked" }>
  | Readonly<{ state: "running"; background?: true }>
  | Readonly<{ state: "question"; questionId: string; acceptsFreeText?: boolean; needsOpen?: boolean }>
  | Readonly<{ state: "unknown"; unknownReason: InputUnknownReason }>;

/**
 * Question reads parse interactions before recognizing the empty prompt. Recognizer-only reads
 * (Claude done, Muse and sessionless Codex) never parse, so final prose and startup dialogs cannot mint
 * a question id.
 */
export type ScreenReadMode = "question" | "recognizer";

export const NOT_READ: ScreenReadOutcome = { kind: "not-read" };

export function screenReadMode(
  status: DaemonAgentStatus,
  agentKind: SupportedAgentKind | undefined,
): ScreenReadMode | undefined {
  if (agentKind === "gemini") {
    return status === "idle" || status === "done" ? "recognizer" : undefined;
  }
  if (status === "blocked") {
    return "question";
  }
  if (agentKind === "muse") {
    return status === "idle" || status === "done" ? "recognizer" : undefined;
  }
  // An idle or done agent without a recognizer is not-observed at once: reading it proves nothing.
  // Without a recognizer, a screen cannot establish an input state.
  if (!hasEmptyPromptRecognizer(agentKind)) {
    return undefined;
  }
  if (isWaitingStatus(status, agentKind)) {
    return "question";
  }
  return status === "done" && agentKind === "claude" ? "recognizer" : undefined;
}


function questionInference(
  outcome: Extract<ScreenReadOutcome, { kind: "question" }>,
): InputInference {
  return {
    state: "question", questionId: outcome.questionId,
    ...(outcome.acceptsFreeText === true ? { acceptsFreeText: true } : {}),
    ...(outcome.needsOpen === true ? { needsOpen: true } : {}),
  };
}

function unknown(unknownReason: InputUnknownReason): InputInference {
  return { state: "unknown", unknownReason };
}

/**
 * The daemon reports blocked, so prompt-looking rows cannot prove the agent asks for nothing: an
 * empty prompt there is unparsed. Before the first read completes blocked stays blocked.
 */
function inferBlocked(outcome: ScreenReadOutcome): InputInference {
  switch (outcome.kind) {
    case "not-read":
    case "not-observed":
      return { state: "blocked" };
    case "read-failed":
      return unknown("screen-unreadable");
    case "question":
      return questionInference(outcome);
    case "empty-prompt":
    case "turn-running":
    case "background-running":
    case "unrecognized":
      return unknown("screen-unparsed");
  }
}

function inferResting(
  status: DaemonAgentStatus,
  agentKind: SupportedAgentKind | undefined,
  outcome: ScreenReadOutcome,
): InputInference {
  const mode = screenReadMode(status, agentKind);
  if (mode === undefined || outcome.kind === "not-observed") {
    return unknown("not-observed");
  }
  switch (outcome.kind) {
    case "not-read":
      return unknown("screen-pending");
    case "read-failed":
      return unknown("screen-unreadable");
    case "question":
      return mode === "question"
        ? questionInference(outcome)
        : unknown("prompt-unrecognized");
    case "empty-prompt":
      return { state: "waiting" };
    case "turn-running":
      return { state: "running" };
    case "background-running":
      return { state: "running", background: true };
    case "unrecognized":
      return unknown("prompt-unrecognized");
  }
}

/**
 * The input state a sessionful agent shows for one daemon status and read outcome. waiting needs a
 * recognized empty prompt, question needs a parsed screen and running a footer only a live turn
 * paints; everything else names why it is unknown. A working agent never reaches here: it is
 * running whatever the screen says.
 */
export function inferInputState(
  status: DaemonAgentStatus,
  agentKind: SupportedAgentKind | undefined,
  outcome: ScreenReadOutcome,
): InputInference {
  return status === "blocked" ? inferBlocked(outcome) : inferResting(status, agentKind, outcome);
}
