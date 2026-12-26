import { readIdleEmptyComposer } from "@cairn/connector";
import type { SupportedAgentKind } from "@cairn/contract";
import { parseInteraction, recognizeEmptyPrompt, recognizeGeminiWorkingEmptyPrompt } from "../answer/index.ts";
import { MENU_OPEN_TEXT, NO_CLAUDE_COMPOSER_TEXT, NO_COMPOSER_TEXT } from "./prompt-attachment-refusal.ts";

/** How long a refused message waits before the agent's input line is read again. */
export const OCCUPIED_LINE_RETRY_MS = 5_000;

/** Why nothing may be typed over this visible ANSI screen of a resting agent; undefined when its line is empty. */
export function occupiedLineReason(screen: string, agentKind: SupportedAgentKind | undefined): string | undefined {
  if (agentKind === "claude") {
    const reading = readIdleEmptyComposer(screen);
    if (reading === "menu") return MENU_OPEN_TEXT;
    return reading === "ready" || reading === "busy" || reading === "queued" ? undefined : NO_CLAUDE_COMPOSER_TEXT;
  }
  // Herdr can report a Gemini turn as done while it still runs.
  if (agentKind === "gemini" && recognizeGeminiWorkingEmptyPrompt(screen)) return undefined;
  // A question asked in prose leaves the line itself empty, so check for it first.
  if (parseInteraction(screen, agentKind) !== undefined) return MENU_OPEN_TEXT;
  return recognizeEmptyPrompt(screen, agentKind) ? undefined : NO_COMPOSER_TEXT;
}
