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

export const HARNESS_SWITCH_SCHEMA = `CREATE TABLE IF NOT EXISTS harness_switches (
  id TEXT PRIMARY KEY NOT NULL,
  predecessor_key TEXT NOT NULL,
  record TEXT NOT NULL,
  successor_link TEXT
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS harness_switch_link ON harness_switches (predecessor_key) WHERE successor_link IS NOT NULL;`;

const refKey = (ref: FleetParentRefWire) => fleetParentRefKey(fleetParentRefFromWire(ref));
const legacyRefs = ({ ref, name, agentId }: Identity): FleetParentRefWire[] => [
  { kind: "name", node: ref.node, value: name }, { kind: "id", node: ref.node, value: agentId },
];

export function harnessSuccessors(database: () => DatabaseSync | undefined) {
  const links = (): SuccessorLink[] => (database()?.prepare("SELECT successor_link FROM harness_switches WHERE successor_link IS NOT NULL").all() ?? [])
    .map(row => JSON.parse(String(row.successor_link)) as SuccessorLink);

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

  return {
    successor(reference: FleetParentRefWire, child?: StableRef): Identity | undefined {
      return follow(links(), reference, child);
    },
    inboxPredecessors(keys: readonly string[]): string[] {
      const rows = links();
      return rows.flatMap(({ predecessor }) => {
        const successor = follow(rows, predecessor.ref);
        return successor !== undefined && (keys.includes(refKey(successor.ref)) || keys.includes(refKey(successor.sessionRef)))
          ? [refKey(predecessor.ref), refKey(predecessor.sessionRef)] : [];
      });
    },
  };
}

export type HarnessSuccessor = ReturnType<typeof harnessSuccessors>["successor"];
