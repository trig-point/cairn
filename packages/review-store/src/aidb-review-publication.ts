import type { DatabaseSync } from "node:sqlite";
import { isObject } from "./round/format.ts";
import type { AidbReviewPublication, HistoryRow } from "./types.ts";

export function recordAidbPublication(database: DatabaseSync, roundKey: string, publication: AidbReviewPublication): void {
  database.exec(`CREATE TABLE IF NOT EXISTS review_aidb_publication (
    round_key TEXT PRIMARY KEY REFERENCES review_round(round_key) ON DELETE CASCADE,
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json))
  ) STRICT`);
  database.prepare(`INSERT INTO review_aidb_publication VALUES (?, ?)
    ON CONFLICT (round_key) DO UPDATE SET receipt_json = excluded.receipt_json`).run(roundKey, JSON.stringify(publication));
}

function parseReceipt(json: string): AidbReviewPublication {
  const receipt: unknown = JSON.parse(json);
  if (isObject(receipt)) {
    if (receipt.status === "published" && typeof receipt.path === "string" && typeof receipt.sha256 === "string"
        && /^[0-9a-f]{64}$/u.test(receipt.sha256) && typeof receipt.publishedAt === "string") {
      return { status: receipt.status, path: receipt.path, sha256: receipt.sha256, publishedAt: receipt.publishedAt };
    }
    if (receipt.status === "failed" && typeof receipt.error === "string" && typeof receipt.attemptedAt === "string") {
      return { status: receipt.status, error: receipt.error, attemptedAt: receipt.attemptedAt };
    }
  }
  throw new Error("Invalid stored AIDB review receipt");
}

export function aidbReviewFields(database: DatabaseSync, round: HistoryRow<"review_round">, payload: unknown) {
  const exists = database.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'review_aidb_publication' AND type = 'table'").get();
  const receipt = exists && database.prepare("SELECT receipt_json FROM main.review_aidb_publication WHERE round_key = ?").get(round.round_key);
  const first: unknown = isObject(payload) && Array.isArray(payload.runs) ? payload.runs[0] : undefined;
  const runId = isObject(first) && typeof first.runId === "string" ? first.runId : undefined;
  return {
    ...(runId === undefined ? {} : { runId }),
    ...(round.review_service_version == null ? {} : { reviewServiceVersion: round.review_service_version }),
    ...(typeof receipt?.receipt_json === "string" ? { aidbReview: parseReceipt(receipt.receipt_json) } : {}),
  };
}
