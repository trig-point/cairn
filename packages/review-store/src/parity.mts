#!/usr/bin/env node
import { createHash } from "node:crypto";
import { closeSync, openSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { verifyJudgeSchema } from "./judge-schema.ts";
import { verifyWriterSchema } from "./writer-schema.ts";
import { iterateHistoryRows, openReviewHistory } from "./history.ts";
import { activeReviewRoundClause } from "./query-review.ts";
import { hasReviewRoundServiceVersionColumn, hasReviewSeatAskedEffortColumn, historySchema, revision5Schema, reviewRoundTableWithoutServiceVersion, verifySchema, type Table } from "./schema.ts";
import type { BilledSeatTotals } from "./scorecard-types.ts";

type CairnReader = ReturnType<typeof openReviewHistory>;
type CairnScorecard = ReturnType<CairnReader["queryScorecard"]>;
type LegacyScorecard = Omit<CairnScorecard, "seats"> & {
  seats: readonly Omit<CairnScorecard["seats"][number], keyof BilledSeatTotals>[];
};
type RoundRows = Extract<ReturnType<CairnReader["queryRounds"]>, unknown[]>;
export type LegacyReader = {
  query(filters: { roundKey: string }): RoundRows;
  queryClusterDispositions(filters: { clusterKey: string; asOf: string }): ReturnType<CairnReader["queryDispositions"]>;
  clusterDispositionFamilyLabels(): string[];
  queryRecurrence(filters: { to: string }): ReturnType<CairnReader["queryRecurrence"]>;
  listLegacyBatches(filters: { batchId?: number }): ReturnType<CairnReader["listLegacyBatches"]>;
  judgeRuns(roundKey: string): ReturnType<CairnReader["queryJudgeRuns"]>;
  presentationRoutingBucketCounts(roundKey: string): {
    candidateCount: number; published: number; queued: number; suppressRecommended: number; nits: number;
  };
  scorecard(filters: object): LegacyScorecard;
};

const cairnOwnedTables: Record<string, Table> = {
  review_judge_account: {
    key: ["judge_run_id"],
    columns: { judge_run_id: "text", account: "text" },
  },
  review_judge_choice: {
    key: ["judge_run_id"],
    columns: { judge_run_id: "text", claude_room: "nullable integer", codex_room: "nullable integer" },
  },
  review_judge_claim_owner: {
    key: ["round_key"],
    columns: {
      round_key: "text", judge_run_id: "text", caller_node_id: "text",
      claim_operation_id: "text", boot_id: "text", expires_at_ms: "integer",
    },
  },
  review_operation_receipt: {
    key: ["caller_node_id", "operation_id"],
    columns: {
      caller_node_id: "text", operation_id: "text", operation: "text", request_digest: "text", result_json: "text",
    },
  },
};

type Integrity = ReturnType<typeof integrityCheck>;
type Row = Record<string, SQLOutputValue>;
type Digest = { count: number; sha256: string };
type Pair<Value> = { legacy: Value; cairn: Value };
type Check = { required: number; compared: number; noEvidence: number; mismatches: number; skipped: number };
type Checks = Record<string, Check>;
const requiredTables = ["store_meta", "review_round", "review_seat", "review_event"];
const coreKeyedChecks = ["round", "recurrence", "scorecard"];
const keyedChecks = [...coreKeyedChecks, "judge-runs", "judge-routing-counts", "disposition",
  "disposition-family-labels", "legacy-batch", "legacy-batch-list"];
type ParityReport = {
  ok: boolean;
  stage: string;
  error?: string;
  integrityCheck?: Pair<Integrity>;
  counts?: Record<string, Pair<number | null>>;
  canonicalSha256?: Pair<string>;
  tableMismatches?: string[];
  emptyTables?: string[];
  requiredEmptyTables?: string[];
  scorecardMismatches?: string[];
  keyedReads?: Checks;
};

function integrityCheck(database: DatabaseSync) {
  const result = database.prepare("PRAGMA integrity_check").all();
  const status = result.length === 1 && result[0]?.integrity_check === "ok" ? "ok" : "failed";
  return { status, resultRows: result.length };
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function digestRows(rows: Iterable<Row>): Digest {
  const hash = createHash("sha256");
  let count = 0;
  for (const row of rows) {
    const values = Object.keys(row).sort().map((column) => {
      const value = row[column];
      if (typeof value === "bigint" || typeof value === "number") return [column, typeof value, String(value)];
      if (value instanceof Uint8Array) return [column, "blob", Buffer.from(value).toString("hex")];
      return [column, value];
    });
    hash.update(JSON.stringify(values)).update("\n");
    count += 1;
  }
  return { count, sha256: hash.digest("hex") };
}

function legacyDigests(database: DatabaseSync): Record<string, Digest> {
  const tables = database.prepare(`SELECT name FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name`).all();
  const keys = database.prepare("SELECT name FROM pragma_table_info(?, 'main') WHERE pk > 0 ORDER BY pk");
  return Object.fromEntries(tables.map(({ name }) => {
    const table = String(name);
    const primaryKey = keys.all(table).map((column) => quote(String(column.name)));
    if (primaryKey.length === 0) throw new Error("Expected a primary key on each legacy table");
    const select = database.prepare(`SELECT * FROM main.${quote(table)} ORDER BY ${primaryKey.join(", ")}`);
    select.setReadBigInts(true);
    const digest = digestRows(select.iterate());
    const count = database.prepare(`SELECT COUNT(*) AS count FROM main.${quote(table)}`).get()?.count;
    if (digest.count !== count) throw new Error("Legacy table scan count differs from SQL count");
    return [table, digest];
  }));
}

function canonicalDigest(tables: Record<string, Digest>): string {
  const names = Object.keys(tables).sort();
  return createHash("sha256").update(JSON.stringify(names.map((table) => [table, tables[table]]))).digest("hex");
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => compareText(left, right)))
      : entry);
}

function compareText(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

const sharedRoundFields = [
  "roundKey", "roundId", "repo", "targetRef", "version", "selectedSeatIds", "expectedSeats", "supersedesRoundKey",
  "recordedAt", "comparable", "comparabilityReason", "seat", "outcomeStatus", "observedModel", "contributorMode",
  "toolFailureCount", "startedAt", "durationMs", "durationSource", "timedOut", "verdict", "attribution",
  "inspected", "costUsd", "usage", "findings", "warnedFamilyIds", "disposition", "dispositionReason",
  "survivingRequirements",
] satisfies (keyof RoundRows[number])[];

function projectRoundRow(row: RoundRows[number]) {
  return Object.fromEntries(sharedRoundFields.map((field) => [field, row[field]]));
}

function compareRead(checks: Checks, name: string, legacy: unknown, cairn: unknown, evidence = true): void {
  const check = checks[name]!;
  check.required += 1;
  if (!evidence) {
    check.noEvidence += 1;
    return;
  }
  check.compared += 1;
  if (stableJson(legacy) !== stableJson(cairn)) check.mismatches += 1;
}

function compareRows(checks: Checks, name: string, legacy: unknown[], cairn: unknown[], expected: number): void {
  compareRead(checks, name, legacy, cairn,
    legacy.length > 0 && cairn.length > 0 && legacy.length === expected && cairn.length === expected);
}

function projectScorecard(scorecard: LegacyScorecard) {
  const seats = scorecard.seats.map((seat) => Object.fromEntries(Object.entries(seat).filter(([field]) =>
    field !== "billedCostUsd" && field !== "billedRounds" && field !== "billedUnmeteredRounds")));
  return { ...scorecard, seats };
}

function compareScorecard(checks: Checks, legacy: LegacyScorecard, cairn: CairnScorecard): string[] {
  const fields = {
    status: true, seats: true, seatOverlap: true, interval: true, rounds: true, driftSeatIds: true,
  } satisfies Record<keyof typeof cairn, true>;
  const legacyShared = projectScorecard(legacy);
  const cairnShared = projectScorecard(cairn);
  const mismatches = (Object.keys(fields) as (keyof typeof cairn)[])
    .filter((field) => stableJson(legacyShared[field]) !== stableJson(cairnShared[field]));
  compareRead(checks, "scorecard", [], mismatches,
    legacy.seats.length > 0 && cairn.seats.length > 0 && legacy.rounds.length > 0 && cairn.rounds.length > 0);
  return mismatches;
}

function projectJudgeRun(run: ReturnType<LegacyReader["judgeRuns"]>[number]) {
  return Object.fromEntries(Object.entries(run).filter(([field]) => field !== "stale"));
}

function compareRounds(database: DatabaseSync, legacy: LegacyReader, cairn: CairnReader, checks: Checks, now: string): void {
  const roundKeys = database.prepare(`SELECT rounds.round_key,
      (SELECT COUNT(*) FROM review_seat WHERE round_key = rounds.round_key) AS seats,
      (SELECT COUNT(*) FROM review_judge_run WHERE round_key = rounds.round_key) AS runs,
      EXISTS(SELECT 1 FROM review_judge_run WHERE round_key = rounds.round_key AND status = 'completed') AS completed,
      (SELECT COUNT(*) FROM review_finding WHERE round_key = rounds.round_key) AS findings,
      (SELECT COUNT(DISTINCT finding_id) FROM review_finding_routing WHERE round_key = rounds.round_key) AS routed
    FROM review_round rounds ORDER BY rounds.round_key`).iterate();
  for (const { round_key: key, seats, runs, completed, findings, routed } of roundKeys) {
    const roundKey = String(key);
    const filters = { roundKey };
    const legacyRows = legacy.query(filters).map(projectRoundRow);
    const cairnRows = cairn.queryRounds(filters, now);
    if (!Array.isArray(cairnRows)) throw new Error("Expected keyed round rows");
    compareRows(checks, "round", legacyRows, cairnRows.map(projectRoundRow), Number(seats));
    const legacyRuns = legacy.judgeRuns(roundKey).map(projectJudgeRun);
    const cairnRuns = cairn.queryJudgeRuns(roundKey, now).map(projectJudgeRun);
    if (runs === 0 && legacyRuns.length === 0 && cairnRuns.length === 0) checks["judge-runs"]!.skipped += 1;
    else compareRows(checks, "judge-runs", legacyRuns, cairnRuns, Number(runs));
    if (findings !== 0 && (routed === findings || completed === 1)) {
      const { candidateCount, published, queued, suppressRecommended, nits } = legacy.presentationRoutingBucketCounts(roundKey);
      const partitionComplete = candidateCount === findings && published + queued + suppressRecommended + nits === findings;
      const counts = partitionComplete ? cairn.queryJudgeRoutingCounts(roundKey) : null;
      compareRead(checks, "judge-routing-counts", { published, queued, suppressRecommended }, counts, partitionComplete);
    } else checks["judge-routing-counts"]!.skipped += 1;
  }
}

function compareDispositions(database: DatabaseSync, legacy: LegacyReader, cairn: CairnReader, checks: Checks, now: string): void {
  const clusterKeys = database.prepare("SELECT cluster_key, COUNT(*) AS count FROM review_cluster_disposition GROUP BY cluster_key ORDER BY cluster_key").iterate();
  for (const { cluster_key: key, count } of clusterKeys) {
    const filters = { clusterKey: String(key), asOf: now };
    compareRows(checks, "disposition", legacy.queryClusterDispositions(filters), cairn.queryDispositions(filters, now), Number(count));
  }
  if (checks.disposition!.required === 0) checks.disposition!.skipped += 1;
  const legacyLabels = legacy.clusterDispositionFamilyLabels();
  const labels = cairn.queryDispositionFamilyLabels();
  const labelCount = Number(database.prepare("SELECT COUNT(DISTINCT family_label) AS count FROM review_cluster_disposition").get()?.count);
  if (labelCount === 0 && legacyLabels.length === 0 && labels.length === 0) checks["disposition-family-labels"]!.skipped += 1;
  else compareRows(checks, "disposition-family-labels", legacyLabels, labels, labelCount);
}

function compareBatches(database: DatabaseSync, legacy: LegacyReader, cairn: CairnReader, checks: Checks): void {
  const batchIds = database.prepare(`SELECT batches.batch_id,
      (SELECT COUNT(*) FROM review_legacy_row WHERE batch_id = batches.batch_id) AS rows
    FROM review_legacy_batch batches ORDER BY batches.batch_id`).all();
  for (const { batch_id: id, rows } of batchIds) {
    const filters = { batchId: Number(id) };
    const legacyBatch = legacy.listLegacyBatches(filters);
    const cairnBatch = cairn.listLegacyBatches(filters);
    const expectedRows = Math.min(100, Number(rows));
    const covered = [legacyBatch, cairnBatch].every((result) =>
      result.ok && result.rows?.length === expectedRows &&
      result.batches.some((batch) => typeof batch === "object" && batch !== null &&
        "batchId" in batch && batch.batchId === filters.batchId));
    compareRead(checks, "legacy-batch", legacyBatch, cairnBatch, covered);
  }
  if (batchIds.length === 0) checks["legacy-batch"]!.skipped += 1;
  const legacyList = legacy.listLegacyBatches({});
  const cairnList = cairn.listLegacyBatches({});
  if (batchIds.length === 0 && legacyList.ok && cairnList.ok &&
    legacyList.batches.length === 0 && cairnList.batches.length === 0) checks["legacy-batch-list"]!.skipped += 1;
  else compareRead(checks, "legacy-batch-list", legacyList, cairnList,
    legacyList.ok && cairnList.ok && legacyList.batches.length === batchIds.length && cairnList.batches.length === batchIds.length);
}

function compareKeyedReads(database: DatabaseSync, legacy: LegacyReader, cairn: CairnReader, checks: Checks): string[] {
  let earliest = Infinity;
  let latest = -Infinity;
  let activeRounds = 0;
  for (const { recorded_at: recordedAt, active } of database.prepare(`SELECT round.recorded_at,
    ${activeReviewRoundClause("round")} AS active FROM review_round round`).iterate()) {
    const instant = typeof recordedAt === "string" ? Date.parse(recordedAt) : NaN;
    if (!Number.isFinite(instant)) throw new Error("Invalid recorded round timestamp");
    earliest = Math.min(earliest, instant);
    latest = Math.max(latest, instant);
    if (active === 1) activeRounds += 1;
  }
  if (activeRounds === 0) throw new Error("Parity requires at least one active round");
  const now = new Date(latest).toISOString();
  compareRounds(database, legacy, cairn, checks, now);
  compareDispositions(database, legacy, cairn, checks, now);
  compareBatches(database, legacy, cairn, checks);
  // Give the pinned reader's text comparisons room for whole seconds and zone offsets.
  const dayMs = 86_400_000;
  const recurrenceFilters = {
    from: new Date(earliest - dayMs).toISOString(), to: new Date(latest + dayMs).toISOString(),
  };
  const legacyRecurrence = legacy.queryRecurrence(recurrenceFilters);
  const cairnRecurrence = cairn.queryRecurrence(recurrenceFilters, now);
  compareRead(checks, "recurrence", legacyRecurrence, cairnRecurrence,
    legacyRecurrence.coverage.roundsRecordedInWindow === activeRounds && cairnRecurrence.coverage.roundsRecordedInWindow === activeRounds);
  return compareScorecard(checks, legacy.scorecard({}), cairn.queryScorecard({}));
}

async function runParity(databasePath: string, loadLegacy: LegacyLoader, report: ParityReport): Promise<void> {
  report.stage = "open-protected-copy";
  const path = realpathSync(databasePath);
  const file = statSync(path);
  if (!file.isFile() || (file.mode & 0o222) !== 0) throw new Error("Parity requires a read-only copy");
  const legacy = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    const cairn = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
    try {
      legacy.exec("PRAGMA query_only = ON; BEGIN");
      cairn.exec("PRAGMA query_only = ON; BEGIN");
      report.stage = "integrity-check";
      report.integrityCheck = { legacy: integrityCheck(legacy), cairn: integrityCheck(cairn) };
      if (report.integrityCheck.legacy.status !== "ok" || report.integrityCheck.cairn.status !== "ok") return;

      report.stage = "history-schema";
      if (verifySchema(cairn) !== "5") throw new Error("Parity requires revision 5");
      report.stage = "writer-schema";
      for (const operation of ["round", "disposition", "legacy"] as const) verifyWriterSchema(cairn, operation);
      report.stage = "judge-schema";
      verifyJudgeSchema(cairn);
      report.stage = "table-checksum";
      const expected = legacyDigests(legacy);
      const optional = Object.entries(cairnOwnedTables).filter(([table]) => Object.hasOwn(expected, table));
      const hasSeatAskedEffort = hasReviewSeatAskedEffortColumn(cairn);
      const hasServiceVersion = hasReviewRoundServiceVersionColumn(cairn);
      const actual = Object.fromEntries([...Object.entries(revision5Schema), ...optional].map(([table, schema]) => {
        const projection = table === "review_seat" && !hasSeatAskedEffort ? historySchema.review_seat
          : table === "review_round" && !hasServiceVersion ? reviewRoundTableWithoutServiceVersion() : schema;
        return [table, digestRows(iterateHistoryRows(cairn, table, projection))];
      }));
      const tables = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
      report.counts = Object.fromEntries(tables.map((table) => [table,
        { legacy: expected[table]?.count ?? null, cairn: actual[table]?.count ?? null }]));
      report.canonicalSha256 = { legacy: canonicalDigest(expected), cairn: canonicalDigest(actual) };
      report.tableMismatches = tables.filter((table) => expected[table]?.sha256 !== actual[table]?.sha256);
      report.emptyTables = tables.filter((table) => expected[table]?.count === 0 || actual[table]?.count === 0);
      report.requiredEmptyTables = requiredTables.filter((table) => !expected[table]?.count || !actual[table]?.count);
      if (report.tableMismatches.length > 0 || report.canonicalSha256.legacy !== report.canonicalSha256.cairn) return;

      report.stage = "keyed-tool-reads";
      const checks: Checks = Object.fromEntries(keyedChecks.map((name) => [name,
        { required: 0, compared: 0, noEvidence: 0, mismatches: 0, skipped: 0 }]));
      report.keyedReads = checks;
      if (report.requiredEmptyTables.includes("review_round")) {
        for (const name of coreKeyedChecks) compareRead(checks, name, null, null, false);
        return;
      }
      const legacyReader = await loadLegacy(legacy);
      const reader = openReviewHistory({ databasePath: path, environment: {} });
      try {
        report.scorecardMismatches = compareKeyedReads(legacy, legacyReader, reader, checks);
        report.ok = report.requiredEmptyTables.length === 0 &&
          coreKeyedChecks.every((name) => checks[name]!.required > 0) &&
          Object.values(checks).every(({ required, compared, mismatches }) => required === compared && mismatches === 0);
        if (report.ok) report.stage = "complete";
      } finally {
        reader.close();
      }
    } finally {
      cairn.close();
    }
  } finally {
    legacy.close();
  }
}

type LegacyLoader = (database: DatabaseSync) => Promise<LegacyReader> | LegacyReader;

export async function checkParity(databasePath: string, loadLegacy: LegacyLoader): Promise<ParityReport> {
  const report: ParityReport = { ok: false, stage: "start" };
  try {
    await runParity(databasePath, loadLegacy, report);
  } catch (error) {
    report.ok = false;
    report.error = error instanceof Error ? error.message : String(error);
  }
  return report;
}

async function loadPinnedReader(reference: string, database: DatabaseSync): Promise<LegacyReader> {
  const modulePath = join(reference, "packages/review/src/review-store.ts");
  const { ReviewStore, REVIEW_STORE_SCHEMA_REVISION } = await import(pathToFileURL(modulePath).href) as {
    ReviewStore: { prototype: LegacyReader };
    REVIEW_STORE_SCHEMA_REVISION: unknown;
  };
  if (REVIEW_STORE_SCHEMA_REVISION !== 5) throw new Error("Expected the revision-5 legacy review reader");
  // The legacy constructor opens a writer. Its query methods only need the database handle.
  const legacyReader = Object.create(ReviewStore.prototype) as LegacyReader;
  Object.defineProperty(legacyReader, "db", { value: database });
  return legacyReader;
}

async function main(): Promise<void> {
  const [, , databasePath, reportPath, ...extra] = process.argv;
  const reference = process.env.CAIRN_LEGACY_REVIEW_CHECKOUT;
  if (!databasePath || !reportPath || extra.length > 0 || !reference) {
    console.error("Usage: CAIRN_LEGACY_REVIEW_CHECKOUT=/path/to/a22f0896 node parity.mjs BACKUP NEW_REPORT");
    process.exitCode = 1;
    return;
  }
  const output = openSync(reportPath, "wx", 0o600);
  try {
    const report = await checkParity(databasePath, (database) => loadPinnedReader(reference, database));
    const result = JSON.stringify(report, null, 2) + "\n";
    writeFileSync(output, result);
    process.stdout.write(result);
    if (!report.ok) process.exitCode = 1;
  } finally {
    closeSync(output);
  }
}

if (import.meta.main) {
  await main().catch(() => {
    console.error("Could not create or write the parity report");
    process.exitCode = 1;
  });
}
