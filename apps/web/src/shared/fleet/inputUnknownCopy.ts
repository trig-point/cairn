import { PRODUCT_NAME } from "@cairn/contract/config-values";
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
 * One short clause naming why the input state is unknown. It stands beside the label, so it never repeats it,
 * and a layout Cairn does not recognize is stated as that, never as a proved CLI upgrade.
 */
export function inputUnknownDetail(
  reason: InputUnknownReason | undefined,
  agentKind?: SupportedAgentKind,
): string {
  switch (reason) {
    case "screen-pending":
      return "To see whether the agent is waiting.";
    case "screen-unreadable":
      return "The screen could not be read.";
    case "screen-unparsed":
      return "The agent is blocked, but its screen was not understood.";
    case "prompt-unrecognized":
      return `${PRODUCT_NAME} does not recognize this ${agentKind === undefined ? "agent's" : KIND_NAMES[agentKind]} prompt.`;
    case "record-unreadable":
    case "record-unrecognized":
    case "record-gap":
    case "not-observed":
      return `${PRODUCT_NAME} does not read this agent's screen.`;
    case "inference-unavailable":
      return "The page is not connected.";
    case "background-unread":
      return "Claude Code's session file could not be read.";
    case undefined:
      return "No reason was given.";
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
      return "not connected";
    case "background-unread":
      return "session file unread";
    case undefined:
      return "reason not given";
  }
}

/** Follows the reason's sentence while a loud unknown stands, above the operator's own composer. */
export const INPUT_UNKNOWN_COMPOSER_NOTICE = `What you send may answer a prompt ${PRODUCT_NAME} cannot see.`;

/** How a parsed question or a blocked reading is labelled wherever it is shown. */
export const READ_FROM_SCREEN_LABEL = "read from the screen";
export const QUESTION_FROM_SCREEN_DETAIL = "The agent asked a question.";
