import type { DatabaseSync } from "node:sqlite";
import type { RiskWrongInput } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "../judge-owner.ts";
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

export type RiskAnswerKey = Readonly<{
  /** Lower case. */
  repository: string;
  commit: string;
  scoreVersion: number;
  rulesVersion: number;
}>;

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
  answer: Readonly<{ reasons: readonly string[]; score?: number; facts?: Assessment["facts"]; baseCommit?: string; places?: Assessment["places"]; fromHead?: true; input?: string; causes: readonly string[] }>;
}>;

const keyValues = (key: RiskAnswerKey) => [key.repository, key.commit, key.scoreVersion, key.rulesVersion] as const;

export function readRiskAnswerWithin(database: DatabaseSync, key: RiskAnswerKey): StoredRiskAnswer | undefined {
  if (!tableExists(database)) return undefined;
  const row = database.prepare(`SELECT base, merge_base, pr, cut_off, asked_by, answered_at, level, answer_json FROM main.${table}
    WHERE repo = ? AND commit_sha = ? AND score_version = ? AND rules_version = ?`).get(...keyValues(key));
  if (row === undefined) return undefined;
  return {
    ...key, base: row.base as string, mergeBase: row.merge_base as string | null, pr: row.pr as number | null, cutOff: row.cut_off as string | null,
    askedBy: row.asked_by as StoredRiskAnswer["askedBy"], answeredAt: row.answered_at as string,
    level: row.level as StoredRiskAnswer["level"], answer: JSON.parse(row.answer_json as string) as StoredRiskAnswer["answer"],
  };
}

/** Inside the caller's write transaction; the first write adds the table. */
export function recordRiskAnswerWithin(database: DatabaseSync, row: StoredRiskAnswer): void {
  if (!tableExists(database)) database.exec(definition);
  numberChanges(database, row);
  const stored = readRiskAnswerWithin(database, row);
  if (stored !== undefined && stored.level !== null) return;
  changeOneReviewRow(database.prepare(`INSERT OR REPLACE INTO main.${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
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

function numberChanges(database: DatabaseSync, row: StoredRiskAnswer): void {
  if (!present(database, numbers, numbersDefinition)) {
    database.exec(numbersDefinition);
    database.exec(`INSERT OR IGNORE INTO main.${numbers} (repo, pr) SELECT repo, pr FROM main.${table} WHERE pr IS NOT NULL ORDER BY answered_at`);
  }
  if (row.pr !== null) database.prepare(`INSERT OR IGNORE INTO main.${numbers} (repo, pr) VALUES (?, ?)`).run(row.repository, row.pr);
}

/** By \`repo#pr\`. */
export function readChangeNumbers(database: DatabaseSync): Map<string, number> {
  if (!present(database, numbers, numbersDefinition)) return new Map();
  const rows = database.prepare(`SELECT number, repo, pr FROM main.${numbers}`).all() as { number: number; repo: string; pr: number }[];
  return new Map(rows.map((row) => [`${row.repo}#${row.pr}`, row.number]));
}

/** Every stored answer, the newest rules last. */
export function readRiskAnswers(database: DatabaseSync): StoredRiskAnswer[] {
  if (!tableExists(database)) return [];
  const rows = database.prepare(`SELECT repo, commit_sha, score_version, rules_version FROM main.${table}
    ORDER BY score_version DESC, rules_version DESC, cut_off`).all() as { repo: string; commit_sha: string; score_version: number; rules_version: number }[];
  return rows.map((row) => readRiskAnswerWithin(database,
    { repository: row.repo, commit: row.commit_sha, scoreVersion: row.score_version, rulesVersion: row.rules_version })!);
}

export type WrongCall = Readonly<{ number: number; level: string; words: string; saidAt: string }>;

export function readWrongCalls(database: DatabaseSync): WrongCall[] {
  if (!present(database, wrong, wrongDefinition)) return [];
  return database.prepare(`SELECT number, level, words, said_at AS saidAt FROM main.${wrong} ORDER BY number`).all() as WrongCall[];
}

/** A second call for a change replaces the first; without a level it is taken back. */
export function recordWrongCallWithin(database: DatabaseSync, call: RiskWrongInput, saidAt: string) {
  const { number } = call;
  if (!present(database, numbers, numbersDefinition) || !database.prepare(`SELECT 1 FROM main.${numbers} WHERE number = ?`).get(number)) {
    return { ok: false as const, code: "NO_SUCH_CHANGE" as const, problems: [`No change has the number ${number}`] };
  }
  if (!present(database, wrong, wrongDefinition)) database.exec(wrongDefinition);
  if (call.takeBack) database.prepare(`DELETE FROM main.${wrong} WHERE number = ?`).run(number);
  else database.prepare(`INSERT OR REPLACE INTO main.${wrong} VALUES (?, ?, ?, ?)`).run(number, call.level!, call.words!, saidAt);
  return { ok: true as const, status: call.takeBack ? "taken-back" as const : "recorded" as const, number };
}
