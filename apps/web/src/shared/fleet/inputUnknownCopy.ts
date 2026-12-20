import type { SupportedAgentKind } from "@cairn/contract";

import type { InputUnknownReason } from "./model.ts";

const KIND_NAMES: Readonly<Record<SupportedAgentKind, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  muse: "Muse Code",
  gemini: "Gemini",
};

/** The short reading for a row, a badge or an attention item. */
export function inputUnknownLabel(reason: InputUnknownReason | undefined): string {
  switch (reason) {
    case "screen-pending":
      return "checking the screen";
    case "not-observed":
      return "input unknown, screen not read";
    case "background-unread":
      return "activity unknown";
    default:
      return "input unknown";
  }
}

/**
 * One sentence naming why the input state is unknown. Every reading says it came from the screen,
 * and a layout Cairn does not recognize is stated as that, never as a proved CLI upgrade.
 */
export function inputUnknownDetail(
  reason: InputUnknownReason | undefined,
  agentKind?: SupportedAgentKind,
): string {
  switch (reason) {
    case "screen-pending":
      return "Cairn is reading the screen to see whether the agent is waiting.";
    case "screen-unreadable":
      return "Input state unknown, the screen could not be read.";
    case "screen-unparsed":
      return "Input state unknown, herdr reports blocked and the screen could not be understood.";
    case "prompt-unrecognized":
      return `Input state unknown, Cairn does not recognize this ${agentKind === undefined ? "agent's" : KIND_NAMES[agentKind]} prompt layout.`;
    case "record-unreadable":
    case "record-unrecognized":
    case "record-gap":
    case "not-observed":
      return "Cairn does not read this agent's screen, so its input state is unknown.";
    case "inference-unavailable":
      return "Input inference is unavailable, update the sidecar.";
    case "background-unread":
      return "Activity unknown, Claude Code's session file could not be read.";
    case undefined:
      return "Input state unknown.";
  }
}

/** A few words naming the reason, where a full sentence does not fit (the attention strip). */
export function inputUnknownShortReason(reason: InputUnknownReason | undefined): string {
  switch (reason) {
    case "screen-pending":
      return "checking the screen";
    case "screen-unreadable":
      return "screen unreadable";
    case "screen-unparsed":
      return "blocked, screen not understood";
    case "prompt-unrecognized":
      return "prompt layout not recognized";
    case "record-unreadable":
    case "record-unrecognized":
    case "record-gap":
    case "not-observed":
      return "screen not read";
    case "inference-unavailable":
      return "sidecar too old to read the screen";
    case "background-unread":
      return "session file unread";
    case undefined:
      return "reason not given";
  }
}

/** Follows the reason's sentence while a loud unknown stands, above the operator's own composer. */
export const INPUT_UNKNOWN_COMPOSER_NOTICE = "What you send may answer a prompt Cairn cannot see.";

/** How a parsed question or a blocked reading is labelled wherever it is shown. */
export const READ_FROM_SCREEN_LABEL = "read from the screen";
export const QUESTION_FROM_SCREEN_DETAIL = "Read from the agent's screen: it is waiting for an operator decision.";
