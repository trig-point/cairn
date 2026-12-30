import type { DatabaseSync } from "node:sqlite";
import type { RiskWrongInput } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "../judge-owner.ts";
import { repoDisplaySpellings, storedRepoCounts } from "../repo-key.ts";
import { readRepoLinks } from "../repository-links.ts";
import { changeOneReviewRow } from "../write-round.ts";
import type { Assessment } from "./assess.ts";

const table = "review_risk_answer";
const definition = `CREATE TABLE ${table} (
  repo TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  base TEXT NOT NULL,
  score_version INTEGER NOT NULL,
  rules_version INTEGER NOT NULL,
  merge_base TEXT,
  pr INTEGER,
  cut_off TEXT,
  asked_by TEXT NOT NULL,
  answered_at TEXT NOT NULL,
  level TEXT,
  answer_json TEXT NOT NULL,
  PRIMARY KEY (repo, commit_sha, score_version, rules_version)
) STRICT, WITHOUT ROWID`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Risk answer table is incompatible");
const scopedTable = "review_risk_pull_answer";
const scopedDefinition = definition.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${scopedTable}`)
  .replace("PRIMARY KEY (repo, commit_sha, score_version, rules_version)",
    "PRIMARY KEY (repo, pr, commit_sha, base, merge_base, score_version, rules_version)");
const scopedExists = (database: DatabaseSync) => exactTableExists(database, scopedTable, scopedDefinition, "Pull risk answer table is incompatible");

export type RiskAnswerKey = Readonly<{
  /** Lower case. */
  repository: string;
  commit: string;
  scoreVersion: number;
  rulesVersion: number;
  scope?: RiskScope | undefined;
}>;

type RiskScope = Readonly<{ pr: number; targetBranch: string; mergeBase: string }>;

export type StoredRiskAnswer = RiskAnswerKey & Readonly<{
  /** The first asker's base; empty when it named none. */
  base: string;
  mergeBase: string | null;
  pr: number | null;
  cutOff: string | null;
  askedBy: "panel-start" | "recording";
  answeredAt: string;
  /** Null when an input could not be read; only such an answer is ever replaced. */
  level: "none" | "quick" | "full" | null;
  answer: Readonly<{ reasons: readonly string[]; score?: number; facts?: Assessment["facts"]; baseCommit?: string; places?: Assessment["places"]; fromHead?: true; input?: string; causes: readonly string[]; attempts?: number; retryAt?: string }>;
}>;

const keyValues = (key: RiskAnswerKey) => [key.repository, key.commit, key.scoreVersion, key.rulesVersion] as const;
const columns = "repo, commit_sha, score_version, rules_version, base, merge_base, pr, cut_off, asked_by, answered_at, level, answer_json";

const stored = (row: Record<string, unknown>, scope?: RiskScope): StoredRiskAnswer => ({
  repository: row.repo as string, commit: row.commit_sha as string, scoreVersion: row.score_version as number, rulesVersion: row.rules_version as number,
  base: row.base as string, mergeBase: row.merge_base as string | null, pr: row.pr as number | null, cutOff: row.cut_off as string | null,
  askedBy: row.asked_by as StoredRiskAnswer["askedBy"], answeredAt: row.answered_at as string,
  level: row.level as StoredRiskAnswer["level"], answer: JSON.parse(row.answer_json as string) as StoredRiskAnswer["answer"],
  ...(scope && { scope }),
});

export function readRiskAnswerWithin(database: DatabaseSync, key: RiskAnswerKey): StoredRiskAnswer | undefined {
  const { scope } = key;
  if (scope !== undefined) {
    if (!scopedExists(database)) return undefined;
    const row = database.prepare(`SELECT ${columns} FROM main.${scopedTable}
      WHERE repo = ? AND commit_sha = ? AND score_version = ? AND rules_version = ? AND pr = ? AND base = ? AND merge_base = ?`)
      .get(...keyValues(key), scope.pr, scope.targetBranch, scope.mergeBase);
    return row === undefined ? undefined : stored(row, scope);
  }
  if (!tableExists(database)) return undefined;
  const row = database.prepare(`SELECT ${columns} FROM main.${table}
    WHERE repo = ? AND commit_sha = ? AND score_version = ? AND rules_version = ?`).get(...keyValues(key));
  return row === undefined ? undefined : stored(row);
}

/** Inside the caller's write transaction; the first write adds the table. */
export function recordRiskAnswerWithin(database: DatabaseSync, row: StoredRiskAnswer): void {
  if (!tableExists(database)) database.exec(definition);
  const { scope } = row;
  if (scope !== undefined) {
    if (row.pr !== scope.pr || row.base !== scope.targetBranch || row.mergeBase !== scope.mergeBase) {
      throw new Error("Risk answer provenance does not match its key");
    }
    if (!scopedExists(database)) database.exec(scopedDefinition);
  }
  if (row.pr !== null) numberChangeWithin(database, row.repository, row.pr);
  const held = readRiskAnswerWithin(database, row);
  if (held?.level != null && held.answer.fromHead !== true) return;
  const destination = scope === undefined ? table : scopedTable;
  changeOneReviewRow(database.prepare(`INSERT OR REPLACE INTO main.${destination} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    row.repository, row.commit, row.base, row.scoreVersion, row.rulesVersion, row.mergeBase, row.pr, row.cutOff, row.askedBy, row.answeredAt, row.level, JSON.stringify(row.answer));
}

/** The earliest seat start or record time of any stored round on the commit. */
export function earliestRoundTime(database: DatabaseSync, commit: string): string | undefined {
  const row = database.prepare(`WITH on_commit AS (
      SELECT round_key, recorded_at FROM main.review_round WHERE lower(target_ref) = ?1 OR lower(target_ref) LIKE '%@' || ?1)
    SELECT MIN(at) AS at FROM (
      SELECT recorded_at AS at FROM on_commit
      UNION ALL SELECT started_at FROM main.review_seat WHERE round_key IN (SELECT round_key FROM on_commit) AND started_at IS NOT NULL)`)
    .get(commit);
  return typeof row?.at === "string" ? row.at : undefined;
}

// A change's number is its row ID here, so it stays the same for good.
const numbers = "review_risk_change";
const numbersDefinition = `CREATE TABLE ${numbers} (
  number INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  UNIQUE (repo, pr)
) STRICT`;
const wrong = "review_risk_wrong";
const wrongDefinition = `CREATE TABLE ${wrong} (
  number INTEGER PRIMARY KEY,
  level TEXT NOT NULL,
  words TEXT NOT NULL,
  said_at TEXT NOT NULL
) STRICT`;
const present = (database: DatabaseSync, name: string, sql: string) => exactTableExists(database, name, sql, `${name} is incompatible`);

/** Rows the replay leaves out: review-bot sweeps and relays are no panel. */
export const botRound = /^(backfill:|bots-|bot-review:)|:bot|\(bot\)/u;

export type Spell = (repository: string) => string;

/** One lower-case name for a repository across renames and short names, also for names no round has. */
export function repositorySpelling(database: DatabaseSync, others: readonly string[]): Spell {
  const counts = storedRepoCounts(database);
  for (const name of others) if (!counts.has(name)) counts.set(name, 0);
  const display = repoDisplaySpellings(counts, readRepoLinks(database));
  const lower = new Map([...display].map(([held, shown]) => [held.toLowerCase(), shown.toLowerCase()]));
  return (repository) => lower.get(repository.toLowerCase()) ?? repository.toLowerCase();
}

function numberChangeWithin(database: DatabaseSync, repository: string, pr: number): void {
  if (!present(database, numbers, numbersDefinition)) {
    database.exec(numbersDefinition);
    database.exec(`INSERT OR IGNORE INTO main.${numbers} (repo, pr) SELECT repo, pr FROM main.${table} WHERE pr IS NOT NULL ORDER BY answered_at`);
  }
  const rows = database.prepare(`SELECT repo FROM main.${numbers} WHERE pr = ?`).all(pr) as { repo: string }[];
  const spell = repositorySpelling(database, [repository, ...rows.map((row) => row.repo)]);
  if (rows.some((row) => spell(row.repo) === spell(repository))) return;
  database.prepare(`INSERT INTO main.${numbers} (repo, pr) VALUES (?, ?)`).run(spell(repository), pr);
}

/** A change gets its number with its first panel round, answered or not. */
export function numberRoundWithin(database: DatabaseSync, repository: string, pr: number | null, label: string): void {
  // Without the answer table the service has never run here, and no report starts before it.
  if (pr !== null && !botRound.test(label) && repository.includes("/") && tableExists(database)) numberChangeWithin(database, repository, pr);
}

/** By \`repo#pr\`. */
export function readChangeNumbers(database: DatabaseSync): Map<string, number> {
  if (!present(database, numbers, numbersDefinition)) return new Map();
  const rows = database.prepare(`SELECT number, repo, pr FROM main.${numbers}`).all() as { number: number; repo: string; pr: number }[];
  return new Map(rows.map((row) => [`${row.repo}#${row.pr}`, row.number]));
}

/** Prefer answers scoped to a pull request, then the newest versions and answers. */
export function readRiskAnswers(database: DatabaseSync): StoredRiskAnswer[] {
  if (!tableExists(database)) return [];
  const exact = scopedExists(database) ? database.prepare(`SELECT ${columns} FROM main.${scopedTable}`).all().map((row) => stored(row, {
    pr: row.pr as number, targetBranch: row.base as string, mergeBase: row.merge_base as string,
  })) : [];
  return [...database.prepare(`SELECT ${columns} FROM main.${table}`).all().map((row) => stored(row)), ...exact]
    .sort((left, right) => Number(right.scope !== undefined) - Number(left.scope !== undefined) ||
      right.scoreVersion - left.scoreVersion || right.rulesVersion - left.rulesVersion || Date.parse(right.answeredAt) - Date.parse(left.answeredAt));
}

export type WrongCall = Readonly<{ number: number; level: string; words: string; saidAt: string }>;

export function readWrongCalls(database: DatabaseSync): WrongCall[] {
  if (!present(database, wrong, wrongDefinition)) return [];
  return database.prepare(`SELECT number, level, words, said_at AS saidAt FROM main.${wrong} ORDER BY number`).all() as WrongCall[];
}

/** Every number of the numbered change, the older first; a rename can have left it two. */
function numbersOfChange(database: DatabaseSync, number: number): number[] {
  if (!present(database, numbers, numbersDefinition)) return [];
  const rows = database.prepare(`SELECT number, repo, pr FROM main.${numbers}
    WHERE pr = (SELECT pr FROM main.${numbers} WHERE number = ?) ORDER BY number`).all(number) as { number: number; repo: string; pr: number }[];
  const spell = repositorySpelling(database, rows.map((row) => row.repo));
  const named = rows.find((row) => row.number === number);
  return named === undefined ? [] : rows.filter((row) => spell(row.repo) === spell(named.repo)).map((row) => row.number);
}

/** A second call for a change replaces the first; without a level it is taken back. */
export function recordWrongCallWithin(database: DatabaseSync, call: RiskWrongInput, saidAt: string) {
  const own = numbersOfChange(database, call.number);
  const [number] = own;
  if (number === undefined) return { ok: false as const, code: "NO_SUCH_CHANGE" as const, problems: [`No change has the number ${call.number}`] };
  if (!present(database, wrong, wrongDefinition)) database.exec(wrongDefinition);
  database.prepare(`DELETE FROM main.${wrong} WHERE number IN (SELECT value FROM json_each(?))`).run(JSON.stringify(own));
  if (!call.takeBack) database.prepare(`INSERT INTO main.${wrong} VALUES (?, ?, ?, ?)`).run(number, call.level!, call.words!, saidAt);
  return { ok: true as const, status: call.takeBack ? "taken-back" as const : "recorded" as const, number };
}
