import type { DatabaseSync } from "node:sqlite";
import { fleetParentRefFromWire, fleetParentRefKey, type AgentParentLink } from "@cairn/contract";
import { askTransaction } from "./ask-transaction.ts";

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

const keyOf = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
const overlaps = (one: readonly AgentRoleRef[], other: readonly AgentRoleRef[]) => {
  const keys = new Set(one.map(keyOf));
  return other.some(ref => keys.has(keyOf(ref)));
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
  return row === undefined ? [...configured] : JSON.parse(String(row.record)) as string[];
}
function writeListed(db: DatabaseSync, names: readonly string[]): void {
  db.prepare("INSERT INTO directed_crews VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record").run(JSON.stringify(names));
}
const without = (names: readonly string[], name: string) => names.filter(other => other !== name);

/** The crews that count now: a name the director added stops counting while another agent holds it. */
export function countingCrews(db: DatabaseSync, configured: readonly string[], holders: CrewHolders): string[] {
  const marks = readMarks(db);
  return readListed(db, configured).filter(name => {
    const mark = marks.get(name);
    return mark?.added === undefined || holders(name).every(refs => overlaps(mark.refs, refs));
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

export function setCrewByOperator(db: DatabaseSync, configured: readonly string[], name: string, directed: boolean, holders: CrewHolders): void {
  askTransaction(db, () => {
    const rest = without(readListed(db, configured), name);
    writeListed(db, directed ? [...rest, name] : rest);
    if (directed) {
      deleteMark(db, name);
      return;
    }
    const live = holders(name);
    const refs = [...readMarks(db).get(name)?.refs ?? [], ...(live.length === 1 ? live[0]! : [])];
    writeMark(db, name, { refs, takenOffAt: new Date().toISOString() });
  });
}

export function addCrewByDirector(db: DatabaseSync, configured: readonly string[], name: string, by: string | null,
  refs: readonly AgentRoleRef[]): CrewChange {
  return askTransaction(db, () => {
    const marks = readMarks(db);
    if ([...marks].some(([other, mark]) => mark.takenOffAt !== undefined && (other === name || overlaps(mark.refs, refs)))) {
      return { outcome: "refused", reason: "the operator took this crew off the list" };
    }
    const listed = readListed(db, configured);
    const held = marks.get(name);
    if (listed.includes(name) && (held?.added === undefined || overlaps(held.refs, refs))) {
      return { outcome: "done", reason: "already on the list" };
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
