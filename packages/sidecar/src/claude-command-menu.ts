export type MenuRow = Readonly<{ raw: string; plain: string }>;

const MENU_ENTRY = /^(\s*)(?:(\u276f)\s+)?(\/\S+)(?: \S+)*?(\s{2,}|$)/u;
const PAINT_CHANGE = new RegExp(`${String.fromCharCode(27)}\\[(0|38;[0-9;]+)?m`, "gu");

/** The colour the command on a row was painted in, or undefined for the terminal's own. */
function commandPaint(raw: string): string | undefined {
  const paint = [...raw.slice(0, raw.indexOf("/")).matchAll(PAINT_CHANGE)].at(-1)?.[1];
  return paint === "0" ? undefined : paint;
}

type Entry = Readonly<{ marked: boolean; command: string; raw: string }>;

/** The menu's entries, or undefined when any row is neither an entry nor a description's next line. */
function menuEntries(rows: readonly MenuRow[]): readonly Entry[] | undefined {
  const entries: Entry[] = [];
  let nameColumn: number | undefined;
  let descriptionColumn: number | undefined;
  for (const { raw, plain } of rows) {
    const match = MENU_ENTRY.exec(plain);
    const column = match === null ? undefined : plain.indexOf("/");
    if (match !== null && column === (nameColumn ?? column)) {
      nameColumn = column;
      if (match[4] !== "") descriptionColumn ??= match[0].length;
      entries.push({ marked: match[2] !== undefined, command: match[3] ?? "", raw });
    } else if (descriptionColumn === undefined || plain.search(/\S/u) < descriptionColumn) {
      return undefined;
    }
  }
  return entries;
}

/**
 * Whether these rows are a command menu whose highlighted entry, the one Enter would run, is
 * `command`. The highlight is a marker glyph or, without one, the paint of the typed command.
 */
export function commandMenuHighlights(rows: readonly MenuRow[], draftRow: string, command: string): boolean {
  const entries = menuEntries(rows) ?? [];
  const marked = entries.filter((entry) => entry.marked);
  const typedPaint = commandPaint(draftRow);
  const highlighted = marked.length > 0 || typedPaint === undefined
    ? marked
    : entries.filter((entry) => commandPaint(entry.raw) === typedPaint);
  return highlighted.length === 1 && highlighted[0]?.command === command;
}
