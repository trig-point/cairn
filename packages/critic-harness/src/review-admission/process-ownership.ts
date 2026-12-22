export type ProcessRow = { pid: number; birth: string; parent: string; group: number; live: boolean;
  parentPid?: number; session?: number; foreign?: boolean; vanished?: boolean };

export type ProcessCensus = { before: ProcessRow[]; after: ProcessRow[]; stable: ProcessRow[]; changed: ProcessRow[] };

export function learnProcessDescendants(rows: readonly ProcessRow[], owned: Set<string>): void {
  const children = new Map<string, string[]>();
  for (const { parent, birth, vanished } of rows) {
    if (vanished || !parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(birth);
    children.set(parent, siblings);
  }
  for (const birth of owned) for (const child of children.get(birth) ?? []) owned.add(child);
}

// The kernel does not hand out a PID still in use as a group or session, so a reused one starts an unrelated set.
export function seatNumbers(rows: readonly ProcessRow[], owned: ReadonlySet<string>, groups: ReadonlySet<number>): Set<number> {
  const numbers = new Set(groups);
  for (const { pid, birth, vanished } of rows) if (!vanished && !owned.has(birth)) numbers.delete(pid);
  return numbers;
}

export const hasSeatNumber = (row: ProcessRow, numbers: ReadonlySet<number>): boolean =>
  numbers.has(row.group) || row.session !== undefined && numbers.has(row.session);

export function inspectProcessOwnership(census: ProcessCensus, owned: Set<string>, groups: ReadonlySet<number>) {
  const samples = [census.before, census.after];
  for (const rows of samples) {
    const numbers = seatNumbers(rows, owned, groups);
    for (const row of rows) if (hasSeatNumber(row, numbers)) owned.add(row.birth);
  }
  learnProcessDescendants(samples.flat(), owned);
  const complete = !census.changed.some(row => owned.has(row.birth) || owned.has(row.parent));
  return { complete, live: census.stable.filter(row => row.live && owned.has(row.birth)) };
}
