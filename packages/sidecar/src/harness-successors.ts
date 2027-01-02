import type { DatabaseSync, StatementSync } from "node:sqlite";
import { fleetParentRefFromWire, fleetParentRefKey, stableAgentRef, supportedAgentKindFor, type AgentParentLink, type AgentRole, type FleetParentRefWire, type SupportedAgentKind } from "@cairn/contract";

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

type SwitchRecord = Readonly<{
  predecessor: Predecessor;
  children: readonly StableRef[];
  handedOverAt?: string;
}>;

export const HARNESS_SWITCH_SCHEMA = `CREATE TABLE IF NOT EXISTS harness_switches (
  id TEXT PRIMARY KEY NOT NULL,
  predecessor_key TEXT NOT NULL,
  record TEXT NOT NULL CHECK (json_valid(record)),
  successor_link TEXT CHECK (successor_link IS NULL OR json_valid(successor_link))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS harness_switch_link ON harness_switches (predecessor_key) WHERE successor_link IS NOT NULL;`;

const refKey = (ref: FleetParentRefWire) => fleetParentRefKey(fleetParentRefFromWire(ref));

type LookupRef = FleetParentRefWire | { kind: "legacy-session"; node: string; value: string };
type SavedLink = SwitchRecord & { id: string; successor: Identity | null };
type Snapshot = Readonly<{ rows: readonly SavedLink[]; skippedKeys: ReadonlySet<string>; skippedRows: ReadonlyMap<string, string> }>;
type ChildRefs = StableRef | readonly StableRef[];
type ReplacementRef = StableRef | string;
type SuccessorLookup = (reference: LookupRef, child?: ChildRefs) => Identity | undefined;

export function switchRefs(agent: Parameters<typeof stableAgentRef>[0]): StableRef[] {
  const primary = stableAgentRef(agent);
  if (primary === undefined) return [];
  if (primary.kind === "session") return [primary];
  const session = stableAgentRef({ nodeId: agent.nodeId, agentKind: agent.agentKind, sessionId: agent.sessionId });
  return session === undefined ? [primary] : [primary, session];
}

function validRef(ref: unknown): ref is StableRef {
  return typeof ref === "object" && ref !== null && "kind" in ref && "node" in ref && "value" in ref
    && (ref.kind === "cairn" || ref.kind === "session") && typeof ref.node === "string" && typeof ref.value === "string";
}

function identityRefs(identity: unknown): StableRef[] {
  if (typeof identity !== "object" || identity === null) return [];
  return ["ref" in identity ? identity.ref : undefined, "sessionRef" in identity ? identity.sessionRef : undefined].filter(validRef);
}

const savedColumnKey = (ref: LookupRef) => `${ref.node}\u0000${ref.kind}\u0000${ref.value}`;
const lookupKey = (ref: LookupRef) => ref.kind === "legacy-session" ? savedColumnKey(ref) : refKey(ref);
const skippedRef = (snapshot: Snapshot, ref: LookupRef) => snapshot.skippedKeys.has(lookupKey(ref)) || snapshot.skippedKeys.has(savedColumnKey(ref));

function sessionOf(identity: Identity): string {
  const { ref, sessionRef } = identity;
  const session: unknown = JSON.parse(sessionRef.value);
  if (!validRef(ref) || sessionRef.kind !== "session" || sessionRef.node !== ref.node || !Array.isArray(session) || session.length !== 2
    || typeof session[0] !== "string" || supportedAgentKindFor(session[0]) === undefined || typeof session[1] !== "string" || !session[1]
    || (ref.kind === "session" && ref.value !== sessionRef.value)) throw new Error("Invalid harness switch identity");
  return session[1];
}

export type DirectPredecessorResult = Readonly<{ kind: "none" } | { kind: "unreadable" }
  | { kind: "found"; nodeId: string; vendor: SupportedAgentKind; sessionId: string; agentId: string; operatorOnly: boolean; handedOverAt: string }>;
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const validUtcIso = (value: unknown): value is string => typeof value === "string" && UTC_ISO.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString().slice(0, 19) === value.slice(0, 19);
const matchesSuccessor = (successor: Identity, keys: readonly string[]): boolean => keys.includes(refKey(successor.ref))
  || ((successor.ref.kind === "session" || !keys.some(key => key.includes("::cairn:"))) && keys.includes(refKey(successor.sessionRef)));

const cache = new WeakMap<DatabaseSync, { version: StatementSync; read: StatementSync; stamp?: string; snapshot?: string; loaded?: Snapshot }>();
const unread = new WeakSet<DatabaseSync>();
const owns = (identity: Identity, key: string) => refKey(identity.ref) === key || refKey(identity.sessionRef) === key;
const sameIdentity = (left: Identity, right: Identity) => refKey(left.ref) === refKey(right.ref)
  || ((left.ref.kind === "session" || right.ref.kind === "session") && refKey(left.sessionRef) === refKey(right.sessionRef));

function chain(rows: readonly SavedLink[], start: SavedLink): SavedLink[] | "conflict" | "cycle" {
  const steps: SavedLink[] = [];
  let next: SavedLink | undefined = start;
  while (next?.successor) {
    if (steps.includes(next)) return "cycle";
    steps.push(next);
    const successor: Identity = next.successor;
    const candidates = rows.filter(row => row.successor !== null && sameIdentity(row.predecessor, successor));
    if (candidates.length > 1) return "conflict";
    [next] = candidates;
  }
  return steps;
}

function load(records: ReturnType<StatementSync["all"]>, previous: Snapshot | undefined, report: (error: Error) => void): Snapshot {
  const skippedKeys = new Set<string>();
  const skippedRows = new Map<string, string>();
  const skip = (id: string, signature: string, refs: readonly StableRef[]): boolean => {
    for (const ref of refs) skippedKeys.add(refKey(ref));
    skippedRows.set(id, signature);
    return previous?.skippedRows.get(id) !== signature;
  };
  const signatures = new Map<string, string>();
  const rows = records.flatMap(row => {
    const id = String(row.id), columnKey = String(row.predecessor_key);
    const signature = JSON.stringify([columnKey, row.record, row.successor_link]);
    signatures.set(id, signature);
    let refs: StableRef[] = [];
    try {
      const successor = row.successor_link === null ? null : JSON.parse(String(row.successor_link)) as Identity;
      refs = identityRefs(successor);
      const { predecessor, children, handedOverAt } = JSON.parse(String(row.record)) as SwitchRecord;
      refs.push(...identityRefs(predecessor));
      sessionOf(predecessor);
      if (!Array.isArray(children) || !children.every(validRef)) throw new Error("Invalid switch children");
      if (row.successor_link !== null) {
        if (successor === null) throw new Error("Missing harness successor identity");
        sessionOf(successor);
      }
      return [{ id, columnKey, predecessor, children, ...(handedOverAt === undefined ? {} : { handedOverAt }), successor }];
    } catch (cause) {
      skippedKeys.add(columnKey);
      if (skip(id, signature, refs)) report(new Error(`Skipped harness switch ${id}`, { cause }));
      return [];
    }
  });
  const usable = rows.filter(row => {
    if (chain(rows, row) !== "cycle") return true;
    skippedKeys.add(row.columnKey);
    if (skip(row.id, `cycle:${signatures.get(row.id)}`, [...identityRefs(row.predecessor), ...identityRefs(row.successor)])) {
      report(new Error(`Skipped cyclic harness switch ${row.id}`));
    }
    return false;
  });
  return { rows: usable, skippedKeys, skippedRows };
}

export function harnessSuccessors(database: () => DatabaseSync | undefined, report: (error: Error) => void = console.error) {
  let openFailed = false;
  const readLinks = (): Snapshot | undefined => {
    let db: DatabaseSync | undefined;
    try {
      db = database();
      openFailed = false;
      if (db === undefined) return undefined;
      let saved = cache.get(db);
      if (saved === undefined) {
        saved = { version: db.prepare("SELECT data_version || ':' || schema_version || ':' || total_changes() AS stamp FROM pragma_data_version, pragma_schema_version"),
          read: db.prepare("SELECT id, predecessor_key, record, successor_link FROM harness_switches") };
        cache.set(db, saved);
      }
      const stamp = String(saved.version.get()?.stamp);
      if (stamp === saved.stamp) { unread.delete(db); return saved.loaded; }
      const records = saved.read.all(), snapshot = JSON.stringify(records);
      const loaded = snapshot === saved.snapshot && saved.loaded !== undefined ? saved.loaded : load(records, saved.loaded, report);
      if (!db.isTransaction) Object.assign(saved, { loaded, snapshot, stamp });
      unread.delete(db);
      return loaded;
    } catch (cause) {
      if (db === undefined ? !openFailed : !unread.has(db)) report(new Error("Could not read harness switches", { cause }));
      if (db === undefined) openFailed = true;
      else unread.add(db);
      return undefined;
    }
  };
  const links = (): readonly SavedLink[] => readLinks()?.rows ?? [];

  function matches(rows: readonly SavedLink[], ref: LookupRef, child: ChildRefs = []): SavedLink[] {
    if (ref.kind === "legacy-session") return rows.filter(({ predecessor }) => predecessor.ref.node === ref.node && sessionOf(predecessor) === ref.value);
    const key = refKey(ref);
    const childKeys = ("kind" in child ? [child] : child).map(refKey);
    return rows.filter(({ predecessor, children }) => owns(predecessor, key)
      || (ref.node === predecessor.ref.node && children.some(candidate => childKeys.includes(refKey(candidate)))
        && ((ref.kind === "name" && ref.value === predecessor.name) || (ref.kind === "id" && ref.value === predecessor.agentId))));
  }

  function follow(rows: readonly SavedLink[], candidates: readonly SavedLink[]): Identity | undefined {
    return candidates.map(row => chain(rows, row)).find((path): path is SavedLink[] => Array.isArray(path)
      && candidates.every(candidate => path.includes(candidate)))?.at(-1)?.successor ?? undefined;
  }

  function successorFor(rows: readonly SavedLink[], ref: LookupRef, child?: ChildRefs): Identity | undefined {
    return follow(rows, matches(rows, ref, child).filter(row => row.successor !== null));
  }

  function predecessors(keys: readonly string[]): StableRef[][] {
    const rows = links();
    return rows.flatMap(({ predecessor }) => {
      const candidates = rows.filter(row => row.successor !== null && sameIdentity(row.predecessor, predecessor));
      const successor = follow(rows, candidates);
      return successor !== undefined && keys.includes(refKey(successor.ref)) ? [[predecessor.ref, predecessor.sessionRef]] : [];
    });
  }

  const successor = Object.assign(
    (reference: LookupRef, child?: ChildRefs) => successorFor(links(), reference, child),
    {
      snapshot: () => {
        let rows: readonly SavedLink[] | undefined;
        return (reference: LookupRef, child?: ChildRefs) => successorFor(rows ??= links(), reference, child);
      },
    },
  );

  function statusFor(snapshot: Snapshot | undefined, references: readonly ReplacementRef[]): "current" | "replaced" | "unreadable" {
    const keys = references.map(ref => typeof ref === "string" ? ref : refKey(ref));
    if (snapshot?.rows.some(row => row.successor !== null && keys.some(key => owns(row.predecessor, key)))) return "replaced";
    return snapshot === undefined || references.some(ref => typeof ref === "string" ? snapshot.skippedKeys.has(ref) : skippedRef(snapshot, ref)) ? "unreadable" : "current";
  }

  return {
    successor,
    readSuccessor(reference: LookupRef, child?: ChildRefs) {
      const snapshot = readLinks();
      const failed = snapshot === undefined || skippedRef(snapshot, reference);
      return { value: failed ? undefined : successorFor(snapshot.rows, reference, child), failed };
    },
    replacementStatus: Object.assign((references: readonly ReplacementRef[]) => statusFor(readLinks(), references), {
      snapshot: () => {
        const snapshot = readLinks();
        return (references: readonly ReplacementRef[]) => statusFor(snapshot, references);
      },
    }),
    pending(reference: LookupRef) {
      const rows = links(), current = successorFor(rows, reference);
      return (current === undefined ? matches(rows, reference)
        : rows.filter(({ predecessor }) => sameIdentity(predecessor, current)))
        .some(row => row.successor === null);
    },
    predecessors: (reference: StableRef) => predecessors([refKey(reference)]).flat(),
    inboxPredecessors: (keys: readonly string[]) => predecessors(keys).map(refs => refs.map(refKey)),
    directPredecessor: (references: readonly StableRef[]): DirectPredecessorResult => {
      const snapshot = readLinks();
      if (snapshot === undefined || references.some(ref => skippedRef(snapshot, ref))) return { kind: "unreadable" };
      const matched = snapshot.rows.filter(row => row.successor !== null && matchesSuccessor(row.successor, references.map(refKey)));
      if (matched.length === 0) return { kind: "none" };
      const found = matched[0]!;
      if (matched.length > 1 || typeof found.predecessor.operatorOnly !== "boolean" || !validUtcIso(found.handedOverAt)) return { kind: "unreadable" };
      const [kind, sessionId] = JSON.parse(found.predecessor.sessionRef.value) as [string, string];
      const vendor = supportedAgentKindFor(kind);
      if (vendor === undefined) return { kind: "unreadable" };
      return { kind: "found", nodeId: found.predecessor.sessionRef.node, vendor, sessionId, agentId: typeof found.predecessor.agentId === "string" ? found.predecessor.agentId : "", operatorOnly: found.predecessor.operatorOnly, handedOverAt: found.handedOverAt };
    },
  };
}

export type HarnessSuccessor = SuccessorLookup & Readonly<{
  snapshot?: () => SuccessorLookup;
}>;
