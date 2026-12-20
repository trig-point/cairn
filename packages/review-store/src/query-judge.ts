import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { judgeClaimAge } from "./query-review.ts";
import { hostJudgeClock, judgeLeaseAge } from "./judge-owner.ts";

function stored<Kind extends "string" | "number">(value: SQLOutputValue | undefined, kind: Kind, nullable = false) {
  if (typeof value === kind || (nullable && value === null)) return value as (Kind extends "string" ? string : number) | null;
  throw new Error("Invalid stored judge run");
}

/** Each claimed run carries the data host's staleness decision; the execution node never compares clocks. */
export function queryJudgeRuns(database: DatabaseSync, roundKey: string, now: string, clock = hostJudgeClock) {
  const lease = judgeLeaseAge(database, roundKey, clock);
  return database.prepare(`SELECT judge_run_id, round_key, model, effort, cost_usd, cost_status, cost_unavailable, status,
    failure_code, message, recorded_at, updated_at FROM review_judge_run WHERE round_key = ?
    ORDER BY recorded_at, judge_run_id`).all(roundKey).map((run) => ({
    judgeRunId: stored(run.judge_run_id, "string"), roundKey: stored(run.round_key, "string"), model: stored(run.model, "string"),
    effort: stored(run.effort, "string"), costUsd: stored(run.cost_usd, "number"), costStatus: stored(run.cost_status, "string"),
    costUnavailable: stored(run.cost_unavailable, "string", true), status: stored(run.status, "string"),
    failureCode: stored(run.failure_code, "string", true), message: stored(run.message, "string"),
    recordedAt: stored(run.recorded_at, "string"), updatedAt: stored(run.updated_at, "string"),
    stale: run.status === "claimed" &&
      (lease && lease.judgeRunId === run.judge_run_id ? lease : judgeClaimAge(String(run.recorded_at), now)).stale,
  }));
}

export function queryJudgeRoutingCounts(database: DatabaseSync, roundKey: string) {
  // Existing judge replies count only the three original recommendation buckets.
  const row = database.prepare(`WITH latest AS (
      SELECT finding_id, recommended_route,
             ROW_NUMBER() OVER (PARTITION BY finding_id ORDER BY decision_id DESC) AS row_number
        FROM review_finding_routing WHERE round_key = ?
    ), candidates AS (
      SELECT latest.recommended_route FROM review_finding finding
        LEFT JOIN latest ON latest.finding_id = finding.finding_id AND latest.row_number = 1
       WHERE finding.round_key = ?
    )
    SELECT COUNT(*) - COUNT(CASE WHEN recommended_route = 'nit' THEN 1 END) AS candidate_count,
           COALESCE(SUM(CASE WHEN recommended_route = 'publish' THEN 1 ELSE 0 END), 0) AS published,
           COALESCE(SUM(CASE WHEN recommended_route = 'queue' THEN 1 ELSE 0 END), 0) AS queued,
           COALESCE(SUM(CASE WHEN recommended_route = 'suppress' THEN 1 ELSE 0 END), 0) AS suppress_recommended
      FROM candidates`).get(roundKey, roundKey);
  const candidates = row?.candidate_count;
  const published = row?.published;
  const queued = row?.queued;
  const suppressRecommended = row?.suppress_recommended;
  if (typeof candidates !== "number" || typeof published !== "number" || typeof queued !== "number" ||
      typeof suppressRecommended !== "number") throw new Error("Judge routing counts are not numbers");
  const routed = published + queued + suppressRecommended;
  if (routed !== candidates) {
    throw new Error(`judge routing partition mismatch for round '${roundKey}': ` +
      `${String(routed)} routed candidates for ${String(candidates)} findings`);
  }
  return { published, queued, suppressRecommended };
}
