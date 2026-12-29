/** One member of the fleet, as the sidecar knows it when a start is made. */
type FleetMachine = Readonly<{ nodeId: string; name: string; connected: boolean }>;
/** Undefined when the member list can't be read now. */
export type ReadFleet = () => readonly FleetMachine[] | undefined;

const MAX_NAMED_BYTES = 600;
/** The longest node ID an install accepts, for a start whose machine is not chosen yet. */
const LONGEST_NODE_ID = 64;
const WHAT_FOLLOWS = "A count, audit, search or change about agents, settings, skills, rules, memories, hooks, logs or installed programs covers every machine, or your report's first lines name the machines left out. Work ordered for one named machine stays there.";

export type FleetBrief = Readonly<{
  lines(nodeId: string): readonly string[];
  /** The most the lines can add, for a check made before the machine is chosen. */
  maxBytes: number;
  /** Longest node ID that can receive this start, for sizing lines that name the machine before placement picks one. */
  longestNodeId: string;
}>;

// A long list is cut by bytes, so that it never uses up the room a brief has.
function named(others: readonly FleetMachine[]): string {
  const names: string[] = [];
  let bytes = 0;
  for (const { name, connected } of others) {
    const entry = connected ? name : `${name} (offline)`;
    bytes += Buffer.byteLength(entry) + 2;
    if (bytes > MAX_NAMED_BYTES) break;
    names.push(entry);
  }
  const left = others.length - names.length;
  return `${names.join(", ")}${left === 0 ? "" : ` and ${String(left)} more`}`;
}

function machineLines(machines: readonly FleetMachine[] | undefined, nodeId: string, unknownName: string): readonly string[] {
  const here = machines?.find(machine => machine.nodeId === nodeId)?.name ?? unknownName;
  const others = machines?.filter(machine => machine.nodeId !== nodeId);
  if (others?.length === 0) return [];
  const rest = others === undefined ? "The other machines aren't known." : `The others: ${named(others)}.`;
  return [`Machines: this agent runs on ${here}. ${rest} What you find here is true for ${here} only.`, WHAT_FOLLOWS];
}

function linesBytes(lines: readonly string[]): number {
  return lines.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
}

/** The host is judged by its connector like any member, so it can read offline. */
export function fleetMachines(source: Readonly<{
  hostNodeId: string; memberNodeIds: Iterable<string>;
  nameFor(nodeId: string): string | undefined; isConnected(nodeId: string): boolean;
}>): readonly FleetMachine[] {
  return [...new Set([source.hostNodeId, ...source.memberNodeIds])]
    .map(nodeId => ({ nodeId, name: source.nameFor(nodeId) ?? nodeId, connected: source.isConnected(nodeId) }));
}

function longestByBytes(candidates: readonly string[]): string {
  return candidates.reduce((longest, candidate) =>
    Buffer.byteLength(candidate) > Buffer.byteLength(longest) ? candidate : longest, "");
}

/** Reads the member list once, so the size check and the delivered lines agree. Never fails a start. */
export function fleetBrief(read: ReadFleet | undefined, targetNodeId: string | undefined, onUnread: (error: unknown) => void): FleetBrief {
  const fallbackNodeId = "x".repeat(LONGEST_NODE_ID);
  if (read === undefined) return { lines: () => [], maxBytes: 0, longestNodeId: targetNodeId ?? fallbackNodeId };
  let machines: ReturnType<ReadFleet>;
  try { machines = read(); }
  catch (error) { onUnread(error); }
  const unchosen = machines === undefined || machines.length === 0 ? fallbackNodeId : undefined;
  const candidates = [...machines?.map(machine => machine.nodeId) ?? [], targetNodeId ?? unchosen].filter(nodeId => nodeId !== undefined);
  return {
    lines: nodeId => machineLines(machines, nodeId, nodeId),
    maxBytes: Math.max(0, ...candidates.map(nodeId => linesBytes(machineLines(machines, nodeId, nodeId)))),
    longestNodeId: longestByBytes(candidates),
  };
}
