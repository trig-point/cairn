import type { DatabaseSync } from "node:sqlite";
import { exactTableExists } from "./judge-owner.ts";
import type { RepoLink } from "./repo-key.ts";
import { changeOneReviewRow } from "./write-round.ts";

const table = "review_repository_link";
const definition = `CREATE TABLE ${table} (
  github_id INTEGER NOT NULL PRIMARY KEY,
  present_name TEXT NOT NULL,
  first_name TEXT NOT NULL,
  names_json TEXT NOT NULL
) STRICT`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Repository link table is incompatible");

type Row = { github_id: number; present_name: string; first_name: string; names_json: string };
type Entry = RepoLink & { readonly githubId: number };

export type RepositoryLinkChange =
  | Readonly<{ action: "link"; githubId: number; from: string; to: string }>
  | Readonly<{ action: "forget"; name: string }>;

export type RepositoryLinkResult =
  | Readonly<{ ok: true; status: "recorded" | "already_recorded" | "forgotten" | "not_recorded"; names: readonly string[] }>
  | Readonly<{ ok: false; code: "NAME_TAKEN" | "PRESENT_NAME"; problems: readonly string[] }>;

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function entries(database: DatabaseSync): Entry[] {
  if (!tableExists(database)) return [];
  const rows = database.prepare(`SELECT github_id, present_name, first_name, names_json FROM main.${table} ORDER BY github_id`).all() as Row[];
  return rows.map((row) => ({ githubId: row.github_id, present: row.present_name, first: row.first_name, names: JSON.parse(row.names_json) as string[] }));
}

/** Read in the caller's transaction, with the rows the links join. A database without the table has none. */
export function readRepoLinks(database: DatabaseSync): readonly (RepoLink & Readonly<{ githubId: number }>)[] {
  return entries(database);
}

function store(database: DatabaseSync, { githubId, present, first, names }: Entry): void {
  changeOneReviewRow(database.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?)
    ON CONFLICT (github_id) DO UPDATE SET present_name = excluded.present_name, first_name = excluded.first_name,
      names_json = excluded.names_json`), githubId, present, first, JSON.stringify(names));
}

function link(database: DatabaseSync, githubId: number, from: string, to: string): RepositoryLinkResult {
  if (!tableExists(database)) database.exec(definition);
  const all = entries(database);
  const taken = all.find((entry) => entry.githubId !== githubId && entry.names.some((name) => sameName(name, from) || sameName(name, to)));
  if (taken !== undefined) {
    const name = taken.names.some((known) => sameName(known, from)) ? from : to;
    return { ok: false, code: "NAME_TAKEN", problems: [sameName(name, taken.present)
      ? `${name} is the present name of another repository (${taken.names.join(", ")}); record that repository's rename first`
      : `${name} already belongs to another repository (${taken.names.join(", ")}); forget ${name} first`] };
  }
  const existing = all.find((entry) => entry.githubId === githubId);
  const names = [...existing?.names ?? []];
  for (const name of [from, to]) if (!names.some((known) => sameName(known, name))) names.push(name);
  if (existing !== undefined && existing.present === to && names.length === existing.names.length) {
    return { ok: true, status: "already_recorded", names };
  }
  store(database, { githubId, present: to, first: existing?.first ?? from, names });
  return { ok: true, status: "recorded", names };
}

/** Takes one former name out; the other names stay joined, and a link with one name left is removed. */
function forget(database: DatabaseSync, name: string): RepositoryLinkResult {
  const entry = entries(database).find((candidate) => candidate.names.some((known) => sameName(known, name)));
  if (entry === undefined) return { ok: true, status: "not_recorded", names: [] };
  if (sameName(entry.present, name)) {
    return { ok: false, code: "PRESENT_NAME", problems: [
      `${name} is the present name; forget a former one (${entry.names.filter((known) => !sameName(known, name)).join(", ")})`,
    ] };
  }
  const names = entry.names.filter((known) => !sameName(known, name));
  if (names.length < 2) changeOneReviewRow(database.prepare(`DELETE FROM main.${table} WHERE github_id = ?`), entry.githubId);
  else store(database, { ...entry, first: sameName(entry.first, name) ? names[0]! : entry.first, names });
  return { ok: true, status: "forgotten", names };
}

/** Changes the links inside the caller's write transaction. No stored review is changed. */
export function changeRepositoryLinkWithin(database: DatabaseSync, change: RepositoryLinkChange): RepositoryLinkResult {
  return change.action === "link" ? link(database, change.githubId, change.from, change.to) : forget(database, change.name);
}
