const MENU_ENTRY = /^(\s*)(?:(\u276f)\s+)?(\/\S+)(?: \S+)*?(\s{2,}|$)/u;

type Entry = Readonly<{ marked: boolean; command: string }>;

/** The menu's entries, or undefined when any row is neither an entry nor a description's next line. */
function menuEntries(rows: readonly string[]): readonly Entry[] | undefined {
  const entries: Entry[] = [];
  let nameColumn: number | undefined;
  let descriptionColumn: number | undefined;
  for (const plain of rows) {
    const match = MENU_ENTRY.exec(plain);
    const column = match === null ? undefined : plain.indexOf("/");
    if (match !== null && column === (nameColumn ?? column)) {
      nameColumn = column;
      if (match[4] !== "") descriptionColumn ??= match[0].length;
      entries.push({ marked: match[2] !== undefined, command: match[3] ?? "" });
    } else if (descriptionColumn === undefined || plain.search(/\S/u) < descriptionColumn) {
      return undefined;
    }
  }
  return entries;
}

/** Whether these rows are a command menu whose marked entry, the one Enter would run, is `command`. */
export function commandMenuHighlights(rows: readonly string[], command: string): boolean {
  const marked = (menuEntries(rows) ?? []).filter((entry) => entry.marked);
  return marked.length === 1 && marked[0]?.command === command;
}
