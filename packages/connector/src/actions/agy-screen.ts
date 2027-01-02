import { stripVTControlCharacters } from "node:util";
import { stripControlsForPaste, styledCharacters } from "@cairn/contract";

export type AgyDraft =
  | { kind: "plain"; rows: readonly string[] }
  | { kind: "scrolled"; rows: readonly string[]; visibleRows: readonly string[]; hiddenAbove: number; hiddenBelow: number }
  | { kind: "placeholder"; rows: readonly string[]; mode: "chars" | "lines"; count: number; pasteIndex: number };

export type AgyTaskRow =
  | { kind: "passive"; label: string }
  | { kind: "running"; label: string; commandClipped: boolean }
  | { kind: "unclear"; reason: "clipped-status" | "clipped-passive-prefix" | "unrecognized-status" };

export type AgyTaskStrip = {
  rows: readonly AgyTaskRow[];
  declaredCount: number | undefined;
  footerClipped: boolean;
  hasStripRule: boolean;
  status: "none" | "passive" | "running" | "unclear" | "invalid";
};

export type AgyFooter =
  | { kind: "idle" } | { kind: "model-only" } | { kind: "turn-cancel" } | { kind: "turn-queued" }
  | { kind: "slash-menu"; selectedRow: string } | { kind: "missing" } | { kind: "other" };

export type AgyActivity =
  | { status: "clear"; hasSpinner: boolean; hasQueuedRow: boolean; hasTaskRow: boolean }
  | { status: "unclear" };

export type AgyBlockedReason = "menu-or-approval";
export type AgyUnclearReason = "no-composer" | "malformed-ansi" | "empty-task-strip";
type AgyComposer = { borderWidth: number; bordersEqual: boolean; composerRows: number; footer: AgyFooter; activity: AgyActivity; taskStrip: AgyTaskStrip };
export type AgyScreen =
  | { kind: "blocked"; reason: AgyBlockedReason }
  | ({ kind: "empty" } & AgyComposer)
  | ({ kind: "draft"; draft: AgyDraft } & AgyComposer)
  | { kind: "unclear"; reason: AgyUnclearReason };

export const RULE_PATTERN = /^─{10,}\s*$/u;
export const MAX_ACTIVE_LINES_WITHOUT_COMPOSER = 24;
export const AGENT_MENU_MARKERS = [
  /^\s*[›❯>]\s*\d+\.\s/u, /Do you want to proceed\?/iu, /Run this command\?/u, /Requesting permission for:/u,
  /Would you like to run/u, /Press enter to confirm/iu, /enter select\s*·\s*esc back/iu, /↑\/↓ Navigate/u,
  /Do you trust the contents/u, /Select login method:/u, /Enter to select/u, /Esc to cancel/u,
];
export const QUEUED_MESSAGES_TEXT = "Press up to edit queued messages";
export const GEMINI_TURN_FOOTER = new RegExp("^(?:esc to cancel|" + QUEUED_MESSAGES_TEXT + ")\\s{2,}\\S", "u");
const MAX_GEMINI_TASK_ROWS = 8;
const GEMINI_TASK_ROW = /^● \[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\] (?=\S)/u;
const QUEUED_ROW = /^▸\s/u;
function geminiActivity(rows: readonly string[], upperRuleIndex: number) {
  let hasQueuedRow = false;
  const last = rows.slice(0, upperRuleIndex).findLast((row) => {
    if (!QUEUED_ROW.test(row)) return row !== "";
    hasQueuedRow = true;
    return false;
  });
  return { hasSpinner: last !== undefined && /^[\u2801-\u28FF]+\s+\S/u.test(last),
    hasQueuedRow, hasTaskRow: last !== undefined && GEMINI_TASK_ROW.test(last) };
}

function isGeminiTurnFooter(footer: string): boolean {
  return GEMINI_TURN_FOOTER.test(footer);
}
const TASK_COUNT_SUFFIX = /(?:^| · )(\d+) task(?:s|\(s\))?(?:$|(?= · ))/u;
const MODEL_EFFORT_FOOTER = /^Gemini \d+(?:\.\d+)*(?: [A-Za-z][A-Za-z0-9-]*)+ · (?:none|low|medium|high|xhigh|max)$/u;
export function classifyAgyFooter(rows: readonly string[]): AgyFooter {
  const nonempty = rows.filter(row => row.trim() !== "");
  const footer = nonempty.at(-1)?.trim();
  if (footer === undefined) return { kind: "missing" };
  const commands = nonempty.slice(0, -2);
  const selectedRow = commands.find(row => row.startsWith("> /"));
  if (selectedRow !== undefined && isGeminiTurnFooter(footer)
    && nonempty.at(-2)?.trim() === "↑/↓ Navigate · enter Select · tab Complete"
    && commands.every(row => /^(?:> |\s{2})\/\S/u.test(row))) return { kind: "slash-menu", selectedRow };
  if (isGeminiTurnFooter(footer)) return { kind: footer.startsWith(QUEUED_MESSAGES_TEXT) ? "turn-queued" : "turn-cancel" };
  if (/^\? for shortcuts\s+\S/u.test(footer)) return { kind: "idle" };
  const count = TASK_COUNT_SUFFIX.exec(footer);
  const model = count === null ? footer : footer.slice(0, count.index);
  return { kind: MODEL_EFFORT_FOOTER.test(model) ? "model-only" : "other" };
}

const CLIP = /…|(?<![./])\.{3}(?=\s|$)/u;
const DURATION = /^(?:\d+[dhms]\s*)*\d+[dhms] timer$/u;
const DURATION_PREFIX = /^(?:\d+[dhms]\s*)*(?:\d+[dhms]?(?:\s+(?:t|ti|tim|time|timer)?)?)?$/u;
function parseTaskRow(row: string): AgyTaskRow {
  const content = row.trim().replace(GEMINI_TASK_ROW, "");
  if (!content.endsWith(" running")) {
    return { kind: "unclear", reason: CLIP.test(content) ? "clipped-status" : "unrecognized-status" };
  }
  const label = content.slice(0, -" running".length);
  if (/^cron\s*\([^)]*$/u.test(label)) return { kind: "unclear", reason: "clipped-passive-prefix" };
  const clipped = CLIP.exec(label);
  if (clipped !== null) {
    const prefix = label.slice(0, clipped.index).trimEnd();
    return DURATION_PREFIX.test(prefix) || "cron".startsWith(prefix) || /^cron\s*\(/u.test(prefix)
      ? { kind: "unclear", reason: "clipped-passive-prefix" }
      : { kind: "running", label, commandClipped: true };
  }
  if (DURATION.test(label) || /^cron \(.+\)$/u.test(label)) return { kind: "passive", label };
  return { kind: "running", label, commandClipped: false };
}

function parseTaskStrip(taskRows: readonly string[], footerText: string, footer: AgyFooter, hasStripRule: boolean, validBorders: boolean): AgyTaskStrip {
  const count = TASK_COUNT_SUFFIX.exec(footerText);
  const footerClipped = CLIP.test(footerText)
    || (count === null && / · \d+ (?:ta|tas|task\(|task\(s)$/u.test(footerText));
  const declaredCount = count === null ? undefined : Number(count[1]);
  const taskHint = count === null ? "" : footerText.slice(count.index + count[0].length);
  const validTaskFooter = count !== null && (taskHint === "" || taskHint === " · /tasks")
    && footer.kind !== "other";
  const invalid = !validBorders || (!hasStripRule && taskRows.length > 0)
    || taskRows.some(row => !GEMINI_TASK_ROW.test(row.trim()));
  const rows = footerClipped || invalid ? [] : taskRows.map(parseTaskRow);
  let status: AgyTaskStrip["status"] = rows.length > 0 ? "passive" : "none";
  if (invalid) status = "invalid";
  else if (footerClipped || ((hasStripRule || count !== null) && !validTaskFooter)) status = "unclear";
  else if (rows.some(row => row.kind === "running")) status = "running";
  else if (rows.some(row => row.kind === "unclear") || (declaredCount ?? 0) !== rows.length) status = "unclear";
  return { rows, declaredCount, footerClipped, hasStripRule, status };
}

const ANSI = String.fromCharCode(27);
const TASK_BULLET = /^\s*●(?:\s|$)/u;
const SGR = new RegExp(ANSI + "\\[([\\d;]*)m", "gu");
const INDICATORS = [/^↑ (\d+) more lines?$/u, /^↓ (\d+) more lines?$/u];
const EXTENDED_COLOR_CODES = [38, 48, 58];
function mutedIndicator(raw: string, arrow: string): boolean {
  const painted = styledCharacters(raw)?.find(({ character }) => character === arrow);
  return painted?.dim === true || hasGrayForeground(raw.slice(0, raw.indexOf(arrow)));
}

function hasGrayForeground(prefix: string): boolean {
  let gray = false;
  for (const sequence of prefix.matchAll(SGR)) {
    const codes = sequence[1]!.split(";").map(Number);
    for (let index = 0; index < codes.length; index += 1) {
      const code = codes[index]!;
      if (!EXTENDED_COLOR_CODES.includes(code)) {
        if (resetsForeground(code)) gray = code === 90;
        continue;
      }
      const [mode, red, green, blue] = codes.slice(index + 1);
      if (code === 38) gray = isGrayColor(mode, red, green, blue);
      index += mode === 5 ? 2 : mode === 2 ? 4 : 1;
    }
  }
  return gray;
}

function resetsForeground(code: number): boolean {
  return code === 0 || code === 39 || (code >= 30 && code <= 37) || (code >= 90 && code <= 97);
}

function isGrayColor(mode?: number, red?: number, green?: number, blue?: number): boolean {
  return mode === 5 ? red === 8 : mode === 2 && red !== undefined && green !== undefined && blue !== undefined
    && red < 255 && (red === green && green === blue || (red === 154 && green === 160 && blue === 166));
}
function readDraft(rows: readonly string[], raw: readonly string[], painted: boolean): AgyDraft {
  const hidden = [0, rows.length - 1].map((index, edge) => {
    const match = INDICATORS[edge]!.exec(rows[index]!);
    return match !== null && (!painted || mutedIndicator(raw[index]!, match[0][0]!)) ? Number(match[1]) : 0;
  });
  const [hiddenAbove, hiddenBelow] = hidden as [number, number];
  if (hiddenAbove > 0 || hiddenBelow > 0) {
    return { kind: "scrolled", rows, visibleRows: rows.slice(hiddenAbove > 0 ? 1 : 0, hiddenBelow > 0 ? -1 : undefined),
      hiddenAbove, hiddenBelow };
  }
  const paste = /^\[Pasted text #(\d+) (?:(\d+) chars|\+(\d+) lines?)\]$/u.exec(rows.join("\n").trim());
  return paste === null ? { kind: "plain", rows }
    : { kind: "placeholder", rows, mode: paste[2] === undefined ? "lines" : "chars", count: Number(paste[2] ?? paste[3]), pasteIndex: Number(paste[1]) };
}
function readActivity(raw: readonly string[], lines: readonly string[], upper: number): AgyActivity {
  const above = lines.slice(0, upper).map(row => row.trim());
  const activity = geminiActivity(above, upper);
  const nearest = above.findLastIndex(row => row !== "" && !QUEUED_ROW.test(row));
  const blank = raw.slice(0, upper).findLastIndex(row => row.replace(SGR, "").trim() === "");
  const start = Object.values(activity).some(Boolean) ? Math.max(0, nearest) : Math.max(blank + 1, nearest);
  return raw.slice(start, upper).some(row => styledCharacters(row) === undefined)
    ? { status: "unclear" } : { status: "clear", ...activity };
}

function isComposerContent(rows: readonly string[]): boolean {
  return /^ ?>(?:[ \u00a0]|$)/u.test(rows[0] ?? "")
    && rows.slice(1).every(row => row.trim() === "" || row.startsWith("  "));
}

function hasMenu(rows: readonly string[]): boolean {
  return rows.some(row => AGENT_MENU_MARKERS.some(marker => marker.test(row)));
}

function findAgyBox(lines: readonly string[]) {
  const rules = lines.flatMap((row, index) => RULE_PATTERN.test(row) ? [index] : []);
  for (const lowerIndex of [rules.length - 1, rules.length - 2]) {
    const upper = rules[lowerIndex - 1];
    const lower = rules[lowerIndex];
    if (upper === undefined || lower === undefined) continue;
    const content = lines.slice(upper + 1, lower);
    if (!isComposerContent(content)) continue;

    const stripRule = rules[lowerIndex + 1];
    const footerRows = lines.slice((stripRule ?? lower) + 1).filter(row => row.trim() !== "");
    const footer = classifyAgyFooter(footerRows);
    if (footer.kind !== "slash-menu" && (hasMenu(footerRows.filter(row => !TASK_BULLET.test(row))) || footerRows.some(row => /^\s*[›❯>]/u.test(row))
      || footerRows.length > (stripRule === undefined ? 3 : 2))) return undefined;
    const taskRows = stripRule === undefined ? footerRows.filter(row => TASK_BULLET.test(row))
      : lines.slice(lower + 1, stripRule).filter(row => row.trim() !== "");
    if (taskRows.length > MAX_GEMINI_TASK_ROWS || taskRows.some(row => !TASK_BULLET.test(row))) return undefined;
    return { upper, lower, stripRule, content, taskRows, footerRows, footer };
  }
  return undefined;
}

export function parseAgyScreen(screen: string): AgyScreen {
  const raw = screen.split(/\r?\n/u);
  const lines = raw.map(row => stripVTControlCharacters(row));
  const candidate = findAgyBox(lines);
  if (candidate !== undefined) {
    const { upper, lower, stripRule, content, taskRows, footerRows, footer } = candidate;
    const rawContent = raw.slice(upper + 1, lower);
    const styled = rawContent.map(styledCharacters);
    if (styled.includes(undefined) || styledCharacters(raw[upper]!) === undefined
      || raw.slice(lower).some(row => styledCharacters(row) === undefined)) {
      return { kind: "unclear", reason: "malformed-ansi" };
    }
    if (stripRule !== undefined && taskRows.length === 0) return { kind: "unclear", reason: "empty-task-strip" };
    const borderWidth = lines[lower]!.trimEnd().length;
    const bordersEqual = lines[upper]!.trimEnd().length === borderWidth;
    const taskStrip = parseTaskStrip(taskRows, footerRows.at(-1)?.trim() ?? "", footer, stripRule !== undefined,
      bordersEqual && (stripRule === undefined || lines[stripRule]!.trimEnd().length === borderWidth));
    const box = { borderWidth, bordersEqual, composerRows: content.length, footer, activity: readActivity(raw, lines, upper), taskStrip };
    const rows = content.map((row, index) => (index === 0 ? row.replace(/^ ?>[ \u00a0]?/u, "") : row.replace(/^ {2}/u, "")).trimEnd());
    const draft = readDraft(rows, rawContent, raw.slice(upper, lower + 1).some(row => row.includes(ANSI)));
    const typed = styled.some((row, index) => row!.filter(({ character }) => character.trim() !== "")
      .slice(index === 0 ? 1 : 0).some(({ dim }) => !dim));
    return typed || draft.kind !== "plain" ? { kind: "draft", draft, ...box } : { kind: "empty", ...box };
  }
  const tail = lines.slice(-MAX_ACTIVE_LINES_WITHOUT_COMPOSER);
  const lastCursor = tail.findLastIndex((row) => /^\s*[›❯>]\s*\d+\.\s/u.test(row));
  const hasFooterOrHeading = tail.some((row) =>
    /(?:↑\/↓ Navigate|enter select\s*·\s*esc back|esc to cancel|Press enter to confirm|Run this command\?|Requesting permission for:|Do you want to proceed\?)/iu.test(row));
  const startupMenu = tail.findLastIndex((row) => /Do you trust the contents|Select login method:/u.test(row));
  const lastMenu = lastCursor >= 0 && hasFooterOrHeading ? lastCursor : startupMenu;
  const activeStart = lastMenu < 0 ? 0 : tail.slice(0, lastMenu).findLastIndex((row) => RULE_PATTERN.test(row)) + 1;
  if (raw.slice(-tail.length).slice(activeStart).some((row) => styledCharacters(row) === undefined)) {
    return { kind: "unclear", reason: "malformed-ansi" };
  }
  return lastMenu >= 0 ? { kind: "blocked", reason: "menu-or-approval" } : { kind: "unclear", reason: "no-composer" };
}

export type AgyDraftMismatchReason =
  | "text-mismatch" | "placeholder-count-mismatch" | "scrolled-not-allowed" | "scrolled-up"
  | "scrolled-suffix-mismatch" | "scrolled-count-mismatch";
export type AgyDraftMatch =
  | { matched: true; strategy: "full" | "placeholder" | "scrolled-suffix" }
  | { matched: false; reason: AgyDraftMismatchReason };

/** A soft wrap can trim the spaces between words. */
export function matchesWrappedPrompt(rows: readonly string[], safe: string): boolean {
  let nextRow = 0;
  for (const line of safe.split("\n")) {
    let remaining = line.trimEnd();
    for (;;) {
      const row = rows[nextRow++];
      if (row === undefined || !remaining.startsWith(row) || (row === "" && remaining !== "")) return false;
      remaining = remaining.slice(row.length);
      if (remaining === "") break;
      if (!rows[nextRow]?.startsWith(" ")) remaining = remaining.trimStart();
    }
  }
  return nextRow === rows.length;
}

function wrappedRows(row: string, width: number): number {
  let rows = 1;
  let used = 0;
  for (const word of row.match(/\s*\S+/gu) ?? []) {
    const cells = (value: string) => [...value.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Emoji_Presentation}]/gu, "xx")].length;
    if (used > 0 && used + cells(word) > width) {
      rows += 1;
      used = cells(word.trimStart());
    } else used += cells(word);
    const extra = Math.max(0, Math.ceil(used / width) - 1);
    rows += extra;
    used -= extra * width;
  }
  return rows;
}
function fitsHiddenPrefix(safe: string, compactPrefix: string, draft: Extract<AgyDraft, { kind: "scrolled" }>, boxWidth: number): boolean {
  const width = boxWidth - 2;
  const start = [...safe.matchAll(/\S/gu)][[...compactPrefix].length]?.index;
  if (start === undefined || width <= 0) return false;
  const visibleEnds: number[] = [];
  let visibleEnd = 0;
  for (const row of draft.visibleRows) visibleEnds.push(visibleEnd += row.replace(/\s+/gu, "").length);
  let logicalEnd = 0;
  let previousEnd = -1;
  for (const row of safe.slice(start).split("\n").slice(0, -1)) {
    logicalEnd += row.replace(/\s+/gu, "").length;
    previousEnd = visibleEnds.indexOf(logicalEnd, previousEnd + 1);
    if (previousEnd < 0) return false;
  }
  const prefix = safe.slice(0, start).replace(/[^\S\n]*$/u, "").replace(/\n$/u, "").split("\n");
  const visibleBlanks = draft.visibleRows.findIndex(row => row.trim() !== "");
  for (let offset = 0; offset < visibleBlanks && prefix.at(-1)?.trim() === ""; offset += 1) prefix.pop();
  const wrapped = prefix.reduce((total, row) => total + wrappedRows(row, width), 0);
  const minimum = prefix.reduce((total, row) => total + Math.max(1, Math.ceil([...row.trimEnd()].length / width)), 0);
  return draft.hiddenAbove >= minimum && draft.hiddenAbove <= wrapped;
}

export function matchAgyDraft(draft: AgyDraft, expectedPrompt: string,
  options?: Readonly<{ allowScrolledSuffix?: boolean; boxWidth?: number; pathImage?: boolean }>): AgyDraftMatch {
  const safe = stripControlsForPaste(expectedPrompt);
  const compactExpected = safe.replace(/\s+/gu, "");
  const safeRows = safe.split("\n");
  if (compactExpected !== "" && draft.kind !== "scrolled" && (options?.pathImage === true
    ? matchesWrappedPrompt(draft.rows, safe) : draft.rows.join("").replace(/\s+/gu, "") === compactExpected)) {
    return { matched: true, strategy: "full" };
  }
  if (draft.kind === "plain" || compactExpected === "") return { matched: false, reason: "text-mismatch" };
  if (draft.kind === "placeholder") {
    const newlines = safeRows.length - 1;
    const codePoints = [...safe].length;
    const counts = draft.mode === "lines" ? (newlines > 0 ? [newlines, newlines + 1] : [])
      : [codePoints, codePoints + newlines, safe.length, safe.length + newlines];
    return counts.includes(draft.count) ? { matched: true, strategy: "placeholder" }
      : { matched: false, reason: "placeholder-count-mismatch" };
  }
  if (options?.allowScrolledSuffix !== true) return { matched: false, reason: "scrolled-not-allowed" };
  if (draft.hiddenBelow > 0) return { matched: false, reason: "scrolled-up" };
  const visible = draft.visibleRows.join("").replace(/\s+/gu, "");
  const missing = compactExpected.length - visible.length;
  const leadingBlanks = (safe.match(/^(?:[^\S\n]*\n)*/u)?.[0].match(/\n/gu) ?? []).length;
  if (draft.visibleRows.length < 2 || visible.length < 96 || !compactExpected.endsWith(visible)
    || (missing === 0 && leadingBlanks < draft.hiddenAbove)) return { matched: false, reason: "scrolled-suffix-mismatch" };
  if (options.boxWidth !== undefined && !fitsHiddenPrefix(safe, compactExpected.slice(0, missing), draft, options.boxWidth)) {
    return { matched: false, reason: "scrolled-count-mismatch" };
  }
  return { matched: true, strategy: "scrolled-suffix" };
}
