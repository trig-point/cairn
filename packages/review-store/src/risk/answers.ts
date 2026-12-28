import type { DatabaseSync } from "node:sqlite";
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
  answer: Readonly<{ reasons: readonly string[]; score?: number; facts?: Assessment["facts"]; baseCommit?: string; input?: string; causes: readonly string[] }>;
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
