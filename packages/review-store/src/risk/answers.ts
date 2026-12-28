import type { DatabaseSync } from "node:sqlite";
import { exactTableExists } from "../judge-owner.ts";
import { changeOneReviewRow } from "../write-round.ts";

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
  PRIMARY KEY (repo, commit_sha, base, score_version, rules_version)
) STRICT, WITHOUT ROWID`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Risk answer table is incompatible");

export type RiskAnswerKey = Readonly<{
  /** Lower case. */
  repository: string;
  commit: string;
  /** Empty when the question named none. */
  base: string;
  scoreVersion: number;
  rulesVersion: number;
}>;

export type StoredRiskAnswer = RiskAnswerKey & Readonly<{
  mergeBase: string | null;
  pr: number | null;
  cutOff: string | null;
  askedBy: "panel-start" | "recording";
  answeredAt: string;
  /** Null when an input could not be read; only such an answer is ever replaced. */
  level: "none" | "quick" | "full" | null;
  answer: Readonly<{ reasons: readonly string[]; score?: number; input?: string; causes: readonly string[] }>;
}>;

const keyValues = (key: RiskAnswerKey) => [key.repository, key.commit, key.base, key.scoreVersion, key.rulesVersion] as const;

export function readRiskAnswerWithin(database: DatabaseSync, key: RiskAnswerKey): StoredRiskAnswer | undefined {
  if (!tableExists(database)) return undefined;
  const row = database.prepare(`SELECT merge_base, pr, cut_off, asked_by, answered_at, level, answer_json FROM main.${table}
    WHERE repo = ? AND commit_sha = ? AND base = ? AND score_version = ? AND rules_version = ?`).get(...keyValues(key));
  if (row === undefined) return undefined;
  return {
    ...key, mergeBase: row.merge_base as string | null, pr: row.pr as number | null, cutOff: row.cut_off as string | null,
    askedBy: row.asked_by as StoredRiskAnswer["askedBy"], answeredAt: row.answered_at as string,
    level: row.level as StoredRiskAnswer["level"], answer: JSON.parse(row.answer_json as string) as StoredRiskAnswer["answer"],
  };
}

/** Inside the caller's write transaction; the first write adds the table. */
export function recordRiskAnswerWithin(database: DatabaseSync, row: StoredRiskAnswer): void {
  if (!tableExists(database)) database.exec(definition);
  const stored = readRiskAnswerWithin(database, row);
  if (stored !== undefined && stored.level !== null) return;
  changeOneReviewRow(database.prepare(`INSERT OR REPLACE INTO main.${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    ...keyValues(row), row.mergeBase, row.pr, row.cutOff, row.askedBy, row.answeredAt, row.level, JSON.stringify(row.answer));
}

/** The earliest start or record time of a round and of the rounds it corrects. */
export function earliestRoundTime(database: DatabaseSync, roundKey: string): string | undefined {
  const row = database.prepare(`WITH RECURSIVE chain(key) AS (
      SELECT ? UNION SELECT supersedes_round_key FROM main.review_round JOIN chain ON round_key = chain.key
      WHERE supersedes_round_key IS NOT NULL)
    SELECT MIN(at) AS at FROM (
      SELECT recorded_at AS at FROM main.review_round WHERE round_key IN (SELECT key FROM chain)
      UNION ALL SELECT started_at FROM main.review_seat WHERE round_key IN (SELECT key FROM chain) AND started_at IS NOT NULL)`)
    .get(roundKey);
  return typeof row?.at === "string" ? row.at : undefined;
}
