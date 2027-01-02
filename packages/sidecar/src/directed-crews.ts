import type { DatabaseSync } from "node:sqlite";
import { fleetParentRefFromWire, fleetParentRefKey, operatorAskResultSchema, type AgentParentLink } from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";
import type { HarnessSuccessor } from "./harness-successors.ts";

// The shape of a role ref; importing it from sender-identity would make an import loop.
type AgentRoleRef = AgentParentLink["ref"];

export const DIRECTED_CREWS_SCHEMA = "CREATE TABLE IF NOT EXISTS directed_crews (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS directed_crew_marks (name TEXT PRIMARY KEY, record TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS crew_repositories (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL);";

/** A name without a mark is the operator's, also one copied from the config. */
type Mark = Readonly<{ refs: readonly AgentRoleRef[]; added?: Readonly<{ by: string | null; at: string }>; takenOffAt?: string }>;
type CrewAdd = Readonly<{ crew: string; by: string | null; at: string }>;
/** The refs of each live agent that holds a name. */
export type CrewHolders = (name: string) => readonly (readonly AgentRoleRef[])[];
export type CrewChange = Readonly<{ outcome: "done" | "refused"; reason?: string }>;

export type DirectorCrewStore = Readonly<{
  repositories(): readonly string[];
  add(name: string, by: string | null, refs: readonly AgentRoleRef[]): CrewChange;
  remove(name: string): CrewChange;
}>;

const directedSchema = operatorAskResultSchema.shape.result.options[4].shape.directed;
const keyOf = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const REMOVED_REF_PREFIX = ":removed:";
const overlaps = (one: readonly AgentRoleRef[], other: readonly AgentRoleRef[], successor?: HarnessSuccessor) => {
  const key = (ref: AgentRoleRef) => keyOf(successor?.(ref)?.ref ?? ref);
  const keys = new Set(one.map(key));
  return other.some(ref => keys.has(key(ref)));
};

function readMarks(db: DatabaseSync): Map<string, Mark> {
  return new Map(db.prepare("SELECT name, record FROM directed_crew_marks").all()
    .map(row => [String(row.name), JSON.parse(String(row.record)) as Mark]));
}
const writeMark = (db: DatabaseSync, name: string, mark: Mark) => db.prepare(
  "INSERT INTO directed_crew_marks VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET record = excluded.record").run(name, JSON.stringify(mark));
const deleteMark = (db: DatabaseSync, name: string) => db.prepare("DELETE FROM directed_crew_marks WHERE name = ?").run(name);

function readListed(db: DatabaseSync, configured: readonly string[]): string[] {
  // No row until someone changes the list, so an untouched store still restores as unchanged.
  const row = db.prepare("SELECT record FROM directed_crews WHERE id = 1").get();
  return row === undefined ? [...configured] : directedSchema.parse(JSON.parse(String(row.record)));
}
function writeListed(db: DatabaseSync, names: readonly string[]): void {
  db.prepare("INSERT INTO directed_crews VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record").run(JSON.stringify(names));
}
const without = (names: readonly string[], name: string) => names.filter(other => other !== name);

type CrewIdentity = Readonly<{ name: string | undefined; refs: readonly AgentRoleRef[] }>;

function hasRemoval(marks: ReadonlyMap<string, Mark>, agents: readonly CrewIdentity[], successor?: HarnessSuccessor): boolean {
  return [...marks].some(([other, mark]) => mark.takenOffAt !== undefined
    && agents.some(({ name, refs }) => (!other.startsWith(REMOVED_REF_PREFIX) && other === name) || overlaps(mark.refs, refs, successor)));
}

export function crewTakenOff(db: DatabaseSync, agents: readonly CrewIdentity[], successor?: HarnessSuccessor): boolean {
  return hasRemoval(readMarks(db), agents, successor);
}

/** The crews that count now: a name the director added stops counting while another agent holds it. */
export function countingCrews(db: DatabaseSync, configured: readonly string[], holders: CrewHolders, successor?: HarnessSuccessor): string[] {
  const marks = readMarks(db);
  return readListed(db, configured).filter(name => {
    const mark = marks.get(name);
    return mark?.added === undefined || holders(name).every(refs => overlaps(mark.refs, refs, successor));
  });
}

/** Every crew the director added that is still listed, closed ones too. */
export function directorAddedCrews(db: DatabaseSync, configured: readonly string[]): CrewAdd[] {
  const marks = readMarks(db);
  return readListed(db, configured).flatMap(crew => {
    const added = marks.get(crew)?.added;
    return added === undefined ? [] : [{ crew, ...added }];
  });
}

export function setCrewByOperator(db: DatabaseSync, configured: readonly string[], name: string, directed: boolean, holders: CrewHolders, successor?: HarnessSuccessor): void {
  askTransaction(db, () => {
    const listed = readListed(db, configured);
    const marks = readMarks(db);
    const liveRefs = holders(name).flat();
    if (directed) {
      writeListed(db, [...without(listed, name), name]);
      deleteMark(db, name);
      clearRestoredRefs(db, marks, name, liveRefs, successor);
      preserveRemovedRefs(db, marks.get(name), liveRefs, successor);
      return;
    }
    const refs = [...new Map([...(marks.get(name)?.refs ?? []), ...liveRefs].map(ref => [keyOf(ref), ref])).values()];
    // A renamed crew can be listed under two names; those the director added go together.
    const gone = new Set([name, ...listed.filter(other => {
      const mark = marks.get(other);
      return mark?.added !== undefined && overlaps(mark.refs, refs, successor);
    })]);
    writeListed(db, listed.filter(other => !gone.has(other)));
    const takenOffAt = new Date().toISOString();
    for (const off of gone) writeMark(db, off, { refs, takenOffAt });
  });
}

function preserveRemovedRefs(db: DatabaseSync, mark: Mark | undefined, liveRefs: readonly AgentRoleRef[], successor?: HarnessSuccessor): void {
  if (mark?.takenOffAt === undefined) return;
  const { takenOffAt } = mark;
  // A restored name may now belong to a different crew, so keep the previous removal by identity.
  for (const ref of mark.refs) {
    if (!overlaps([ref], liveRefs, successor)) writeMark(db, `${REMOVED_REF_PREFIX}${keyOf(ref)}`, { refs: [ref], takenOffAt });
  }
}

function clearRestoredRefs(db: DatabaseSync, marks: ReadonlyMap<string, Mark>, name: string, refs: readonly AgentRoleRef[], successor?: HarnessSuccessor): void {
  for (const [alias, mark] of marks) {
    if (alias === name || mark.takenOffAt === undefined || !overlaps(mark.refs, refs, successor)) continue;
    const remaining = mark.refs.filter(ref => !overlaps([ref], refs, successor));
    if (remaining.length === 0) deleteMark(db, alias);
    else writeMark(db, alias, { ...mark, refs: remaining });
  }
}

export function addCrewByDirector(db: DatabaseSync, configured: readonly string[], name: string, by: string | null,
  refs: readonly AgentRoleRef[], successor?: HarnessSuccessor): CrewChange {
  return askTransaction(db, () => {
    const marks = readMarks(db);
    const listed = readListed(db, configured);
    const held = marks.get(name);
    if (listed.includes(name) && (held?.added === undefined || overlaps(held.refs, refs, successor))) {
      return { outcome: "done", reason: "already on the list" };
    }
    if (hasRemoval(marks, [{ name, refs }], successor)) {
      return { outcome: "refused", reason: "the operator took this crew off the list" };
    }
    writeListed(db, [...without(listed, name), name]);
    writeMark(db, name, { refs, added: { by, at: new Date().toISOString() } });
    return { outcome: "done" };
  });
}

export function removeCrewByDirector(db: DatabaseSync, configured: readonly string[], name: string): CrewChange {
  return askTransaction(db, () => {
    const listed = readListed(db, configured);
    if (!listed.includes(name)) return { outcome: "done", reason: "not on the list" };
    if (readMarks(db).get(name)?.added === undefined) return { outcome: "refused", reason: "the operator added this crew" };
    writeListed(db, without(listed, name));
    deleteMark(db, name);
    return { outcome: "done" };
  });
}

export function readCrewRepositories(db: DatabaseSync): string[] {
  const row = db.prepare("SELECT record FROM crew_repositories WHERE id = 1").get();
  return row === undefined ? [] : JSON.parse(String(row.record)) as string[];
}

export function writeCrewRepositories(db: DatabaseSync, repositories: readonly string[]): void {
  db.prepare("INSERT INTO crew_repositories VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record")
    .run(JSON.stringify([...new Set(repositories)].sort()));
}
