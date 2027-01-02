/**
 * Handles interactions from the daemon's visible pane rows. The observation
 * window covers the pane's visible viewport, excluding scrollback. The
 * interaction begins at the nearest visible horizontal or box rule above the
 * newest question; rows between that rule and the question are its subject,
 * and a missing rule makes the observation undefined. A subject row reaching
 * the boundary width is an ambiguous soft wrap and also makes the observation
 * undefined. Subject rows preserve internal whitespace after terminal
 * decoration is removed. The question and options use normalized text,
 * including every visible option number and description, without cursor
 * decoration. Question IDs include the screen identity, handler session,
 * continuity generation, and occurrence; the feed should mint this value
 * when it adopts the answer surface. Continuity is the paired sequence of
 * status observations and visible reads in one handler instance. A waiting
 * undefined parse is a redraw; a non-waiting observation, reconnect, restart,
 * missed observation, or explicit continuity loss ends that waiting run. A
 * handler session is an invalidation boundary, and its session epoch makes
 * every earlier ID stale. Codex command approvals use their command preview
 * and confirmation footer instead of a horizontal rule.
 */

import { claudeSuggestionGlyph, dimSuggestionGlyph } from "@cairn/contract";
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_PANE_READ_LINES } from "@cairn/contract/config";
import { readMusePrompt } from "@cairn/contract/fleet";
import { CODEX_ELAPSED_SOURCE, CODEX_WIDGET_SUBMIT_PATTERN, CODEX_QUEUE_HEADING_PATTERN, CODEX_QUEUE_COUNT_PATTERN, CODEX_QUEUE_OPEN_HINT_PATTERN, CODEX_QUEUE_SUBMIT_PATTERN, CODEX_STATUS_PARAGRAPH_PATTERN, CODEX_APPROVAL_FOOTER, Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { CODEX_PROMPT_GLYPH, CODEX_TAIL_ROWS, lastCodexPromptRow, PLAIN_RULE_PATTERN } from "../codex-composer.ts";
import { parseAgyScreen, type AgyScreen } from "@cairn/connector";
import type {
  AgentQuestionAnswerMessage,
  AgentStateMessage,
  ErrorMessage,
  QuestionAnswerAcceptedMessage,
  ServerMessage,
  SupportedAgentKind,
} from "@cairn/contract";
import type {
  DaemonAdmissionValidator,
  DaemonAdmissionVerdict,
} from "../daemon/index.ts";
import { commandMenuHighlights } from "../claude-command-menu.ts";
import { claudeFooterIndex } from "../claude-footer.ts";
import type { DaemonAgentStatus } from "../feed/types.ts";
import type { AuthorityCaller } from "../connector-uplink/machine-authority.ts";
import type { LeaseAuthorization, LeaseKey, LeaseRegistry } from "../lease/index.ts";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";

const ANSI_ESCAPE_CHARACTER = String.fromCharCode(27);
const ANSI_BELL_CHARACTER = String.fromCharCode(7);
const BACKSPACE_CHARACTER = String.fromCharCode(8);
const ANSI_SEQUENCE_PATTERN = new RegExp(
  `${ANSI_ESCAPE_CHARACTER}(?:\\][^${ANSI_BELL_CHARACTER}]*(?:${ANSI_BELL_CHARACTER}|${ANSI_ESCAPE_CHARACTER}\\\\)|\\[[0-?]*[ -/]*[@-~])`,
  "gu",
);
const ANSI_SGR_PATTERN = new RegExp(`${ANSI_ESCAPE_CHARACTER}\\[([0-9;]*)m`, "gu");
const ANSI_LEADING_SEQUENCE_PATTERN = new RegExp(
  `^(?:(?:${ANSI_ESCAPE_CHARACTER}\\[[0-?]*[ -/]*[@-~])|\\s)*`,
  "u",
);
const QUESTION_ACTION = "agent.question.answer";
const DEFAULT_ANSWER_LEDGER_CAPACITY = 256;

const ENTER_KEY = "Enter";

type InteractionKind = "question" | "approval";

export type Interaction = Readonly<{
  kind: InteractionKind;
  question: string;
  options: readonly string[];
  selectedOptionIndex?: number;
  needsOpen?: true;
}>;

export interface AgentStateReader {
  current(
    nodeId: string,
    agentId: string,
  ): {
    paneId: string;
    sessionId: string | undefined;
    status: DaemonAgentStatus;
    agentKind: SupportedAgentKind | undefined;
    /** The input state the feed last published; undefined when it published none. */
    inputState: AgentStateMessage["state"] | undefined;
  } | undefined;
}

export type AnswerAdmissionRefusal = Exclude<DaemonAdmissionVerdict, { readonly kind: "ok" }>;

export type AnswerWriteOutcome =
  | Readonly<{ kind: "written" }>
  | Readonly<{ kind: "delivery-unconfirmed"; message: string }>
  | Readonly<{ kind: "admission-refused"; verdict: AnswerAdmissionRefusal }>;

export type AnswerWriteRequest = Readonly<{
  nodeId: string;
  paneId: string;
  caller: AuthorityCaller;
  /**
   * Re-runs the lease and question checks inside the transport's pre-write callback. Checking
   * only before the call leaves the connection wait unguarded, so a lease transferred while the
   * socket connects would still let the old owner's frame reach the pane.
   */
  admission: DaemonAdmissionValidator;
}>;

export interface DaemonAnswerPort {
  readPane(nodeId: string, paneId: string, lines: number): Promise<string>;

  /** Key names are logical (Up, Down, Enter); the connector maps them. */
  sendKeys(request: AnswerWriteRequest, keys: readonly string[]): Promise<AnswerWriteOutcome>;

  sendText(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome>;

  submitPrompt(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome>;
}

type RenderedLine = Readonly<{
  raw: string;
  plain: string;
  normalized: string;
  hasLeadingStrongAnsiStyle: boolean;
  /** Whether the line's last visible character sits inside a truecolor run (syntax highlighting). */
  endsInsideHighlightedSpan: boolean;
}>;

type ParsedOption = Readonly<{
  selected: boolean;
  label: string;
  text: string;
  number: number | undefined;
  lineIndex: number;
  /** Where the number and the text after it start, so a row indented to the text is continuation. */
  numberColumn: number | undefined;
  textColumn: number | undefined;
}>;

/** Where a free-text answer is typed, and the draft the field already holds, if any. */
type FreeTextOption = Readonly<{
  optionIndex: number;
  draftText: string | undefined;
  /** Cells from the field's text column to the menu rule's end: how wide a draft row can grow. */
  fieldWidth: number | undefined;
  /** The field's first screen row and the column its text starts at. */
  lineIndex: number;
  textColumn: number | undefined;
}>;

/** Codex shows a queued question as a one-line footer, or opens it into its options with shift+left. */
type QueuedQuestionView = "collapsed" | "open";

type ParsedInteraction = Readonly<{
  interaction: Interaction;
  optionLabels: readonly string[];
  optionNumbers: readonly (number | undefined)[];
  subjectLines: readonly string[];
  countdownSeconds?: number | undefined;
  freeTextOption?: FreeTextOption | undefined;
  queuedView?: QueuedQuestionView | undefined;
  checkboxMenu?: boolean | undefined;
}>;

type InteractionMetadata = Readonly<{
  optionLabels: readonly string[];
  optionNumbers: readonly (number | undefined)[];
  subjectLines: readonly string[];
  countdownSeconds?: number | undefined;
  freeTextOption?: FreeTextOption | undefined;
  queuedView?: QueuedQuestionView | undefined;
  checkboxMenu?: boolean | undefined;
  /** Every screen row as read, styling and trailing whitespace removed. */
  screenRows: readonly string[];
}>;

const interactionMetadataByInteraction = new WeakMap<Interaction, InteractionMetadata>();

const WIDE_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

const ZERO_WIDTH_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
];

function isInRanges(
  codePoint: number,
  ranges: readonly (readonly [number, number])[],
): boolean {
  return ranges.some(([rangeStart, rangeEnd]) => codePoint >= rangeStart && codePoint <= rangeEnd);
}

/**
 * Terminal cells occupied by a rendered string. A soft-wrap guard compares
 * against the viewport width, which counts cells, while a JavaScript string
 * length counts UTF-16 units, so CJK and emoji rows measure short.
 */
function terminalCellWidth(value: string): number {
  let width = 0;
  for (const character of stripAnsi(value)) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || isInRanges(codePoint, ZERO_WIDTH_CODE_POINT_RANGES)) {
      continue;
    }
    width += isInRanges(codePoint, WIDE_CODE_POINT_RANGES) ? 2 : 1;
  }
  return width;
}

export function stripAnsi(value: string): string {
  return value.replace(ANSI_SEQUENCE_PATTERN, "").split(BACKSPACE_CHARACTER).join("");
}

function normalizeText(value: string): string {
  return stripAnsi(value).replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
}

function hasStrongSgrStyle(ansiPrefix: string): boolean {
  ANSI_SGR_PATTERN.lastIndex = 0;
  let bold = false;
  let reverse = false;
  for (const styleMatch of ansiPrefix.matchAll(ANSI_SGR_PATTERN)) {
    const styleParameter = styleMatch[1] ?? "";
    for (const styleCode of (styleParameter === "" ? "0" : styleParameter).split(";")) {
      const normalizedCode = styleCode === "" ? "0" : styleCode;
      if (normalizedCode === "0") {
        bold = false;
        reverse = false;
      } else if (normalizedCode === "1") {
        bold = true;
      } else if (normalizedCode === "22") {
        bold = false;
      } else if (normalizedCode === "7") {
        reverse = true;
      } else if (normalizedCode === "27") {
        reverse = false;
      }
    }
  }
  return bold || reverse;
}

function hasLeadingStrongAnsiStyle(rawLine: string): boolean {
  const leadingMatch = ANSI_LEADING_SEQUENCE_PATTERN.exec(rawLine);
  return leadingMatch === null ? false : hasStrongSgrStyle(leadingMatch[0]);
}

/**
 * Codex paints a code span with a truecolor foreground and leaves prose unpainted, so whether the
 * final character is inside such a run separates a sentence from a rendered code line. A plain-text
 * read carries no runs and reports false, keeping every unpainted screen a sentence.
 */
function endsInsideHighlightedSpan(rawLine: string): boolean {
  let highlighted = false;
  let lastVisibleWasHighlighted = false;
  let cursor = 0;
  ANSI_SGR_PATTERN.lastIndex = 0;
  for (const styleMatch of rawLine.matchAll(ANSI_SGR_PATTERN)) {
    const segment = rawLine.slice(cursor, styleMatch.index);
    if (segment.trim().length > 0) {
      lastVisibleWasHighlighted = highlighted;
    }
    const styleParameter = styleMatch[1] ?? "";
    if (/(?:^|;)38;2;/u.test(styleParameter)) {
      highlighted = true;
    } else if (/(?:^|;)(?:0|39)(?:;|$)/u.test(styleParameter) || styleParameter === "") {
      highlighted = false;
    }
    cursor = styleMatch.index + styleMatch[0].length;
  }
  return rawLine.slice(cursor).trim().length > 0 ? highlighted : lastVisibleWasHighlighted;
}

function renderedLines(paneText: string): readonly RenderedLine[] {
  return paneText.replace(/\r\n?/gu, "\n").split("\n").map((rawLine) => {
    const plain = stripAnsi(rawLine);
    return {
      raw: rawLine,
      plain,
      normalized: normalizeText(plain),
      hasLeadingStrongAnsiStyle: hasLeadingStrongAnsiStyle(rawLine),
      endsInsideHighlightedSpan: endsInsideHighlightedSpan(rawLine),
    };
  });
}

function stripBorderDecorations(value: string): string {
  return value
    .trim()
    .replace(/^[│┃║|]\s*/u, "")
    .replace(/\s*[│┃║|]$/u, "")
    .trim();
}

function hasQuestionBorder(value: string): boolean {
  return /^│\s+\S/u.test(value.trim());
}

function questionTextFromLine(line: RenderedLine): string | undefined {
  const candidate = normalizeText(stripBorderDecorations(line.plain));
  if (candidate.length === 0) {
    return undefined;
  }
  if (candidate.startsWith("?")) {
    const questionText = candidate.replace(/^\?\s*/u, "").trim();
    return questionText.length > 0 ? questionText : undefined;
  }
  if (/[?？]$/u.test(candidate)) {
    return candidate;
  }
  return undefined;
}

function isRule(line: RenderedLine): boolean {
  return /^[─━═=+\-_|│┃║┌┐└┘├┤┏┓┗┛╭╮╰╯┼╔╗╚╝╠╣╦╩╬╒╕╘╛╞╡╤╧╪]+$/u.test(line.normalized);
}

function isFlatHorizontalRule(line: RenderedLine): boolean {
  return /^[─━═=+-]{8,}$/u.test(line.normalized);
}

/** The tab row of a multi-question menu, or the lone header chip a single-question menu draws in its place. */
function isClaudeMenuTabRow(line: RenderedLine): boolean {
  return /☐.*✔\s*Submit/u.test(line.normalized) || /^☐ [^☐✔]+$/u.test(line.normalized);
}

function isLeftBorderedQuestionRow(line: RenderedLine | undefined): boolean {
  if (line === undefined) {
    return false;
  }
  const candidate = line.plain.trim();
  return /^│\s+\S/u.test(candidate) && !/│\s*$/u.test(candidate);
}

function isOptionFooter(line: RenderedLine): boolean {
  const normalizedLine = line.normalized.toLowerCase();
  const hasNavigationAction = /\b(?:cancel|select|navigate|amend|submit|confirm|continue|choose|exit|return)\b/u.test(
    normalizedLine,
  );
  const hasNavigationKey = /(?:\b(?:esc|escape|enter|return|space|tab|up|down|left|right|arrow|ctrl(?:\+\w+)?)\b|↑|↓|←|→)/u.test(
    normalizedLine,
  );
  return (hasNavigationAction && hasNavigationKey)
    || /\b(?:press|hit|use)\s+(?:any key|enter|return|escape|esc|tab)\b/iu.test(normalizedLine);
}

function isTipLine(line: RenderedLine): boolean {
  return /^(?:tip|hint)\s*:/iu.test(line.normalized);
}

function isCheckboxHeader(line: RenderedLine): boolean {
  return /^[☐☑]\s+\S/u.test(line.normalized);
}

function isScrollIndicator(line: RenderedLine): boolean {
  return /^[↑↓](?:\s*\d+[.)]?)?$/u.test(line.normalized);
}

function isTextInputAffordance(line: RenderedLine): boolean {
  const candidate = stripBorderDecorations(line.normalized);
  if (candidate.length === 0) {
    return false;
  }
  return /^(?:[>❯▌█▏](?:\s*(?:[_…▌█▏])?)?|(?:input|text|response|answer)\s*(?:box)?\s*[:>]\s*[_…]?|(?:type|enter|write)\s+(?:your\s+)?(?:answer|response|text|something)(?:\s+here)?[.:…]?)$/iu.test(
    candidate,
  );
}

function isStructuralLine(line: RenderedLine): boolean {
  return line.normalized.length === 0
    || isRule(line)
    || isOptionFooter(line)
    || isTipLine(line)
    || isCheckboxHeader(line)
    || isScrollIndicator(line);
}

function subjectLineForIdentity(line: RenderedLine): string | undefined {
  let candidate = line.plain;
  candidate = candidate.replace(/^[ \t]*(?:[❯›▸>])[ \t]?/u, "");
  const hasLeadingBoxBorder = /^[ \t]*[│┃║|]/u.test(candidate);
  candidate = hasLeadingBoxBorder ? stripBorderDecorations(candidate) : candidate.trim();
  return candidate.length === 0 ? undefined : candidate;
}

type InteractionBoundary = Readonly<{
  startIndex: number;
  visibleWidth: number;
}>;

function findInteractionBoundary(
  lines: readonly RenderedLine[],
  questionLineIndex: number,
): InteractionBoundary | undefined {
  for (let lineIndex = questionLineIndex - 1; lineIndex >= 0; lineIndex -= 1) {
    const line = lines[lineIndex];
    if (line === undefined || !isRule(line)) {
      continue;
    }
    return {
      startIndex: lineIndex,
      visibleWidth: terminalCellWidth(line.plain),
    };
  }
  return undefined;
}

function isSubjectChrome(line: RenderedLine): boolean {
  return line.normalized.length === 0 || isRule(line);
}

/** Claude frames a command preview with unindented dashed rows exactly as wide as the dialog's rule. */
function isPreviewFrameRow(line: RenderedLine, frameWidth: number): boolean {
  const row = line.plain.trimEnd();
  return /^╌+$/u.test(row) && terminalCellWidth(row) === frameWidth;
}

const CLAUDE_AUTO_DENY_NOTICE_PATTERN = /^(⚠ Claude Code will automatically deny this request in )(\d+):([0-5]\d)(?=,|$)/u;

type DialogSubject = Readonly<{
  lines: readonly string[];
  /** Seconds left on Claude's auto-deny notice, which is kept out of the subject's text. */
  countdownSeconds: number | undefined;
}>;

/**
 * Only the two preview frame rows are chrome; any other dashed row is command text. The auto-deny
 * notice is read only below the preview, so the same words inside a command stay in the subject.
 */
function subjectLinesForIdentity(
  lines: readonly RenderedLine[],
  boundary: InteractionBoundary,
  questionLineIndex: number,
): DialogSubject | undefined {
  const frameIndexes: number[] = [];
  for (let lineIndex = boundary.startIndex + 1; lineIndex < questionLineIndex; lineIndex += 1) {
    const line = lines[lineIndex];
    if (line !== undefined && isPreviewFrameRow(line, boundary.visibleWidth)) {
      frameIndexes.push(lineIndex);
    }
  }
  if (frameIndexes.length !== 0 && frameIndexes.length !== 2) {
    return undefined;
  }
  const previewEndIndex = frameIndexes[1];
  const subjectLines: string[] = [];
  let countdownSeconds: number | undefined;
  for (let lineIndex = boundary.startIndex; lineIndex < questionLineIndex; lineIndex += 1) {
    const line = lines[lineIndex];
    if (line === undefined || isSubjectChrome(line) || frameIndexes.includes(lineIndex)) {
      continue;
    }
    if (terminalCellWidth(line.plain) >= boundary.visibleWidth) {
      return undefined;
    }
    const subjectLine = subjectLineForIdentity(line);
    if (subjectLine === undefined) {
      continue;
    }
    const notice = previewEndIndex !== undefined && lineIndex > previewEndIndex && countdownSeconds === undefined
      ? CLAUDE_AUTO_DENY_NOTICE_PATTERN.exec(line.normalized)
      : null;
    if (notice === null) {
      subjectLines.push(subjectLine);
      continue;
    }
    countdownSeconds = Number(notice[2]) * 60 + Number(notice[3]);
    subjectLines.push(`${notice[1] ?? ""}<countdown>${line.normalized.slice(notice[0].length)}`);
  }
  return { lines: subjectLines, countdownSeconds };
}

const OPTION_MARKER_PATTERN = /^(?:[❯›▸>]\s*)?(?:[↑↓]\s+)?\d+[.)]\s+\S/u;

function parseOptionLine(line: RenderedLine, lineIndex: number): ParsedOption | undefined {
  let candidate = stripBorderDecorations(line.normalized);
  const hasNumberedMarker = OPTION_MARKER_PATTERN.test(candidate);
  if (
    candidate.length === 0
    || (!hasNumberedMarker && (isOptionFooter(line) || isTipLine(line)))
    || isRule(line)
    || isCheckboxHeader(line)
  ) {
    return undefined;
  }

  let selected = line.hasLeadingStrongAnsiStyle;
  let hasMarker = line.hasLeadingStrongAnsiStyle;
  let optionNumber: number | undefined;

  const cursorMatch = /^(?:[❯›▸>])\s*(.*)$/u.exec(candidate);
  if (cursorMatch !== null) {
    candidate = (cursorMatch[1] ?? "").trim();
    selected = true;
    hasMarker = true;
  }

  const scrollNumberMatch = /^[↑↓]\s+(\d+[.)]\s+.+)$/u.exec(candidate);
  if (scrollNumberMatch !== null) {
    candidate = (scrollNumberMatch[1] ?? "").trim();
  }

  const numberedMatch = /^(\d+)[.)]\s+(.+)$/u.exec(candidate);
  if (numberedMatch !== null) {
    optionNumber = Number(numberedMatch[1]);
    candidate = (numberedMatch[2] ?? "").trim();
    hasMarker = true;
  }

  if (!hasMarker || candidate.length === 0) {
    return undefined;
  }
  const normalizedOptionLabel = normalizeText(candidate);
  // Claude draws one space after the number, so any further spaces belong to the row's text.
  const numberMarker = optionNumber === undefined ? null : /\d+[.)]\s/u.exec(line.plain);
  const textColumn = numberMarker === null ? undefined : numberMarker.index + numberMarker[0].length;
  return {
    selected,
    label: normalizedOptionLabel,
    text: normalizedOptionLabel,
    number: optionNumber,
    lineIndex,
    numberColumn: numberMarker?.index,
    textColumn,
  };
}

/** A numbered row starting at the text column of the option above is its text, such as a typed draft. */
function isDeeperNumberedRow(option: ParsedOption, previousOption: ParsedOption | undefined): boolean {
  return option.numberColumn !== undefined
    && previousOption?.textColumn !== undefined
    && option.numberColumn >= previousOption.textColumn;
}

function withContinuation(option: ParsedOption, line: RenderedLine): ParsedOption {
  return { ...option, text: normalizeText(`${option.text} ${line.normalized}`) };
}

const CLAUDE_FREE_TEXT_LABEL = "Type something.";
const CLAUDE_CHAT_OPTION_LABEL = "Chat about this";

function hasTextEditFooter(lines: readonly RenderedLine[]): boolean {
  return lines.some((line) => isOptionFooter(line) && /\bctrl\+g to edit\b/iu.test(line.normalized));
}

/**
 * Claude's free-text row is the last numbered row above the rule that precedes "Chat about this".
 * Typing replaces its "Type something." label, so a row in that place with other text counts only
 * while the cursor is on it and the footer offers the editor; anything else is not the field.
 */
function findClaudeFreeTextOption(
  lines: readonly RenderedLine[],
  parsedOptions: readonly ParsedOption[],
): FreeTextOption | undefined {
  const chatIndex = parsedOptions.length - 1;
  const chatOption = parsedOptions[chatIndex];
  const fieldOption = parsedOptions[chatIndex - 1];
  const rule = fieldOption === undefined || chatOption === undefined
    ? undefined
    : lines.slice(fieldOption.lineIndex + 1, chatOption.lineIndex).find(isFlatHorizontalRule);
  if (
    chatOption?.label !== CLAUDE_CHAT_OPTION_LABEL
    || fieldOption?.number === undefined
    || chatOption.number !== fieldOption.number + 1
    || parsedOptions.filter((option) => option.label === CLAUDE_CHAT_OPTION_LABEL).length !== 1
    || rule === undefined
  ) {
    return undefined;
  }
  const fieldWidth = fieldOption.textColumn === undefined
    ? undefined
    : terminalCellWidth(rule.plain.trimEnd()) - fieldOption.textColumn;
  const field = {
    optionIndex: chatIndex - 1,
    fieldWidth,
    lineIndex: fieldOption.lineIndex,
    textColumn: fieldOption.textColumn,
  };
  if (fieldOption.label === CLAUDE_FREE_TEXT_LABEL && fieldOption.text === CLAUDE_FREE_TEXT_LABEL) {
    return { ...field, draftText: undefined };
  }
  return fieldOption.selected && hasTextEditFooter(lines)
    ? { ...field, draftText: fieldOption.text }
    : undefined;
}

/** A draft in the free-text row reads as the empty row, so typing never changes the question id. */
function withCanonicalFreeTextOption(
  parsedOptions: readonly ParsedOption[],
  freeTextOption: FreeTextOption | undefined,
): readonly ParsedOption[] {
  if (freeTextOption?.draftText === undefined) {
    return parsedOptions;
  }
  return parsedOptions.map((option, optionIndex) =>
    optionIndex === freeTextOption.optionIndex
      ? { ...option, label: CLAUDE_FREE_TEXT_LABEL, text: CLAUDE_FREE_TEXT_LABEL }
      : option);
}

interface ParsedQuestionOptions {
  readonly parsedOptions: ParsedOption[];
  readonly sawTextInputAffordance: boolean;
  readonly sawFooter: boolean;
  readonly checkboxMenu: boolean;
}

/** A row indented to an option's text belongs to that option, even when it reads like a footer. */
function isIndentedUnder(line: RenderedLine, option: ParsedOption | undefined): boolean {
  const textColumn = option?.textColumn;
  return textColumn !== undefined && textColumn > 0 && line.plain.slice(0, textColumn).trim().length === 0;
}

function hasCursorGlyph(line: RenderedLine): boolean {
  return /^[❯›▸>]/u.test(stripBorderDecorations(line.normalized));
}

function hasToggleFooter(lines: readonly RenderedLine[], startIndex: number): boolean {
  let endIndex = lines.length - 1;
  while (endIndex > startIndex && lines[endIndex]?.normalized.length === 0) {
    endIndex -= 1;
  }
  let firstIndex = endIndex;
  while (firstIndex > startIndex) {
    const line = lines[firstIndex];
    if (line === undefined || line.normalized.length === 0 || isRule(line) || parseOptionLine(line, 0) !== undefined) {
      firstIndex += 1;
      break;
    }
    firstIndex -= 1;
  }
  if (firstIndex === startIndex || firstIndex > endIndex) {
    return false;
  }
  const footerText = lines
    .slice(firstIndex, endIndex + 1)
    .map((line) => line.normalized)
    .join(" ");
  const footerLine: RenderedLine = {
    raw: footerText,
    plain: footerText,
    normalized: normalizeText(footerText),
    hasLeadingStrongAnsiStyle: false,
    endsInsideHighlightedSpan: false,
  };
  return isOptionFooter(footerLine) && /\bspace to toggle\b/iu.test(footerLine.normalized);
}

function isCheckboxSubmitRow(option: ParsedOption, previousOptions: readonly ParsedOption[]): boolean {
  return option.number === undefined
    && (option.label === "Submit" || option.label === "Next")
    && previousOptions.some((parsed) => parsed.number !== undefined);
}

function hasCheckboxSubmitRow(options: readonly ParsedOption[]): boolean {
  return options.some((option, index) => isCheckboxSubmitRow(option, options.slice(0, index)));
}

/** A deeper numbered row, or a cursorless unnumbered row indented under it outside a checkbox menu. */
function isOptionContinuationLine(
  line: RenderedLine,
  option: ParsedOption,
  previousOptions: readonly ParsedOption[],
  isToggleMenu = false,
): boolean {
  const previousOption = previousOptions.at(-1);
  return isDeeperNumberedRow(option, previousOption)
    || (
      option.number === undefined
      && !hasCursorGlyph(line)
      && !isToggleMenu
      && !isCheckboxSubmitRow(option, previousOptions)
      && isIndentedUnder(line, previousOption)
    );
}

function parseQuestionOptions(
  lines: readonly RenderedLine[],
  questionLineIndex: number,
): ParsedQuestionOptions {
  const parsedOptions: ParsedOption[] = [];
  const isToggleMenu = hasToggleFooter(lines, questionLineIndex);
  let sawTextInputAffordance = false;
  for (let lineIndex = questionLineIndex + 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (line === undefined) {
      continue;
    }
    if (isTextInputAffordance(line)) {
      sawTextInputAffordance = true;
      continue;
    }
    const parsedOption = parseOptionLine(line, lineIndex);
    if (parsedOption !== undefined && !isOptionContinuationLine(line, parsedOption, parsedOptions, isToggleMenu)) {
      const unselectedCheckboxAction = parsedOption.number === undefined
        && parsedOption.selected
        && !hasCursorGlyph(line)
        && (isToggleMenu || isCheckboxSubmitRow(parsedOption, parsedOptions));
      parsedOptions.push(unselectedCheckboxAction ? { ...parsedOption, selected: false } : parsedOption);
      continue;
    }
    if (parsedOption === undefined && isOptionFooter(line) && !isIndentedUnder(line, parsedOptions.at(-1))) {
      return {
        parsedOptions,
        sawTextInputAffordance,
        sawFooter: true,
        checkboxMenu: isToggleMenu || hasCheckboxSubmitRow(parsedOptions),
      };
    }
    if (isStructuralLine(line) || parsedOptions.length === 0) {
      continue;
    }
    const lastOptionIndex = parsedOptions.length - 1;
    const lastOption = parsedOptions[lastOptionIndex];
    if (lastOption !== undefined) {
      parsedOptions[lastOptionIndex] = withContinuation(lastOption, line);
    }
  }
  return {
    parsedOptions,
    sawTextInputAffordance,
    sawFooter: false,
    checkboxMenu: isToggleMenu || hasCheckboxSubmitRow(parsedOptions),
  };
}

type ClaudeBorderedQuestionBlock = Readonly<{
  ruleIndex: number;
  questionStartIndex: number;
  questionEndIndex: number;
  separatorIndex: number;
  question: string;
}>;

function findClaudeBorderedQuestionBlock(
  lines: readonly RenderedLine[],
): ClaudeBorderedQuestionBlock | undefined {
  for (let ruleIndex = lines.length - 1; ruleIndex >= 0; ruleIndex -= 1) {
    const rule = lines[ruleIndex];
    if (rule === undefined || !isFlatHorizontalRule(rule)) {
      continue;
    }
    let questionStartIndex = ruleIndex + 1;
    while (questionStartIndex < lines.length) {
      const line = lines[questionStartIndex];
      if (line === undefined) {
        questionStartIndex += 1;
        continue;
      }
      if (line.normalized.length === 0 || isClaudeMenuTabRow(line)) {
        questionStartIndex += 1;
        continue;
      }
      break;
    }
    if (!isLeftBorderedQuestionRow(lines[questionStartIndex])) {
      continue;
    }
    let questionEndIndex = questionStartIndex;
    while (isLeftBorderedQuestionRow(lines[questionEndIndex])) {
      questionEndIndex += 1;
    }
    const separator = lines[questionEndIndex];
    if (separator === undefined || separator.normalized.length !== 0) {
      continue;
    }
    const question = normalizeText(
      lines
        .slice(questionStartIndex, questionEndIndex)
        .map((line) => stripBorderDecorations(line.plain))
        .join(" "),
    );
    if (question.length === 0 || !/[?？]/u.test(question)) {
      continue;
    }
    return {
      ruleIndex,
      questionStartIndex,
      questionEndIndex: questionEndIndex - 1,
      separatorIndex: questionEndIndex,
      question,
    };
  }
  return undefined;
}

function parseClaudeBorderedMenuOptions(
  lines: readonly RenderedLine[],
  separatorIndex: number,
): ParsedOption[] | undefined {
  const parsedOptions: ParsedOption[] = [];
  const isToggleMenu = hasToggleFooter(lines, separatorIndex);
  for (let lineIndex = separatorIndex + 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (line === undefined) {
      continue;
    }
    if (isOptionFooter(line)) {
      const hasOnlyBlankRowsAfterFooter = lines
        .slice(lineIndex + 1)
        .every((trailingLine) => trailingLine?.normalized.length === 0);
      return parsedOptions.length === 0 || !hasOnlyBlankRowsAfterFooter ? undefined : parsedOptions;
    }
    const parsedOption = parseOptionLine(line, lineIndex);
    if (parsedOption !== undefined && !isOptionContinuationLine(line, parsedOption, parsedOptions, isToggleMenu)) {
      if (parsedOption.number === undefined) {
        return undefined;
      }
      parsedOptions.push(parsedOption);
      continue;
    }
    if (isStructuralLine(line)) {
      continue;
    }
    if (parsedOptions.length === 0) {
      return undefined;
    }
    const lastOptionIndex = parsedOptions.length - 1;
    const lastOption = parsedOptions[lastOptionIndex];
    if (lastOption !== undefined) {
      parsedOptions[lastOptionIndex] = withContinuation(lastOption, line);
    }
  }
  return undefined;
}

function parseClaudeBorderedMenu(
  lines: readonly RenderedLine[],
  block: ClaudeBorderedQuestionBlock,
): ParsedInteraction | undefined {
  const boundary: InteractionBoundary = {
    startIndex: block.ruleIndex,
    visibleWidth: terminalCellWidth(lines[block.ruleIndex]?.plain ?? ""),
  };
  const subject = subjectLinesForIdentity(lines, boundary, block.questionStartIndex);
  if (subject === undefined) {
    return undefined;
  }
  const rawOptions = parseClaudeBorderedMenuOptions(lines, block.separatorIndex);
  if (rawOptions === undefined) {
    return undefined;
  }
  const freeTextOption = findClaudeFreeTextOption(lines, rawOptions);
  const parsedOptions = withCanonicalFreeTextOption(rawOptions, freeTextOption);
  let selectedOptionIndex: number | undefined;
  for (const [optionIndex, parsedOption] of parsedOptions.entries()) {
    if (parsedOption.selected) {
      selectedOptionIndex = optionIndex;
    }
  }
  const interaction: Interaction = {
    kind: classifyInteraction(block.question, parsedOptions.map((option) => option.text)),
    question: block.question,
    options: parsedOptions.map((option) => option.text),
    ...(selectedOptionIndex === undefined ? {} : { selectedOptionIndex }),
  };
  if (interaction.kind === "approval" && subject.lines.length === 0) {
    return undefined;
  }
  return {
    interaction,
    optionLabels: parsedOptions.map((option) => option.label),
    optionNumbers: parsedOptions.map((option) => option.number),
    subjectLines: subject.lines,
    countdownSeconds: subject.countdownSeconds,
    freeTextOption,
    checkboxMenu: hasToggleFooter(lines, block.separatorIndex),
  };
}

function parseQuestionBlock(
  lines: readonly RenderedLine[],
  questionStartIndex: number,
  question: string,
  boundary: InteractionBoundary,
  questionEndIndex = questionStartIndex,
): ParsedInteraction | undefined {
  const subject = subjectLinesForIdentity(lines, boundary, questionStartIndex);
  if (subject === undefined) {
    return undefined;
  }
  const { parsedOptions: rawOptions, sawTextInputAffordance, sawFooter, checkboxMenu } = parseQuestionOptions(
    lines,
    questionEndIndex,
  );
  const freeTextOption = findClaudeFreeTextOption(lines, rawOptions);
  const parsedOptions = withCanonicalFreeTextOption(rawOptions, freeTextOption);

  if (parsedOptions.length === 0) {
    if (!sawTextInputAffordance) {
      return undefined;
    }
    const interaction: Interaction = {
      kind: classifyInteraction(question, []),
      question: normalizeText(question),
      options: [],
    };
    return {
      interaction,
      optionLabels: [],
      optionNumbers: [],
      subjectLines: subject.lines,
      countdownSeconds: subject.countdownSeconds,
    };
  }

  let selectedOptionIndex: number | undefined;
  for (const [optionIndex, parsedOption] of parsedOptions.entries()) {
    if (parsedOption.selected) {
      selectedOptionIndex = optionIndex;
    }
  }
  const interaction: Interaction = {
    kind: classifyInteraction(question, parsedOptions.map((parsedOption) => parsedOption.text)),
    question: normalizeText(question),
    options: parsedOptions.map((parsedOption) => parsedOption.text),
    ...(selectedOptionIndex === undefined ? {} : { selectedOptionIndex }),
  };
  // A menu cut off before its footer may be missing options, so it cannot be approved.
  if (interaction.kind === "approval" && (subject.lines.length === 0 || !sawFooter)) {
    return undefined;
  }
  return {
    interaction,
    optionLabels: parsedOptions.map((parsedOption) => parsedOption.label),
    optionNumbers: parsedOptions.map((parsedOption) => parsedOption.number),
    subjectLines: subject.lines,
    countdownSeconds: subject.countdownSeconds,
    freeTextOption,
    checkboxMenu,
  };
}

function classifyInteraction(question: string, options: readonly string[]): InteractionKind {
  const normalizedQuestion = normalizeText(question).toLowerCase();
  if (/^do you want to proceed\?$/iu.test(normalizedQuestion)) {
    return "approval";
  }
  const hasApprovalLanguage = /\b(?:allow|approve|approval|command|execute|permission|proceed|run|tool)\b/u.test(
    normalizedQuestion,
  );
  const hasApprovalChoice = options.some((option) =>
    /^(?:allow|cancel|deny|no|reject|run|yes)(?:\b|\s)/u.test(normalizeText(option).toLowerCase()),
  );
  return hasApprovalLanguage && hasApprovalChoice ? "approval" : "question";
}

// Codex paints no rule above an interaction, so findInteractionBoundary never reaches one. Read
// these frames from the composer up instead.
const CODEX_ASSISTANT_LINE_PATTERN = /^\u2022\s+(.+)$/u;
// The clock follows the host's 12- or 24-hour preference.
const CODEX_TURN_FOOTER_PATTERN = new RegExp(
  String.raw`^(?:done|(?<worked>Worked for ${CODEX_ELAPSED_SOURCE}) •) (?:\d{1,2}:\d{2} (?:AM|PM)|\d{2}:\d{2})$`,
  "u",
);
const CODEX_SIDE_TIP_PATTERN = /^└ Tip: Use \/side to start a side conversation in a temporary fork without polluting the main thread\.$/u;
const CODEX_NOTICE_PATTERN = /^\u26a0/u;

type CodexComposer = Readonly<{ idle: boolean; transcriptEndIndex: number }>;

/**
 * The one reading of the Codex composer, shared by the empty-prompt check and the question scan:
 * the last prompt-glyph row in the visible tail, idle only as a bold glyph before a dim
 * suggestion, and the last transcript row above it, past the upper rule of a ruled frame.
 */
function classifyCodexComposer(rawRows: readonly string[]): CodexComposer | undefined {
  const texts = rawRows.map((raw) => stripAnsi(raw).trim());
  const bottom = texts.findLastIndex((text) => text !== "");
  const prompt = lastCodexPromptRow(texts, bottom, CODEX_TAIL_ROWS);
  if (prompt === undefined) return undefined;
  const glyph = dimSuggestionGlyph(rawRows[prompt.index] ?? "", CODEX_PROMPT_GLYPH);
  return { idle: glyph?.bold === true && !glyph.dim, transcriptEndIndex: prompt.hasUpperRule ? prompt.index - 2 : prompt.index - 1 };
}

function codexInteraction(
  question: string,
  parsedOptions: readonly ParsedOption[],
): ParsedInteraction | undefined {
  let selectedOptionIndex: number | undefined;
  for (const [optionIndex, parsedOption] of parsedOptions.entries()) {
    if (parsedOption.selected) {
      selectedOptionIndex = optionIndex;
    }
  }
  const interaction: Interaction = {
    kind: classifyInteraction(question, parsedOptions.map((parsedOption) => parsedOption.text)),
    question: normalizeText(question),
    options: parsedOptions.map((parsedOption) => parsedOption.text),
    ...(selectedOptionIndex === undefined ? {} : { selectedOptionIndex }),
  };
  // A Codex frame carries no subject rows, and a subjectless approval is refused, so an approval
  // screen never leaves this branch.
  if (interaction.kind === "approval") {
    return undefined;
  }
  return {
    interaction,
    optionLabels: parsedOptions.map((parsedOption) => parsedOption.label),
    optionNumbers: parsedOptions.map((parsedOption) => parsedOption.number),
    subjectLines: [],
  };
}

/** The numbered question widget: its own submit footer, option rows, then the question above them. */
function parseCodexWidget(lines: readonly RenderedLine[]): ParsedInteraction | undefined {
  for (let footerIndex = lines.length - 1; footerIndex >= 0; footerIndex -= 1) {
    if (!CODEX_WIDGET_SUBMIT_PATTERN.test(lines[footerIndex]?.normalized ?? "")) {
      continue;
    }
    for (let lineIndex = footerIndex - 1; lineIndex >= 0; lineIndex -= 1) {
      const line = lines[lineIndex];
      if (line === undefined || line.normalized.length === 0 || parseOptionLine(line, lineIndex) !== undefined) {
        continue;
      }
      const question = questionTextFromLine(line);
      return question === undefined
        ? undefined
        : codexInteraction(question, parseQuestionOptions(lines, lineIndex).parsedOptions);
    }
    return undefined;
  }
  return undefined;
}

/**
 * A prose question: the newest assistant paint above the idle composer, taken whole so a wrapped
 * question is judged on its last character rather than its first row.
 */
function parseCodexProse(lines: readonly RenderedLine[]): ParsedInteraction | undefined {
  const composer = classifyCodexComposer(lines.map((line) => line.raw));
  if (composer?.idle !== true) {
    return undefined;
  }
  const block = newestAssistantBlock(lines, composer.transcriptEndIndex);
  if (block === undefined) {
    return undefined;
  }
  // A question mark painted as code is a rendered code line; treating it as an operator prompt
  // would offer an unwanted answer box on an idle pane (CAI-1881).
  if (lines[block.endIndex]?.endsInsideHighlightedSpan === true) {
    return undefined;
  }
  if (lines.slice(block.topIndex, block.endIndex).some((line) => line.normalized.endsWith("?"))) {
    return undefined;
  }
  const blockText = normalizeText(
    lines.slice(block.topIndex, block.endIndex + 1).map((line) => line.normalized).join(" "),
  ).replace(CODEX_ASSISTANT_LINE_PATTERN, "$1");
  // A prose question is optionless by construction: reading downward from it would take the
  // composer line itself as a cursor-marked option.
  return blockText.endsWith("?") ? codexInteraction(blockText, []) : undefined;
}

/**
 * Walks up from the composer to the newest assistant paint, stepping over the turn footer and the
 * daemon notices that sit below it. Anything else in the way means the newest paint is not one.
 */
function newestAssistantBlock(
  lines: readonly RenderedLine[],
  fromIndex: number,
): Readonly<{ topIndex: number; endIndex: number }> | undefined {
  let lineIndex = fromIndex;
  // An idle composer alone does not prove the assistant's turn ended.
  let hasTurnFooter = false;
  let hasWorkedFooter = false;
  while (lineIndex >= 0) {
    if ((lines[lineIndex]?.normalized ?? "").length === 0) {
      lineIndex -= 1;
      continue;
    }
    let topIndex = lineIndex;
    while (topIndex > 0 && (lines[topIndex - 1]?.normalized ?? "").length > 0) {
      topIndex -= 1;
    }
    const blockHead = lines[topIndex]?.normalized ?? "";
    if (CODEX_ASSISTANT_LINE_PATTERN.test(blockHead)) {
      const endIndex = hasWorkedFooter && CODEX_SIDE_TIP_PATTERN.test(lines[lineIndex]?.normalized ?? "")
        ? lineIndex - 1
        : lineIndex;
      return hasTurnFooter ? { topIndex, endIndex } : undefined;
    }
    const footer = CODEX_TURN_FOOTER_PATTERN.exec(blockHead);
    // A second footer means the lower one closed a turn with no assistant paint.
    if (footer === null ? !CODEX_NOTICE_PATTERN.test(blockHead) : hasTurnFooter) {
      return undefined;
    }
    hasTurnFooter ||= footer !== null;
    hasWorkedFooter ||= footer?.groups?.["worked"] !== undefined;
    lineIndex = topIndex - 1;
  }
  return undefined;
}

// Approval identity keeps blank rows and indentation to detect changed commands, but excludes right-edge whitespace.
function parseCodexApproval(lines: readonly RenderedLine[]): ParsedInteraction | undefined {
  const footerIndex = lines.findLastIndex((line) => line.normalized.length > 0);
  if (lines[footerIndex]?.normalized !== CODEX_APPROVAL_FOOTER) {
    return undefined;
  }
  const headingIndexes = lines.flatMap((line, lineIndex) =>
    line.normalized === "Would you like to run the following command?" ? [lineIndex] : []
  );
  const headingIndex = headingIndexes[0];
  if (headingIndexes.length !== 1 || headingIndex === undefined) {
    return undefined;
  }
  const body = lines.slice(headingIndex + 1, footerIndex);
  const firstOptionIndex = body.findIndex((line, lineIndex) => parseOptionLine(line, lineIndex)?.number === 1);
  const subject = body.slice(0, firstOptionIndex);
  const commandIndex = subject.findIndex((line) => /^\$\s+\S/u.test(line.normalized));
  const firstSubjectLine = subject.find((line) => line.normalized.length > 0);
  if (firstOptionIndex < 0 || commandIndex < 0 || !/^Environment: \S/u.test(firstSubjectLine?.normalized ?? "")) {
    return undefined;
  }
  const options: ParsedOption[] = [];
  for (const [lineIndex, line] of body.slice(firstOptionIndex).filter((line) => line.normalized.length > 0).entries()) {
    const option = parseOptionLine(line, lineIndex);
    if (option !== undefined) {
      if (option.number !== options.length + 1) {
        return undefined;
      }
      options.push(option);
    } else {
      const previous = options.at(-1);
      if (previous === undefined || !isIndentedUnder(line, previous)) {
        return undefined;
      }
      options[options.length - 1] = withContinuation(previous, line);
    }
  }
  const selected = options.flatMap((option, optionIndex) => option.selected ? [optionIndex] : []);
  const selectedOptionIndex = selected[0];
  if (
    options.length !== 3
    || options[0]?.text !== "Yes, proceed (y)"
    || !/^Yes, and don't ask again for commands that start with `.+` \(p\)$/u.test(options[1]?.text ?? "")
    || options[2]?.text !== "No, and tell Codex what to do differently (esc)"
    || selected.length !== 1
    || selectedOptionIndex === undefined
  ) {
    return undefined;
  }
  const command = subject.slice(commandIndex).map((line) => line.plain.trimEnd()).join("\n").trim();
  return {
    interaction: {
      kind: "approval",
      question: `Would you like to run the following command?\n\n${command}`,
      options: options.map((option) => option.text),
      selectedOptionIndex,
    },
    optionLabels: options.map((option) => option.text),
    optionNumbers: options.map((option) => option.number),
    subjectLines: subject.map((line) => line.plain.trimEnd()),
  };
}

const CODEX_QUEUE_OTHER_LABEL = "Other";
const OPEN_QUEUED_QUESTION_KEY = "shift+left";

function queuedQuestion(
  view: QueuedQuestionView,
  question: string,
  optionTexts: readonly string[],
  selectedOptionIndex: number | undefined,
): ParsedInteraction {
  return {
    interaction: {
      kind: "question",
      question: normalizeText(question),
      options: optionTexts,
      ...(view === "collapsed" && question.length === 0 ? { needsOpen: true as const } : {}),
      ...(selectedOptionIndex === undefined ? {} : { selectedOptionIndex }),
    },
    optionLabels: optionTexts,
    optionNumbers: optionTexts.map((_, optionIndex) => optionIndex + 1),
    subjectLines: [],
    queuedView: view,
  };
}

/** The opened queued question shows its question rows, then numbered rows, ending with Codex's own "Other". */
function parseOpenQueuedQuestion(lines: readonly RenderedLine[]): ParsedInteraction | undefined {
  const footerIndex = lines.findLastIndex((line) => line.normalized.length > 0);
  const footer = lines[footerIndex]?.normalized ?? "";
  if (CODEX_QUEUE_SUBMIT_PATTERN.exec(footer)?.[0] !== footer) {
    return undefined;
  }
  const headingIndex = lines.findLastIndex((line, lineIndex) =>
    lineIndex < footerIndex && CODEX_QUEUE_HEADING_PATTERN.test(line.normalized)
  );
  const body = lines.slice(headingIndex + 1, footerIndex);
  const firstOptionIndex = body.findIndex((line, lineIndex) => parseOptionLine(line, lineIndex)?.number === 1);
  if (headingIndex < 0 || firstOptionIndex < 0) {
    return undefined;
  }
  const question = normalizeText(body.slice(0, firstOptionIndex).map((line) => line.normalized).join(" "));
  const options: ParsedOption[] = [];
  for (const [lineIndex, line] of body.slice(firstOptionIndex).filter((row) => row.normalized.length > 0).entries()) {
    const option = parseOptionLine(line, lineIndex);
    const previous = options.at(-1);
    if (option !== undefined) {
      if (option.number !== options.length + 1) {
        return undefined;
      }
      options.push(option);
    } else if (previous !== undefined && isIndentedUnder(line, previous)) {
      options[options.length - 1] = withContinuation(previous, line);
    } else {
      return undefined;
    }
  }
  const answerable = options.at(-1)?.text === CODEX_QUEUE_OTHER_LABEL ? options.slice(0, -1) : options;
  const selected = options.flatMap((option, optionIndex) => option.selected ? [optionIndex] : []);
  if (question.length === 0 || answerable.length === 0 || selected.length > 1) {
    return undefined;
  }
  return queuedQuestion("open", question, answerable.map((option) => option.text), selected[0]);
}


function collapsedQuestionFromPair(
  questionRows: readonly RenderedLine[],
  optionRows: readonly RenderedLine[],
): ParsedInteraction | undefined {
  const optionTexts: string[] = [];
  for (const row of optionRows) {
    const bullet = /^ {2,}\u2022 (\S.*)$/u.exec(row.plain);
    if (bullet !== null) {
      optionTexts.push(normalizeText(bullet[1] ?? ""));
    } else if (/^ {4,}\S/u.test(row.plain) && optionTexts.length > 0) {
      optionTexts[optionTexts.length - 1] = normalizeText(`${optionTexts.at(-1) ?? ""} ${row.normalized}`);
    } else {
      return undefined;
    }
  }
  const [first, ...rest] = questionRows;
  if (
    optionTexts.length < 2
    || first === undefined
    || !/^\u2022 \S/u.test(first.plain)
    || !rest.every((row) => /^ {2}\S/u.test(row.plain) && !/^ *\u2022 /u.test(row.plain))
  ) {
    return undefined;
  }
  const question = [first, ...rest].map((row) => row.normalized).join(" ").replace(/^\u2022 /u, "");
  return queuedQuestion("collapsed", question, optionTexts, undefined);
}

/**
 * Only the pair directly above timed status rows can supply question text. Otherwise the footer
 * permits opening alone, since transcript rows elsewhere may describe an earlier question.
 */
function parseCollapsedQueuedQuestion(lines: readonly RenderedLine[]): ParsedInteraction | undefined {
  const headingIndex = lines.findLastIndex((line) => CODEX_QUEUE_HEADING_PATTERN.test(line.normalized));
  const footerRows = lines.slice(headingIndex + 1).filter((line) => line.normalized.length > 0);
  if (
    headingIndex < 0
    || !CODEX_QUEUE_COUNT_PATTERN.test(footerRows[0]?.normalized ?? "")
    || !CODEX_QUEUE_OPEN_HINT_PATTERN.test(footerRows[1]?.normalized ?? "")
  ) {
    return undefined;
  }
  const blocks: RenderedLine[][] = [];
  let previousBlank = true;
  for (const line of lines.slice(0, headingIndex)) {
    if (line.normalized.length === 0) {
      previousBlank = true;
    } else if (previousBlank) {
      blocks.push([line]);
      previousBlank = false;
    } else {
      blocks.at(-1)?.push(line);
    }
  }
  let optionsIndex = blocks.length - 1;
  while (optionsIndex >= 0 && CODEX_STATUS_PARAGRAPH_PATTERN.test(blocks[optionsIndex]?.[0]?.plain ?? "")) {
    optionsIndex -= 1;
  }
  if (optionsIndex === blocks.length - 1) {
    return undefined;
  }
  const questionRows = blocks[optionsIndex - 1] ?? [];
  const optionRows = blocks[optionsIndex] ?? [];
  const pair = collapsedQuestionFromPair(questionRows, optionRows);
  if (pair !== undefined) {
    return pair;
  }
  if (optionRows.some((row) => /^ {2,}\u2022 /u.test(row.plain))) {
    return undefined;
  }
  return queuedQuestion("collapsed", "", [], undefined);
}

function parseCodexInteraction(
  lines: readonly RenderedLine[],
): ParsedInteraction | undefined {
  return parseCodexApproval(lines)
    ?? parseOpenQueuedQuestion(lines)
    ?? parseCollapsedQueuedQuestion(lines)
    ?? parseCodexWidget(lines)
    ?? parseCodexProse(lines);
}

/** Claude Code's own dialogs under these titles need no question mark to be a question. */
const CLAUDE_DIALOG_TITLES: ReadonlySet<string> = new Set(["Background work is running", "Exiting worktree session"]);
const CLAUDE_TRUST_TITLE = "Trust this folder?";
const CLAUDE_TRUST_OPTIONS: ReadonlySet<string> = new Set(["No, exit", "Yes, I trust this folder"]);
const CLAUDE_CONFIRM_FOOTER_PATTERN = /^enter to confirm · esc to cancel$/iu;
const CLAUDE_SELECT_FOOTER_PATTERN = /^enter to select ·/iu;
// An exit dialog indents its rows four spaces where the cursor is not.
const CLAUDE_FIRST_OPTION_PATTERN = /^ {0,4}(?:❯ *)?1\. /u;

type ClaudeDialog = Readonly<{
  kind: "menu" | "titled" | "trust";
  ruleIndex: number;
  questionStartIndex: number;
  questionEndIndex: number;
  question: string;
}>;

/**
 * A dialog still open at the bottom of the screen, found by its frame rather than by its wording.
 * Anything printed below the footer means it is over.
 */
function findClaudeDialog(lines: readonly RenderedLine[]): ClaudeDialog | undefined {
  const lastIndex = lines.findLastIndex((line) => line.normalized.length > 0);
  const confirms = CLAUDE_CONFIRM_FOOTER_PATTERN.test(lines[lastIndex]?.normalized ?? "");
  // A narrow pane wraps the select footer, which still ends on its cancel key.
  const footerIndex = confirms ? lastIndex : lines.findLastIndex((line) => CLAUDE_SELECT_FOOTER_PATTERN.test(line.normalized));
  const footer = lines.slice(footerIndex, lastIndex + 1).map((line) => line.normalized).join(" ");
  if (footerIndex < 0 || (!confirms && !footer.endsWith("Esc to cancel"))) {
    return undefined;
  }
  for (let ruleIndex = footerIndex - 1; ruleIndex >= 0; ruleIndex -= 1) {
    const rule = lines[ruleIndex];
    if (rule === undefined || !isFlatHorizontalRule(rule)) {
      continue;
    }
    const headIndex = lines.findIndex((line, lineIndex) => lineIndex > ruleIndex && line.normalized.length > 0);
    const head = lines[headIndex];
    if (head === undefined) {
      continue;
    }
    const firstOptionIndex = lines.findLastIndex((line, lineIndex) =>
      lineIndex > headIndex && lineIndex < footerIndex && CLAUDE_FIRST_OPTION_PATTERN.test(line.plain));
    if (confirms) {
      // These dialogs draw one rule, so a rule below the title belongs to a newer part of the screen.
      if (head.normalized === CLAUDE_TRUST_TITLE) {
        return { kind: "trust", ruleIndex, questionStartIndex: headIndex, questionEndIndex: footerIndex, question: head.normalized };
      }
      return CLAUDE_DIALOG_TITLES.has(head.normalized) && firstOptionIndex >= 0
        ? { kind: "titled", ruleIndex, questionStartIndex: headIndex, questionEndIndex: firstOptionIndex - 1, question: head.normalized }
        : undefined;
    }
    if (isClaudeMenuTabRow(head)) {
      return claudeMenuDialog(lines, ruleIndex, headIndex, firstOptionIndex);
    }
  }
  return undefined;
}

function claudeMenuDialog(
  lines: readonly RenderedLine[],
  ruleIndex: number,
  headIndex: number,
  firstOptionIndex: number,
): ClaudeDialog | undefined {
  const questionRows = lines
    .slice(0, Math.max(0, firstOptionIndex))
    .flatMap((line, lineIndex) => lineIndex > headIndex && line.normalized.length > 0 ? [{ line, lineIndex }] : []);
  const first = questionRows[0];
  const last = questionRows.at(-1);
  return first === undefined || last === undefined ? undefined : {
    kind: "menu",
    ruleIndex,
    questionStartIndex: first.lineIndex,
    questionEndIndex: last.lineIndex,
    question: normalizeText(questionRows.map(({ line }) => stripBorderDecorations(line.plain)).join(" ")),
  };
}

/** The trust dialog draws no numbers; answers move the cursor, so its rows are numbered as drawn. */
function parseClaudeTrustDialog(lines: readonly RenderedLine[], dialog: ClaudeDialog): ParsedInteraction | undefined {
  const body = lines.slice(dialog.questionStartIndex + 1, dialog.questionEndIndex);
  while (body.at(-1)?.normalized === "") {
    body.pop();
  }
  const rows = body.slice(body.findLastIndex((line) => line.normalized === "") + 1).map((line) => line.normalized);
  const labels = rows.map((row) => row.replace(/^❯ /u, ""));
  const selected = rows.flatMap((row, optionIndex) => row.startsWith("❯ ") ? [optionIndex] : []);
  if (new Set(labels).size !== CLAUDE_TRUST_OPTIONS.size || !labels.every((label) => CLAUDE_TRUST_OPTIONS.has(label))
    || labels.length !== CLAUDE_TRUST_OPTIONS.size || selected.length !== 1) {
    return undefined;
  }
  return {
    interaction: { kind: "question", question: dialog.question, options: labels, selectedOptionIndex: selected[0]! },
    optionLabels: labels,
    optionNumbers: labels.map((_, optionIndex) => optionIndex + 1),
    subjectLines: [],
  };
}

function parseClaudeDialog(lines: readonly RenderedLine[], dialog: ClaudeDialog): ParsedInteraction | undefined {
  if (dialog.kind === "trust") {
    return parseClaudeTrustDialog(lines, dialog);
  }
  const boundary: InteractionBoundary = {
    startIndex: dialog.ruleIndex,
    visibleWidth: terminalCellWidth(lines[dialog.ruleIndex]?.plain ?? ""),
  };
  return parseQuestionBlock(lines, dialog.questionStartIndex, dialog.question, boundary, dialog.questionEndIndex);
}

/** A question in a left border goes on over the bordered rows below it. */
function withBorderedContinuation(
  lines: readonly RenderedLine[],
  lineIndex: number,
  question: string,
): Readonly<{ questionText: string; questionEndIndex: number }> {
  let questionEndIndex = lineIndex;
  let questionText = question;
  for (let continuationIndex = lineIndex + 1; continuationIndex < lines.length; continuationIndex += 1) {
    const continuationLine = lines[continuationIndex];
    if (continuationLine === undefined || !hasQuestionBorder(continuationLine.plain)) {
      break;
    }
    const continuation = normalizeText(stripBorderDecorations(continuationLine.plain));
    if (
      continuation.length === 0
      || parseOptionLine(continuationLine, continuationIndex) !== undefined
      || isOptionFooter(continuationLine)
    ) {
      break;
    }
    questionText = normalizeText(`${questionText} ${continuation}`);
    questionEndIndex = continuationIndex;
  }
  return { questionText, questionEndIndex };
}

function parseRuledInteraction(
  lines: readonly RenderedLine[],
): ParsedInteraction | undefined {
  const dialog = findClaudeDialog(lines);
  const borderedQuestionBlock = findClaudeBorderedQuestionBlock(lines);
  if (borderedQuestionBlock !== undefined && (dialog === undefined || borderedQuestionBlock.ruleIndex >= dialog.ruleIndex)) {
    return parseClaudeBorderedMenu(lines, borderedQuestionBlock);
  }
  // Inside a dialog only its own question rows may supply the text; a titled dialog's title always does.
  const scanStartIndex = dialog === undefined ? lines.length - 1 : dialog.kind === "menu" ? dialog.questionEndIndex : -1;
  const scanEndIndex = dialog?.questionStartIndex ?? 0;
  for (let lineIndex = scanStartIndex; lineIndex >= scanEndIndex; lineIndex -= 1) {
    const line = lines[lineIndex];
    if (line === undefined) {
      continue;
    }
    const question = questionTextFromLine(line);
    if (question === undefined) {
      continue;
    }
    const boundary = findInteractionBoundary(lines, lineIndex);
    // The trust dialog's title reads as a question even after the dialog has closed.
    if (boundary === undefined || (dialog === undefined && line.normalized === CLAUDE_TRUST_TITLE)) {
      return undefined;
    }
    const { questionText, questionEndIndex } = withBorderedContinuation(lines, lineIndex, question);
    return parseQuestionBlock(lines, lineIndex, questionText, boundary, questionEndIndex);
  }
  return dialog === undefined ? undefined : parseClaudeDialog(lines, dialog);
}

export function parseInteraction(
  paneText: string,
  agentKind?: SupportedAgentKind,
): Interaction | undefined {
  const lines = renderedLines(paneText);
  const parsedInteraction = parseRuledInteraction(lines)
    ?? (agentKind === "codex" ? parseCodexInteraction(lines) : undefined);
  if (parsedInteraction === undefined) {
    return undefined;
  }
  interactionMetadataByInteraction.set(parsedInteraction.interaction, {
    optionLabels: parsedInteraction.optionLabels,
    optionNumbers: parsedInteraction.optionNumbers,
    subjectLines: parsedInteraction.subjectLines,
    countdownSeconds: parsedInteraction.countdownSeconds,
    freeTextOption: parsedInteraction.freeTextOption,
    queuedView: parsedInteraction.queuedView,
    checkboxMenu: parsedInteraction.checkboxMenu,
    screenRows: lines.map((line) => line.plain.trimEnd()),
  });
  return parsedInteraction.interaction;
}

/** Whether a free-text answer has a field to fill on this screen. */
export function acceptsFreeText(interaction: Interaction): boolean {
  return interactionMetadataByInteraction.get(interaction)?.freeTextOption !== undefined;
}

type PromptRow = Readonly<{ raw: string; text: string }>;

/** Rows of the viewport with trailing blank rows dropped, so the bottom of the screen is index -1. */
function promptRows(paneText: string): readonly PromptRow[] {
  const rows = paneText.replace(/\r\n?/gu, "\n").split("\n").map((raw) => ({
    raw,
    text: stripAnsi(raw).trim(),
  }));
  while (rows.length > 0 && rows[rows.length - 1]?.text === "") {
    rows.pop();
  }
  return rows;
}

function submittedAnswerCount(
  paneText: string,
  agentKind: SupportedAgentKind,
  answer: string,
): number {
  const glyph = agentKind === "codex" ? CODEX_PROMPT_GLYPH : CHEVRON_PROMPT_GLYPH;
  const rows = promptRows(paneText);
  const composerIndex = recognizeEmptyPrompt(paneText, agentKind)
    ? rows.findLastIndex((row) => row.text.startsWith(glyph))
    : rows.length;
  const expected = normalizeText(answer);
  let count = 0;
  for (let rowIndex = 0; rowIndex < composerIndex; rowIndex += 1) {
    const row = rows[rowIndex];
    if (row === undefined || !row.text.startsWith(`${glyph} `)) {
      continue;
    }
    let candidate = normalizeText(row.text.slice(glyph.length));
    let continuationIndex = rowIndex + 1;
    while (candidate !== expected && expected.startsWith(`${candidate} `)
      && continuationIndex < composerIndex) {
      candidate = normalizeText(`${candidate} ${rows[continuationIndex]?.text ?? ""}`);
      continuationIndex += 1;
    }
    if (candidate === expected) {
      count += 1;
    }
  }
  return count;
}

const CLAUDE_LABELED_RULE_PATTERN = /^(─)\1{9,} ([^─]+) \1+$/u;
// ASCII plus the one-cell middle dot and effort circle glyphs keep border widths exact.
const CLAUDE_LABEL_CHARACTER_PATTERN = /^[\x20-\x7E·○-◓]*$/u;
const CLAUDE_RULE_RUN_PATTERN = /─{10,}/u;

const CHEVRON_PROMPT_GLYPH = "❯";

type ClaudeRuleBorder = Readonly<{ ruleCharacter: string; renderedWidth: number }>;

function parseClaudeRuleBorder(text: string, allowLabel: boolean): ClaudeRuleBorder | undefined {
  const plainMatch = PLAIN_RULE_PATTERN.exec(text);
  const labeledMatch = allowLabel ? CLAUDE_LABELED_RULE_PATTERN.exec(text) : null;
  const match = plainMatch ?? labeledMatch;
  const ruleCharacter = match?.[1];
  const label = labeledMatch?.[2];
  if (
    ruleCharacter === undefined
    || (label !== undefined && !CLAUDE_LABEL_CHARACTER_PATTERN.test(label))
  ) {
    return undefined;
  }
  return { ruleCharacter, renderedWidth: terminalCellWidth(text) };
}

function isClaudeSuggestionRow(rawRow: string): boolean {
  return claudeSuggestionGlyph(rawRow) !== undefined;
}

function isClaudeEmptyPromptRow(row: PromptRow | undefined): boolean {
  return row !== undefined && (row.text === CHEVRON_PROMPT_GLYPH || isClaudeSuggestionRow(row.raw));
}

function claudeFooterRow(rows: readonly PromptRow[]): number {
  return claudeFooterIndex(rows.map(({ raw }) => stripAnsi(raw)));
}

/**
 * A Claude Code statusline can span up to three rows; equal-width borders prove the box.
 */
function isClaudePrompt(rows: readonly PromptRow[], matches: (row: PromptRow | undefined) => boolean): boolean {
  const footerIndex = claudeFooterRow(rows);
  if (footerIndex < 0) {
    return false;
  }
  const firstLowerRuleIndex = Math.max(2, footerIndex - 4);
  for (let lowerRuleIndex = footerIndex - 1; lowerRuleIndex >= firstLowerRuleIndex; lowerRuleIndex -= 1) {
    const statusRows = rows.slice(lowerRuleIndex + 1, footerIndex);
    if (statusRows.some(({ text }) =>
      CLAUDE_RULE_RUN_PATTERN.test(text) || text.startsWith(CHEVRON_PROMPT_GLYPH))) {
      continue;
    }
    const lowerBorder = parseClaudeRuleBorder(rows[lowerRuleIndex]?.text ?? "", false);
    const upperBorder = parseClaudeRuleBorder(rows[lowerRuleIndex - 2]?.text ?? "", true);
    if (
      lowerBorder !== undefined
      && upperBorder !== undefined
      && upperBorder.ruleCharacter === lowerBorder.ruleCharacter
      && upperBorder.renderedWidth === lowerBorder.renderedWidth
      && matches(rows[lowerRuleIndex - 1])
    ) {
      return true;
    }
  }
  return false;
}

function isCodexEmptyPrompt(rows: readonly PromptRow[]): boolean {
  return classifyCodexComposer(rows.map((row) => row.raw))?.idle === true;
}

function geminiFrame(screen: string | AgyScreen) {
  const parsed = typeof screen === "string" ? parseAgyScreen(screen) : screen;
  return (parsed.kind === "empty" || parsed.kind === "draft")
    && parsed.bordersEqual && parsed.taskStrip.status !== "invalid" && parsed.footer.kind !== "missing" ? parsed : undefined;
}

export function geminiTaskStripShowing(screen: string | AgyScreen): boolean {
  const strip = geminiFrame(screen)?.taskStrip;
  return strip !== undefined && (strip.footerClipped || strip.status !== "none"
    || strip.hasStripRule || strip.rows.length > 0 || (strip.declaredCount ?? 0) > 0);
}

function geminiTurnEvidence(frame: NonNullable<ReturnType<typeof geminiFrame>>): boolean {
  return frame.activity.status === "clear" && (frame.footer.kind === "turn-cancel"
    || frame.footer.kind === "turn-queued" || frame.activity.hasSpinner || frame.activity.hasQueuedRow);
}

/** Reads task evidence from a valid agy composer during a break between turns. */
export function classifyGeminiTaskStrip(screen: string | AgyScreen): "running" | "passive" | "unclear" | undefined {
  const frame = geminiFrame(screen);
  if (frame === undefined || frame.activity.status !== "clear" || geminiTurnEvidence(frame)) return undefined;
  const status = frame.taskStrip.status;
  return status === "running" || status === "passive" || status === "unclear" ? status : undefined;
}

export function recognizeGeminiWorkingEmptyPrompt(screen: string | AgyScreen): boolean {
  const frame = geminiFrame(screen);
  return frame?.kind === "empty" && geminiTurnEvidence(frame);
}

export function recognizeGeminiIdleDraft(screen: string | AgyScreen): boolean {
  const frame = geminiFrame(screen);
  return frame?.kind === "draft" && frame.activity.status === "clear" && !geminiTurnEvidence(frame)
    && (frame.footer.kind === "idle" || frame.footer.kind === "model-only")
    && (frame.taskStrip.status === "none" || frame.taskStrip.status === "passive");
}

/** Whether the Gemini composer shows a running turn when Herdr may report it as resting. */
export function recognizeTurnInProgress(paneText: string, agentKind: SupportedAgentKind | undefined, parsed?: AgyScreen): boolean {
  if (agentKind !== "gemini") return false;
  const frame = geminiFrame(parsed ?? paneText);
  return frame !== undefined && geminiTurnEvidence(frame);
}

export function recognizeMuseWorkingEmptyPrompt(paneText: string): boolean {
  return readMusePrompt(promptRows(paneText).map(row => row.text)) === "working";
}

export function hasEmptyPromptRecognizer(agentKind: SupportedAgentKind | undefined): boolean {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "muse" || agentKind === "gemini";
}

/**
 * Whether the visible viewport proves this agent kind is at an empty input prompt (CAI-2040). Only
 * the captured layouts match; an unknown kind, a changed layout or a missing style is a no-match,
 * never a guess, so an idle agent whose prompt Cairn cannot recognize reads as unknown.
 */
export function recognizeEmptyPrompt(
  paneText: string,
  agentKind: SupportedAgentKind | undefined,
  parsed?: AgyScreen,
): boolean {
  if (agentKind === "gemini") {
    const frame = geminiFrame(parsed ?? paneText);
    return frame?.kind === "empty" && frame.footer.kind === "idle" && frame.activity.status === "clear"
      && !frame.activity.hasSpinner && !frame.activity.hasQueuedRow;
  }
  const rows = promptRows(paneText);
  if (agentKind === "claude") {
    return isClaudePrompt(rows, isClaudeEmptyPromptRow);
  }
  if (agentKind === "codex") {
    return isCodexEmptyPrompt(rows);
  }
  return agentKind === "muse" && readMusePrompt(rows.map(row => row.text)) === "empty";
}

function isClaudeDraftRow(row: PromptRow | undefined, draft: string): boolean {
  return row !== undefined && (row.text === `${CHEVRON_PROMPT_GLYPH} ${draft}`
    || row.text === `${CHEVRON_PROMPT_GLYPH}\u00a0${draft}`) && !isClaudeSuggestionRow(row.raw);
}

/** A typed slash command opens a menu under the box, where the mode footer stood. */
function isClaudeCommandMenuDraft(rows: readonly PromptRow[], draft: string): boolean {
  if (!draft.startsWith("/")) return false;
  const draftIndex = rows.findIndex((row, index) => isClaudeDraftRow(row, draft)
    && parseClaudeRuleBorder(rows[index + 1]?.text ?? "", false) !== undefined);
  const upperBorder = parseClaudeRuleBorder(rows[draftIndex - 1]?.text ?? "", true);
  const lowerBorder = parseClaudeRuleBorder(rows[draftIndex + 1]?.text ?? "", false);
  if (draftIndex < 0 || upperBorder === undefined || lowerBorder === undefined
    || upperBorder.ruleCharacter !== lowerBorder.ruleCharacter
    || upperBorder.renderedWidth !== lowerBorder.renderedWidth) {
    return false;
  }
  const menu = rows.slice(draftIndex + 2).map(({ raw }) => stripAnsi(raw));
  return !menu.some((plain) => CLAUDE_RULE_RUN_PATTERN.test(plain)) && commandMenuHighlights(menu, draft);
}

export function recognizeClaudeDraft(paneText: string, draft: string): boolean {
  const rows = promptRows(paneText);
  return isClaudePrompt(rows, row => isClaudeDraftRow(row, draft)) || isClaudeCommandMenuDraft(rows, draft);
}

export function recognizeGeminiDraft(paneText: string, draft: string): boolean {
  const frame = geminiFrame(paneText);
  if (frame?.kind !== "draft" || frame.draft.kind !== "plain" || frame.draft.rows.length !== 1
    || frame.draft.rows[0] !== draft || frame.activity.status !== "clear") return false;
  if (frame.footer.kind === "slash-menu") {
    return frame.footer.selectedRow.startsWith(`> ${draft}  `)
      && !frame.activity.hasSpinner && !frame.activity.hasQueuedRow && !frame.activity.hasTaskRow;
  }
  return !geminiTurnEvidence(frame) && !geminiTaskStripShowing(frame);
}

/**
 * The permission mode a Claude agent's own footer shows under a proven empty prompt (CAI-2354).
 * Every captured footer names its mode, so a recognized box is positive evidence either way;
 * undefined when the box is not proven, or for any other kind.
 */
export function promptPermissionMode(
  paneText: string,
  agentKind: SupportedAgentKind | undefined,
): "bypass" | "default" | undefined {
  if (agentKind !== "claude" || !recognizeEmptyPrompt(paneText, agentKind)) {
    return undefined;
  }
  const rows = promptRows(paneText);
  return rows[claudeFooterRow(rows)]?.text.startsWith("⏵⏵ bypass permissions on") === true ? "bypass" : "default";
}

/** Whether a Claude mode footer closes the screen: a Claude box is drawn, empty or not. */
export function claudeFooterShowing(paneText: string): boolean {
  return claudeFooterRow(promptRows(paneText)) >= 0;
}

export function questionIdentity(interaction: Interaction): string {
  const metadata = interactionMetadataByInteraction.get(interaction);
  const identityPayload = JSON.stringify({
    kind: interaction.kind,
    subject: metadata?.subjectLines ?? [],
    question: normalizeText(interaction.question),
    options: interaction.options.map((option, optionIndex) => ({
      label: normalizeText(metadata?.optionLabels[optionIndex] ?? option),
      text: normalizeText(option),
      number: metadata?.optionNumbers[optionIndex] ?? null,
    })),
  });
  return createHash("sha256").update(identityPayload, "utf8").digest("hex");
}

export type QuestionObservation = Readonly<{
  contentIdentity: string | undefined;
  occurrence: number;
  continuityGeneration: number;
  questionId: string | undefined;
  acceptsFreeText: boolean;
  needsOpen: boolean;
}>;

type IdentityRecord = Readonly<{
  contentIdentity: string | undefined;
  occurrence: number;
  continuityGeneration: number;
  isWaiting: boolean;
  acceptsFreeText: boolean;
  needsOpen: boolean;
  /** What the latest read showed, so a write can tell whether anything newer was seen since its read. */
  screen: string;
  /** Claude's auto-deny countdown on the waiting question, which only ever counts down. */
  countdownSeconds?: number | undefined;
  sequence: number;
}>;

/**
 * Everything a read showed, down to every row. Any change to the screen, even one more blank row,
 * marks a newer screen and fences out writes planned on the old one.
 */
function screenOf(interaction: Interaction | undefined): string {
  if (interaction === undefined) {
    return "";
  }
  return JSON.stringify([
    questionIdentity(interaction),
    interaction.selectedOptionIndex ?? null,
    interactionMetadataByInteraction.get(interaction)?.screenRows ?? null,
  ]);
}

/**
 * Whether the field's rows show exactly the typed text. A row may end early only at a typed
 * newline, which keeps the next row's indentation, or at a wrap, where one space disappears and
 * the row had reached the field's measured width. Every other space must be on screen, a blank row
 * is one more typed newline, and any row the answer did not type means no match.
 */
export function freeTextDraftMatches(
  draftRows: readonly string[],
  typedText: string,
  fieldWidth: number,
): boolean {
  if (draftRows.length === 0) {
    return false;
  }
  let position = 0;
  for (const [rowIndex, row] of draftRows.entries()) {
    if (rowIndex > 0) {
      const rest = typedText.slice(position);
      const lineBreak = /^[ \t]*\n/u.exec(rest);
      const wrapSpaces = /^ /u.exec(rest);
      if (lineBreak !== null) {
        position += lineBreak[0].length;
      } else if (wrapSpaces !== null && reachedFieldWidth(draftRows[rowIndex - 1] ?? "", row, fieldWidth)) {
        position += wrapSpaces[0].length;
      } else {
        return false;
      }
    }
    if (row.length === 0 && rowIndex > 0 && typedText[position - 1] === "\n") {
      continue;
    }
    if (row.length === 0 || !typedText.startsWith(row, position)) {
      return false;
    }
    position += row.length;
  }
  return typedText.slice(position).trim().length === 0;
}

/**
 * A wrapped row is one the next word did not fit on. Claude's rows in the captured wrap reached
 * within one cell of that, so a shorter row before a space means the space was really there.
 */
function reachedFieldWidth(row: string, nextRow: string, fieldWidth: number): boolean {
  const nextWord = nextRow.split(/\s/u)[0] ?? "";
  return terminalCellWidth(row) + 1 + terminalCellWidth(nextWord) >= fieldWidth - 1;
}

export class QuestionIdentityTracker {
  private readonly records = new Map<string, IdentityRecord>();
  private sessionEpoch: string;
  private nextContinuityGeneration = 0;
  private nextSequence = 0;

  public constructor(sessionEpoch = randomUUID()) {
    this.sessionEpoch = sessionEpoch;
  }

  public get sessionIdentity(): string {
    return this.sessionEpoch;
  }

  public beginSession(sessionEpoch = randomUUID()): void {
    if (sessionEpoch === this.sessionEpoch) {
      sessionEpoch = randomUUID();
    }
    this.sessionEpoch = sessionEpoch;
    for (const [recordKey, record] of this.records) {
      this.store(recordKey, { ...record, isWaiting: false });
    }
  }

  private allocateContinuityGeneration(): number {
    const continuityGeneration = this.nextContinuityGeneration;
    this.nextContinuityGeneration += 1;
    return continuityGeneration;
  }

  /** Any change to what a pane showed takes a new sequence number; an identical read keeps it. */
  private store(recordKey: string, record: Omit<IdentityRecord, "sequence">): void {
    const priorRecord = this.records.get(recordKey);
    const unchanged = priorRecord !== undefined
      && priorRecord.contentIdentity === record.contentIdentity
      && priorRecord.occurrence === record.occurrence
      && priorRecord.continuityGeneration === record.continuityGeneration
      && priorRecord.isWaiting === record.isWaiting
      && priorRecord.screen === record.screen
      && priorRecord.countdownSeconds === record.countdownSeconds;
    if (unchanged) {
      this.records.set(recordKey, { ...record, sequence: priorRecord.sequence });
      return;
    }
    this.nextSequence += 1;
    this.records.set(recordKey, { ...record, sequence: this.nextSequence });
  }

  public observe(
    nodeId: string,
    paneId: string,
    interaction: Interaction | undefined,
    status: DaemonAgentStatus = "blocked",
    agentKind?: SupportedAgentKind,
    issuedSequence?: number,
  ): string | undefined {
    const recordKey = `${nodeId}\u0000${paneId}`;
    const contentIdentity = interaction === undefined ? undefined : questionIdentity(interaction);
    const priorRecord = this.records.get(recordKey);
    if (!isWaitingStatus(status, agentKind)) {
      this.store(recordKey, {
        contentIdentity: priorRecord?.contentIdentity,
        occurrence: priorRecord?.occurrence ?? 0,
        continuityGeneration: priorRecord?.continuityGeneration ?? 0,
        isWaiting: false,
        acceptsFreeText: false,
        needsOpen: false,
        screen: screenOf(interaction),
      });
      return undefined;
    }
    if (contentIdentity === undefined) {
      // No question on screen leaves the id alone, but it is still a newer screen than the last.
      if (priorRecord !== undefined) {
        this.store(recordKey, { ...priorRecord, screen: screenOf(undefined) });
      }
      return undefined;
    }

    const continuityGeneration = priorRecord?.continuityGeneration ?? this.allocateContinuityGeneration();
    const countdownSeconds = interaction === undefined
      ? undefined
      : interactionMetadataByInteraction.get(interaction)?.countdownSeconds;
    // Claude denies the request when its countdown ends, so a countdown that went up is a new request,
    // unless this screen was read before the latest observation and is only older than it.
    const isOvertaken = issuedSequence !== undefined
      && priorRecord !== undefined
      && priorRecord.sequence !== issuedSequence;
    const countdownRestarted = !isOvertaken
      && countdownSeconds !== undefined
      && priorRecord?.countdownSeconds !== undefined
      && countdownSeconds > priorRecord.countdownSeconds;
    const occurrence = priorRecord === undefined || priorRecord.contentIdentity === undefined
      ? (priorRecord?.occurrence ?? 0)
      : !priorRecord.isWaiting || priorRecord.contentIdentity !== contentIdentity || countdownRestarted
        ? priorRecord.occurrence + 1
        : priorRecord.occurrence;
    this.store(recordKey, {
      contentIdentity,
      occurrence,
      continuityGeneration,
      isWaiting: true,
      acceptsFreeText: interaction !== undefined && acceptsFreeText(interaction),
      needsOpen: interaction?.needsOpen === true,
      screen: screenOf(interaction),
      countdownSeconds: isOvertaken ? priorRecord.countdownSeconds : countdownSeconds,
    });
    return formatQuestionId(contentIdentity, occurrence, continuityGeneration, this.sessionEpoch);
  }

  public observePane(
    nodeId: string,
    paneId: string,
    paneText: string,
    status: DaemonAgentStatus = "blocked",
    agentKind?: SupportedAgentKind,
    issuedSequence?: number,
  ): string | undefined {
    return this.observe(nodeId, paneId, parseInteraction(paneText, agentKind), status, agentKind, issuedSequence);
  }

  public loseContinuity(nodeId: string, paneId: string): void {
    const recordKey = `${nodeId}\u0000${paneId}`;
    const priorRecord = this.records.get(recordKey);
    if (priorRecord === undefined || !priorRecord.isWaiting) {
      return;
    }
    this.store(recordKey, {
      contentIdentity: priorRecord.contentIdentity,
      occurrence: priorRecord.occurrence,
      continuityGeneration: this.allocateContinuityGeneration(),
      isWaiting: false,
      acceptsFreeText: false,
      needsOpen: false,
      screen: priorRecord.screen,
    });
  }

  /** Whether the latest observation of this pane is a waiting question showing exactly this screen. */
  public latestScreenIs(nodeId: string, paneId: string, interaction: Interaction | undefined): boolean {
    const record = this.records.get(`${nodeId}\u0000${paneId}`);
    return interaction !== undefined && record?.isWaiting === true && record.screen === screenOf(interaction);
  }

  /** Advances whenever an observation of this pane shows something new; undefined before any. */
  public observationSequence(nodeId: string, paneId: string): number | undefined {
    return this.records.get(`${nodeId}\u0000${paneId}`)?.sequence;
  }

  public observation(nodeId: string, paneId: string): QuestionObservation | undefined {
    const record = this.records.get(`${nodeId}\u0000${paneId}`);
    if (record === undefined) {
      return undefined;
    }
    return {
      contentIdentity: record.contentIdentity,
      occurrence: record.occurrence,
      continuityGeneration: record.continuityGeneration,
      acceptsFreeText: record.isWaiting && record.acceptsFreeText,
      needsOpen: record.isWaiting && record.needsOpen,
      questionId: !record.isWaiting || record.contentIdentity === undefined
        ? undefined
        : formatQuestionId(
          record.contentIdentity,
          record.occurrence,
          record.continuityGeneration,
          this.sessionEpoch,
        ),
    };
  }
}

function formatQuestionId(
  contentIdentity: string,
  occurrence: number,
  continuityGeneration: number,
  sessionEpoch: string,
): string {
  return `${contentIdentity}.${sessionEpoch}.${String(continuityGeneration)}.${String(occurrence)}`;
}

function questionIdMatches(
  providedQuestionId: string,
  observation: QuestionObservation,
): boolean {
  if (observation.questionId === undefined || observation.contentIdentity === undefined) {
    return false;
  }
  return providedQuestionId === observation.questionId;
}

type AnswerLedgerEntry =
  | Readonly<{
      payloadHash: string;
      state: "pending";
      result: Promise<AnswerResult>;
    }>
  | Readonly<{
      payloadHash: string;
      state: "complete";
      result: AnswerResult;
    }>;

type AnswerResult = ErrorMessage | QuestionAnswerAcceptedMessage;

export type AnswerLedgerLookup =
  | Readonly<{ state: "missing" }>
  | Readonly<{ state: "conflict" }>
  | Readonly<{ state: "pending"; result: Promise<AnswerResult> }>
  | Readonly<{ state: "complete"; result: AnswerResult }>;

/** Error codes the answer path returns only before any answer text or Enter reaches the pane. */
const REFUSAL_BEFORE_ANSWER_CODES: ReadonlySet<ErrorMessage["code"]> = new Set([
  "question-stale",
  "validation-failed",
  "no-lease",
  "stale-owner",
]);

/** Such a refusal leaves nothing to deduplicate, and keeping it would block every later Send. */
function isRefusalBeforeAnswer(result: AnswerResult): boolean {
  return result.type === "error" && REFUSAL_BEFORE_ANSWER_CODES.has(result.code);
}

class AnswerLedgerCapacityError extends Error {
  public constructor() {
    super("Answer ledger capacity is full of pending entries");
    this.name = "AnswerLedgerCapacityError";
  }
}

export class AnswerLedger {
  private readonly entries = new Map<string, AnswerLedgerEntry>();
  private readonly maximumEntries: number;

  public constructor(maximumEntries: number) {
    this.maximumEntries = maximumEntries;
    if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1) {
      throw new RangeError("Answer ledger capacity must be a positive safe integer");
    }
  }

  public get size(): number {
    return this.entries.size;
  }

  public lookup(key: string, payloadHash: string): AnswerLedgerLookup {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return { state: "missing" };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (entry.payloadHash !== payloadHash) {
      return { state: "conflict" };
    }
    if (entry.state === "pending") {
      return { state: "pending", result: entry.result };
    }
    return { state: "complete", result: entry.result };
  }

  public reserve(key: string, payloadHash: string, result: Promise<AnswerResult>): void {
    if (this.entries.has(key)) {
      throw new Error("Answer ledger key is already reserved");
    }
    while (this.entries.size >= this.maximumEntries) {
      let completedKey: string | undefined;
      for (const [entryKey, entry] of this.entries) {
        if (entry.state === "complete") {
          completedKey = entryKey;
          break;
        }
      }
      if (completedKey === undefined) {
        throw new AnswerLedgerCapacityError();
      }
      this.entries.delete(completedKey);
    }
    const pendingEntry: AnswerLedgerEntry = { payloadHash, state: "pending", result };
    this.entries.set(key, pendingEntry);
    void result.then(
      (completedResult) => {
        const currentEntry = this.entries.get(key);
        if (currentEntry?.state !== "pending" || currentEntry.result !== result) {
          return;
        }
        if (isRefusalBeforeAnswer(completedResult)) {
          this.entries.delete(key);
          return;
        }
        this.entries.set(key, { payloadHash, state: "complete", result: completedResult });
      },
      () => {
        const currentEntry = this.entries.get(key);
        if (currentEntry?.state === "pending" && currentEntry.result === result) {
          this.entries.delete(key);
        }
      },
    );
  }
}

export type QuestionAnswerHandlerOptions = Readonly<{
  reader: AgentStateReader;
  leases: LeaseRegistry;
  port: DaemonAnswerPort;
  ledger?: AnswerLedger;
  ledgerCapacity?: number;
  readLines?: number;
  identityTracker?: QuestionIdentityTracker;
  confirmationTimeoutMs?: number;
  confirmationPollIntervalMs?: number;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

type AnswerAdmission = Readonly<{
  nodeId: string;
  agentId: string;
  paneId: string;
  sessionId: string;
  ownerId: string;
  epoch: number;
  current?: (() => boolean) | undefined;
}>;

type AdmittedAnswer = Readonly<{
  admission: AnswerAdmission;
  current: AgentState;
}>;

type AnswerConfirmationIdentity = QuestionObservation & Readonly<{ sessionIdentity: string }>;

type AnswerAdmissionOutcome =
  | Readonly<{ kind: "admitted"; target: AdmittedAnswer }>
  | Readonly<{ kind: "refused"; error: ErrorMessage }>;

/**
 * Codex ends a turn at "done" with its question still painted, so that harness status is a read
 * candidate. Claude Code's "done" means finished, and widening it for every harness
 * would put every settled pane back under the read schedule (CAI-1881).
 */
export function isWaitingStatus(
  status: DaemonAgentStatus,
  agentKind?: SupportedAgentKind,
): boolean {
  if (status === "blocked" || status === "idle") {
    return true;
  }
  return status === "done" && agentKind === "codex";
}

function errorMessage(
  requestId: string,
  code: ErrorMessage["code"],
  message: string,
  fieldPath?: string,
): ErrorMessage {
  return fieldPath === undefined
      ? { type: "error", requestId, code, message }
      : { type: "error", requestId, code, message, fieldPath };
}

function leaseVerdict(authorization: LeaseAuthorization): DaemonAdmissionVerdict {
  if (authorization.ok) {
    return { kind: "ok" };
  }
  if (authorization.reason === "no-lease") {
    return { kind: "no-lease" };
  }
  if (authorization.ownerId === undefined || authorization.epoch === undefined) {
    throw new Error("stale-owner authorization must include the current owner and epoch");
  }
  return { kind: "stale-owner", ownerId: authorization.ownerId, epoch: authorization.epoch };
}

function admissionError(
  requestId: string,
  admission: AnswerAdmission,
  verdict: AnswerAdmissionRefusal,
): ErrorMessage {
  if (verdict.kind === "no-lease") {
    return errorMessage(
      requestId,
      "no-lease",
      `Owner ${admission.ownerId} does not hold the lease for session ${admission.sessionId} on node ${admission.nodeId}`,
    );
  }
  if (verdict.kind === "stale-owner") {
    return errorMessage(
      requestId,
      "stale-owner",
      `Answer epoch ${String(admission.epoch)} is stale for session ${admission.sessionId} on node ${admission.nodeId}; current owner is ${verdict.ownerId} and current epoch is ${String(verdict.epoch)}`,
    );
  }
  return errorMessage(
    requestId,
    "question-stale",
    "The question changed before the answer was applied",
  );
}

function operationKey(message: AgentQuestionAnswerMessage, sessionIdentity: string): string {
  return [
    sessionIdentity,
    QUESTION_ACTION,
    message.nodeId,
    message.sessionId,
    message.agentId,
    message.questionId,
  ].join("\u0000");
}

function answerPayloadHash(message: AgentQuestionAnswerMessage): string {
  const payload = message.open === true ? `open\u0000${message.answer}`
    : message.freeText === true ? `free-text\u0000${message.answer}` : message.answer;
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function optionAnswerText(answer: string): string {
  const normalizedAnswer = normalizeText(answer);
  const numberedAnswer = /^(?:\d+)[.)]\s*(.*)$/u.exec(normalizedAnswer);
  return numberedAnswer === null ? normalizedAnswer : normalizeText(numberedAnswer[1] ?? "");
}

type OptionTarget = Readonly<{
  optionIndex: number;
}>;

/**
 * The delivery path repeats the lease and question checks both before calling the port and
 * inside the transport's pre-write callback, mapping a refusal to the wire error the requester
 * sees.
 */
type AnswerWriteFence = Readonly<{
  admission: DaemonAdmissionValidator;
  caller: AuthorityCaller;
  refusalFor(verdict: AnswerAdmissionRefusal): ErrorMessage;
}>;

function completeVisibleOptionNumbers(interaction: Interaction): readonly number[] | undefined {
  const metadata = interactionMetadataByInteraction.get(interaction);
  if (metadata === undefined || metadata.optionNumbers.length !== interaction.options.length) {
    return undefined;
  }
  const visibleNumbers: number[] = [];
  const seenNumbers = new Set<number>();
  for (const optionNumber of metadata.optionNumbers) {
    if (
      typeof optionNumber !== "number"
      || !Number.isSafeInteger(optionNumber)
      || optionNumber <= 0
      || seenNumbers.has(optionNumber)
    ) {
      return undefined;
    }
    seenNumbers.add(optionNumber);
    visibleNumbers.push(optionNumber);
  }
  return visibleNumbers;
}

function optionTargetForIndex(
  interaction: Interaction,
  optionIndex: number,
): OptionTarget | undefined {
  const visibleNumbers = completeVisibleOptionNumbers(interaction);
  if (visibleNumbers?.[optionIndex] === undefined) {
    return undefined;
  }
  return { optionIndex };
}

function findOptionTarget(interaction: Interaction, answer: string): OptionTarget | undefined {
  const normalizedAnswer = optionAnswerText(answer);
  const numericAnswer = /^(\d+)$/u.exec(normalizedAnswer);
  if (numericAnswer !== null) {
    const requestedNumber = Number(numericAnswer[1]);
    if (!Number.isSafeInteger(requestedNumber)) {
      return undefined;
    }
    const optionNumbers = completeVisibleOptionNumbers(interaction);
    if (optionNumbers === undefined) {
      return undefined;
    }
    const numberedIndex = optionNumbers.findIndex((optionNumber) => optionNumber === requestedNumber);
    if (numberedIndex !== -1) {
      return optionTargetForIndex(interaction, numberedIndex);
    }
    return undefined;
  }

  const loweredAnswer = normalizedAnswer.toLowerCase();
  const optionLabels = interactionMetadataByInteraction.get(interaction)?.optionLabels;
  const exactMatches: number[] = [];
  const prefixMatches: number[] = [];
  for (const [optionIndex, option] of interaction.options.entries()) {
    const normalizedOption = normalizeText(option);
    const normalizedLabel = normalizeText(optionLabels?.[optionIndex] ?? normalizedOption);
    const loweredOption = normalizedOption.toLowerCase();
    const loweredLabel = normalizedLabel.toLowerCase();
    if (loweredOption === loweredAnswer || loweredLabel === loweredAnswer) {
      exactMatches.push(optionIndex);
    } else if (loweredOption.startsWith(loweredAnswer) || loweredLabel.startsWith(loweredAnswer)) {
      prefixMatches.push(optionIndex);
    }
  }
  const matchedOptionIndex = exactMatches.length === 1
    ? exactMatches[0]
    : prefixMatches.length === 1
      ? prefixMatches[0]
      : undefined;
  return matchedOptionIndex === undefined
    ? undefined
    : optionTargetForIndex(interaction, matchedOptionIndex);
}

/**
 * Free text picks an option only when it is one line equal to exactly one option's label or text,
 * compared as the option path compares them (case and runs of whitespace ignored). Numbers,
 * prefixes and the field's own label are typed, since the operator chose to write them.
 */
function optionNamedExactly(interaction: Interaction, answer: string): OptionTarget | undefined {
  if (/[\r\n]/u.test(answer.trim())) {
    return undefined;
  }
  const loweredAnswer = normalizeText(answer).toLowerCase();
  const metadata = interactionMetadataByInteraction.get(interaction);
  const matchedIndexes = interaction.options.flatMap((option, optionIndex) => {
    const loweredOption = normalizeText(option).toLowerCase();
    const loweredLabel = normalizeText(metadata?.optionLabels[optionIndex] ?? option).toLowerCase();
    const isField = optionIndex === metadata?.freeTextOption?.optionIndex;
    return !isField && (loweredOption === loweredAnswer || loweredLabel === loweredAnswer) ? [optionIndex] : [];
  });
  const [matchedIndex] = matchedIndexes;
  return matchedIndexes.length === 1 && matchedIndex !== undefined
    ? optionTargetForIndex(interaction, matchedIndex)
    : undefined;
}

const NUMBER_GAP_REFUSAL = "Some choices are hidden; answer in the terminal";

function optionMovementKeys(
  interaction: Interaction,
  targetOption: OptionTarget,
): string[] | "number-gap" | undefined {
  const selectedOptionIndex = interaction.selectedOptionIndex;
  if (selectedOptionIndex === undefined) {
    return undefined;
  }
  const visibleNumbers = completeVisibleOptionNumbers(interaction);
  if (visibleNumbers?.[selectedOptionIndex] === undefined) {
    return undefined;
  }
  const firstIndex = Math.min(selectedOptionIndex, targetOption.optionIndex);
  const lastIndex = Math.max(selectedOptionIndex, targetOption.optionIndex);
  for (let index = firstIndex; index < lastIndex; index += 1) {
    const currentNumber = visibleNumbers[index];
    const nextNumber = visibleNumbers[index + 1];
    if (currentNumber === undefined || nextNumber === undefined || nextNumber - currentNumber !== 1) {
      return "number-gap";
    }
  }
  const distance = targetOption.optionIndex - selectedOptionIndex;
  const navigationKey = distance < 0 ? "Up" : "Down";
  return Array.from({ length: Math.abs(distance) }, () => navigationKey);
}

async function writeThroughFence(
  write: (request: AnswerWriteRequest) => Promise<AnswerWriteOutcome>,
  fence: AnswerWriteFence,
  nodeId: string,
  paneId: string,
): Promise<Exclude<AnswerWriteOutcome, { kind: "admission-refused" }> | ErrorMessage> {
  const beforeCall = fence.admission.admit();
  if (beforeCall.kind !== "ok") {
    return fence.refusalFor(beforeCall);
  }
  const outcome = await write({
    nodeId,
    paneId,
    caller: fence.caller,
    admission: fence.admission,
  });
  return outcome.kind === "admission-refused" ? fence.refusalFor(outcome.verdict) : outcome;
}

type AnswerDeliveryOutcome = QuestionAnswerAcceptedMessage["outcome"];

function deliveryUnconfirmedError(
  requestId: string,
  subject: string,
  message: string,
): ErrorMessage {
  return errorMessage(
    requestId,
    "delivery-unconfirmed",
    `${subject} delivery could not be confirmed: ${message}`,
  );
}

function answerRefusal(requestId: string, reason: string): ErrorMessage {
  return errorMessage(requestId, "validation-failed", reason, "answer");
}

type FencedWriteResult = Awaited<ReturnType<typeof writeThroughFence>>;

/** One guarded write: sent, refused by its fence before any bytes, or never justified by a screen. */
type GuardedWriteOutcome =
  | Readonly<{ kind: "written" | "delivery-unconfirmed" }>
  | Readonly<{ kind: "refused"; error: ErrorMessage }>
  | Readonly<{ kind: "not-shown" }>;

/**
 * A terminal cannot check its screen and type in one step, so each write is optimistic: a fresh
 * read must show what the write needs, and its fence admits it only while no newer screen has been
 * observed and the answer's deadline holds. A change no read has seen yet still lands.
 */
type GuardedWriter = <Planned>(
  plan: (shown: Interaction) => Planned | undefined,
  write: (planned: Planned, fence: AnswerWriteFence) => Promise<FencedWriteResult>,
) => Promise<GuardedWriteOutcome>;

const ALREADY_THERE: FencedWriteResult = { kind: "written" };

function fenceForScreenRead(
  fence: AnswerWriteFence,
  tracker: QuestionIdentityTracker,
  admission: AnswerAdmission,
  readSequence: number | undefined,
  deadline: Deadline,
): Readonly<{ fence: AnswerWriteFence; screenOvertaken: () => boolean }> {
  let screenOvertaken = false;
  return {
    screenOvertaken: () => screenOvertaken,
    fence: {
      ...fence,
      admission: {
        admit: () => {
          const verdict = fence.admission.admit();
          const unchanged = tracker.observationSequence(admission.nodeId, admission.paneId) === readSequence;
          screenOvertaken = verdict.kind === "ok" && !unchanged && !deadline.expired();
          return verdict.kind !== "ok" || (unchanged && !deadline.expired()) ? verdict : { kind: "not-found" };
        },
      },
    },
  };
}

function guardedWriteOutcome(outcome: FencedWriteResult): GuardedWriteOutcome {
  return "type" in outcome ? { kind: "refused", error: outcome } : { kind: outcome.kind };
}

/**
 * The answer as typed. A bare carriage return is Enter to Claude, so it becomes a newline; trailing
 * whitespace on each line is dropped because a terminal row cannot show it, so all typed text is checkable.
 */
function textToType(answer: string): string {
  return answer.replace(/\r\n?/gu, "\n").split("\n").map((line) => line.replace(/[ \t]+$/u, "")).join("\n");
}

/** The screen read just before typing, with the cursor on the empty field. */
type EmptyFieldScreen = Readonly<{
  rowsAbove: readonly string[];
  rowsBelow: readonly string[];
  fieldPrefix: string;
  textColumn: number;
  fieldWidth: number;
}>;

function emptyFieldScreenOf(shown: Interaction, field: FreeTextOption): EmptyFieldScreen | undefined {
  const screenRows = interactionMetadataByInteraction.get(shown)?.screenRows;
  if (screenRows === undefined || field.textColumn === undefined || field.fieldWidth === undefined) {
    return undefined;
  }
  return {
    rowsAbove: screenRows.slice(0, field.lineIndex),
    rowsBelow: screenRows.slice(field.lineIndex + 1),
    fieldPrefix: (screenRows[field.lineIndex] ?? "").slice(0, field.textColumn),
    textColumn: field.textColumn,
    fieldWidth: field.fieldWidth,
  };
}

/**
 * The field's rows on a screen read after typing, placed by the screen read before it: everything
 * below the field must be unchanged at the bottom, and exactly one row may open the field with only
 * that earlier screen's rows above it. Typed text can therefore never move the field's edges.
 */
function typedFieldRows(screenRows: readonly string[], before: EmptyFieldScreen): string[] | undefined {
  const fieldEnd = screenRows.length - before.rowsBelow.length;
  if (fieldEnd < 1 || before.rowsBelow.some((row, offset) => screenRows[fieldEnd + offset] !== row)) {
    return undefined;
  }
  const fieldStarts = screenRows.slice(0, fieldEnd).flatMap((row, start) => {
    const shownAbove = screenRows.slice(0, start);
    const earlierAbove = before.rowsAbove.slice(before.rowsAbove.length - start);
    return row.startsWith(before.fieldPrefix)
      && start <= before.rowsAbove.length
      && shownAbove.every((aboveRow, offset) => aboveRow === earlierAbove[offset])
      ? [start]
      : [];
  });
  const [fieldStart] = fieldStarts;
  if (fieldStarts.length !== 1 || fieldStart === undefined) {
    return undefined;
  }
  const rows = [(screenRows[fieldStart] ?? "").slice(before.textColumn)];
  for (const row of screenRows.slice(fieldStart + 1, fieldEnd)) {
    if (row.length > 0 && row.slice(0, before.textColumn).trim().length > 0) {
      return undefined;
    }
    rows.push(row.slice(before.textColumn));
  }
  return rows;
}

function trailingCount(values: readonly string[], isTrailing: (value: string) => boolean): number {
  let count = 0;
  while (count < values.length && isTrailing(values[values.length - 1 - count] ?? "")) {
    count += 1;
  }
  return count;
}

/** Whether the screen shows the field holding exactly the typed text, and nothing else changed. */
function screenShowsTypedText(shown: Interaction, before: EmptyFieldScreen, typedText: string): boolean {
  const screenRows = interactionMetadataByInteraction.get(shown)?.screenRows;
  const rows = screenRows === undefined ? undefined : typedFieldRows(screenRows, before);
  if (rows === undefined) {
    return false;
  }
  // Claude hides trailing newlines, but blank rows the answer did not type must still block Enter.
  const typedLines = typedText.split("\n");
  return trailingCount(rows, (row) => row.length === 0) <= trailingCount(typedLines, (line) => line.length === 0)
    && freeTextDraftMatches(rows, typedText, before.fieldWidth);
}

/**
 * Moves to the free-text row, types, then submits with a separate Enter: Claude reads a long
 * write as a paste and keeps a trailing carriage return inside the field. Each of the three is a
 * guarded write planned from its own fresh read. Once text may be on screen, any failure is partial.
 */
async function deliverFreeTextAnswer(
  message: AgentQuestionAnswerMessage,
  interaction: Interaction,
  port: DaemonAnswerPort,
  paneId: string,
  guarded: GuardedWriter,
): Promise<AnswerDeliveryOutcome | ErrorMessage> {
  const freeTextOption = interactionMetadataByInteraction.get(interaction)?.freeTextOption;
  if (freeTextOption === undefined) {
    return answerRefusal(message.requestId, "This question has no free-text option");
  }
  if (freeTextOption.draftText !== undefined) {
    return answerRefusal(message.requestId, "The question's text field already has text");
  }
  const targetOption = optionTargetForIndex(interaction, freeTextOption.optionIndex);
  const movementKeys = targetOption === undefined ? undefined : optionMovementKeys(interaction, targetOption);
  if (movementKeys === undefined || movementKeys === "number-gap") {
    return answerRefusal(
      message.requestId,
      movementKeys === "number-gap"
        ? NUMBER_GAP_REFUSAL
        : "Answer cannot be applied without visible option numbering and cursor position",
    );
  }
  const typedText = textToType(message.answer);
  /** The free-text field on a fresh read, only while it is the same row and the cursor is on it. */
  const selectedField = (shown: Interaction) => {
    const field = interactionMetadataByInteraction.get(shown)?.freeTextOption;
    return field?.optionIndex === freeTextOption.optionIndex && shown.selectedOptionIndex === field.optionIndex
      ? field
      : undefined;
  };
  const writeFreeTextKeys = keyWriter(message, port, paneId);
  const menuChanged = errorMessage(message.requestId, "question-stale", "The menu changed before the answer was typed");

  const move = await guarded(
    (shown) => {
      const field = interactionMetadataByInteraction.get(shown)?.freeTextOption;
      const target = field?.optionIndex === freeTextOption.optionIndex && field.draftText === undefined
        ? optionTargetForIndex(shown, field.optionIndex)
        : undefined;
      return target === undefined ? undefined : optionMovementKeys(shown, target);
    },
    (keys, fence) => keys === "number-gap"
      ? Promise.resolve(answerRefusal(message.requestId, NUMBER_GAP_REFUSAL))
      : keys.length === 0 ? Promise.resolve(ALREADY_THERE) : writeFreeTextKeys(keys, fence),
  );
  if (move.kind !== "written") {
    return move.kind === "refused"
      ? move.error
      : move.kind === "not-shown"
        ? menuChanged
        : deliveryUnconfirmedError(message.requestId, "Answer", "the cursor move was not confirmed");
  }
  try {
    let emptyFieldScreen: EmptyFieldScreen | undefined;
    const text = await guarded(
      (shown) => {
        const field = selectedField(shown);
        return field !== undefined && field.draftText === undefined ? emptyFieldScreenOf(shown, field) : undefined;
      },
      (planned, fence) => {
        emptyFieldScreen = planned;
        return writeThroughFence((request) => port.sendText(request, typedText), fence, message.nodeId, paneId);
      },
    );
    if (text.kind === "refused") {
      return text.error;
    }
    if (text.kind === "not-shown") {
      return menuChanged;
    }
    if (text.kind === "delivery-unconfirmed") {
      return "partial-delivery";
    }
    const submit = await guarded(
      (shown) => emptyFieldScreen !== undefined && screenShowsTypedText(shown, emptyFieldScreen, typedText)
        ? [ENTER_KEY]
        : undefined,
      (keys, fence) => writeFreeTextKeys(keys, fence),
    );
    return submit.kind === "written" ? "written" : "partial-delivery";
  } catch {
    return "partial-delivery";
  }
}

function keyWriter(message: AgentQuestionAnswerMessage, port: DaemonAnswerPort, paneId: string) {
  return (keys: readonly string[], fence: AnswerWriteFence) => writeThroughFence(
    (request) => port.sendKeys(request, keys),
    fence,
    message.nodeId,
    paneId,
  );
}

/**
 * A queued question takes option keys only while its rows are open, and both views share one id, so
 * every write is planned from a fresh read. A view that collapsed since admission gets no option keys.
 */
async function deliverQueuedQuestionAnswer(
  message: AgentQuestionAnswerMessage,
  targetOption: OptionTarget,
  port: DaemonAnswerPort,
  paneId: string,
  guarded: GuardedWriter,
  admittedView: QueuedQuestionView,
): Promise<AnswerDeliveryOutcome | ErrorMessage> {
  const writeKeys = keyWriter(message, port, paneId);
  const queueChanged = errorMessage(message.requestId, "question-stale", "The question changed before the answer was applied");
  const opened: GuardedWriteOutcome = admittedView === "open" ? { kind: "written" } : await guarded(
    (shown) => {
      const view = interactionMetadataByInteraction.get(shown)?.queuedView;
      return view === "collapsed" ? [OPEN_QUEUED_QUESTION_KEY] : view === "open" ? [] : undefined;
    },
    (keys, fence) => keys.length === 0 ? Promise.resolve(ALREADY_THERE) : writeKeys(keys, fence),
  );
  if (opened.kind !== "written") {
    return opened.kind === "refused"
      ? opened.error
      : opened.kind === "not-shown"
        ? queueChanged
        : deliveryUnconfirmedError(message.requestId, "Answer", "the queued question was not confirmed open");
  }
  const chosen = await guarded(
    (shown) => {
      if (interactionMetadataByInteraction.get(shown)?.queuedView !== "open") {
        return undefined;
      }
      if (shown.selectedOptionIndex === shown.options.length) {
        return "other-selected";
      }
      const movementKeys = optionMovementKeys(shown, targetOption);
      return movementKeys === "number-gap" ? undefined : movementKeys;
    },
    (movementKeys, fence) => movementKeys === "other-selected"
      ? Promise.resolve(answerRefusal(message.requestId, "Codex's Other row is selected"))
      : writeKeys([...movementKeys, ENTER_KEY], fence),
  );
  if (chosen.kind === "written") {
    return "written";
  }
  return chosen.kind === "refused"
    ? chosen.error
    : chosen.kind === "not-shown"
      ? queueChanged
      : deliveryUnconfirmedError(message.requestId, "Answer", "the choice was not confirmed");
}

async function deliverAnswer(
  message: AgentQuestionAnswerMessage,
  interaction: Interaction,
  port: DaemonAnswerPort,
  paneId: string,
  fence: AnswerWriteFence,
  confirmSubmission: () => Promise<AnswerDeliveryOutcome>,
  guarded: GuardedWriter,
): Promise<AnswerDeliveryOutcome | ErrorMessage> {
  if (interactionMetadataByInteraction.get(interaction)?.checkboxMenu === true) {
    return answerRefusal(message.requestId, "Answer cannot be applied to a checkbox menu");
  }
  const hasTextField = interactionMetadataByInteraction.get(interaction)?.freeTextOption !== undefined;
  const namedOption = message.freeText === true && hasTextField
    ? optionNamedExactly(interaction, message.answer)
    : undefined;
  if (message.freeText === true && namedOption === undefined) {
    return await deliverFreeTextAnswer(message, interaction, port, paneId, guarded);
  }
  if (interaction.options.length === 0) {
    const promptWrite = await writeThroughFence(
      (request) => port.submitPrompt(request, message.answer),
      fence,
      message.nodeId,
      paneId,
    );
    if ("type" in promptWrite) {
      return promptWrite;
    }
    if (promptWrite.kind === "delivery-unconfirmed") {
      return "partial-delivery";
    }
    return await confirmSubmission();
  }
  const targetOption = namedOption ?? findOptionTarget(interaction, message.answer);
  if (targetOption === undefined) {
    return errorMessage(
      message.requestId,
      "validation-failed",
      "Answer does not match an available option",
      "answer",
    );
  }
  const queuedView = interactionMetadataByInteraction.get(interaction)?.queuedView;
  if (queuedView !== undefined) {
    return await deliverQueuedQuestionAnswer(message, targetOption, port, paneId, guarded, queuedView);
  }
  const movementKeys = optionMovementKeys(interaction, targetOption);
  if (movementKeys === undefined || movementKeys === "number-gap") {
    return answerRefusal(
      message.requestId,
      movementKeys === "number-gap"
        ? NUMBER_GAP_REFUSAL
        : "Answer cannot be applied without visible option numbering and cursor position",
    );
  }
  const navigationKeys = [...movementKeys, ENTER_KEY];
  const optionWrite = await writeThroughFence(
    (request) => port.sendKeys(request, navigationKeys),
    fence,
    message.nodeId,
    paneId,
  );
  if ("type" in optionWrite) {
    return optionWrite;
  }
  if (optionWrite.kind === "written") {
    return "written";
  }
  return deliveryUnconfirmedError(message.requestId, "Answer", optionWrite.message);
}

function acceptedMessage(
  message: AgentQuestionAnswerMessage,
  questionId: string,
  outcome: AnswerDeliveryOutcome,
): QuestionAnswerAcceptedMessage {
  return {
    type: "question.answer.accepted",
    requestId: message.requestId,
    agentId: message.agentId,
    questionId,
    outcome,
  };
}

function rebindRequestId(
  message: AnswerResult,
  requestId: string,
): AnswerResult {
  return { ...message, requestId };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function routerCodeFromFailure(error: unknown): ErrorMessage["code"] | undefined {
  if (typeof error !== "object" || error === null || !("routerCode" in error)) {
    return undefined;
  }
  const routerCode = error.routerCode;
  return routerCode === "validation-failed"
    || routerCode === "not-found"
    || routerCode === "machine-not-connected"
    || routerCode === "delivery-unconfirmed"
    ? routerCode
    : undefined;
}

type AgentKey = string;

type AgentState = Readonly<{
  paneId: string;
  sessionId: string | undefined;
  status: DaemonAgentStatus;
  agentKind: SupportedAgentKind | undefined;
  inputState: AgentStateMessage["state"] | undefined;
}>;

function isCurrentAnswerTarget(current: AgentState | undefined, admission: AnswerAdmission): current is AgentState {
  return current !== undefined && current.paneId === admission.paneId && current.sessionId === admission.sessionId;
}

/**
 * An automatic answer write needs the feed to be showing a parsed question right now. Unknown,
 * pending, waiting or a missing reading all refuse, so nothing types into an inference Cairn
 * could not make (CAI-2040).
 */
function showsParsedQuestion(current: AgentState | undefined): boolean {
  return current?.inputState === "question";
}

type LifecycleObservation =
  | Readonly<{ kind?: undefined; state: AgentState | undefined }>
  | Readonly<{ kind: "read-failure"; paneId: string }>;

export class QuestionAnswerHandler {
  private readonly reader: AgentStateReader;
  private readonly leases: LeaseRegistry;
  private readonly port: DaemonAnswerPort;
  private readonly ledger: AnswerLedger;
  private readonly readLines: number;
  public readonly identityTracker: QuestionIdentityTracker;
  private readonly agentPanes = new Map<AgentKey, string>();
  private readonly handlerSessionIdentity: string;
  private readonly confirmationTimeoutMs: number;
  private readonly confirmationPollIntervalMs: number;
  private readonly clock: MonotonicClock;
  private readonly timer: FenceReadinessTimer;

  public constructor(options: QuestionAnswerHandlerOptions) {
    this.reader = options.reader;
    this.leases = options.leases;
    this.port = options.port;
    this.ledger = options.ledger
      ?? new AnswerLedger(options.ledgerCapacity ?? DEFAULT_ANSWER_LEDGER_CAPACITY);
    this.readLines = options.readLines ?? DEFAULT_PANE_READ_LINES;
    this.confirmationTimeoutMs = options.confirmationTimeoutMs ?? 5_000;
    this.confirmationPollIntervalMs = options.confirmationPollIntervalMs ?? 100;
    this.clock = options.clock ?? monotonicNowMs;
    this.timer = options.timer ?? ((callback, delayMs) => {
      const timeout = setTimeout(callback, delayMs);
      return () => clearTimeout(timeout);
    });
    for (const duration of [this.confirmationTimeoutMs, this.confirmationPollIntervalMs]) {
      if (!Number.isSafeInteger(duration) || duration <= 0) {
        throw new RangeError("Answer confirmation durations must be positive safe integers");
      }
    }
    this.identityTracker = options.identityTracker ?? new QuestionIdentityTracker();
    // An injected tracker is the compose-owned one whose epoch is already on the wire; rotating it
    // here would make every published questionId unanswerable.
    if (options.identityTracker === undefined) {
      this.identityTracker.beginSession();
    }
    this.handlerSessionIdentity = this.identityTracker.sessionIdentity;
    if (!Number.isSafeInteger(this.readLines) || this.readLines < 1) {
      throw new RangeError("Answer pane read lines must be a positive safe integer");
    }
  }

  public async questionIdFor(nodeId: string, agentId: string): Promise<string | undefined> {
    const waiting = this.observeLifecycle(nodeId, agentId, {
      state: this.reader.current(nodeId, agentId),
    });
    if (waiting === undefined) {
      return undefined;
    }
    return await this.readAndObserve(nodeId, agentId, waiting);
  }

  public observeQuestion(
    nodeId: string,
    paneId: string,
    paneText: string,
    status: DaemonAgentStatus = "blocked",
    agentKind?: SupportedAgentKind,
  ): string | undefined {
    return this.identityTracker.observePane(nodeId, paneId, paneText, status, agentKind);
  }

  public loseContinuity(nodeId: string, paneId: string): void {
    this.identityTracker.loseContinuity(nodeId, paneId);
  }

  public async handleClientMessage(
    message: AgentQuestionAnswerMessage,
    ownerId: string,
    operatorCurrent?: () => boolean,
  ): Promise<ServerMessage> {
    if (message.answer.trim().length === 0) {
      return errorMessage(message.requestId, "validation-failed", "Answer is required", "answer");
    }

    try {
      const key = operationKey(message, this.handlerSessionIdentity);
      const payloadHash = answerPayloadHash(message);
      const ledgerLookup = this.ledger.lookup(key, payloadHash);
      if (ledgerLookup.state !== "missing") {
        const replayAuthorization = this.authorizeReplay(message, ownerId);
        if (replayAuthorization !== undefined) {
          return replayAuthorization;
        }
      }
      switch (ledgerLookup.state) {
        case "conflict":
          return errorMessage(
            message.requestId,
            "answer-conflict",
            "A different response was already submitted",
          );
        case "complete":
          if (
            ledgerLookup.result.type === "question.answer.accepted"
            && ledgerLookup.result.outcome === "partial-delivery"
          ) {
            return rebindRequestId(ledgerLookup.result, message.requestId);
          }
          if (this.knownQuestionDiffers(message)) {
            return errorMessage(
              message.requestId,
              "question-stale",
              "The question changed before the answer was applied",
            );
          }
          return rebindRequestId(ledgerLookup.result, message.requestId);
        case "pending":
          if (this.knownQuestionDiffers(message)) {
            return errorMessage(
              message.requestId,
              "question-stale",
              "The question changed before the answer was applied",
            );
          }
          return rebindRequestId(await ledgerLookup.result, message.requestId);
        case "missing":
          break;
      }

      const admissionOutcome = this.admit(message, ownerId, operatorCurrent);
      if (admissionOutcome.kind === "refused") {
        return admissionOutcome.error;
      }
      const { admission, current } = admissionOutcome.target;
      const waiting = this.observeLifecycle(message.nodeId, message.agentId, {
        state: current,
      });
      if (current === undefined) {
        return errorMessage(message.requestId, "not-found", "Agent was not found");
      }
      if (waiting === undefined) {
        return errorMessage(
          message.requestId,
          "question-stale",
          "Agent is no longer waiting for a question",
        );
      }
      if (!showsParsedQuestion(waiting)) {
        return errorMessage(
          message.requestId,
          "question-stale",
          "The agent's input state is not a question read from its screen",
        );
      }

      let resolveResult: (result: AnswerResult) => void = () => undefined;
      let rejectResult: (error: unknown) => void = () => undefined;
      const result = new Promise<AnswerResult>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      this.ledger.reserve(key, payloadHash, result);
      void this.applyAnswer(message, admission).then(resolveResult, rejectResult);
      return await result;
    } catch (error: unknown) {
      return errorMessage(
        message.requestId,
        routerCodeFromFailure(error) ?? "internal",
        `Unable to answer the question: ${describeError(error)}`,
      );
    }
  }

  private admit(message: AgentQuestionAnswerMessage, ownerId: string, operatorCurrent?: () => boolean): AnswerAdmissionOutcome {
    const current = this.reader.current(message.nodeId, message.agentId);
    if (current === undefined) {
      return {
        kind: "refused",
        error: errorMessage(message.requestId, "not-found", "Agent was not found"),
      };
    }
    if (current.sessionId === undefined) {
      return {
        kind: "refused",
        error: errorMessage(
          message.requestId,
          "target-has-no-session",
          "Agent has no session, so no session lease can authorize answering it",
        ),
      };
    }
    if (current.sessionId !== message.sessionId) {
      return {
        kind: "refused",
        error: errorMessage(
          message.requestId,
          "question-stale",
          "The question changed before the answer was applied",
        ),
      };
    }
    const admission: AnswerAdmission = {
      nodeId: message.nodeId,
      agentId: message.agentId,
      paneId: current.paneId,
      sessionId: current.sessionId,
      ownerId,
      epoch: message.epoch,
      current: operatorCurrent,
    };
    const verdict = this.authorize(admission);
    if (verdict.kind !== "ok") {
      return {
        kind: "refused",
        error: admissionError(message.requestId, admission, verdict),
      };
    }
    return { kind: "admitted", target: { admission, current } };
  }

  private authorize(admission: AnswerAdmission): DaemonAdmissionVerdict {
    if (admission.current?.() === false) return { kind: "no-lease" };
    const leaseKey: LeaseKey = {
      nodeId: admission.nodeId,
      sessionId: admission.sessionId,
    };
    return leaseVerdict(
      this.leases.authorizeSessionMutation(leaseKey, admission.ownerId, admission.epoch),
    );
  }

  private authorizeReplay(
    message: AgentQuestionAnswerMessage,
    ownerId: string,
  ): ErrorMessage | undefined {
    const admission: AnswerAdmission = {
      nodeId: message.nodeId,
      agentId: message.agentId,
      paneId: this.agentPanes.get(this.agentKey(message.nodeId, message.agentId)) ?? "",
      sessionId: message.sessionId,
      ownerId,
      epoch: message.epoch,
    };
    const verdict = this.authorize(admission);
    return verdict.kind === "ok"
      ? undefined
      : admissionError(message.requestId, admission, verdict);
  }

  private agentKey(nodeId: string, agentId: string): AgentKey {
    return `${nodeId}\u0000${agentId}`;
  }

  private rememberAgentPane(nodeId: string, agentId: string, paneId: string): void {
    const agentKey = this.agentKey(nodeId, agentId);
    const priorPaneId = this.agentPanes.get(agentKey);
    if (priorPaneId !== undefined && priorPaneId !== paneId) {
      this.identityTracker.loseContinuity(nodeId, priorPaneId);
    }
    this.agentPanes.set(agentKey, paneId);
  }

  private observeLifecycle(
    nodeId: string,
    agentId: string,
    observation: LifecycleObservation,
  ): AgentState | undefined {
    if (observation.kind === "read-failure") {
      this.identityTracker.loseContinuity(nodeId, observation.paneId);
      return undefined;
    }
    const state = observation.state;
    if (state === undefined) {
      this.loseRememberedContinuity(nodeId, agentId);
      return undefined;
    }
    this.rememberAgentPane(nodeId, agentId, state.paneId);
    if (!isWaitingStatus(state.status, state.agentKind)) {
      this.identityTracker.observe(nodeId, state.paneId, undefined, state.status, state.agentKind);
      return undefined;
    }
    return state;
  }

  private async readPaneOrLoseContinuity(
    nodeId: string,
    agentId: string,
    paneId: string,
  ): Promise<string> {
    try {
      return await this.port.readPane(nodeId, paneId, this.readLines);
    } catch (error: unknown) {
      this.observeLifecycle(nodeId, agentId, { kind: "read-failure", paneId });
      throw error;
    }
  }

  private async readAndObserve(
    nodeId: string,
    agentId: string,
    waiting: AgentState,
  ): Promise<string | undefined> {
    const paneText = await this.readPaneOrLoseContinuity(nodeId, agentId, waiting.paneId);
    return this.identityTracker.observePane(
      nodeId,
      waiting.paneId,
      paneText,
      waiting.status,
      waiting.agentKind,
    );
  }

  private loseRememberedContinuity(nodeId: string, agentId: string): void {
    const paneId = this.agentPanes.get(this.agentKey(nodeId, agentId));
    if (paneId !== undefined) {
      this.identityTracker.loseContinuity(nodeId, paneId);
    }
  }

  private knownQuestionDiffers(message: AgentQuestionAnswerMessage): boolean {
    const paneId = this.agentPanes.get(this.agentKey(message.nodeId, message.agentId));
    if (paneId === undefined) {
      return false;
    }
    const observation = this.identityTracker.observation(message.nodeId, paneId);
    return observation !== undefined && !questionIdMatches(message.questionId, observation);
  }

  private async applyAnswer(
    message: AgentQuestionAnswerMessage,
    admission: AnswerAdmission,
  ): Promise<AnswerResult> {
    const current = this.observeLifecycle(message.nodeId, message.agentId, {
      state: this.reader.current(message.nodeId, message.agentId),
    });
    if (current === undefined) {
      return errorMessage(
        message.requestId,
        "question-stale",
        "Agent is no longer waiting for a question",
      );
    }
    if (current.paneId !== admission.paneId || current.sessionId !== admission.sessionId) {
      return errorMessage(
        message.requestId,
        "question-stale",
        "The question changed before the answer was applied",
      );
    }

    const issuedSequence = this.identityTracker.observationSequence(message.nodeId, admission.paneId);
    const paneText = await this.readPaneOrLoseContinuity(
      message.nodeId,
      message.agentId,
      admission.paneId,
    );
    const interaction = parseInteraction(paneText, current.agentKind);
    const questionId = this.identityTracker.observePane(
      message.nodeId,
      admission.paneId,
      paneText,
      current.status,
      current.agentKind,
      issuedSequence,
    );
    const observation = this.identityTracker.observation(message.nodeId, admission.paneId);
    if (interaction === undefined || questionId === undefined || observation === undefined ||
      !questionIdMatches(message.questionId, observation)) {
      return errorMessage(
        message.requestId,
        "question-stale",
        "The question changed before the answer was applied",
      );
    }

    const readyToDeliver = this.observeLifecycle(message.nodeId, message.agentId, {
      state: this.reader.current(message.nodeId, message.agentId),
    });
    if (readyToDeliver === undefined) {
      return errorMessage(
        message.requestId,
        "question-stale",
        "Agent is no longer waiting for a question",
      );
    }
    if (
      readyToDeliver.paneId !== admission.paneId
      || readyToDeliver.sessionId !== admission.sessionId
    ) {
      return errorMessage(
        message.requestId,
        "question-stale",
        "The question changed before the answer was applied",
      );
    }

    const confirmationIdentity = { ...observation, sessionIdentity: this.identityTracker.sessionIdentity };
    const writeFence: AnswerWriteFence = {
      admission: { admit: () => this.revalidate(message, admission) },
      caller: {
        sessionKey: {
          nodeId: admission.nodeId,
          sessionId: admission.sessionId,
        },
        ownerId: admission.ownerId,
        epoch: admission.epoch,
      },
      refusalFor: (verdict) => admissionError(message.requestId, admission, verdict),
    };
    const answerDeadline = Deadline.after(this.confirmationTimeoutMs, this.clock);
    if (message.open === true) {
      if (interaction.needsOpen !== true || message.freeText === true) {
        return answerRefusal(message.requestId, "This question does not need opening");
      }
      const opened = await this.guardedWrite(
        message, admission, answerDeadline, writeFence,
        (shown) => shown.needsOpen === true ? [OPEN_QUEUED_QUESTION_KEY] : undefined,
        keyWriter(message, this.port, admission.paneId),
      );
      if (opened.kind !== "written") {
        return opened.kind === "refused" ? opened.error
          : deliveryUnconfirmedError(message.requestId, "Open", "the open key was not confirmed");
      }
      const confirmed = await this.confirmQueuedQuestionOpen(admission, answerDeadline, confirmationIdentity);
      return confirmed ? acceptedMessage(message, questionId, "written")
        : deliveryUnconfirmedError(message.requestId, "Open", "the opened question was not observed");
    }
    if (interaction.needsOpen === true) {
      return answerRefusal(message.requestId, "Open the queued question first");
    }
    const deliveryOutcome = await deliverAnswer(
      message,
      interaction,
      this.port,
      admission.paneId,
      writeFence,
      () => this.confirmSubmission(admission, confirmationIdentity, current.agentKind, paneText, message.answer),
      (plan, write) => this.guardedWrite(message, admission, answerDeadline, writeFence, plan, write),
    );
    if (typeof deliveryOutcome !== "string") {
      return deliveryOutcome;
    }
    return acceptedMessage(message, questionId, deliveryOutcome);
  }

  private async confirmQueuedQuestionOpen(
    admission: AnswerAdmission, deadline: Deadline, identity: AnswerConfirmationIdentity,
  ): Promise<boolean> {
    while (!deadline.expired()) {
      const current = this.reader.current(admission.nodeId, admission.agentId);
      if (current === undefined || current.paneId !== admission.paneId
        || current.sessionId !== admission.sessionId || !showsParsedQuestion(current)
        || !isWaitingStatus(current.status, current.agentKind) || this.authorize(admission).kind !== "ok"
        || this.identityTracker.sessionIdentity !== identity.sessionIdentity
        || this.identityTracker.observation(admission.nodeId, admission.paneId)?.continuityGeneration !== identity.continuityGeneration) {
        return false;
      }
      const sequence = this.identityTracker.observationSequence(admission.nodeId, admission.paneId);
      let paneText: string;
      try {
        paneText = await this.readPaneOrLoseContinuity(admission.nodeId, admission.agentId, admission.paneId);
      } catch {
        return false;
      }
      const shown = parseInteraction(paneText, current.agentKind);
      if (this.identityTracker.observationSequence(admission.nodeId, admission.paneId) !== sequence) {
        if (!this.identityTracker.latestScreenIs(admission.nodeId, admission.paneId, shown)) {
          await new Promise<void>((resolveWait) => {
            this.timer(resolveWait, deadline.capWait(this.confirmationPollIntervalMs));
          });
          continue;
        }
      }
      const questionId = this.identityTracker.observePane(admission.nodeId, admission.paneId, paneText,
        current.status, current.agentKind, sequence);
      const latest = this.reader.current(admission.nodeId, admission.agentId);
      if (!deadline.expired() && latest?.paneId === admission.paneId && latest.sessionId === admission.sessionId
        && showsParsedQuestion(latest) && isWaitingStatus(latest.status, latest.agentKind)
        && this.authorize(admission).kind === "ok" && questionId !== undefined
        && this.identityTracker.sessionIdentity === identity.sessionIdentity
        && this.identityTracker.observation(admission.nodeId, admission.paneId)?.continuityGeneration === identity.continuityGeneration
        && this.identityTracker.latestScreenIs(admission.nodeId, admission.paneId, shown)
        && shown !== undefined && interactionMetadataByInteraction.get(shown)?.queuedView === "open") {
        return true;
      }
      await new Promise<void>((resolveWait) => {
        this.timer(resolveWait, deadline.capWait(this.confirmationPollIntervalMs));
      });
    }
    return false;
  }

  /**
   * The free-text answer's write primitive: a fresh read, observed through identity tracking even
   * when late or failed, then the plan on that read, then a fence that also requires no newer
   * observation of the pane and an unexpired answer. A screen not yet showing the plan is re-read.
   */
  private async guardedWrite<Planned>(
    message: AgentQuestionAnswerMessage,
    admission: AnswerAdmission,
    deadline: Deadline,
    fence: AnswerWriteFence,
    plan: (shown: Interaction) => Planned | undefined,
    write: (planned: Planned, fence: AnswerWriteFence) => Promise<FencedWriteResult>,
  ): Promise<GuardedWriteOutcome> {
    const { nodeId, paneId } = admission;
    for (;;) {
      const current = this.reader.current(nodeId, admission.agentId);
      if (!isCurrentAnswerTarget(current, admission)) {
        return { kind: "not-shown" };
      }
      const issuedSequence = this.identityTracker.observationSequence(nodeId, paneId);
      let paneText: string;
      try {
        paneText = await this.readPaneOrLoseContinuity(nodeId, admission.agentId, paneId);
      } catch {
        return { kind: "not-shown" };
      }
      const shown = parseInteraction(paneText, current.agentKind);
      const readState = await this.observeGuardedRead(admission, current, shown, issuedSequence, message, deadline);
      if (readState.kind === "missing") {
        return { kind: "not-shown" };
      }
      if (readState.kind === "retry") {
        continue;
      }
      const readSequence = readState.readSequence;
      if (deadline.expired() || this.knownQuestionDiffers(message)) {
        return { kind: "not-shown" };
      }
      const planned = shown === undefined ? undefined : plan(shown);
      if (planned !== undefined) {
        const guarded = fenceForScreenRead(fence, this.identityTracker, admission, readSequence, deadline);
        const outcome = await write(planned, guarded.fence);
        // A feed timer redraw can refuse admission without writing; retry the fenced read within the deadline.
        if ("type" in outcome && guarded.screenOvertaken() && await this.retryOpenAfterRedraw(message, deadline)) {
          continue;
        }
        return guardedWriteOutcome(outcome);
      }
      await new Promise<void>((resolveWait) => {
        this.timer(resolveWait, deadline.capWait(this.confirmationPollIntervalMs));
      });
    }
  }

  private async observeGuardedRead(
    admission: AnswerAdmission, current: AgentState, shown: Interaction | undefined, issuedSequence: number | undefined,
    message: AgentQuestionAnswerMessage, deadline: Deadline,
  ): Promise<
    | Readonly<{ kind: "current"; readSequence: number | undefined }>
    | Readonly<{ kind: "retry" }>
    | Readonly<{ kind: "missing" }>
  > {
    const { nodeId, paneId } = admission;
    // A feed read can arrive first, including a read of this answer's own keystroke landing.
    if (this.identityTracker.observationSequence(nodeId, paneId) !== issuedSequence) {
      if (this.identityTracker.latestScreenIs(nodeId, paneId, shown)) {
        return { kind: "current", readSequence: this.identityTracker.observationSequence(nodeId, paneId) };
      }
      return { kind: await this.retryOpenAfterRedraw(message, deadline) ? "retry" : "missing" };
    }
    if (this.identityTracker.observe(nodeId, paneId, shown, current.status, current.agentKind) === undefined) {
      this.identityTracker.loseContinuity(nodeId, paneId);
      return { kind: "missing" };
    }
    return { kind: "current", readSequence: this.identityTracker.observationSequence(nodeId, paneId) };
  }

  private async retryOpenAfterRedraw(message: AgentQuestionAnswerMessage, deadline: Deadline): Promise<boolean> {
    if (message.open !== true || deadline.expired() || this.knownQuestionDiffers(message)) {
      return false;
    }
    await new Promise<void>((resolveWait) => {
      this.timer(resolveWait, deadline.capWait(this.confirmationPollIntervalMs));
    });
    return true;
  }

  private async confirmSubmission(
    admission: AnswerAdmission,
    identity: AnswerConfirmationIdentity,
    agentKind: SupportedAgentKind | undefined,
    beforeSubmit: string,
    answer: string,
  ): Promise<AnswerDeliveryOutcome> {
    if (agentKind === undefined) {
      return "partial-delivery";
    }
    const deadline = Deadline.after(this.confirmationTimeoutMs, this.clock);
    const previousAnswerCount = submittedAnswerCount(beforeSubmit, agentKind, answer);
    let cancelDeadline: () => void = () => undefined;
    let cancelPoll: () => void = () => undefined;
    let expired = false;
    const timeout = new Promise<"partial-delivery">((resolveTimeout) => {
      cancelDeadline = this.timer(() => {
        expired = true;
        cancelPoll();
        resolveTimeout("partial-delivery");
      }, deadline.remainingMs());
    });
    const observe = async (): Promise<AnswerDeliveryOutcome> => {
      while (!expired && !deadline.expired()) {
        const paneText = await this.port.readPane(admission.nodeId, admission.paneId, this.readLines)
          .catch(() => undefined);
        if (paneText === undefined || !this.confirmationIdentityMatches(admission, identity)) {
          return "partial-delivery";
        }
        // A frozen composer or unrelated redraw does not prove the agent consumed the answer.
        if (!expired && !deadline.expired()
          && recognizeEmptyPrompt(paneText, agentKind)
          && submittedAnswerCount(paneText, agentKind, answer) > previousAnswerCount) {
          return "written";
        }
        if (expired || deadline.expired()) {
          break;
        }
        await new Promise<void>((resolvePoll) => {
          cancelPoll = this.timer(resolvePoll, deadline.capWait(this.confirmationPollIntervalMs));
        });
      }
      return "partial-delivery";
    };
    try {
      return await Promise.race([observe(), timeout]);
    } catch {
      return "partial-delivery";
    } finally {
      expired = true;
      cancelPoll();
      cancelDeadline();
    }
  }

  private confirmationIdentityMatches(
    admission: AnswerAdmission,
    identity: AnswerConfirmationIdentity,
  ): boolean {
    const current = this.reader.current(admission.nodeId, admission.agentId);
    const observation = this.identityTracker.observation(admission.nodeId, admission.paneId);
    // A submitted screen belongs to this answer only while its admitted identity and lease survive.
    return current !== undefined
      && current.paneId === admission.paneId
      && current.sessionId === admission.sessionId
      && current.inputState !== undefined
      && current.inputState !== "unknown"
      && this.identityTracker.sessionIdentity === identity.sessionIdentity
      && observation !== undefined
      && observation.contentIdentity === identity.contentIdentity
      && observation.occurrence === identity.occurrence
      && observation.continuityGeneration === identity.continuityGeneration
      && this.authorize(admission).kind === "ok";
  }

  /**
   * The question identity is part of this check because the tracker is shared with the feed: a
   * changed prompt during the connection wait must refuse the answer before dispatch.
   */
  private revalidate(
    message: AgentQuestionAnswerMessage,
    admission: AnswerAdmission,
  ): DaemonAdmissionVerdict {
    const current = this.reader.current(admission.nodeId, admission.agentId);
    if (
      current === undefined
      || current.paneId !== admission.paneId
      || current.sessionId !== admission.sessionId
      || !isWaitingStatus(current.status, current.agentKind)
      || !showsParsedQuestion(current)
      || this.knownQuestionDiffers(message)
    ) {
      return { kind: "not-found" };
    }
    return this.authorize(admission);
  }
}
