import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { BackfillInput } from "@cairn/contract/review-history-tools";

import { sourceVolume } from "./legacy-scorecards/parser.ts";
import type { LegacyReconciliationCounts } from "./scorecard-types.ts";
import type { LegacyPreviewBaseline } from "./legacy-supersession.ts";

type Row = Record<string, SQLOutputValue>;
type LegacyBatchListResult =
  | { readonly ok: true; readonly status: "listed"; readonly batches: readonly unknown[]; readonly rows?: readonly unknown[];
    readonly page?: { readonly batchId: number; readonly limit: number; readonly offset: number; readonly total: number } }
  | { readonly ok: false; readonly code: "LEGACY_CONFLICT"; readonly problems: readonly string[] };

function parseJson(value: SQLOutputValue | undefined): unknown {
  if (typeof value !== "string") throw new Error("Stored legacy JSON must be text");
  return JSON.parse(value);
}

const flag = (value: SQLOutputValue | undefined) => value === 1;

function batchReconciliation(database: DatabaseSync, batchId: number) {
  const reconciliation = database.prepare(`SELECT seat_id, declared_json, observed_json, delta_json, status
    FROM review_legacy_reconciliation WHERE batch_id = ? ORDER BY seat_id`).all(batchId).map((entry) => ({
    seat: entry.seat_id, declared: parseJson(entry.declared_json), observed: parseJson(entry.observed_json),
    delta: parseJson(entry.delta_json), status: entry.status,
  }));
  return reconciliation;
}

function validCounts(value: unknown): value is LegacyReconciliationCounts {
  if (typeof value !== "object" || value === null) return false;
  const counts = value as Record<string, unknown>;
  const fields = ["reviews", "hits", "falsePositives", "hallucinations", "unreachable"];
  return fields.every((field) => Number.isFinite(counts[field])) &&
    (counts.misses === null || Number.isFinite(counts.misses));
}

export function readLegacyPreviewBaseline(database: DatabaseSync): LegacyPreviewBaseline {
  const activeBatchId = database.prepare(`SELECT batch_id FROM review_legacy_batch
    WHERE superseded_by IS NULL ORDER BY batch_id DESC LIMIT 1`).get()?.batch_id;
  if (activeBatchId === undefined) return { activeBatchId: null, sources: [], reconciliation: [] };
  if (typeof activeBatchId !== "number") throw new Error("Invalid active legacy batch ID");
  const sources = database.prepare("SELECT source_path FROM review_legacy_import WHERE batch_id = ?").all(activeBatchId)
    .map(({ source_path }) => {
      if (typeof source_path !== "string") throw new Error("Invalid legacy source path");
      return { path: source_path, volume: sourceVolume(source_path) };
    });
  const reconciliation = batchReconciliation(database, activeBatchId).map(({ seat, declared, observed, delta, status }) => {
    if (typeof seat !== "string" || (status !== "matched" && status !== "recorded-gap") ||
        !validCounts(declared) || !validCounts(observed) || observed.misses === null || !validCounts(delta)) {
      throw new Error("Invalid legacy reconciliation row");
    }
    return { seat, status, declared, observed: { ...observed, misses: observed.misses }, delta } as const;
  });
  return { activeBatchId, sources, reconciliation };
}

function batchSummary(database: DatabaseSync, batch: Row) {
  const sourceIdentities = database.prepare(`SELECT source_path, content_sha256, parsed_row_count
    FROM review_legacy_import WHERE batch_id = ? ORDER BY source_path`).all(batch.batch_id as number).map((source) => ({
    path: source.source_path, volume: sourceVolume(String(source.source_path)),
    contentSha256: source.content_sha256, parsedRows: source.parsed_row_count,
  }));
  const volumes = sourceIdentities.map((source) => source.volume).filter((volume) => volume !== null);
  const reconciliation = batchReconciliation(database, batch.batch_id as number);
  return {
    batchId: batch.batch_id, createdAt: batch.created_at, supersededBy: batch.superseded_by, supersededAt: batch.superseded_at,
    sourceIdentities, basisVolume: batch.basis_volume ?? (volumes.length === 0 ? null : Math.max(...volumes)), reconciliation,
  };
}

function legacyRow(row: Row) {
  return {
    batchId: row.batch_id, rowKey: row.row_key, logicalKey: row.logical_key, ordinal: row.ordinal, fingerprint: row.fingerprint,
    sourcePath: row.source_path, sourceLine: row.source_line, date: row.review_date, prLabel: row.pr_label,
    correlationId: row.correlation_id, repo: row.repo, sourceLabel: row.source_label, seat: row.seat_id,
    outcomeStatus: row.outcome_status, hits: row.hits, misses: row.misses, falsePositives: row.false_positives,
    hallucinations: row.hallucinations, unreachable: row.unreachable === null ? null : flag(row.unreachable), notes: row.notes,
    corroborationState: row.corroboration_state, extractionConfidence: row.extraction_confidence,
    extractionReason: row.extraction_reason, provenanceOnly: flag(row.provenance_only), countsAsReview: flag(row.counts_as_review),
    countsTowardTotals: flag(row.counts_toward_totals), costStatus: row.cost_status, costUsd: row.cost_usd,
    usage: row.usage_json === null ? null : parseJson(row.usage_json),
  };
}

export function listLegacyBatches(database: DatabaseSync, filters: Pick<BackfillInput, "batchId" | "limit" | "offset">): LegacyBatchListResult {
  const batches = database.prepare(`SELECT batch_id, created_at, basis_volume, superseded_by, superseded_at
    FROM review_legacy_batch ORDER BY batch_id`).all().map((batch) => batchSummary(database, batch));
  const { batchId } = filters;
  if (batchId === undefined) return { ok: true, status: "listed", batches };
  if (!batches.some((batch) => batch.batchId === batchId)) {
    return { ok: false, code: "LEGACY_CONFLICT", problems: [`legacy batch ${batchId} does not exist`] };
  }
  const limit = filters.limit ?? 100;
  const offset = filters.offset ?? 0;
  const total = database.prepare("SELECT COUNT(*) AS total FROM review_legacy_row WHERE batch_id = ?").get(batchId)?.total;
  if (typeof total !== "number") throw new Error("Legacy row count is not a number");
  const rows = database.prepare(`SELECT * FROM review_legacy_row WHERE batch_id = ?
    ORDER BY review_date, source_line, row_key LIMIT ? OFFSET ?`).all(batchId, limit, offset).map(legacyRow);
  return { ok: true, status: "listed", batches, rows, page: { batchId, limit, offset, total } };
}
