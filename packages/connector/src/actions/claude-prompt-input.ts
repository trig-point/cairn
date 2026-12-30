import { stripVTControlCharacters } from "node:util";
import {
  ATTACHMENT_LINE_PREFIX,
  codexPasteMarker,
  dimSuggestionGlyph,
  stripControlsForPaste,
  styledCharacters,
  type PromptDeliveryAgentKind,
} from "@cairn/contract";
import { readMusePrompt } from "@cairn/contract/fleet";

/** The image prompt the connector typed: the operator's text and the paths it appended. */
export type ClaudeImagePrompt = Readonly<{
  text: string;
  imagePaths: readonly string[];
  imageNumbers?: readonly number[];
}>;

/** What the screen read just before the paste proves, so later reads can tell new from old. */
export type PromptBaseline = Readonly<{
  /** The composer showed nothing the operator typed, so a matching draft can only be this send. */
  composerEmpty: boolean;
  composerReading: ComposerReading;
  composerHasImages: boolean;
  imagePasting: boolean;
  imageNumbers: ReadonlySet<number>;
}>;

/**
 * held: Claude Code's composer, with no menu anywhere, holds exactly this prompt. submitted: the
 * newest user turn is this prompt and is new since the baseline. unclear: anything else.
 */
export type PromptScreenReading = "held" | "submitted" | "unclear";

const RULE_PATTERN = /^─{10,}\s*$/u;
/** The upper rule may carry one label: the effort badge or the name given to the session. */
const UPPER_RULE_PATTERN = /^─{10,}(?: (?:[■-◿] (?:low|medium|high|xhigh|max) · \/effort|(?![^─]*· \/effort)[^─]+) ─+)?\s*$/u;
// Claude Code 2.1.293 puts a no-break space after the composer's marker and a plain space after a
// user turn's, menu cursors included; a version that changes this reads as no composer at all.
const COMPOSER_FIRST_LINE = /^❯(?:\u00a0|$)/u;
const USER_TURN_LINE = /^❯ (?!\s*\d+\.\s)/u;
const NUMBERED_OPTION = /^❯\s*\d+\.\s/u;
const CONTINUATION_INDENT = "  ";
const RESULT_MARKER = /^\s*⎿/u;
// Selection cursors, option lists and their key hints belong to permission prompts, questions and
// autocomplete lists, where Enter picks an option instead of submitting.
const MENU_MARKERS = [/^\s+❯/u, NUMBERED_OPTION, /Esc to cancel/u, /Enter to select/u, /Do you want to proceed\?/u];
/** Claude Code writes some of these hints in lower case. */
const CLAUDE_MENU_MARKERS = MENU_MARKERS.map((marker) => new RegExp(marker.source, "iu"));
/** Codex and agy show lowercase `esc` while working, so menu matching stays narrower there. */
const AGENT_MENU_MARKERS = [
  /^\s*[›❯>]\s*\d+\.\s/u,
  /Do you want to proceed\?/iu,
  /Run this command\?/u,
  /Requesting permission for:/u,
  /Would you like to run/u,
  /Press enter to confirm/iu,
  /enter select\s*·\s*esc back/iu,
  /↑\/↓ Navigate/u,
  /Do you trust the contents/u,
  /Select login method:/u,
  /Enter to select/u,
  /Esc to cancel/u,
];
const LIST_ITEM_ABOVE_COMPOSER = /^\s{2,}(?:[+*◇]\s|\/\S)/u;
const MAX_LIST_LINES_ABOVE_COMPOSER = 12;
/** Claude counts pastes up in one session, so only the first one can be the first brief. */
const PASTED_TEXT_PLACEHOLDER = /^\[Pasted text #1 \+(\d+) lines?\]$/u;
const ANY_PASTED_TEXT_PLACEHOLDER = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/u;
const AGY_PASTED_TEXT_PLACEHOLDER = /^\[Pasted text #\d+ (\d+) chars\]$/u;
const AGY_PASTED_LINES_PLACEHOLDER = /^\[Pasted text #\d+ \+(\d+) lines?\]$/u;
const IMAGE_TOKEN = /\[Image#(\d+)\]/gu;
const ATTACHMENT_LINE = withoutWhitespace(ATTACHMENT_LINE_PREFIX);

type Composer = Readonly<{ topRuleIndex: number; contentLines: readonly string[] }>;

export function promptBaseline(screen: string): PromptBaseline {
  const raw = screenLines(screen);
  const lines = raw.map((line) => styledCharacters(line)?.map(({ character }) => character).join("").trimEnd() ?? "");
  const composer = composerOf(lines);
  const content = composer?.contentLines.join("\n").trim() ?? "";
  const composerReading = readComposer(lines.join("\n"));
  const composerEmpty = composer !== undefined
    && composerReading === "ready"
    && composer.contentLines.length === 1
    && (content === "" || dimSuggestionGlyph(raw[composer.topRuleIndex + 1] ?? "", "❯") !== undefined);
  return { composerEmpty, composerReading, composerHasImages: imageNumbersIn(withoutWhitespace(content)).length > 0,
    imagePasting: composer !== undefined && pastingBelow(lines, composer),
    imageNumbers: new Set(imageNumbersIn(withoutWhitespace(lines.join("")))) };
}

function pastingBelow(lines: readonly string[], composer: Composer): boolean {
  return lines.slice(composer.topRuleIndex + composer.contentLines.length + 2).some(line => line.trim() === "Pasting…");
}

export function imageDraftNumbers(screen: string, baseline: PromptBaseline, previous: readonly number[]): readonly number[] | undefined {
  const lines = screenLines(screen);
  const composer = composerOf(lines);
  if (composer === undefined || readComposer(screen) !== "ready") return undefined;
  const text = withoutWhitespace(composer.contentLines.join(""));
  const markers = imageNumbersIn(text);
  return text.replace(IMAGE_TOKEN, "") === "" && markers.length === previous.length + 1
    && markers.every((number, index) => index < previous.length ? number === previous[index]
      : !baseline.imageNumbers.has(number) && !previous.includes(number)) ? markers : undefined;
}

/** ready: a Claude Code composer is on screen and no menu is. menu: a menu marker is. unconfirmed: neither. */
export type ComposerReading = "ready" | "menu" | "unconfirmed";

/** A permission prompt or question replaces the composer, so with none on screen only the bottom lines can be the menu. */
const MAX_ACTIVE_LINES_WITHOUT_COMPOSER = 24;

/**
 * Reads only the active input area: the composer, what sits below it, and the list block directly
 * above it. Menu words in the conversation history never count. Any other kind's pane keeps the exact
 * case, because a working Gemini agent always shows "esc to cancel".
 */
export function readComposer(screen: string, claudePane = true): ComposerReading {
  const markers = claudePane ? CLAUDE_MENU_MARKERS : MENU_MARKERS;
  const lines = screenLines(screen);
  const composer = composerOf(lines);
  if (composer === undefined) {
    const bottom = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER);
    return bottom.some((line) => markers.some((marker) => marker.test(line))) ? "menu" : "unconfirmed";
  }
  const listBlock = blockAbove(lines, composer.topRuleIndex);
  const activeLines = [...listBlock, ...lines.slice(composer.topRuleIndex)];
  if (activeLines.some((line) => markers.some((marker) => marker.test(line)))) {
    return "menu";
  }
  return listBlock.some((line) => LIST_ITEM_ABOVE_COMPOSER.test(line)) ? "menu" : "ready";
}

/**
 * Claude's question about background work, where it is what is active: no input box, and its words in the last lines.
 * "marked" where Enter can only mean "Exit and stop tasks".
 */
export function readBackgroundWorkQuestion(screen: string): "marked" | "open" | undefined {
  const lines = screenLines(screen);
  if (composerOf(lines) !== undefined) return undefined;
  const bottom = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER);
  // Claude may have quoted the question above the real one, so only the lowest is judged.
  const question = bottom.slice(bottom.findLastIndex((line) => line.includes("Background work is running")));
  if (!bottom.some((line) => line.includes("Background work is running")) || !question.some((line) => line.includes("Exit and stop tasks"))) return undefined;
  return question.some((line) => /^\s*❯\s*1\.\s*Exit and stop tasks\s*$/u.test(line)) ? "marked" : "open";
}

export const QUEUED_MESSAGES_TEXT = "Press up to edit queued messages";
const QUEUED_MESSAGES = new RegExp(`^${QUEUED_MESSAGES_TEXT}$`, "u");
/** A running turn shows its spinner above the composer or "esc to interrupt" below it. */
const TURN_SPINNER = /^[·✢✳✶✻✽*]\s+\S.*…/u;
const TURN_FOOTER = /esc to interrupt/iu;
const MAX_SPINNER_LINES_ABOVE_COMPOSER = 15;

function turnWorking(lines: readonly string[], composer: Composer): boolean {
  const above = lines.slice(Math.max(0, composer.topRuleIndex - MAX_SPINNER_LINES_ABOVE_COMPOSER), composer.topRuleIndex);
  const below = lines.slice(composer.topRuleIndex + composer.contentLines.length + 2);
  return above.some((line) => TURN_SPINNER.test(line)) || below.some((line) => TURN_FOOTER.test(line));
}

export function readClaudeStopScreen(screen: string): "approval" | "question" | "menu" | "working" | "unclear" {
  const lines = screenLines(screen);
  const reading = readComposer(screen);
  if (reading === "menu") {
    const active = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER).join("\n");
    if (/Do you want to proceed\?/u.test(active)) return "approval";
    return /Enter to select/u.test(active) ? "question" : "menu";
  }
  const composer = composerOf(lines);
  if (reading !== "ready" || composer === undefined) return "unclear";
  return turnWorking(lines, composer) ? "working" : "unclear";
}

export const GEMINI_TURN_FOOTER = /^(?:esc to cancel|Press up to edit queued messages)\s{2,}\S/u;
const GEMINI_SPINNER_ACTIVITY = /^[\u2801-\u28FF]+\s+\S/u;
const GEMINI_QUEUED_ROW = /^▸\s/u;
/** One row of agy's task strip. */
export const MAX_GEMINI_TASK_ROWS = 8;
export const GEMINI_TASK_ROW = /^● \[\d{2}:\d{2}:\d{2}\] (?=\S)/u;

/** What stands above agy's input box, from rows without styling. */
export function geminiActivity(rows: readonly string[], upperRuleIndex: number) {
  let hasQueuedRow = false;
  const activity = rows.slice(0, upperRuleIndex).findLast((text) => {
    if (GEMINI_QUEUED_ROW.test(text)) {
      hasQueuedRow = true;
      return false;
    }
    return text !== "";
  });
  return {
    hasSpinner: activity !== undefined && GEMINI_SPINNER_ACTIVITY.test(activity),
    hasQueuedRow,
    hasTaskRow: activity !== undefined && GEMINI_TASK_ROW.test(activity),
  };
}

export function isGeminiTurnFooter(footer: string): boolean {
  return GEMINI_TURN_FOOTER.test(footer);
}

/** Screen rows without styling, their leading spaces kept: agy's task strip is found by them. */
function plainRows(screen: string): readonly string[] | undefined {
  const styled = screenLines(screen).map((line) => styledCharacters(line));
  if (styled.includes(undefined)) return undefined;
  return styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
}

/** The look before agy is ended: its box and any running turn, from one reading. Without a box it is never ready. */
export function readGeminiSwitchScreen(screen: string): "ready" | "busy" | "draft" | "question" | "unclear" {
  const { state } = readDeliveryScreen("gemini", screen);
  if (state !== "empty") return state === "blocked" ? "question" : state;
  const rows = plainRows(screen);
  const box = rows === undefined ? undefined : lowestAgentBox(rows, "gemini");
  if (rows === undefined || box === undefined) return "unclear";
  const trimmed = rows.map((row) => row.trim());
  const { hasSpinner, hasQueuedRow } = geminiActivity(trimmed, box.topRuleIndex);
  return hasSpinner || hasQueuedRow || isGeminiTurnFooter(trimmed.findLast((row) => row !== "") ?? "") ? "busy" : "ready";
}

const GEMINI_STRIP_ROW = /^\s{2,}●\s/u;

export type ModelSwitchRefusal = "working" | "question" | "draft" | "background-task" | "queued" | "screen-unread";

/**
 * Why an agy agent is not quiet enough to be ended for another model, from its listed status and its screen
 * (with ANSI). The agent's machine alone asks this; a permission switch keeps its own rule.
 */
export function modelSwitchRefusal(status: unknown, screen: string): ModelSwitchRefusal | undefined {
  if (status === "blocked") return "question";
  const reading = readGeminiSwitchScreen(screen);
  if (reading === "question" || reading === "draft") return reading;
  const rows = plainRows(screen);
  const box = rows === undefined ? undefined : lowestAgentBox(rows, "gemini");
  const activity = rows === undefined || box === undefined ? undefined : geminiActivity(rows.map((row) => row.trim()), box.topRuleIndex);
  if (activity?.hasQueuedRow === true) return "queued";
  if (status !== "idle" && status !== "done" || reading === "busy") return "working";
  if (rows === undefined || box === undefined || activity === undefined || reading !== "ready") return "screen-unread";
  const below = rows.slice(box.bottomRuleIndex + 1);
  return activity.hasTaskRow || below.some((row) => GEMINI_STRIP_ROW.test(row)) ? "background-task" : undefined;
}

export type IdleEmptyReading = ComposerReading | "draft" | "queued" | "busy";

/** ready only over a composer that holds nothing but Claude's dim suggestion, with no turn on screen. Needs ANSI. */
export function readIdleEmptyComposer(screen: string): IdleEmptyReading {
  const raw = screenLines(screen);
  const styled = raw.map((line) => styledCharacters(line));
  if (styled.includes(undefined)) return "unconfirmed";
  const lines = styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
  const reading = readComposer(lines.join("\n"));
  const composer = composerOf(lines);
  if (reading !== "ready" || composer === undefined) return reading === "ready" ? "unconfirmed" : reading;
  if (turnWorking(lines, composer)) return "busy";
  return claudeEmptyBoxState(raw, lines, composer);
}

function claudeEmptyBoxState(
  rawLines: readonly string[],
  lines: readonly string[],
  composer: Composer,
): "ready" | "queued" | "draft" {
  // The image lands in the box when it loads, so the box is not empty yet.
  if (pastingBelow(lines, composer)) return "draft";
  const content = composer.contentLines.join("\n").trim();
  // Queued messages are painted dim like a suggestion, so they are refused by their words first.
  if (QUEUED_MESSAGES.test(content)) return "queued";
  // A draft of nothing but line breaks trims to empty, so the box must also be one line high.
  const empty = composer.contentLines.length === 1
    && (content === "" || dimSuggestionGlyph(rawLines[composer.topRuleIndex + 1] ?? "", "❯") !== undefined);
  return empty ? "ready" : "draft";
}

export type InputLineReading =
  | Readonly<{ state: "empty" | "unclear" }>
  | Readonly<{ state: "text"; rows: readonly string[] }>;

/**
 * Whether Claude's input box holds typed text: a visible character that is not dim, in any row of the box.
 * Suggestions and the queued hint are dim. Running turns and open lists do not change it. Needs ANSI.
 */
export function readInputLine(screen: string): InputLineReading {
  const styled = screenLines(screen).map((line) => styledCharacters(line));
  if (styled.includes(undefined)) return { state: "unclear" };
  const lines = styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
  const composer = composerOf(lines);
  if (composer === undefined) return { state: "unclear" };
  return readComposerContent(composer, styled);
}

function readComposerContent(
  composer: Composer,
  styled: readonly (ReturnType<typeof styledCharacters>)[],
): InputLineReading {
  const typed = composer.contentLines.some((_, offset) => styled[composer.topRuleIndex + 1 + offset]!
    .filter(({ character }) => character.trim() !== "")
    // The first row starts with the box's marker.
    .slice(offset === 0 ? 1 : 0)
    .some(({ dim }) => !dim));
  return typed ? { state: "text", rows: composer.contentLines.map((row) => row.trimEnd()) } : { state: "empty" };
}

export type DeliveryScreenReading =
  | Readonly<{ state: "empty" | "blocked" | "unclear" }>
  | Readonly<{ state: "draft"; rows: readonly string[] }>;

export type PromptLineState = "empty" | "held" | "unclear";

export function readMuseScreen(screen: string): ReturnType<typeof readMusePrompt> {
  const rows = screenLines(screen).map(row => stripVTControlCharacters(row).trim());
  while (rows.at(-1) === "") rows.pop();
  return readMusePrompt(rows);
}

/**
 * Reads typed text from Claude, Codex, or Gemini composer boxes, ignoring dim placeholders.
 * Only accepts the lowest active box above the footer so scrollback cannot mask a screen change.
 */
export function readStrictInputLine(kind: string | undefined, screen: string): InputLineReading {
  if (kind === "muse") return readMuseScreen(screen) === "unknown" ? { state: "unclear" } : { state: "empty" };
  if (kind !== "claude" && kind !== "codex" && kind !== "gemini") return { state: "unclear" };
  const reading = readDeliveryScreen(kind, screen);
  if (reading.state === "draft") return { state: "text", rows: reading.rows };
  return { state: reading.state === "empty" ? "empty" : "unclear" };
}

export function readAgentInputLine(kind: string | undefined, screen: string): InputLineReading {
  if (kind === "claude") return readInputLine(screen);
  const reading = readDeliveryScreenForKind(kind, screen);
  if (reading.state === "draft") return { state: "text", rows: reading.rows };
  return reading.state === "empty" ? { state: "empty" } : { state: "unclear" };
}

/**
 * Reads the active input area for delivery sends: differentiates an open menu/approval (`blocked`),
 * a ready empty box (`empty`), a standing draft (`draft`), and anything unreadable (`unclear`).
 */
export function readDeliveryScreen(kind: PromptDeliveryAgentKind, screen: string): DeliveryScreenReading {
  if (kind === "claude") {
    const raw = screenLines(screen);
    const styled = raw.map((line) => styledCharacters(line));
    if (styled.includes(undefined)) return { state: "unclear" };
    const lines = styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
    const composer = composerOf(lines);
    if (composer === undefined) {
      const bottom = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER);
      return { state: bottom.some((line) => CLAUDE_MENU_MARKERS.some((marker) => marker.test(line))) ? "blocked" : "unclear" };
    }
    // Check only outside the composer box so message text inside never reads as a menu.
    const above = blockAbove(lines, composer.topRuleIndex);
    const below = lines.slice(composer.topRuleIndex + composer.contentLines.length + 2);
    if (above.some((line) => LIST_ITEM_ABOVE_COMPOSER.test(line) || CLAUDE_MENU_MARKERS.some((marker) => marker.test(line)))
      || below.some((line) => CLAUDE_MENU_MARKERS.some((marker) => marker.test(line)))) {
      return { state: "blocked" };
    }
    const emptyState = claudeEmptyBoxState(raw, lines, composer);
    return emptyState === "draft"
      ? { state: "draft", rows: composer.contentLines.map((row) => row.trimEnd()) }
      : { state: "empty" };
  }
  return readDeliveryScreenForKind(kind, screen);
}

function readDeliveryScreenForKind(kind: string | undefined, screen: string): DeliveryScreenReading {
  const family = kind === "codex" ? "codex" : kind === "gemini" || kind === "agy" ? "gemini" : undefined;
  if (family === undefined) return { state: "unclear" };
  const styled = screenLines(screen).map((line) => styledCharacters(line));
  const lines = plainRows(screen);
  if (lines === undefined) return { state: "unclear" };
  const box = lowestAgentBox(lines, family);
  if (box === undefined) {
    const tail = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER);
    return { state: tail.some((line) => AGENT_MENU_MARKERS.some((marker) => marker.test(line))) ? "blocked" : "unclear" };
  }
  const below = lines.slice(box.bottomRuleIndex + 1).filter((line) => line.trim().length > 0);
  if (!(family === "gemini" && isGeminiSlashMenu(below)) && below.some((line) => AGENT_MENU_MARKERS.some((marker) => marker.test(line)))) {
    return { state: "blocked" };
  }
  const line = readMarkerBoxContent(lines, styled, box.topRuleIndex + 1, box.bottomRuleIndex, box.markerOffset);
  return line.state === "text" ? { state: "draft", rows: line.rows } : { state: line.state };
}

/** How many rows Codex's input box holds; typed blank lines are rows with nothing in them. */
export function codexComposerRows(screen: string): number | undefined {
  const box = lowestAgentBox(screenLines(screen).map((line) => stripVTControlCharacters(line).trimEnd()), "codex");
  return box === undefined ? undefined : box.bottomRuleIndex - box.topRuleIndex - 1;
}

function lowestAgentBox(
  lines: readonly string[],
  family: "codex" | "gemini",
): Readonly<{ topRuleIndex: number; bottomRuleIndex: number; markerOffset: number }> | undefined {
  const marker = family === "codex" ? "›" : ">";
  const lastNonEmpty = lines.findLastIndex((line) => line.trim().length > 0);
  if (lastNonEmpty === -1) return undefined;
  const rules: number[] = [];
  for (let index = 0; index <= lastNonEmpty; index += 1) {
    if (RULE_PATTERN.test(lines[index] ?? "")) rules.push(index);
  }
  const candidates = family === "gemini" ? [rules.length - 1, rules.length - 2] : [rules.length - 1];
  for (const rulePos of candidates) {
    if (rulePos < 1) continue;
    const bottomRuleIndex = rules[rulePos]!;
    const topRuleIndex = rules[rulePos - 1]!;
    if (bottomRuleIndex <= topRuleIndex + 1) continue;
    if (!validBoxFooter(lines, bottomRuleIndex, lastNonEmpty, family, rulePos < rules.length - 1)) continue;
    const contentLines = lines.slice(topRuleIndex + 1, bottomRuleIndex);
    const markerOffset = boxMarkerOffset(contentLines, marker);
    if (markerOffset !== -1) return { topRuleIndex, bottomRuleIndex, markerOffset };
  }
  return undefined;
}

function validBoxFooter(
  lines: readonly string[],
  bottomRuleIndex: number,
  lastNonEmpty: number,
  family: "codex" | "gemini",
  hasTaskStrip: boolean,
): boolean {
  const below = lines.slice(bottomRuleIndex + 1, lastNonEmpty + 1).filter((line) => line.trim().length > 0);
  // agy's slash menu marks its chosen row like a box, and the box above still holds what was typed.
  if (family === "gemini" && !hasTaskStrip && isGeminiSlashMenu(below)) return true;
  if (below.some((line) => /^\s*[›❯>]/u.test(line) || AGENT_MENU_MARKERS.some((marker) => marker.test(line)))) return false;
  if (!hasTaskStrip) return below.length <= 3 && !below.some((line) => RULE_PATTERN.test(line));
  if (family !== "gemini" || below.length > MAX_GEMINI_TASK_ROWS + 3) return false;
  const stripRuleIndex = below.findIndex((line) => RULE_PATTERN.test(line));
  if (stripRuleIndex < 1 || stripRuleIndex > MAX_GEMINI_TASK_ROWS || below.slice(stripRuleIndex + 1).length > 2) return false;
  return below.slice(0, stripRuleIndex).every((line) => GEMINI_STRIP_ROW.test(line))
    && !below.slice(stripRuleIndex + 1).some((line) => RULE_PATTERN.test(line));
}

function isGeminiSlashMenu(below: readonly string[]): boolean {
  const keys = below.findIndex((line) => /^\s+↑\/↓ Navigate · enter Select · tab Complete$/u.test(line));
  return keys > 0 && keys === below.length - 2 && below.slice(0, keys).every((line) => /^(?:> |\s{2})\/\S/u.test(line));
}

function boxMarkerOffset(contentLines: readonly string[], marker: string): number {
  const firstLine = contentLines[0] ?? "";
  const markerOffset = firstLine.startsWith(marker) ? 0 : firstLine.startsWith(` ${marker}`) ? 1 : -1;
  if (markerOffset === -1) return -1;
  const afterMarker = firstLine[markerOffset + 1];
  if (afterMarker !== undefined && afterMarker !== " " && afterMarker !== "\u00a0") return -1;
  const validContinuation = contentLines.slice(1).every((line) =>
    line.trim().length === 0 || line.startsWith(CONTINUATION_INDENT));
  return validContinuation ? markerOffset : -1;
}

function readMarkerBoxContent(
  lines: readonly string[],
  styled: readonly (ReturnType<typeof styledCharacters>)[],
  startIndex: number,
  endIndex: number,
  markerOffset: number,
): InputLineReading {
  const contentLines = lines.slice(startIndex, endIndex);
  const typed = contentLines.some((_, offset) => styled[startIndex + offset]!
    .filter(({ character }) => character.trim() !== "")
    .slice(offset === 0 ? 1 : 0)
    .some(({ dim }) => !dim));
  if (!typed) return { state: "empty" };
  return {
    state: "text",
    rows: contentLines.map((row, offset) => (
      offset === 0
        ? row.slice(markerOffset + 1).replace(/^[\u00a0 ]/u, "")
        : row.slice(row.startsWith(CONTINUATION_INDENT) ? CONTINUATION_INDENT.length : 0)
    ).trimEnd()),
  };
}

export function promptStandsInLine(
  kind: PromptDeliveryAgentKind,
  screen: string,
  promptText: string,
  imagePrompt?: ClaudeImagePrompt,
): PromptLineState {
  const reading = readDeliveryScreen(kind, screen);
  if (reading.state === "empty") return "empty";
  if (reading.state !== "draft") return "unclear";
  if (kind === "claude" && imagePrompt !== undefined) {
    return claudeImageDraftHeld(reading.rows, promptText, imagePrompt) ? "held" : "unclear";
  }
  const safe = stripControlsForPaste(promptText);
  const compactExpected = withoutWhitespace(safe);
  if (compactExpected.length === 0) return "unclear";
  const joined = reading.rows.join("\n");
  const actualWords = normalizePromptWords(joined);
  const expectedWords = normalizePromptWords(safe);
  if (actualWords === expectedWords || withoutWhitespace(joined) === compactExpected) return "held";
  if (kind === "codex") return actualWords === codexPasteMarker(safe) ? "held" : "unclear";
  if (kind === "claude") return matchesClaudePaste(joined.trim(), safe) ? "held" : "unclear";
  return matchesAgyPaste(joined.trim(), safe) ? "held" : "unclear";
}

function matchesAgyPaste(trimmed: string, safe: string): boolean {
  const newlines = safe.split("\n").length - 1;
  const linesPlaceholder = AGY_PASTED_LINES_PLACEHOLDER.exec(trimmed);
  if (linesPlaceholder !== null) {
    const extraLines = Number(linesPlaceholder[1]);
    return newlines > 0 && (extraLines === newlines || extraLines === newlines + 1);
  }
  const charsPlaceholder = AGY_PASTED_TEXT_PLACEHOLDER.exec(trimmed);
  if (charsPlaceholder === null) return false;
  const chars = Number(charsPlaceholder[1]);
  const codePoints = [...safe].length;
  return chars === codePoints
    || chars === codePoints + newlines
    || chars === safe.length
    || chars === safe.length + newlines;
}

function matchesClaudePaste(trimmed: string, safe: string): boolean {
  const placeholder = ANY_PASTED_TEXT_PLACEHOLDER.exec(trimmed);
  if (placeholder === null) return false;
  const extraLines = placeholder[1] === undefined ? 0 : Number(placeholder[1]);
  return extraLines > 0 ? extraLines === safe.split("\n").length - 1 : !safe.includes("\n") && safe.length >= 200;
}

function claudeImageDraftHeld(rows: readonly string[], stagedText: string, prompt: ClaudeImagePrompt): boolean {
  if (sameSend(rows, prompt) !== undefined) return true;
  const compact = withoutWhitespace(rows.join(""));
  const imageNumbers = imageNumbersIn(compact);
  if (prompt.imageNumbers !== undefined && (imageNumbers.length !== prompt.imageNumbers.length
    || imageNumbers.some((number, index) => number !== prompt.imageNumbers?.[index]))) return false;
  if (imageNumbers.length !== prompt.imagePaths.length) return false;
  const stripImageTokens = (value: string) => value.replace(/\[Image\s*#\d+\]/gu, "").trim();
  const remainder = stripImageTokens(rows.join("\n"));
  const captionRemainder = stripImageTokens(rows.filter((row) => withoutWhitespace(row) !== ATTACHMENT_LINE).join("\n"));
  const safeCaption = stripControlsForPaste(prompt.text);
  const safeStaged = stripControlsForPaste(stagedText);
  return matchesClaudePaste(remainder, safeStaged) || matchesClaudePaste(captionRemainder, safeCaption);
}

/** The contiguous non-blank lines directly above the composer, where Claude Code draws its pickers. */
function blockAbove(lines: readonly string[], topRuleIndex: number): string[] {
  const block: string[] = [];
  for (let index = topRuleIndex - 1; index >= Math.max(0, topRuleIndex - MAX_LIST_LINES_ABOVE_COMPOSER); index -= 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) {
      break;
    }
    block.unshift(line);
  }
  return block;
}

/** herdr 0.9.1's agent kinds (`herdr agent start --help`), less claude. */
const KNOWN_NON_CLAUDE_KINDS: ReadonlySet<string> = new Set([
  "pi", "codex", "gemini", "cursor", "devin", "agy", "cline", "omp", "mastracode", "opencode", "copilot", "kimi",
  "kiro", "droid", "amp", "grok", "hermes", "kilo", "qodercli", "qwen", "letta", "maki", "muse",
]);

/**
 * claude and other only for an exact, known kind whose session record, when present, names the
 * same agent; anything else is unverified.
 */
export function classifyPaneAgent(agent: unknown): "claude" | "other" | "unverified" {
  if (typeof agent !== "object" || agent === null || Array.isArray(agent)) {
    return "unverified";
  }
  const record = agent as Readonly<Record<string, unknown>>;
  const kind = record.agent;
  const session = record.agent_session;
  if (typeof kind !== "string") {
    return "unverified";
  }
  if (session !== undefined && session !== null) {
    const sessionAgent = typeof session === "object" && !Array.isArray(session)
      ? (session as Readonly<Record<string, unknown>>).agent
      : undefined;
    if (sessionAgent !== kind) {
      return "unverified";
    }
  }
  if (kind === "claude") {
    return "claude";
  }
  return KNOWN_NON_CLAUDE_KINDS.has(kind) ? "other" : "unverified";
}

export function readPromptScreen(screen: string, prompt: ClaudeImagePrompt, baseline: PromptBaseline): PromptScreenReading {
  const lines = screenLines(screen);
  const composer = composerOf(lines);
  const transcriptEnd = transcriptEndOf(lines, composer);
  if (transcriptEnd !== -1 && newestTurnIsThisSend(lines.slice(0, transcriptEnd), prompt, baseline)) {
    return "submitted";
  }
  if (composer === undefined || readComposer(screen) !== "ready" || !baseline.composerEmpty) {
    return "unclear";
  }
  return sameSend(composer.contentLines, prompt) === undefined ? "unclear" : "held";
}

export function latestTextTurn(screen: string): string | null {
  const lines = screenLines(screen);
  const transcriptEnd = transcriptEndOf(lines, composerOf(lines));
  const turn = transcriptEnd < 0 ? undefined : newestTurnLines(lines.slice(0, transcriptEnd));
  return turn === undefined ? null : normalizePromptWords(turn.join("\n"));
}

/** An empty composer cannot distinguish a submitted prompt from a dropped write. */
export function readTextPromptScreen(screen: string, text: string, previousTurn: string | null): PromptScreenReading {
  const expected = normalizePromptWords(text);
  if (!expected) return "unclear";
  const composer = composerOf(screenLines(screen));
  if (composer !== undefined && readComposer(screen) === "ready") {
    if (endsWithPromptWords(normalizePromptWords(composer.contentLines.join("\n")), expected)) return "held";
  }
  const latest = latestTextTurn(screen);
  return latest !== null && latest !== previousTurn && endsWithPromptWords(latest, expected) ? "submitted" : "unclear";
}

function normalizePromptWords(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

function endsWithPromptWords(actual: string, expected: string): boolean {
  return actual === expected || actual.endsWith(` ${expected}`);
}

/** A long brief stands as a placeholder that proves only its count of new lines. */
export function holdsFirstBrief(screen: string, brief: string): PromptScreenReading {
  const lines = screenLines(screen);
  const composer = composerOf(lines);
  if (composer === undefined || menuOpen(lines, composer)) return "unclear";
  if (lines.slice(0, composer.topRuleIndex).some(line => USER_TURN_LINE.test(line))) return "unclear";
  const content = composer.contentLines.join("\n").trim();
  const placeholder = PASTED_TEXT_PLACEHOLDER.exec(content);
  // Claude counts every new line, a final one included.
  if (placeholder !== null) return Number(placeholder[1]) === brief.split("\n").length - 1 ? "held" : "unclear";
  // Wrapping adds line breaks, also inside words, that the screen cannot tell from the brief's own.
  return content !== "" && withoutWhitespace(content) === withoutWhitespace(brief) ? "held" : "unclear";
}

/** A badge can bound the transcript only after the composer is confirmed. */
function transcriptEndOf(lines: readonly string[], composer: Composer | undefined): number {
  if (composer !== undefined) return composer.topRuleIndex;
  const bottomRuleIndex = lines.findLastIndex((line) => RULE_PATTERN.test(line));
  const topRuleIndex = lines.slice(0, Math.max(0, bottomRuleIndex)).findLastIndex((line) => RULE_PATTERN.test(line));
  return topRuleIndex === -1 ? bottomRuleIndex : topRuleIndex;
}

/** Both rules, the composer's marker first, and only indented continuation lines between them. */
function composerOf(lines: readonly string[]): Composer | undefined {
  const bottomRuleIndex = lines.findLastIndex((line) => RULE_PATTERN.test(line));
  const topRuleIndex = lines.slice(0, Math.max(0, bottomRuleIndex)).findLastIndex((line) => UPPER_RULE_PATTERN.test(line));
  if (bottomRuleIndex === -1 || topRuleIndex === -1) {
    return undefined;
  }
  const [firstLine, ...continuation] = lines.slice(topRuleIndex + 1, bottomRuleIndex);
  if (firstLine === undefined || !COMPOSER_FIRST_LINE.test(firstLine)) {
    return undefined;
  }
  if (!continuation.every((line) => line.trim().length === 0 || line.startsWith(CONTINUATION_INDENT))) {
    return undefined;
  }
  return {
    topRuleIndex,
    contentLines: [firstLine.replace(COMPOSER_FIRST_LINE, ""), ...continuation.map((line) => line.slice(CONTINUATION_INDENT.length))],
  };
}

function menuOpen(lines: readonly string[], composer: Composer): boolean {
  if (lines.some((line) => MENU_MARKERS.some((marker) => marker.test(line)))) {
    return true;
  }
  const lowestListLine = Math.max(0, composer.topRuleIndex - MAX_LIST_LINES_ABOVE_COMPOSER);
  for (let index = composer.topRuleIndex - 1; index >= lowestListLine; index -= 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) {
      return false;
    }
    if (LIST_ITEM_ABOVE_COMPOSER.test(line)) {
      return true;
    }
  }
  return false;
}

/** The selected user turn must contain the image markers seen before submission. */
function newestTurnIsThisSend(transcript: readonly string[], prompt: ClaudeImagePrompt, baseline: PromptBaseline): boolean {
  const turnLines = newestTurnLines(transcript, true);
  if (turnLines === undefined) return false;
  const match = sameSend(turnLines, prompt);
  return match !== undefined
    && new Set(match.imageNumbers.filter(number => !baseline.imageNumbers.has(number))).size === prompt.imagePaths.length;
}

function newestTurnLines(transcript: readonly string[], allowParagraphs = false): string[] | undefined {
  const turnIndex = transcript.findLastIndex((line) => USER_TURN_LINE.test(line));
  if (turnIndex === -1) {
    return undefined;
  }
  const turnLines = [(transcript[turnIndex] ?? "").replace(USER_TURN_LINE, "")];
  for (const line of transcript.slice(turnIndex + 1)) {
    if (allowParagraphs && line.trim().length === 0) continue;
    if (line.trim().length === 0 || RESULT_MARKER.test(line) || !line.startsWith(CONTINUATION_INDENT)) {
      break;
    }
    turnLines.push(line.slice(CONTINUATION_INDENT.length));
  }
  return turnLines;
}

/**
 * Whole-content equality with this send: the same text before the attachment lines, one
 * attachment line per image, each empty (Claude Code took the path) or naming this send's path.
 */
function sameSend(
  contentLines: readonly string[],
  prompt: ClaudeImagePrompt,
): Readonly<{ imageNumbers: readonly number[] }> | undefined {
  const content = withoutWhitespace(contentLines.join(""));
  const imageNumbers = imageNumbersIn(content);
  const [text, ...attachmentTails] = content.replace(IMAGE_TOKEN, "").split(ATTACHMENT_LINE);
  if (text !== withoutWhitespace(prompt.text) || attachmentTails.length !== prompt.imagePaths.length) {
    return undefined;
  }
  const tailsMatch = attachmentTails.every((tail, index) => tail.length === 0 || tail === withoutWhitespace(prompt.imagePaths[index] ?? ""));
  if (!tailsMatch || imageNumbers.length > prompt.imagePaths.length) {
    return undefined;
  }
  if (prompt.imageNumbers !== undefined && (imageNumbers.length !== prompt.imageNumbers.length
    || imageNumbers.some((number, index) => number !== prompt.imageNumbers?.[index]))) return undefined;
  return { imageNumbers };
}

function imageNumbersIn(compactText: string): number[] {
  return [...compactText.matchAll(IMAGE_TOKEN)].map((match) => Number(match[1]));
}

function screenLines(screen: string): string[] {
  return screen.split(/\r?\n/u);
}

function withoutWhitespace(text: string): string {
  return text.replace(/\s+/gu, "");
}
