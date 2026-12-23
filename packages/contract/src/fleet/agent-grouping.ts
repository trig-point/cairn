import type { AgentRole } from "../agent-role.ts";
import {
  fleetParentRefKey,
  resolveFleetParentRef,
  type FleetParentRef,
  type FleetResolvableAgent,
} from "./parent-ref.ts";

type FleetGroupingRow = Readonly<{
  id: string;
  machine: string;
  name: string;
  paneId: string;
  agentName?: string | null;
  agentKind?: string;
  cairnAgentId?: string;
  cairnAgentIdStatus?: string | undefined;
  sessionId?: string | null;
  identityRef?: FleetParentRef;
  parentRef?: FleetParentRef;
  role?: AgentRole;
  isParentStub?: boolean;
}>;

type LivenessReading<TLiveness extends string> = Readonly<{
  liveness: TLiveness;
  inputReady?: boolean | undefined;
  hasWorked?: boolean | undefined;
}>;

type FleetAgentGroup<TAgent> = {
  id: string;
  orchestrator: TAgent | null;
  lanes: TAgent[];
  childGroups?: readonly FleetAgentGroup<TAgent>[];
};

export function realAgentName(
  agent: Pick<FleetGroupingRow, "agentName" | "name" | "paneId">,
): string | undefined {
  if (agent.agentName !== undefined) {
    return agent.agentName === null || agent.agentName.trim().length === 0
      ? undefined
      : agent.agentName;
  }
  if (agent.name.trim().length === 0 || agent.name === `unnamed agent (${agent.paneId})`) {
    return undefined;
  }
  return agent.name;
}

export function agentIdentityRef(agent: FleetGroupingRow): FleetParentRef {
  if (agent.identityRef !== undefined) {
    return agent.identityRef;
  }
  const agentName = realAgentName(agent);
  return agentName === undefined
    ? { kind: "id", node: agent.machine, id: agent.id }
    : { kind: "name", node: agent.machine, name: agentName };
}

function rowIdentityKey(row: FleetGroupingRow): string {
  return fleetParentRefKey(agentIdentityRef(row));
}

export function groupFleetAgents<TAgent extends FleetGroupingRow>(
  rows: readonly TAgent[],
  parentStub: (reference: FleetParentRef, child: TAgent) => TAgent,
  { nestDirectors = false }: { readonly nestDirectors?: boolean } = {},
): FleetAgentGroup<TAgent>[] {
  const allRows = addMissingParentStubs(rows, parentStub);
  const answering = answeringRowByKey(allRows);
  const directorByOrchestrator = nestDirectors ? linkedDirectors(allRows, answering) : new Map<TAgent, TAgent>();
  const childrenByRoot = new Map<TAgent, TAgent[]>();
  const rootByChild = new Map<TAgent, TAgent>();
  for (const row of allRows) {
    if (row.parentRef === undefined || row.role === "director" || directorByOrchestrator.has(row)) continue;
    const root = nearestRoot(row, answering, directorByOrchestrator);
    if (root === undefined) continue;
    rootByChild.set(row, root);
    const children = childrenByRoot.get(root) ?? [];
    children.push(row);
    childrenByRoot.set(root, children);
  }

  const groups: FleetAgentGroup<TAgent>[] = [];
  const groupsByDirector = new Map<TAgent, FleetAgentGroup<TAgent>[]>();
  const unparented: TAgent[] = [];
  for (const row of allRows) {
    const lanes = childrenByRoot.get(row);
    const key = rowIdentityKey(row);
    const isUnambiguousHead = row.parentRef === undefined && row.role === "orchestrator" && answering.get(key) === row;
    const director = directorByOrchestrator.get(row);
    if (row.role === "director" || director !== undefined || lanes !== undefined || isUnambiguousHead) {
      // A qualified reference can distinguish roots that share a legacy name.
      const id = answering.get(key) === row
        ? key
        : key + "#" + fleetParentRefKey({ kind: "id", node: row.machine, id: row.id });
      const group = { id, orchestrator: row, lanes: lanes ?? [] };
      if (director === undefined) {
        groups.push(group);
      } else {
        const siblings = groupsByDirector.get(director) ?? [];
        siblings.push(group);
        groupsByDirector.set(director, siblings);
      }
    } else if (!rootByChild.has(row)) {
      unparented.push(row);
    }
  }

  if (unparented.length > 0) {
    groups.push({ id: "unparented", orchestrator: null, lanes: unparented });
  }
  return groups.map((group) => {
    const childGroups = group.orchestrator === null ? undefined : groupsByDirector.get(group.orchestrator);
    return childGroups === undefined ? group : { ...group, childGroups };
  });
}

/** What the contract resolver matches on, carrying the row it came from. */
interface ResolvableRow<TAgent> extends FleetResolvableAgent {
  readonly row: TAgent;
}

function resolvableRows<TAgent extends FleetGroupingRow>(rows: readonly TAgent[]): readonly ResolvableRow<TAgent>[] {
  return rows
    .filter((row) => row.isParentStub !== true)
    .map((row) => ({ nodeId: row.machine, agentId: row.id, name: realAgentName(row) ?? "", row,
      agentKind: row.agentKind, sessionId: row.sessionId, cairnAgentId: row.cairnAgentId, cairnAgentIdStatus: row.cairnAgentIdStatus }));
}

function referencedIdentities(rows: readonly FleetGroupingRow[]): readonly FleetParentRef[] {
  const referencesByKey = new Map<string, FleetParentRef>();
  for (const row of rows) {
    referencesByKey.set(rowIdentityKey(row), agentIdentityRef(row));
    if (row.parentRef !== undefined) {
      referencesByKey.set(fleetParentRefKey(row.parentRef), row.parentRef);
    }
  }
  return [...referencesByKey.values()];
}

/**
 * Share parent resolution with sidecar preflight. A missing or ambiguous parent resolves to its
 * stub so the group remains visible without choosing an unverified parent.
 */
function answeringRowByKey<TAgent extends FleetGroupingRow>(rows: readonly TAgent[]): ReadonlyMap<string, TAgent> {
  const candidates = resolvableRows(rows);
  const answering = new Map<string, TAgent>();
  for (const row of rows) {
    if (row.isParentStub === true) {
      answering.set(rowIdentityKey(row), row);
    }
  }
  for (const reference of referencedIdentities(rows)) {
    const idRow = liveRowForId(rows, reference);
    if (idRow !== undefined) {
      answering.set(fleetParentRefKey(reference), idRow);
      continue;
    }
    const resolved = resolveFleetParentRef(candidates, reference);
    if (resolved !== undefined) {
      answering.set(fleetParentRefKey(reference), resolved.row);
    }
  }
  return answering;
}

function linkedDirectors<TAgent extends FleetGroupingRow>(
  rows: readonly TAgent[],
  answering: ReadonlyMap<string, TAgent>,
): ReadonlyMap<TAgent, TAgent> {
  const directors = new Map<TAgent, TAgent>();
  for (const row of rows) {
    if (row.role !== "orchestrator" || row.parentRef === undefined) continue;
    const parent = answering.get(fleetParentRefKey(row.parentRef));
    if (parent?.role === "director") directors.set(row, parent);
  }
  return directors;
}

function nearestRoot<TAgent extends FleetGroupingRow>(
  row: TAgent,
  rowsByIdentityKey: ReadonlyMap<string, TAgent>,
  directorByOrchestrator: ReadonlyMap<TAgent, TAgent>,
): TAgent | undefined {
  const visited = new Set<TAgent>();
  let current = row;
  while (current.parentRef !== undefined && current.role !== "director" && !directorByOrchestrator.has(current)) {
    if (visited.has(current)) {
      return undefined;
    }
    visited.add(current);
    const parent = rowsByIdentityKey.get(fleetParentRefKey(current.parentRef));
    if (parent === undefined) {
      return undefined;
    }
    current = parent;
  }
  return current;
}

function addMissingParentStubs<TAgent extends FleetGroupingRow>(
  rows: readonly TAgent[],
  parentStub: (reference: FleetParentRef, child: TAgent) => TAgent,
): TAgent[] {
  const candidates = resolvableRows(rows);
  // A stub already among the rows answers its own reference, so synthesizing a second one would put
  // two rows on one identity.
  const answeredKeys = new Set(
    rows.filter((row) => row.isParentStub === true).map((row) => rowIdentityKey(row)),
  );
  const parentRows = new Map<string, TAgent>();
  for (const row of rows) {
    if (row.parentRef === undefined || row.role === "director") {
      continue;
    }
    const parentGroupId = fleetParentRefKey(row.parentRef);
    if (answeredKeys.has(parentGroupId)
      || parentRows.has(parentGroupId)
      || liveRowForId(rows, row.parentRef) !== undefined
      || resolveFleetParentRef(candidates, row.parentRef) !== undefined) {
      continue;
    }
    parentRows.set(parentGroupId, parentStub(row.parentRef, row));
  }
  return [...parentRows.values(), ...rows];
}

function liveRowForId<TAgent extends FleetGroupingRow>(rows: readonly TAgent[], parentRef: FleetParentRef): TAgent | undefined {
  if (parentRef.kind !== "id") {
    return undefined;
  }
  const identityKey = fleetParentRefKey(parentRef);
  const matches = rows.filter((row) => row.isParentStub !== true
    && agentIdentityRef(row).kind === "id"
    && rowIdentityKey(row) === identityKey);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * A starting row whose agent has already run a turn: herdr never reported its session, so the row
 * stays sessionless, but is running rather than waiting for its first prompt (CAI-2129).
 */
export function isRunningWithoutSession(row: Pick<LivenessReading<string>, "liveness" | "hasWorked">): boolean {
  return row.liveness === "starting" && row.hasWorked === true;
}

export const startingStuckThresholdSeconds = 120;

/** `cairn setup check` names its agent this way, and watches it itself. */
export const setupCheckAgentNamePrefix = "setup-check-";
export const isSetupCheckAgentName = (name: string): boolean => name.startsWith(setupCheckAgentNamePrefix) && /^[0-9a-f]{20}$/u.test(name.slice(setupCheckAgentNamePrefix.length));

/**
 * A ready agent with no session is at its prompt, not stuck: Codex reports its session only on
 * the first turn, so an unprompted Codex launch stays sessionless indefinitely (CAI-1947).
 */
export function isStartingAgentStuck(
  row: LivenessReading<string> & Readonly<{ startingSeconds?: number | null | undefined }>,
): boolean {
  return row.liveness === "starting"
    && row.inputReady !== true
    && !isRunningWithoutSession(row)
    && row.startingSeconds !== null
    && row.startingSeconds !== undefined
    && row.startingSeconds >= startingStuckThresholdSeconds;
}

// Codex may be idle at its prompt before it has a session (CAI-2160).
export function isReadyWithoutSession(row: LivenessReading<string>): boolean {
  return row.liveness === "starting" && row.inputReady === true && row.hasWorked !== true;
}

/**
 * The liveness a row counts as: a ready sessionless agent as a live idle one, and one that has run a
 * turn as live, since its process is running even though herdr never reported its session.
 */
export function displayedLiveness<TLiveness extends string>(
  row: LivenessReading<TLiveness>,
): TLiveness | "live" | "idle" {
  if (isRunningWithoutSession(row)) {
    return "live";
  }
  return isReadyWithoutSession(row) ? "idle" : row.liveness;
}
