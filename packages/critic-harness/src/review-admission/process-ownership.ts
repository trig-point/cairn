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

export function inspectProcessOwnership(census: ProcessCensus, owned: Set<string>,
  groups: ReadonlySet<number>, reapers: ReadonlySet<string>, outside: ReadonlySet<string>, peers: ReadonlySet<string>) {
  learnProcessDescendants(census.stable, owned);
  const possiblyOwned = new Set(owned);
  learnProcessDescendants([...census.before, ...census.after], possiblyOwned);
  const outsideGroups = new Set(census.stable.filter(row => row.live && outside.has(row.birth) &&
    row.session !== undefined && row.session > 0 && !groups.has(row.session) && !groups.has(row.group)).map(row => row.group));
  const stableBirths = new Set(census.stable.map(row => row.birth));
  const changed = new Set(census.changed);
  const couldBelong = (row: ProcessRow, byBirth: Map<string, ProcessRow>) => {
    if (possiblyOwned.has(row.birth) || possiblyOwned.has(row.parent) || groups.has(row.group) ||
      row.session !== undefined && groups.has(row.session)) return true;
    if (outside.has(row.birth) || peers.has(row.birth) || outsideGroups.has(row.group)) return false;
    if (row.foreign && row.session !== undefined && row.session > 0) return false;
    const visited = new Set<string>();
    const nativeParent = !row.vanished && row.birth.startsWith("darwin:");
    for (let parent = row.parent; parent && !visited.has(parent); parent = byBirth.get(parent)?.parent ?? "") {
      if (reapers.has(parent) || possiblyOwned.has(parent)) return true;
      if (parent === "darwin:1") return row.vanished === true && row.parent === parent;
      if ((nativeParent || stableBirths.has(parent)) && (outside.has(parent) || peers.has(parent))) return false;
      visited.add(parent);
    }
    return true;
  };
  const complete = [census.before, census.after].every(rows => {
    const byBirth = new Map(rows.map(row => [row.birth, row]));
    return !rows.some(row => (changed.has(row) || row.live && stableBirths.has(row.birth) && !owned.has(row.birth)) &&
      couldBelong(row, byBirth));
  });
  return { complete, live: census.stable.filter(row => row.live && owned.has(row.birth)) };
}
