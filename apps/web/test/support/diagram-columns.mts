type Placed = Readonly<{ id: string; column?: number }>;

/** True when nodes share an x position exactly when they share a column, and a later column sits further right. */
export function columnsHold(nodes: readonly Placed[], positions: ReadonlyMap<string, Readonly<{ x: number }>>): boolean {
  const lefts = nodes.map((entry) => ({ column: entry.column ?? -1, x: positions.get(entry.id)?.x ?? Number.NaN }));
  return lefts.every((left) => lefts.every((other) => (other.column === left.column) === (Math.abs(other.x - left.x) <= 30)
    && (other.column <= left.column || other.x > left.x)));
}
