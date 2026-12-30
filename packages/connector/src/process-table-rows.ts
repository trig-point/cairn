export const WINDOWS_MUSE_RECHECK_MS = 2_000;

export type ProcessTableRow =
  | Readonly<{
      kind: "valid";
      pid: number;
      parentPid: number;
      startedAtMs: number;
      /** The `ps` state letters; Windows has none. */
      state: string | undefined;
      basename: string;
      commandLine?: string;
    }>
  | Readonly<{
      kind: "unread";
      pid: number | undefined;
      parentPid: number | undefined;
      basename: string | undefined;
      reason: string;
    }>;

type VerifiedProcessRow = Extract<ProcessTableRow, { kind: "valid" }>;

type WindowsProcessSubtree = Readonly<{ kind: "verified"; rows: readonly [VerifiedProcessRow, ...VerifiedProcessRow[]] }>
  | Readonly<{ kind: "unreadable"; reason: "clock" | "other" }>;

type WindowsMuseIdentity = Readonly<{ kind: "identified"; pid: number; startedAtMs: number }>
  | Readonly<{ kind: "unknown"; reason: "no-match" | "several-matches" }>;

/** Windows preserves the original parent PID after that process exits and its PID is reused. */
export function windowsProcessSubtree(rows: Iterable<ProcessTableRow>, rootPid: number): WindowsProcessSubtree {
  const children = new Map<number, ProcessTableRow[]>();
  const byPid = new Map<number, ProcessTableRow>();
  for (const row of rows) {
    if (row.pid !== undefined) {
      if (byPid.has(row.pid)) return { kind: "unreadable", reason: "other" };
      byPid.set(row.pid, row);
    } else if (row.parentPid === undefined) return { kind: "unreadable", reason: "other" };
    if (row.parentPid === undefined || row.parentPid === row.pid) continue;
    const siblings = children.get(row.parentPid) ?? [];
    siblings.push(row);
    children.set(row.parentPid, siblings);
  }
  const root = byPid.get(rootPid);
  if (root?.kind !== "valid") return { kind: "unreadable", reason: "other" };
  return verifiedDescendants(root, children);
}

function verifiedDescendants(root: VerifiedProcessRow, children: ReadonlyMap<number, readonly ProcessTableRow[]>):
  WindowsProcessSubtree {
  const subtree: [VerifiedProcessRow, ...VerifiedProcessRow[]] = [root];
  for (const parent of subtree) {
    for (const child of children.get(parent.pid) ?? []) {
      if (child.kind === "unread") return { kind: "unreadable", reason: "other" };
      if (child.startedAtMs <= parent.startedAtMs) return { kind: "unreadable", reason: "clock" };
      subtree.push(child);
    }
  }
  return { kind: "verified", rows: subtree };
}

export function windowsMuseIdentity(rows: Iterable<ProcessTableRow>, shellPid: number): WindowsMuseIdentity | undefined {
  const tree = windowsProcessSubtree(rows, shellPid);
  if (tree.kind === "unreadable") return undefined;
  const underMuse = new Set<number>();
  let identity: VerifiedProcessRow | undefined;
  for (const row of tree.rows.slice(1)) {
    if (underMuse.has(row.parentPid)) underMuse.add(row.pid);
    else if (/^muse-bin-.+\.exe$/iu.test(row.basename)) {
      if (identity !== undefined) return { kind: "unknown", reason: "several-matches" };
      underMuse.add(row.pid);
      identity = row;
    }
  }
  return identity === undefined ? { kind: "unknown", reason: "no-match" }
    : { kind: "identified", pid: identity.pid, startedAtMs: identity.startedAtMs };
}

/** Undefined when the output is not a JSON array; an element that does not parse is an unread row. */
export function parseWindowsProcessTable(text: string): readonly ProcessTableRow[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  return parsed.map(parseWindowsRow);
}

function parseWindowsRow(value: unknown): ProcessTableRow {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kind: "unread", pid: undefined, parentPid: undefined, basename: undefined, reason: "row is not an object" };
  }
  const record = value as Record<string, unknown>;
  const pid = integerId(record.ProcessId);
  const parentPid = integerId(record.ParentProcessId);
  const basename = typeof record.Name === "string" && record.Name.length > 0 ? record.Name : undefined;
  const unread = (reason: string): ProcessTableRow => ({ kind: "unread", pid, parentPid, basename, reason });
  if (pid === undefined || parentPid === undefined) {
    return unread("ProcessId or ParentProcessId is not an integer");
  }
  const startedAtMs = windowsStartTime(record.CreationDate);
  if (startedAtMs === undefined) {
    return unread("CreationDate is not a round-trip UTC time");
  }
  if (basename === undefined) {
    return unread("Name is empty");
  }
  return { kind: "valid", pid, parentPid, startedAtMs, state: undefined, basename,
    ...(typeof record.CommandLine === "string" ? { commandLine: record.CommandLine } : {}) };
}

/** The `'o'` format of a UTC DateTime, `yyyy-MM-ddTHH:mm:ss.fffffffZ`, truncated to the microsecond. */
export function windowsStartTime(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?Z$/.exec(value);
  if (match === null) {
    return undefined;
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText] =
    match as unknown as [string, string, string, string, string, string, string, string | undefined];
  const fields = [
    Number(yearText),
    Number(monthText) - 1,
    Number(dayText),
    Number(hourText),
    Number(minuteText),
    Number(secondText),
  ] as const;
  const secondInstant = Date.UTC(...fields);
  const check = new Date(secondInstant);
  if (check.getUTCFullYear() !== fields[0] || check.getUTCMonth() !== fields[1]
    || check.getUTCDate() !== fields[2] || check.getUTCHours() !== fields[3]
    || check.getUTCMinutes() !== fields[4] || check.getUTCSeconds() !== fields[5]) {
    return undefined;
  }
  const microseconds = Number((fractionText ?? "").padEnd(6, "0").slice(0, 6));
  return (secondInstant * 1_000 + microseconds) / 1_000;
}

function integerId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
