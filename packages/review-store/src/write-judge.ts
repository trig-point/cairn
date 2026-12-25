import { subscriptionJudgeIdentities, subscriptionJudgeIdentity } from "@cairn/critic-harness/judge-identity-node";
import type { DatabaseSync } from "node:sqlite";
import { encodeReviewHistoryFrame } from "@cairn/contract/fleet";
import {
  subscriptionClaimReply, subscriptionTerminalReceipt, type SubscriptionClaimReply, type SubscriptionTerminalReceipt,
  judgeClaimReply, judgeTerminalReceipt, recordedJudgeRoundMatchesKey,
  type JudgeChoice,
  type JudgeClaimReply, type JudgeCompletionDetails, type JudgeRecordedRound,
  type JudgeTerminalReceipt, type JudgeWriteRequest,
  type JudgeOwner, judgeGrantTooLarge,
} from "@cairn/contract/judge-history";
import { ReviewHistoryError, type JudgeClock } from "./history-path.ts";
import { accountDefinition, accountTable, accountTableExists, checkJudgeOwner, choiceDefinition, choiceTable, choiceTableExists, judgeLeaseMilliseconds, judgeRefusal, ownerDefinition, ownerTable, ownerTableExists } from "./judge-owner.ts";
import { verifyJudgeSchema } from "./judge-schema.ts";
import { queryJudgeRoutingCounts, queryJudgeRuns } from "./query-judge.ts";
import { holdsSkipLabels } from "./query-review.ts";
import { operationDigest, readOperationReceipt, recordOperationReceipt } from "./receipts.ts";
import { changeOneReviewRow } from "./write-round.ts";

type Receipt = JudgeClaimReply | JudgeTerminalReceipt | SubscriptionClaimReply | SubscriptionTerminalReceipt;
export type JudgeWriteResult = Receipt | ReturnType<typeof judgeRefusal>;

type Claim = Extract<JudgeWriteRequest, { name: "judge.claim" }>;
type Terminal = Exclude<JudgeWriteRequest, Claim>;

function decodeClaimReceipt(request: Claim, value: unknown, tagged: boolean): JudgeClaimReply | SubscriptionClaimReply | undefined {
  const parsed = (tagged ? subscriptionClaimReply : judgeClaimReply).safeParse(value);
  if (!parsed.success || parsed.data.operationId !== request.operationId) return undefined;
  const receipt = parsed.data;
  if (receipt.status === "noop") return receipt.roundKey === request.arguments.roundKey ? receipt : undefined;
  if ("identity" in receipt && !Object.values(subscriptionJudgeIdentities)
    .some((identity) => operationDigest(identity) === operationDigest(receipt.identity))) return undefined;
  return receipt.judgeRunId === request.arguments.judgeRunId && receipt.round.roundKey === request.arguments.roundKey &&
    recordedJudgeRoundMatchesKey(receipt.round) ? receipt : undefined;
}

function decodeReceipt(request: JudgeWriteRequest, value: unknown): Receipt | undefined {
  const tagged = "subscription" in request.arguments.details;
  if (request.name === "judge.claim") {
    return decodeClaimReceipt(request, value, tagged);
  }
  const parsed = (tagged ? subscriptionTerminalReceipt : judgeTerminalReceipt).safeParse(value);
  const status = terminalStatus(request);
  if (!parsed.success || parsed.data.status !== status || parsed.data.operationId !== request.operationId ||
    parsed.data.judgeRunId !== request.arguments.judgeRunId || parsed.data.roundKey !== request.arguments.details.roundKey) return undefined;
  if (request.name !== "judge.complete") return parsed.data;
  const { judgments, recommendations } = request.arguments.details;
  const published = recommendations.filter((route) => route.recommendedRoute === "publish").length;
  return parsed.data.status === "completed" && parsed.data.judgments === judgments.length &&
    parsed.data.published === published && parsed.data.queued === recommendations.length - published &&
    parsed.data.suppressRecommended === 0 ? parsed.data : undefined;
}

function receiptFits(request: JudgeWriteRequest, receipt: Receipt): boolean {
  const fields = { requestId: "r".repeat(128), name: request.name, operationId: request.operationId,
    result: { outcome: "judge-result", result: receipt } as const };
  return encodeReviewHistoryFrame({ type: "connector.review-history.serve.reply", ...fields }) !== undefined &&
    encodeReviewHistoryFrame({ type: "connector.review-history.reply", ...fields }) !== undefined;
}

function recordAccount(database: DatabaseSync, judgeRunId: string, account: string | undefined): void {
  if (account === undefined) return;
  if (!accountTableExists(database)) database.exec(accountDefinition);
  changeOneReviewRow(database.prepare(`INSERT INTO main.${accountTable} VALUES (?, ?)`), judgeRunId, account);
}

function recordChoice(database: DatabaseSync, judgeRunId: string, choice: JudgeChoice | undefined): void {
  if (choice === undefined) return;
  if (!choiceTableExists(database)) database.exec(choiceDefinition);
  changeOneReviewRow(database.prepare(`INSERT INTO main.${choiceTable} VALUES (?, ?, ?)`), judgeRunId, choice.claude, choice.codex);
}

/** What a claim carries beside the run itself, each kept in its own optional table. */
function recordClaimExtras(database: DatabaseSync, judgeRunId: string, details: Claim["arguments"]["details"]): void {
  if ("account" in details) recordAccount(database, judgeRunId, details.account);
  if ("choice" in details) recordChoice(database, judgeRunId, details.choice);
}

function claim(database: DatabaseSync, callerNodeId: string, request: Claim, clock: JudgeClock): JudgeWriteResult {
  const { operationId, arguments: { roundKey, judgeRunId, details } } = request;
  if ("preflightFailure" in details) return judgeRefusal(details.preflightFailure.code, details.preflightFailure.message);
  const tagged = "subscription" in details;
  // A paid claim names the model and effort that will score; a skip carries its fixed labels.
  const labels = "subscription" in details ? subscriptionJudgeIdentities[details.judge ?? "JUDGE_SONNET"]
    : { model: details.model, effort: details.effort };
  const reply = tagged ? subscriptionClaimReply : judgeClaimReply;
  const tag = tagged ? { subscription: 1 } : {};
  const timestamp = new Date(clock.wallMs).toISOString();
  const exists = ownerTableExists(database);
  const runs = queryJudgeRuns(database, roundKey, timestamp, () => clock);
  const active = runs.findLast((run) => run.status === "completed") ??
    runs.findLast((run) => run.status === "claimed" && !run.stale);
  // Same-node overlap is stopped by the durable admission row, then the single active judge, then the node lock.
  // The local listener's judge-write refusal is the boundary. The late older claim race after a fresh grant is accepted
  // because the sidecar holds one pending relay per leg and forwards only while the requester leg is current.
  const supersedes = tagged && active?.status === "claimed" && active.judgeRunId !== judgeRunId &&
    exists && callerNodeId.length > 0 && database.prepare(`SELECT 1 FROM main.${ownerTable}
      WHERE round_key = ? AND judge_run_id = ? AND caller_node_id = ?`)
      .get(roundKey, active.judgeRunId, callerNodeId) !== undefined;
  if (active !== undefined && !supersedes) {
    const { judgeRunId, status, message, costUsd, costStatus, costUnavailable } = active;
    const receipt = reply.parse({ ...tag, ok: true, status: "noop", operationId, roundKey,
      run: { judgeRunId, status, stale: false, message, costUsd, costStatus, costUnavailable } });
    return receiptFits(request, receipt) ? receipt : judgeRefusal(judgeGrantTooLarge, "Judge grant exceeds the reply limit");
  }
  const snapshot = readSnapshot(database, roundKey);
  if (!snapshot) return judgeRefusal("JUDGE_ROUND_NOT_FOUND", "Recorded review round was not found");
  if (database.prepare("SELECT 1 FROM main.review_judge_run WHERE judge_run_id = ?").get(judgeRunId)) {
    return judgeRefusal("JUDGE_RUN_CONFLICT", "Judge run ID is already in use");
  }
  const receipt = reply.parse({ ...tag, ...(tagged ? { identity: labels } : {}), ok: true, status: "claimed", operationId, judgeRunId,
    round: snapshot });
  if (!decodeReceipt(request, receipt)) throw new ReviewHistoryError("invalid-row", "Invalid recorded judge round identity");
  if (!receiptFits(request, receipt)) return judgeRefusal(judgeGrantTooLarge, "Judge grant exceeds the reply limit");
  if (!exists) database.exec(ownerDefinition);
  // The legacy unique index counts an expired claimed row until it is abandoned.
  database.prepare(`UPDATE main.review_judge_run SET status = 'failed', failure_code = 'abandoned', updated_at = ?,
    message = ?, cost_status = 'unknown', cost_unavailable = ?
    WHERE round_key = ? AND status = 'claimed'`).run(timestamp,
    supersedes ? "Judge claim replaced after interruption" : "Judge claim expired",
    supersedes ? "The original judge cost was never reported before replacement"
      : "the run was reclaimed after its owner stopped reporting, so its cost was never observed",
    roundKey);
  changeOneReviewRow(database.prepare(`INSERT INTO main.review_judge_run
    (judge_run_id, round_key, model, effort, cost_usd, cost_status, cost_unavailable, status, message, recorded_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?, 'claimed', 'claimed', ?, ?)`), judgeRunId, roundKey, labels.model, labels.effort,
  details.skip ? "known" : "unknown", details.skip ? null : "Judge cost has not been reported", timestamp, timestamp);
  changeOneReviewRow(database.prepare(`INSERT INTO main.${ownerTable} VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(round_key) DO UPDATE SET judge_run_id = excluded.judge_run_id, caller_node_id = excluded.caller_node_id,
      claim_operation_id = excluded.claim_operation_id, boot_id = excluded.boot_id, expires_at_ms = excluded.expires_at_ms`),
  roundKey, judgeRunId, callerNodeId, operationId, clock.bootId, clock.elapsedMs + judgeLeaseMilliseconds);
  recordClaimExtras(database, judgeRunId, details);
  return receipt;
}

function readSnapshot(database: DatabaseSync, roundKey: string) {
  const round = database.prepare("SELECT target_ref FROM main.review_round WHERE round_key = ?").get(roundKey);
  if (!round) return undefined;
  const findings = database.prepare(`SELECT finding_id, summary, severity, locations_json
    FROM main.review_finding WHERE round_key = ? ORDER BY finding_id`).all(roundKey)
    .map((finding) => ({ id: finding.finding_id, summary: finding.summary, severity: finding.severity,
      locations: JSON.parse(String(finding.locations_json)) as unknown }));
  return { roundKey, targetRef: round.target_ref, findings };
}

export function judgeGrantMatchesRound(database: DatabaseSync, round: JudgeRecordedRound): boolean {
  return operationDigest(readSnapshot(database, round.roundKey) ?? null) === operationDigest(round);
}

/** A claim is re-read from its owner alone, which names no account, judge or choice, so the receipt digest leaves them out. */
function digestedArguments(request: JudgeWriteRequest): unknown {
  if (request.name !== "judge.claim" || !("subscription" in request.arguments.details)) return request.arguments;
  const details = { ...request.arguments.details };
  delete details.account;
  delete details.judge;
  delete details.choice;
  return { ...request.arguments, details };
}

/** An untagged claim is a skip or a paid round; the run row it wrote holds the model and effort the claim carried. */
function untaggedClaimDetails(database: DatabaseSync, judgeRunId: string) {
  const row = database.prepare("SELECT model, effort FROM main.review_judge_run WHERE judge_run_id = ?").get(judgeRunId);
  if (typeof row?.model !== "string" || typeof row.effort !== "string") return undefined;
  return holdsSkipLabels(row.model, row.effort)
    ? { skip: true as const, model: "operator-skip" as const, effort: "none" as const }
    : { skip: false as const, model: row.model, effort: row.effort };
}

export function readJudgeClaimReceipt(database: DatabaseSync, callerNodeId: string, owner: JudgeOwner, tagged: boolean) {
  const details = tagged ? { skip: false as const, subscription: 1 as const } : untaggedClaimDetails(database, owner.judgeRunId);
  if (details === undefined) return undefined;
  const request: Claim = { name: "judge.claim", operationId: owner.claimOperationId,
    arguments: { roundKey: owner.roundKey, judgeRunId: owner.judgeRunId, details } };
  const saved = readOperationReceipt(database, { callerNodeId, operationId: owner.claimOperationId });
  if (saved === undefined) return null;
  if (saved.operation !== request.name || saved.request_digest !== operationDigest(request.arguments)) return undefined;
  let value: unknown;
  try { value = JSON.parse(String(saved.result_json)); } catch { return undefined; }
  return decodeClaimReceipt(request, value, tagged);
}

export function judgeClaimEvidence(database: DatabaseSync, callerNodeId: string, owner: JudgeOwner, tagged: boolean) {
  const receipt = readJudgeClaimReceipt(database, callerNodeId, owner, tagged);
  return receipt?.status === "claimed" ? receipt : undefined;
}

export function readSubscriptionTerminal(database: DatabaseSync, callerNodeId: string, owner: JudgeOwner,
  operationId: string, status: SubscriptionTerminalReceipt["status"]) {
  const saved = readOperationReceipt(database, { callerNodeId, operationId });
  if (saved === undefined) return null;
  if (saved.operation !== (status === "completed" ? "judge.complete" : "judge.fail")) return undefined;
  let value: unknown;
  try { value = JSON.parse(String(saved.result_json)); } catch { return undefined; }
  const receipt = subscriptionTerminalReceipt.safeParse(value);
  return receipt.success && receipt.data.status === status && receipt.data.operationId === operationId &&
    receipt.data.roundKey === owner.roundKey && receipt.data.judgeRunId === owner.judgeRunId ? receipt.data : undefined;
}

function validCompletion(database: DatabaseSync, judgeRunId: string, details: JudgeCompletionDetails): boolean {
  const { roundKey, judgeVersion, judgments, recommendations } = details;
  const remaining = new Set(database.prepare("SELECT finding_id FROM main.review_finding WHERE round_key = ?")
    .all(roundKey).map((row) => row.finding_id));
  const routes = new Map(recommendations.map((route) => [route.findingId, route]));
  return details.routingProvenance.judgeRunId === judgeRunId && remaining.size === judgments.length &&
    judgments.length === recommendations.length && routes.size === recommendations.length &&
    judgments.every((judgment) => {
      const route = routes.get(judgment.findingId);
      return remaining.delete(judgment.findingId) && judgment.roundKey === roundKey && judgment.judgeVersion === judgeVersion &&
        route?.judgeVersion === judgeVersion && route.rulesetVersion === judgment.rulesetVersion && route.recommendedRoute === judgment.route;
    });
}

function recordCompletion(database: DatabaseSync, details: JudgeCompletionDetails, timestamp: string): void {
  const judgment = database.prepare(`INSERT INTO main.review_finding_judgment
    (round_key, finding_id, judge_version, ruleset_version, reasoning, confidence, rank, route, reason, evidence_ids_json, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(round_key, finding_id, judge_version) DO UPDATE SET ruleset_version = excluded.ruleset_version,
      reasoning = excluded.reasoning, confidence = excluded.confidence, rank = excluded.rank, route = excluded.route,
      reason = excluded.reason, evidence_ids_json = excluded.evidence_ids_json, recorded_at = excluded.recorded_at`);
  const routing = database.prepare(`INSERT INTO main.review_finding_routing
    (round_key, finding_id, route, recommended_route, reason_code, judge_version, ruleset_version,
      router_version, recorded_at, actor, operation, judge_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const { actor, operation, judgeRunId } = details.routingProvenance;
  for (const row of details.judgments) {
    changeOneReviewRow(judgment, row.roundKey, row.findingId, row.judgeVersion, row.rulesetVersion, row.reasoning,
      row.confidence, row.rank, row.route, row.reason, JSON.stringify(row.evidenceIds), timestamp);
    changeOneReviewRow(routing, row.roundKey, row.findingId, row.route, row.route, `judge-recommended-${row.route}`, row.judgeVersion,
      row.rulesetVersion, "presentation-routing:v1", timestamp, actor, operation, judgeRunId);
  }
}

/** A skip claim ends only in a skip, and a paid claim only in a completion or failure. */
function writeMatchesClaim(database: DatabaseSync, request: Terminal, tagged: boolean): boolean {
  return tagged || (request.name === "judge.skip") === (untaggedClaimDetails(database, request.arguments.judgeRunId)?.skip === true);
}

function terminalStatus(request: Terminal): JudgeTerminalReceipt["status"] {
  switch (request.name) {
    case "judge.complete": return "completed";
    case "judge.fail": return "failed";
    case "judge.skip": return "skipped";
  }
}

function finish(database: DatabaseSync, callerNodeId: string, request: Terminal, clock: JudgeClock): JudgeWriteResult {
  const { operationId, arguments: { judgeRunId, details } } = request;
  const { roundKey, claimOperationId, costUsd, costStatus, costUnavailable } = details;
  const tagged = "subscription" in details;
  const identity = { roundKey, judgeRunId, claimOperationId };
  const owner = checkJudgeOwner(database, callerNodeId, identity, clock);
  const orphan = "settledOrphan" in details && details.settledOrphan === true;
  if (!orphan && !owner.ok) return owner;
  if (orphan && owner.ok) return judgeRefusal("JUDGE_LEASE_STILL_HELD", "Judge claim is still held");
  const grant = judgeClaimEvidence(database, callerNodeId, identity, tagged);
  if (!grant) return judgeRefusal("BAD_INPUT", "Original judge claim could not be verified");
  if (!writeMatchesClaim(database, request, tagged)) return judgeRefusal("BAD_INPUT", "Judge write does not match its claim");
  const timestamp = new Date(clock.wallMs).toISOString();
  const status = terminalStatus(request);
  const terminal = { ...(tagged ? { subscription: 1 } : {}), ok: true, operationId, roundKey, judgeRunId, status };
  let result: unknown = terminal;
  if (request.name === "judge.complete") {
    const completion = request.arguments.details;
    const granted = (grant as Partial<Extract<SubscriptionClaimReply, { status: "claimed" }>>).identity;
    if (!judgeGrantMatchesRound(database, grant.round) ||
      (tagged && completion.judgeVersion !== granted?.judgeVersion) ||
      completion.judgments.some(judgment => judgment.rulesetVersion !== subscriptionJudgeIdentity.rulesetVersion) ||
      !validCompletion(database, judgeRunId, completion)) {
      return judgeRefusal("BAD_INPUT", "Judgments and routes do not match the recorded findings");
    }
    recordCompletion(database, completion, timestamp);
    const count = completion.judgments.length;
    result = { ...terminal, judgments: count, routings: count, ...queryJudgeRoutingCounts(database, roundKey) };
  }
  const receipt = (tagged ? subscriptionTerminalReceipt : judgeTerminalReceipt).parse(result);
  if (!receiptFits(request, receipt)) throw new ReviewHistoryError("invalid-row", "Judge terminal receipt exceeds the reply limit");
  const changed = database.prepare(`UPDATE main.review_judge_run
    SET status = ?, updated_at = ?, cost_usd = ?, cost_status = ?, cost_unavailable = ?, failure_code = ?, message = ?
    WHERE judge_run_id = ? AND round_key = ? AND (status = 'claimed' OR (? AND status = 'failed' AND failure_code = 'abandoned'))`)
    .run(status, timestamp, costUsd, costStatus, costUnavailable, "code" in details ? details.code : null,
  "message" in details ? details.message : "completed", judgeRunId, roundKey, Number(orphan));
  if (changed.changes !== 1) {
    if (orphan) return judgeRefusal("JUDGE_LEASE_NOT_HELD", "Judge claim is already settled");
    throw new ReviewHistoryError("invalid-row", "Live judge claim could not be settled");
  }
  if (ownerTableExists(database)) {
    database.prepare(`DELETE FROM main.${ownerTable} WHERE round_key = ? AND judge_run_id = ?
      AND caller_node_id = ? AND claim_operation_id = ?`).run(roundKey, judgeRunId, callerNodeId, claimOperationId);
  }
  return receipt;
}

export function writeJudgeWithin(database: DatabaseSync, callerNodeId: string, request: JudgeWriteRequest, clock: JudgeClock): JudgeWriteResult {
  verifyJudgeSchema(database);
  const result = recordOperationReceipt(database, { callerNodeId, operationId: request.operationId }, request.name, digestedArguments(request),
    () => request.name === "judge.claim" ? claim(database, callerNodeId, request, clock) : finish(database, callerNodeId, request, clock),
    (receipt) => decodeReceipt(request, receipt));
  return "message" in result || result.ok ? result : judgeRefusal(result.code, "Operation ID is already in use");
}
