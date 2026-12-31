import { parseAgyScreen, readDeliveryScreen, readIdleEmptyComposer } from "@cairn/connector";
import type { SupportedAgentKind } from "@cairn/contract";
import { parseInteraction, recognizeEmptyPrompt, recognizeGeminiWorkingEmptyPrompt } from "../answer/index.ts";
import { MENU_OPEN_TEXT, NO_CLAUDE_COMPOSER_TEXT, NO_COMPOSER_TEXT } from "./prompt-attachment-refusal.ts";

/** Why nothing may be typed over this visible ANSI screen of a resting agent; undefined when its line is empty. */
export function occupiedLineReason(screen: string, agentKind: SupportedAgentKind | undefined, working = false, atRest = false): string | undefined {
  if (working) {
    const kind = agentKind === "claude" || agentKind === "codex" || agentKind === "gemini" ? agentKind : undefined;
    return kind !== undefined && readDeliveryScreen(kind, screen).state === "empty" ? undefined : NO_COMPOSER_TEXT;
  }
  if (agentKind === "claude") {
    const reading = readIdleEmptyComposer(screen);
    if (reading === "menu") return MENU_OPEN_TEXT;
    return reading === "ready" || reading === "busy" || reading === "queued" ? undefined : NO_CLAUDE_COMPOSER_TEXT;
  }
  // Herdr can report a Gemini turn as done while it still runs.
  // What waits for the agent to rest must not take that turn's empty line.
  const gemini = agentKind === "gemini" ? parseAgyScreen(screen) : undefined;
  if (gemini !== undefined && recognizeGeminiWorkingEmptyPrompt(gemini)) return atRest ? NO_COMPOSER_TEXT : undefined;
  // An open question can stand over an empty line, so check for it first. One that Codex only wrote in prose
  // has no options and nothing to open, and a report is how it gets its answer.
  const question = parseInteraction(screen, agentKind);
  const onlyProse = agentKind === "codex" && question?.options.length === 0 && question.needsOpen !== true;
  if (question !== undefined && !onlyProse) return MENU_OPEN_TEXT;
  return recognizeEmptyPrompt(screen, agentKind, gemini) ? undefined : NO_COMPOSER_TEXT;
}
