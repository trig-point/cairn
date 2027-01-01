import type { DatabaseSync } from "node:sqlite";
import { fleetParentRefFromWire, fleetParentRefKey, type AgentParentLink, type AgentRole, type FleetParentRefWire } from "@cairn/contract";

type StableRef = AgentParentLink["ref"];

type Identity = Readonly<{
  ref: StableRef;
  sessionRef: StableRef & { kind: "session" };
  agentId: string;
  name: string;
}>;

type Predecessor = Identity & Readonly<{
  folder: string;
  role: AgentRole;
  roleSetter: "operator" | StableRef | null;
  parent: FleetParentRefWire | null;
  ticket: string | null;
  operatorOnly: boolean;
}>;

type SuccessorLink = Readonly<{
  predecessor: Predecessor;
  successor: Identity;
  children: readonly StableRef[];
}>;

type SwitchRecord = Pick<SuccessorLink, "predecessor" | "children">;

export const HARNESS_SWITCH_SCHEMA = `CREATE TABLE IF NOT EXISTS harness_switches (
  id TEXT PRIMARY KEY NOT NULL,
  predecessor_key TEXT NOT NULL,
  record TEXT NOT NULL CHECK (json_valid(record)),
  successor_link TEXT CHECK (successor_link IS NULL OR json_valid(successor_link))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS harness_switch_link ON harness_switches (predecessor_key) WHERE successor_link IS NOT NULL;`;

const refKey = (ref: FleetParentRefWire) => fleetParentRefKey(fleetParentRefFromWire(ref));
const legacyRefs = ({ ref, name, agentId }: Identity): FleetParentRefWire[] => [
  { kind: "name", node: ref.node, value: name }, { kind: "id", node: ref.node, value: agentId },
];

export function harnessSuccessors(database: () => DatabaseSync | undefined) {
  const links = (): SuccessorLink[] => (database()?.prepare("SELECT record, successor_link FROM harness_switches WHERE successor_link IS NOT NULL").all() ?? [])
    .map(row => ({ ...(JSON.parse(String(row.record)) as SwitchRecord), successor: JSON.parse(String(row.successor_link)) as Identity }));

  function follow(rows: readonly SuccessorLink[], reference: FleetParentRefWire, child?: StableRef): Identity | undefined {
    let successor: Identity | undefined;
    const seen = new Set<string>();
    let key = refKey(reference);
    for (;;) {
      if (seen.has(key)) throw new Error("Harness successor cycle");
      seen.add(key);
      const matches = rows.filter(({ predecessor, children }) => refKey(predecessor.ref) === key || refKey(predecessor.sessionRef) === key
        || (child !== undefined && children.some(ref => refKey(ref) === refKey(child)) && legacyRefs(predecessor).some(ref => refKey(ref) === key)));
      const [match] = matches;
      if (matches.length > 1) throw new Error("Ambiguous harness successor");
      if (match === undefined) return successor;
      successor = match.successor;
      key = refKey(successor.ref);
    }
  }

  function predecessors(keys: readonly string[]): StableRef[] {
    const rows = links();
    return rows.flatMap(({ predecessor }) => {
      const successor = follow(rows, predecessor.ref);
      return successor !== undefined && keys.includes(refKey(successor.ref))
        ? [predecessor.ref, predecessor.sessionRef] : [];
    });
  }

  return {
    successor: (reference: FleetParentRefWire, child?: StableRef) => follow(links(), reference, child),
    predecessors: (reference: StableRef) => predecessors([refKey(reference)]),
    inboxPredecessors: (keys: readonly string[]) => predecessors(keys).map(refKey),
  };
}

export type HarnessSuccessor = ReturnType<typeof harnessSuccessors>["successor"];
