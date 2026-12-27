export const confirmedAbsent = Symbol("confirmed absent");
export const unknownRead = { kind: "unknown", code: "EVIDENCE_UNAVAILABLE" } as const;
const emptyRead = { kind: "unknown", code: "READ_EMPTY" } as const;

export type Read<Value> = { kind: "found"; value: Value } | { kind: "absent" }
  | typeof unknownRead | typeof emptyRead;
export type Command = (args: string[]) => Promise<string>;

export async function outside<Value>(
  read: () => Promise<Value | typeof confirmedAbsent | undefined>,
  exactNotFound?: (error: unknown) => boolean,
): Promise<Read<Value>> {
  let value: Value | typeof confirmedAbsent | undefined;
  try {
    value = await read();
  } catch (error) {
    if (!exactNotFound?.(error)) return unknownRead;
    value = confirmedAbsent;
  }
  if (value === confirmedAbsent) return { kind: "absent" };
  if (value === undefined) return emptyRead;
  return value === null ? unknownRead : { kind: "found", value };
}

export const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const idNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export async function completeList(command: Command, path: string, field: string,
  key: (row: Record<string, unknown>) => string | number | undefined = row => idNumber(row.id) ? row.id : undefined,
): Promise<Record<string, unknown>[]> {
  const answer = await command(["api", "--paginate", "--slurp", path]);
  let pages: unknown;
  try { pages = JSON.parse(answer); }
  // Node's own error quotes the answer, which can be private, and callers print the message in public logs.
  catch { throw new Error("GITHUB_LIST_INVALID"); }
  if (!Array.isArray(pages) || !pages.length || !pages.every(record)) throw new Error("GITHUB_LIST_INVALID");
  const total = pages[0]?.total_count;
  const rows = pages.flatMap(page => {
    const entries = page[field];
    if (page.total_count !== total || !Array.isArray(entries) || !entries.every(record)) throw new Error("GITHUB_LIST_INVALID");
    return entries;
  });
  const keys = rows.map(key);
  if (rows.length !== total || keys.includes(undefined) || new Set(keys).size !== total)
    throw new Error("GITHUB_LIST_INCOMPLETE");
  return rows;
}
