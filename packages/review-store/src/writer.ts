import { queueAidbPublication, recordAidbPublication } from "./aidb-review-publication.ts";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { recordApproachWithin } from "./approach-checks.ts";
import { recordRepairWithin } from "./repair-checks.ts";
import { numberRoundWithin, recordRiskAnswerWithin, recordWrongCallWithin, type StoredRiskAnswer } from "./risk/answers.ts";
import { recordNoPanelWithin } from "./risk/no-panel.ts";
import { inspectReviewHistory, requireWritableHistory, ReviewHistoryError, sameFile, translateHistoryBusy } from "./history-path.ts";
import type { JudgeHistoryOptions, ReviewHistoryOptions } from "./history-path.ts";
import { isReviewReceiptId, provisionReceiptTable, recordReviewReceipt } from "./receipts.ts";
import type { ReceiptedReviewOperation, ReceiptedReviewResult, ReviewOperationIdentity } from "./receipts.ts";
import { recordPanelRunWithin, recordPanelSetUpWithin, roundRunProblems } from "./panel-runs.ts";
import { commitOf } from "./report-rounds.ts";
import { AmbiguousRepoError, repoLinkOf, repoSpellingForWrite, resolveRepoSpellings, storedRepoCounts } from "./repo-key.ts";
import type { RepoLinks } from "./repo-key.ts";
import { changeRepositoryLinkWithin, readRepoLinks } from "./repository-links.ts";
import type { RepositoryLinkChange, RepositoryLinkResult } from "./repository-links.ts";
import { projectValidatedReviewRound, validateReviewRound, validateReviewRoundInput } from "./round/projection.ts";
import type { ReviewRoundInput } from "./round/index.ts";
import { roundKey, unstamped, unstampedPayload, type StampedHold } from "./round/payload.ts";
import { recordRunFindingsWithin, runFindingsAnswer } from "./run-findings.ts";
import { sameReviewer } from "./review-count.ts";
import { isISO8601DateTime } from "@cairn/contract/review-panel";
import { judgeWriteRequest } from "@cairn/contract/judge-history";
import type { AidbReviewPublication, ReviewRecordResult } from "./types.ts";
import { dispositionProblems, normalizeDispositionInput, recordDispositionWithin } from "./write-disposition.ts";
import type { ClusterDispositionInput, ClusterDispositionResult } from "./write-disposition.ts";
import { invalidLegacyReactivation, reactivateLegacyWithin, validLegacyBatchId } from "./write-legacy.ts";
import type { LegacyReactivationResult } from "./write-legacy.ts";
import { prNumber } from "./report-rounds.ts";
import { insertReviewRound } from "./write-round.ts";
import { judgeRefusal, prepareHostJudgeClock } from "./judge-owner.ts";
import { writeJudgeWithin, type JudgeWriteResult } from "./write-judge.ts";
import { ensureReviewRoundServiceVersionColumn, ensureReviewSeatAskedEffortColumn } from "./schema.ts";
import { verifyWriterSchema } from "./writer-schema.ts";

export interface ReviewRoundWriter {
  recordClusterDisposition(input: ClusterDispositionInput, timestamp: string): ClusterDispositionResult;
  reactivateLegacyBatch(targetBatchId: number, timestamp: string): LegacyReactivationResult;
  /** Safe to repeat, so it takes no receipt. */
  changeRepositoryLink(change: RepositoryLinkChange): RepositoryLinkResult;
  readonly databasePath: string;
  queueAidbPublication(roundKey: string): boolean;
  recordAidbPublication(roundKey: string, publication: AidbReviewPublication): void;
  recordRiskAnswer(answer: StoredRiskAnswer): void;
  recordRound(round: ReviewRoundInput, timestamp: string): ReviewRecordResult;
  /** Reuse the authenticated caller node and operation ID to retry the same parsed JSON input. */
  writeWithReceipt(identity: ReviewOperationIdentity, request: ReceiptedReviewOperation): ReceiptedReviewResult;
  writeJudge(callerNodeId: string, request: unknown): JudgeWriteResult;
  close(): void;
}

type WriterOptions = JudgeHistoryOptions & { readonly databasePath: string };
type InspectedHistory = ReturnType<typeof inspectReviewHistory>;

function inspectWritableHistory(options: ReviewHistoryOptions): InspectedHistory {
  const inspected = inspectReviewHistory(options);
  requireWritableHistory(inspected.path, Number(inspected.identity.mode));
  return inspected;
}

function closeAfterFailure(database: DatabaseSync): void {
  try {
    if (database.isOpen) database.close();
  } catch {
    // Preserve the failure that made the handle unusable.
  }
}

function withWriteLock<Result>(database: DatabaseSync, checkIdentity: () => void, work: () => Result): Result {
  if (!database.isOpen) throw new ReviewHistoryError("invalid-use", "Review writer is closed");
  checkIdentity();
  try {
    database.exec("BEGIN IMMEDIATE");
    checkIdentity();
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (cause) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        closeAfterFailure(database);
      }
    }
    throw translateHistoryBusy(cause);
  }
}

function clusterLabels(database: DatabaseSync, repo: string, stored: readonly string[], links: RepoLinks) {
  const resolution = resolveRepoSpellings(repo, stored, links);
  const spellings = resolution.ok ? resolution.spellings :
    stored.filter((spelling) => spelling.trim().toLowerCase() === repo.trim().toLowerCase());
  const rows = database.prepare(`SELECT cluster_key, identity_key_version, family_label
    FROM review_cluster_disposition WHERE repo IN (${spellings.map(() => "?").join(", ")})
    ORDER BY recorded_at DESC, repo DESC`).all(...spellings) as Array<{
      cluster_key: string; identity_key_version: string; family_label: string | null;
    }>;
  const labels = new Map<string, { identityKeyVersion: string; familyLabel: string | null }>();
  for (const row of rows) {
    if (!labels.has(row.cluster_key)) {
      labels.set(row.cluster_key, { identityKeyVersion: row.identity_key_version, familyLabel: row.family_label });
    }
  }
  return labels;
}

function supersessionProblems(database: DatabaseSync, target: string, key: string): string[] {
  const findRound = database.prepare("SELECT supersedes_round_key FROM review_round WHERE round_key = ?");
  const parent = findRound.get(target);
  if (parent === undefined) return [`supersedesRoundKey names unknown round ${target}`];

  const successor = database.prepare("SELECT round_key FROM review_round WHERE supersedes_round_key = ?").get(target);
  if (successor !== undefined && typeof successor.round_key !== "string") {
    throw new ReviewHistoryError("invalid-row", "Invalid stored review successor key");
  }
  const problems = successor === undefined ? [] : [
    `supersedesRoundKey names ${target}, which is already superseded by ${String(successor.round_key)}; target the newest round`,
  ];
  const visited = new Set([key, target]);
  let ancestor = parent.supersedes_round_key;
  while (typeof ancestor === "string") {
    if (visited.has(ancestor)) {
      problems.push("supersedesRoundKey would create a supersession cycle");
      break;
    }
    visited.add(ancestor);
    ancestor = findRound.get(ancestor)?.supersedes_round_key;
  }
  return problems;
}

/** A correction that says nothing about the Neon vote keeps what the round it replaces had. */
function keptNeonVotes(database: DatabaseSync, round: ReviewRoundInput): ReviewRoundInput {
  if (round.neonVotes !== undefined || round.supersedesRoundKey === undefined) return round;
  const stored = database.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(round.supersedesRoundKey)?.payload_json;
  if (typeof stored !== "string") return round;
  const { neonVotes } = JSON.parse(stored) as { neonVotes?: boolean };
  return neonVotes === undefined ? round : { ...round, neonVotes };
}

/** A correction that leaves the stored runs or the declined HOLDs out keeps what the round it replaces had. */
function keptRuns(database: DatabaseSync, round: ReviewRoundInput): { round: ReviewRoundInput; before: readonly StampedHold[] } {
  const stored = round.supersedesRoundKey === undefined ? undefined
    : database.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(round.supersedesRoundKey)?.payload_json;
  if (typeof stored !== "string") return { round, before: [] };
  const prior = JSON.parse(stored) as ReviewRoundInput & { declinedHolds?: StampedHold[] };
  const { runs, declinedHolds, modelSettings, fastSeatIds } = prior;
  const census = round.census.map((entry) => {
    const matches = prior.census.filter((old) => sameReviewer(old.seatId, entry.seatId));
    const earlier = prior.census.find((old) => old.seatId === entry.seatId) ?? (matches.length === 1 ? matches[0] : undefined);
    const askedModel = entry.askedModel ?? earlier?.askedModel;
    return askedModel === undefined ? entry : { ...entry, askedModel };
  });
  return { before: declinedHolds ?? [], round: { ...round, census, ...(round.runs === undefined && runs && { runs }),
    ...(round.modelSettings === undefined && modelSettings && { modelSettings }),
    ...(round.fastSeatIds === undefined && fastSeatIds && { fastSeatIds }),
    ...(round.declinedHolds === undefined && declinedHolds && { declinedHolds: declinedHolds.map(unstamped) }) } };
}

/** The host's own mark of who declined a HOLD and when; it is no part of what a repeated record is compared by. */
function stampedPayload(payloadJson: string, before: readonly StampedHold[], sender: string, timestamp: string): string {
  const payload = JSON.parse(payloadJson) as { declinedHolds?: StampedHold[] };
  if (!payload.declinedHolds) return payloadJson;
  return JSON.stringify({ ...payload, declinedHolds: payload.declinedHolds.map((hold) => {
    const kept = before.find((old) => JSON.stringify(unstamped(old)) === JSON.stringify(hold));
    return { ...hold, recordedBy: kept?.recordedBy ?? sender, recordedAt: kept?.recordedAt ?? timestamp };
  }) });
}

/** The stored rounds with this label and target under any name of a linked repository. */
function linkedRoundKeys(database: DatabaseSync, repo: string, label: string, target: string,
  stored: readonly string[], links: RepoLinks): { round_key: string; repo: string }[] {
  const resolution = resolveRepoSpellings(repo, stored, links);
  if (!resolution.ok || repoLinkOf(repo, stored, links) === undefined) return [];
  return database.prepare(`SELECT round_key, repo FROM review_round WHERE correlation_id = ? AND target_ref = ?
    AND repo IN (SELECT value FROM json_each(?)) ORDER BY recorded_at, round_key`)
    .all(label, target, JSON.stringify(resolution.spellings)) as { round_key: string; repo: string }[];
}

/** A correction may name its parent by another name of the repository than the parent is stored under. */
function storedParent(database: DatabaseSync, round: ReviewRoundInput, stored: readonly string[], links: RepoLinks): ReviewRoundInput {
  const target = round.supersedesRoundKey;
  if (target === undefined || database.prepare("SELECT 1 FROM review_round WHERE round_key = ?").get(target) !== undefined) return round;
  let parts: unknown;
  try { parts = JSON.parse(target); }
  catch (cause) {
    if (cause instanceof SyntaxError) return round;
    throw cause;
  }
  if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === "string")) return round;
  const [repo, label, ref] = parts as [string, string, string];
  const [found] = linkedRoundKeys(database, repo, label, ref, stored, links);
  return found === undefined ? round : { ...round, supersedesRoundKey: found.round_key };
}

function recordWithin(database: DatabaseSync, input: ReviewRoundInput, timestamp: string, sender = ""): ReviewRecordResult {
  const counts = storedRepoCounts(database);
  const links = readRepoLinks(database);
  const { round, before } = keptRuns(database, keptNeonVotes(database, storedParent(database, input, [...counts.keys()], links)));
  const existingPayload = database.prepare("SELECT payload_json FROM review_round WHERE round_key = ?");
  let repo: string;
  try {
    if (existingPayload.get(roundKey(round)) !== undefined) repo = round.repo;
    else {
      const [sent] = linkedRoundKeys(database, round.repo, round.correlationId, round.targetRef, [...counts.keys()], links);
      repo = sent?.repo ?? repoSpellingForWrite(round.repo, counts, links);
    }
  } catch (cause) {
    if (!(cause instanceof AmbiguousRepoError)) throw cause;
    return { ok: false, code: "AMBIGUOUS_REPO", problems: [cause.message] };
  }
  const projection = projectValidatedReviewRound(round, {
    timestamp, repo, clusterLabels: clusterLabels(database, repo, [...new Set([...counts.keys(), repo])], links),
  });
  if (!projection.ok) return projection;

  const { roundKey: key, payloadJson, events } = projection;
  const supersedes = round.supersedesRoundKey === undefined ? {} : { supersedesRoundKey: round.supersedesRoundKey };
  const existing = existingPayload.get(key);
  if (existing !== undefined) {
    if (typeof existing.payload_json !== "string" || unstampedPayload(existing.payload_json) !== payloadJson) {
      return { ok: false, code: "ROUND_CONFLICT", problems: [
        `round ${round.correlationId} at ${repo}@${round.targetRef} is already recorded with different content`,
      ] };
    }
    const count = database.prepare("SELECT COUNT(*) AS count FROM review_event WHERE round_key = ?").get(key)?.count;
    if (typeof count !== "number") throw new ReviewHistoryError("invalid-row", "Invalid stored review event count");
    return { ok: true, status: "already_recorded", roundKey: key, eventCount: count, ...supersedes };
  }

  if (round.supersedesRoundKey !== undefined) {
    const problems = supersessionProblems(database, round.supersedesRoundKey, key);
    if (problems.length > 0) return { ok: false, code: "INVALID_ROUND", problems };
  }
  const unmatched = roundRunProblems(database, round, commitOf(round.targetRef));
  if (unmatched.length > 0) return { ok: false, code: "INVALID_ROUND", problems: unmatched };
  insertReviewRound(database, { ...projection, payloadJson: stampedPayload(payloadJson, before, sender, timestamp) }, timestamp);
  numberRound(database, repo, round);
  return { ok: true, status: "recorded", roundKey: key, eventCount: events.length, ...supersedes };
}

// The record of a round never depends on its number, so a risk table this build doesn't know costs only that.
function numberRound(database: DatabaseSync, repo: string, round: ReviewRoundInput): void {
  database.exec("SAVEPOINT risk_number");
  try {
    numberRoundWithin(database, repo, prNumber(round.pr ?? null, round.correlationId), round.correlationId);
  } catch (cause) {
    console.error("Risk change was not numbered:", cause);
    database.exec("ROLLBACK TO risk_number");
  }
  database.exec("RELEASE risk_number");
}

function writeReceipted(
  database: DatabaseSync, identity: ReviewOperationIdentity, request: ReceiptedReviewOperation, required: JudgeHistoryOptions["requiredCompanies"],
): ReceiptedReviewResult {
  const { operation, timestamp } = request;
  switch (operation) {
    case "round": {
      const { input } = request;
      const validated = validateReviewRoundInput(input, input?.repo);
      if (!validated.ok) return validated;
      verifyWriterSchema(database);
      return recordReviewReceipt(database, identity, operation, input, () => {
        if (!isISO8601DateTime(timestamp)) {
          return { ok: false, code: "INVALID_ROUND", problems: ["timestamp must be an ISO-8601 timestamp"] };
        }
        return recordWithin(database, validated.round, timestamp, identity.callerNodeId);
      });
    }
    case "cluster-disposition": {
      const patch = normalizeDispositionInput(request.input);
      const problems = dispositionProblems(patch);
      if (problems.length > 0) return { ok: false, code: "INVALID_DISPOSITION", problems };
      verifyWriterSchema(database, "disposition");
      return recordReviewReceipt(database, identity, operation, request.input,
        () => recordDispositionWithin(database, {
          ...patch,
          ...(patch.dismissalExpiresAt == null ? {} : { dismissalExpiresAt: new Date(patch.dismissalExpiresAt).toISOString() }),
        }, timestamp, storedRepoCounts(database)));
    }
    case "approach-check": {
      const { input } = request;
      verifyWriterSchema(database);
      return recordReviewReceipt(database, identity, operation, input, () => recordApproachWithin(database, input));
    }
    case "panel-run":
      verifyWriterSchema(database);
      return recordPanelRunWithin(database, identity.callerNodeId, request.input, timestamp);
    case "set-up":
      verifyWriterSchema(database);
      return recordPanelSetUpWithin(database, identity.callerNodeId, request.input, timestamp);
    case "repair-check":
      verifyWriterSchema(database);
      return recordRepairWithin(database, identity.callerNodeId, request.input, timestamp, required);
    case "run-findings": {
      const { input } = request;
      const caller = identity.callerNodeId;
      verifyWriterSchema(database);
      const receipt = recordReviewReceipt(database, identity, operation, input, () => recordRunFindingsWithin(database, input, caller, required,
        (round) => recordWithin(database, round, timestamp, caller)));
      // The count is made anew for a repeated call too, so the receipt never holds it.
      return receipt.ok ? { ...receipt, ...runFindingsAnswer(database, input, caller, required) } : receipt;
    }
    case "legacy-reactivate": {
      const { targetBatchId } = request;
      if (!validLegacyBatchId(targetBatchId)) return invalidLegacyReactivation();
      verifyWriterSchema(database, "legacy");
      return recordReviewReceipt(database, identity, operation, targetBatchId,
        () => reactivateLegacyWithin(database, targetBatchId, timestamp));
    }
    case "no-panel": {
      const { input } = request;
      verifyWriterSchema(database);
      return recordReviewReceipt(database, identity, operation, input, () => recordNoPanelWithin(database, identity.callerNodeId, input, timestamp));
    }
    case "risk-wrong": {
      const { input } = request;
      verifyWriterSchema(database);
      return recordReviewReceipt(database, identity, operation, input, () => recordWrongCallWithin(database, input, timestamp));
    }
    default:
      throw new ReviewHistoryError("invalid-use", "This operation does not support review receipts");
  }
}

function openWritableHistory(options: WriterOptions, initialize?: (database: DatabaseSync) => void) {
  let database: DatabaseSync | undefined;
  try {
    const { path, identity } = inspectWritableHistory(options);
    const checkIdentity = () => {
      const current = inspectWritableHistory(options);
      if (current.path !== path || !sameFile(current.identity, identity)) {
        throw new ReviewHistoryError("invalid-path", "Review history file changed during writer use");
      }
    };
    const readOnly = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
    try {
      readOnly.exec("BEGIN");
      verifyWriterSchema(readOnly);
    } finally {
      readOnly.close();
    }
    checkIdentity();
    const uri = pathToFileURL(path);
    uri.searchParams.set("mode", "rw");
    const opened = new DatabaseSync(uri.href, { open: false, enableForeignKeyConstraints: true, timeout: 5_000 });
    database = opened;
    opened.open();
    withWriteLock(opened, checkIdentity, () => {
      verifyWriterSchema(opened);
      ensureReviewSeatAskedEffortColumn(opened);
      ensureReviewRoundServiceVersionColumn(opened);
      initialize?.(opened);
    });
    return { database: opened, checkIdentity, path };
  } catch (cause) {
    if (database !== undefined) closeAfterFailure(database);
    const error = translateHistoryBusy(cause);
    if (error instanceof ReviewHistoryError) throw error;
    throw new ReviewHistoryError("unreadable", "Review history cannot be opened for writing", { cause });
  }
}

/** A clean last close removes the WAL sidecars. Only the store's own host may recreate them; other openers keep refusing. */
export function warmColdReviewHistory(options: ReviewHistoryOptions & { readonly databasePath: string }): { close(): void } | undefined {
  try {
    inspectReviewHistory(options);
    return undefined;
  } catch (cause) {
    // Path and file checks run before the sidecar check, so only a sound file gets past here.
    if (!(cause instanceof ReviewHistoryError) || cause.code !== "cold-wal") throw cause;
  }
  let database: DatabaseSync | undefined;
  try {
    const uri = pathToFileURL(options.databasePath);
    uri.searchParams.set("mode", "rw");
    const opened = new DatabaseSync(uri.href, { open: false, timeout: 5_000 });
    database = opened;
    opened.open();
    opened.prepare("PRAGMA schema_version").get();
    return { close: () => opened.close() };
  } catch (cause) {
    if (database !== undefined) closeAfterFailure(database);
    const error = translateHistoryBusy(cause);
    if (error instanceof ReviewHistoryError) throw error;
    throw new ReviewHistoryError("unreadable", "Review history cannot be opened for writing", { cause });
  }
}

/** Prepare receipts on the existing history file during writer transfer. */
export function provisionReviewReceipts(options: WriterOptions): void {
  openWritableHistory(options, provisionReceiptTable).database.close();
}

export function openReviewRoundWriter(options: WriterOptions): ReviewRoundWriter {
  const { database, checkIdentity, path } = openWritableHistory(options);
  return {
    databasePath: path,
    queueAidbPublication: (roundKey) => withWriteLock(database, checkIdentity, () => queueAidbPublication(database, roundKey)),
    recordAidbPublication: (roundKey, publication) => withWriteLock(database, checkIdentity, () =>
      recordAidbPublication(database, roundKey, publication)),
    recordRiskAnswer: (answer) => withWriteLock(database, checkIdentity, () => {
      verifyWriterSchema(database);
      recordRiskAnswerWithin(database, answer);
    }),
    recordRound: (input, timestamp) => {
      if (!database.isOpen) throw new ReviewHistoryError("invalid-use", "Review writer is closed");
      const validated = validateReviewRound(input, timestamp, input?.repo);
      if (!validated.ok) return validated;
      return withWriteLock(database, checkIdentity, () => {
        verifyWriterSchema(database);
        return recordWithin(database, validated.round, timestamp);
      });
    },
    recordClusterDisposition: (input, timestamp) => withWriteLock(database, checkIdentity, () => {
      verifyWriterSchema(database, "disposition");
      return recordDispositionWithin(database, normalizeDispositionInput(input), timestamp, storedRepoCounts(database));
    }),
    reactivateLegacyBatch: (targetBatchId, timestamp) => withWriteLock(database, checkIdentity, () => {
      verifyWriterSchema(database, "legacy");
      return reactivateLegacyWithin(database, targetBatchId, timestamp);
    }),
    changeRepositoryLink: (change) => withWriteLock(database, checkIdentity, () => {
      verifyWriterSchema(database);
      return changeRepositoryLinkWithin(database, change);
    }),
    writeWithReceipt: (identity, request) => withWriteLock(database, checkIdentity, () => writeReceipted(database, identity, request, options.requiredCompanies)),
    writeJudge(callerNodeId, request) {
      if (options.judgeWrites !== true) return judgeRefusal("JUDGE_WRITES_DISABLED", "Judge writes are disabled");
      const parsed = judgeWriteRequest.safeParse(request);
      if (!isReviewReceiptId(callerNodeId) || !parsed.success) return judgeRefusal("BAD_INPUT", "Invalid judge write");
      try {
        const clock = options.judgeClock ?? prepareHostJudgeClock();
        return withWriteLock(database, checkIdentity, () => {
          verifyWriterSchema(database);
          return writeJudgeWithin(database, callerNodeId, parsed.data, clock());
        });
      } catch (cause) {
        if (cause instanceof ReviewHistoryError && cause.code === "busy") return judgeRefusal("STORE_BUSY", cause.message);
        throw cause;
      }
    },
    close: () => {
      if (database.isOpen) database.close();
    },
  };
}
