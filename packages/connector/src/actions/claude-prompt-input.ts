import { stripVTControlCharacters } from "node:util";
import {
  ATTACHMENT_LINE_PREFIX,
  codexPasteMarker,
  claudeSuggestionGlyph,
  stripControlsForPaste,
  styledCharacters,
  type PromptDeliveryAgentKind,
} from "@cairn/contract";
import { readMusePrompt } from "@cairn/contract/fleet";

import { AGENT_MENU_MARKERS, MAX_ACTIVE_LINES_WITHOUT_COMPOSER, QUEUED_MESSAGES_TEXT, RULE_PATTERN,
  matchAgyDraft, matchesWrappedPrompt, parseAgyScreen, type AgyScreen } from "./agy-screen.ts";
export { GEMINI_TURN_FOOTER, QUEUED_MESSAGES_TEXT } from "./agy-screen.ts";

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
const MENU_FRAME_RULE = /^(?:─{10,}|▔{10,}|╌{10,})\s*$/u;
const CLAUDE_CURSOR_ROW = /^(?:\s+❯\s*\S|❯\s*\d+\.\s)/u;
const CLAUDE_MENU_FOOTER = /^(?:esc to (?:cancel|close|go back)(?: · \S.*)?|\S.* · esc to (?:cancel|close|go back)|enter to select)$/iu;
const CODEX_CURSOR_ROW = /^\s*›\s*\d+\.\s/u;
const CODEX_MENU_FOOTER = /^(?:press enter to (?:confirm\b.*\besc to (?:cancel|go back)|continue)|enter (?:select|session|continue)\s*·\s*esc (?:back|skip|cancel)|enter submit\b.*\bmain prompt|tab to add notes\s*\|\s*enter to submit answer\b)/iu;
const CODEX_STATUS_FOOTER = /(?:\? (?:for )?shortcuts|\b(?:Context \d+% used|\d+% context left|tab to queue|f2 to view)\b)/iu;
const MAX_LIST_LINES_ABOVE_COMPOSER = 12;
const MAX_RULED_MENU_LINES = 40;
/** Claude counts pastes up in one session, so only the first one can be the first brief. */
const PASTED_TEXT_PLACEHOLDER = /^\[Pasted text #1 \+(\d+) lines?\]$/u;
const ANY_PASTED_TEXT_PLACEHOLDER = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/u;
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
    && (content === "" || claudeSuggestionGlyph(raw[composer.topRuleIndex + 1] ?? "") !== undefined);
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

export function readComposer(screen: string): ComposerReading {
  const reading = readDeliveryScreen("claude", screen);
  return reading.state === "blocked" ? "menu" : reading.state === "unclear" ? "unconfirmed" : "ready";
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
  if (reading !== "ready") {
    const active = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER).join("\n");
    if (/Do you want to proceed\?/u.test(active)) return "approval";
    if (/Enter to select/u.test(active)) return "question";
    return reading === "menu" ? "menu" : "unclear";
  }
  const composer = composerOf(lines);
  return composer !== undefined && turnWorking(lines, composer) ? "working" : "unclear";
}

function plainRows(screen: string): readonly string[] | undefined {
  const styled = screenLines(screen).map((line) => styledCharacters(line));
  if (styled.includes(undefined)) return undefined;
  return styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
}


/** The look before agy is ended: its box and any running turn, from one reading. Without a box it is never ready. */
export function readGeminiSwitchScreen(screen: string): "ready" | "busy" | "draft" | "question" | "unclear" {
  return geminiSwitchReading(parseAgyScreen(screen));
}

function geminiSwitchReading(screen: AgyScreen): ReturnType<typeof readGeminiSwitchScreen> {
  if (screen.kind === "blocked") return "question";
  if (screen.kind !== "empty") return screen.kind;
  if (screen.footer.kind === "slash-menu") return "question";
  if (screen.activity.status === "unclear") return "unclear";
  return screen.activity.hasSpinner || screen.activity.hasQueuedRow
    || screen.footer.kind === "turn-cancel" || screen.footer.kind === "turn-queued" ? "busy" : "ready";
}

export type ModelSwitchRefusal = "working" | "question" | "draft" | "background-task" | "queued" | "screen-unread";

/**
 * Why an agy agent is not quiet enough to be ended for another model, from its listed status and its screen
 * (with ANSI). The agent's machine alone asks this; a permission switch keeps its own rule.
 */
export function modelSwitchRefusal(status: unknown, screen: string): ModelSwitchRefusal | undefined {
  if (status === "blocked") return "question";
  const parsed = parseAgyScreen(screen);
  const reading = geminiSwitchReading(parsed);
  if (reading === "question" || reading === "draft") return reading;
  if (parsed.kind === "empty" && parsed.activity.status === "clear" && parsed.activity.hasQueuedRow) return "queued";
  if (status !== "idle" && status !== "done" || reading === "busy") return "working";
  if (reading !== "ready" || parsed.kind !== "empty" || parsed.activity.status !== "clear") return "screen-unread";
  if (parsed.activity.hasTaskRow || parsed.taskStrip.hasStripRule || (parsed.taskStrip.declaredCount ?? 0) > 0) return "background-task";
  return parsed.taskStrip.status === "none" ? undefined : "screen-unread";
}

export type IdleEmptyReading = ComposerReading | "draft" | "queued" | "busy";

/** ready only over a composer that holds nothing but Claude's dim suggestion, with no turn on screen. Needs ANSI. */
export function readIdleEmptyComposer(screen: string): IdleEmptyReading {
  const reading = readDeliveryScreen("claude", screen);
  if (reading.state === "blocked" || reading.state === "unclear") return reading.state === "blocked" ? "menu" : "unconfirmed";
  const lines = plainRows(screen);
  const composer = lines === undefined ? undefined : composerOf(lines);
  if (lines === undefined || composer === undefined) return "unconfirmed";
  if (turnWorking(lines, composer)) return "busy";
  return reading.state === "draft" ? "draft" : QUEUED_MESSAGES.test(composer.contentLines.join("\n").trim()) ? "queued" : "ready";
}

export type InputLineReading =
  | Readonly<{ state: "empty" | "unclear" }>
  | Readonly<{ state: "text"; rows: readonly string[] }>;

/**
 * Whether Claude's input box holds typed text. Running turns and open lists do not change it. Needs ANSI.
 */
export const readInputLine = (screen: string): InputLineReading => readAgentInputLine("claude", screen);

export type DeliveryScreenReading =
  | Readonly<{ state: "empty" | "unclear" }>
  | Readonly<{ state: "draft"; rows: readonly string[] }>
  | Readonly<{ state: "blocked"; draftRows?: readonly string[] }>;

export type PromptLineState = "empty" | "held" | "unclear";

export function readMuseScreen(screen: string): ReturnType<typeof readMusePrompt> {
  const rows = screenLines(screen).map(row => stripVTControlCharacters(row).trim());
  while (rows.at(-1) === "") rows.pop();
  return readMusePrompt(rows);
}

export function readAgentInputLine(kind: string | undefined, screen: string): InputLineReading {
  const reading = readDeliveryScreen(kind, screen);
  if (reading.state === "draft") return reading.rows.some((row) => row.trim() !== "") ? { state: "text", rows: reading.rows } : { state: "empty" };
  if (reading.state === "blocked" && reading.draftRows !== undefined) return { state: "text", rows: reading.draftRows };
  return reading.state === "empty" ? { state: "empty" } : { state: "unclear" };
}

/**
 * Reads the live input box and open menus for Claude, Codex, Gemini, and Muse.
 * Finds the box at the bottom first so prose above a live box never counts as a menu.
 */
export function readDeliveryScreen(kind: string | undefined, screen: string): DeliveryScreenReading {
  if (kind === "claude") return readClaudeDeliveryScreen(screen);
  if (kind === "gemini" || kind === "agy") {
    const agy = parseAgyScreen(screen);
    return agy.kind === "draft" ? { state: "draft", rows: agy.draft.rows } : { state: agy.kind };
  }
  if (kind === "codex") return readCodexDeliveryScreen(screen);
  return kind === "muse" && readMuseScreen(screen) !== "unknown" ? { state: "empty" } : { state: "unclear" };
}

function readClaudeDeliveryScreen(screen: string): DeliveryScreenReading {
  const raw = screenLines(screen);
  const styled = raw.map((line) => styledCharacters(line));
  if (styled.includes(undefined)) return { state: "unclear" };
  const lines = styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
  const composer = composerOf(lines);
  if (composer === undefined) {
    return hasMenuStructure(lines, lines.length - 1, CLAUDE_MENU_FOOTER, (line) => MENU_FRAME_RULE.test(line) || CLAUDE_CURSOR_ROW.test(line), isClaudeTurnLine) ? { state: "blocked" } : { state: "unclear" };
  }
  const typed = composer.contentLines.some((_, offset) => !(offset === 0 && claudeSuggestionGlyph(raw[composer.topRuleIndex + 1] ?? "") !== undefined)
    && styled[composer.topRuleIndex + 1 + offset]!.filter(({ character }) => character.trim() !== "").slice(offset === 0 ? 1 : 0).some(({ dim }) => !dim));
  const rows = composer.contentLines.map((row) => row.trimEnd());
  if (aboveBoxMenu(blockAbove(lines, composer.topRuleIndex))
    || belowMenu(lines.slice(composer.topRuleIndex + composer.contentLines.length + 2), CLAUDE_CURSOR_ROW, CLAUDE_MENU_FOOTER)
    || hasMenuStructure(lines, composer.topRuleIndex - 1, CLAUDE_MENU_FOOTER, (line) => MENU_FRAME_RULE.test(line), isClaudeTurnLine)) {
    return typed ? { state: "blocked", draftRows: rows } : { state: "blocked" };
  }
  const content = composer.contentLines.join("\n").trim();
  return pastingBelow(lines, composer) || typed || (composer.contentLines.length > 1 && content === "")
    ? { state: "draft", rows } : { state: "empty" };
}

function readCodexDeliveryScreen(screen: string): DeliveryScreenReading {
  const styled = screenLines(screen).map((line) => styledCharacters(line));
  if (styled.includes(undefined)) return { state: "unclear" };
  const lines = styled.map((characters) => characters!.map(({ character }) => character).join("").trimEnd());
  const box = lowestAgentBox(lines);
  if (box === undefined) {
    return hasMenuStructure(lines, lines.length - 1, CODEX_MENU_FOOTER, (line) => CODEX_CURSOR_ROW.test(line), (line) => /^[•■]\s/u.test(line)) ? { state: "blocked" } : { state: "unclear" };
  }
  if (box.ruled && belowMenu(lines.slice(box.belowStart).filter((line) => line.trim().length > 0), CODEX_CURSOR_ROW, CODEX_MENU_FOOTER)) return { state: "blocked" };
  const line = readMarkerBoxContent(lines, styled, box.startIndex, box.endIndex, box.markerOffset);
  return line.state === "text" ? { state: "draft", rows: line.rows } : { state: line.state };
}

/** How many rows Codex's input box holds; typed blank lines are rows with nothing in them. */
export function codexComposerRows(screen: string): number | undefined {
  const box = lowestAgentBox(screenLines(screen).map((line) => stripVTControlCharacters(line).trimEnd()));
  return box === undefined ? undefined : box.endIndex - box.startIndex;
}

type CodexBox = Readonly<{ startIndex: number; endIndex: number; markerOffset: number; ruled: boolean; belowStart: number }>;

function lowestAgentBox(lines: readonly string[]): CodexBox | undefined {
  const lastNonEmpty = lines.findLastIndex((line) => line.trim().length > 0);
  if (lastNonEmpty === -1) return undefined;
  const rules: number[] = [];
  for (let index = 0; index <= lastNonEmpty; index += 1) {
    if (RULE_PATTERN.test(lines[index] ?? "")) rules.push(index);
  }
  const bottomRuleIndex = rules.at(-1);
  const topRuleIndex = rules.at(-2);
  if (topRuleIndex !== undefined && bottomRuleIndex !== undefined && bottomRuleIndex > topRuleIndex + 1
    && validBoxFooter(lines, bottomRuleIndex, lastNonEmpty)) {
    const markerOffset = boxMarkerOffset(lines.slice(topRuleIndex + 1, bottomRuleIndex), "›");
    if (markerOffset !== -1) return { startIndex: topRuleIndex + 1, endIndex: bottomRuleIndex, markerOffset, ruled: true, belowStart: bottomRuleIndex + 1 };
  }
  return lowestUnruledCodexBox(lines, lastNonEmpty);
}

function validBoxFooter(
  lines: readonly string[],
  bottomRuleIndex: number,
  lastNonEmpty: number,
): boolean {
  const below = lines.slice(bottomRuleIndex + 1, lastNonEmpty + 1).filter((line) => line.trim().length > 0);
  return below.length <= 3 && !below.some((line) => /^\s*[›❯>]/u.test(line)
    || RULE_PATTERN.test(line) || AGENT_MENU_MARKERS.some((marker) => marker.test(line)));
}

/** Codex 0.159 to 0.172 draws no rules around its box: prompt row, blank line, then status footer. */
function lowestUnruledCodexBox(lines: readonly string[], lastNonEmpty: number): CodexBox | undefined {
  const footerStart = lastNonEmpty > 0 && (lines[lastNonEmpty - 1] ?? "").trim().length > 0 ? lastNonEmpty - 1 : lastNonEmpty;
  if (footerStart < 2 || (lines[footerStart - 1] ?? "").trim().length > 0) return undefined;
  const footer = lines.slice(footerStart, lastNonEmpty + 1);
  if (!footer.some((line) => CODEX_STATUS_FOOTER.test(line))
    || footer.some((line) => RULE_PATTERN.test(line) || CODEX_CURSOR_ROW.test(line) || CODEX_MENU_FOOTER.test(line.trim()))) return undefined;
  let contentEnd = footerStart - 1;
  while (contentEnd >= 0 && (lines[contentEnd] ?? "").trim().length === 0) contentEnd -= 1;
  if (contentEnd < 0 || footerStart - 1 - contentEnd > 2) return undefined;
  for (let startIndex = contentEnd; startIndex >= Math.max(0, contentEnd - 24); startIndex -= 1) {
    const markerOffset = boxMarkerOffset(lines.slice(startIndex, contentEnd + 1), "›");
    if (markerOffset !== -1) return { startIndex, endIndex: contentEnd + 1, markerOffset, ruled: false, belowStart: footerStart };
    const line = lines[startIndex] ?? "";
    if (line.trim().length > 0 && !line.startsWith(CONTINUATION_INDENT)) return undefined;
  }
  return undefined;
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
  options?: { allowScrolledSuffix?: boolean; pathImage?: boolean; allowCodexPartialPaste?: boolean },
): PromptLineState {
  if (kind === "gemini") {
    const agy = parseAgyScreen(screen);
    if (agy.kind !== "draft") return agy.kind === "empty" ? "empty" : "unclear";
    return matchAgyDraft(agy.draft, promptText, { ...options, boxWidth: agy.borderWidth }).matched ? "held" : "unclear";
  }
  const reading = readDeliveryScreen(kind, screen);
  if (reading.state === "empty") return "empty";
  if (reading.state !== "draft") return "unclear";
  const held = comparePromptDraft(kind, reading.rows, promptText, imagePrompt, options?.pathImage === true, options?.allowCodexPartialPaste);
  return held ? "held" : "unclear";
}

function comparePromptDraft(kind: "claude" | "codex", rows: readonly string[], promptText: string,
  imagePrompt: ClaudeImagePrompt | undefined, pathImage: boolean, allowCodexPartialPaste?: boolean): boolean {
  if (kind === "claude" && imagePrompt !== undefined) return claudeImageDraftHeld(rows, promptText, imagePrompt);
  const safe = stripControlsForPaste(promptText);
  if (kind === "codex" && pathImage) {
    return matchesWrappedPrompt(rows, safe) || codexPasteMatches(rows, safe, allowCodexPartialPaste, true);
  }
  const compactExpected = withoutWhitespace(safe);
  if (compactExpected.length === 0) return false;
  const joined = rows.join("\n");
  const actualWords = normalizePromptWords(joined);
  const expectedWords = normalizePromptWords(safe);
  if (actualWords === expectedWords || withoutWhitespace(joined) === compactExpected) return true;
  return kind === "codex" ? codexPasteMatches(rows, safe, allowCodexPartialPaste) : matchesClaudePaste(joined.trim(), safe);
}

function codexPasteMatches(rows: readonly string[], expected: string, allowPartial?: boolean, pathImage = false): boolean {
  const visible = pathImage ? rows.join("").trim() : normalizePromptWords(rows.join("\n"));
  if (visible === codexPasteMarker(expected)) return true;
  if (allowPartial !== true) return false;
  const partial = /^\[Pasted Content (\d+) chars\]/u.exec(rows[0] ?? "");
  if (partial === null) return false;
  const characters = [...expected];
  const count = Number(partial[1]);
  const suffix = characters.slice(count).join("");
  if (count <= 0 || count >= characters.length || suffix.trim() === "") return false;
  const visibleSuffix = [rows[0]!.slice(partial[0].length), ...rows.slice(1)];
  return pathImage ? matchesWrappedPrompt(visibleSuffix, suffix)
    : withoutWhitespace(visibleSuffix.join("\n")) === withoutWhitespace(suffix);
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

/** Recognizes Claude's above-composer slash and @-mention popups independently of what sits in the box. */
function aboveBoxMenu(block: readonly string[]): boolean {
  if (block.length === 0) return false;
  if (block.some((line) => NUMBERED_OPTION.test(line))) return true;
  const slashMenu = block.some((line) => /^\s{2}❯\s+\/\S/u.test(line))
    && block.every((line) => /^(?:\s{2}❯\s|\s{4})\/\S|^\s{6,}\S/u.test(line));
  const atMenu = block.some((line) => /^(?:\s{2}❯\s|\s{4})(?:[+◇]\s|\*\s\S+\s\(agent\))/u.test(line))
    && block.every((line) => /^(?:\s{2}❯\s|\s{4})[+*◇]\s|^\s{6,}\S/u.test(line));
  return slashMenu || atMenu;
}

const isClaudeTurnLine = (line: string): boolean => USER_TURN_LINE.test(line) || /^[●⏺✻]\s/u.test(line);

/** Joins a menu's bottom hint lines up to the blank line so narrow wrapped footers match. */
function joinedFooter(lines: readonly string[], endIndex: number): Readonly<{ text: string; startIndex: number }> | undefined {
  let lastIndex = endIndex;
  while (lastIndex >= 0 && (lines[lastIndex] ?? "").trim().length === 0) lastIndex -= 1;
  if (lastIndex < 0) return undefined;
  let startIndex = lastIndex;
  while (startIndex > 0 && lastIndex - startIndex < 3) {
    const previous = lines[startIndex - 1] ?? "";
    if (previous.trim().length === 0 || MENU_FRAME_RULE.test(previous) || /^[↑↓]\s*$/u.test(previous)
      || CLAUDE_CURSOR_ROW.test(previous) || CODEX_CURSOR_ROW.test(previous)) break;
    startIndex -= 1;
  }
  return { text: lines.slice(startIndex, lastIndex + 1).map((line) => line.trim()).join(" "), startIndex };
}

function belowMenu(below: readonly string[], cursor: RegExp, footerPattern: RegExp): boolean {
  const footer = joinedFooter(below, below.length - 1);
  return below.some((line) => cursor.test(line)) || (footer !== undefined && footerPattern.test(footer.text));
}

function hasMenuStructure(
  lines: readonly string[], endIndex: number, footerPattern: RegExp, isHead: (line: string) => boolean, isStop: (line: string) => boolean,
): boolean {
  const footer = joinedFooter(lines, endIndex);
  if (footer === undefined || !footerPattern.test(footer.text)) return false;
  for (let index = footer.startIndex - 1; index >= Math.max(0, footer.startIndex - MAX_RULED_MENU_LINES); index -= 1) {
    const line = lines[index] ?? "";
    if (isHead(line)) return true;
    if (isStop(line)) return false;
  }
  return false;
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
  if (composer === undefined || readComposer(screen) !== "ready") return "unclear";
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
