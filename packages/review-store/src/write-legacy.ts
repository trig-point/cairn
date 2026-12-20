import type { DatabaseSync } from "node:sqlite";
import { isISO8601DateTime } from "@cairn/contract/review-panel";
import { changeOneReviewRow } from "./write-round.ts";

export type LegacyReactivationResult =
  | { readonly ok: true; readonly status: "reactivated"; readonly fromBatchId: number; readonly activeBatchId: number }
  | { readonly ok: false; readonly code: "LEGACY_CONFLICT" | "BAD_INPUT"; readonly problems: readonly string[] };

export function validLegacyBatchId(targetBatchId: number): boolean {
  return Number.isSafeInteger(targetBatchId) && targetBatchId >= 1;
}

export function invalidLegacyReactivation() {
  return { ok: false, code: "BAD_INPUT", problems: ["A positive batch ID and ISO-8601 timestamp are required"] } as const;
}

function conflict(problem: string): LegacyReactivationResult {
  return { ok: false, code: "LEGACY_CONFLICT", problems: [problem] };
}

export function reactivateLegacyWithin(database: DatabaseSync, targetBatchId: number, timestamp: string): LegacyReactivationResult {
  if (!validLegacyBatchId(targetBatchId) || !isISO8601DateTime(timestamp)) return invalidLegacyReactivation();

  const active = database.prepare("SELECT batch_id FROM review_legacy_batch WHERE superseded_by IS NULL").all();
  if (active.length === 0) return conflict("no active legacy batch exists");
  const fromBatchId = active[0]?.batch_id;
  if (active.length !== 1 || typeof fromBatchId !== "number" || !Number.isSafeInteger(fromBatchId)) {
    throw new Error("Expected exactly one active legacy batch with a safe integer ID");
  }
  if (fromBatchId === targetBatchId) return conflict(`legacy batch ${targetBatchId} is already active`);
  if (!database.prepare("SELECT batch_id FROM review_legacy_batch WHERE batch_id = ?").get(targetBatchId)) {
    return conflict(`legacy batch ${targetBatchId} does not exist`);
  }

  changeOneReviewRow(database.prepare(
    "UPDATE review_legacy_batch SET superseded_by = ?, superseded_at = ? WHERE batch_id = ?",
  ), targetBatchId, timestamp, fromBatchId);
  changeOneReviewRow(database.prepare(
    "UPDATE review_legacy_batch SET superseded_by = NULL, superseded_at = NULL WHERE batch_id = ?",
  ), targetBatchId);
  changeOneReviewRow(database.prepare(`INSERT INTO review_legacy_batch_transition
    (from_batch, to_batch, at, kind, accepted_widening_json, accepted_dropped_seats_json, accepted_shortfall_json)
    VALUES (?, ?, ?, 'reactivate', '[]', '[]', '[]')`), fromBatchId, targetBatchId, timestamp);
  const current = database.prepare("SELECT batch_id FROM review_legacy_batch WHERE superseded_by IS NULL").get();
  if (current?.batch_id !== targetBatchId) throw new Error("Legacy reactivation left the wrong batch active");
  return { ok: true, status: "reactivated", fromBatchId, activeBatchId: targetBatchId };
}
