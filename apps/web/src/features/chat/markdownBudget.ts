/** Deeper block nesting than this (quote and list markers, or list indentation) renders as plain text. */
const MARKDOWN_MAX_NESTING = 20;
/** More table cells than this, summed over a message's tables, renders as plain text. */
const MARKDOWN_MAX_TABLE_CELLS = 5000;

const FENCE_MARKERS = ["```", "~~~"] as const;
const ORDERED_MARKER = /^\d{1,9}[.)](?=\s|$)/u;
const DELIMITER_CELL = /^\s*:?-+:?\s*$/u;

function fenceMarker(line: string): string | undefined {
  const trimmed = line.trimStart();
  if (line.length - trimmed.length > 3) {
    return undefined;
  }
  return FENCE_MARKERS.find((marker) => trimmed.startsWith(marker));
}

/** An upper bound on how deep one line nests: indentation, quote markers and list markers. */
function lineNesting(line: string): number {
  let position = 0;
  let indentColumns = 0;
  while (position < line.length && (line[position] === " " || line[position] === "\t")) {
    indentColumns += line[position] === "\t" ? 4 : 1;
    position += 1;
  }
  let depth = Math.floor(indentColumns / 2);
  while (position < line.length) {
    const rest = line.slice(position, position + 11);
    const character = line[position];
    if (character === ">") {
      position += 1;
    } else if ((character === "-" || character === "*" || character === "+") && /^.(\s|$)/u.test(rest)) {
      position += 1;
    } else {
      const ordered = ORDERED_MARKER.exec(rest);
      if (ordered === null) {
        break;
      }
      position += ordered[0].length;
    }
    depth += 1;
    while (position < line.length && (line[position] === " " || line[position] === "\t")) {
      position += 1;
    }
  }
  return depth;
}

/** The column count of a table delimiter row such as `| --- | :-: |`, or 0 when the line is not one. */
function delimiterColumns(line: string): number {
  if (!line.includes("|")) {
    return 0;
  }
  let inner = line.trim();
  inner = inner.startsWith("|") ? inner.slice(1) : inner;
  inner = inner.endsWith("|") ? inner.slice(0, -1) : inner;
  const cells = inner.split("|");
  return cells.every((cell) => DELIMITER_CELL.test(cell)) ? cells.length : 0;
}

/**
 * Whether a message is too deep or too large to hand to the markdown renderer. A cheap line scan that
 * overestimates: a reply over either bound shows as plain text rather than stall or overflow the page.
 * A table inside a fenced code block still counts toward the cell bound.
 */
export function markdownBudgetExceeded(text: string): boolean {
  let openFence: string | undefined;
  let previousLine = "";
  let tableColumns = 0;
  let cells = 0;
  for (const line of text.split("\n")) {
    // Fences gate only the nesting count: the parser may not open a fence this scan sees, so tables always count.
    const marker = fenceMarker(line);
    if (openFence !== undefined) {
      if (marker === openFence) {
        openFence = undefined;
      }
    } else if (marker !== undefined) {
      openFence = marker;
    } else if (lineNesting(line) > MARKDOWN_MAX_NESTING) {
      return true;
    }
    if (line.trim() === "") {
      tableColumns = 0;
    } else if (tableColumns > 0) {
      cells += tableColumns;
    } else if (previousLine.includes("|")) {
      tableColumns = delimiterColumns(line);
      cells += tableColumns;
    }
    if (cells > MARKDOWN_MAX_TABLE_CELLS) {
      return true;
    }
    previousLine = line;
  }
  return false;
}
