import type { RunningTotalsContract, RunningTotalsRow } from "@cairn/contract/review-history-tools";

export const RUNNING_TOTALS_HEADING = "Running totals";
// A write replaces only what lies between these markers, so the round blockquotes stay outside it.
export const REGION_BEGIN = "<!-- cairn:running-totals:begin v1 -->";
export const REGION_END = "<!-- cairn:running-totals:end -->";

const EMPTY_CELL = "\u2014";

const CELL = {
  source: 0, reviews: 1, hits: 2, misses: 3, falsePositives: 4, hallucinations: 5, unreachable: 6, cost: 7, data: 8, notes: 9,
} as const;

export const COLUMN_LABELS: Readonly<Record<keyof RunningTotalsRow, string>> = {
  reviews: "Reviews scored",
  hits: "Hits",
  misses: "Misses",
  falsePositives: "FP",
  hallucinations: "Halluc",
  unreachable: "Unreachable",
};

type RunningTotalsProblemCode =
  | "EMPTY_LEDGER" | "NO_PREVIOUS_TABLE" | "AMBIGUOUS_ROW_KEY" | "UNMAPPED_LEDGER_SEAT" | "MARKDOWN_ONLY_ROW"
  | "ROW_WOULD_VANISH" | "NEW_ROW" | "TOTAL_WOULD_DECREASE" | "UNKNOWN_RETIREMENT" | "STALE_LIVE_PATH"
  | "UNPARSEABLE_ROW"
  | "STAGED_NOT_LIVE" | "REDACTED_READBACK" | "REGION_MARKERS_MISSING" | "REGION_MARKERS_DUPLICATED"
  | "REGION_OUTSIDE_SECTION" | "ROW_DUPLICATED" | "EMPTY_REGION" | "BLOCKQUOTES_CHANGED" | "ROW_MISSING"
  | "ROW_UNEXPECTED" | "BELOW_FLOOR" | "TOTAL_CHANGED";

interface RunningTotalsProblem {
  readonly code: RunningTotalsProblemCode;
  readonly severity: "blocking" | "warning";
  readonly row: string | null;
  readonly message: string;
}

export interface RunningTotalsVerifyInput {
  readonly readbackPath: string;
  readonly liveDocument: string;
  readonly redactions: number;
  readonly contract: RunningTotalsContract;
}

interface VerifyObservation {
  readonly rowLabels: readonly string[];
  readonly blockquoteCount: number;
}

export type RunningTotalsVerifyResult =
  | { readonly ok: true; readonly observed: VerifyObservation }
  | { readonly ok: false; readonly problems: readonly RunningTotalsProblem[]; readonly observed: VerifyObservation };

interface ParsedTotalsRow {
  readonly label: string;
  readonly rawLabel: string;
  readonly rawNotes: string;
  readonly raw: string;
  readonly totals: RunningTotalsRow;
}

interface ParsedTotalsTable {
  readonly rows: ParsedTotalsRow[];
  // Data-shaped lines whose numbers could not be read; dropping them would make a row deletable unseen.
  readonly unparseable: string[];
}

interface Section {
  readonly lines: readonly string[];
  readonly start: number;
  readonly end: number;
}

function problem(code: RunningTotalsProblemCode, row: string | null, message: string): RunningTotalsProblem {
  return { code, severity: "blocking", row, message };
}

function stripMarkdown(value: string): string {
  return value.replaceAll("**", "").replace(/^__(.+)__$/u, "$1").replace(/^`|`$/g, "").replaceAll("\\|", "|").trim();
}

function splitRawCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  for (const character of line.trim()) {
    if (escaped) {
      cell += `\\${character}`;
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "") cells.pop();
  return cells;
}

export function locateSection(document: string, heading: string): Section | null {
  const lines = document.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start < 0) return null;
  const next = lines.findIndex((line, index) => index > start && /^##\s+/.test(line.trim()));
  return { lines, start, end: next < 0 ? lines.length : next };
}

export function countBlockquotes(lines: readonly string[]): number {
  let blocks = 0;
  let inside = false;
  for (const line of lines) {
    const isQuote = line.trimStart().startsWith(">");
    if (isQuote && !inside) blocks += 1;
    inside = isQuote;
  }
  return blocks;
}

function parseNumber(cell: string | undefined): number | null {
  const normalized = (cell ?? "").replaceAll(",", "").trim();
  return /^-?\d+$/.test(normalized) ? Number.parseInt(normalized, 10) : null;
}

/** Reads both the hand-maintained 8-column table and the generated 10-column one. */
export function parseTotalsTable(lines: readonly string[]): ParsedTotalsTable {
  const rows: ParsedTotalsRow[] = [];
  const unparseable: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || /^\|[\s|:-]+\|$/.test(trimmed)) continue;
    const rawCells = splitRawCells(trimmed);
    const cells = rawCells.map(stripMarkdown);
    const label = cells[CELL.source] ?? "";
    if (label.toLowerCase() === "source") continue;
    const reviews = parseNumber(cells[CELL.reviews]);
    const hits = parseNumber(cells[CELL.hits]);
    // Only Misses may be absent; a garbled required cell defaulted to zero would fake a baseline.
    const falsePositives = parseNumber(cells[CELL.falsePositives]);
    const hallucinations = parseNumber(cells[CELL.hallucinations]);
    const unreachable = parseNumber(cells[CELL.unreachable]);
    if (label === "" || cells.length < 7 || reviews === null || hits === null || falsePositives === null
      || hallucinations === null || unreachable === null) {
      unparseable.push(line);
      continue;
    }
    const misses = parseNumber(cells[CELL.misses]);
    rows.push({
      label,
      rawLabel: rawCells[CELL.source] ?? label,
      rawNotes: (cells.length > CELL.notes ? rawCells[CELL.notes] : rawCells[CELL.cost]) ?? "",
      raw: line,
      totals: { reviews, hits, misses, falsePositives, hallucinations, unreachable },
    });
  }
  return { rows, unparseable };
}

function duplicateLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
  }
  return [...duplicates];
}

export function isStagedPath(path: string): boolean {
  return path.split("/").includes("_inbox");
}

function compareRowSets(observedLabels: readonly string[], expectedLabels: readonly string[]): RunningTotalsProblem[] {
  const observedSet = new Set(observedLabels);
  const expectedSet = new Set(expectedLabels);
  return [
    ...expectedLabels.filter((label) => !observedSet.has(label))
      .map((label) => problem("ROW_MISSING", label, `'${label}' was expected in the written table and is absent`)),
    ...observedLabels.filter((label) => !expectedSet.has(label))
      .map((label) => problem("ROW_UNEXPECTED", label, `'${label}' was written but was not in the expected set`)),
  ];
}

// Exact equality: the readback must reproduce the planned emission, so an inflated total is corruption too.
function compareWrittenTotals(observedRows: readonly ParsedTotalsRow[], contract: RunningTotalsContract): RunningTotalsProblem[] {
  return observedRows.flatMap((row) => {
    const expected = contract.totals[row.label];
    if (expected === undefined) return [];
    return (Object.keys(COLUMN_LABELS) as (keyof RunningTotalsRow)[]).flatMap((column) => {
      const expectedValue = expected[column];
      const writtenValue = row.totals[column];
      return expectedValue === writtenValue ? [] : [problem("TOTAL_CHANGED", row.label,
        `${COLUMN_LABELS[column]} was written as ${String(writtenValue ?? EMPTY_CELL)}, not the planned ${String(expectedValue ?? EMPTY_CELL)}`)];
    });
  });
}

/** Checks a post-write readback of the live document against the contract its plan returned. */
export function verifyRunningTotals(input: RunningTotalsVerifyInput): RunningTotalsVerifyResult {
  const problems: RunningTotalsProblem[] = [];
  const lines = input.liveDocument.split(/\r?\n/);
  const beginIndices = lines.flatMap((line, index) => (line.trim() === REGION_BEGIN ? [index] : []));
  const endIndices = lines.flatMap((line, index) => (line.trim() === REGION_END ? [index] : []));
  if (isStagedPath(input.readbackPath)) {
    problems.push(problem("STAGED_NOT_LIVE", null,
      `${input.readbackPath} is a staged copy; success is confirmed live placement, not a successful write call`));
  }
  if (input.redactions > 0) {
    problems.push(problem("REDACTED_READBACK", null,
      `${String(input.redactions)} secret redaction(s) were applied to the readback, so it is not the written bytes`));
  }
  const firstBegin = beginIndices[0];
  const lastEnd = endIndices.at(-1);
  if (firstBegin === undefined || lastEnd === undefined || lastEnd < firstBegin) {
    problems.push(problem("REGION_MARKERS_MISSING", null, "the generated region's markers are absent or out of order"));
    return { ok: false, problems, observed: { rowLabels: [], blockquoteCount: 0 } };
  }
  if (beginIndices.length > 1 || endIndices.length > 1) {
    problems.push(problem("REGION_MARKERS_DUPLICATED", null,
      `found ${String(beginIndices.length)} begin and ${String(endIndices.length)} end markers; the region must be unique`));
  }
  const observedTable = parseTotalsTable(lines.slice(firstBegin, lastEnd + 1));
  const observedRows = observedTable.rows;
  const observedLabels = observedRows.map((row) => row.label);
  const section = locateSection(input.liveDocument, RUNNING_TOTALS_HEADING);
  const blockquoteCount = section === null ? 0
    : countBlockquotes(section.lines.slice(section.start, Math.min(firstBegin, section.end)));
  const observed: VerifyObservation = { rowLabels: observedLabels, blockquoteCount };
  if (section === null || firstBegin <= section.start || lastEnd >= section.end) {
    problems.push(problem("REGION_OUTSIDE_SECTION", null, `the region is not inside the '${RUNNING_TOTALS_HEADING}' section`));
  }
  for (const line of observedTable.unparseable) {
    problems.push(problem("UNPARSEABLE_ROW", null, `a written row could not be read back: ${line.trim()}`));
  }
  for (const label of duplicateLabels(observedLabels)) {
    problems.push(problem("ROW_DUPLICATED", label, `'${label}' was written more than once`));
  }
  if (observedRows.length === 0) problems.push(problem("EMPTY_REGION", null, "the written region contains no seat rows"));
  if (blockquoteCount !== input.contract.blockquoteCount) {
    problems.push(problem("BLOCKQUOTES_CHANGED", null,
      `${String(blockquoteCount)} blockquote(s) stand above the region, expected ${String(input.contract.blockquoteCount)}`));
  }
  if (observedRows.length < input.contract.floor) {
    problems.push(problem("BELOW_FLOOR", null,
      `${String(observedRows.length)} row(s) written, below the independent floor of ${String(input.contract.floor)}`));
  }
  problems.push(...compareRowSets(observedLabels, input.contract.rowLabels));
  problems.push(...compareWrittenTotals(observedRows, input.contract));
  return problems.some((candidate) => candidate.severity === "blocking") ? { ok: false, problems, observed } : { ok: true, observed };
}
