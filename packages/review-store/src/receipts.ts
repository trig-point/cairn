import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { approachRecorded, panelRunRecorded, type ApproachRecord, type FindingsRecord, type NoPanelRecord, type PanelRunRecord, type PanelSetUpRecord, type RepairRecord, type RiskWrongInput } from "@cairn/contract/review-history-tools";
import type { PanelRunWriteResult, PanelSetUpWriteResult } from "./panel-runs.ts";
import type { RepairWriteResult } from "./repair-checks.ts";
import type { ApproachWriteResult } from "./approach-checks.ts";
import { ReviewHistoryError } from "./history-path.ts";
import type { recordWrongCallWithin } from "./risk/answers.ts";
import type { recordNoPanelWithin } from "./risk/no-panel.ts";
import type { ReviewRoundInput } from "./round/index.ts";
import type { ReviewRecordResult } from "./types.ts";
import type { RunFindingsResult } from "./run-findings.ts";
import { isDispositionAction, isDispositionSeverity } from "./write-disposition.ts";
import type { ClusterDispositionInput, ClusterDispositionResult, StoredClusterDisposition } from "./write-disposition.ts";
import type { LegacyReactivationResult } from "./write-legacy.ts";
import { changeOneReviewRow } from "./write-round.ts";

export interface ReviewOperationIdentity {
  readonly callerNodeId: string;
  readonly operationId: string;
}

export type ReceiptedReviewOperation =
  | { readonly operation: "round"; readonly input: ReviewRoundInput; readonly timestamp: string }
  | { readonly operation: "cluster-disposition"; readonly input: ClusterDispositionInput; readonly timestamp: string }
  | { readonly operation: "approach-check"; readonly input: ApproachRecord; readonly timestamp: string }
  | { readonly operation: "panel-run"; readonly input: PanelRunRecord; readonly timestamp: string }
  | { readonly operation: "no-panel"; readonly input: NoPanelRecord; readonly timestamp: string }
  | { readonly operation: "set-up"; readonly input: PanelSetUpRecord; readonly timestamp: string }
  | { readonly operation: "repair-check"; readonly input: RepairRecord; readonly timestamp: string }
  | { readonly operation: "run-findings"; readonly input: FindingsRecord; readonly timestamp: string }
  | { readonly operation: "legacy-reactivate"; readonly targetBatchId: number; readonly timestamp: string }
  | { readonly operation: "risk-wrong"; readonly input: RiskWrongInput; readonly timestamp: string };

export type ReceiptedReviewResult = ReviewRecordResult | ClusterDispositionResult | LegacyReactivationResult | ApproachWriteResult
  | PanelRunWriteResult | PanelSetUpWriteResult | RepairWriteResult | RunFindingsResult
  | ReturnType<typeof recordWrongCallWithin>
  | ReturnType<typeof recordNoPanelWithin>
  | { readonly ok: false; readonly code: "OPERATION_CONFLICT" };

/** A panel run, a set-up answer and a repair check are keyed by their own tables, so they take no receipt here. */
type Operation = Exclude<ReceiptedReviewOperation["operation"], "panel-run" | "set-up" | "repair-check">;
type Success = Extract<ReceiptedReviewResult, { ok: true }>;

const receiptTable = "review_operation_receipt";
const receiptDefinition = `CREATE TABLE ${receiptTable} (
  caller_node_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (caller_node_id, operation_id)
) STRICT, WITHOUT ROWID`;

export function requireReceiptSchema(database: DatabaseSync, provision = false): void {
  const schema = database.prepare("SELECT type, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE");
  const row = schema.get(receiptTable);
  if (row === undefined && provision) {
    database.exec(receiptDefinition);
  } else if (row?.type !== "table" || row.sql !== receiptDefinition) {
    throw new ReviewHistoryError("incompatible", "Review receipt table is missing or incompatible");
  }
  const trigger = database.prepare(
    "SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE",
  ).get(receiptTable);
  if (trigger) throw new ReviewHistoryError("incompatible", "Review receipt table has an unexpected trigger");
}

export function provisionReceiptTable(database: DatabaseSync): void {
  requireReceiptSchema(database, true);
}

function invalidInput(): never {
  throw new ReviewHistoryError("invalid-use", "Review receipt input must contain only JSON data");
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) return invalidInput();
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from(value, (item: unknown) => canonicalJson(item, depth + 1)).join(",")}]`;
  }
  if (typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return invalidInput();
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item, depth + 1)}`).join(",")}}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, minimum: number): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function disposition(value: unknown): value is StoredClusterDisposition {
  return record(value) && typeof value.repo === "string" && typeof value.clusterKey === "string" &&
    typeof value.identityKeyVersion === "string" && typeof value.recordedAt === "string" &&
    isDispositionAction(value.action) &&
    (value.identityKeyStatus === "current" || value.identityKeyStatus === "version-mismatch") &&
    (value.dismissalStatus === null || value.dismissalStatus === "active" || value.dismissalStatus === "expired") &&
    (value.severityClass === null || isDispositionSeverity(value.severityClass)) &&
    (value.failedFixHistory === null || (Array.isArray(value.failedFixHistory) &&
      value.failedFixHistory.every((item: unknown) => typeof item === "string"))) &&
    ["appliedRemedy", "dismissalReason", "dismissalExpiresAt", "dismissedAt", "familyLabel"]
      .every((key) => value[key] === null || typeof value[key] === "string");
}

function isSuccess(operation: Operation, result: unknown): result is Success {
  if (!record(result) || result.ok !== true) return false;
  switch (operation) {
    case "round":
      return (result.status === "recorded" || result.status === "already_recorded") &&
        typeof result.roundKey === "string" && integer(result.eventCount, 0) &&
        (result.supersedesRoundKey === undefined || typeof result.supersedesRoundKey === "string");
    case "cluster-disposition":
      return (result.status === "recorded" || result.status === "updated" || result.status === "already_recorded") &&
        disposition(result.disposition) && result.repo === result.disposition.repo && result.clusterKey === result.disposition.clusterKey;
    case "approach-check":
      return approachRecorded.safeParse(result).success;
    case "no-panel":
      return panelRunRecorded.safeParse(result).success;
    case "run-findings":
      return (result.status === "recorded" || result.status === "already_recorded") && typeof result.roundKey === "string" && record(result.round);
    case "risk-wrong":
      return (result.status === "recorded" || result.status === "taken-back") && integer(result.number, 1);
    case "legacy-reactivate":
      return result.status === "reactivated" && integer(result.fromBatchId, 1) && integer(result.activeBatchId, 1);
  }
}

function readSuccess<Result>(json: unknown, decode: (value: unknown) => Result | undefined): Result {
  try {
    const result = decode(typeof json === "string" ? JSON.parse(json) : undefined);
    if (result !== undefined) return result;
  } catch (cause) {
    throw new ReviewHistoryError("invalid-row", "Invalid stored review receipt", { cause });
  }
  throw new ReviewHistoryError("invalid-row", "Invalid stored review receipt");
}

export function isReviewReceiptId(id: unknown): id is string {
  return typeof id === "string" && id.trim().length > 0 && id.length <= 128 && id.isWellFormed() && !id.includes("\0");
}

export function recordReviewReceipt(
  database: DatabaseSync, identity: ReviewOperationIdentity, operation: Operation, input: unknown,
  write: () => ReceiptedReviewResult,
): ReceiptedReviewResult {
  return recordOperationReceipt(database, identity, operation, input, write,
    (result) => isSuccess(operation, result) ? result : undefined);
}

export function readOperationReceipt(database: DatabaseSync, identity: ReviewOperationIdentity) {
  requireReceiptSchema(database, false);
  return database.prepare(`SELECT operation, request_digest, result_json FROM main.${receiptTable}
    WHERE caller_node_id = ? AND operation_id = ?`).get(identity.callerNodeId, identity.operationId);
}

export function operationDigest(input: unknown): string {
  return `v1:${createHash("sha256").update(canonicalJson(input)).digest("hex")}`;
}

export function recordOperationReceipt<Result extends { ok: boolean }>(
  database: DatabaseSync, identity: ReviewOperationIdentity, operation: string, input: unknown,
  write: () => Result, decode: (value: unknown) => Extract<Result, { ok: true }> | undefined,
): Result | { ok: false; code: "OPERATION_CONFLICT" } {
  // Node's SQLite binding replaces lone surrogates with the same character.
  if (!identity || !isReviewReceiptId(identity.callerNodeId) || !isReviewReceiptId(identity.operationId)) {
    throw new ReviewHistoryError("invalid-use", "Review receipt needs a caller node and operation ID");
  }
  const { callerNodeId, operationId } = identity;
  const digest = operationDigest(input);
  const saved = readOperationReceipt(database, identity);
  if (saved !== undefined) {
    return saved.operation === operation && saved.request_digest === digest
      ? readSuccess(saved.result_json, decode)
      : { ok: false, code: "OPERATION_CONFLICT" };
  }
  const result = write();
  if (result.ok) {
    changeOneReviewRow(database.prepare(`INSERT INTO main.${receiptTable}
      (caller_node_id, operation_id, operation, request_digest, result_json) VALUES (?, ?, ?, ?, ?)`),
    callerNodeId, operationId, operation, digest, JSON.stringify(result));
  }
  return result;
}
