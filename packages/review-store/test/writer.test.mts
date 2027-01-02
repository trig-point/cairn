import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mergeReviewsInput, mergeReviewsReply, repairStartInput, roundInput } from "@cairn/contract/review-history-tools";
import type { ReviewHistoryOperation, ReviewHistoryServeOperation } from "@cairn/contract/fleet";
import { judgeClaimReply, type JudgeOwner, type JudgeWriteRequest } from "@cairn/contract/judge-history";
import { test } from "node:test";
import { JudgeBudgetExhaustedError, JudgeSeatFailure, ReviewCapacityUnavailable } from "@cairn/critic-harness/judge-execution";
import type { TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { dispatchBackfillPreview, dispatchReviewHistoryTool, dispatchScorecardVerify, openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, readJudgePreflight, REVIEW_SERVICE_VERSION, writeReviewMutation } from "../src/index.ts";
import { subscriptionJudgeIdentities } from "@cairn/critic-harness/judge-identity-node";
import { fallbackReviewRoster, reviewPanelRoster } from "@cairn/critic-harness";
import { judgeLeaseMilliseconds } from "../src/judge-owner.ts";
import { recoverSubscriptionJudgeRound, runReviewJudgeRound, type JudgeHistoryCall, type SubscriptionJudgeAdmission,
  type SubscriptionJudgeChoice } from "../src/judge-round.ts";
import { refusedMutations } from "../src/mutation-refusal.ts";
import type { ClusterDispositionInput, JudgeHistoryOptions, ReviewToolStore } from "../src/index.ts";
import type { ReviewRoundInput } from "../src/round/index.ts";
import { sourceSnapshotSchemas, type ReviewRound } from "@cairn/contract/tracked-work";
import { companiesNowOf, countReview, offeredCompanies, sameReviewer, type CountInput, type CountRound, type CountRun } from "../src/review-count.ts";
import { countHead, pullRequestRunKeys, readStoredRunSlices, unrecordedPullRequestRuns } from "../src/panel-runs.ts";
import { REVISION_FIVE_SCHEMA } from "../src/revision-five-schema.ts";
import { readPullRequestRounds } from "../src/report-rounds.ts";
import { replayReadiness } from "../src/risk/replay-readiness.ts";
import { RISK_RULES, SCORE_VERSION } from "../src/risk/index.ts";
import { queryLiveScorecard } from "../src/scorecard.ts";
import { easternDay } from "@cairn/contract/review-report";
import { loadSql } from "./support.mts";

const captured = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: { input: ReviewRoundInput; context: { timestamp: string; labels: [string, unknown][] };
    expected: { roundKey: string; payloadJson: string; events: string[] } }[];
  invalid: { input: ReviewRoundInput; expected: unknown };
};
const { input, context: { timestamp, labels }, expected } = captured.fixtures[0]!;

function fixture(context: TestContext, judgeClock?: NonNullable<JudgeHistoryOptions["judgeClock"]>) {
  const directory = mkdtempSync(join(tmpdir(), "review-writer-"));
  const databasePath = join(directory, "history #%.db");
  const sql = new DatabaseSync(databasePath);
  loadSql(sql, readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8"),
    judgeClock ? readFileSync(new URL("./judge-revision-2.sql", import.meta.url), "utf8") : "",
    "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  sql.exec("PRAGMA journal_mode = WAL");
  sql.prepare(`INSERT INTO review_cluster_disposition
    (repo, cluster_key, identity_key_version, family_label, action, recorded_at)
    VALUES ('fixture-owner/rounds', ?, 'exact:v1', 'fixture-family', 'campaign', ?)`).run(labels[0]![0], timestamp);
  const options = { databasePath, environment: {} };
  const handles: { close(): void }[] = [];
  const open = (judgeOptions: Pick<Parameters<typeof openReviewRoundWriter>[0], "judgeWrites" | "judgeClock"> = {}) => {
    const writer = openReviewRoundWriter({ ...options, ...judgeOptions });
    handles.push(writer);
    return writer;
  };
  context.after(() => {
    for (const handle of handles.reverse()) handle.close();
    if (sql.isOpen) sql.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const read = () => {
    const reader = openReviewHistory(judgeClock ? { ...options, judgeClock } : options);
    handles.push(reader);
    return reader;
  };
  return { sql, open, read, options, handles };
}

const judgeOwner = { roundKey: expected.roundKey, judgeRunId: "judge-run", claimOperationId: "claim-id" };
const claim = (owner: JudgeOwner, skip = false): JudgeWriteRequest => ({
  name: "judge.claim", operationId: owner.claimOperationId, arguments: {
    roundKey: owner.roundKey, judgeRunId: owner.judgeRunId, details: skip ? { skip: true, model: "operator-skip", effort: "none" } : { skip: false, subscription: 1 },
  },
});
const cost = { updatedAt: timestamp, costUsd: 0, costStatus: "known", costUnavailable: null } as const;
const terminal = <Details extends object>(owner: JudgeOwner, details: Details) => ({
  operationId: "terminal-id", arguments: { judgeRunId: owner.judgeRunId,
    details: { roundKey: owner.roundKey, claimOperationId: owner.claimOperationId, ...cost, ...details } },
});
const failJudge = (owner: JudgeOwner): Extract<JudgeWriteRequest, { name: "judge.fail" }> =>
  ({ name: "judge.fail", ...terminal(owner, { subscription: 1 as const, code: "evidence_failed" as const, message: "Fixture failure" }) });
const skipJudge = (owner: JudgeOwner): JudgeWriteRequest =>
  ({ name: "judge.skip", ...terminal(owner, { message: "Fixture skip" }) });
const sonnetVersion = "judge:sha256:b42e018ca82eaedc3661ac8188fe5cf21e322c13686a19c45459b6f14df40e3d";
const completeJudge = (owner: JudgeOwner, findingIds: string[], judgeVersion = sonnetVersion): Extract<JudgeWriteRequest, { name: "judge.complete" }> => {
  const recommendations = findingIds.map((findingId, index) => ({
    findingId, recommendedRoute: index === 0 ? "publish" as const : "queue" as const, judgeVersion, rulesetVersion: "validity-rules:v2",
  }));
  return { name: "judge.complete", ...terminal(owner, {
    subscription: 1 as const, judgeVersion,
    routingProvenance: { actor: "cairn-review-loop", operation: "review_judge_round", judgeRunId: owner.judgeRunId } as const,
    recommendations, judgments: recommendations.map(({ recommendedRoute, ...finding }) => ({
      ...finding, roundKey: owner.roundKey, reasoning: "", confidence: 1, rank: 0, route: recommendedRoute,
      reason: "fixture", evidenceIds: [], recordedAt: timestamp,
    })),
  }) };
};

const { JUDGE_SONNET: sonnet, JUDGE_CODEX: codex } = subscriptionJudgeIdentities;
const codexVersion = "judge:sha256:802899471140c611b940a8cf9f270087830a4fa51b5635a4b187c8fe2d7a1bab";
const codexClaim = (owner: JudgeOwner): JudgeWriteRequest => ({
  name: "judge.claim", operationId: owner.claimOperationId, arguments: {
    roundKey: owner.roundKey, judgeRunId: owner.judgeRunId, details: { skip: false, subscription: 1, judge: "JUDGE_CODEX" },
  },
});

const testClock = () => ({ wallMs: Date.parse(timestamp), elapsedMs: 0, bootId: "fixture-boot" });

function judgeFixture(context: TestContext) {
  const clock = testClock();
  const enabled = { judgeWrites: true, judgeClock: () => clock };
  const world = fixture(context, enabled.judgeClock);
  const writer = world.open(enabled);
  assert.equal(writer.recordRound(input, timestamp).ok, true);
  provisionReviewReceipts(world.options);
  const advance = (milliseconds: number) => { clock.wallMs += milliseconds; clock.elapsedMs += milliseconds; };
  return { ...world, advance, clock, enabled, writer };
}

void test("subscription scoring uses a live grant and replays its exact receipt", async context => {
  const world = judgeFixture(context);
  const reader = world.read();
  const attempts: string[] = [];
  const terminalIds: string[] = [];
  const call: JudgeHistoryCall = operation => {
    attempts.push(operation.name === "judge.preflight" && "check" in operation.arguments ? operation.arguments.check : operation.name);
    const result = operation.name === "judge.preflight"
      ? readJudgePreflight({ ...world.options, ...world.enabled }, "member", operation.arguments)
      : operation.name === "judge.runs"
        ? { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, timestamp) }
        : world.writer.writeJudge("member", operation);
    if (operation.name === "judge.complete") {
      terminalIds.push(operation.operationId);
      if (terminalIds.length <= 3) return Promise.resolve({ outcome: "delivery-unconfirmed" });
    }
    return Promise.resolve({ outcome: "judge-result", result });
  };
  const request = { roundKey: expected.roundKey, repoRoot: "/fixture" };
  const options = { callerNodeId: "member", invocationId: "score-replay", waitForHistoryRetry: () => assert.fail("Terminal retry used the ordinary history backoff") };
  assert.equal(await recoverSubscriptionJudgeRound(request, call, options), undefined);
  assert.deepEqual(attempts.splice(0), ["receipts"]);

  const admission: SubscriptionJudgeAdmission = {
    identity: sonnet,
    withSeat(runId, count, run) {
      attempts.push("reserved");
      return run(round => {
        attempts.push("scored");
        assert.equal(count, round.findings.length);
        assert.ok(count > 0);
        const details = completeJudge({ ...judgeOwner, judgeRunId: runId }, round.findings.map(finding => finding.id)).arguments.details;
        return Promise.resolve({ ok: true, decision: { judgeVersion: details.judgeVersion, judgments: details.judgments,
          recommendations: details.recommendations }, cost: { costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" } });
      }, context.signal);
    },
  };
  const verified = await recoverSubscriptionJudgeRound(request, call, { ...options, admission });
  assert.ok(verified?.receipt?.status === "completed" && verified.receipt.judgments > 0);
  assert.equal(verified.receipt.routings, verified.receipt.judgments);
  assert.deepEqual(attempts.splice(0), ["receipts", "readiness", "reserved", "judge.claim", "grant", "scored",
    "judge.complete", "judge.complete", "judge.complete", "receipts"]);
  assert.equal(new Set(terminalIds).size, 1);
  assert.equal(verified.receipt.operationId, terminalIds[0]);
  assert.deepEqual(await recoverSubscriptionJudgeRound(request, call, { ...options, admission }), verified);
  assert.deepEqual(attempts, ["receipts", "judge.runs"]);
});

void test("subscription scoring returns the existing judge without scoring", async context => {
  const world = judgeFixture(context);
  const reader = world.read();
  const grant = world.writer.writeJudge("member", claim(judgeOwner));
  assert.ok(grant.ok && grant.status === "claimed");
  const call: JudgeHistoryCall = operation => {
    if (operation.name === "judge.preflight") {
      assert.notEqual("check" in operation.arguments && operation.arguments.check, "grant");
      return Promise.resolve({ outcome: "judge-result",
        result: readJudgePreflight({ ...world.options, ...world.enabled }, "requester", operation.arguments) });
    }
    if (operation.name === "judge.runs") {
      return Promise.resolve({ outcome: "judge-result",
        result: { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, timestamp) } });
    }
    if (operation.name === "judge.routing-counts") {
      return Promise.resolve({ outcome: "judge-result",
        result: { ok: true, ...reader.queryJudgeRoutingCounts(expected.roundKey) } });
    }
    assert.equal(operation.name, "judge.claim");
    return Promise.resolve({ outcome: "judge-result", result: world.writer.writeJudge("requester", operation) });
  };
  const admission: SubscriptionJudgeAdmission = {
    identity: sonnet,
    withSeat(_runId, _count, run) {
      return run(() => assert.fail("An existing judge does not authorize scoring"), context.signal);
    },
  };
  const request = { roundKey: expected.roundKey, repoRoot: "/fixture" };
  const heldRequest = { callerNodeId: "requester", invocationId: "other-claimed", admission };
  for (const runStatus of ["claimed", "completed"] as const) {
    if (runStatus === "completed") {
      const completion = completeJudge(judgeOwner, grant.round.findings.map(finding => finding.id));
      assert.equal(world.writer.writeJudge("member", completion).ok, true);
    }
    const options = { callerNodeId: "requester", invocationId: `other-${runStatus}`, admission };
    const response = await recoverSubscriptionJudgeRound(request, call, options);
    assert.equal(response?.result.status, "noop");
    assert.equal(response.result.runStatus, runStatus);
    assert.equal(response.result.judgeRunId, judgeOwner.judgeRunId);
    assert.equal(response.receipt, undefined);
    assert.deepEqual(await recoverSubscriptionJudgeRound(request, call, options), response);
  }
  await context.test("same-invocation replay reports the holder that completed", async () => {
    const replay = await recoverSubscriptionJudgeRound(request, call, heldRequest);
    assert.equal(replay?.result.status, "noop");
    assert.equal(replay.result.runStatus, "completed");
    assert.equal(replay.result.judgeRunId, judgeOwner.judgeRunId);
  });
});

void test("a fresh subscription scores after a connector restart on the same boot", async parent => {
  for (const interruption of ["lost claim reply", "exhausted terminal write", "caller drained", "caller killed before launch"]) await parent.test(interruption, async context => {
    const world = judgeFixture(context);
    const reader = world.read();
    let writer = world.writer;
    let interrupted = false;
    let terminalWrites = 0;
    let scores = 0;
    let seatActive = false;
    const callerStopping = new AbortController();
    const call: JudgeHistoryCall = operation => {
      if (operation.name === "judge.preflight") {
        return Promise.resolve({ outcome: "judge-result", result: readJudgePreflight({ ...world.options, ...world.enabled }, "member", operation.arguments) });
      }
      if (operation.name === "judge.runs") {
        return Promise.resolve({ outcome: "judge-result", result: { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, timestamp) } });
      }
      if (operation.name === "judge.complete" && !interrupted) {
        terminalWrites++;
        return Promise.resolve({ outcome: "delivery-unconfirmed" });
      }
      const result = writer.writeJudge("member", operation);
      if (!interrupted && operation.name === "judge.claim") {
        if (interruption === "caller killed before launch") callerStopping.abort();
        if (interruption === "lost claim reply" || interruption === "caller killed before launch") return Promise.resolve({ outcome: "delivery-unconfirmed" });
      }
      return Promise.resolve({ outcome: "judge-result", result });
    };
    const admission: SubscriptionJudgeAdmission = {
    identity: sonnet,
      async withSeat(runId, _count, run) {
        assert.equal(seatActive, false, "A previous seat is still active");
        try {
          return await run(round => {
            seatActive = true;
            scores++;
            const details = completeJudge({ ...judgeOwner, judgeRunId: runId }, round.findings.map(finding => finding.id)).arguments.details;
            if (interruption === "caller drained" && !interrupted) callerStopping.abort();
            return Promise.resolve({ ok: true, decision: { judgeVersion: details.judgeVersion, judgments: details.judgments,
              recommendations: details.recommendations }, cost: { costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" } });
          }, interrupted ? context.signal : callerStopping.signal);
        } finally { seatActive = false; }
      },
    };
    const request = { roundKey: expected.roundKey, repoRoot: "/fixture" };
    const options = { callerNodeId: "member", invocationId: "original", admission, settled: () => Promise.resolve(!seatActive), waitForHistoryRetry: () => Promise.resolve() };
    const run = (invocationId: string, signal = context.signal) =>
      recoverSubscriptionJudgeRound(request, call, { ...options, invocationId, signal });
    assert.equal(await run("original", callerStopping.signal), undefined, interruption);
    const held = () => reader.queryJudgeRuns(expected.roundKey, timestamp).find(run => run.status === "claimed");
    const original = held();
    assert.ok(original && !original.stale, interruption);
    const scoredBeforeRestart = Number(interruption === "exhausted terminal write" || interruption === "caller drained");
    assert.equal(scores, scoredBeforeRestart, interruption);
    assert.equal(seatActive, false, interruption);
    assert.equal(terminalWrites, interruption === "exhausted terminal write" ? 3 : 0, interruption);
    if (interruption === "lost claim reply" || interruption === "exhausted terminal write") {
      writer.close();
      writer = world.open(world.enabled);
    }
    interrupted = true;
    assert.equal(await run("original"), undefined, interruption);
    assert.deepEqual(held(), original);
    const fresh = await run("fresh");
    assert.equal(fresh?.receipt?.status, "completed", interruption);
    assert.equal(held(), undefined);
    assert.deepEqual(await run("fresh"), fresh);
    assert.equal(scores, scoredBeforeRestart + 1, interruption);
  });
});

void test("an unverified subscription drain keeps an expired claim uncertain until scorer-off recovery", async context => {
  const world = judgeFixture(context);
  const reader = world.read();
  let claims = 0;
  let failures = 0;
  const call: JudgeHistoryCall = operation => {
    if (operation.name === "judge.claim") claims++;
    if (operation.name === "judge.fail") failures++;
    const result = operation.name === "judge.preflight"
      ? readJudgePreflight({ ...world.options, ...world.enabled }, "member", operation.arguments)
      : operation.name === "judge.runs"
        ? { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, new Date(world.clock.wallMs).toISOString()) }
        : world.writer.writeJudge("member", operation);
    return Promise.resolve({ outcome: "judge-result", result });
  };
  const request = { roundKey: expected.roundKey, repoRoot: "/fixture" };
  const options = { callerNodeId: "member", invocationId: "drain-replay", waitForHistoryRetry: async () => {} };
  const admission: SubscriptionJudgeAdmission = {
    identity: sonnet,
    withSeat(_runId, _count, run) {
      return run(() => Promise.reject(new Error("Paid review drain unverified")), context.signal);
    },
  };
  const refused: SubscriptionJudgeAdmission = { ...admission, withSeat() { return Promise.reject(new Error("Seat unavailable")); } };
  assert.equal((await recoverSubscriptionJudgeRound(request, call, { ...options, admission: refused }))?.result.status, "failed");
  assert.equal(claims, 0);
  assert.equal(await recoverSubscriptionJudgeRound(request, call, { ...options, admission }), undefined);
  const scorerOff = { ...options, settled: () => Promise.resolve(true) };
  assert.equal(await recoverSubscriptionJudgeRound(request, call, scorerOff), undefined);
  assert.equal(failures, 1);
  world.advance(3_600_001);
  assert.equal(await recoverSubscriptionJudgeRound(request, call, { ...options, admission }), undefined);
  assert.equal(failures, 1);
  assert.equal((await recoverSubscriptionJudgeRound(request, call, scorerOff))?.receipt?.status, "failed");
  assert.equal(claims, 1);
  assert.equal(failures, 2);
});

function skipRound(world: ReturnType<typeof judgeFixture>) {
  const reader = world.read();
  const runs = () => reader.queryJudgeRuns(expected.roundKey, new Date(world.clock.wallMs).toISOString());
  const call: JudgeHistoryCall = (operation) => {
    switch (operation.name) {
      case "judge.runs": return Promise.resolve({ outcome: "judge-result", result: { ok: true, runs: runs() } });
      case "judge.claim":
      case "judge.skip": return Promise.resolve({ outcome: "judge-result", result: world.writer.writeJudge("member", operation) });
      default: assert.fail("Unexpected skip fixture operation: " + operation.name);
    }
  };
  const run = (id: string, callHistory = call, signal?: AbortSignal) =>
    runReviewJudgeRound({ roundKey: expected.roundKey, repoRoot: world.options.databasePath, skip: true }, callHistory, {
      callerNodeId: "member", skipInvocation: { id, credentialRef: undefined }, ...(signal === undefined ? {} : { signal }),
      waitForHistoryRetry: () => Promise.resolve(),
    });
  return { call, run, runs };
}

void test("retries transient history reads after a committed skip claim", async (context) => {
  const world = skipRound(judgeFixture(context));
  let failedReads = 0;
  let claimCommitted = false;
  const reply = await world.run("transient-read", async (operation) => {
    if (claimCommitted && operation.name === "judge.runs") {
      if (++failedReads === 1) return { outcome: "unavailable", reason: "data-host-unavailable" };
      if (failedReads === 2) return { outcome: "judge-result", result: { ok: false, code: "STORE_ERROR", message: "Review history lock is busy" } };
    }
    const result = await world.call(operation);
    if (operation.name === "judge.claim") {
      assert.equal(result.outcome, "judge-result");
      assert.equal(judgeClaimReply.parse(result.result).status, "claimed");
      claimCommitted = true;
    }
    return result;
  });
  assert.equal(reply.status, "skipped", JSON.stringify(reply));
  assert.deepEqual(world.runs().map(({ judgeRunId, status }) => ({ judgeRunId, status })),
    [{ judgeRunId: reply.judgeRunId, status: "skipped" }]);
});

void test("a same-node skip returns the live claim without writing", async context => {
  const fixture = judgeFixture(context);
  assert.ok(fixture.writer.writeJudge("member", claim(judgeOwner)).ok);
  const world = skipRound(fixture);
  const operations: string[] = [];
  const response = await world.run("live-skip", operation => {
    operations.push(operation.name);
    return world.call(operation);
  });
  assert.equal(response.status, "noop");
  assert.equal(response.judgeRunId, judgeOwner.judgeRunId);
  assert.deepEqual(operations, ["judge.runs"]);
});

void test("an expired claim-only skip can be retried with a new request ID", async (context) => {
  const fixture = judgeFixture(context);
  const world = skipRound(fixture);
  const stopped = new AbortController();
  await world.run("expired-claim", async (operation) => {
    if (stopped.signal.aborted) return { outcome: "delivery-unconfirmed" };
    const result = await world.call(operation);
    if (operation.name === "judge.claim") {
      assert.equal(result.outcome, "judge-result");
      assert.equal(judgeClaimReply.parse(result.result).status, "claimed");
      stopped.abort();
    }
    return result;
  }, stopped.signal);
  const [original] = world.runs();
  assert.ok(original?.status === "claimed" && !original.stale);
  fixture.advance(3_600_001);
  assert.equal(world.runs()[0]?.stale, true);
  const terminal: ReviewHistoryOperation[] = [];
  const replay = await world.run("expired-claim", async (operation) => {
    const result = await world.call(operation);
    if (operation.name !== "judge.skip") return result;
    terminal.push(operation);
    assert.deepEqual(result, { outcome: "judge-result", result: {
      ok: false, code: "JUDGE_LEASE_NOT_HELD", message: "Judge claim is no longer held",
    } });
    return terminal.length === 1 ? { outcome: "delivery-unconfirmed" } : result;
  });
  assert.deepEqual(terminal, [terminal[0], terminal[0]]);
  assert.equal(world.runs().filter(({ status }) => status === "skipped").length, 0);
  assert.ok(replay.status === "failed");
  assert.equal(replay.code, "JUDGE_LEASE_NOT_HELD");
  assert.match(replay.message, /new request ID/u);
  assert.equal(replay.judgeRunId, original.judgeRunId);
  const fresh = await world.run("replacement-claim");
  assert.equal(fresh.status, "skipped", JSON.stringify(fresh));
  assert.deepEqual(world.runs().filter(({ status }) => status === "skipped").map(({ judgeRunId }) => judgeRunId), [fresh.judgeRunId]);
  assert.notEqual(fresh.judgeRunId, original.judgeRunId);
});

void test("only the enabled host and exact live owner pass judge preflight", (context) => {
  const { options, open, sql, advance, clock, enabled, writer } = judgeFixture(context);
  assert.deepEqual(open().writeJudge("member", claim(judgeOwner)), {
    ok: false, code: "JUDGE_WRITES_DISABLED", message: "Judge writes are disabled",
  });
  const preflight = (caller = "member", owner = judgeOwner) => readJudgePreflight({ ...options, ...enabled }, caller, owner);
  assert.equal(preflight().ok, false);
  assert.equal(sql.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'review_judge_claim_owner'").get(), undefined);
  assert.equal(writer.writeJudge("member", claim({ ...judgeOwner, judgeRunId: "\0run" })).ok, false);
  assert.equal(writer.writeJudge("\0member", claim(judgeOwner)).ok, false);
  const setupError = { code: "registry_missing", message: "Fixture registry unavailable" };
  assert.deepEqual(writer.writeJudge("member", { ...claim(judgeOwner), operationId: "setup-claim", arguments: {
    roundKey: judgeOwner.roundKey, judgeRunId: judgeOwner.judgeRunId, details: { skip: false, preflightFailure: setupError },
  } }), { ok: false, ...setupError });
  assert.equal(writer.writeJudge("member", claim(judgeOwner, true)).ok, true);
  assert.equal(readJudgePreflight(options, "member", judgeOwner).ok, false);
  advance(3_600_000);
  assert.deepEqual(preflight(), { ok: true, status: "live", callerNodeId: "member", ...judgeOwner });
  for (const [caller, owner] of [
    ["other", judgeOwner], ["member", { ...judgeOwner, claimOperationId: "other" }],
    ["member", { ...judgeOwner, judgeRunId: "other" }], ["member", { ...judgeOwner, roundKey: "other" }],
  ] as const) assert.equal(preflight(caller, owner).ok, false);
  clock.elapsedMs += 1;
  clock.wallMs -= 1;
  assert.equal(preflight().ok, false);
  assert.equal(writer.writeJudge("member", skipJudge(judgeOwner)).ok, false);
  sql.exec("CREATE TRIGGER unexpected_judge_trigger BEFORE INSERT ON review_judge_run BEGIN SELECT 1; END");
  assert.throws(() => writer.writeJudge("member", claim(judgeOwner)), /Unsupported judge schema object unexpected_judge_trigger/u);
  sql.exec("DROP TRIGGER unexpected_judge_trigger");
  sql.exec("DROP TRIGGER review_finding_routing_append_only_update");
  assert.throws(() => preflight(), { code: "incompatible" });
});

void test("refuses stale terminal writes and replays a committed receipt after reclaim", (context) => {
  const { options, open, read, sql, advance, clock, enabled, writer } = judgeFixture(context);
  const reader = read();
  const first = writer.writeJudge("member", claim(judgeOwner));
  assert.equal(first.ok, true);
  advance(3_600_001);
  const next = { ...judgeOwner, judgeRunId: "second-run", claimOperationId: "second-claim" };
  assert.equal(writer.writeJudge("other", claim(next)).ok, true);
  assert.deepEqual(writer.writeJudge("member", claim(judgeOwner)), first);
  for (const request of [completeJudge(judgeOwner, []), failJudge(judgeOwner), skipJudge(judgeOwner), failJudge(next)]) {
    assert.deepEqual(writer.writeJudge("member", request), {
      ok: false, code: "JUDGE_LEASE_NOT_HELD", message: "Judge claim is no longer held",
    });
  }
  const failed = failJudge(next);
  const receipt = writer.writeJudge("other", failed);
  assert.equal(receipt.ok, true);
  for (const observed of [clock.wallMs, clock.wallMs - 1]) {
    const rounds = reader.queryRounds({ roundKey: expected.roundKey }, new Date(observed).toISOString());
    assert.ok(Array.isArray(rounds));
    assert.equal(rounds[0]?.judgeState.latestRun?.judgeRunId, next.judgeRunId);
    assert.equal(rounds[0]?.judgeState.latestRun?.status, "failed");
  }
  clock.wallMs -= 1;
  writer.close();
  const restarted = open(enabled);
  const reclaim = { ...next, judgeRunId: "third-run", claimOperationId: "third-claim" };
  assert.equal(restarted.writeJudge("member", claim(reclaim)).ok, true);
  assert.deepEqual(restarted.writeJudge("other", failed), receipt);
  assert.equal(readJudgePreflight({ ...options, ...enabled }, "member", reclaim).ok, false);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_operation_receipt").get()?.count, 4);
  const runs = reader.queryJudgeRuns(expected.roundKey, new Date(clock.wallMs).toISOString());
  assert.equal(runs.filter(({ failureCode }) => failureCode === "evidence_failed").length, 1);
  assert.deepEqual(runs.filter(({ failureCode }) => failureCode === "abandoned").map(({ judgeRunId, message }) => ({ judgeRunId, message })),
    [{ judgeRunId: judgeOwner.judgeRunId, message: "Judge claim expired" }]);
  sql.prepare(`UPDATE review_operation_receipt SET result_json = json_set(result_json, '$.judgeRunId', 'foreign')
    WHERE caller_node_id = 'other' AND operation_id = 'terminal-id'`).run();
  assert.throws(() => restarted.writeJudge("other", failed), { code: "invalid-row" });
  assert.equal(restarted.writeJudge("member", skipJudge(reclaim)).ok, false);
  assert.equal(restarted.writeJudge("member", { ...failJudge(reclaim), operationId: "third-failure" }).ok, true);
  const fourth = { ...reclaim, judgeRunId: "fourth-run", claimOperationId: "fourth-claim" };
  const legacyTime = new Date(clock.wallMs).toISOString();
  sql.prepare(`INSERT INTO review_judge_run VALUES ('legacy-claim', ?, 'fixture', 'low', 0, 'known', NULL,
    'claimed', NULL, 'claimed', ?, ?)`).run(expected.roundKey, legacyTime, legacyTime);
  const busy = restarted.writeJudge("member", claim(fourth));
  assert.ok(busy.ok && busy.status === "noop" && busy.run.judgeRunId === "legacy-claim");
  advance(3_600_001);
  assert.equal(restarted.writeJudge("member", claim({ ...fourth, claimOperationId: "fourth-reclaim" })).ok, true);
});

void test("replaces only a matching same-node claim and preserves its receipts", context => {
  const { writer, read, sql } = judgeFixture(context);
  const original = claim(judgeOwner);
  const grant = writer.writeJudge("member", original);
  assert.ok(grant.ok && grant.status === "claimed");
  const next = { ...judgeOwner, judgeRunId: "replacement", claimOperationId: "replacement-claim" };
  const contender = claim(next);
  const noop = writer.writeJudge("other", contender);
  assert.ok(noop.ok && noop.status === "noop" && noop.run.judgeRunId === judgeOwner.judgeRunId);
  const sameRun = writer.writeJudge("member", claim({ ...judgeOwner, claimOperationId: "same-run" }));
  assert.ok(sameRun.ok && sameRun.status === "noop");
  const skip = writer.writeJudge("member", claim({ ...next, claimOperationId: "skip-claim" }, true));
  assert.ok(skip.ok && skip.status === "noop" && skip.run.judgeRunId === judgeOwner.judgeRunId);
  const owner = () => sql.prepare("SELECT * FROM review_judge_claim_owner").get();
  const reader = read();
  const runs = () => reader.queryJudgeRuns(expected.roundKey, timestamp);
  const held = owner();
  const before = runs();
  sql.prepare("UPDATE review_judge_claim_owner SET caller_node_id = ''").run();
  assert.deepEqual(writer.writeJudge("", contender), { ok: false, code: "BAD_INPUT", message: "Invalid judge write" });
  const emptyOwner = writer.writeJudge("member", claim({ ...next, claimOperationId: "empty-owner" }));
  assert.ok(emptyOwner.ok && emptyOwner.status === "noop");
  sql.prepare("UPDATE review_judge_claim_owner SET caller_node_id = 'member', judge_run_id = 'wrong-owner-run'").run();
  const mismatchedOwner = writer.writeJudge("member", claim({ ...next, claimOperationId: "mismatched-owner" }));
  assert.ok(mismatchedOwner.ok && mismatchedOwner.status === "noop");
  sql.prepare("UPDATE review_judge_claim_owner SET judge_run_id = ?").run(judgeOwner.judgeRunId);
  sql.prepare(`INSERT INTO review_judge_run VALUES ('conflict', ?, 'fixture', 'low', 0, 'known', NULL,
    'failed', 'evidence_failed', 'fixture', ?, ?)`).run(expected.roundKey, timestamp, timestamp);
  const conflict = writer.writeJudge("member", claim({ ...next, judgeRunId: "conflict" }));
  assert.ok(!conflict.ok && conflict.code === "JUDGE_RUN_CONFLICT");
  assert.deepEqual(owner(), held);
  assert.deepEqual(runs().filter(run => run.judgeRunId === judgeOwner.judgeRunId), before);

  const replacement = writer.writeJudge("member", contender);
  assert.ok(replacement.ok && replacement.status === "claimed");
  const currentOwner = owner();
  assert.equal(currentOwner?.judge_run_id, next.judgeRunId);
  const abandoned = runs().find(run => run.judgeRunId === judgeOwner.judgeRunId);
  assert.equal(abandoned?.failureCode, "abandoned");
  assert.equal(abandoned.message, "Judge claim replaced after interruption");
  assert.equal(abandoned.costUnavailable, "The original judge cost was never reported before replacement");
  assert.deepEqual(writer.writeJudge("member", original), grant);
  assert.deepEqual(writer.writeJudge("other", contender), noop);
  const failure = failJudge(judgeOwner);
  assert.deepEqual(writer.writeJudge("member", failure), {
    ok: false, code: "JUDGE_LEASE_NOT_HELD", message: "Judge claim is no longer held",
  });
  assert.ok(writer.writeJudge("member", { ...failure, arguments: { ...failure.arguments,
    details: { ...failure.arguments.details, settledOrphan: true } } }).ok);
  assert.deepEqual(owner(), currentOwner);
});

void test("settles only the original orphan claim once", async (parent) => {
  for (const state of ["expired", "replaced", "abandoned"]) await parent.test(state, (context) => {
    const { advance, writer, sql } = judgeFixture(context);
    assert.equal(writer.writeJudge("member", claim(judgeOwner)).ok, true);
    const next = { ...judgeOwner, judgeRunId: "replacement", claimOperationId: "replacement-claim" };
    const original = failJudge(judgeOwner);
    const settlement = { ...original, arguments: { ...original.arguments,
      details: { ...original.arguments.details, settledOrphan: true } } };
    assert.equal(writer.writeJudge("member", settlement).ok, false);
    if (state !== "abandoned") advance(3_600_001);
    if (state === "replaced") assert.equal(writer.writeJudge("other", claim(next)).ok, true);
    if (state === "abandoned") sql.prepare("UPDATE review_judge_run SET status = 'failed', failure_code = 'abandoned' WHERE judge_run_id = ?")
      .run(judgeOwner.judgeRunId);
    assert.equal(writer.writeJudge("other", settlement).ok, false);
    const receipt = writer.writeJudge("member", settlement);
    assert.ok(receipt.ok, state);
    assert.deepEqual(writer.writeJudge("member", settlement), receipt);
    assert.equal(writer.writeJudge("member", { ...settlement, operationId: "different" }).ok, false);
    if (state === "replaced") assert.equal(writer.writeJudge("other", failJudge(next)).ok, true);
  });
});

void test("keeps an unsettled paid claim cost unknown and a skip cost known", context => {
  for (const skip of [false, true]) {
    const { open, writer, enabled } = judgeFixture(context);
    const request = claim(judgeOwner);
    assert.equal(writer.writeJudge("member", { ...request, arguments: {
      ...request.arguments, details: skip ? { skip: true, model: "operator-skip", effort: "none" } : request.arguments.details,
    } }).ok, true);
    const next = { ...judgeOwner, judgeRunId: "observer", claimOperationId: "observer-claim" };
    const observed = open(enabled).writeJudge("observer", claim(next));
    assert.ok(observed.ok && observed.status === "noop");
    const { costUsd, costStatus, costUnavailable } = observed.run;
    assert.deepEqual({ costUsd, costStatus, costUnavailable }, skip
      ? { costUsd: 0, costStatus: "known", costUnavailable: null }
      : { costUsd: 0, costStatus: "unknown", costUnavailable: "Judge cost has not been reported" });
  }
});

void test("commits exact judgment pairs and legacy route counts in the completion receipt", (context) => {
  const { read, sql, writer, options, enabled } = judgeFixture(context);
  const preflight = (args: object, caller = "member") =>
    readJudgePreflight({ ...options, ...enabled }, caller, { ...args, subscription: 1 });
  const bound = { callerNodeId: "member", subscription: 1, ...judgeOwner };
  const receipts = { ...judgeOwner, check: "receipts", completeOperationId: "terminal-id", failOperationId: "fail-id" };
  const findingCount = sql.prepare("SELECT COUNT(*) AS total FROM review_finding WHERE round_key = ?").get(judgeOwner.roundKey)?.total;
  assert.deepEqual(preflight({ check: "readiness", roundKey: judgeOwner.roundKey }),
    { ok: true, status: "ready", subscription: 1, roundKey: judgeOwner.roundKey, findingCount });
  assert.equal(preflight({ check: "readiness", roundKey: "missing" }).ok, false);
  assert.deepEqual(preflight(receipts), { ok: true, status: "receipts", ...bound, claim: null, terminal: null });
  const grant = writer.writeJudge("member", claim(judgeOwner));
  assert.ok(grant.ok && grant.status === "claimed");
  assert.ok("identity" in grant && grant.identity.judgeVersion === sonnetVersion);
  assert.deepEqual(preflight({ ...judgeOwner, check: "grant" }), { ok: true, status: "live", ...bound, grant });
  assert.equal(preflight({ ...judgeOwner, check: "grant" }, "other").ok, false);
  assert.deepEqual(preflight(receipts), { ok: true, status: "receipts", ...bound, claim: grant, terminal: null });
  const findingIds = grant.round.findings.map(({ id }) => id);
  assert.equal(writer.writeJudge("member", completeJudge(judgeOwner, findingIds, "\ud800")).ok, false);
  sql.prepare(`INSERT INTO review_finding_judgment VALUES (?, ?, ?, 'validity-rules:v2', 'old', 1, 0,
    'queue', 'fixture', '[]', ?)`).run(judgeOwner.roundKey, findingIds[0]!, sonnetVersion, timestamp);
  const invalid = writer.writeJudge("member", completeJudge(judgeOwner, findingIds.map((id) => `foreign-${id}`)));
  assert.equal(invalid.ok, false);
  const mismatched = completeJudge(judgeOwner, findingIds);
  mismatched.arguments.details.recommendations[0]!.recommendedRoute = "queue";
  assert.equal(writer.writeJudge("member", mismatched).ok, false);
  const request = completeJudge(judgeOwner, findingIds);
  const tables = ["review_finding_judgment", "review_finding_routing", "review_judge_run", "review_judge_claim_owner", "review_operation_receipt"];
  const snapshot = (db: DatabaseSync) => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot(sql);
  sql.exec("CREATE UNIQUE INDEX fixture_terminal_fault ON review_operation_receipt (caller_node_id)");
  const { value: prepare } = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "prepare") as { value: DatabaseSync["prepare"] };
  let observed = false;
  DatabaseSync.prototype.prepare = function (statement) {
    if (statement.startsWith("INSERT INTO main.review_operation_receipt")) {
      const [judgments, routing, runs, owners, receipts] = snapshot(this);
      assert.equal(this.isTransaction, true);
      assert.equal(judgments?.length, findingIds.length);
      assert.equal(routing?.length, findingIds.length);
      assert.equal(runs?.[0]?.status, "completed");
      assert.equal(owners?.length, 0);
      assert.deepEqual(receipts, before[4]);
      observed = true;
    }
    return prepare.call(this, statement);
  };
  try {
    assert.throws(() => writer.writeJudge("member", request), { errcode: 2067, message: /UNIQUE constraint failed: review_operation_receipt.caller_node_id/u });
  } finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(observed, true);
  const reopened = new DatabaseSync(sql.location()!, { readOnly: true });
  try { assert.deepEqual(snapshot(reopened), before); } finally { reopened.close(); }
  sql.exec("DROP INDEX fixture_terminal_fault");
  const receipt = writer.writeJudge("member", request);
  const expectedCounts = { published: 1, queued: findingIds.length - 1, suppressRecommended: 0 };
  assert.deepEqual(receipt, { subscription: 1, ok: true, status: "completed", operationId: "terminal-id",
    roundKey: judgeOwner.roundKey, judgeRunId: judgeOwner.judgeRunId, judgments: findingIds.length, routings: findingIds.length, ...expectedCounts });
  assert.deepEqual(preflight(receipts), { ok: true, status: "receipts", ...bound, claim: grant, terminal: receipt });
  assert.equal(preflight({ ...judgeOwner, check: "grant" }).ok, false);
  assert.equal(preflight({ ...receipts, completeOperationId: "claim-id" }).ok, false);
  const reader = read();
  assert.deepEqual(reader.queryJudgeRoutingCounts(judgeOwner.roundKey), expectedCounts);
  const stored = reader.readRound(judgeOwner.roundKey);
  const pairs = request.arguments.details.recommendations.map(({ findingId, recommendedRoute }) => [findingId, recommendedRoute]);
  assert.deepEqual(stored?.judgments.map(({ finding_id, route }) => [finding_id, route]), pairs);
  assert.deepEqual(stored?.routing.map(({ finding_id, recommended_route }) => [finding_id, recommended_route]), pairs);
  sql.prepare(`UPDATE review_operation_receipt SET result_json = json_set(result_json, '$.published', 0, '$.queued', ?)
    WHERE caller_node_id = 'member' AND operation_id = 'terminal-id'`).run(findingIds.length);
  assert.throws(() => writer.writeJudge("member", request), { code: "invalid-row" });
  assert.deepEqual(writer.writeJudge("member", failJudge(judgeOwner)), {
    ok: false, code: "OPERATION_CONFLICT", message: "Operation ID is already in use",
  });
  const finished = writer.writeJudge("other", claim({ ...judgeOwner, judgeRunId: "other-run" }));
  assert.ok(finished.ok && finished.status === "noop" && finished.run.status === "completed");
});

void test("records and replays one round across warm writer cycles", (context) => {
  const { sql, open, read } = fixture(context);
  const reader = read();
  sql.close();
  const first = open();
  const result = first.recordRound(input, timestamp);
  assert.deepEqual(result, { ok: true, status: "recorded", roundKey: expected.roundKey, eventCount: expected.events.length });
  first.close();
  const original = reader.readRound(expected.roundKey);
  assert.equal(original?.round.payload_json, expected.payloadJson);
  assert.deepEqual(original.events.map((event) => event.event_json), expected.events);
  assert.equal(original.findings.find(({ finding_id }) => finding_id === "site-z")?.warned_family_id, "fixture-family");
  const second = open();
  assert.deepEqual(second.recordRound(input, "2026-11-21T14:00:00Z"), { ...result, status: "already_recorded" });
  assert.deepEqual(second.recordRound(captured.invalid.input, timestamp), captured.invalid.expected);
  assert.match(JSON.stringify(second.recordRound({ ...input, adjudicator: "other" }, timestamp)), /"code":"ROUND_CONFLICT"/u);
  const next = { ...input, correlationId: "successor", supersedesRoundKey: expected.roundKey };
  assert.match(JSON.stringify(second.recordRound({ ...next, supersedesRoundKey: "unknown" }, timestamp)), /names unknown round/u);
  assert.equal(second.recordRound(next, timestamp).ok, true);
  assert.match(JSON.stringify(second.recordRound({ ...next, correlationId: "second successor" }, timestamp)), /already superseded/u);
  second.close();
  assert.deepEqual(reader.readRound(expected.roundKey), original);
  assert.equal(reader.readRows("review_round").length, 2);
});

void test("restores all prior rows after either SQLite child rollback", (context) => {
  const { sql, open, read } = fixture(context);
  const writer = open();
  const reader = read();
  assert.equal(writer.recordRound(input, timestamp).ok, true);
  for (const action of ["ABORT", "ROLLBACK", "IGNORE"]) {
    const before = reader.readRound(expected.roundKey);
    const next = { ...input, correlationId: action };
    const key = JSON.stringify(["fixture-owner/rounds", action, input.targetRef]);
    const raise = action === "IGNORE" ? "IGNORE" : `${action}, 'child failure'`;
    sql.exec(`CREATE TRIGGER fail_source BEFORE INSERT ON review_finding_source BEGIN SELECT RAISE(${raise}); END`);
    assert.throws(() => writer.recordRound(next, timestamp), /child failure|SQLite skipped a review row/u);
    assert.equal(reader.readRound(key), null);
    assert.deepEqual(reader.readRound(expected.roundKey), before);
    sql.exec("DROP TRIGGER fail_source");
    assert.equal(writer.recordRound(next, timestamp).ok, true);
    assert.equal(reader.readRound(key)?.sources.length, before?.sources.length);
  }
});

void test("refuses an incompatible writer object, cold WAL, and removal after preflight", (context) => {
  const { sql, open, options } = fixture(context);
  sql.exec(`DROP INDEX review_round_by_superseded_round;
    CREATE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key)`);
  assert.throws(open, { code: "incompatible" });
  sql.exec(`DROP INDEX review_round_by_superseded_round;
    CREATE UNIQUE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key) WHERE supersedes_round_key IS NOT NULL`);
  open().close();
  sql.close();
  const { databasePath } = options;
  const sidecars = [`${databasePath}-wal`, `${databasePath}-shm`];
  assert.throws(open, { code: "cold-wal" });
  for (const sidecar of sidecars) {
    writeFileSync(sidecar, "");
    assert.throws(open, { code: "cold-wal" });
    unlinkSync(sidecar);
  }
  const keeper = new DatabaseSync(databasePath);
  keeper.exec("SELECT COUNT(*) FROM review_round");
  chmodSync(databasePath, 0o400);
  assert.throws(open, { code: "unreadable" });
  chmodSync(databasePath, 0o600);
  keeper.exec("PRAGMA journal_mode = DELETE");
  keeper.close();

  const realOpen = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "open")?.value as (this: DatabaseSync) => void;
  context.mock.method(DatabaseSync.prototype, "open", function (this: DatabaseSync) {
    unlinkSync(databasePath);
    realOpen.call(this);
  });
  assert.throws(open, { code: "unreadable" });
  assert.equal(existsSync(databasePath), false);
});

void test("reports SQLite lock contention and retries on the same handle", (context) => {
  const { sql, open, read, options } = fixture(context, testClock);
  provisionReviewReceipts(options);
  const reader = read();
  const realOpen = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "open")?.value as (this: DatabaseSync) => void;
  const override = context.mock.method(DatabaseSync.prototype, "open", function (this: DatabaseSync) {
    realOpen.call(this);
    this.exec("PRAGMA busy_timeout = 0");
  });
  const writer = open({ judgeWrites: true, judgeClock: testClock });
  override.mock.restore();

  sql.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => writer.recordRound(input, timestamp), { code: "busy" });
    assert.deepEqual(writer.writeJudge("member", claim(judgeOwner)), {
      ok: false, code: "STORE_BUSY", message: "Review history lock is busy",
    });
    assert.equal(reader.readRound(expected.roundKey), null);
  } finally {
    sql.exec("ROLLBACK");
  }
  assert.equal(writer.recordRound(input, timestamp).ok, true);
  assert.equal(writer.writeJudge("member", claim(judgeOwner)).ok, true);
  assert.equal(reader.readRound(expected.roundKey)?.round.payload_json, expected.payloadJson);
});

void test("patches and replays a stored cluster disposition", (context) => {
  const { options, read } = fixture(context);
  const reader = read();
  const clusterKey = "exact:v1:summary:fixture disposition";
  const patch = { repo: "rounds", clusterKey, action: "campaign" as const, familyLabel: " fixture label " };
  const write = (input: ClusterDispositionInput, at = timestamp) =>
    writeReviewMutation(options, { operation: "cluster-disposition", input, timestamp: at });
  const original = write(patch);
  assert.ok(original.ok && original.status === "recorded");
  assert.equal(original.repo, "fixture-owner/rounds");
  const dismissal = { repo: patch.repo, clusterKey, action: "dismiss" as const,
    dismissalReason: "fixture reason", dismissalExpiresAt: "2026-11-22T00:00:00Z" };
  const updated = write(dismissal);
  assert.ok(updated.ok && updated.status === "updated");
  assert.deepEqual(write(dismissal, "2026-11-23T00:00:00Z"), {
    ...updated, status: "already_recorded", disposition: { ...updated.disposition, dismissalStatus: "expired" },
  });
  assert.deepEqual(write(patch), {
    ok: false, code: "INVALID_DISPOSITION",
    problems: ["dismissalReason and dismissalExpiresAt are only valid for the dismiss action"],
  });
  const [row] = reader.readRows("review_cluster_disposition", ["fixture-owner/rounds", clusterKey]);
  assert.equal(row?.family_label, "fixture label");
  assert.equal(row?.dismissed_at, timestamp);
  assert.equal(row?.recorded_at, timestamp);
  const cleared = write({ ...patch, dismissalReason: null, dismissalExpiresAt: null, familyLabel: null });
  assert.ok(cleared.ok && cleared.status === "updated");
  assert.equal(reader.readRows("review_cluster_disposition", ["fixture-owner/rounds", clusterKey])[0]?.family_label, null);
  assert.ok(write({ ...patch, repo: "other-owner/rounds" }).ok);
  assert.deepEqual(write({ ...patch, clusterKey: "exact:v1:summary:ambiguous" }), {
    ok: false, code: "AMBIGUOUS_REPO",
    problems: ['repo "rounds" is ambiguous: it is recorded under 2 owners (fixture-owner, other-owner); pass the owner-qualified name'],
  });
});

void test("reactivates a legacy batch and rolls back a skipped transition", (context) => {
  const { options, sql, read } = fixture(context);
  const reader = read();
  sql.prepare("INSERT INTO review_legacy_batch (batch_id, created_at) VALUES (2, ?)").run(timestamp);
  sql.prepare("INSERT INTO review_legacy_batch (batch_id, created_at, superseded_by) VALUES (1, ?, 2)").run(timestamp);
  const write = () => writeReviewMutation(options, { operation: "legacy-reactivate", targetBatchId: 1, timestamp });
  sql.exec("CREATE TRIGGER skip_transition BEFORE INSERT ON review_legacy_batch_transition BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(write, /SQLite skipped a review row/u);
  assert.deepEqual(reader.readRows("review_legacy_batch").map((row) => row.superseded_by), [2n, null]);
  sql.exec("DROP TRIGGER skip_transition");
  assert.deepEqual(write(), { ok: true, status: "reactivated", fromBatchId: 2, activeBatchId: 1 });
  assert.deepEqual(reader.readRows("review_legacy_batch").map((row) => row.superseded_by), [null, 1n]);
  assert.deepEqual(reader.readRows("review_legacy_batch_transition").map((row) => [row.from_batch, row.to_batch, row.kind]),
    [[2n, 1n, "reactivate"]]);
  assert.match(JSON.stringify(write()), /"code":"LEGACY_CONFLICT"/u);
  assert.match(JSON.stringify(writeReviewMutation(options, { operation: "legacy-reactivate", targetBatchId: 99, timestamp })), /does not exist/u);
  assert.match(JSON.stringify(writeReviewMutation(options, { operation: "legacy-reactivate", targetBatchId: 0, timestamp })), /"code":"BAD_INPUT"/u);
});

void test("refuses every unported mutation before opening SQLite", () => {
  const expected = {
    "legacy-apply": "LEGACY_APPLY_UNAVAILABLE",
    "judge-claim": "JUDGE_CLAIM_UNAVAILABLE",
    "judge-fail": "JUDGE_FAIL_UNAVAILABLE",
    "judge-skip": "JUDGE_SKIP_UNAVAILABLE",
    "judge-complete": "JUDGE_COMPLETE_UNAVAILABLE",
    "identity-replace": "IDENTITY_REPLACE_UNAVAILABLE",
    "finding-delete": "FINDING_DELETE_UNAVAILABLE",
    "direct-judge": "DIRECT_JUDGE_WRITE_DISABLED",
  } as const;
  assert.deepEqual(Object.keys(refusedMutations).sort(), Object.keys(expected).sort());
  for (const operation of Object.keys(expected) as Array<keyof typeof expected>) {
    assert.deepEqual(writeReviewMutation({
      get databasePath(): string { throw new Error("Mutation touched the database options"); },
    }, { operation }), { ok: false, code: expected[operation] });
  }
});

const identity = { callerNodeId: "caller", operationId: "receipt" };
const roundRequest = { operation: "round", input, timestamp } as const;
const dispositionRequest = { operation: "cluster-disposition", timestamp, input: {
  repo: "rounds", clusterKey: "exact:v1:summary:receipted", action: "campaign", familyLabel: "original",
} } as const;

void test("requires explicit provisioning and rejects a changed receipt schema", (context) => {
  const { open, options, sql } = fixture(context);
  const writer = open();
  const write = () => writer.writeWithReceipt(identity, roundRequest);
  assert.throws(write, { code: "incompatible" });
  assert.equal(sql.prepare("SELECT name FROM sqlite_schema WHERE name = 'review_operation_receipt'").get(), undefined);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_round").get()?.count, 0);
  provisionReviewReceipts(options);
  provisionReviewReceipts(options);
  assert.throws(() => writer.writeWithReceipt({ ...identity, operationId: "\uD800" }, roundRequest), { code: "invalid-use" });
  assert.equal(sql.prepare("SELECT value FROM store_meta WHERE key = 'schema_revision'").get()?.value, "2");
  sql.exec("ALTER TABLE review_operation_receipt ADD COLUMN unexpected TEXT");
  assert.throws(write, { code: "incompatible" });
  assert.throws(() => provisionReviewReceipts(options), { code: "incompatible" });
});

void test("receipts preserve round bytes and distinguish conflicts from no-op writes", (context) => {
  const { open, options, sql, read } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  const first = writer.writeWithReceipt(identity, roundRequest);
  assert.deepEqual(first, { ok: true, status: "recorded", roundKey: expected.roundKey, eventCount: expected.events.length });
  assert.equal(read().readRound(expected.roundKey)?.round.payload_json, expected.payloadJson);
  const reordered = Object.fromEntries(Object.entries(input).reverse()) as unknown as ReviewRoundInput;
  assert.deepEqual(writer.writeWithReceipt(identity, { ...roundRequest, input: reordered, timestamp: "ignored" }), first);
  assert.deepEqual(writer.writeWithReceipt(identity, { ...roundRequest, input: captured.invalid.input }), captured.invalid.expected);
  assert.deepEqual(writer.writeWithReceipt(identity, dispositionRequest), { ok: false, code: "OPERATION_CONFLICT" });
  const reverseFiles = { ...input, changedFiles: [...input.changedFiles].reverse() };
  assert.deepEqual(writer.writeWithReceipt(identity, { ...roundRequest, input: reverseFiles }), { ok: false, code: "OPERATION_CONFLICT" });
  const otherCaller = { ...identity, callerNodeId: "other-caller" };
  const noOp = writer.writeWithReceipt(otherCaller, roundRequest);
  assert.deepEqual(noOp, { ...first, status: "already_recorded" });
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_operation_receipt").get()?.count, 2);
  sql.exec("UPDATE review_operation_receipt SET result_json = '{\"ok\":true}' WHERE caller_node_id = 'other-caller'");
  assert.throws(() => writer.writeWithReceipt(otherCaller, roundRequest), { code: "invalid-row" });
});

void test("replays a lost disposition reply after restart and a later edit", (context) => {
  const { open, options, sql, read, handles } = fixture(context);
  provisionReviewReceipts(options);
  const digestSql = "SELECT request_digest FROM review_operation_receipt WHERE operation_id = 'receipt'";
  const first = open();
  const lost = first.writeWithReceipt(identity, dispositionRequest);
  assert.ok(lost.ok && "status" in lost && lost.status === "recorded");
  const digest = sql.prepare(digestSql).get()?.request_digest;
  assert.match(String(digest), /^v1:[a-f0-9]{64}$/u);
  first.close();
  sql.close();
  assert.equal(existsSync(`${options.databasePath}-wal`), false);
  const restarted = new DatabaseSync(options.databasePath);
  handles.push(restarted);
  restarted.exec("PRAGMA journal_mode");
  const writer = open();
  const edit = { ...dispositionRequest, timestamp: "2026-11-21T14:00:00Z", input: {
    ...dispositionRequest.input, repo: "fixture-owner/rounds", familyLabel: "later",
  } };
  assert.ok(writer.writeWithReceipt({ ...identity, operationId: "edit" }, edit).ok);
  assert.ok(writer.recordClusterDisposition({ ...edit.input, repo: "other-owner/rounds", clusterKey: "exact:v1:summary:other" }, timestamp).ok);
  const retry = { ...dispositionRequest, timestamp: edit.timestamp };
  assert.deepEqual(writer.writeWithReceipt(identity, retry), lost);
  assert.deepEqual(writer.writeWithReceipt(identity, { ...retry, input: { ...retry.input, repo: " rounds " } }),
    { ok: false, code: "OPERATION_CONFLICT" });
  const omitId = { ...identity, operationId: "omitted" };
  assert.ok(writer.writeWithReceipt(omitId, { ...edit, input: { ...edit.input, familyLabel: undefined } }).ok);
  assert.deepEqual(writer.writeWithReceipt(omitId, { ...edit, input: { ...edit.input, familyLabel: null } }),
    { ok: false, code: "OPERATION_CONFLICT" });
  const [row] = read().readRows("review_cluster_disposition", [edit.input.repo, edit.input.clusterKey]);
  assert.equal(row?.family_label, "later");
  assert.equal(row?.recorded_at, edit.timestamp);
  assert.equal(restarted.prepare(digestSql).get()?.request_digest, digest);
});

void test("rolls back a round when its receipt insert fails", (context) => {
  const { open, options, sql, read } = fixture(context);
  provisionReviewReceipts(options);
  sql.exec(`CREATE TRIGGER collide_receipt AFTER INSERT ON review_round BEGIN
    INSERT INTO review_operation_receipt VALUES ('caller', 'receipt', 'round', 'test', '{}');
  END`);
  const writer = open();
  assert.throws(() => writer.writeWithReceipt(identity, roundRequest), /UNIQUE constraint failed/u);
  assert.deepEqual(read().readRows("review_round"), []);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_operation_receipt").get()?.count, 0);
  sql.exec("DROP TRIGGER collide_receipt");
  assert.ok(writer.writeWithReceipt(identity, roundRequest).ok);
});

void test("replays a legacy reactivation receipt without moving the active batch again", (context) => {
  const { open, options, sql, read } = fixture(context);
  provisionReviewReceipts(options);
  sql.prepare("INSERT INTO review_legacy_batch (batch_id, created_at) VALUES (2, ?)").run(timestamp);
  sql.prepare("INSERT INTO review_legacy_batch (batch_id, created_at, superseded_by) VALUES (1, ?, 2)").run(timestamp);
  const writer = open();
  const request = { operation: "legacy-reactivate", targetBatchId: 1, timestamp } as const;
  const original = writer.writeWithReceipt(identity, request);
  assert.deepEqual(original, { ok: true, status: "reactivated", fromBatchId: 2, activeBatchId: 1 });
  assert.ok(writer.writeWithReceipt({ ...identity, operationId: "reverse" }, { ...request, targetBatchId: 2 }).ok);
  assert.deepEqual(writer.writeWithReceipt(identity, request), original);
  assert.deepEqual(read().readRows("review_legacy_batch_transition").map(({ from_batch, to_batch }) => [from_batch, to_batch]),
    [[2n, 1n], [1n, 2n]]);
});

void test("serializes concurrent retries to one round and one receipt", async (context) => {
  const { options, sql } = fixture(context);
  provisionReviewReceipts(options);
  const peers = [identity, identity].map(() => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.entry).then(({ openReviewRoundWriter }) => {
      const writer = openReviewRoundWriter(workerData.options);
      parentPort.once("message", () => {
        const result = writer.writeWithReceipt(workerData.identity, workerData.request);
        writer.close();
        parentPort.postMessage(result);
      });
      parentPort.postMessage("ready");
    });
  `, { eval: true, workerData: { entry: new URL("../src/index.ts", import.meta.url).href, options, identity, request: roundRequest } }));
  context.after(async () => { await Promise.all(peers.map((peer) => peer.terminate())); });
  assert.deepEqual(await Promise.all(peers.map((peer) => once(peer, "message"))), [["ready"], ["ready"]]);
  const results = Promise.all(peers.map((peer) => once(peer, "message")));
  peers.forEach((peer) => peer.postMessage("record"));
  assert.deepEqual(await results, [identity, identity].map(() => [{
    ok: true, status: "recorded", roundKey: expected.roundKey, eventCount: expected.events.length,
  }]));
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_operation_receipt").get()?.count, 1);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_round").get()?.count, 1);
});

void test("a correction keeps the Neon mark of the round it replaces, and takes none the old one lacked", (context) => {
  const { sql, open } = fixture(context);
  const writer = open();
  const stored = (round: Parameters<typeof writer.recordRound>[0]) => {
    const result = writer.recordRound(round, timestamp);
    assert.ok(result.ok, JSON.stringify(result));
    const payload = sql.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(result.roundKey)?.payload_json;
    return { key: result.roundKey, neonVotes: (JSON.parse(payload as string) as { neonVotes?: boolean }).neonVotes };
  };
  const marked = stored({ ...input, correlationId: "marked", neonVotes: true });
  const plain = stored({ ...input, correlationId: "plain" });
  const kept = { ...input, correlationId: "marked-again", supersedesRoundKey: marked.key };
  assert.deepEqual([stored(kept).neonVotes, stored({ ...input, correlationId: "plain-again", supersedesRoundKey: plain.key }).neonVotes], [true, undefined]);
  const again = writer.recordRound(kept, timestamp);
  assert.equal(again.ok && again.status, "already_recorded");
});

void test("review_record stores the Neon mark its caller sends", (context) => {
  const { sql, open } = fixture(context);
  const writer = open();
  const store = { write: (request: { input: ReviewRoundInput }) => writer.recordRound(request.input, timestamp) } as unknown as ReviewToolStore;
  const reply = dispatchReviewHistoryTool({ name: "review_record", operationId: "neon-mark",
    arguments: { ...prRound("neon-mark"), neonVotes: true } as unknown as ReviewHistoryOperation["arguments"] }, store, timestamp);
  assert.equal(reply.outcome, "tool-result");
  assert.equal(reply.result.isError, undefined, JSON.stringify(reply));
  const payload = sql.prepare("SELECT payload_json FROM review_round").get()?.payload_json;
  assert.equal((JSON.parse(payload as string) as { neonVotes?: boolean }).neonVotes, true);
});

function toolPayload(value: unknown, isError = false) {
  return { outcome: "tool-result", result: {
    ...(isError ? { isError: true } : {}), content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  } };
}

void test("serializes populated review query rows in pinned key order", (context) => {
  const { sql, open, read } = fixture(context);
  const writer = open();
  const predecessor = writer.recordRound({ ...input, correlationId: "predecessor" }, timestamp);
  assert.equal(predecessor.ok, true);
  const census = input.census.map((seat) => seat.seatId === "CodeRabbit"
    ? { ...seat, outcome: { ...seat.outcome, contributorMode: false, toolFailureCount: 0 } } : seat);
  assert.equal(writer.recordRound({ ...input, census, reviewServiceVersion: REVIEW_SERVICE_VERSION, supersedesRoundKey: predecessor.roundKey }, timestamp).ok, true);
  sql.prepare(`INSERT INTO review_finding_routing VALUES
    (1, ?, 'site-z', 'queue', 'queue', 'reason', 'judge', 'rules', 'router', ?, 'actor', 'op', NULL)`)
    .run(expected.roundKey, timestamp);
  const store = { ...read(), write: () => assert.fail("Review query attempted a write") };
  const reply = dispatchReviewHistoryTool({ name: "review_query", arguments: { pr: 27, seat: "CodeRabbit" } }, store, timestamp);
  assert.equal(reply.outcome, "tool-result");
  const { rounds: [row] } = JSON.parse(reply.result.content[0]!.text as string) as {
    rounds: { findings: { routingProvenance: object }[] }[];
  };
  const [finding] = row!.findings;
  assert.deepEqual([row, finding, finding!.routingProvenance].map((value) => Object.keys(value!).join(" ")), [
    "roundKey roundId repo targetRef version reviewServiceVersion selectedSeatIds expectedSeats supersedesRoundKey recordedAt comparable comparabilityReason judgeState seat outcomeStatus observedModel contributorMode toolFailureCount startedAt durationMs durationSource timedOut verdict attribution inspected costUsd usage findings matchedForm warnedFamilyIds disposition dispositionReason survivingRequirements",
    "id assessment severity summary locations foundBy corroboratedBy role route recommendedRoute routingApplied routingProvenance",
    "decisionId roundKey findingId route recommendedRoute reasonCode judgeVersion rulesetVersion routerVersion recordedAt actor operation judgeRunId",
  ]);
});

function prRound(correlationId: string, pr?: unknown) {
  return { repo: "test", correlationId, targetRef: "head-sha", changedFiles: [], findings: [],
    census: [{ seatId: "caller", inspected: [], outcome: { status: "reviewed" as const, text: "VERDICT: SHIP", usage: null } }],
    ...(pr === undefined ? {} : { pr }) } as unknown as ReviewRoundInput;
}

void test("finds a PR's rounds by the recorded PR number before the correlation id forms", (context) => {
  const { sql, options, open, read } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let writeCount = 0;
  const store = { ...read(), write: (request: Parameters<ReviewToolStore["write"]>[0]) =>
    writer.writeWithReceipt({ callerNodeId: "private-node", operationId: `write-${writeCount += 1}` }, request) };
  for (const [correlationId, pr] of [
    ["5f0c8a2e-7d1b-4c3a-9e6f-2b8d4a1c7e90", 3191], ["pr:3191", undefined], ["pr-3191-rerun", 3192],
    ["0d3e6b1a-4f2c-4b8e-a7d9-6c5e1f3a2b48", 3192], ["9a7b5c3d-1e2f-4a6b-8c0d-e4f2a6b8c0d1", undefined],
  ] as const) {
    const recorded = dispatchReviewHistoryTool({ name: "review_record", operationId: correlationId,
      arguments: prRound(correlationId, pr) as unknown as ReviewHistoryOperation["arguments"] }, store, timestamp);
    assert.equal(recorded.outcome, "tool-result");
    assert.equal(recorded.result.isError, undefined, JSON.stringify(recorded));
  }
  const matches = (pr: number) => {
    const reply = dispatchReviewHistoryTool({ name: "review_query", arguments: { repo: "test", pr } }, store, timestamp);
    assert.equal(reply.outcome, "tool-result");
    const { status, rounds } = JSON.parse(reply.result.content[0]!.text as string) as {
      status: string; rounds: { roundId: string; matchedForm: string }[] };
    return [status, rounds.map((row) => [row.roundId, row.matchedForm]).sort()];
  };
  assert.deepEqual(matches(3191), ["matched", [
    ["5f0c8a2e-7d1b-4c3a-9e6f-2b8d4a1c7e90", "recorded-pr"], ["pr:3191", "pr-literal"],
  ]]);
  assert.deepEqual(matches(3192), ["matched", [
    ["0d3e6b1a-4f2c-4b8e-a7d9-6c5e1f3a2b48", "recorded-pr"], ["pr-3191-rerun", "recorded-pr"],
  ]]);
  assert.deepEqual(matches(3193), ["no-form-matched", []]);
  sql.prepare("UPDATE review_round SET payload_json = json_set(payload_json, '$.pr', 'many') WHERE correlation_id = ?")
    .run("pr:3191");
  assert.throws(() => read().queryRounds({ repo: "test", pr: 3191 }, timestamp), /invalid recorded PR number/u);
});

void test("refuses a recorded PR number that is not a positive integer", (context) => {
  const writer = fixture(context).open();
  for (const pr of [0, -1, 1.5, "3191", null]) {
    assert.deepEqual(writer.recordRound(prRound("malformed-pr", pr), timestamp),
      { ok: false, code: "INVALID_ROUND", problems: ["pr must be a positive integer"] });
  }
});

void test("keeps a one-hour judge claim active and refuses a malformed claim time", (context) => {
  const { sql, open, read } = fixture(context);
  assert.equal(open().recordRound(input, timestamp).ok, true);
  const reader = read();
  const recordedAt = new Date(Date.parse(timestamp) - 3_600_000).toISOString();
  sql.prepare(`INSERT INTO review_judge_run VALUES
    ('judge-id', ?, 'claimed-model', 'claimed-effort', 0, 'unknown', NULL, 'claimed', NULL, '', ?, ?)`)
    .run(expected.roundKey, recordedAt, timestamp);
  const filters = { roundKey: expected.roundKey, seat: "CodeRabbit" };
  const rows = reader.queryRounds(filters, timestamp);
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows[0]?.judgeState, { state: "judging", latestRun: {
    judgeRunId: "judge-id", recordedAt, updatedAt: timestamp, model: "claimed-model", effort: "claimed-effort",
    status: "claimed", ageSeconds: 3600, stale: false,
  } });
  sql.prepare(`INSERT INTO review_judge_run VALUES
    ('later-failed', ?, 'failed-model', 'failed-effort', 0, 'known', NULL, 'failed', 'evidence_failed', 'Fixture failure', ?, ?)`)
    .run(expected.roundKey, timestamp, timestamp);
  const expired = reader.queryRounds(filters, new Date(Date.parse(timestamp) + 1).toISOString());
  assert.ok(Array.isArray(expired));
  assert.deepEqual(expired[0]?.judgeState, { state: "unjudged", latestRun: {
    judgeRunId: "later-failed", recordedAt: timestamp, updatedAt: timestamp, model: "failed-model", effort: "failed-effort",
    status: "failed", failureCode: "evidence_failed",
  } });
  sql.exec("UPDATE review_judge_run SET recorded_at = 'not-a-date'");
  assert.throws(() => reader.queryRounds(filters, timestamp), /judge run recordedAt must be a valid timestamp/u);
});

function queryTool(reader: ReturnType<ReturnType<typeof fixture>["read"]>, roundId: string) {
  const store = { ...reader, write: () => assert.fail("Review query attempted a write") };
  const reply = dispatchReviewHistoryTool({ name: "review_query", arguments: { roundId } }, store, timestamp);
  assert.equal(reply.outcome, "tool-result");
  return JSON.parse(reply.result.content[0]!.text as string) as {
    judgeState: { latestRun: Record<string, unknown> };
    findings: { routingProvenance: { judgeVersion: string } }[];
  }[];
}

void test("names the model and effort of a completed run beside its findings", (context) => {
  const { writer, read } = judgeFixture(context);
  const grant = writer.writeJudge("member", claim(judgeOwner));
  assert.ok(grant.ok && grant.status === "claimed");
  assert.equal(writer.writeJudge("member", completeJudge(judgeOwner, grant.round.findings.map(({ id }) => id))).ok, true);
  const rows = queryTool(read(), input.correlationId);
  const findings = rows.flatMap((row) => row.findings);
  assert.ok(findings.length > 0);
  for (const { judgeState: { latestRun } } of rows) {
    assert.deepEqual([latestRun.model, latestRun.effort], ["claude-sonnet-5-6", "high"]);
  }
  for (const { routingProvenance } of findings) assert.equal(routingProvenance.judgeVersion, sonnetVersion);
});

void test("names the judge of a completed round that has no findings", (context) => {
  const { writer, read, sql } = judgeFixture(context);
  const recorded = writer.recordRound(prRound("no-findings"), timestamp);
  assert.ok(recorded.ok);
  const owner = { ...judgeOwner, roundKey: recorded.roundKey };
  assert.equal(writer.writeJudge("member", claim(owner)).ok, true);
  assert.equal(writer.writeJudge("member", completeJudge(owner, [])).ok, true);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_finding_judgment WHERE round_key = ?")
    .get(owner.roundKey)?.count, 0);
  const rows = queryTool(read(), "no-findings");
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.findings, []);
  const { latestRun } = rows[0].judgeState;
  assert.deepEqual([latestRun.model, latestRun.effort], ["claude-sonnet-5-6", "high"]);
});

void test("leaves the model and effort off a settled or claimed skip run", (context) => {
  for (const [status, settled] of [["skipped", true], ["claimed", false]] as const) {
    const { writer, read } = judgeFixture(context);
    assert.equal(writer.writeJudge("member", claim(judgeOwner, true)).ok, true);
    if (settled) assert.equal(writer.writeJudge("member", skipJudge(judgeOwner)).ok, true);
    const [row] = queryTool(read(), input.correlationId);
    const latestRun = row!.judgeState.latestRun;
    assert.deepEqual([latestRun.judgeRunId, latestRun.status], [judgeOwner.judgeRunId, status]);
    assert.deepEqual([Object.hasOwn(latestRun, "model"), Object.hasOwn(latestRun, "effort")], [false, false], status);
  }
});

void test("serves round and disposition tools with receipt replay on a private store", (context) => {
  const { sql, options, open, read } = fixture(context);
  provisionReviewReceipts(options);
  const reader = read();
  let writer = open();
  const call = (operation: ReviewHistoryOperation) => dispatchReviewHistoryTool(operation, {
    ...reader,
    write: (request) => writer.writeWithReceipt({
      callerNodeId: "private-node", operationId: "operationId" in operation ? operation.operationId! : assert.fail("unexpected write"),
    }, request),
  }, timestamp);
  const round = {
    ...input,
    census: input.census.map((entry) => {
      const outcome = entry.outcome;
      return "usage" in outcome && outcome.usage?.pool === "dollars"
        ? { ...entry, outcome: { ...outcome, usage: { ...outcome.usage, cachedInputTokens: 0 } } } : entry;
    }),
  } as unknown as ReviewHistoryOperation["arguments"];
  const record = { name: "review_record", operationId: "round", arguments: round } as const;
  const recordResult = toolPayload({ ok: true, status: "recorded", roundKey: expected.roundKey, eventCount: expected.events.length });
  assert.deepEqual(call(record), recordResult);
  const query = call({ name: "review_query", arguments: { repo: "rounds", pr: 27, seat: "CodeRabbit", limit: 1 } });
  assert.equal(query.outcome, "tool-result");
  assert.equal(query.result.isError, undefined);
  const queryText = query.result.content[0]?.text;
  assert.equal(typeof queryText, "string");
  const { status, rounds } = JSON.parse(queryText as string) as { status: string; rounds: {
    roundKey: string; seat: string; observedModel: string; matchedForm: string; disposition: string; findings: { id: string }[];
  }[] };
  assert.equal(status, "matched");
  assert.deepEqual(rounds.map((seat) => [seat.roundKey, seat.seat, seat.observedModel, seat.matchedForm]),
  [[expected.roundKey, "coderabbit", "fixture-model", "pr-literal"]]);
  assert.equal(rounds[0]?.findings[0]?.id, "site-z");
  assert.equal(rounds[0]?.disposition, "needs-rewrite");
  assert.deepEqual(call({ name: "review_query", arguments: { pr: 91 } }), toolPayload({ status: "no-form-matched", rounds: [] }));

  const patch = { repo: "rounds", clusterKey: "exact:v1:summary:dismissal", action: "dismiss", familyLabel: "dismissed",
    dismissalReason: "Reviewed", dismissalExpiresAt: "2026-11-02T01:00:00+01:00" };
  const disposition = { name: "review_disposition_record", operationId: "disposition", arguments: patch } as const;
  const dispositionValues = { repo: "fixture-owner/rounds", clusterKey: patch.clusterKey, identityKeyVersion: "exact:v1",
    action: "dismiss", appliedRemedy: null, failedFixHistory: null, dismissalReason: "Reviewed",
    dismissalExpiresAt: "2026-11-02T00:00:00.000Z", dismissedAt: timestamp, severityClass: null,
    familyLabel: "dismissed" };
  const stored = { ...dispositionValues, recordedAt: timestamp, dismissalStatus: "active", identityKeyStatus: "current" };
  const dispositionResult = toolPayload({ ok: true, status: "recorded", repo: stored.repo, clusterKey: stored.clusterKey, disposition: stored });
  assert.deepEqual(call(disposition), dispositionResult);
  const filters = { repo: "rounds", clusterKey: patch.clusterKey, asOf: "2026-11-02T00:00:00Z" };
  assert.deepEqual(call({ name: "review_disposition_query", arguments: filters }),
    toolPayload([{ ...dispositionValues, identityKeyStatus: "current", dismissalStatus: "expired", recordedAt: timestamp }]));
  assert.deepEqual(call({ name: "review_disposition_family_labels", arguments: {} }), toolPayload(["dismissed", "fixture-family"]));

  writer.close();
  writer = open();
  assert.deepEqual(call(record), recordResult);
  assert.equal(writer.recordClusterDisposition({ repo: patch.repo, clusterKey: patch.clusterKey, action: "campaign",
    dismissalReason: null, dismissalExpiresAt: null, familyLabel: "changed" }, timestamp).ok, true);
  assert.deepEqual(call(disposition), dispositionResult);
  assert.deepEqual(call({ name: "review_disposition_family_labels", arguments: {} }), toolPayload(["changed", "fixture-family"]));
  assert.equal(sql.prepare("SELECT count(*) AS count FROM review_operation_receipt").get()?.count, 2);

  const keyOnly = { ...round, correlationId: "opaque", targetRef: "pr:91" };
  const keyOnlyRound = JSON.stringify(["fixture-owner/rounds", keyOnly.correlationId, keyOnly.targetRef]);
  assert.deepEqual(call({ ...record, operationId: "round-key-only", arguments: keyOnly }),
    toolPayload({ ok: true, status: "recorded", roundKey: keyOnlyRound, eventCount: expected.events.length }));
  assert.deepEqual(call({ name: "review_query", arguments: { pr: 91, seat: "CodeRabbit" } }),
    toolPayload({ status: "matched", rounds: [{ ...rounds[0], roundKey: keyOnlyRound,
      roundId: keyOnly.correlationId, targetRef: keyOnly.targetRef, matchedForm: "round-key" }] }));
});

void test("uses the pinned seat order when a limited PR query has tied timestamps", (context) => {
  const { open, read } = fixture(context);
  const writer = open();
  for (const [correlationId, seatId] of [["pr-31", "z-seat"], ["pr-31-rerun", "a-seat"]] as const) {
    const round = { repo: "test", correlationId, targetRef: "tied-head", reviewServiceVersion: REVIEW_SERVICE_VERSION, changedFiles: [], findings: [],
      census: [{ seatId, inspected: [], outcome: { status: "reviewed" as const, text: "VERDICT: SHIP", usage: null } }] };
    assert.equal(writer.recordRound(round, timestamp).ok, true);
  }
  const query = read().queryRounds({ pr: 31, limit: 1 }, timestamp);
  if (Array.isArray(query)) assert.fail("Expected a PR query result");
  assert.equal(query.status, "matched");
  assert.deepEqual(query.rounds.map((seat) => seat.roundId), ["pr-31-rerun"]);
  assert.equal(Object.keys(query.rounds[0]!).join(" "),
    "roundKey roundId repo targetRef reviewServiceVersion recordedAt comparable comparabilityReason judgeState seat outcomeStatus verdict attribution inspected costUsd usage findings matchedForm");
});

function verdictRound(correlationId: string, roundVerdict?: unknown) {
  const census = ["caller", "codex"].map((seatId) => ({
    seatId, inspected: [], outcome: { status: "reviewed" as const, text: "VERDICT: SHIP", usage: null },
  }));
  return { repo: "test", correlationId, targetRef: "head", changedFiles: [], findings: [], census,
    ...(roundVerdict === undefined ? {} : { roundVerdict }) } as unknown as ReviewRoundInput;
}

void test("records each round's adjudicated verdict and returns it on every row of that round", (context) => {
  const { sql, options, open, read } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let writeCount = 0;
  const store = { ...read(), write: (request: Parameters<ReviewToolStore["write"]>[0]) =>
    writer.writeWithReceipt({ callerNodeId: "private-node", operationId: `write-${writeCount += 1}` }, request) };
  for (const [correlationId, roundVerdict] of [["round-ship", "SHIP"], ["round-hold", "HOLD"], ["round-none", undefined]] as const) {
    const recorded = dispatchReviewHistoryTool({ name: "review_record", operationId: correlationId,
      arguments: verdictRound(correlationId, roundVerdict) as unknown as ReviewHistoryOperation["arguments"] }, store, timestamp);
    assert.equal(recorded.outcome, "tool-result");
    assert.equal(recorded.result.isError, undefined, JSON.stringify(recorded));
    const reply = dispatchReviewHistoryTool({ name: "review_query", arguments: { roundId: correlationId } }, store, timestamp);
    assert.equal(reply.outcome, "tool-result");
    const rows = JSON.parse(reply.result.content[0]!.text as string) as Record<string, unknown>[];
    assert.deepEqual(rows.map((row) => [row.seat, Object.hasOwn(row, "roundVerdict"), row.roundVerdict]),
      ["caller", "codex"].map((seat) => [seat, roundVerdict !== undefined, roundVerdict]));
  }
  sql.prepare("UPDATE review_round SET payload_json = json_set(payload_json, '$.roundVerdict', 'maybe') WHERE correlation_id = ?")
    .run("round-ship");
  assert.throws(() => read().queryRounds({ roundId: "round-ship" }, timestamp), /invalid round verdict/u);
});

void test("a round recorded with critical and touches stores them in one order and answers them to the host's read", (context) => {
  const { options, open, read } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  const store: ReviewToolStore = { ...read(), write: (request) => writer.writeWithReceipt({ callerNodeId: "private-node", operationId: "marks" }, request) };
  const finding = { severity: "high", summary: "Found", locations: [], foundBy: "codex", corroboratedBy: [] };
  const round = { ...verdictRound("marks", "SHIP"), pr: 7, findings: [
    { ...finding, id: "a", critical: true, touches: ["data-migration", "security"] }, { ...finding, id: "b", critical: false, touches: [] }, { ...finding, id: "c", assessment: "false_positive" }] };
  const recorded = dispatchReviewHistoryTool({ name: "review_record", operationId: "marks", arguments: round as unknown as ReviewHistoryOperation["arguments"] }, store, timestamp);
  assert.ok(recorded.outcome === "tool-result" && recorded.result.isError === undefined, JSON.stringify(recorded));
  const { payload_json: payload } = read().readRows("review_round").find((row) => row.correlation_id === "marks")!;
  assert.deepEqual((JSON.parse(payload) as { findings: object[] }).findings.map((stored) => JSON.stringify(stored).split('"assessment":')[1]),
    ['"unadjudicated","critical":true,"touches":["security","data-migration"]}', '"unadjudicated","critical":false,"touches":[]}', '"false_positive"}']);
  const reply = dispatchReviewHistoryTool({ name: "host_reviews", arguments: { pullRequests: [{ repository: round.repo, number: 7 }], tickets: [] } }, store, timestamp);
  assert.ok(reply.outcome === "tool-result");
  const { pullRequests } = JSON.parse(reply.result.content[0]!.text as string) as { pullRequests: { round: { worst: string; touches: string[] } }[] };
  assert.deepEqual([pullRequests[0]!.round.worst, pullRequests[0]!.round.touches], ["critical", ["security", "data-migration"]]);
});

void test("keeps a recorded round verdict when a later record for the same round tries to change it", (context) => {
  const { open, read } = fixture(context);
  const writer = open();
  assert.equal(writer.recordRound(verdictRound("decided", "SHIP"), timestamp).ok, true);
  for (const later of ["HOLD", undefined]) {
    assert.equal(writer.recordRound(verdictRound("decided", later), timestamp).ok, false);
    assert.match(JSON.stringify(writer.recordRound(verdictRound("decided", later), timestamp)), /"code":"ROUND_CONFLICT"/u);
  }
  assert.match(JSON.stringify(writer.recordRound(verdictRound("decided", "SHIP"), timestamp)), /"status":"already_recorded"/u);
  assert.equal(writer.recordRound(verdictRound("undecided"), timestamp).ok, true);
  assert.match(JSON.stringify(writer.recordRound(verdictRound("undecided", "SHIP"), timestamp)), /"code":"ROUND_CONFLICT"/u);
  const rows = read().queryRounds({ repo: "test" }, timestamp);
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows.map((row) => [row.roundId, row.seat, "roundVerdict" in row ? row.roundVerdict : "none"]).sort(), [
    ["decided", "caller", "SHIP"], ["decided", "codex", "SHIP"], ["undecided", "caller", "none"], ["undecided", "codex", "none"],
  ]);
});

void test("refuses a round verdict other than SHIP or HOLD", (context) => {
  const { open } = fixture(context);
  const writer = open();
  for (const roundVerdict of ["ship", "PASS", "", null, 1]) {
    assert.deepEqual(writer.recordRound(verdictRound("malformed", roundVerdict), timestamp),
      { ok: false, code: "INVALID_ROUND", problems: ["roundVerdict must be SHIP or HOLD"] });
  }
});

function toolErrorCode(result: ReturnType<typeof dispatchReviewHistoryTool>) {
  assert.equal(result.outcome, "tool-result");
  assert.equal(result.result.isError, true);
  const content = result.result.content[0]?.text;
  assert.equal(typeof content, "string");
  return (JSON.parse(content as string) as { code: string }).code;
}

void test("counts typed Muse refusals as unavailable and uncharged", (context) => {
  const { open, sql } = fixture(context);
  const writer = open();
  for (const seatId of ["musewonder-1.0", "muse-ember-1.1"] as const) {
    for (const status of ["signed_out", "quota_exhausted"] as const) {
      const seat = { seatId, inspected: [], outcome: { status, reason: "Muse could not review" },
        startedAt: timestamp, durationMs: 1, durationSource: "measured" as const, timedOut: false };
      const round = { version: 11, repo: "test", correlationId: `${seatId}-${status}`, targetRef: "head", changedFiles: [], findings: [],
        selectedSeatIds: [seat.seatId], census: [seat] };
      assert.equal(writer.recordRound({ ...round, version: 10 }, timestamp).ok, false);
      assert.equal(writer.recordRound({ ...round, census: [{ ...seat, costUsd: 4 }] }, timestamp).ok, false);
      assert.equal(writer.recordRound({ ...round, selectedSeatIds: ["qwen3.8-gw"],
        census: [{ ...seat, seatId: "qwen3.8-gw" }] }, timestamp).ok, false);
      assert.equal(writer.recordRound(round, timestamp).ok, true);
    }
  }
  const bySeat = new Map(queryLiveScorecard(sql, { repo: "test" }).seats.map(seat => [seat.seat, seat]));
  for (const seatId of ["musewonder-1.0", "muse-ember-1.1"] as const) {
    const seat = bySeat.get(seatId);
    assert.deepEqual([seat?.unavailableRounds, seat?.attemptedRounds, seat?.unmeteredCostRounds], [2, 0, 0], seatId);
  }
});

void test("returns pinned review query date errors before opening the store", () => {
  const unopened = new Proxy({} as ReviewToolStore, { get: () => assert.fail("Unexpected store access") });
  for (const [arguments_, message] of [
    [{ from: "yesterday" }, "from must be an ISO-8601 timestamp"],
    [{ to: "yesterday" }, "to must be an ISO-8601 timestamp"],
    [{ from: "2026-02-02T00:00:00Z", to: "2026-02-01T00:00:00Z" }, "from must not be later than to"],
  ] as const) assert.deepEqual(dispatchReviewHistoryTool({ name: "review_query", arguments: arguments_ }, unopened), {
    outcome: "tool-result", result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "BAD_INPUT", message }, null, 2) }] },
  });
});

void test("refuses invalid and unsupported review tool calls before opening the store", () => {
  const unopened = new Proxy({} as ReviewToolStore, { get: () => assert.fail("Unexpected store access") });
  const round = { repo: "test", correlationId: "round", targetRef: "head", changedFiles: [], findings: [],
    census: [{ seatId: "reviewer", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }] };
  for (const operation of [
    { name: "review_record", operationId: "malformed", arguments: {} },
    { name: "review_record", operationId: "\ud800", arguments: round },
    { name: "review_record", operationId: "self-supersede",
      arguments: { ...round, supersedesRoundKey: JSON.stringify(["test", "round", "head"]) } },
    { name: "review_record", operationId: "blank-under-delivered", arguments: {
      ...round,
      census: [{ seatId: "reviewer", inspected: [], outcome: { status: "under_delivered", text: " ",
        reason: "Finding missing", announcedCount: 1, deliveredCount: 0, usage: null } }],
    } },
    ...["ship", "PASS", "", null].map((roundVerdict) =>
      ({ name: "review_record" as const, operationId: "bad-round-verdict", arguments: { ...round, roundVerdict } })),
    { name: "review_disposition_record", operationId: "missing-reason", arguments: { repo: "test", clusterKey: "one", action: "dismiss" } },
    { name: "review_query", arguments: { pr: 12, roundId: "exclusive" } },
    { name: "review_disposition_query", arguments: { asOf: "not-a-date" } },
    ...[0, -1, 1.5, "3191", null].map((pr) =>
      ({ name: "review_record" as const, operationId: "bad-recorded-pr", arguments: { ...round, pr } })),
    { name: "review_recurrence_query", arguments: { to: "2026-02-30T00:00:00Z" } },
    { name: "review_recurrence_report", arguments: { from: timestamp, windowDays: 7 } },
    { name: "review_disposition_family_labels", arguments: { repo: "unexpected" } },
  ] satisfies ReviewHistoryOperation[]) {
    assert.equal(toolErrorCode(dispatchReviewHistoryTool(operation, unopened)), "BAD_INPUT");
  }
  for (const [args, operationId, code] of [
    [{ apply: true }, "apply", "LEGACY_APPLY_UNAVAILABLE"],
    [{ apply: true, supersede: 2 }, "supersede", "LEGACY_APPLY_UNAVAILABLE"],
    [{ apply: true, supersede: { targetBatchId: 1 } }, "malformed", "BAD_INPUT"],
    [{}, undefined, "LEGACY_PREVIEW_UNAVAILABLE"],
    [{ supersede: 2, acceptWidening: ["seat"] }, undefined, "LEGACY_PREVIEW_UNAVAILABLE"],
    [{ reactivate: 2 }, "dry-reactivate", "BAD_INPUT"],
    [{ apply: true, reactivate: 2 }, " ", "BAD_INPUT"],
    [{ list: true, limit: 5 }, undefined, "BAD_INPUT"],
  ] as const) {
    const operation = { name: "review_backfill", arguments: structuredClone(args) as Record<string, never>,
      ...(operationId === undefined ? {} : { operationId }) } satisfies ReviewHistoryOperation;
    assert.equal(toolErrorCode(dispatchReviewHistoryTool(operation, unopened)), code, JSON.stringify(args));
  }
  for (const [name, code] of [
    ["judge.claim", "JUDGE_CLAIM_UNAVAILABLE"], ["judge.fail", "JUDGE_FAIL_UNAVAILABLE"],
    ["judge.skip", "JUDGE_SKIP_UNAVAILABLE"], ["judge.complete", "JUDGE_COMPLETE_UNAVAILABLE"],
  ] as const) {
    const operation = { name, operationId: name, arguments: { roundKey: "round", judgeRunId: "judge", details: {} } };
    assert.deepEqual(dispatchReviewHistoryTool(operation, unopened), { outcome: "judge-result", result: { ok: false, code } });
  }
});

const recurrenceOracle = JSON.parse(readFileSync(new URL("./fixtures/recurrence-oracle.json", import.meta.url), "utf8")) as {
  cases: {
    name: "review_recurrence_query" | "review_recurrence_report";
    args: ReviewHistoryOperation["arguments"];
    isError: boolean;
    state: string;
    sha256: string;
  }[];
};

function assertRecurrenceParity(context: TestContext, name: "review_recurrence_query" | "review_recurrence_report" | "invalid") {
  const { sql, options } = fixture(context);
  loadSql(sql, readFileSync(new URL("./fixtures/recurrence.sql", import.meta.url), "utf8"));
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
  sql.exec("PRAGMA journal_mode = DELETE");
  sql.close();
  const original = readFileSync(options.databasePath);
  const reader = name === "invalid" ? null : openReviewHistory(options);
  const cases = recurrenceOracle.cases.filter((entry) => {
    const badInput = entry.state === "BAD_INPUT";
    return name === "invalid" ? badInput : entry.name === name && !badInput;
  });
  assert.ok(cases.length > 0);
  const write = () => assert.fail("Recurrence must not write history");
  const store = reader === null ? new Proxy({} as ReviewToolStore, { get: () => assert.fail("Invalid recurrence reached history") }) : { ...reader, write };
  try {
    for (const entry of cases) {
      const result = dispatchReviewHistoryTool({ name: entry.name, arguments: entry.args }, store, timestamp);
      const label = JSON.stringify(entry.args);
      assert.equal(result.outcome, "tool-result", label);
      assert.equal(result.result.isError, entry.isError ? true : undefined, label);
      assert.equal(result.result.content.length, 1, label);
      const block = result.result.content[0]!;
      assert.equal(block.type, "text", label);
      assert.ok(typeof block.text === "string", label);
      const payload = JSON.parse(block.text) as { state?: string; code?: string };
      assert.equal(payload.state ?? payload.code, entry.state, label);
      assert.equal(createHash("sha256").update(block.text).digest("hex"), entry.sha256, `${label}: ${block.text}`);
    }
  } finally {
    reader?.close();
  }
  assert.deepEqual(readFileSync(options.databasePath), original);
  assert.equal(existsSync(options.databasePath + "-wal"), false);
  assert.equal(existsSync(options.databasePath + "-shm"), false);
}

void test("matches the pinned recurrence counts for aliases and exact finding identity", (context) => {
  assertRecurrenceParity(context, "review_recurrence_query");
});

void test("matches the pinned recurrence alerts across dismissal and re-alert", (context) => {
  assertRecurrenceParity(context, "review_recurrence_report");
});

void test("refuses invalid recurrence windows without opening history", (context) => {
  assertRecurrenceParity(context, "invalid");
});

void test("matches the pinned scorecard verify replies on a typed canonical read", async () => {
  const { fixtures } = JSON.parse(readFileSync(new URL("./fixtures/scorecard-verify-oracle.json", import.meta.url), "utf8")) as {
    fixtures: { name: string; document: string | null; redactions: number; contract: { targetPath: string }; expected: unknown }[];
  };
  const provenance = { review: { state: "unknown", basis: "fixture" }, agentWritten: { value: "unknown", basis: "fixture" },
    author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" } } as const;
  assert.equal(fixtures.length, 13);
  for (const { name, document, redactions, contract, expected } of fixtures) {
    const result = await dispatchScorecardVerify({ contract }, (path) => {
      assert.ok(!path.startsWith("_inbox/"), "a staged target must refuse before reading");
      return Promise.resolve(document === null ? { outcome: "answered", isError: true, text: `[NOT_FOUND] no such doc: ${path}` }
        : { outcome: "answered", isError: false, text: "Document read", structuredContent: { path, content: document, provenance, redactions } });
    });
    assert.deepEqual(result, { outcome: "tool-result", result: expected }, name);
  }
  const incomplete = { ...fixtures[0]!.contract, totals: {} };
  const refused = await dispatchScorecardVerify({ contract: incomplete }, () => assert.fail("an incomplete contract must refuse before reading"));
  assert.match(JSON.stringify(refused), /BAD_INPUT.*every row label/su);
});

const legacyOracle = JSON.parse(readFileSync(new URL("./fixtures/legacy-oracle.json", import.meta.url), "utf8")) as
  { cases: { args: ReviewHistoryOperation["arguments"]; isError: boolean; sha256: string }[] };

void test("matches the pinned backfill list and reactivation replies and replays a reactivation", (context) => {
  for (const entry of legacyOracle.cases) {
    const { sql, options, read, open } = fixture(context);
    loadSql(sql, readFileSync(new URL("./fixtures/legacy.sql", import.meta.url), "utf8"));
    provisionReviewReceipts(options);
    const writer = open();
    const store: ReviewToolStore = { ...read(), write: (request) =>
      writer.writeWithReceipt({ callerNodeId: "private-node", operationId: "reactivate" }, request) };
    const operation = { name: "review_backfill", arguments: entry.args,
      ...(Object.hasOwn(entry.args, "reactivate") ? { operationId: "reactivate" } : {}) } as ReviewHistoryOperation;
    for (const attempt of ["first", "replay"]) {
      const { result } = dispatchReviewHistoryTool(operation, store, timestamp) as unknown as { result: { isError?: true; content: { text: string }[] } };
      assert.deepEqual([result.isError, createHash("sha256").update(result.content[0]!.text).digest("hex")],
        [entry.isError || undefined, entry.sha256], `${attempt} ${JSON.stringify(entry.args)}`);
    }
  }
});

void test("serves judge runs with the host's staleness decision and refuses a broken routing partition", (context) => {
  const { sql, read } = fixture(context);
  const at = (seconds: number) => new Date(Date.parse(timestamp) - seconds * 1000).toISOString();
  for (const round of ["judged", "live", "stale"]) {
    sql.prepare(`INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable,
      comparability_reason, changed_files_json, payload_json) VALUES (?, 'pr:1', 'owner/project', 'head', ?, 'test', 1, '', '[]', '{}')`)
      .run(round, timestamp);
  }
  sql.exec(`INSERT INTO review_finding VALUES ('judged', 'one', 'accepted', 'high', 'One', 'seat', '[]', NULL),
    ('judged', 'two', 'accepted', 'low', 'Two', 'seat', '[]', NULL)`);
  sql.exec(`INSERT INTO review_finding_routing VALUES (1, 'judged', 'one', 'queue', 'queue', 'reason', 'judge', 'rules', 'router', '', 'actor', 'op', 'run'),
    (2, 'judged', 'one', 'publish', 'publish', 'reason', 'judge', 'rules', 'router', '', 'actor', 'op', 'run'),
    (3, 'judged', 'two', 'queue', 'queue', 'reason', 'judge', 'rules', 'router', '', 'actor', 'op', 'run')`);
  const run = sql.prepare(`INSERT INTO review_judge_run VALUES (?, ?, 'model', 'effort', 0.5, 'known', NULL, ?, NULL, 'done', ?, ?)`);
  run.run("completed-run", "judged", "completed", at(7200), at(7000));
  run.run("live-run", "live", "claimed", at(3600), at(3600));
  run.run("stale-run", "stale", "claimed", at(3600.001), at(3600.001));
  const store = { ...read(), write: () => assert.fail("Judge reads must not write") };
  const judge = (name: "judge.runs" | "judge.routing-counts", roundKey: string) =>
    dispatchReviewHistoryTool({ name, arguments: { roundKey } }, store, timestamp) as unknown as { result: { runs: { stale: boolean; status: string }[] } };
  assert.deepEqual(["judged", "live", "stale"].map((roundKey) => judge("judge.runs", roundKey).result.runs.map((entry) => [entry.status, entry.stale])),
    [[["completed", false]], [["claimed", false]], [["claimed", true]]]);
  assert.deepEqual(judge("judge.routing-counts", "judged"),
    { outcome: "judge-result", result: { ok: true, published: 1, queued: 1, suppressRecommended: 0 } });
  sql.exec("INSERT INTO review_finding VALUES ('judged', 'three', 'accepted', 'low', 'Three', 'seat', '[]', NULL)");
  assert.deepEqual(judge("judge.routing-counts", "judged"), { outcome: "judge-result", result: { ok: false, code: "STORE_ERROR",
    message: "judge routing partition mismatch for round 'judged': 2 routed candidates for 3 findings" } });
});

void test("backfill preview matches the pinned bytes without changing the database or WAL", async (context) => {
  const { sql, options } = fixture(context);
  sql.exec("PRAGMA wal_autocheckpoint = 0");
  const originalMain = readFileSync(options.databasePath);
  loadSql(sql, readFileSync(new URL("./fixtures/backfill-preview.sql", import.meta.url), "utf8"));
  const files = [options.databasePath, options.databasePath + "-wal"];
  const before = files.map((file) => readFileSync(file));
  assert.deepEqual(before[0], originalMain);
  const bytes = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const { cases } = JSON.parse(bytes("backfill-preview-oracle.json")) as {
    cases: { args: { supersede?: number }; paths: string[]; isError: boolean; sha256: string }[];
  };
  const provenance = { review: { state: "unknown", basis: "fixture" }, agentWritten: { value: "unknown", basis: "fixture" },
    author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" } } as const;
  const read = () => {
    const reader = openReviewHistory(options);
    try { return reader.readLegacyPreviewBaseline(); }
    finally { reader.close(); }
  };
  const parserUrl = new URL("../src/legacy-scorecards/", import.meta.url);
  const snapshot = JSON.parse(readFileSync(new URL("snapshot.json", parserUrl), "utf8")) as {
    sha256: string; removedReexport: string; internalDeclarations: string[];
    importSubstitutions: Record<string, string>; commentSubstitutions: Record<string, string>;
  };
  const typeImport = snapshot.removedReexport.replace("export type", "import type");
  let parser = readFileSync(new URL("parser.ts", parserUrl), "utf8").replace(typeImport, typeImport + "\n" + snapshot.removedReexport);
  for (const declaration of snapshot.internalDeclarations) parser = parser.replace("\n" + declaration, "\nexport " + declaration);
  for (const [original, local] of Object.entries(snapshot.importSubstitutions)) parser = parser.replaceAll(JSON.stringify(local), JSON.stringify(original));
  for (const [original, local] of Object.entries(snapshot.commentSubstitutions)) parser = parser.replace(local, original);
  assert.equal(createHash("sha256").update(parser).digest("hex"), snapshot.sha256);
  assert.equal(cases.length, 8);
  for (const entry of cases) {
    const requested: string[] = [];
    const result = await dispatchBackfillPreview(entry.args, (path) => {
      requested.push(path);
      const content = bytes(path.includes("invalid") ? "backfill-preview-invalid.md" : "backfill-preview-good.md");
      return Promise.resolve({ outcome: "answered", isError: false, text: "unrelated banner", structuredContent: {
        path: path.replace(/^\.\//u, ""), content, provenance, redactions: Number(path.includes("redacted")),
      } });
    }, entry.args.supersede === undefined ? () => assert.fail("Plain preview opened history") : read, new AbortController().signal, Infinity);
    assert.equal(result.outcome, "tool-result");
    const received = result.result.content[0]?.text;
    assert.equal(typeof received, "string");
    assert.deepEqual([result.result.isError, createHash("sha256").update(received as string).digest("hex"), requested],
      [entry.isError || undefined, entry.sha256, entry.paths], JSON.stringify(entry.args));
  }
  assert.deepEqual(files.map((file) => readFileSync(file)), before);
  sql.exec("UPDATE review_legacy_reconciliation SET observed_json = '{}' WHERE batch_id = 4292");
  assert.throws(read, /Invalid legacy reconciliation row/u);
});

void test("backfill preview handles typed refusal, malformed replies and cancellation before opening history", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const noStore = () => assert.fail("Preview opened history before reading the corpus");
  const args = { supersede: 1, sourcePaths: ["first.md", "second.md"] };
  const pending = dispatchBackfillPreview(args, (path) => {
    assert.equal(path, "first.md");
    entered.resolve();
    return new Promise(() => undefined);
  }, noStore, controller.signal, Infinity);
  await entered.promise;
  controller.abort();
  assert.match(JSON.stringify(await pending), /Review backfill preview timed out/u);
  const expired = await dispatchBackfillPreview(args, () => assert.fail("Expired preview read the corpus"),
    noStore, new AbortController().signal, 0);
  assert.match(JSON.stringify(expired), /Review backfill preview timed out/u);
  for (const [reply, message] of [
    [{ outcome: "refused", refusal: "typed-read-unavailable", message: "raw banner" }, "Canonical corpus read refused"],
    [{ outcome: "answered", isError: true, text: "raw banner" }, "Canonical corpus document could not be read"],
    [{ outcome: "answered", isError: false, text: "raw banner" }, "Canonical corpus document was not returned"],
  ] as const) {
    const result = await dispatchBackfillPreview(args, () => Promise.resolve(reply), noStore, new AbortController().signal, Infinity);
    assert.equal(toolErrorCode(result), "STORE_ERROR");
    assert.match(JSON.stringify(result), new RegExp(message, "u"));
    assert.doesNotMatch(JSON.stringify(result), /raw banner/u);
  }
});

void test("a paid judge claim is granted and records the paid model and effort, as a subscription claim does", (context) => {
  const { sql, writer } = judgeFixture(context);
  const granted = writer.writeJudge("member", { ...claim(judgeOwner), arguments: {
    roundKey: judgeOwner.roundKey, judgeRunId: judgeOwner.judgeRunId, details: { skip: false, model: "gemini-helium", effort: "medium" },
  } });
  assert.equal(granted.ok && "status" in granted && granted.status, "claimed");
  assert.deepEqual({ ...sql.prepare("SELECT model, effort, status FROM review_judge_run WHERE judge_run_id = ?").get(judgeOwner.judgeRunId) },
    { model: "gemini-helium", effort: "medium", status: "claimed" });
});

void test("a paid claim accepts only its own completion or failure, and a skip claim only its skip", (context) => {
  const { writer, advance } = judgeFixture(context);
  const paidClaim = (owner: JudgeOwner): JudgeWriteRequest => ({ name: "judge.claim", operationId: owner.claimOperationId, arguments: {
    roundKey: owner.roundKey, judgeRunId: owner.judgeRunId, details: { skip: false, model: "gemini-helium", effort: "medium" } } });
  const paidFail = (owner: JudgeOwner, operationId: string): JudgeWriteRequest =>
    ({ name: "judge.fail", ...terminal(owner, { code: "evidence_failed" as const, message: "Fixture failure" }), operationId });
  const mismatch = { ok: false, code: "BAD_INPUT", message: "Judge write does not match its claim" };
  const paid = { ...judgeOwner, judgeRunId: "paid-run", claimOperationId: "paid-claim" };
  assert.equal(writer.writeJudge("member", paidClaim(paid)).ok, true);
  assert.deepEqual(writer.writeJudge("member", { ...skipJudge(paid), operationId: "paid-skip" }), mismatch);
  const failed = writer.writeJudge("member", paidFail(paid, "paid-fail"));
  assert.ok(failed.ok && "status" in failed && failed.status === "failed", JSON.stringify(failed));
  advance(1);
  const skip = { ...judgeOwner, judgeRunId: "skip-run", claimOperationId: "skip-claim" };
  assert.equal(writer.writeJudge("member", claim(skip, true)).ok, true);
  assert.deepEqual(writer.writeJudge("member", paidFail(skip, "skip-fail")), mismatch);
  assert.equal(writer.writeJudge("member", { ...skipJudge(skip), operationId: "skip-skip" }).ok, true);
});

function memberJudge(context: TestContext) {
  const world = judgeFixture(context);
  const reader = world.read();
  const writes: ReviewHistoryOperation["name"][] = [];
  let claimUnconfirmed = false;
  const call: JudgeHistoryCall = operation => {
    if (operation.name !== "judge.preflight" && operation.name !== "judge.runs") writes.push(operation.name);
    if (claimUnconfirmed && operation.name === "judge.claim") return Promise.resolve({ outcome: "delivery-unconfirmed" });
    const result = operation.name === "judge.preflight"
      ? readJudgePreflight({ ...world.options, ...world.enabled }, "member", operation.arguments)
      : operation.name === "judge.runs" ? { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, timestamp) }
        : world.writer.writeJudge("member", operation);
    return Promise.resolve({ outcome: "judge-result", result });
  };
  const judge = (admission: SubscriptionJudgeAdmission) => recoverSubscriptionJudgeRound(
    { roundKey: expected.roundKey, repoRoot: "/fixture" }, call,
    { callerNodeId: "member", invocationId: "refusal", waitForHistoryRetry: () => Promise.resolve(), admission,
      settled: () => Promise.resolve(true) });
  return { judge, reader, writes, loseClaimReceipt: () => { claimUnconfirmed = true; } };
}

const refusingSeat = (error: Error): SubscriptionJudgeAdmission =>
  ({ identity: sonnet, withSeat: () => Promise.reject(error) });
const versionRefusal = "Subscription judge needs Claude Code 2.1.330 or later, found 2.1.320";

void test("a subscription seat refused before its claim answers with a failed run and writes nothing", async context => {
  const world = memberJudge(context);
  const unreadable = Object.assign(new Error("ENOENT: no such file or directory, lstat '/srv/judge/models.env'"), { code: "ENOENT" });
  for (const [error, message] of [
    [new JudgeSeatFailure("transport_failed", versionRefusal), versionRefusal],
    [unreadable, "Subscription judge seat unavailable"],
  ] as const) {
    assert.deepEqual(await world.judge(refusingSeat(error)), { result: {
      ok: false, status: "failed", code: "transport_failed", message, judgeRunId: null, costUsd: 0, costStatus: "known",
    } }, message);
  }
  for (const error of [new JudgeSeatFailure("budget_exhausted", "budget_exhausted"), new DOMException("late", "TimeoutError")]) {
    await assert.rejects(world.judge(refusingSeat(error)), JudgeBudgetExhaustedError, error.name);
  }
  await assert.rejects(world.judge(refusingSeat(new ReviewCapacityUnavailable())), ReviewCapacityUnavailable);
  assert.deepEqual(world.writes, []);
});

void test("a subscription claim sent without a receipt stays in doubt when the seat then fails", async context => {
  const world = memberJudge(context);
  world.loseClaimReceipt();
  const outcome = await world.judge({ identity: sonnet, async withSeat(_runId, _count, run) {
    await run(() => assert.fail("No receipt authorizes scoring"), context.signal);
    throw new JudgeSeatFailure("transport_failed", versionRefusal);
  } });
  assert.equal(outcome, undefined);
  assert.deepEqual([...new Set(world.writes)], ["judge.claim"]);
});

void test("a seat refusal after the claim is stored on the run and returned with its code and text", async context => {
  const world = memberJudge(context);
  const message = "Subscription judge output was invalid: unexpected event system/hook_started";
  const outcome = await world.judge({ identity: sonnet, withSeat: (_runId, _count, run) =>
    run(() => Promise.reject(new JudgeSeatFailure("invalid_scorer_output", message)), context.signal) });
  assert.ok(outcome?.receipt?.status === "failed" && outcome.result.status === "failed");
  assert.deepEqual([outcome.result.code, outcome.result.message], ["invalid_scorer_output", message]);
  const [stored] = world.reader.queryJudgeRuns(expected.roundKey, timestamp);
  assert.ok(stored?.status === "failed");
  assert.deepEqual([stored.failureCode, stored.message], ["invalid_scorer_output", message]);
  assert.deepEqual(world.writes, ["judge.claim", "judge.fail"]);
});

/** A member whose judge is whatever the call names, against one store that can be closed and reopened. */
function judgingMember(context: TestContext) {
  const world = judgeFixture(context);
  const reader = world.read();
  let store = world.writer;
  const named: SubscriptionJudgeAdmission["identity"][] = [];
  const call = (callerNodeId: string): JudgeHistoryCall => operation => Promise.resolve({ outcome: "judge-result",
    result: operation.name === "judge.preflight"
      ? readJudgePreflight({ ...world.options, ...world.enabled }, callerNodeId, operation.arguments)
      : operation.name === "judge.runs" ? { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, timestamp) }
        : operation.name === "judge.routing-counts" ? { ok: true, ...reader.queryJudgeRoutingCounts(expected.roundKey) }
          : store.writeJudge(callerNodeId, operation) });
  const judge = (options: Partial<Parameters<typeof recoverSubscriptionJudgeRound>[2]>, callerNodeId = "member") =>
    recoverSubscriptionJudgeRound({ roundKey: expected.roundKey, repoRoot: "/fixture" }, call(callerNodeId),
      { callerNodeId, invocationId: "one-request", waitForHistoryRetry: () => Promise.resolve(),
        onJudge: identity => { named.push(identity); }, ...options });
  const restart = () => { store.close(); store = world.open(world.enabled); };
  const runs = () => reader.queryJudgeRuns(expected.roundKey, timestamp);
  const latestRun = () => {
    const rows = reader.queryRounds({ roundKey: expected.roundKey }, timestamp);
    assert.ok(Array.isArray(rows));
    return rows[0]!.judgeState.latestRun as { model?: string; choice?: unknown };
  };
  const tables = () => world.sql.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name);
  return { judge, named, restart, runs, latestRun, tables, expireLease: () => world.advance(judgeLeaseMilliseconds + 1) };
}

/** A stand-in seat that scores every finding under its own identity's version. */
const scoringSeat = (identity: SubscriptionJudgeAdmission["identity"], version: string,
  signal: AbortSignal): SubscriptionJudgeAdmission => ({
  identity,
  withSeat: (runId, _count, run) => run(round => {
    const { judgments, recommendations } = completeJudge({ ...judgeOwner, judgeRunId: runId },
      round.findings.map(finding => finding.id), version).arguments.details;
    return Promise.resolve({ ok: true, decision: { judgeVersion: version, judgments, recommendations },
      cost: { costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" } });
  }, signal),
});

/** Claims the round, then ends as a process that died with its seat still running. */
const dyingSeat = (identity: SubscriptionJudgeAdmission["identity"], signal: AbortSignal): SubscriptionJudgeAdmission => ({
  identity,
  withSeat: (_runId, _count, run) => run(() => Promise.reject(new Error("Process ended")), signal),
});

void test("a Codex claim is stored, granted, completed and read back under gpt-6.2-sol", async context => {
  assert.deepEqual({ ...subscriptionJudgeIdentities }, {
    JUDGE_SONNET: { role: "JUDGE_SONNET", model: "claude-sonnet-5-6", effort: "high", pool: "claude-cap",
      rulesetVersion: "validity-rules:v2", judgeVersion: sonnetVersion },
    JUDGE_CODEX: { role: "JUDGE_CODEX", model: "gpt-6.2-sol", effort: "high", pool: "codex-cap",
      rulesetVersion: "validity-rules:v2", judgeVersion: codexVersion },
  });
  const member = judgingMember(context);
  const outcome = await member.judge({ admission: scoringSeat(codex, codexVersion, context.signal) });
  assert.equal(outcome?.receipt?.status, "completed");
  assert.deepEqual(member.named, [codex]);
  assert.deepEqual(member.runs().map(({ status, model, effort }) => [status, model, effort]),
    [["completed", "gpt-6.2-sol", "high"]]);
});

void test("each grant refuses a completion that carries the other judge's version", context => {
  for (const [request, other, own] of [
    [codexClaim(judgeOwner), sonnetVersion, codexVersion], [claim(judgeOwner), codexVersion, sonnetVersion],
  ] as const) {
    const world = judgeFixture(context);
    const grant = world.writer.writeJudge("member", request);
    assert.ok(grant.ok && grant.status === "claimed");
    const findings = grant.round.findings.map(finding => finding.id);
    const refused = world.writer.writeJudge("member", completeJudge(judgeOwner, findings, other));
    assert.equal(!refused.ok && refused.code, "BAD_INPUT", other);
    assert.equal(world.writer.writeJudge("member", { ...completeJudge(judgeOwner, findings, own), operationId: "own" }).ok, true, own);
  }
});

void test("a retry after a restart with the Codex judge or none settles the Sonnet run and scores nothing", async parent => {
  const codexSeat: SubscriptionJudgeAdmission = { identity: codex,
    withSeat: () => assert.fail("A claimed round must not be scored again") };
  for (const [name, stillRunning, after] of [
    ["the Codex judge", { admission: codexSeat, settled: () => Promise.resolve(false) },
      { admission: codexSeat, settled: () => Promise.resolve(true) }],
    ["no judge", { settled: () => Promise.resolve(false) }, { settled: () => Promise.resolve(true) }],
  ] as const) await parent.test(name, async context => {
    const member = judgingMember(context);
    assert.equal(await member.judge({ admission: dyingSeat(sonnet, context.signal) }), undefined);
    member.restart();
    member.expireLease();
    assert.equal(await member.judge(stillRunning), undefined);
    assert.deepEqual(member.runs().map(run => run.status), ["claimed"]);
    const settled = await member.judge(after);
    assert.equal(settled?.receipt?.status, "failed");
    assert.deepEqual(member.named, [sonnet]);
    assert.deepEqual(member.runs().map(({ status, model }) => [status, model]), [["failed", "claude-sonnet-5-6"]]);
    assert.deepEqual(await member.judge(after), settled);
  });
});

/** Two judges to choose between; counts each read a choice would make. */
function choosingSeats(signal: AbortSignal, seat: (identity: SubscriptionJudgeAdmission["identity"], version: string) => SubscriptionJudgeAdmission =
(identity, version) => scoringSeat(identity, version, signal)) {
  const judges = [seat(sonnet, sonnetVersion), seat(codex, codexVersion)] as const;
  const picked: number[] = [];
  const admission: SubscriptionJudgeChoice = { judges, choose: () => {
    picked.push(1);
    return Promise.resolve({ judge: judges[1], choice: { claude: 4, codex: null } });
  } };
  return { admission, picked };
}

void test("a claim stores the room behind its choice, shows it in the query and reads back", async context => {
  const member = judgingMember(context);
  const { admission, picked } = choosingSeats(context.signal);
  const first = await member.judge({ admission });
  assert.equal(first?.receipt?.status, "completed");
  assert.deepEqual(member.latestRun().choice, { claude: 4, codex: null });
  assert.equal(member.latestRun().model, codex.model);
  member.restart();
  assert.deepEqual(await member.judge({ admission }), first, "a retry of the request");
  assert.equal(picked.length, 1, "the retry chooses nothing more");
});

void test("a request retried after its claim settles the run and keeps the recorded choice", async context => {
  const member = judgingMember(context);
  const dying = choosingSeats(context.signal, identity => dyingSeat(identity, context.signal));
  assert.equal(await member.judge({ admission: dying.admission }), undefined);
  member.restart();
  member.expireLease();
  const settled = await member.judge({ admission: dying.admission, settled: () => Promise.resolve(true) });
  assert.equal(settled?.receipt?.status, "failed");
  assert.equal(dying.picked.length, 1, "the retry chooses nothing more");
  assert.deepEqual(member.latestRun().choice, { claude: 4, codex: null });
});

void test("a claim without a choice adds no table, and the store still opens", async context => {
  const member = judgingMember(context);
  await member.judge({ admission: scoringSeat(codex, codexVersion, context.signal) });
  member.restart();
  assert.equal("choice" in member.latestRun(), false);
  assert.equal(member.tables().includes("review_judge_choice"), false);
});

void test("a new request over a live or completed round keeps the recorded judge and chooses nothing", async context => {
  const member = judgingMember(context);
  assert.equal(await member.judge({ admission: dyingSeat(sonnet, context.signal) }), undefined);
  const { admission, picked } = choosingSeats(context.signal);
  const held = await member.judge({ admission, invocationId: "second" }, "second");
  assert.equal(held?.result.status, "noop", JSON.stringify(held));
  assert.deepEqual(picked, []);
  member.expireLease();
  assert.equal((await member.judge({ admission, invocationId: "third" }))?.receipt?.status, "completed");
  assert.equal(picked.length, 1, "a stale claim counts as none");
  assert.equal((await member.judge({ admission, invocationId: "fourth" }))?.result.status, "noop");
  assert.equal(picked.length, 1, "a completed round chose a judge");
});

void test("every failure after a choice names the chosen judge, stored and replied", async context => {
  const member = judgingMember(context);
  const failing = choosingSeats(context.signal, identity => ({ identity, withSeat: (_runId, _count, run) =>
    run(() => Promise.reject(new JudgeSeatFailure("invalid_scorer_output", "Bad output")), context.signal) }));
  const outcome = await member.judge({ admission: failing.admission, settled: () => Promise.resolve(true) });
  assert.equal(outcome?.result.status === "failed" && outcome.result.message, "Codex judge: Bad output");
  assert.deepEqual(member.runs().map(run => run.message), ["Codex judge: Bad output"]);
  const refusing = choosingSeats(context.signal,
    identity => ({ ...refusingSeat(new JudgeSeatFailure("transport_failed", `${identity.model} seat refused`)), identity }));
  const refused = await member.judge({ admission: refusing.admission, invocationId: "second" });
  assert.equal(refused?.result.status === "failed" && refused.result.message, `Codex judge: ${codex.model} seat refused`);
});

void test("a choice that finds no judge fails the request and claims nothing", async context => {
  const member = judgingMember(context);
  const { admission } = choosingSeats(context.signal);
  const outcome = await member.judge({ admission: { ...admission,
    choose: () => Promise.reject(new JudgeSeatFailure("transport_failed", "Account usage could not be read")) } });
  assert.equal(outcome?.result.status === "failed" && outcome.result.message, "Account usage could not be read");
  assert.deepEqual(member.runs(), []);
});

void test("a second member asking while a Codex round is held gets no score and no judge", async context => {
  const member = judgingMember(context);
  assert.equal(await member.judge({ admission: dyingSeat(codex, context.signal) }), undefined);
  const held = await member.judge({ admission: scoringSeat(sonnet, sonnetVersion, context.signal) }, "second");
  assert.equal(held?.result.status, "noop");
  assert.equal(held.receipt, undefined);
  assert.deepEqual(member.named, []);
  assert.deepEqual(member.runs().map(({ status, model }) => [status, model]), [["claimed", "gpt-6.2-sol"]]);
});

void test("an old Sonnet receipt still decodes for the claim it answered", context => {
  const world = judgeFixture(context);
  const grant = world.writer.writeJudge("member", claim(judgeOwner));
  assert.ok(grant.ok && grant.status === "claimed");
  const identity = { role: "JUDGE_SONNET", model: "claude-sonnet-5-6", effort: "high", pool: "claude-cap",
    rulesetVersion: "validity-rules:v2", judgeVersion: sonnetVersion };
  const old = { subscription: 1, ok: true, status: "claimed", operationId: "claim-id", judgeRunId: "judge-run",
    round: grant.round, identity };
  const changed = world.sql.prepare("UPDATE review_operation_receipt SET result_json = ?, request_digest = ? WHERE operation_id = ?")
    .run(JSON.stringify(old), "v1:1d45c92147c782bb6f8e3712c4d6c65c2c4a4e9974576004e4e426c8070a863e", "claim-id");
  assert.equal(changed.changes, 1);
  assert.deepEqual(world.writer.writeJudge("member", claim(judgeOwner)), old);
});

void test("a fresh round does not accept a grant that names the other judge", async context => {
  const world = judgeFixture(context);
  const reader = world.read();
  const call: JudgeHistoryCall = operation => Promise.resolve({ outcome: "judge-result",
    result: operation.name === "judge.preflight"
      ? readJudgePreflight({ ...world.options, ...world.enabled }, "member", operation.arguments)
      : operation.name === "judge.runs" ? { ok: true, runs: reader.queryJudgeRuns(expected.roundKey, timestamp) }
        // A data host that drops the judge from the claim answers with a Sonnet grant.
        : world.writer.writeJudge("member", operation.name === "judge.claim" ? claim({ ...judgeOwner,
          judgeRunId: operation.arguments.judgeRunId, claimOperationId: operation.operationId }) : operation) });
  const admission: SubscriptionJudgeAdmission = { identity: codex,
    withSeat: (_runId, _count, run) => run(() => assert.fail("Scored under another judge's grant"), context.signal) };
  const outcome = await recoverSubscriptionJudgeRound({ roundKey: expected.roundKey, repoRoot: "/fixture" }, call,
    { callerNodeId: "member", invocationId: "other-grant", admission, waitForHistoryRetry: () => Promise.resolve() });
  assert.equal(outcome, undefined);
  assert.deepEqual(reader.queryJudgeRuns(expected.roundKey, timestamp).map(run => run.status), ["claimed"]);
});

const word = (seatId: string, answer = "APPROVE") => ({ seatId, word: answer });
const noWord = (seatId: string, reason: string) => ({ seatId, noWord: reason });

function approachStore(context: TestContext) {
  const { open, options, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  const run = (operation: Parameters<typeof dispatchReviewHistoryTool>[0]) => {
    const reader = openReviewHistory(options);
    try {
      const reply = dispatchReviewHistoryTool(operation, { ...reader, write: (request) => writer.writeWithReceipt(
        { callerNodeId: "caller", operationId: "operationId" in operation ? operation.operationId! : assert.fail("a read wrote") }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, unknown>;
    } finally {
      reader.close();
    }
  };
  let operations = 0;
  const record = (check: object, operationId = `approach-${operations += 1}`) => run({ name: "approach_record", operationId,
    arguments: { tickets: ["CAI-1"], runId: "approach-run", round: "R2", complete: true, endedAt: timestamp, seats: [word("codex")], ...check } });
  const stored = (...tickets: string[]) => sourceSnapshotSchemas.reviews.parse(
    run({ name: "host_reviews", arguments: { pullRequests: [], tickets } })).tickets.map(({ check }) => check);
  const checks = (...tickets: string[]) => stored(...tickets).map(check => check && [check.runId, check.result, check.approved, check.asked]);
  return { sql, record, checks, stored };
}

void test("an approach check is approved only when every asked seat approved in a complete run", (context) => {
  const { record, checks } = approachStore(context);
  assert.deepEqual(checks("CAI-1"), [null], "a store without the table answers none");
  const cases: [string, object, [string, number, number]][] = [
    ["all approve", { seats: [word("codex"), word("muse-wonder"), word("claude-fable")] }, ["approved", 3, 3]],
    ["one has requirements", { seats: [word("codex"), word("claude-fable", "APPROVE WITH REQUIREMENTS")] }, ["approved-with-requirements", 2, 2]],
    ["one asks for a revision", { seats: [word("codex"), word("claude-fable", "REVISE")] }, ["not-approved", 1, 2]],
    ["a missing seat", { seats: [word("codex"), word("muse-wonder"), noWord("claude-fable", "unavailable")] }, ["not-approved", 2, 3]],
    ["one seat run of three asked", { seats: [word("codex"), noWord("muse-wonder", "not-run"), noWord("claude-fable", "not-run")] }, ["not-approved", 1, 3]],
    ["a stopped run", { complete: false, seats: [word("codex"), word("claude-fable")] }, ["not-approved", 2, 2]],
  ];
  for (const [index, [name, check, expected]] of cases.entries()) {
    const [ticket, runId] = [`CAI-${index + 1}`, `run-${index}`];
    assert.equal(record({ ...check, tickets: [ticket], runId }).status, "recorded", name);
    assert.deepEqual(checks(ticket), [[runId, ...expected]], name);
  }
});

void test("one write stores a run for all its tickets, a repeat changes nothing, other content is an error, and the run that ended last counts", (context) => {
  const { sql, record, checks } = approachStore(context);
  const run = { tickets: ["cai-2", "CAI-1", "CAI-2"], runId: "run-1", endedAt: "2026-12-24T12:00:00+01:00" };
  const recorded = { ok: true, status: "recorded", runId: "run-1", tickets: ["CAI-1", "CAI-2"] };
  assert.deepEqual(record(run, "first"), recorded);
  assert.deepEqual(record(run, "first"), recorded, "the receipt answers");
  const rows = () => sql.prepare("SELECT * FROM review_approach_check ORDER BY ticket").all();
  const stored = rows();
  assert.deepEqual(stored.map(({ ticket, ended_at }) => [ticket, ended_at]), [["CAI-1", "2026-12-24T11:00:00.000Z"], ["CAI-2", "2026-12-24T11:00:00.000Z"]]);
  assert.equal(record(run).status, "already_recorded");
  for (const other of [{ endedAt: "2026-12-24T13:00:00Z" }, { tickets: ["CAI-1"] }, { complete: false }, { seats: [word("codex", "REJECT")] }]) {
    assert.equal(record({ ...run, ...other }).code, "RUN_CONFLICT", JSON.stringify(other));
  }
  assert.deepEqual(rows(), stored);
  // The IDs sort the other way round, so only the end time can pick the last run.
  record({ runId: "run-2", endedAt: "2026-12-24T10:59:59Z" });
  assert.deepEqual(checks("CAI-1", "CAI-3"), [["run-1", "approved", 1, 1], null]);
});

void test("an approach check keeps each seat's number of requirements, and says when a stored seat has none", (context) => {
  const { record, stored } = approachStore(context);
  const withRequirements = (seatId: string, requirements?: unknown) => ({ ...word(seatId, "APPROVE WITH REQUIREMENTS"), requirements });
  assert.equal(record({ seats: [withRequirements("codex", 3), withRequirements("muse-wonder", "not-numbered"), withRequirements("claude-fable"), word("qwen3.8")] }).status, "recorded");
  assert.deepEqual(stored("CAI-1").map(check => check?.requirements), [[{ seatId: "codex", count: 3 },
    { seatId: "muse-wonder", count: "not-numbered" }, { seatId: "claude-fable", count: "not-recorded" }]]);
  for (const seat of [{ ...word("codex"), requirements: 1 }, { ...word("codex", "REVISE"), requirements: 1 }, { ...noWord("codex", "not-run"), requirements: 1 },
    withRequirements("codex", 0), withRequirements("codex", 1.5), withRequirements("codex", "not-recorded")]) {
    assert.equal(record({ runId: "refused", seats: [seat] }).code, "BAD_INPUT", JSON.stringify(seat));
  }
});

void test("an approach record outside round two, with text or with a wrong ticket key stores nothing", (context) => {
  const { sql, record } = approachStore(context);
  for (const [check, message] of [
    [{ round: "R1" }, /R1 no seat has read the others' findings/u], [{ round: "R3" }, /R3 chooses between options/u],
    [{ tickets: ["CAI 1"] }, /ticket key such as ABC-12/u], [{ tickets: [] }, /ticket key such as ABC-12/u],
    [{ seats: [{ ...word("codex", "APPROVE WITH REQUIREMENTS"), requirements: "text" }] }, /Invalid/u], [{ seats: [word("codex", "REVISE the plan")] }, /Invalid/u],
    [{ seats: [word("codex"), word("codex")] }, /each asked seat once/u],
  ] as const) {
    const refused = record(check);
    assert.equal(refused.code, "BAD_INPUT", JSON.stringify(check));
    assert.match(String(refused.message), message);
  }
  assert.equal(sql.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'review_approach_check'").get(), undefined);
});

const panelSeat = (seatId: string, text: string, more: object = {}) => ({ seatId, askedModel: "model", cannotRunHere: false, votes: true,
  status: "reviewed", text, startedAt: timestamp, durationMs: 5, ...more });
const panelRun = (more: object = {}) => ({ version: 1, runId: "panel-run-1", repository: "owner/repo", commit: "a".repeat(40), tree: "b".repeat(40),
  targetBranch: "main", targetCommit: "c".repeat(40), mergeBase: "c".repeat(40), changedFiles: ["a.ts"], filesNotInPatch: [],
  cleanBefore: true, cleanAfter: true, complete: true, stopCode: null, brief: { text: "Review it", bytes: 9, sha256: "d".repeat(64) },
  seats: [panelSeat("codex", "Looks wrong.\nVERDICT: HOLD", { verdict: "SHIP" })], ...more });

void test("the day's report counts each run that started without knowing once, by reason, and runs with no answer apart", (context) => {
  const { options, open, read } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  const answer = (state: string, reason?: string) => ({ pullRequestAgent: { commit: "a".repeat(40), askedAt: timestamp, state, ...reason && { reason } } });
  const runs = [answer("not-known", "host away"), answer("not-known", "host away"), answer("not-open", "no open pull request"), answer("worker"), {}];
  runs.forEach((more, index) => {
    const reader = openReviewHistory(options);
    try {
      for (const node of index === 0 ? ["one", "two"] : ["one"]) {
        dispatchReviewHistoryTool({ name: "review_run_record", arguments: panelRun({ runId: `run-${index}`, ...more }), operationId: "op" },
          { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: node, operationId: `${node}-${index}` }, request) });
      }
    } finally { reader.close(); }
  });
  const reader = read();
  const { day } = reader.queryReport(easternDay(Date.now()), new Date().toISOString());
  assert.deepEqual(day.unknownWorker, { reasons: [{ reason: "host away", runs: 3 }, { reason: "no open pull request", runs: 1 }], noAnswer: 1 });
});

void test("a stored panel run takes its verdict from the text, is never replaced, and is kept apart for each machine", (context) => {
  const { options, open, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  const run = (node: string, name: "review_run_record" | "review_run_read", input: object) => {
    const reader = openReviewHistory(options);
    try {
      const reply = dispatchReviewHistoryTool({ name, arguments: input, ...(name === "review_run_record" && { operationId: "op" }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: node, operationId: "op" }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never>;
    } finally {
      reader.close();
    }
  };
  const at = { repository: "owner/repo", commit: "a".repeat(40) };
  const before = run("one", "review_run_read", at);
  assert.deepEqual([before.runs, (before.count as unknown as { result: string }).result], [[], "not-recorded"], "a read before the first write");
  assert.equal(run("one", "review_run_record", panelRun()).status, "recorded");
  assert.equal(run("one", "review_run_record", panelRun()).status, "already_recorded");
  for (const other of [{ cleanAfter: false }, { brief: { text: "Other", bytes: 9, sha256: "d".repeat(64) } }]) {
    assert.equal(run("one", "review_run_record", panelRun(other)).code, "RUN_CONFLICT", JSON.stringify(other));
  }
  assert.equal(run("two", "review_run_record", panelRun({ cleanAfter: false,
    seats: [panelSeat("codex", "Looks wrong.\nVERDICT: HOLD", { askedEffort: "xhigh" }),
      panelSeat("qwen3.8-gw", "VERDICT: SHIP", { askedEffort: "default" })] })).status, "recorded", "another machine's run of the same ID");
  const listed = run("one", "review_run_read", at).runs as unknown as { machine: string; cleanAfter: boolean; seats: Record<string, unknown>[] }[];
  assert.deepEqual(listed.map(entry => [entry.machine, entry.cleanAfter, entry.seats[0]!.verdict, "text" in entry.seats[0]!, entry.seats[0]!.askedEffort]),
    [["one", true, "HOLD", false, "not recorded"], ["two", false, "HOLD", false, "xhigh"]]);
  assert.equal((run("one", "review_run_read", { repository: "Owner/Repo", commit: "A".repeat(40) }).runs as unknown as unknown[]).length, 2, "capitals in the question");
  const one = run("one", "review_run_read", { machine: "one", runId: "panel-run-1" }).run as unknown as { brief: { text: string }; seats: { text: string; askedEffort: string }[] };
  assert.deepEqual([one.brief.text, one.seats[0]!.text, one.seats[0]!.askedEffort], ["Review it", "Looks wrong.\nVERDICT: HOLD", "not recorded"]);
  const two = run("one", "review_run_read", { machine: "two", runId: "panel-run-1" }).run as unknown as typeof one;
  assert.deepEqual(two.seats.map(seat => seat.askedEffort), ["xhigh", "default"]);
  assert.deepEqual(listed[1]!.seats.map(seat => seat.askedEffort), ["xhigh", "default"]);
  // A later release may keep one more field for each reviewer in the same table.
  sql.exec("UPDATE review_panel_run SET body_json = json_set(body_json, '$.seats[0].setUp', 'yes')");
  const later = run("one", "review_run_read", { machine: "one", runId: "panel-run-1" }).run as unknown as { seats: { setUp?: string }[] };
  assert.equal(later.seats[0]!.setUp, "yes");
  assert.equal((run("one", "review_run_read", at).runs as unknown as { seats: { setUp?: string }[] }[])[0]!.seats[0]!.setUp, "yes");
});

type Seats = readonly (readonly [seatId: string, verdict: "SHIP" | "HOLD" | null, more?: object])[];
const countRun = (runId: string, seats: Seats, more: Partial<CountRun> = {}): CountRun => ({ machine: "one", runId, commit: "a".repeat(40),
  targetBranch: "main", mergeBase: "c".repeat(40), receivedAt: "2026-12-28T12:00:00.000Z", changedFiles: ["src/a.ts"], filesNotInPatch: [],
  cleanBefore: true, cleanAfter: true, ...more,
  seats: seats.map(([seatId, verdict, extra]) => ({ seatId, askedModel: `${seatId}-model`, votes: true, verdict,
    status: verdict === null ? "unavailable" : "reviewed", ...extra })) });
const judged = (runs: CountRun[], more: Partial<CountRound> = {}): CountRound =>
  ({ runs: runs.map(({ machine, runId }) => ({ machine, runId })), declinedHolds: [], findings: [], ...more });
const counted = (runs: CountRun[], more: Partial<CountInput> = {}) =>
  countReview({ runs, others: [], rounds: [judged(runs)], setUp: [reported("2026-12-28T00:00:00.000Z", "sonnet")], required: [],
    at: "2026-12-28T12:00:00.000Z", ...more });
const reported = (at: string, ...seatIds: string[]) =>
  ({ machine: "one", at, receivedAt: at, reviewers: seatIds.map((seatId) => ({ seatId, state: "set-up" as const })) });
const sol = "codex-gpt-6.2-sol", glm = "glm-gw";
const heliumNames = ["gemini-helium", "gemini-helium-minimal", "gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh"];

void test("the built-in round counts the same with an enabled-only setup report", () => {
  const seats = fallbackReviewRoster.filter(row => row.selection === "default" || row.selection === "alone");
  const at = "2026-12-28T00:00:00.000Z";
  const current = seats.filter(row => row.selection === "default");
  const run = countRun("built-in", current.map(({ seat }) => [seat.id, "SHIP", { askedModel: seat.model }]));
  const enabled = reported(at, ...seats.map(({ seat }) => seat.id));
  const legacy = { ...enabled, reviewers: [...enabled.reviewers, { seatId: "gemini-4-neon", state: "not-set-up" as const }] };
  const before = counted([run], { setUp: [legacy] });
  assert.deepEqual([before.result, before.size, before.counted], ["passed", "full", { ship: 8, hold: 0 }]);
  assert.deepEqual(counted([run], { setUp: [{ ...enabled, enabledOnly: true }] }), before);
});

void test("a quick round keeps the full setup quorum for later reviews", () => {
  const earlier = reported("2026-12-28T00:00:00.000Z", sol, "sonnet", glm);
  const latest = { ...reported("2026-12-28T01:00:00.000Z", sol, "sonnet", glm), enabledOnly: true as const };
  const quick = countRun("quick", [[sol, "SHIP"], ["sonnet", "SHIP"]]);
  const full = countRun("full", [[sol, "SHIP"], ["sonnet", "SHIP"], [glm, "SHIP"]]);
  assert.equal(counted([quick], { setUp: [earlier, latest] }).size, "quick");
  const later = counted([quick, full], { setUp: [earlier, latest] });
  assert.deepEqual([later.size, later.result], ["full", "passed"]);
  assert.deepEqual(later, counted([quick, full], { setUp: [earlier] }));
});

void test("a family of two models supplies one vote and declines stay with their own HOLD", context => {
  const first = "review.gateway.high.glm-5.3", second = "review.gateway.high.glm-5.4";
  const pair = countRun("pair", [[first, "SHIP"], [second, "SHIP"]]);
  const countedPair = counted([pair], { setUp: [reported("2026-12-28T00:00:00.000Z", first, second)] });
  assert.deepEqual([countedPair.result, countedPair.size, countedPair.counted], ["no-result", "neither", { ship: 1, hold: 0 }]);

  const { call, read } = storeCalls(context);
  const timed = { durationSource: "measured", timedOut: false };
  const seats = [panelSeat(first, "VERDICT: HOLD", { ...timed, askedModel: "glm-5.3" }),
    panelSeat(second, "VERDICT: HOLD", { ...timed, askedModel: "glm-5.4" }),
    panelSeat("sonnet", "VERDICT: SHIP", { ...timed, askedModel: "claude-sonnet-5-6" })];
  assert.equal(call("review_run_record", panelRun({ seats })).status, "recorded");
  const decided = (reviewer: string) => call("review_findings_record", { runId: "panel-run-1", findings: [],
    declinedHolds: [{ reviewer, reason: "fixture decline" }] }) as Recorded;
  assert.equal(decided("glm").status, undefined);
  assert.equal(decided("review.gateway.high.glm-5.3-onprem").status, undefined);
  const one = decided(first);
  assert.equal(one.status, "recorded");
  assert.deepEqual([one.count?.result, one.count?.counted, one.count?.openHolds.map(hold => hold.reviewer)],
    ["held", { ship: 1, hold: 1 }, [second]]);
  const markdown = read().readAidbReviewDocument(one.roundKey!)?.markdown ?? "";
  assert.match(markdown, /glm-5\.3 \| zhipu \| .* \| HOLD \| declined \| fixture decline/u);
  assert.match(markdown, /glm-5\.4 \| zhipu \| .* \| HOLD \| HOLD \|/u);
});

void test("a decline for another GLM model cannot clear the only GLM HOLD", context => {
  const { call } = storeCalls(context);
  const runId = "panel-run-1";
  const seats = [panelSeat("glm-gw", "VERDICT: HOLD", { askedModel: "glm-5.4" })];
  assert.equal(call("review_run_record", panelRun({ runId, seats })).status, "recorded");
  const decide = (reviewer: string) => call("review_findings_record", { runId, findings: [],
    declinedHolds: [{ reviewer, reason: "fixture decline" }] });
  const refused = decide("review.gateway.high.glm-5.3");
  assert.equal(refused.code, "BAD_INPUT");
  assert.ok(refused.message);
  assert.match(refused.message, /review\.gateway\.high\.glm-5\.3.*a HOLD/u);
  assert.equal(decide("review.gateway.high.glm-5.4").status, "recorded");
});

void test("legacy full coverage excludes new models from opt-in companies", () => {
  const seats = [countRun("legacy", [[sol, "SHIP"], ["sonnet", "SHIP"], ["review.muse.max.muse-future", "SHIP"]])];
  const legacy = counted(seats, { setUp: [] });
  assert.deepEqual([legacy.size, legacy.counted], ["quick", { ship: 3, hold: 0 }]);
  const setup = { ...reported("2026-12-28T00:00:00.000Z", ...seats[0]!.seats.map(({ seatId }) => seatId)), enabledOnly: true as const };
  assert.equal(counted(seats, { setUp: [setup] }).size, "full");
});

void test("Terra counts toward Full when Codex is alone and is optional when Claude is set up", () => {
  const terra = "codex-gpt-6.1-terra";
  const at = "2026-12-28T00:00:00.000Z";
  const mixed = counted([countRun("mixed", [[sol, "SHIP"], ["sonnet", "SHIP"], [terra, "SHIP", { votes: false }]])],
    { setUp: [reported(at, sol, terra, "sonnet", "opus")] });
  const solo = counted([countRun("solo", [[sol, "SHIP"], [terra, "SHIP"]])], { setUp: [reported(at, sol, terra)] });
  assert.deepEqual([mixed.size, solo.size], ["full", "full"]);
});

void test("a Codex-only panel cannot meet Quick when Claude is set up on another host", () => {
  const at = "2026-12-28T00:00:00.000Z", terra = "codex-gpt-6.1-terra";
  const count = counted([countRun("solo", [[sol, "SHIP"], [terra, "SHIP"]])],
    { setUp: [reported(at, sol, terra), { ...reported(at, "sonnet"), machine: "other" }] });
  assert.deepEqual([count.result, count.size], ["no-result", "neither"]);
});

void test("review size uses the contributing hosts and requires every eligible voter on smaller panels", () => {
  const at = "2026-12-28T00:00:00.000Z";
  const four = [sol, glm, "sonnet", "neon-agy"];
  const check = (ids: string[], setup = four, others: CountInput["setUp"] = []) => counted([
    countRun("size", ids.map((id) => [id, "SHIP"])),
  ], { setUp: [reported(at, ...setup), ...others] });
  const otherHost = { ...reported(at, glm), machine: "other" };
  assert.equal(check(four).size, "full");
  const down = check([sol, "sonnet"], [sol, "sonnet", "neon-agy"]);
  assert.equal(down.size, "quick");
  assert.ok(down.fullMissing?.some((reason) => reason.includes("src/a.ts") && reason.includes("three eligible companies")));
  assert.equal(check([sol], [sol]).size, "neither");
  assert.equal(check([sol, "codex-gpt-6.1-terra"], [sol, "codex-gpt-6.1-terra"]).size, "full");
  assert.equal(check([sol, "sonnet", "musewonder-1.0"], [sol, "sonnet", glm]).size, "quick");
  assert.equal(counted([countRun("default", [[sol, "SHIP"], ["sonnet", "SHIP"], [glm, "SHIP"]])], { setUp: [] }).size, "full");
  assert.equal(check([sol, "codex-gpt-6.1-terra"], [], [otherHost]).size, "neither");
  const held = counted([countRun("hold", [[sol, "SHIP"], ["sonnet", "HOLD"]])], {
    setUp: [reported(at, sol, "sonnet", glm)],
  });
  assert.deepEqual([held.result, held.size], ["held", "quick"]);
});

void test("a commit's result is counted from its stored verdicts by companies, models, declines and recorded findings", () => {
  const both = countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]]);
  const split = [countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]], { changedFiles: ["src/a.ts", "src/b.ts"], filesNotInPatch: ["src/b.ts"] }),
    countRun("r2", [[glm, "SHIP"], ["qwen3.8-gw", "SHIP"]], { changedFiles: ["src/a.ts", "src/b.ts"], filesNotInPatch: ["src/a.ts"] })];
  const heldSplit = [split[0]!, countRun("r2", [[glm, "HOLD"], ["qwen3.8-gw", "SHIP"]], { changedFiles: ["src/a.ts", "src/b.ts"], filesNotInPatch: ["src/a.ts"] })];
  const elsewhere = (seats: Seats) => countRun("r9", seats, { mergeBase: "d".repeat(40) });
  const beside = (other: CountRun, more: Partial<CountRound> = {}) => counted([both], { others: [other], rounds: [judged([both, other], more)] });
  const cases: [name: string, count: ReturnType<typeof countReview>, result: string][] = [
    ["a HOLD against another merge base stays", beside(elsewhere([[sol, "HOLD"]])), "held"],
    ["HOLDs that read nothing here count against every file", beside(elsewhere([[glm, "HOLD"], ["qwen3.8-gw", "HOLD"]])), "held"],
    ["a run of another merge base nobody judged", counted([both], { others: [elsewhere([[glm, "SHIP"]])] }), "findings-not-recorded"],
    ["a critical finding of another merge base", beside(elsewhere([[glm, "SHIP"]]), { findings: [{ severity: "high", critical: true }] }), "held"],
    ["a critical finding in a round that names no run",
      counted([both], { rounds: [judged([both]), judged([], { findings: [{ severity: "high", critical: true }] })] }), "held"],
    ["a round that names no run and has no findings",
      counted([both], { rounds: [judged([both]), judged([], { findings: null })] }), "findings-not-recorded"],
    ["HOLDs of reviewers who read only a file that needs none", counted([
      countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]], { changedFiles: ["src/a.ts", "README.md"] }),
      countRun("r2", [[glm, "HOLD"], ["qwen3.8-gw", "HOLD"]], { changedFiles: ["src/a.ts", "README.md"], filesNotInPatch: ["src/a.ts"] })]), "held"],
    ["nobody said what is set up", counted([both], { setUp: [] }), "passed"],
    ["a reviewer the list does not know", counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"], ["new-model", "HOLD"]])]), "no-result"],
    ["three HOLDs", counted([countRun("r1", [[sol, "HOLD"], ["sonnet", "HOLD"], [glm, "HOLD"]])]), "held"],
    ["two verdicts from one model", counted([countRun("r1", [["codex", "SHIP", { askedModel: "same" }], ["sonnet", "SHIP", { askedModel: "same-high" }]])]), "no-result"],
    ["one company is set up", counted([countRun("r1", [["sonnet", "SHIP"], ["claude-opus", "SHIP"]])]), "passed"],
    ["two companies set up, one answers", counted([countRun("r1", [["sonnet", "SHIP"], ["claude-opus", "SHIP"]])],
      { setUp: [reported("2026-12-28T00:00:00.000Z", "sonnet", sol)] }), "no-result"],
    ["a required company is missing", counted([both], { required: ["google"] }), "no-result"],
    ["Helium variants and the legacy seat cast one Google vote", counted([countRun("r1", [
      ["sonnet", "HOLD"], ["hydrogen-agy", "SHIP", { askedModel: "gemini-helium", observedModel: "gemini-helium-medium" }],
      ...heliumNames.map(model => [model, "SHIP", { askedModel: model }] as const),
    ])], { required: ["google"] }), "held"],
    ["conventions fills no need", counted([countRun("r1", [["sonnet", "SHIP"], ["conventions", "SHIP"]])]), "no-result"],
    ["conventions breaks a tie", counted([countRun("r1", [[sol, "HOLD"], ["sonnet", "SHIP"], ["conventions", "SHIP"]])]), "passed"],
    ["a later SHIP leaves the HOLD", counted([countRun("r1", [[sol, "HOLD"], ["sonnet", "SHIP"]]), countRun("r2", [[sol, "SHIP"]])]), "held"],
    ["two runs together read every file", counted(split), "passed"],
    ["the second part is held", counted(heldSplit), "held"],
    ["a second run nobody judged", counted([both, countRun("r2", [[glm, "SHIP"]])], { rounds: [judged([both])] }), "findings-not-recorded"],
    ["a second run whose reviews count for nothing still needs a round",
      counted([both, countRun("r2", [[glm, "HOLD"]], { cleanAfter: false })], { rounds: [judged([both])] }), "findings-not-recorded"],
    ["a run without a review", counted([both, countRun("r2", [[glm, null]])], { rounds: [judged([both])] }), "passed"],
    ["a round without findings", counted([both], { rounds: [judged([both], { findings: null })] }), "findings-not-recorded"],
    ["a critical finding", counted([both], { rounds: [judged([both], { findings: [{ severity: "high", critical: true }] })] }), "held"],
    ["a finding declared wrong", counted([both], { rounds: [judged([both], { findings: [{ severity: "high", critical: true, assessment: "false_positive" }] })] }), "passed"],
    ["a dirty folder loses its readers", counted([countRun("r1", [[sol, "SHIP"], [glm, "SHIP"]], { cleanAfter: false })]), "no-result"],
    ["only harmless and generated files", counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]], { changedFiles: ["README.md", "pnpm-lock.yaml"] })]), "passed"],
    ["no stored run", counted([]), "not-recorded"],
  ];
  for (const [name, count, result] of cases) assert.equal(count.result, result, `${name}: ${count.missing.join("; ")}`);
  const named = (name: string) => cases.find((entry) => entry[0] === name)![1].missing;
  assert.ok(named("a critical finding").includes("a critical finding is open"));
  assert.ok(named("a reviewer the list does not know").includes("new-model answered and is not on the reviewer list"));

  for (const { id } of reviewPanelRoster) {
    assert.ok(sameReviewer(id, id), `${id} is not on the reviewer list`);
    const held = [countRun("r1", [[id, "HOLD"]])];
    const [open] = counted(held).openHolds;
    const declinedByName = counted(held, { rounds: [judged(held, { declinedHolds: [{ machine: "one", runId: "r1", reviewer: open!.reviewer, reason: "no" }] })] });
    assert.deepEqual([declinedByName.openHolds, sameReviewer(id, open!.reviewer)], [[], true], `${id}: ${open!.reviewer}`);
  }
  const heliumHold = [countRun("r1", [["hydrogen-agy", "HOLD", { observedModel: "gemini-helium-medium" }]])];
  const [openHeliumHold] = counted(heliumHold).openHolds;
  assert.ok(openHeliumHold && sameReviewer("hydrogen-agy", openHeliumHold.reviewer));
  assert.deepEqual(counted(heliumHold, { rounds: [judged(heliumHold, {
    declinedHolds: [{ ...openHeliumHold, reason: "declined by the reported name" }],
  })] }).openHolds, []);

  const declined = counted([countRun("r1", [[sol, "HOLD"], ["sonnet", "HOLD"], ["conventions", "SHIP"]])], { rounds: [judged(
    [countRun("r1", [])], { declinedHolds: [{ machine: "one", runId: "r1", reviewer: sol, reason: "not reachable" }] })] });
  assert.deepEqual([declined.result, declined.own, declined.counted], ["held", { ship: 1, hold: 2 }, { ship: 1, hold: 1 }]);
  assert.deepEqual(declined.reviewers.find((entry) => entry.reviewer === "codex")?.reasons, ["not reachable"]);
  assert.deepEqual(declined.openHolds, [{ machine: "one", runId: "r1", reviewer: "sonnet" }]);
  assert.deepEqual(counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]], { changedFiles: ["fixtures/rows.json"] })]).files,
    [{ path: "fixtures/rows.json", readers: ["codex", "sonnet"] }]);
  assert.deepEqual(counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]], { changedFiles: ["README.md", "pnpm-lock.yaml"] })]).files, []);
  const asked = (setUp: CountInput["setUp"]) => counted([countRun("r1", [["sonnet", "SHIP"], ["claude-opus", "SHIP"]])], { setUp }).result;
  const before = reported("2026-12-28T00:00:00.000Z", "sonnet");
  assert.equal(asked([before, reported("2026-12-28T13:00:00.000Z", sol)]), "passed", "a later login changes nothing");
  assert.equal(asked([before, reported("2026-11-01T00:00:00.000Z", sol)]), "passed", "a report older than 30 days");
  assert.ok(cases.find(([name]) => name === "nobody said what is set up")?.[1].fullMissing?.includes("a report of what is set up from the 30 days before"));
  const unknown = { ...reported("2026-12-28T11:00:00.000Z"), reviewers: [{ seatId: sol, state: "unknown" as const }] };
  assert.equal(asked([reported("2026-12-28T00:00:00.000Z", sol), unknown]), "no-result", "an unknown answer wipes nothing");
  assert.equal(asked([reported("2026-12-28T00:00:00.000Z", "sonnet"),
    { ...reported("2026-12-28T00:00:00.000Z", sol), machine: "two" }, { ...unknown, machine: "two" }]), "no-result", "an unknown answer wipes nothing");
  assert.equal(asked([reported("2026-12-28T00:00:00.000Z", "sonnet"), { ...unknown, machine: "two" }]), "passed", "an old unknown report adds no answer");
  assert.equal(asked([reported("2026-12-28T00:00:00.000Z", "sonnet"), { ...unknown, machine: "two", enabledOnly: true }]), "no-result", "a new unknown computer cannot lower the quorum");
  assert.equal(asked([reported("2026-12-28T00:00:00.000Z", "sonnet"),
    { ...reported("2026-12-28T00:00:00.000Z", sol), machine: "two" },
    { ...unknown, machine: "two", reviewers: [...unknown.reviewers, { seatId: "conventions", state: "set-up" }] }]),
  "no-result", "a conventions answer says nothing about voting reviewers");
});

void test("countReview counts Muse Ember as a Meta reviewer distinct from Wonder", () => {
  const emberOnly = counted([countRun("r1", [["muse-ember-1.1", "SHIP"], ["sonnet", "SHIP"]])]);
  assert.equal(emberOnly.version, 9);
  assert.equal(emberOnly.result, "passed", emberOnly.missing.join("; "));
  assert.deepEqual(emberOnly.reviewers.map(({ reviewer, company }) => [reviewer, company]), [
    ["muse-ember", "meta"], ["sonnet", "anthropic"],
  ]);
  const bothMuse = counted([countRun("r1", [["musewonder-1.0", "SHIP"], ["muse-ember-1.1", "SHIP"], ["sonnet", "SHIP"]])]);
  assert.equal(bothMuse.version, 9);
  assert.equal(bothMuse.result, "passed", bothMuse.missing.join("; "));
  assert.deepEqual([bothMuse.own, bothMuse.counted], [{ ship: 3, hold: 0 }, { ship: 3, hold: 0 }]);
  assert.deepEqual(bothMuse.reviewers.map(({ reviewer, company }) => [reviewer, company]), [
    ["muse", "meta"], ["muse-ember", "meta"], ["sonnet", "anthropic"],
  ]);
  assert.equal(sameReviewer("musewonder-1.0", "muse-ember-1.1"), false);
});

void test("opt-in Muse setup reports do not raise the two-company bar for later default panels", () => {
  const withOptInMuse = [{
    machine: "one", at: "2026-12-28T00:00:00.000Z", receivedAt: "2026-12-28T00:00:00.000Z",
    reviewers: [
      { seatId: sol, state: "set-up" as const },
      { seatId: "muse-ember-1.1", state: "set-up" as const },
      { seatId: "musewonder-1.0", state: "set-up" as const },
    ],
  }];
  assert.equal(companiesNowOf(withOptInMuse).state, "one");
  const codexOnly = counted([countRun("r1", [[sol, "SHIP"], ["codex-gpt-6.1-terra", "SHIP"]])], { setUp: withOptInMuse });
  assert.equal(codexOnly.result, "passed", codexOnly.missing.join("; "));
  assert.equal(codexOnly.oneCompany, true);
});

void test("derived IDs from opt-in companies count as set up only in an enabled setup report", () => {
  const setup = {
    machine: "one", at: timestamp, receivedAt: timestamp,
    reviewers: ["review.muse.max.muse-wonder-2.0", "review.gateway.high.ember-2", "review.gateway.high.minimax-m4"].map(seatId =>
      ({ seatId, state: "set-up" as const })),
  };
  for (const reviewer of setup.reviewers) {
    const withCodex = { ...setup, reviewers: [{ seatId: sol, state: "set-up" as const }, reviewer] };
    assert.equal(companiesNowOf([withCodex]).state, "one", reviewer.seatId);
    assert.equal(companiesNowOf([withCodex, { ...setup, machine: "two", reviewers: [reviewer] }]).state, "unknown", reviewer.seatId);
    assert.equal(companiesNowOf([{ ...withCodex, enabledOnly: true }]).state, "several", reviewer.seatId);
  }
});

void test("a stored decline still applies when the derived seat becomes pinned", (context) => {
  const { sql, call } = storeCalls(context);
  const commit = "a".repeat(40);
  const seatId = "review.claude.high.claude-sonnet-5-6";
  const run = { machine: "one", runId: "panel-run-1" };
  assert.equal(call("review_run_record", panelRun({ seats: [panelSeat(seatId, "VERDICT: HOLD", { askedModel: "claude-sonnet-5-6" })] })).status, "recorded");
  assert.equal(call("review_record", { correlationId: "before-pin", repo: "owner/repo", targetRef: commit, changedFiles: ["a.ts"],
    findings: [], census: [{ seatId, inspected: [], outcome: { status: "reviewed", text: "VERDICT: HOLD", usage: null } }] }).status, "recorded");
  // Read the previously accepted decline without revalidating it against the current pin table.
  sql.prepare("UPDATE review_round SET payload_json = json_set(payload_json, '$.runs', json(?), '$.declinedHolds', json(?))")
    .run(JSON.stringify([run]), JSON.stringify([{ ...run, reviewer: "sonnet", reason: "already handled", recordedBy: "two" }]));
  const count = call("review_run_read", { repository: "owner/repo", commit }).count as unknown as ReturnType<typeof countReview>;
  assert.equal(count.reviewers.find(reviewer => reviewer.reviewer === "sonnet")?.effective, "declined");
  assert.deepEqual(count.openHolds, []);
});

void test("historical minimax-m3.1-flash-gw verdicts still count while its setup reports stay opt-in", () => {
  const historical = counted([countRun("r1", [["minimax-m3.1-flash-gw", "SHIP"], ["sonnet", "SHIP"]])]);
  assert.equal(historical.version, 9);
  assert.equal(historical.result, "passed", historical.missing.join("; "));
  assert.deepEqual([historical.own, historical.counted], [{ ship: 2, hold: 0 }, { ship: 2, hold: 0 }]);
  assert.deepEqual(historical.reviewers.map(({ reviewer, company }) => [reviewer, company]), [
    ["minimax", "minimax"], ["sonnet", "anthropic"],
  ]);
  const withOptInMinimax = [{
    machine: "one", at: "2026-12-28T00:00:00.000Z", receivedAt: "2026-12-28T00:00:00.000Z",
    reviewers: [
      { seatId: sol, state: "set-up" as const },
      { seatId: "minimax-m3.1-flash-gw", state: "set-up" as const },
    ],
  }];
  assert.equal(companiesNowOf(withOptInMinimax).state, "one");
  const codexOnly = counted([countRun("r1", [[sol, "SHIP"], ["codex-gpt-6.1-terra", "SHIP"]])], { setUp: withOptInMinimax });
  assert.equal(codexOnly.result, "passed", codexOnly.missing.join("; "));
  assert.equal(codexOnly.oneCompany, true);
});

/** A store with receipts, and one call of its tools by a computer. */
function storeCalls(context: TestContext) {
  const { options, open, read, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: "review_record" | "review_run_record" | "review_run_read" | "review_findings_record" | "review_set_up_record" | "host_reviews" | "host_merge_reviews", sent: object, node = "one",
    operationId = `op-${operation += 1}`) => {
    const reader = openReviewHistory(options);
    try {
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name !== "review_run_read" && name !== "host_reviews" && name !== "host_merge_reviews" && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: node, operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never>;
    } finally {
      reader.close();
    }
  };
  return { sql, writer, call, read };
}

void test("read-only readiness replay keeps the round that was active at merge time", (context) => {
  const { sql, writer, call } = storeCalls(context);
  const repository = "owner/repo", number = 7, head = "a".repeat(40), mergeBase = "c".repeat(40);
  const mergedAt = "2028-01-02T00:00:00.000Z";
  const before = "2028-01-01T00:00:00.000Z";
  const after = "2028-01-03T00:00:00.000Z";
  const seats = [sol, "sonnet", glm].map((seatId) => panelSeat(seatId, "VERDICT: SHIP", { askedModel: seatId, startedAt: before }));
  assert.equal(call("review_run_record", panelRun({ seats, pullRequest: { repository, number } })).status, "recorded");
  const round = { correlationId: "history", repo: repository, pr: number, targetRef: head, changedFiles: ["a.ts"], findings: [],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null }, inspected: [] }],
    runs: [{ machine: "one", runId: "panel-run-1" }] };
  const first = call("review_record", round);
  assert.equal(first.status, "recorded");
  const roundKey: unknown = first.roundKey;
  assert.ok(typeof roundKey === "string");
  const later = call("review_record", { ...round, supersedesRoundKey: roundKey, targetRef: `later@${head}`,
    findings: [{ id: "late", summary: "A later finding", severity: "high", locations: ["a.ts:1"], foundBy: "sonnet",
      corroboratedBy: [], critical: true, assessment: "accepted", touches: ["concurrency"] }] });
  assert.equal(later.status, "recorded", JSON.stringify(later));
  sql.prepare("UPDATE review_round SET recorded_at = CASE WHEN round_key = ? THEN ? ELSE ? END").run(roundKey, before, after);
  assert.equal(call("review_run_record", panelRun({ runId: "unadjudicated", commit: "d".repeat(40), seats,
    pullRequest: { repository, number: 9 } })).status, "recorded");
  sql.prepare("UPDATE review_panel_run SET received_at = ?").run(before);
  writer.recordRiskAnswer({ repository, commit: head, pr: number, base: "main", mergeBase,
    scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version, cutOff: before, answeredAt: "2027-12-31T00:00:00.000Z",
    askedBy: "recording", level: "none", answer: { reasons: ["harmless-text"], causes: [] } });
  const scoped = { repository, commit: head, pr: number, base: "main", mergeBase,
    scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version, cutOff: before, answeredAt: before,
    askedBy: "recording" as const, level: "quick" as const, answer: { reasons: ["ordinary"], causes: [] },
    scope: { pr: number, targetBranch: "main", mergeBase } };
  writer.recordRiskAnswer(scoped);
  const textHead = "e".repeat(40);
  writer.recordRiskAnswer({ repository, commit: textHead, pr: 8, base: "", mergeBase,
    scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version, cutOff: before, answeredAt: before,
    askedBy: "recording", level: "none", answer: { reasons: ["harmless-text"], causes: [] } });
  writer.recordRiskAnswer({ ...scoped, commit: textHead, pr: 8, scope: { ...scoped.scope, pr: 8 },
    level: "full", answer: { reasons: ["ordinary"], causes: [], fromHead: true } });
  const copy = new DatabaseSync(sql.location()!, { readOnly: true });
  try {
    const [atMerge, afterMerge, text, noData, beforeScoped, unadjudicated] = replayReadiness(copy, [
      { repository, number, head, mergeBase, targetBranch: "main", mergedAt },
      { repository, number, head, mergeBase, targetBranch: "main", mergedAt: "2028-01-04T00:00:00.000Z" },
      { repository, number: 8, head: textHead, mergeBase, targetBranch: "main", mergedAt },
      { repository, number, head: "f".repeat(40), mergeBase, targetBranch: "main", mergedAt },
      { repository, number, head, mergeBase, targetBranch: "main", mergedAt: "2027-12-31T12:00:00.000Z" },
      { repository, number: 9, head: "d".repeat(40), mergeBase, targetBranch: "main", mergedAt },
    ]);
    assert.deepEqual([atMerge?.bucket, atMerge?.achieved, atMerge?.usableCount], ["oversized", "full", 3]);
    assert.deepEqual([afterMerge?.bucket, afterMerge?.achieved], ["undersized", "full"]);
    assert.deepEqual([atMerge?.required, beforeScoped?.required, text?.required], ["quick", "none", "none"]);
    assert.deepEqual([text?.bucket, noData?.bucket], ["exact", "no-data"]);
    assert.deepEqual([unadjudicated?.bucket, unadjudicated?.achieved], ["no-data", "full"]);
  } finally { copy.close(); }
});

void test("the store counts a commit's runs, keeps a round's declined HOLDs and never reads a broken store as passed", (context) => {
  const { sql, writer, call } = storeCalls(context);
  const at = { repository: "owner/repo", commit: "a".repeat(40) };
  const count = () => call("review_run_read", at).count as unknown as ReturnType<typeof countReview>;
  assert.equal(count().result, "not-recorded");
  call("review_run_record", panelRun({ seats: [panelSeat(sol, "VERDICT: HOLD"), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet" }),
    panelSeat("conventions", "VERDICT: SHIP")], setUp: [{ seatId: sol, state: "set-up" }] }));
  assert.equal(count().result, "findings-not-recorded");
  const named = { machine: "one", runId: "panel-run-1" };
  const round = { correlationId: "round-1", repo: "Owner/Repo", targetRef: "a".repeat(40), changedFiles: ["a.ts"], findings: [],
    census: [{ seatId: "sonnet", outcome: { status: "harness_error", reason: "none" }, inspected: [] }], runs: [named] };
  const hold = { ...named, reviewer: sol, reason: "not reachable" };
  for (const wrong of [{ runs: [{ ...named, runId: "other" }] }, { declinedHolds: [{ ...hold, reviewer: "sonnet" }] },
    { runs: [], declinedHolds: [hold] }]) {
    assert.equal(call("review_record", { ...round, ...wrong }).code, "BAD_INPUT", JSON.stringify(wrong));
  }
  const first = call("review_record", { ...round, declinedHolds: [hold] }, "two");
  assert.equal(first.status, "recorded", JSON.stringify(first));
  assert.equal(call("review_record", { ...round, declinedHolds: [hold] }, "three").status, "already_recorded");
  const stored = () => (sql.prepare("SELECT payload_json -> '$.declinedHolds' AS holds FROM review_round ORDER BY rowid DESC, recorded_at DESC")
    .all() as { holds: string | null }[]).map((row) => row.holds === null ? null : JSON.parse(row.holds) as { recordedBy: string }[]);
  assert.equal(stored()[0]![0]!.recordedBy, "two");
  const passed = count();
  assert.deepEqual([passed.result, passed.own, passed.counted], ["passed", { ship: 2, hold: 1 }, { ship: 2, hold: 0 }], passed.missing.join("; "));
  const correction = { ...round, runs: undefined, targetRef: `again@${"a".repeat(40)}`, supersedesRoundKey: first.roundKey };
  assert.equal(call("review_record", correction, "three").status, "recorded");
  assert.equal(count().result, "passed", "a correction that leaves them out keeps them");
  const cleared = { ...correction, targetRef: `cleared@${"a".repeat(40)}`, supersedesRoundKey: JSON.stringify([round.repo, round.correlationId, correction.targetRef]),
    runs: [], declinedHolds: [] };
  call("review_record", cleared);
  assert.equal(count().result, "findings-not-recorded", "an empty list clears them");
  // A run of another commit is never opened, so a broken one changes nothing here.
  call("review_run_record", panelRun({ runId: "elsewhere", commit: "e".repeat(40), setUp: [{ seatId: sol, state: "set-up" }] }));
  sql.exec("UPDATE review_panel_run SET body_json = 'broken' WHERE run_id = 'elsewhere'");
  assert.equal(count().result, "findings-not-recorded");
  // The run that started last chooses the group, although the host received it first.
  const startedAt = (day: string) => [panelSeat("sonnet", "VERDICT: SHIP", { startedAt: `2026-12-${day}T00:00:00.000Z` })];
  const commit = "f".repeat(40);
  call("review_run_record", panelRun({ runId: "newer", commit, mergeBase: "d".repeat(40), seats: startedAt("27") }));
  call("review_run_record", panelRun({ runId: "older", commit, seats: [{ ...startedAt("20")[0]!, text: "VERDICT: HOLD" }] }));
  const chosen = call("review_run_read", { ...at, commit }).count as unknown as ReturnType<typeof countReview>;
  // The HOLD of the other merge base stands.
  assert.deepEqual([chosen.mergeBase, chosen.openHolds.map((open) => open.runId)], ["d".repeat(40), ["older"]]);
  // A named branch still asks what is set up at the time of the commit's newest run.
  const two = "8".repeat(40);
  call("review_run_record", panelRun({ runId: "on-main", commit: two, seats: startedAt("20") }));
  call("review_run_record", panelRun({ runId: "on-release", commit: two, targetBranch: "release", seats: startedAt("27"),
    setUp: [{ seatId: "kimik3-gw", state: "set-up" }] }));
  const onMain = call("review_run_read", { ...at, commit: two, targetBranch: "main" }).count as unknown as ReturnType<typeof countReview>;
  assert.equal(onMain.oneCompany, false, onMain.missing.join("; "));
  // After a rename the runs stored under the old name still count, and a round under the new name can name them.
  const renamed = "9".repeat(40);
  call("review_run_record", panelRun({ runId: "before-rename", commit: renamed }));
  writer.changeRepositoryLink({ action: "link", githubId: 7, from: "owner/repo", to: "owner/renamed" });
  const read = () => (call("review_run_read", { repository: "owner/renamed", commit: renamed }).count as unknown as ReturnType<typeof countReview>);
  assert.deepEqual(read().openHolds.map((open) => open.runId), ["before-rename"]);
  const later = call("review_record", { ...round, repo: "owner/renamed", targetRef: renamed, correlationId: "round-2",
    runs: [{ machine: "one", runId: "before-rename" }] });
  assert.equal(later.status, "recorded", JSON.stringify(later));
  sql.exec("UPDATE review_round SET payload_json = json_set(payload_json, '$.findings', 'gone')");
  assert.equal(count().result, "not-read");
});

type Recorded = { ok?: boolean; status?: string; code?: string; message?: string; roundKey?: string; supersedesRoundKey?: string; next?: string[];
  count?: ReturnType<typeof countReview> };
type StoredPayload = Omit<ReviewRoundInput, "declinedHolds"> & { declinedHolds?: { reviewer: string; recordedBy: string }[] };

/** Stored runs, the decisions sent about them, and the rounds nothing has replaced. */
function decisionStore(context: TestContext) {
  const { sql, writer, call } = storeCalls(context);
  const timed = { durationSource: "measured", timedOut: false };
  const store = (more: object = {}, node = "one") => assert.equal(call("review_run_record", panelRun({ setUp: [{ seatId: sol, state: "set-up" }],
    seats: [panelSeat(sol, "VERDICT: HOLD", timed), panelSeat("sonnet", "VERDICT: SHIP", { ...timed, askedModel: "sonnet" }),
      panelSeat("conventions", "VERDICT: SHIP", timed)], ...more }), node).status, "recorded");
  const decide = (decisions: object, node = "one", operationId?: string) =>
    call("review_findings_record", { runId: "panel-run-1", findings: [], ...decisions }, node, operationId) as Recorded;
  const active = () => (sql.prepare(`SELECT round_key, payload_json FROM review_round round WHERE correlation_id LIKE 'run:%' AND NOT EXISTS
    (SELECT 1 FROM review_round later WHERE later.supersedes_round_key = round.round_key) ORDER BY round_key`)
    .all() as { round_key: string; payload_json: string }[]).map((row) => ({ key: row.round_key, payload: JSON.parse(row.payload_json) as StoredPayload }));
  const rounds = () => (sql.prepare("SELECT COUNT(*) AS rounds FROM review_round").get() as { rounds: number }).rounds;
  return { sql, writer, call, timed, store, decide, active, rounds };
}
const accepted = { assessment: "accepted", summary: "A wrong row", severity: "high", locations: ["a.ts:1"], foundBy: "sonnet", critical: false, touches: [] };

void test("an agent's decisions become the run's round, and each correction leaves exactly what the last file says", (context) => {
  const { store, decide, active, rounds, call } = decisionStore(context);
  store();
  const first = { findings: [accepted], declinedHolds: [{ reviewer: "codex", reason: "not reachable" }], pr: 12 };
  const cleared = { findings: [accepted, { assessment: "false_positive", summary: "No such row", severity: "low", foundBy: sol, reason: "The row exists" }] };
  const second = { findings: [{ ...accepted, critical: true, touches: ["keys"] },
    { assessment: "false_positive", summary: "No such row", severity: "low", foundBy: sol, reason: "The row exists" }] };
  const said = (decisions: object) => {
    const answer = decide(decisions);
    const [round, ...others] = active();
    assert.deepEqual([answer.status, others.length, answer.roundKey], ["recorded", 0, round!.key], JSON.stringify(answer));
    return { answer, payload: round!.payload };
  };
  const one = said(first);
  assert.deepEqual([one.answer.count!.result, one.payload.roundVerdict, one.payload.adjudicator, one.payload.version, one.payload.pr],
    ["passed", "SHIP", "one", 11, 12], one.answer.count!.missing.join("; "));
  assert.deepEqual(one.payload.declinedHolds!.map(({ reviewer, recordedBy }) => [reviewer, recordedBy]), [[sol, "one"]]);
  assert.deepEqual(one.payload.census.map(({ seatId, voteWeight, durationSource }) => [seatId, voteWeight, durationSource]),
    [[sol, 1, "measured"], ["conventions", 1, "measured"], ["sonnet", 1, "measured"]]);
  const middle = said(cleared);
  assert.deepEqual([middle.payload.pr, middle.payload.declinedHolds, middle.answer.supersedesRoundKey], [12, undefined, one.answer.roundKey]);
  const again = said(first);
  assert.deepEqual([again.answer.count!.result, again.payload.roundVerdict, again.payload.findings], ["passed", "SHIP", one.payload.findings]);
  const two = said(second);
  assert.deepEqual([two.answer.count!.result, two.payload.roundVerdict, two.payload.pr, two.payload.declinedHolds, two.answer.supersedesRoundKey],
    ["held", "HOLD", 12, undefined, again.answer.roundKey]);
  assert.match(two.answer.next!.join("\n"), /codex holds in run panel-run-1.*"reviewer":"codex".*cairn review-panel record panel-run-1 --file/u);

  // Back in the shape it was sent in, so a correction can start from it.
  const read = call("review_run_read", { machine: "one", runId: "panel-run-1" }) as unknown as { decisions: { findings: { reason?: string }[] } };
  assert.deepEqual(read.decisions.findings.flatMap(({ reason }) => reason ?? []), ["The row exists"]);
  const before = rounds();
  assert.equal(decide(read.decisions, "two").code, "RUN_NOT_STORED", "another computer has no run of this ID");
  assert.equal(decide({ ...read.decisions, machine: "one" }, "two").status, "already_recorded");
  assert.equal(rounds(), before);
});

void test("a call repeated after a lost answer writes nothing, and its count is made anew", (context) => {
  const { sql, store, decide, rounds } = decisionStore(context);
  store();
  const first = decide({ declinedHolds: [{ reviewer: sol, reason: "no" }] }, "one", "lost");
  assert.equal(first.count!.result, "passed", first.count!.missing.join("; "));
  store({ runId: "panel-run-2" }, "two");
  const before = rounds();
  const repeated = decide({ declinedHolds: [{ reviewer: sol, reason: "no" }] }, "one", "lost");
  assert.deepEqual([repeated.status, repeated.roundKey, repeated.count!.result, rounds()], ["recorded", first.roundKey, "findings-not-recorded", before]);
  assert.deepEqual(repeated.count!.unrecordedRuns, [{ machine: "two", runId: "panel-run-2" }]);
  assert.match(repeated.next!.join("\n"), /No findings are recorded for run panel-run-2: cairn review-panel record panel-run-2 --machine two --file <path>/u);
  const receipt = sql.prepare("SELECT result_json FROM review_operation_receipt WHERE operation_id = 'lost'").get() as { result_json: string };
  assert.equal("count" in (JSON.parse(receipt.result_json) as object), false);
});

void test("a run stored by an older Cairn gets a round without a time, and a partial review can have found something", (context) => {
  const { store, decide, active, timed } = decisionStore(context);
  store({ changedFiles: ["a.ts", "left.ts"], filesNotInPatch: ["left.ts"], seats: [panelSeat("sonnet", "VERDICT: SHIP"),
    panelSeat(sol, "Two of three", { status: "under_delivered" }), panelSeat("neon-agy", "", { status: "no_output", votes: false }),
    panelSeat("musewonder-1.0", "", { status: "signed_out", ...timed })] });
  const refused = decide({ findings: [{ ...accepted, foundBy: "gemini-neon" }], declinedHolds: [{ reviewer: "sonnet", reason: "no" }] });
  assert.equal(refused.code, "BAD_INPUT");
  assert.match(refused.message!, /"gemini-neon" is not one reviewer of this run with a review; use one of: sonnet, codex-gpt-6\.2-sol; "sonnet" is not one reviewer of this run with a HOLD; use one of: none/u);
  assert.equal(decide({ findings: [{ ...accepted, foundBy: "codex", corroboratedBy: ["sonnet"] }] }).status, "recorded");
  const [{ payload }] = active() as [ReturnType<typeof active>[number]];
  assert.deepEqual(payload.census.map(({ seatId, outcome, inspected, durationSource, voteWeight }) =>
    [seatId, outcome.status, "reason" in outcome ? outcome.reason : null, inspected, durationSource, voteWeight]), [
    [sol, "under_delivered", "under delivered, no reason stored", ["a.ts"], undefined, 1],
    ["musewonder-1.0", "unavailable", "signed out, no reason stored", [], "measured", 1],
    ["neon-agy", "no_output", "no output, no reason stored", [], undefined, 0],
    ["sonnet", "reviewed", null, ["a.ts"], undefined, 1]]);
  assert.deepEqual([payload.version, payload.changedFiles, payload.findings[0]!.foundBy], [undefined, ["a.ts", "left.ts"], sol]);
});

void test("a finding of the recording agent itself is stored as its own, blocks when critical and is no vote", (context) => {
  const { call, store, decide, active, rounds } = decisionStore(context);
  store();
  const declinedHolds = [{ reviewer: sol, reason: "no" }];
  const without = decide({ declinedHolds });
  const mine = { ...accepted, foundBy: "me", critical: true };
  const own = decide({ declinedHolds, findings: [mine, { ...accepted, summary: "Seen by both", corroboratedBy: ["me"] }] });
  assert.equal(own.status, "recorded", own.message);
  assert.deepEqual([without.count!.result, own.count!.result], ["passed", "held"]);
  assert.deepEqual([own.count!.own, own.count!.counted, own.count!.reviewers], [without.count!.own, without.count!.counted, without.count!.reviewers]);
  const entry = active()[0]!.payload.census.find(({ seatId }) => seatId === "caller:one")!;
  assert.deepEqual([entry.outcome.status, entry.voteWeight, entry.inspected], ["reviewed", 0, []]);
  const { decisions } = call("review_run_read", { machine: "one", runId: "panel-run-1" }) as unknown as { decisions: { findings: { foundBy: string; corroboratedBy: string[] }[] } };
  assert.deepEqual(decisions.findings.map(({ foundBy, corroboratedBy }) => [foundBy, corroboratedBy]).sort(), [["me", []], ["sonnet", ["me"]]]);
  const before = rounds();
  assert.equal(decide(decisions).status, "already_recorded");
  assert.equal(decide({ ...decisions, machine: "one" }, "two").status, "already_recorded", "read and sent back from another computer");
  assert.equal(rounds(), before);
});

void test("a round whose findings can't be sent back is read as a problem that names what is missing", (context) => {
  const { call, store, decide } = decisionStore(context);
  store();
  const finding = { severity: "low", summary: "Row", locations: [], foundBy: "sonnet", corroboratedBy: [] };
  const { roundKey } = call("review_record", { correlationId: "typed", repo: "owner/repo", targetRef: "a".repeat(40), changedFiles: ["a.ts"],
    census: [{ seatId: "sonnet", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }], runs: [{ machine: "one", runId: "panel-run-1" }],
    findings: [{ ...finding, id: "a", assessment: "accepted" }, { ...finding, id: "b", assessment: "unadjudicated" }] }) as unknown as { roundKey: string };
  const read = call("review_run_read", { machine: "one", runId: "panel-run-1" }) as unknown as { decisions: unknown; problem: string; recorded: { roundKey: string } };
  assert.deepEqual([read.decisions, read.recorded.roundKey], [null, roundKey]);
  assert.ok(read.problem.includes(roundKey), read.problem);
  assert.match(read.problem, /written anew.*findings\.0\.critical.*findings\.0\.touches.*findings\.1\.assessment/u);
  assert.equal(decide({}).code, "BAD_INPUT", "dropping unsorted findings is refused");
  assert.equal(decide({ findings: [{ ...finding, assessment: "accepted", critical: false, touches: [] }] }).status, "recorded", "sorting them as not serious replaces it");
});

void test("a pull request's unrecorded runs return only its own runs with a review and never guess older runs", (context) => {
  const { sql, writer, call, store, decide } = decisionStore(context);
  assert.deepEqual(unrecordedPullRequestRuns(sql, { repository: "owner/repo", number: 7 }), [], "before the table exists");
  const commitOne = "a".repeat(40);
  const commitTwo = "b".repeat(40);
  const prSeven = { repository: "owner/repo", number: 7 };
  const prEight = { repository: "owner/repo", number: 8 };
  // An older run without pullRequest, even with pullRequestAgent naming #7, is never guessed.
  store({ runId: "legacy-run", commit: commitOne, pullRequestAgent: { commit: commitOne, askedAt: timestamp, state: "worker", repository: "owner/repo", number: 7 } });
  const runOne = panelRun({ runId: "pr7-run-1", commit: commitOne, pullRequest: prSeven,
    seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt: "2026-12-28T01:00:00.000Z" }), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt: "2026-12-28T01:00:00.000Z" })] });
  assert.equal(call("review_run_record", runOne).status, "recorded");
  assert.equal(call("review_run_record", runOne).status, "already_recorded");
  assert.equal(call("review_run_record", { ...runOne, pullRequest: prEight }).code, "RUN_CONFLICT");
  // Another pull request on the exact same commit must not appear under PR #7.
  store({ runId: "pr8-same-commit", commit: commitOne, pullRequest: prEight });
  store({ runId: "pr7-run-2", commit: commitTwo, pullRequest: prSeven,
    seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt: "2026-12-28T02:00:00.000Z" })] }, "two");
  // A run with no review output does not need recorded findings.
  store({ runId: "pr7-no-review", commit: commitTwo, pullRequest: prSeven,
    seats: [panelSeat(sol, "", { status: "unavailable", startedAt: "2026-12-28T03:00:00.000Z" })] });
  assert.deepEqual(unrecordedPullRequestRuns(sql, prSeven), [
    { machine: "one", runId: "pr7-run-1", commit: commitOne, at: "2026-12-28T01:00:00.000Z" },
    { machine: "two", runId: "pr7-run-2", commit: commitTwo, at: "2026-12-28T02:00:00.000Z" },
  ]);
  assert.deepEqual(unrecordedPullRequestRuns(sql, prEight).map(({ runId }) => runId), ["pr8-same-commit"]);
  // Recording findings for commitOne removes pr7-run-1 and names pr7-run-2 of commitTwo in next.
  const recorded = decide({ runId: "pr7-run-1", findings: [] });
  assert.equal(recorded.status, "recorded", JSON.stringify(recorded));
  assert.match(recorded.next!.join("\n"), /No findings are recorded for run pr7-run-2 of owner\/repo#7 \(b{40}\): cairn review-panel record pr7-run-2 --machine two --file <path>/u);
  assert.deepEqual(unrecordedPullRequestRuns(sql, prSeven), [
    { machine: "two", runId: "pr7-run-2", commit: commitTwo, at: "2026-12-28T02:00:00.000Z" },
  ]);
  writer.changeRepositoryLink({ action: "link", githubId: 77, from: "owner/repo", to: "owner/renamed" });
  assert.deepEqual(unrecordedPullRequestRuns(sql, { repository: "Owner/Renamed", number: 7 }).map(({ runId }) => runId), ["pr7-run-2"]);
});

void test("a correction refuses dropping or downgrading a serious finding unless declared wrong with a reason", (context) => {
  const { writer, store, decide, active, rounds } = decisionStore(context);
  store();
  const criticalFinding = { assessment: "accepted" as const, summary: "Auth bypass on token check", severity: "high" as const, locations: ["auth.ts:10"], foundBy: "sonnet", critical: true, touches: ["security" as const] };
  const touchedFinding = { assessment: "accepted" as const, summary: "Key leak in log", severity: "medium" as const, locations: ["keys.ts:20"], foundBy: sol, critical: false, touches: ["keys" as const, "security" as const] };
  const mildFinding = { assessment: "accepted" as const, summary: "Typo in message", severity: "low" as const, locations: ["ui.ts:5"], foundBy: "sonnet", critical: false, touches: [] as ("security" | "keys")[] };
  const initial = { findings: [criticalFinding, touchedFinding, mildFinding], declinedHolds: [{ reviewer: sol, reason: "checked" }] };
  assert.equal(decide(initial).status, "recorded");
  const [{ payload }] = active() as [ReturnType<typeof active>[number]];
  const criticalId = payload.findings.find(({ summary }) => summary === criticalFinding.summary)!.id;
  const touchedId = payload.findings.find(({ summary }) => summary === touchedFinding.summary)!.id;

  // Exact repeat is still already_recorded and writes no round.
  const beforeRepeat = rounds();
  assert.equal(decide(initial).status, "already_recorded");
  assert.equal(rounds(), beforeRepeat);

  // Dropping a serious finding is refused with its ID, summary, and remedy.
  const dropped = decide({ ...initial, findings: [touchedFinding, mildFinding] });
  assert.equal(dropped.code, "BAD_INPUT");
  assert.ok(dropped.message!.includes(criticalId), dropped.message);
  assert.ok(dropped.message!.includes(criticalFinding.summary), dropped.message);
  assert.ok(dropped.message!.includes("keep it, or list it as declared wrong with a reason"), dropped.message);
  assert.equal(rounds(), beforeRepeat);

  // Downgrading critical or removing a touch is refused too.
  const downgradedCritical = decide({ ...initial, findings: [{ ...criticalFinding, critical: false }, touchedFinding, mildFinding] });
  assert.equal(downgradedCritical.code, "BAD_INPUT");
  assert.ok(downgradedCritical.message!.includes(criticalId) && downgradedCritical.message!.includes("keep it, or list it as declared wrong with a reason"), downgradedCritical.message);
  const downgradedTouches = decide({ ...initial, findings: [criticalFinding, { ...touchedFinding, touches: ["keys"] }, mildFinding] });
  assert.equal(downgradedTouches.code, "BAD_INPUT");
  assert.ok(downgradedTouches.message!.includes(touchedId) && downgradedTouches.message!.includes(touchedFinding.summary), downgradedTouches.message);
  assert.equal(rounds(), beforeRepeat);

  // Declaring wrong without a reason is refused both by input validation and by the store guard when critical/touches stay unchanged.
  const noReason = decide({ ...initial, findings: [{ ...criticalFinding, assessment: "false_positive" }, touchedFinding, mildFinding] });
  assert.equal(noReason.code, "BAD_INPUT");
  const noReasonDirect = writer.writeWithReceipt(
    { callerNodeId: "one", operationId: "direct-no-reason" },
    {
      operation: "run-findings",
      input: {
        runId: "panel-run-1",
        findings: [{ ...criticalFinding, corroboratedBy: [], assessment: "false_positive", reason: "" },
          { ...touchedFinding, corroboratedBy: [] }, { ...mildFinding, corroboratedBy: [] }],
        declinedHolds: initial.declinedHolds,
      },
      timestamp: "2026-12-28T05:00:00.000Z",
    },
  );
  assert.equal(noReasonDirect.ok, false);
  assert.equal(noReasonDirect.code, "INVALID_ROUND");
  assert.equal(rounds(), beforeRepeat);

  // Declaring serious findings wrong with a reason (without repeating critical/touches), dropping a non-serious finding, and changing non-serious text all go through.
  const wrongCritical = { assessment: "false_positive" as const, summary: criticalFinding.summary, severity: criticalFinding.severity, locations: criticalFinding.locations, foundBy: criticalFinding.foundBy, reason: "Token is validated in caller" };
  const wrongTouched = { assessment: "hallucination" as const, summary: touchedFinding.summary, severity: touchedFinding.severity, locations: touchedFinding.locations, foundBy: touchedFinding.foundBy, reason: "Logger redacts key field" };
  const cleared = decide({
    ...initial,
    findings: [wrongCritical, wrongTouched, { ...mildFinding, summary: "Reworded minor message typo" }],
  });
  assert.equal(cleared.status, "recorded", JSON.stringify(cleared));
  const droppedMild = decide({ ...initial, findings: [wrongCritical, wrongTouched] });
  assert.equal(droppedMild.status, "recorded", JSON.stringify(droppedMild));
});

void test("two repositories with one commit are counted apart", (context) => {
  const { call, store, decide } = decisionStore(context);
  const commit = "a".repeat(40);
  store();
  store({ runId: "other-run", repository: "owner/other" });
  const holds = { declinedHolds: [{ reviewer: sol, reason: "no" }] };
  assert.equal(decide(holds).count!.result, "passed");
  assert.equal(decide({ ...holds, runId: "other-run", findings: [{ ...accepted, critical: true }] }).count!.result, "held");
  const result = (repository: string) => (call("review_run_read", { repository, commit }).count as unknown as { result: string }).result;
  assert.deepEqual([result("owner/repo"), result("owner/other")], ["passed", "held"], "the critical finding is the other repository's");
});

void test("a run whose recorded round names another run too, or that two rounds name, is refused with the round", (context) => {
  const { call, store, decide, rounds } = decisionStore(context);
  store();
  store({ runId: "panel-run-2" });
  const named = ["panel-run-1", "panel-run-2"].map((runId) => ({ machine: "one", runId }));
  const round = { correlationId: "both", repo: "owner/repo", targetRef: "a".repeat(40), changedFiles: ["a.ts"], findings: [],
    census: [{ seatId: "sonnet", outcome: { status: "harness_error", reason: "none" }, inspected: [] }], runs: named };
  const { roundKey } = call("review_record", round) as unknown as { roundKey: string };
  const both = decide({});
  assert.equal(both.code, "ROUND_CONFLICT");
  assert.ok(both.message!.includes(`round ${roundKey} names other runs`), both.message);
  call("review_record", { ...round, correlationId: "again", runs: [named[0]] });
  const before = rounds();
  assert.match(decide({}).message!, /more than one recorded round names run panel-run-1 of one: .*both.*again/u);
  assert.equal(rounds(), before);
  const missing = decide({ runId: "never-sent" }, "two");
  assert.equal(missing.code, "RUN_NOT_STORED");
  assert.match(missing.message!, /run never-sent of two is not stored.*run there: cairn review-panel record never-sent --file <path>/u);
});

void test("the board's read answers a head commit from the count of its stored reviews", (context) => {
  const { options, open } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: "review_record" | "review_run_record" | "host_reviews", sent: object, node = "one") => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name !== "host_reviews" && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: node, operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never>;
    } finally {
      reader.close();
    }
  };
  const head = "a".repeat(40), unreviewed = "e".repeat(40);
  const round = (number: number, at: object = {}) => (call("host_reviews", { pullRequests: [{ repository: "owner/repo", number, ...at }], tickets: [] })
    .pullRequests as unknown as { round: (ReviewRound & { at: string }) | null }[])[0]!.round;
  assert.equal(round(7, { head }), null, "nothing recorded and nothing stored");
  const two = [panelSeat(sol, "VERDICT: SHIP"), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet" })];
  call("review_run_record", panelRun({ seats: two, setUp: [{ seatId: sol, state: "set-up" }] }));
  const unjudged = round(7, { head, targetBranch: "main", mergeBase: "c".repeat(40) })!;
  assert.deepEqual([unjudged.number, unjudged.result, unjudged.worst, unjudged.commit], [1, "findings-not-recorded", "not-recorded", head]);
  assert.match(unjudged.missing!.join(), /no recorded round/u);
  call("review_record", { correlationId: "pr:7", repo: "owner/repo", targetRef: head, changedFiles: ["a.ts"], findings: [],
    census: [{ seatId: "sonnet", inspected: [], outcome: { status: "reviewed", text: "VERDICT: HOLD", usage: null } }],
    roundVerdict: "HOLD", runs: [{ machine: "one", runId: "panel-run-1" }] });
  const passed = round(7, { head })!;
  assert.deepEqual([passed.number, passed.result, passed.missing], [1, "SHIP", undefined]);
  assert.equal(round(7)!.result, "HOLD", "without a head the typed result, as before");
  assert.equal(round(7, { head, targetBranch: "release" })!.result, "not-recorded");
  assert.deepEqual(round(7, { head: unreviewed }), round(7, { head }), "a head without a stored run answers with the last reviewed commit's count");
  // What another commit's round found says nothing about this one.
  assert.equal(round(7)!.worst, "none");
  call("review_run_record", panelRun({ runId: "other-commit", commit: unreviewed, seats: two }));
  assert.equal(round(7, { head: unreviewed })!.worst, "not-recorded");
  // A run no round names yet is the next number.
  call("review_run_record", panelRun({ runId: "second", seats: two }));
  assert.deepEqual([round(7, { head })!.number, round(7, { head })!.result], [2, "findings-not-recorded"]);

  const record = (pr: number, targetRef: string, correlationId: string, more: object = {}) => {
    const reply = call("review_record", { correlationId, pr, repo: "owner/repo", targetRef, changedFiles: ["a.ts"], findings: [],
      census: [{ seatId: "sonnet", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }], ...more });
    assert.equal(reply.status, "recorded", JSON.stringify(reply));
  };
  const stored = (runId: string, commit: string, seats: object[] = two) => call("review_run_record", panelRun({ runId, commit, seats }));
  const named = (...runIds: string[]) => ({ runs: runIds.map((runId) => ({ machine: "one", runId })) });
  const pushed = "9".repeat(40), other = { mergeBase: "d".repeat(40), targetBranch: "main" };
  // Nobody typed a verdict: an empty findings list of every round still says that nothing is open.
  const clean = "6".repeat(40);
  stored("clean", clean);
  record(8, clean, "pr:8", named("clean"));
  const cleared = () => [round(8, { head: clean })!, round(8, { head: pushed, ...other })!].map((own) => [own.result, own.commit, own.worst, own.touches]);
  const clearedAt = round(8)!.at;
  assert.deepEqual(cleared(), [["SHIP", clean, "none", []], ["SHIP", clean, "none", []]]);
  const short = "5".repeat(40);
  stored("short", short, [two[0]!]);
  record(9, short, "pr:9", { roundVerdict: "SHIP", ...named("short") });
  const later = round(9, { head: pushed, ...other })!;
  assert.deepEqual([later.result, later.commit], ["no-result", short], "a typed SHIP never stands for a count without a result");
  // A commit without any stored run keeps the typed round.
  record(10, "4".repeat(40), "pr:10", { roundVerdict: "SHIP" });
  assert.deepEqual(round(10, { head: pushed }), round(10));
  const earlier = "4".repeat(40), laterCommit = "7".repeat(40);
  const laterRound = { roundVerdict: "HOLD", census: [{ seatId: "sonnet", inspected: [], startedAt: "2030-01-01T00:00:00.000Z",
    durationMs: 1, durationSource: "measured", timedOut: false,
    outcome: { status: "reviewed", text: "VERDICT: HOLD", usage: null } }] };
  record(10, laterCommit, "pr:10 later", laterRound);
  assert.equal(round(10)!.commit, laterCommit);
  assert.deepEqual([round(10, { head: earlier })!.commit, round(10, { head: earlier })!.result], [earlier, "SHIP"]);
  record(8, laterCommit, "pr:8 later", laterRound);
  assert.equal(round(8)!.commit, laterCommit);
  const otherBranch = round(8, { head: clean, targetBranch: "release" })!;
  assert.deepEqual([otherBranch.commit, otherBranch.result, otherBranch.at, otherBranch.number], [clean, "not-recorded", clearedAt, 1]);
  assert.deepEqual([round(8, { head: clean })!.commit, round(8, { head: clean })!.result], [clean, "SHIP"]);
  assert.equal(round(8, { head: clean, targetBranch: "main" })!.targetBranch, "main");
  assert.equal(round(10, { head: earlier, targetBranch: "main" })!.targetBranch, undefined);
  assert.equal(otherBranch.targetBranch, undefined);

  const twice = "3".repeat(40);
  stored("twice", twice);
  record(11, twice, "first", { ...named("twice"), findings: [{ id: "a", severity: "high", summary: "Found", locations: [], foundBy: "sonnet",
    corroboratedBy: [], critical: false, touches: ["keys"] }] });
  record(11, `again@${twice}`, "second", named("twice"));
  const both = round(11, { head: twice })!;
  assert.deepEqual([both.worst, both.touches], ["high", ["keys"]], "a finding of the first round stays");
  // More runs without a round, under longer names, than a round carries.
  const many = "2".repeat(40), node = "n".repeat(100);
  for (let index = 0; index < 21; index += 1) call("review_run_record", panelRun({ runId: `${"r".repeat(120)}${index}`, commit: many, seats: two }), node);
  const lacking = round(12, { head: many })!.missing!;
  assert.deepEqual([lacking.length, Math.max(...lacking.map((entry) => entry.length))], [20, 200]);
});

void test("queryLastRounds dates a requested target branch from that branch's counted run, leaving unbranched reads unchanged", (context) => {
  const { options, open } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: "review_run_record" | "host_reviews", sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name !== "host_reviews" && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never>;
    } finally {
      reader.close();
    }
  };
  const head = "d".repeat(40);
  const mainAt = "2026-12-27T10:00:00.000Z";
  const releaseAt = "2026-12-28T15:00:00.000Z";
  const seatsAt = (startedAt: string) => [
    panelSeat(sol, "VERDICT: SHIP", { startedAt }),
    panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt }),
  ];
  call("review_run_record", panelRun({ runId: "on-main", commit: head, targetBranch: "main", seats: seatsAt(mainAt), setUp: [{ seatId: sol, state: "set-up" }] }));
  call("review_run_record", panelRun({ runId: "on-release", commit: head, targetBranch: "release", seats: seatsAt(releaseAt), setUp: [{ seatId: sol, state: "set-up" }] }));
  const round = (at: object = {}) => (call("host_reviews", { pullRequests: [{ repository: "owner/repo", number: 15, ...at }], tickets: [] })
    .pullRequests as unknown as { round: (ReviewRound & { at: string }) | null }[])[0]!.round!;
  assert.deepEqual([round({ head, targetBranch: "main" }).at, round({ head, targetBranch: "main" }).targetBranch], [mainAt, "main"]);
  assert.deepEqual([round({ head, targetBranch: "release" }).at, round({ head, targetBranch: "release" }).targetBranch], [releaseAt, "release"]);
  assert.deepEqual([round({ head }).at, round({ head }).targetBranch], [releaseAt, undefined]);
});

void test("each company that reviews alone is named, with the others that have a vote offered", () => {
  const at = "2026-12-28T00:00:00.000Z";
  for (const [seat, line] of [
    ["sonnet", "Reduced: only Claude reviews. For a second opinion, sign in to Codex where reviews run or add Gemini on the host with cairn setup"],
    [sol, "Reduced: only Codex reviews. For a second opinion, sign in to Claude where reviews run or add Gemini on the host with cairn setup"],
    ["neon-agy", "Reduced: only Gemini reviews. For a second opinion, sign in to Codex where reviews run or sign in to Claude where reviews run"],
  ] as const) {
    assert.deepEqual(companiesNowOf([reported(at, seat)]), { state: "one", line });
  }
  assert.deepEqual(companiesNowOf([reported(at, sol)], []), { state: "one", line: "Reduced: only Codex reviews." });
  assert.deepEqual(companiesNowOf([]), { state: "unknown" });
  assert.deepEqual(companiesNowOf([reported(at)]), { state: "unknown" }, "a report that names no reviewer");
});

void test("a company whose reviewer has no vote is not offered", () => {
  const silenced = reviewPanelRoster.map((seat) => seat.kind === "neon" ? { ...seat, voteWeight: 0 as const } : seat);
  assert.deepEqual(offeredCompanies(silenced), ["openai", "anthropic"]);
  assert.deepEqual(offeredCompanies(), ["openai", "anthropic", "google"]);
  const google = reviewPanelRoster.filter((seat) => seat.kind === "neon" || seat.kind === "direct").map((seat) => seat.callerId);
  assert.deepEqual(offeredCompanies(reviewPanelRoster, google), ["openai", "anthropic"], "a paused reviewer is not offered");
});

void test("a second company removes the notice from a stored run's read, also beside an older result", (context) => {
  const { options, open, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: "review_run_record" | "review_run_read" | "review_set_up_record", sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name !== "review_run_read" && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as { companies?: { state: string }; count?: { oneCompany?: boolean } };
    } finally {
      reader.close();
    }
  };
  const older = { repository: "owner/repo", commit: "a".repeat(40) };
  const states = () => [call("review_run_read", older), call("review_run_read", { machine: "one", runId: "panel-run-1" })]
    .map((answer) => answer.companies?.state);
  const run = panelRun({ seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt: new Date().toISOString() })], setUp: [{ seatId: sol, state: "set-up" }] });
  assert.equal(call("review_run_read", { machine: "one", runId: "panel-run-1" }).companies?.state, "unknown");
  call("review_run_record", run);
  assert.deepEqual(states(), ["one", "one"]);
  const own = { runId: "setup-1", at: new Date().toISOString(), setUp: [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "set-up" }] };
  assert.equal(call("review_set_up_record", own).companies?.state, "several");
  assert.equal(call("review_set_up_record", own).companies?.state, "several", "a repeat stores no second row");
  assert.deepEqual(states(), ["several", "several"]);
  assert.equal(call("review_run_read", older).count?.oneCompany, true, "the older result's own count stays as it was");
  // A run after setup counts what setup said.
  const commit = "b".repeat(40);
  call("review_run_record", panelRun({ runId: "panel-run-2", commit, seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt: new Date(Date.now() + 1000).toISOString() })] }));
  assert.equal(call("review_run_read", { ...older, commit }).count?.oneCompany, false);
  sql.exec("UPDATE review_panel_set_up SET set_up_json = 'broken'");
  assert.equal(states()[1], "not-read");
});

void test("a setup of a computer whose clock runs ahead replaces what its own review said", (context) => {
  const { options, open } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: "review_run_record" | "review_set_up_record", sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, operationId } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as { companies?: { state: string } };
    } finally {
      reader.close();
    }
  };
  const ahead = (seconds: number) => new Date(Date.now() + 300_000 + seconds * 1000).toISOString();
  call("review_run_record", panelRun({ seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt: ahead(0) })], setUp: [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "not-set-up" }] }));
  const added = call("review_set_up_record", { runId: "setup-1", at: ahead(60),
    setUp: [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "set-up" }] });
  assert.equal(added.companies?.state, "several");
});

void test("a review that waited preserves the setup report made after it read settings", context => {
  const { options, open } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  const reader = openReviewHistory(options);
  try {
    const call = (name: "review_run_record" | "review_run_read" | "review_set_up_record", arguments_: object) => {
      const reply = dispatchReviewHistoryTool({ name, arguments: arguments_, ...(name !== "review_run_read" && { operationId: name }) } as ReviewHistoryOperation,
        { ...reader, write: request => writer.writeWithReceipt({ callerNodeId: "one", operationId: name }, request) });
      if (reply.outcome !== "tool-result") assert.fail(reply.outcome);
      const replyText = reply.result.content[0]?.text;
      if (typeof replyText !== "string") assert.fail("Missing review history result");
      assert.ok(!reply.result.isError, replyText);
      return JSON.parse(replyText) as { companies?: { state: string } };
    };
    const now = Date.now();
    const setUpAt = new Date(now - 2_000).toISOString();
    const added = [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "set-up" }];
    assert.equal(call("review_set_up_record", { runId: "setup-after-read", at: new Date(now - 1_000).toISOString(), setUp: added }).companies?.state, "several");
    call("review_run_record", panelRun({
      setUpAt, setUp: [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "not-set-up" }],
      seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt: new Date(now).toISOString() })],
    }));
    assert.equal(call("review_run_read", { machine: "one", runId: "panel-run-1" }).companies?.state, "several");
  } finally {
    reader.close();
  }
});

void test("a computer that could tell about no reviewer leaves the state unknown, never one company", () => {
  const at = "2026-12-28T00:00:00.000Z";
  const silent = { ...reported(at), machine: "two", reviewers: [{ seatId: "sonnet", state: "unknown" as const }] };
  assert.deepEqual(companiesNowOf([reported(at, sol), silent]), { state: "unknown" });
  assert.deepEqual(companiesNowOf([reported(at, sol), reported(at, "sonnet"), silent]), { state: "several" });
  assert.deepEqual(companiesNowOf([reported(at, sol, "sonnet"), silent]), { state: "several" });
  assert.equal(companiesNowOf([reported(at, sol), { ...silent, reviewers: [{ seatId: sol, state: "set-up" as const }] }]).state, "one");
});

void test("a repair receipt counts for one head, is never the author's, and ends when the review's findings change", (context) => {
  const { options, open, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: ReviewHistoryServeOperation["name"], sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name.endsWith("record") && { operationId }) } as ReviewHistoryServeOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never> & { cause: string; count: { targetBranch?: string }; findings: { id: string; state: string }[] };
    } finally { reader.close(); }
  };
  const [reviewed, head] = ["a".repeat(40), "e".repeat(40)];
  const passing = [panelSeat(sol, "VERDICT: SHIP"), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet" })];
  call("review_run_record", panelRun({ seats: passing, setUp: [{ seatId: sol, state: "set-up" }] }));
  const finding = (id: string, more: object = {}) => ({ id, summary: `${id} breaks`, severity: "medium", locations: ["a.ts:1"], foundBy: "sonnet", corroboratedBy: [], critical: false, touches: [] as string[], assessment: "accepted", ...more });
  const findings = [finding("F-1"), finding("F-2", { assessment: undefined }), finding("wrong", { assessment: "false_positive" }), finding("small", { severity: "low" }),
    finding("small-key", { severity: "low", touches: ["keys"] })];
  const round = { correlationId: "repair-round", repo: "owner/repo", pr: 7, targetRef: reviewed, changedFiles: ["a.ts"], findings,
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read it.", usage: null }, inspected: [] }], runs: [{ machine: "one", runId: "panel-run-1" }] };
  const asked = { repository: "owner/repo", pr: 7, head, targetBranch: "main", authors: ["claude-opus-5-6[1m]"], moved: [] as object[], startable: ["gpt-6.2-sol", "claude-opus-5-6", "claude-sonnet-5-6"] };
  const start = (more: object = {}) => call("review_repair_start", { ...asked, ...more });
  assert.equal(start().result, "not-checked", "no recorded review");
  const recorded = call("review_record", round);
  assert.equal(recorded.status, "recorded", JSON.stringify(recorded));
  const ready = start();
  assert.deepEqual([ready.result, ready.reviewed, ready.targetBranch, ready.models], ["ready", reviewed, "main", ["gpt-6.2-sol", "claude-sonnet-5-6"]], JSON.stringify(ready));
  assert.deepEqual(ready.findings.map(({ id, state }) => [id, state]), [["F-1", "open"], ["F-2", "open"], ["small", "optional"], ["small-key", "open"], ["wrong", "closed"]]);
  assert.deepEqual(start({ authors: ["paid-key/gpt-6.2-sol-high", "person"] }).models, ["claude-opus-5-6", "claude-sonnet-5-6"]);
  assert.deepEqual(start({ authors: ["claude-opus-9"] }).models, ["gpt-6.2-sol"], "an unknown name rules out its company");
  const googleRepairs = ["gemini-4-neon", "gemini-helium"];
  const googleAuthors = [
    ["gemini-helium", heliumNames],
    ["gemini-4-hydrogen", ["gemini-4-hydrogen"]],
  ] as const;
  for (const [model, variants] of googleAuthors) {
    for (const author of variants) {
      assert.deepEqual(start({ authors: [author], startable: googleRepairs }).models, googleRepairs.filter(candidate => candidate !== model), author);
    }
  }
  assert.match(start({ authors: ["opus"] }).cause, /no full model name\. Known names: .*claude-opus-5-6/u);
  assert.match(start({ startable: ["claude-opus-5-6"] }).cause, /no model that isn't an author/u);
  assert.match(start({ moved: [{ finding: "F-9", ticket: "ABC-1" }] }).cause, /no finding F-9/u);

  const question = { repository: asked.repository, pr: asked.pr, head, targetBranch: asked.targetBranch, authors: asked.authors, moved: asked.moved };
  const answer = { ...question, reviewed, reviewDigest: ready.reviewDigest, askedModel: "gpt-6.2-sol", text: "Fixed.\nREPAIR: PASS" };
  const record = (more: object = {}) => call("review_repair_record", { ...answer, ...more });
  const read = (commit = head) => call("review_run_read", { repository: "owner/repo", commit }).repair as unknown as { result: string; cause?: string; };
  for (const refused of [{ text: "REPAIR: FAIL" }, { text: "REPAIR: FAIL style a.ts" }, { text: "REPAIR: PASS\nThanks" }, { text: "REPAIR: FAIL new-fault a.ts" },
    { text: "REPAIR: FAIL not-fixed F5" }, { text: "REPAIR: FAIL not-fixed F3" }, { text: "REPAIR: FAIL not-fixed F1", moved: [{ finding: "F1", ticket: "ABC-1" }] },
    { askedModel: "claude-opus-5-6" }, { observedModel: "claude-opus-5-6-high" }, { reviewDigest: "old" }, { text: "REPAIR: PASS\nREPAIR: PASS" }, { text: "REPAIR: PASS\nBut no.\nREPAIR: FAIL not-fixed F1" }]) {
    assert.equal(record(refused).code, "REPAIR_REFUSED", JSON.stringify(refused));
  }
  assert.equal(read().result, "not-checked");
  assert.deepEqual([record().status, record().status, read().result, start().result], ["recorded", "already_recorded", "pass", "pass"]);
  assert.equal(read("d".repeat(40)).result, "not-checked", "another head");
  assert.equal(read(reviewed).result, "not-checked", "reviewed commit still has an open serious finding");
  assert.deepEqual([record({ text: "REPAIR: FAIL not-fixed F2" }).result, record().result, read().result], ["fail", "fail", "fail"], "of two answers the fail stays");
  // The same findings, but the review's newest run is against another branch now.
  call("review_run_record", panelRun({ runId: "moved", targetBranch: "release", seats: passing.map((seat) => ({ ...seat, startedAt: "2030-01-01T00:00:00.000Z" })), setUp: [{ seatId: sol, state: "set-up" }] }));
  assert.equal(call("review_record", { ...round, correlationId: "moved", findings: [], runs: [{ machine: "one", runId: "moved" }] }).status, "recorded");
  assert.equal(call("review_run_read", { repository: "owner/repo", commit: reviewed }).count.targetBranch, "release");
  assert.equal(read().result, "fail", "the main receipt still holds for main");
  assert.equal((call("review_run_read", { repository: "owner/repo", commit: head, targetBranch: "release" }).repair as unknown as { result: string }).result, "not-checked");
  const correction = { ...round, targetRef: `again@${reviewed}`, supersedesRoundKey: JSON.stringify(["owner/repo", "repair-round", reviewed]), findings: [...findings, finding("F-3")] };
  assert.equal(call("review_record", correction).status, "recorded");
  assert.match(read().cause!, /findings changed after the check/u);
  const restarted = start();
  assert.equal(restarted.result, "ready", "a receipt with another digest counts as no receipt");
  assert.equal(record({ reviewDigest: restarted.reviewDigest }).status, "recorded");
  const mergeBase = "c".repeat(40);
  const headDiff = { mergeBase, files: ["a.ts"] };
  const files = ["deploy.sh", " deploy.sh"];
  const repairPaths = repairStartInput.parse({ ...asked, headDiff: { mergeBase, files } }).headDiff?.files;
  const mergePaths = mergeReviewsInput.parse({ pullRequests: [{ repository: asked.repository, number: asked.pr, head,
    targetBranch: asked.targetBranch, headFiles: files }] }).pullRequests[0]?.headFiles;
  assert.deepEqual([repairPaths, mergePaths], [files, files]);
  const scoped = start({ headDiff });
  assert.equal(scoped.result, "ready");
  const scopedRecord = { headDiff, reviewDigest: scoped.reviewDigest, basisMergeBase: mergeBase };
  assert.equal(record({ ...scopedRecord, basisMergeBase: "d".repeat(40) }).code, "REPAIR_REFUSED");
  assert.equal(record(scopedRecord).status, "recorded");
  const published = { status: "published", path: "_global/review.md", sha256: "e".repeat(64), publishedAt: timestamp } as const;
  sql.prepare("UPDATE review_round SET review_service_version = ? WHERE correlation_id = ?").run(REVIEW_SERVICE_VERSION, correction.correlationId);
  const { round_key: publishedKey } = sql.prepare("SELECT round_key FROM review_round WHERE correlation_id = ? AND target_ref = ?")
    .get(correction.correlationId, correction.targetRef)!;
  writer.recordAidbPublication(String(publishedKey), published);
  const reader = openReviewHistory(options);
  try {
    assert.deepEqual(reader.readRound(String(publishedKey))?.aidbReview, published);
    const pull = { repository: asked.repository, number: asked.pr, head, targetBranch: asked.targetBranch, mergeBase, headFiles: ["a.ts"] };
    const withoutFiles = { repository: pull.repository, number: pull.number, head, mergeBase, targetBranch: pull.targetBranch };
    const [matching, differentBase, differentFiles, omitted] = reader.queryMergeReviews({ pullRequests: [
      pull, { ...pull, mergeBase: "d".repeat(40) }, { ...pull, headFiles: ["b.ts"] }, withoutFiles,
    ] });
    const [fromHost] = mergeReviewsReply.parse(call("host_merge_reviews", { pullRequests: [pull] }));
    assert.equal(typeof fromHost?.basisProof?.version, "number");
    assert.deepEqual(fromHost?.basisProof, { reviewed, mergeBase, version: fromHost?.basisProof?.version,
      files: [{ path: "a.ts", readers: ["codex", "sonnet"] }], runs: [{ machine: "one", runId: "panel-run-1" }],
      excludedPaths: [], reviewServiceVersion: REVIEW_SERVICE_VERSION, aidbReview: published });
    const failedPublication = { status: "failed", error: "", attemptedAt: timestamp } as const;
    writer.recordAidbPublication(String(publishedKey), failedPublication);
    assert.deepEqual(mergeReviewsReply.parse(call("host_merge_reviews", { pullRequests: [pull, withoutFiles] }))
      .map(entry => entry.basisProof?.aidbReview), [failedPublication, failedPublication]);
    assert.deepEqual([matching?.basis?.size, differentBase?.repair.result, differentFiles?.repair.result], ["quick", "not-checked", "not-checked"]);
    assert.deepEqual([omitted?.repair.result, omitted?.basis?.size], ["pass", undefined]);
    const movedDiff = { mergeBase, files: ["b.ts"] };
    const movedReady = start({ headDiff: movedDiff });
    assert.equal(record({ ...scopedRecord, headDiff: movedDiff, reviewDigest: movedReady.reviewDigest }).status, "recorded");
    const [uncovered] = reader.queryMergeReviews({ pullRequests: [{ ...pull, headFiles: movedDiff.files }] });
    assert.deepEqual([uncovered?.repair.result, uncovered?.basis?.size], ["pass", undefined]);
    const digest: unknown = scoped.reviewDigest;
    assert.ok(typeof digest === "string");
    const old = sql.prepare("SELECT body_json FROM review_repair_receipt_history WHERE json_extract(body_json, '$.reviewDigest') = ?")
      .get(digest)?.body_json;
    assert.equal(typeof old, "string");
    const mergedAt = "2100-01-01T00:00:00.000Z";
    sql.prepare("UPDATE review_repair_receipt SET body_json = json_set(body_json, '$.receivedAt', ?) WHERE pr = ?")
      .run("2100-01-02T00:00:00.000Z", asked.pr);
    const [historical] = replayReadiness(sql, [{ ...pull, mergedAt }]);
    assert.deepEqual([historical?.achieved, historical?.usableCount], ["quick", 2]);
    writer.changeRepositoryLink({ action: "link", githubId: 91, from: asked.repository, to: "new/renamed" });
    const [renamed] = reader.queryMergeReviews({ pullRequests: [{ ...pull, repository: "new/renamed", headFiles: movedDiff.files }] });
    assert.deepEqual(renamed?.repair.result === "pass" && renamed.repair.receipt.repository, "new/renamed");
    sql.prepare("UPDATE review_repair_receipt SET body_json = json_set(body_json, '$.targetBranch', 'release', '$.receivedAt', ?) WHERE pr = ?")
      .run("2099-01-01T00:00:00.000Z", asked.pr);
    assert.equal(replayReadiness(sql, [{ ...pull, mergedAt }])[0]?.bucket, "no-data");
    sql.prepare("UPDATE review_repair_receipt SET body_json = json_set(body_json, '$.targetBranch', 'main') WHERE pr = ?").run(asked.pr);
    sql.prepare("UPDATE review_round SET payload_json = json_set(payload_json, '$.findings', json('[]')) WHERE correlation_id = ?").run(correction.correlationId);
    const newBase = "d".repeat(40);
    assert.equal(call("review_run_record", panelRun({ runId: "clean-head", commit: head, mergeBase: newBase, seats: passing,
      pullRequest: { repository: asked.repository, number: asked.pr } })).status, "recorded");
    assert.equal(call("review_record", { ...round, correlationId: "clean-head", targetRef: head, findings: [],
      runs: [{ machine: "one", runId: "clean-head" }] }).status, "recorded");
    const [clean] = reader.queryMergeReviews({ pullRequests: [{ ...pull, mergeBase: newBase }] });
    assert.deepEqual([clean?.headCount.result, clean?.repair.result, clean?.basis?.reviewed], ["passed", "not-needed", head]);
  } finally { reader.close(); }
  // A head with runs of its own answers for itself.
  const own = "9".repeat(40);
  const fresh = start({ head: own });
  assert.equal(fresh.result, "ready");
  const ownRecord = (text = answer.text) => record({ head: own, reviewDigest: fresh.reviewDigest, text });
  assert.equal(ownRecord().status, "recorded");
  call("review_run_record", panelRun({ runId: "own", commit: own, seats: passing }));
  for (const word of ["findings-not-recorded", "held"]) {
    if (word === "held") {
      call("review_run_record", panelRun({ runId: "own-hold", commit: own, seats: [panelSeat(sol, "VERDICT: HOLD"), panelSeat("sonnet", "VERDICT: HOLD", { askedModel: "sonnet" })] }));
      call("review_record", { ...round, correlationId: "own", targetRef: own, findings: [], runs: ["own", "own-hold"].map((runId) => ({ machine: "one", runId })) });
    }
    assert.deepEqual([read(own).result, start({ head: own }).result], ["not-checked", "not-checked"], word);
    for (const told of [read(own).cause!, start({ head: own }).cause, JSON.stringify(ownRecord())]) assert.match(told, new RegExp(`own review is ${word}`, "u"));
  }
  sql.exec("UPDATE review_repair_receipt SET body_json = 'broken'");
  assert.equal(read().result, "not-read");
});

void test("repair checks cover earlier serious and unsorted findings, own-review heads, grounds, target branches, reused IDs, and typed SHIPs", (context) => {
  const { options, open } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: ReviewHistoryServeOperation["name"], sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name.endsWith("record") && { operationId }) } as ReviewHistoryServeOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never> & {
        result: string; cause?: string; code?: string; reviewed?: string; reviewDigest?: string;
        findings?: { name: string; commit: string; round: string; id: string; state: string; serious: boolean; reason?: string }[];
        receipt?: { result: string; targetBranch: string; moved: { finding: string; ticket: string; ground?: string }[]; findings: { name: string; commit: string; round: string; id: string }[] };
        repair?: { result: string; cause?: string; receipt?: { result: string } };
      };
    } finally { reader.close(); }
  };
  const passing = (startedAt: string) => [panelSeat(sol, "VERDICT: SHIP", { startedAt }), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt })];
  const holding = (startedAt: string) => [panelSeat(sol, "VERDICT: HOLD", { startedAt }), panelSeat("sonnet", "VERDICT: HOLD", { askedModel: "sonnet", startedAt })];
  const storeRun = (runId: string, commit: string, seats: ReturnType<typeof passing>, targetBranch = "main") =>
    call("review_run_record", panelRun({ runId, commit, targetBranch, seats, setUp: [{ seatId: sol, state: "set-up" }] }));
  const storeRound = (correlationId: string, pr: number, commit: string, runIds: string[], findings: object[], extra: object = {}) =>
    call("review_record", {
      correlationId, repo: "owner/repo", pr, targetRef: commit, changedFiles: ["a.ts"], findings,
      census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
      ...(runIds.length > 0 && { runs: runIds.map((runId) => ({ machine: "one", runId })) }), ...extra,
    });
  const finding = (id: string, summary: string, more: object = {}) => ({
    id, summary, severity: "high", locations: ["a.ts:1"], foundBy: "sonnet", corroboratedBy: [], assessment: "accepted", ...more,
  });
  const baseAsk = (pr: number, head: string, more: object = {}) => ({
    repository: "owner/repo", pr, head, targetBranch: "main", authors: ["claude-opus-5-6"], moved: [] as object[],
    startable: ["gpt-6.2-sol"], ...more,
  });

  const address = (number: number, head: string, targetBranch = "main") => ({ repository: "owner/repo", number, head, targetBranch });
  const mergeReads = (...pullRequests: ReturnType<typeof address>[]) => {
    const parsed = mergeReviewsReply.safeParse(call("host_merge_reviews", { pullRequests }));
    return parsed.success ? parsed.data : assert.fail(parsed.error.message);
  };
  const mergeRead = (asked: ReturnType<typeof address>) => mergeReads(asked)[0]!;

  // 1. Earlier HOLD with a serious finding, then a passed review of a later commit (own-review head): check is needed, new-fault refused, pass answers it.
  const [commit1, commit2] = ["1".repeat(40), "2".repeat(40)];
  storeRun("r1", commit1, holding("2026-12-28T01:00:00.000Z"));
  const round1Key = JSON.stringify(["owner/repo", "round-1", commit1]);
  storeRound("round-1", 10, commit1, ["r1"], [
    finding("F-1", "Token not checked", { critical: false, touches: ["security"] }),
    finding("F-minor", "Naming nit", { severity: "low", critical: false, touches: [] }),
  ]);
  storeRun("r2", commit2, passing("2026-12-28T02:00:00.000Z"));
  storeRound("round-2", 10, commit2, ["r2"], [
    finding("F-1", "Duplicate ID on later commit", { severity: "low", critical: false, touches: [] }),
  ]);
  const readC2 = () => call("review_run_read", { repository: "owner/repo", commit: commit2, targetBranch: "main" }).repair!;
  assert.equal(readC2().result, "not-checked", "head with passed review still waits for earlier serious finding");
  const startC2 = call("review_repair_start", baseAsk(10, commit2));
  assert.equal(startC2.result, "ready", JSON.stringify(startC2));
  assert.equal(startC2.reviewed, commit2);
  assert.deepEqual(startC2.findings!.map(({ name, commit, id, state, serious }) => [name, commit, id, state, serious]), [
    ["F1", commit1, "F-1", "open", true],
    ["F2", commit2, "F-1", "optional", false],
  ]);
  // Two equal finding IDs: ambiguous raw ID refused, short name accepted.
  assert.match(call("review_repair_start", baseAsk(10, commit2, { moved: [{ finding: "F-1", ticket: "CAI-9", ground: "old" }] })).cause!, /matches more than one finding/u);
  // Head with its own passed review refuses new-fault and unrelated.
  assert.equal(call("review_repair_record", {
    repository: "owner/repo", pr: 10, head: commit2, targetBranch: "main", authors: ["claude-opus-5-6"], moved: [],
    reviewed: commit2, reviewDigest: startC2.reviewDigest, askedModel: "gpt-6.2-sol", text: "REPAIR: FAIL new-fault a.ts:1",
  }).code, "REPAIR_REFUSED");
  const passC2 = call("review_repair_record", {
    repository: "owner/repo", pr: 10, head: commit2, targetBranch: "main", authors: ["claude-opus-5-6"], moved: [],
    reviewed: commit2, reviewDigest: startC2.reviewDigest, askedModel: "gpt-6.2-sol", text: "Verified.\nREPAIR: PASS",
  });
  assert.equal(passC2.status, "recorded", JSON.stringify(passC2));
  assert.deepEqual(passC2.receipt!.findings[0], { name: "F1", commit: commit1, round: round1Key, id: "F-1" });
  assert.equal(readC2().result, "pass");
  const sameHead = address(10, commit2);
  const [own, sharedHead, release, pushed] = mergeReads(sameHead, address(11, commit2), address(10, commit2, "release"), address(10, "f".repeat(40)));
  assert.equal(own?.repair.result, "pass");
  assert.deepEqual(own?.proof?.runs, [{ machine: "one", runId: "r2" }]);
  assert.deepEqual(own?.proof?.files, [{ path: "a.ts", readers: ["codex", "sonnet"] }]);
  assert.deepEqual(own?.findings.map(({ id, commit }) => [id, commit]), [["F-1", commit1], ["F-minor", commit1], ["F-1", commit2]]);
  assert.equal(sharedHead?.headCount.result, "not-recorded");
  assert.deepEqual(sharedHead?.findings, []);
  assert.equal(release?.repair.result, "not-checked");
  assert.deepEqual(release?.findings, []);
  assert.equal(release?.round, null);
  assert.equal(pushed?.repair.result, "not-checked");
  const typedHead = "f".repeat(40);
  storeRound("typed-after-basis", 10, typedHead, [], [], { roundVerdict: "SHIP" });
  const typedAfterBasis = mergeRead(address(10, typedHead));
  assert.equal(typedAfterBasis.round?.result, "SHIP");
  assert.equal(typedAfterBasis.basis?.reviewed, commit2);
  assert.equal(typedAfterBasis.repair.result, "not-checked");
  const later = "2026-12-28T02:30:00.000Z";
  for (const [runId, number, targetBranch] of [["newer-main", 10, "main"], ["newer-release", 10, "release"], ["newer-other-pr", 11, "main"]] as const) {
    call("review_run_record", panelRun({ runId, commit: "e".repeat(40), targetBranch, seats: passing(later),
      pullRequest: { repository: "owner/repo", number } }));
  }
  storeRun("failed-retry", commit2, [panelSeat(sol, "", { status: "harness_error", startedAt: "2026-12-28T02:45:00.000Z" })]);
  assert.deepEqual(mergeRead(sameHead).newerRuns.map(({ runId }) => runId), ["newer-main"]);


  // Declaring the earlier finding wrong in a superseding correction changes the digest -> old receipt no longer answers, and commit2 becomes not-needed!
  storeRound("round-1-fix", 10, commit1, ["r1"], [
    finding("F-1", "Token not checked", { assessment: "false_positive", critical: false, touches: ["security"] }),
  ], { supersedesRoundKey: round1Key });
  assert.equal(readC2().result, "not-needed");
  assert.deepEqual(mergeRead(sameHead).findings.find(({ commit }) => commit === commit1)?.declaredWrong,
    { by: "claude-code", reason: "No reason recorded" });
  assert.equal(call("review_repair_start", baseAsk(10, commit2)).result, "not-needed");

  // 2. Unsorted finding on the head's own passed review stays open (never optional, never not-needed).
  const commitUnsorted = "3".repeat(40);
  storeRun("r-unsorted", commitUnsorted, passing("2026-12-28T03:00:00.000Z"));
  storeRound("round-unsorted", 11, commitUnsorted, ["r-unsorted"], [
    finding("U-1", "Unsorted low finding", { severity: "low", critical: false }),
  ]);
  const startUnsorted = call("review_repair_start", baseAsk(11, commitUnsorted));
  assert.equal(startUnsorted.result, "ready");
  assert.deepEqual(startUnsorted.findings!.map(({ name, state, serious }) => [name, state, serious]), [["F1", "open", true]]);
  assert.equal(call("review_run_read", { repository: "owner/repo", commit: commitUnsorted, targetBranch: "main" }).repair!.result, "not-checked");

  // 3. --moved grounds: required for serious, each ground works, wrong ground fails not-fixed, critical refused, digest changes on correction.
  const [commit3, commit4] = ["4".repeat(40), "5".repeat(40)];
  storeRun("r-crit", commit3, holding("2026-12-28T04:00:00.000Z"));
  storeRound("round-crit", 12, commit3, ["r-crit"], [
    finding("S-1", "SQL injection", { critical: false, touches: ["security"] }),
    finding("C-1", "Hardcoded secret", { critical: true, touches: ["keys"] }),
  ]);
  storeRun("r-pass", commit4, passing("2026-12-28T05:00:00.000Z"));
  storeRound("round-pass", 12, commit4, ["r-pass"], [finding("W-1", "Wrong finding", { assessment: "false_positive", critical: false, touches: [] })]);
  const head12 = "6".repeat(40);
  // Findings are serialized sorted by id, so C-1 is F1 (critical) and S-1 is F2 (security).
  assert.match(call("review_repair_start", baseAsk(12, head12, { moved: [{ finding: "F2", ticket: "CAI-1" }] })).cause!, /needs a ground/u);
  assert.match(call("review_repair_start", baseAsk(12, head12, { moved: [{ finding: "F1", ticket: "CAI-2", ground: "old" }] })).cause!, /critical finding F1 \(C-1\) cannot be moved/u);
  for (const ground of ["old", "not-live", "low"] as const) {
    const moved = [{ finding: "F2", ticket: "CAI-1", ground }];
    const readyMoved = call("review_repair_start", baseAsk(12, head12, { moved }));
    assert.equal(readyMoved.result, "ready", ground);
    const failed = call("review_repair_record", {
      repository: "owner/repo", pr: 12, head: head12, targetBranch: "main", authors: ["claude-opus-5-6"], moved,
      reviewed: commit4, reviewDigest: readyMoved.reviewDigest, askedModel: "gpt-6.2-sol", text: "Ground is wrong.\nREPAIR: FAIL not-fixed F2",
    });
    assert.equal(failed.status, "recorded", `${ground}: ${JSON.stringify(failed)}`);
    assert.equal(failed.receipt!.moved[0]!.ground, ground);
  }
  // Typed round false_positive has no reason stored (shown as "no reason recorded" by CLI).
  assert.equal(call("review_repair_start", baseAsk(12, head12)).findings!.find(({ id }) => id === "W-1")!.reason, undefined);

  // 4. Target branch isolation: another target branch's serious finding is not mixed in.
  const [commitRel, commitMain] = ["7".repeat(40), "8".repeat(40)];
  storeRun("r-rel", commitRel, holding("2026-12-28T06:00:00.000Z"), "release");
  storeRound("round-rel", 13, commitRel, ["r-rel"], [finding("REL-1", "Release-only bug", { critical: true, touches: ["security"] })]);
  storeRun("r-main", commitMain, passing("2026-12-28T07:00:00.000Z"), "main");
  storeRound("round-main", 13, commitMain, ["r-main"], []);
  assert.equal(call("review_repair_start", baseAsk(13, commitMain, { targetBranch: "main" })).result, "not-needed");

  // 5. Typed SHIP without a stored run is no basis.
  const commitNoRun = "9".repeat(40);
  storeRound("round-no-run", 14, commitNoRun, [], [], { roundVerdict: "SHIP" });
  assert.match(call("review_repair_start", baseAsk(14, "b".repeat(40))).cause!, /not-recorded: no stored run/u);

  const typed = mergeRead(address(14, commitNoRun));
  assert.equal(typed.round?.result, "SHIP");
  assert.equal(typed.basis, null);
  assert.equal(typed.headCount.result, "not-recorded");
  const declined = "d".repeat(40);
  storeRun("r-declined", declined, [panelSeat(sol, "VERDICT: HOLD"), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet" }),
    panelSeat("opus", "VERDICT: SHIP", { askedModel: "opus" })]);
  storeRound("round-declined", 16, declined, ["r-declined"], [], { declinedHolds: [{ machine: "one", runId: "r-declined", reviewer: sol, reason: "old" }] });
  const declinedRead = mergeRead(address(16, declined));
  assert.deepEqual(declinedRead.headCount.openHolds, []);
  assert.deepEqual(declinedRead.declinedHolds.map(({ recordedBy, reason }) => [recordedBy, reason]), [["one", "old"]]);
  const carried = mergeRead(address(16, "d1".repeat(20)));
  assert.equal(carried.basis?.reviewed, declined);
  assert.deepEqual(carried.declinedHolds.map(({ commit }) => commit), [declined]);

  const mixed = "12".repeat(20);
  const runOn = (runId: string, number: number, targetBranch = "main") => call("review_run_record", panelRun({
    runId, commit: mixed, targetBranch, pullRequest: { repository: "owner/repo", number }, seats: passing(later),
  }));
  const sensitive = finding("MIXED", "Sensitive", { critical: false, touches: ["security"] });
  runOn("ours", 17);
  runOn("other", 18);
  runOn("release", 17, "release");
  storeRound("mixed-pulls", 17, mixed, ["ours", "other"], [sensitive]);
  storeRound("mixed-branches", 17, mixed, ["ours", "release"], [{ ...sensitive, id: "BRANCH", summary: "Both branches" }]);
  storeRound("runless-branch", 17, mixed, [], [{ ...sensitive, id: "RUNLESS", summary: "Unknown branch" }]);
  assert.deepEqual(mergeRead(address(17, mixed)).findings.map(({ id }) => id).sort(), ["BRANCH", "MIXED", "RUNLESS"]);
  assert.deepEqual(mergeRead(address(18, mixed)).findings, []);
  assert.deepEqual(mergeRead(address(17, mixed, "release")).findings.map(({ id }) => id).sort(), ["BRANCH", "RUNLESS"]);

  const critical = { ...sensitive, id: "CRIT", summary: "Critical", critical: true };
  storeRound("critical-active", 17, mixed, ["ours"], [critical]);
  const closed = { ...critical, id: "CLOSED", summary: "Already refuted", assessment: "false_positive" };
  storeRound("refuted-distinct", 17, mixed, ["ours"], [closed, ...[sensitive, critical].map((item) => ({ ...item, assessment: "false_positive" }))]);
  storeRound("refuted-again", 17, mixed, ["ours"], [closed]);
  const active = mergeRead(address(17, mixed));
  assert.equal(active.headCount.result, "held");
  assert.deepEqual(active.findings.map(({ id, declaredWrong }) => [id, declaredWrong !== undefined]).sort(),
    [["BRANCH", false], ["CLOSED", true], ["CRIT", false], ["MIXED", true], ["RUNLESS", false]]);
  storeRound("legacy-ref", 17, "refs/heads/older", [], [{ ...sensitive, id: "LEGACY" }]);
  assert.equal(mergeRead(address(17, mixed)).findings.find(({ id }) => id === "LEGACY")?.commit, "refs/heads/older");

  // 6. Non-serious finding moved with a ground still closes as non-serious and refuses not-fixed.
  const nonSeriousMoved = [{ finding: "F2", ticket: "CAI-5", ground: "low" }];
  const readyNonSerious = call("review_repair_start", baseAsk(10, commit2, { moved: nonSeriousMoved }));
  assert.equal(readyNonSerious.result, "not-needed", "PR 10 earlier serious finding was already declared wrong");
  const commitNonSerious = "a".repeat(40);
  storeRun("r-ns", commitNonSerious, passing("2026-12-28T08:00:00.000Z"));
  storeRound("round-ns", 15, commitNonSerious, ["r-ns"], [
    finding("NS-1", "Minor spacing", { severity: "medium", critical: false, touches: [] }),
  ]);
  const head15 = "b".repeat(40);
  const readyNs = call("review_repair_start", baseAsk(15, head15, { moved: [{ finding: "F1", ticket: "CAI-15", ground: "low" }] }));
  assert.equal(readyNs.result, "ready");
  assert.equal(call("review_repair_record", {
    repository: "owner/repo", pr: 15, head: head15, targetBranch: "main", authors: ["claude-opus-5-6"],
    moved: [{ finding: "F1", ticket: "CAI-15", ground: "low" }],
    reviewed: commitNonSerious, reviewDigest: readyNs.reviewDigest, askedModel: "gpt-6.2-sol", text: "REPAIR: FAIL not-fixed F1",
  }).code, "REPAIR_REFUSED");
});

void test("repair checks resolve pull requests from stored runs without pr in findings and isolate branches on unbranched reads", (context) => {
  const { options, open, read, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let operation = 0;
  const call = (name: ReviewHistoryOperation["name"], sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `op-${operation += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name.endsWith("record") && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as Record<string, never> & {
        result: string; status?: string; reviewDigest?: string; round?: { pr?: number };
        findings?: { name: string; commit: string; id: string; state: string; serious: boolean }[];
        repair?: { result: string; cause?: string };
      };
    } finally { reader.close(); }
  };
  const passing = (startedAt: string) => [panelSeat(sol, "VERDICT: SHIP", { startedAt }), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt })];
  const holding = (startedAt: string) => [panelSeat(sol, "VERDICT: HOLD", { startedAt }), panelSeat("sonnet", "VERDICT: HOLD", { askedModel: "sonnet", startedAt })];
  const baseAsk = (pr: number, head: string, targetBranch = "main") => ({
    repository: "owner/repo", pr, head, targetBranch, authors: ["claude-opus-5-6"], moved: [] as object[], startable: ["gpt-6.2-sol"],
  });

  // 1. Newly recorded round via review_findings_record inherits pr from run.pullRequest, and already-stored round without pr referencing a run with pullRequest is also picked up.
  const [commitNew, commitLegacy, commitOtherRepo, commitHead] = ["1".repeat(40), "2".repeat(40), "3".repeat(40), "4".repeat(40)];
  call("review_run_record", panelRun({ runId: "pr20-new", commit: commitNew, pullRequest: { repository: "owner/repo", number: 20 }, seats: holding("2026-12-28T01:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }] }));
  const recordedNew = call("review_findings_record", {
    runId: "pr20-new",
    findings: [{ assessment: "accepted", summary: "Auth missing on new round", severity: "high", locations: ["a.ts:1"], foundBy: "sonnet", critical: false, touches: ["security"] }],
  });
  assert.equal(recordedNew.status, "recorded", JSON.stringify(recordedNew));
  assert.equal(recordedNew.round!.pr, 20, "new round inherits pr from stored run");

  // Already-stored round with no pr field referencing a run whose pullRequest is owner/repo#20.
  call("review_run_record", panelRun({ runId: "pr20-legacy", commit: commitLegacy, pullRequest: { repository: "owner/repo", number: 20 }, seats: holding("2026-12-28T02:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }] }));
  call("review_record", {
    correlationId: "legacy-no-pr", repo: "owner/repo", targetRef: commitLegacy, changedFiles: ["a.ts"],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    runs: [{ machine: "one", runId: "pr20-legacy" }],
    findings: [{ id: "LEG-1", summary: "Legacy serious bug", severity: "high", locations: ["a.ts:2"], foundBy: "sonnet", corroboratedBy: [], assessment: "accepted", critical: false, touches: ["keys"] }],
  });

  // A run whose pullRequest.repository is a DIFFERENT repo (#20 in owner/other) must not be pulled into owner/repo#20.
  call("review_run_record", panelRun({ runId: "other-repo-run", commit: commitOtherRepo, pullRequest: { repository: "owner/other", number: 20 }, seats: holding("2026-12-28T02:30:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }] }));
  const recordedOtherRepo = call("review_findings_record", {
    runId: "other-repo-run",
    findings: [{ assessment: "accepted", summary: "Other repo bug", severity: "high", locations: ["a.ts:3"], foundBy: "sonnet", critical: false, touches: ["money"] }],
  });
  assert.equal(recordedOtherRepo.round!.pr, undefined, "different pullRequest.repository is not inherited");

  call("review_run_record", panelRun({ runId: "pr20-head", commit: commitHead, pullRequest: { repository: "owner/repo", number: 20 }, seats: passing("2026-12-28T03:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }] }));
  call("review_record", {
    correlationId: "head-other-pr", repo: "owner/repo", pr: 99, targetRef: commitHead, changedFiles: ["a.ts"],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    runs: [{ machine: "one", runId: "pr20-head" }],
    findings: [{ id: "HEAD-1", summary: "Head counted serious bug", severity: "high", locations: ["a.ts:4"], foundBy: "sonnet", corroboratedBy: [], assessment: "accepted", critical: false, touches: ["concurrency"] }],
  });

  const start20 = call("review_repair_start", baseAsk(20, commitHead));
  assert.equal(start20.result, "not-checked");
  const reader = read();
  const pullRequests = [20, 99].map((number) => ({ repository: "owner/repo", number, head: commitHead, targetBranch: "main" }));
  const [first, second] = reader.queryMergeReviews({ pullRequests });
  assert.deepEqual(first?.findings.map(({ commit }) => commit), [commitNew, commitLegacy]);
  assert.deepEqual(second?.findings.map(({ commit }) => commit), [commitHead]);
  assert.equal(second?.headCount.result, "passed");
  assert.equal(call("review_run_read", { repository: "owner/repo", commit: commitHead, targetBranch: "main" }).repair!.result, "not-checked");

  // 2. review_run_read without targetBranch ignores a receipt from another branch when the commit's newest run is on release.
  const [commitBase, commitDual] = ["5".repeat(40), "6".repeat(40)];
  call("review_run_record", panelRun({ runId: "main-base", commit: commitBase, targetBranch: "main", seats: passing("2026-12-28T04:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }] }));
  call("review_record", {
    correlationId: "main-base-round", repo: "owner/repo", pr: 21, targetRef: commitBase, changedFiles: ["a.ts"],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    runs: [{ machine: "one", runId: "main-base" }],
    findings: [{ id: "M-1", summary: "Main bug", severity: "medium", locations: ["a.ts:5"], foundBy: "sonnet", corroboratedBy: [], assessment: "accepted", critical: false, touches: [] }],
  });
  const readyMain = call("review_repair_start", baseAsk(21, commitDual, "main"));
  assert.equal(readyMain.result, "ready");
  assert.equal(call("review_repair_record", {
    repository: "owner/repo", pr: 21, head: commitDual, targetBranch: "main", authors: ["claude-opus-5-6"], moved: [],
    reviewed: commitBase, reviewDigest: readyMain.reviewDigest, askedModel: "gpt-6.2-sol", text: "Fixed.\nREPAIR: PASS",
  }).status, "recorded");
  call("review_run_record", panelRun({ runId: "release-dual", commit: commitDual, targetBranch: "release", seats: passing("2026-12-28T05:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }] }));
  call("review_record", {
    correlationId: "release-dual-round", repo: "owner/repo", pr: 21, targetRef: commitDual, changedFiles: ["a.ts"],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    runs: [{ machine: "one", runId: "release-dual" }],
    findings: [],
  });
  assert.equal(call("review_run_read", { repository: "owner/repo", commit: commitDual }).repair!.result, "not-needed", "unbranched read uses release and ignores main pass receipt");
  assert.equal(call("review_run_read", { repository: "owner/repo", commit: commitDual, targetBranch: "main" }).repair!.result, "pass");
  sql.prepare("UPDATE review_repair_receipt SET body_json = json_remove(body_json, '$.moved') WHERE pr = ?").run(21);
  call("review_record", {
    correlationId: "legacy-round-21", repo: "owner/repo", targetRef: commitOtherRepo, changedFiles: ["a.ts"], findings: [],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
  });
  sql.exec("UPDATE review_panel_run SET body_json = 'broken' WHERE run_id = 'other-repo-run'");
  assert.equal(call("review_repair_start", baseAsk(21, commitDual)).result, "pass");
  const main = { repository: "owner/repo", number: 21, head: commitDual, targetBranch: "main" };
  assert.equal(reader.queryMergeReviews({ pullRequests: [main] })[0]?.repair.result, "pass");
  call("review_run_record", panelRun({ runId: "corrected-hold", commit: commitDual,
    pullRequest: { repository: "owner/repo", number: 22 }, seats: holding("2026-12-28T06:00:00.000Z") }));
  const held = { runId: "corrected-hold", findings: [] };
  assert.equal(call("review_findings_record", held).round?.pr, 22);
  const corrected = call("review_findings_record", { ...held, pr: 21 });
  assert.equal(corrected.round?.pr, 21);
  const [own, other] = reader.queryMergeReviews({ pullRequests: [main, { ...main, number: 22 }] });
  assert.deepEqual([own?.headCount.result, own?.round?.result, own?.basis, other?.headCount.result], ["held", "HOLD", null, "not-recorded"]);
  assert.ok(own?.headCount.openHolds.some(({ runId }) => runId === "corrected-hold"));
  assert.deepEqual(own?.repair.result === "not-checked" && [own.repair.cause, own.repair.receipt?.moved],
    ["this commit's own review is held", []]);
});

void test("linked repo renames resolve pullRequest.repository even when no run uses the new repository", (context) => {
  const { options, open, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  writer.changeRepositoryLink({ action: "link", githubId: 55, from: "old/repo", to: "new/repo" });
  let step = 0;
  const call = (name: ReviewHistoryOperation["name"], sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `rename-pr-${step += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name.endsWith("record") && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as { status?: string; round?: { pr?: number } };
    } finally { reader.close(); }
  };
  const passing = (startedAt: string) => [panelSeat(sol, "VERDICT: SHIP", { startedAt }), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt })];
  const [commitNew, commitLegacy] = ["7".repeat(40), "8".repeat(40)];

  // Only old/repo is stored in review_panel_run.repository; new/repo appears only in pullRequest.repository.
  call("review_run_record", panelRun({
    runId: "old-checkout-run", repository: "old/repo", commit: commitNew,
    pullRequest: { repository: "new/repo", number: 55 }, seats: passing("2026-12-28T01:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }],
  }));
  assert.deepEqual(unrecordedPullRequestRuns(sql, { repository: "new/repo", number: 55 }).map(({ runId }) => runId), ["old-checkout-run"]);
  assert.ok(pullRequestRunKeys(sql, "new/repo", [55]).has(JSON.stringify(["one", "old-checkout-run"])));
  assert.ok(pullRequestRunKeys(sql, "old/repo", [55]).has(JSON.stringify(["one", "old-checkout-run"])));

  const recorded = call("review_findings_record", { runId: "old-checkout-run", findings: [] });
  assert.equal(recorded.status, "recorded", JSON.stringify(recorded));
  assert.equal(recorded.round!.pr, 55, "pr inherited through linked pullRequest.repository");
  assert.deepEqual(unrecordedPullRequestRuns(sql, { repository: "new/repo", number: 55 }), []);

  // An already-stored round without pr on old/repo whose run carries pullRequest new/repo#55 is also found under new/repo.
  call("review_run_record", panelRun({
    runId: "old-checkout-legacy", repository: "old/repo", commit: commitLegacy,
    pullRequest: { repository: "new/repo", number: 55 }, seats: passing("2026-12-28T02:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }],
  }));
  call("review_record", {
    correlationId: "legacy-rename-no-pr", repo: "old/repo", targetRef: commitLegacy, changedFiles: ["a.ts"],
    census: [{ seatId: "sonnet", outcome: { status: "reviewed", text: "Read.", usage: null }, inspected: [] }],
    runs: [{ machine: "one", runId: "old-checkout-legacy" }], findings: [],
  });
  assert.deepEqual(readPullRequestRounds(sql, "new/repo", [55]), [commitNew, commitLegacy]);
  const reader = openReviewHistory(options);
  try {
    assert.deepEqual(reader.reviewedRepositories(), ["new/repo"]);
    const pullRequests = Array.from({ length: 24 }, (_, index) => ({ repository: "new/repo", number: 55 + index, head: commitNew, targetBranch: "main" }));
    const started = performance.now();
    const answers = reader.queryMergeReviews({ pullRequests });
    context.diagnostic(`Review store batch for ${answers.length} open pull requests took ${(performance.now() - started).toFixed(1)} ms`);
    assert.deepEqual(answers.map(({ number }) => number), pullRequests.map(({ number }) => number));
  } finally { reader.close(); }
});

void test("countHead filters rounds and runs by targetBranch while keeping earlier merge bases on the same branch", (context) => {
  const { options, open, sql } = fixture(context);
  provisionReviewReceipts(options);
  const writer = open();
  let step = 0;
  const call = (name: ReviewHistoryOperation["name"], sent: object) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = `branch-count-${step += 1}`;
      const reply = dispatchReviewHistoryTool({ name, arguments: sent, ...(name.endsWith("record") && { operationId }) } as ReviewHistoryOperation,
        { ...reader, write: (request) => writer.writeWithReceipt({ callerNodeId: "one", operationId }, request) });
      const body = reply.outcome === "tool-result" ? reply.result.content[0]?.text : undefined;
      return JSON.parse(typeof body === "string" ? body : assert.fail(reply.outcome)) as { status?: string };
    } finally { reader.close(); }
  };
  const passing = (startedAt: string) => [panelSeat(sol, "VERDICT: SHIP", { startedAt }), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt })];
  const holding = (startedAt: string) => [panelSeat(sol, "VERDICT: HOLD", { startedAt }), panelSeat("sonnet", "VERDICT: HOLD", { askedModel: "sonnet", startedAt })];
  const commit = "9".repeat(40);

  call("review_run_record", panelRun({
    runId: "rel-hold", commit, targetBranch: "release", mergeBase: "c".repeat(40),
    seats: holding("2026-12-28T01:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }],
  }));
  assert.equal(call("review_findings_record", {
    runId: "rel-hold",
    findings: [{ assessment: "accepted", summary: "Release-only critical bug", severity: "high", locations: ["a.ts:1"], foundBy: "sonnet", critical: true, touches: ["security"] }],
  }).status, "recorded");

  call("review_run_record", panelRun({
    runId: "main-pass", commit, targetBranch: "main", mergeBase: "e".repeat(40),
    seats: passing("2026-12-28T02:00:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }],
  }));
  assert.equal(call("review_findings_record", { runId: "main-pass", findings: [] }).status, "recorded");

  const onMain = countHead(sql, { repository: "owner/repo", head: commit, targetBranch: "main" }, []).count;
  assert.equal(onMain.result, "passed", `release holding/critical round must not hold main: ${onMain.missing.join("; ")}`);
  assert.equal(countHead(sql, { repository: "owner/repo", head: commit, targetBranch: "release" }, []).count.result, "held");

  // A critical finding on main from an earlier merge base still holds main even when the newest main run passed.
  call("review_run_record", panelRun({
    runId: "main-earlier-base", commit, targetBranch: "main", mergeBase: "d".repeat(40),
    seats: passing("2026-12-28T01:30:00.000Z"), setUp: [{ seatId: sol, state: "set-up" }],
  }));
  assert.equal(call("review_findings_record", {
    runId: "main-earlier-base",
    findings: [{ assessment: "accepted", summary: "Earlier main merge-base critical bug", severity: "high", locations: ["a.ts:2"], foundBy: "sonnet", critical: true, touches: ["keys"] }],
  }).status, "recorded");

  const mismatched = countHead(sql, { repository: "owner/repo", head: commit, targetBranch: "main", mergeBase: "f".repeat(40) }, []).count;
  assert.equal(mismatched.missing.includes("a report of what is set up from the 30 days before"), false);
  const onMainAfter = countHead(sql, { repository: "owner/repo", head: commit, targetBranch: "main" }, []).count;
  assert.deepEqual([onMainAfter.result, onMainAfter.mergeBase], ["held", "e".repeat(40)]);
  assert.ok(onMainAfter.missing.includes("a critical finding is open"), onMainAfter.missing.join("; "));
});

void test("persists normalized seat asked_effort from direct rounds and panel runs and reads NULL when absent", (context) => {
  const { sql, writer, call } = storeCalls(context);
  const timestamp = "2026-12-30T12:00:00.000Z";
  const seatBase = {
    outcome: { status: "reviewed" as const, text: "VERDICT: SHIP", usage: null },
    inspected: ["a.ts"],
    startedAt: timestamp,
    durationMs: 1_000,
    durationSource: "measured" as const,
    timedOut: false,
  };

  const direct = writer.recordRound({
    correlationId: "effort-direct",
    repo: "owner/repo",
    targetRef: "a".repeat(40),
    changedFiles: ["a.ts"],
    census: [
      { ...seatBase, seatId: "codex", askedEffort: "  xhigh  " },
      { ...seatBase, seatId: "qwen3.8-gw", askedEffort: "default" },
      { ...seatBase, seatId: "sonnet", askedEffort: "   " },
      { ...seatBase, seatId: "gemini-4-neon" },
    ],
    findings: [],
  }, timestamp);
  assert.equal(direct.ok && direct.status, "recorded", JSON.stringify(direct));
  if (!direct.ok) assert.fail("expected recorded round");

  const invalid = writer.recordRound({
    correlationId: "effort-invalid",
    repo: "owner/repo",
    targetRef: "b".repeat(40),
    changedFiles: ["a.ts"],
    census: [{ ...seatBase, seatId: "codex", askedEffort: 42 as unknown as string }],
    findings: [],
  }, timestamp);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "INVALID_ROUND");

  const directRows = sql.prepare("SELECT seat_id, asked_effort FROM review_seat WHERE round_key = ? ORDER BY seat_id")
    .all(direct.roundKey) as { seat_id: string; asked_effort: string | null }[];
  assert.deepEqual(directRows.map((row) => [row.seat_id, row.asked_effort]), [
    ["codex", "xhigh"],
    ["gemini-4-neon", null],
    ["qwen3.8-gw", "default"],
    ["sonnet", null],
  ]);

  const reader = openReviewHistory({ databasePath: writer.databasePath, environment: {} });
  try {
    const readDirect = reader.readRound(direct.roundKey);
    assert.ok(readDirect !== null);
    assert.deepEqual(readDirect.seats.map((seat) => [seat.seat_id, seat.asked_effort]), [
      ["codex", "xhigh"],
      ["gemini-4-neon", null],
      ["qwen3.8-gw", "default"],
      ["sonnet", null],
    ]);
    const queried = reader.queryRounds({ roundKey: direct.roundKey }, timestamp);
    assert.ok(Array.isArray(queried));
    assert.deepEqual(queried.map((row) => [row.seat, "askedEffort" in row ? row.askedEffort : undefined]), [
      ["codex", "xhigh"],
      ["gemini-4-neon", undefined],
      ["qwen3.8-gw", "default"],
      ["sonnet", undefined],
    ]);
  } finally {
    reader.close();
  }

  const runCommit = "c".repeat(40);
  const timed = { durationSource: "measured", timedOut: false };
  assert.equal(call("review_run_record", panelRun({
    runId: "effort-panel-run",
    commit: runCommit,
    seats: [
      panelSeat(sol, "VERDICT: SHIP", { ...timed, askedEffort: "xhigh" }),
      panelSeat("sonnet", "VERDICT: SHIP", { ...timed, askedModel: "sonnet", askedEffort: "medium" }),
      panelSeat("conventions", "VERDICT: SHIP", timed),
    ],
    setUp: [{ seatId: sol, state: "set-up" }],
  })).status, "recorded");
  const fromRun = call("review_findings_record", { runId: "effort-panel-run", findings: [] }) as Recorded;
  assert.equal(fromRun.status, "recorded", JSON.stringify(fromRun));
  assert.ok(typeof fromRun.roundKey === "string");

  const runRows = sql.prepare("SELECT seat_id, asked_effort FROM review_seat WHERE round_key = ? ORDER BY seat_id")
    .all(fromRun.roundKey) as { seat_id: string; asked_effort: string | null }[];
  assert.deepEqual(runRows.map((row) => [row.seat_id, row.asked_effort]), [
    [sol, "xhigh"],
    ["conventions", null],
    ["sonnet", "medium"],
  ]);
  const repeat = call("review_findings_record", { runId: "effort-panel-run", findings: [] }) as Recorded;
  assert.equal(repeat.status, "already_recorded");
});

void test("treats repeating review_findings_record on a pre-upgrade payload without askedEffort as already_recorded", (context) => {
  const { sql, call } = storeCalls(context);
  const timed = { durationSource: "measured", timedOut: false };
  assert.equal(call("review_run_record", panelRun({
    runId: "pre-upgrade-effort-run",
    commit: "d".repeat(40),
    seats: [
      panelSeat(sol, "VERDICT: SHIP", { ...timed, askedEffort: "xhigh" }),
      panelSeat("sonnet", "VERDICT: SHIP", { ...timed, askedModel: "sonnet", askedEffort: "medium" }),
    ],
    setUp: [{ seatId: sol, state: "set-up" }],
  })).status, "recorded");
  const initial = call("review_findings_record", { runId: "pre-upgrade-effort-run", findings: [] }) as Recorded;
  assert.equal(initial.status, "recorded");
  assert.ok(typeof initial.roundKey === "string");

  // Simulate a round recorded before askedEffort was added to round census payloads.
  const stored = sql.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(initial.roundKey) as { payload_json: string };
  const parsed = JSON.parse(stored.payload_json) as { census: Record<string, unknown>[] };
  for (const entry of parsed.census) Reflect.deleteProperty(entry, "askedEffort");
  sql.prepare("UPDATE review_round SET payload_json = ? WHERE round_key = ?").run(JSON.stringify(parsed), initial.roundKey);
  sql.prepare("UPDATE review_seat SET asked_effort = NULL WHERE round_key = ?").run(initial.roundKey);

  const repeated = call("review_findings_record", { runId: "pre-upgrade-effort-run", findings: [] }) as Recorded;
  assert.equal(repeated.status, "already_recorded");
  assert.equal(repeated.roundKey, initial.roundKey);
  const roundCount = (sql.prepare("SELECT COUNT(*) AS count FROM review_round").get() as { count: number }).count;
  assert.equal(roundCount, 1);
});

void test("a recorded round with no supplied service version stays unversioned in queries and the report", (context) => {
  const world = fixture(context);
  const writer = world.open();
  try {
    const result = writer.recordRound(input, timestamp);
    assert.equal(result.ok && result.status, "recorded");
  } finally {
    writer.close();
  }
  const row = world.sql.prepare("SELECT review_service_version FROM review_round").get() as { review_service_version: string | null };
  assert.equal(row.review_service_version, null);
  const reader = world.read();
  try {
    const rows = reader.queryRounds({}, timestamp) as { reviewServiceVersion?: string }[];
    assert.equal(rows[0]?.reviewServiceVersion, undefined);
    const report = reader.queryReport("2026-11-01", timestamp);
    assert.equal(report.reviewServiceVersion, REVIEW_SERVICE_VERSION);
    assert.ok(report.markdown.includes(`Generated by review service version: ${REVIEW_SERVICE_VERSION}.`));
    assert.ok(report.markdown.includes("Rounds by producing service version: unknown (no version recorded) 1"));
  } finally {
    reader.close();
  }
});

void test("a store from before the version column reads legacy rows without one and upgrades on write", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "review-service-version-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "test.db");
  const legacyDdl = REVISION_FIVE_SCHEMA.replace(", review_service_version TEXT)", ")");
  assert.notEqual(legacyDdl, REVISION_FIVE_SCHEMA);
  const seeded = new DatabaseSync(databasePath);
  try {
    loadSql(seeded, legacyDdl);
    seeded.prepare(`INSERT INTO review_round
      (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable, comparability_reason,
        changed_files_json, payload_json)
      VALUES ('legacy-round', 'pr:1', 'owner/repo', 'main@${"a".repeat(40)}', '2026-01-01T00:00:00.000Z', 'claude-code', 0, 'legacy', '[]', '{}')`).run();
    seeded.prepare(`INSERT INTO review_seat
      (round_key, seat_id, outcome_status, verdict, inspected_json, has_inspected_scope, charges_model_quality,
        in_model_hit_rate, excluded_from_integrity, charges_harness)
      VALUES ('legacy-round', 'codex', 'reviewed', 'pass', '[]', 0, 0, 0, 0, 0)`).run();
  } finally {
    seeded.close();
  }
  const options = { databasePath, environment: {} };
  const readLegacy = (expectColumn: boolean) => {
    const history = openReviewHistory(options);
    try {
      const stored = history.readTransaction((read) => read.readRows("review_round"));
      const legacy = stored.find((row) => row.round_key === "legacy-round")!;
      assert.equal("review_service_version" in legacy, expectColumn);
      if (expectColumn) assert.equal(legacy.review_service_version, null);
      return history.queryRounds({}, timestamp) as { roundKey: string; reviewServiceVersion?: string }[];
    } finally {
      history.close();
    }
  };
  assert.equal(readLegacy(false).find((row) => row.roundKey === "legacy-round")?.reviewServiceVersion, undefined);
  const writer = openReviewRoundWriter(options);
  try {
    const result = writer.recordRound({ ...input, correlationId: "pr:28" }, timestamp);
    assert.equal(result.ok && result.status, "recorded");
  } finally {
    writer.close();
  }
  const rows = readLegacy(true);
  assert.equal(rows.find((row) => row.roundKey === "legacy-round")?.reviewServiceVersion, undefined);
  assert.equal(rows.find((row) => row.roundKey !== "legacy-round")?.reviewServiceVersion, undefined);
  const sql = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const column = sql.prepare("SELECT review_service_version FROM review_round WHERE round_key = 'legacy-round'").get() as
      { review_service_version: string | null };
    assert.equal(column.review_service_version, null);
  } finally {
    sql.close();
  }
});

void test("findings recorded from a run keep the run's service version, or none for an unversioned run", (context) => {
  const { sql, call } = storeCalls(context);
  const finding = { assessment: "accepted" as const, summary: "Row", severity: "low" as const, locations: ["a.ts:1"],
    foundBy: "codex", corroboratedBy: [], critical: false, touches: [] };
  assert.equal(call("review_run_record", panelRun({ runId: "legacy-run" })).status, "recorded");
  assert.equal(call("review_run_record", panelRun({ runId: "versioned-run", commit: "d".repeat(40), reviewServiceVersion: "0.0.9" })).status, "recorded");
  for (const runId of ["legacy-run", "versioned-run"]) {
    assert.equal(call("review_findings_record", { runId, findings: [] }).status, "recorded", runId);
    assert.equal(call("review_findings_record", { runId, findings: [finding] }).status, "recorded", runId);
    assert.equal(call("review_findings_record", { runId, findings: [finding] }).status, "already_recorded", runId);
  }
  const counts = new Map<string | null, number>();
  for (const { version } of sql.prepare("SELECT review_service_version AS version FROM review_round").all() as { version: string | null }[]) {
    counts.set(version, (counts.get(version) ?? 0) + 1);
  }
  assert.equal(counts.size, 2);
  assert.equal(counts.get(null), 2);
  assert.equal(counts.get("0.0.9"), 2);
});

void test("a stored panel run keeps the sender's service version and stays unversioned without one", (context) => {
  const { call } = storeCalls(context);
  const readRun = (runId: string) => (call("review_run_read", { machine: "one", runId }).run as { reviewServiceVersion?: string } | undefined);
  assert.equal(call("review_run_record", panelRun({ runId: "versioned-run-1", reviewServiceVersion: "0.0.9" })).status, "recorded");
  assert.equal(readRun("versioned-run-1")?.reviewServiceVersion, "0.0.9");
  assert.equal(call("review_run_record", panelRun({ runId: "legacy-run-1" })).status, "recorded");
  assert.equal(readRun("legacy-run-1")?.reviewServiceVersion, undefined);
  // Resending the legacy run stamped with a version still matches the copy already stored.
  assert.equal(call("review_run_record", panelRun({ runId: "legacy-run-1", reviewServiceVersion: "0.0.9" })).status, "already_recorded");
  assert.equal(readRun("legacy-run-1")?.reviewServiceVersion, undefined);
});

void test("a panel run resent with a different service version conflicts only when both copies carry one", (context) => {
  const { call } = storeCalls(context);
  const versioned = (runId: string, reviewServiceVersion?: string) => panelRun({ runId, ...(reviewServiceVersion === undefined ? {} : { reviewServiceVersion }) });
  assert.equal(call("review_run_record", versioned("dup-run", "0.0.9")).status, "recorded");
  assert.equal(call("review_run_record", versioned("dup-run", "0.0.9")).status, "already_recorded");
  assert.equal(call("review_run_record", versioned("dup-run", "0.1.0")).code, "RUN_CONFLICT");
  assert.equal(call("review_run_record", versioned("dup-run")).status, "already_recorded");
  assert.equal(call("review_run_record", versioned("dup-legacy")).status, "recorded");
  assert.equal(call("review_run_record", versioned("dup-legacy", "0.0.9")).status, "already_recorded");
});

void test("reopening an upgraded store with a second writer keeps the migrated round", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "review-writer-reopen-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "test.db");
  const seeded = new DatabaseSync(databasePath);
  try {
    loadSql(seeded, REVISION_FIVE_SCHEMA.replace(", review_service_version TEXT)", ")"));
  } finally {
    seeded.close();
  }
  const options = { databasePath, environment: {} };
  const first = openReviewRoundWriter(options);
  let recorded: ReturnType<typeof first.recordRound>;
  try {
    recorded = first.recordRound(input, timestamp);
    assert.ok(recorded.ok, JSON.stringify(recorded));
  } finally {
    first.close();
  }
  const second = openReviewRoundWriter(options);
  try {
    assert.deepEqual(second.recordRound(input, timestamp), { ...recorded, status: "already_recorded" });
  } finally {
    second.close();
  }
  const sql = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = sql.prepare("SELECT review_service_version FROM review_round WHERE round_key = ?").get(recorded.roundKey) as { review_service_version: string | null };
    assert.equal(row.review_service_version, null);
  } finally {
    sql.close();
  }
});

void test("queryLastRounds collapses strictly disjoint split runs on the same headSha into one logical round and fails closed on overlap, missing files, or new headSha", (context) => {
  const { sql, call } = storeCalls(context);
  const repo = "owner/repo";
  const lastRound = (pr: number, head?: string) => (call("host_reviews", {
    pullRequests: [{ repository: repo, number: pr, ...(head !== undefined && { head }) }],
    tickets: [],
  }).pullRequests as unknown as { round: (ReviewRound & { at: string }) | null }[])[0]!.round!;
  const recordSplit = (
    pr: number, runId: string, commit: string, changedFiles: readonly string[], filesNotInPatch: readonly string[], startedAt: string,
    opts: { recordFindings?: boolean; targetBranch?: string; mergeBase?: string; verdict?: "SHIP" | "HOLD"; findings?: object[]; unavailable?: boolean } = {},
  ) => {
    const verdict = opts.verdict ?? "SHIP";
    const seats = opts.unavailable
      ? [panelSeat(sol, "", { status: "unavailable", verdict: null, startedAt })]
      : [panelSeat(sol, `VERDICT: ${verdict}`, { startedAt }), panelSeat("sonnet", `VERDICT: ${verdict}`, { askedModel: "sonnet", startedAt })];
    assert.equal(call("review_run_record", panelRun({
      runId, commit, changedFiles: [...changedFiles], filesNotInPatch: [...filesNotInPatch],
      ...(opts.targetBranch !== undefined && { targetBranch: opts.targetBranch }),
      ...(opts.mergeBase !== undefined && { mergeBase: opts.mergeBase }),
      pullRequest: { repository: repo, number: pr }, seats, setUp: [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "set-up" }],
    })).status, "recorded");
    if (opts.recordFindings ?? true) {
      return call("review_findings_record", { runId, pr, findings: opts.findings ?? [] }) as Recorded;
    }
    return undefined;
  };
  const storedVerdict = (roundKey: string) =>
    (sql.prepare("SELECT json_extract(payload_json, '$.roundVerdict') AS v FROM review_round WHERE round_key = ?").get(roundKey) as { v: string | null }).v;

  // 1. Sequential A-then-B split (A stored with roundVerdict: null, B with SHIP) collapses to 1 with SHIP, worst: none, and judged: true in queryReviewTokens; pnpm-lock.yaml does not block completeness.
  const sha1 = "a".repeat(40);
  const r1a = recordSplit(101, "pr101-r1a", sha1, ["src/a.ts", "src/b.ts", "pnpm-lock.yaml"], ["src/b.ts", "pnpm-lock.yaml"], "2026-12-28T10:00:00.000Z")!;
  assert.equal(storedVerdict(r1a.roundKey!), null, "half A alone has null roundVerdict before B exists");
  recordSplit(101, "pr101-r1b", sha1, ["src/a.ts", "src/b.ts", "pnpm-lock.yaml"], ["src/a.ts", "pnpm-lock.yaml"], "2026-12-28T10:05:00.000Z", { recordFindings: false });
  assert.equal(lastRound(101, sha1).number, 1, "disjoint unjudged split B stays in logical round 1");
  const r1b = call("review_findings_record", { runId: "pr101-r1b", pr: 101, findings: [] }) as Recorded;
  assert.equal(storedVerdict(r1b.roundKey!), "SHIP");
  const seqHeadless = lastRound(101);
  assert.deepEqual([seqHeadless.number, seqHeadless.result, seqHeadless.worst, seqHeadless.touches], [1, "SHIP", "none", []]);
  const tokens = (call("host_reviews", { pullRequests: [], tickets: [], tokens: { pullRequests: [{ repository: repo, number: 101 }], since: "2026-12-01T00:00:00.000Z" } }) as unknown as { tokens: { pullRequests: { rounds: number; recorded: { judged: boolean }[] }[] } }).tokens.pullRequests[0]!;
  assert.deepEqual([tokens.rounds, tokens.recorded.map((entry) => entry.judged)], [1, [true]]);
  const merged = call("host_merge_reviews", { pullRequests: [{ repository: repo, number: 101, head: sha1, targetBranch: "main", mergeBase: "c".repeat(40), baseTip: "c".repeat(40) }] }) as unknown as { round: ReviewRound }[];
  assert.equal(merged[0]!.round.number, 1, "mergeDisplayRound agrees on logical round count");

  // 2. 3-way split: incomplete {a}+{b} fails closed as 2, pending unjudged {c} stays 1 (not 3), and recorded {a}+{b}+{c} collapses to 1.
  const sha3Way = "b".repeat(40), threeFiles = ["src/a.ts", "src/b.ts", "src/c.ts"];
  recordSplit(102, "pr102-a", sha3Way, threeFiles, ["src/b.ts", "src/c.ts"], "2026-12-28T10:00:00.000Z");
  recordSplit(102, "pr102-b", sha3Way, threeFiles, ["src/a.ts", "src/c.ts"], "2026-12-28T10:05:00.000Z", { recordFindings: false });
  assert.equal(lastRound(102, sha3Way).number, 2, "incomplete unjudged 2-of-3 split fails closed as 2");
  assert.equal(call("review_findings_record", { runId: "pr102-b", pr: 102, findings: [] }).status, "recorded");
  assert.equal(lastRound(102).number, 2, "incomplete recorded 2-of-3 split fails closed as 2");
  recordSplit(102, "pr102-c", sha3Way, threeFiles, ["src/a.ts", "src/b.ts"], "2026-12-28T10:10:00.000Z", { recordFindings: false });
  assert.equal(lastRound(102, sha3Way).number, 1, "pending unjudged 3rd slice completes logical round 1 instead of bumping to 3");
  assert.equal(call("review_findings_record", { runId: "pr102-c", pr: 102, findings: [] }).status, "recorded");
  assert.equal(lastRound(102).number, 1, "complete 3-way disjoint split collapses to 1");

  // 3. Overlap, mismatched universe, targetBranch, mergeBase, different commits, all-failed half, direct rounds, missing filesNotInPatch, malformed $.runs, and non-SHA refs all fail closed as 2.
  for (const [pr, runA, runB] of [
    [103, ["c".repeat(40), threeFiles, ["src/c.ts"], {}], ["c".repeat(40), threeFiles, ["src/a.ts"], {}]],
    [104, ["d".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], {}], ["d".repeat(40), ["src/b.ts", "src/c.ts"], ["src/c.ts"], {}]],
    [105, ["e".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], { targetBranch: "main" }], ["e".repeat(40), ["src/a.ts", "src/b.ts"], ["src/a.ts"], { targetBranch: "release" }]],
    [106, ["f".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], { mergeBase: "1".repeat(40) }], ["f".repeat(40), ["src/a.ts", "src/b.ts"], ["src/a.ts"], { mergeBase: "2".repeat(40) }]],
    [107, ["1".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], {}], ["2".repeat(40), ["src/a.ts", "src/b.ts"], ["src/a.ts"], {}]],
    [112, ["3".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], {}], ["3".repeat(40), ["src/a.ts", "src/b.ts"], ["src/a.ts"], { unavailable: true }]],
  ] as const) {
    recordSplit(pr, `pr${pr}-a`, runA[0], runA[1], runA[2], "2026-12-28T10:00:00.000Z", runA[3]);
    recordSplit(pr, `pr${pr}-b`, runB[0], runB[1], runB[2], "2026-12-28T10:05:00.000Z", runB[3]);
    assert.equal(lastRound(pr).number, 2, `pr ${pr} must fail closed as 2 rounds`);
  }
  assert.equal(call("review_record", { ...prRound("pr-108-a", 108), repo, targetRef: "a".repeat(40), changedFiles: ["src/a.ts"] }).status, "recorded");
  assert.equal(call("review_record", { ...prRound("pr-108-b", 108), repo, targetRef: "a".repeat(40), changedFiles: ["src/b.ts"] }).status, "recorded");
  assert.equal(lastRound(108).number, 2, "direct review_record rounds without stored runs never collapse");

  const r109a = recordSplit(109, "pr109-a", "4".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], "2026-12-28T10:00:00.000Z")!;
  recordSplit(109, "pr109-b", "4".repeat(40), ["src/a.ts", "src/b.ts"], ["src/a.ts"], "2026-12-28T10:05:00.000Z");
  assert.equal(lastRound(109).number, 1);
  sql.prepare("UPDATE review_panel_run SET body_json = json_remove(body_json, '$.filesNotInPatch') WHERE run_id = ?").run("pr109-a");
  assert.equal(lastRound(109).number, 2, "missing filesNotInPatch fails closed");
  sql.prepare("UPDATE review_round SET payload_json = json_set(payload_json, '$.runs', 'not-an-array') WHERE round_key = ?").run(r109a.roundKey!);
  assert.equal(lastRound(109).number, 2, "malformed string $.runs fails closed without throwing");

  recordSplit(113, "pr113-a", "0".repeat(40), ["src/a.ts", "src/b.ts"], ["src/b.ts"], "2026-12-28T10:00:00.000Z");
  recordSplit(113, "pr113-b", "0".repeat(40), ["src/a.ts", "src/b.ts"], ["src/a.ts"], "2026-12-28T10:05:00.000Z");
  assert.equal(lastRound(113).number, 1);
  sql.prepare("UPDATE review_panel_run SET commit_id = 'my-branch' WHERE run_id IN ('pr113-a', 'pr113-b')").run();
  sql.prepare("UPDATE review_round SET target_ref = 'my-branch' WHERE json_extract(payload_json, '$.pr') = 113").run();
  assert.equal(lastRound(113).number, 2, "isolated non-40-hex commit ref fails closed");

  // 4. Headless queryLastRounds AND mergeDisplayRound fallback aggregate HOLD, worst, and touches across A(HOLD) + B(SHIP).
  const shaHold = "5".repeat(40);
  const r110a = recordSplit(110, "pr110-a", shaHold, ["src/a.ts", "src/b.ts"], ["src/b.ts"], "2026-12-28T10:00:00.000Z", {
    verdict: "HOLD",
    findings: [{ severity: "high", summary: "Auth bypass", locations: ["src/a.ts:1"], foundBy: "sonnet", corroboratedBy: [], assessment: "accepted", critical: false, touches: ["security"] }],
  })!;
  const r110b = recordSplit(110, "pr110-b", shaHold, ["src/a.ts", "src/b.ts"], ["src/a.ts"], "2026-12-28T10:05:00.000Z", { verdict: "SHIP", findings: [] })!;
  sql.prepare("UPDATE review_round SET payload_json = json_set(payload_json, '$.roundVerdict', 'SHIP') WHERE round_key = ?").run(r110b.roundKey!);
  assert.deepEqual([storedVerdict(r110a.roundKey!), storedVerdict(r110b.roundKey!)], ["HOLD", "SHIP"]);
  const agg = lastRound(110);
  assert.deepEqual([agg.number, agg.result, agg.worst, agg.touches], [1, "HOLD", "high", ["security"]]);
  const fallback = call("host_merge_reviews", { pullRequests: [{ repository: repo, number: 110, head: "9".repeat(40), targetBranch: "main", mergeBase: "c".repeat(40), baseTip: "c".repeat(40) }] }) as unknown as { round: ReviewRound }[];
  assert.deepEqual([fallback[0]!.round.number, fallback[0]!.round.result, fallback[0]!.round.worst, fallback[0]!.round.touches], [1, "HOLD", "high", ["security"]]);

  // 5. Split R1/R2/R3 across 3 commits count as 3 logical rounds (not 6).
  for (const [index, char] of (["6", "7", "8"] as const).entries()) {
    const commit = char.repeat(40);
    recordSplit(111, `pr111-r${index + 1}a`, commit, ["src/a.ts", "src/b.ts"], ["src/b.ts"], `2026-12-28T11:${String(index * 10).padStart(2, "0")}:00.000Z`);
    recordSplit(111, `pr111-r${index + 1}b`, commit, ["src/a.ts", "src/b.ts"], ["src/a.ts"], `2026-12-28T11:${String(index * 10 + 5).padStart(2, "0")}:00.000Z`);
    assert.equal(lastRound(111).number, index + 1);
  }
});

void test("mixed-version split runs on the same head still count as one logical round", (context) => {
  const { sql, call } = storeCalls(context);
  const repo = "owner/repo", head = "3".repeat(40);
  const slice = (runId: string, filesNotInPatch: string[], startedAt: string, reviewServiceVersion?: string) =>
    call("review_run_record", panelRun({
      runId, commit: head, changedFiles: ["src/a.ts", "src/b.ts"], filesNotInPatch,
      ...(reviewServiceVersion === undefined ? {} : { reviewServiceVersion }),
      pullRequest: { repository: repo, number: 401 },
      seats: [panelSeat(sol, "VERDICT: SHIP", { startedAt }), panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "sonnet", startedAt })],
      setUp: [{ seatId: sol, state: "set-up" }, { seatId: "sonnet", state: "set-up" }],
    })).status;
  assert.equal(slice("mixed-a", ["src/b.ts"], "2026-12-28T10:00:00.000Z", "0.0.9"), "recorded");
  assert.equal(slice("mixed-b", ["src/a.ts"], "2026-12-28T10:05:00.000Z"), "recorded");
  assert.equal(call("review_findings_record", { runId: "mixed-a", pr: 401, findings: [] }).status, "recorded");
  assert.equal(call("review_findings_record", { runId: "mixed-b", pr: 401, findings: [] }).status, "recorded");
  const versions = (sql.prepare("SELECT review_service_version AS version FROM review_round").all() as { version: string | null }[])
    .map(({ version }) => version).sort((left, right) => String(left).localeCompare(String(right)));
  assert.deepEqual(versions, ["0.0.9", null], "one stamped slice and one unversioned slice");
  const round = (call("host_reviews", { pullRequests: [{ repository: repo, number: 401, head }], tickets: [] }).pullRequests as unknown as { round: { number: number } | null }[])[0]!.round!;
  assert.equal(round.number, 1);
});

void test("review documents are deterministic and hash their exact UTF-8 bytes", (context) => {
  const { open, read } = fixture(context);
  const writer = open();
  const original = { ...input, repo: "example/repo", pr: 12, findings: [{
    id: "proof-finding", summary: "Résumé proof", assessment: "false_positive", severity: "low",
    foundBy: input.census[0]!.seatId, corroboratedBy: [], locations: [], reason: "Already verified by the caller",
  }] } as const;
  const recorded = writer.recordRound(original, timestamp);
  assert.ok(recorded.ok, JSON.stringify(recorded));
  const document = read().readAidbReviewDocument(recorded.roundKey);
  assert.ok(document);
  assert.deepEqual(read().readAidbReviewDocument(recorded.roundKey), document);
  assert.match(document.path, /^_global\/example\/repo\/pr-reviews\/[a-f0-9]{64}-pr-review\.md$/u);
  assert.equal(document.sha256, createHash("sha256").update(Buffer.from(document.markdown)).digest("hex"));
  assert.match(document.markdown, /kind: pr-review[\s\S]+https:\/\/github.com\/example\/repo\/pull\/12[\s\S]+Résumé proof[\s\S]+Already verified by the caller/u);
});

void test("AIDB receipts survive a revision-two database reopen and can be replaced", (context) => {
  const { open, read, sql } = fixture(context);
  sql.exec(`CREATE TABLE review_aidb_publication (
    round_key TEXT PRIMARY KEY REFERENCES review_round(round_key) ON DELETE CASCADE,
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json))
  ) STRICT`);
  const writer = open();
  const recorded = writer.recordRound(input, timestamp);
  assert.ok(recorded.ok);
  const { roundKey } = recorded;
  const failed = { status: "failed", error: "Corpus unavailable", attemptedAt: timestamp } as const;
  const published = { status: "published", path: "_global/example/repo/pr-reviews/proof-pr-review.md",
    sha256: "a".repeat(64), publishedAt: timestamp } as const;
  assert.equal(read().readRound(roundKey)?.aidbReview, undefined);
  assert.equal(writer.queueAidbPublication(roundKey), true);
  assert.deepEqual(read().pendingAidbPublications(), [roundKey]);
  assert.equal(read().readRound(roundKey)?.aidbReview, undefined);
  writer.recordAidbPublication(roundKey, failed);
  writer.close();
  assert.deepEqual(read().readRound(roundKey)?.aidbReview, failed);
  const reopened = open();
  assert.equal(reopened.queueAidbPublication(roundKey), true);
  reopened.recordAidbPublication(roundKey, published);
  assert.equal(reopened.queueAidbPublication(roundKey), false);
  reopened.close();
  assert.deepEqual(read().readRound(roundKey)?.aidbReview, published);
  const rows = read().queryRounds({ roundKey }, timestamp);
  assert.ok(!("status" in rows));
  assert.deepEqual(rows[0]?.aidbReview, published);
});

void test("an effort change keeps one vote and its open HOLD", () => {
  const runs = [countRun("earlier", [["sonnet", "HOLD"]]),
    countRun("later", [["review.claude.max.claude-sonnet-5-6", "SHIP"], [sol, "SHIP"]])];
  const result = counted(runs);
  assert.equal(result.reviewers.filter((reviewer) => reviewer.reviewer === "sonnet").length, 1);
  assert.equal(result.reviewers.find((reviewer) => reviewer.reviewer === "sonnet")?.effective, "HOLD");
  assert.deepEqual(result.reviewers.find((reviewer) => reviewer.reviewer === "sonnet")?.runs.map(({ runId }) => runId), ["earlier", "later"]);
  assert.deepEqual(result.openHolds, [{ machine: "one", runId: "earlier", reviewer: "sonnet" }]);
  const old = counted([countRun("old", [["codex-exec-review", "HOLD"], ["codex-gpt-6.1-sol", "SHIP"]])]);
  assert.equal(old.reviewers.filter((reviewer) => reviewer.reviewer === "codex").length, 1);
  assert.deepEqual(old.own, { ship: 0, hold: 1 });
  for (const [first, second] of [["grok-4.6", "grok-4.7"], ["glm-5.3", "glm-5.4"]] as const)
    assert.equal(sameReviewer(first, second), true);
  assert.equal(sameReviewer("grok-4.7", "review.gateway.high.grok-4.7"), true);
});

void test("a Muse reviewer added in Settings can record a typed refusal", (context) => {
  const { open } = fixture(context);
  const seatId = "review.muse.max.muse-wonder-2.0";
  const seat = { seatId, inspected: [], outcome: { status: "signed_out" as const, reason: "Muse could not review" },
    startedAt: timestamp, durationMs: 1, durationSource: "measured" as const, timedOut: false };
  const round = { version: 11, repo: "test", correlationId: "added-muse", targetRef: "head", changedFiles: [], findings: [],
    selectedSeatIds: [seatId], census: [seat] };
  assert.equal(open().recordRound(round, timestamp).ok, true);
});

void test("setup counts an enabled Muse reviewer", () => {
  const at = "2026-12-28T00:00:00.000Z";
  const setup = [{ ...reported(at, sol, "musewonder-1.0"), enabledOnly: true as const }];
  assert.equal(companiesNowOf(setup).state, "several");
  const result = counted([countRun("r1", [[sol, "SHIP"], ["musewonder-1.0", "SHIP"]])], { setUp: setup });
  assert.equal(result.size, "full");
  assert.deepEqual(companiesNowOf([{ ...reported(at, sol), enabledOnly: true as const, reviewers: [
    { seatId: sol, state: "set-up" }, { seatId: "musewonder-1.0", state: "not-set-up" },
  ] }]),
    { state: "one", line: "Reduced: only Codex reviews." });
});

void test("setup does not require an off reviewer when two companies are set up", () => {
  const at = "2026-12-28T00:00:00.000Z";
  const setup = [reported(at, sol, "sonnet", glm),
    { ...reported("2026-12-28T01:00:00.000Z", sol, "sonnet"), enabledOnly: true as const }];
  const result = counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]])], { setUp: setup });
  assert.equal(result.size, "full");
  assert.ok(!result.fullMissing?.some((reason) => reason.includes("glm")));
});

void test("a stored setup preserves the enabled full list for counting", (context) => {
  const { call } = storeCalls(context);
  const run = panelRun({
    seats: [panelSeat(sol, "VERDICT: SHIP", { askedModel: "gpt-6.2-sol" }),
      panelSeat("musewonder-1.0", "VERDICT: SHIP", { askedModel: "muse-wonder-1.0" })],
    setUp: [sol, "musewonder-1.0"].map((seatId) => ({ seatId, state: "set-up" })), enabledOnly: true,
  });
  assert.equal(call("review_run_record", run).status, "recorded");
  const result = call("review_run_read", { repository: "owner/repo", commit: "a".repeat(40) });
  assert.equal((result.count as unknown as ReturnType<typeof countReview>).size, "full");
  const setup = call("review_set_up_record", { runId: "setup-full", at: new Date().toISOString(),
    setUp: [sol, "musewonder-1.0"].map((seatId) => ({ seatId, state: "set-up" })), enabledOnly: true }) as unknown as { companies: { state: string } };
  assert.equal(setup.companies.state, "several");
});

void test("an approach check retains the settings and model that answered", (context) => {
  const { record, stored } = approachStore(context);
  const modelSettings = { source: "host", revision: "a".repeat(64), readAt: timestamp };
  const seats = [{ ...word("codex"), askedModel: "gpt-6.2-sol", askedEffort: "max", observedModel: "gpt-6.2-sol" }];
  assert.equal(record({ modelSettings, seats }).status, "recorded");
  const check = stored("CAI-1")[0] as unknown as { modelSettings: unknown; reviewers: unknown };
  assert.deepEqual(check.modelSettings, modelSettings);
  assert.deepEqual(check.reviewers, [{ seatId: "codex", askedModel: "gpt-6.2-sol", askedEffort: "max", observedModel: "gpt-6.2-sol" }]);
});

void test("a stored run returns its settings and reviewer model evidence", (context) => {
  const { call } = storeCalls(context);
  const modelSettings = { source: "saved-copy", revision: "b".repeat(64), readAt: timestamp };
  const seats = [panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "claude-sonnet-5-6", askedEffort: "high", observedModel: "claude-sonnet-5-6" })];
  assert.equal(call("review_run_record", panelRun({ modelSettings, seats })).status, "recorded");
  const result = call("review_run_read", { machine: "one", runId: "panel-run-1" }).run as unknown as {
    modelSettings: unknown; seats: { askedModel: string; askedEffort: string; observedModel: string }[] };
  assert.deepEqual(result.modelSettings, modelSettings);
  assert.deepEqual([result.seats[0]?.askedModel, result.seats[0]?.askedEffort, result.seats[0]?.observedModel],
    ["claude-sonnet-5-6", "high", "claude-sonnet-5-6"]);
});

void test("an added reviewer keeps one vote across efforts and its HOLD can be declined", () => {
  const first = "review.gateway.high.grok-4.8";
  const second = "review.gateway.max.grok-4.8";
  const runs = [countRun("earlier", [[first, "HOLD"]]), countRun("later", [[second, "SHIP"], ["sonnet", "SHIP"]])];
  const result = counted(runs);
  assert.equal(result.reviewers.filter((reviewer) => reviewer.company === "xai").length, 1);
  assert.equal(result.reviewers.find((reviewer) => reviewer.company === "xai")?.effective, "HOLD");
  assert.equal(result.reviewers.find((reviewer) => reviewer.company === "xai")?.runs.length, 2);
  const name = result.reviewers.find((reviewer) => reviewer.company === "xai")?.reviewer;
  assert.equal(name, "reviewer.gateway.grok-4.8");
  assert.ok(name && sameReviewer(name, second));
  assert.deepEqual(counted(runs, { rounds: [judged(runs, { declinedHolds: [
    { machine: "one", runId: "earlier", reviewer: name, reason: "declined" },
  ] })] }).openHolds, []);
});

void test("a stored run counts and shows a reviewer added in Settings", (context) => {
  const { call } = storeCalls(context);
  const added = "review.gateway.high.grok-4.8";
  const run = panelRun({ seats: [panelSeat(added, "VERDICT: SHIP", { askedModel: "grok-4.8", askedEffort: "high" }),
    panelSeat("sonnet", "VERDICT: SHIP", { askedModel: "claude-sonnet-5-6", askedEffort: "high" })],
  setUp: [added, "sonnet"].map((seatId) => ({ seatId, state: "set-up" })), enabledOnly: true });
  assert.equal(call("review_run_record", run).status, "recorded");
  const read = call("review_run_read", { repository: "owner/repo", commit: "a".repeat(40) });
  const count = read.count as unknown as ReturnType<typeof countReview>;
  assert.equal(count.reviewers.find((reviewer) => reviewer.reviewer === "reviewer.gateway.grok-4.8")?.company, "xai");
  assert.equal(count.size, "full");
  assert.equal((read.runs as unknown as { seats: { seatId: string }[] }[])[0]?.seats[0]?.seatId, added);
});

void test("a stored review round returns settings and requested model evidence", (context) => {
  const { open, read } = fixture(context);
  const modelSettings = { source: "host" as const, revision: "a".repeat(64), readAt: timestamp };
  const result = open().recordRound({ repo: "test", correlationId: "settings-round", targetRef: "head", changedFiles: [], findings: [],
    modelSettings, fastSeatIds: ["sonnet"], census: [{ seatId: "sonnet", askedModel: "claude-sonnet-5-6", askedEffort: "high", inspected: [],
      outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null, observedModel: "claude-sonnet-5-6" } }] }, timestamp);
  assert.equal(result.ok, true);
  const rows = read().queryRounds({ repo: "test" }, timestamp);
  assert.ok(Array.isArray(rows));
  const seat = rows.find((row) => row.seat === "sonnet") as unknown as Record<string, unknown>;
  assert.deepEqual([seat.modelSettings, seat.fastSeatIds, seat.askedModel, seat.askedEffort, seat.observedModel],
    [modelSettings, ["sonnet"], "claude-sonnet-5-6", "high", "claude-sonnet-5-6"]);
});

void test("the parser keeps a second reviewer optional when its effort changes", () => {
  const at = "2026-12-28T00:00:00.000Z";
  const opus = "review.claude.max.claude-opus-5-6";
  const setup = [{ ...reported(at, sol, "sonnet", opus), enabledOnly: true as const }];
  const result = counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"]])], { setUp: setup });
  assert.equal(result.size, "full");
  assert.ok(!result.fullMissing?.some((reason) => reason.includes("opus")));
});

void test("an added reviewer with an unknown company still casts its vote", (context) => {
  const added = "review.gateway.high.unlisted-model-4";
  const at = "2026-12-28T00:00:00.000Z";
  const setup = [{ ...reported(at, sol, "sonnet", added), enabledOnly: true as const }];
  const result = counted([countRun("r1", [[sol, "SHIP"], ["sonnet", "SHIP"], [added, "HOLD"]])], { setUp: setup });
  assert.equal(result.result, "passed");
  assert.deepEqual(result.own, { ship: 2, hold: 1 });
  assert.equal(result.reviewers.find((reviewer) => reviewer.reviewer === "reviewer.gateway.unlisted-model-4")?.company, null);
  const uncertain = [{ ...reported(at, sol, added), enabledOnly: true as const }];
  assert.equal(companiesNowOf(uncertain).state, "unknown");
  assert.equal(counted([countRun("r2", [[sol, "SHIP"], [added, "SHIP"]])], { setUp: uncertain }).result, "no-result");
  const { call, read } = storeCalls(context);
  const timed = { durationSource: "measured", timedOut: false };
  assert.equal(call("review_run_record", panelRun({ seats: [
    panelSeat(sol, "VERDICT: SHIP", { ...timed, askedModel: "gpt-6.2-sol" }),
    panelSeat("sonnet", "VERDICT: SHIP", { ...timed, askedModel: "claude-sonnet-5-6" }),
    panelSeat(added, "VERDICT: HOLD", { ...timed, askedModel: "unlisted-model-4" }),
  ], setUp: setup[0]!.reviewers, enabledOnly: true })).status, "recorded");
  const round = call("review_findings_record", { runId: "panel-run-1", findings: [] }) as Recorded;
  assert.equal(round.status, "recorded");
  const document = read().readAidbReviewDocument(round.roundKey!);
  assert.ok(document);
  assert.match(document.markdown, /## Counted reviewers[\s\S]*\| reviewer\.gateway\.unlisted-model-4 \| Unknown \|/u);
});

void test("hydrogen keeps its recorded name when Helium answers", () => {
  const helium = [countRun("helium", [["hydrogen-agy", "HOLD", { observedModel: "gemini-helium-medium" }]])];
  const result = counted(helium);
  assert.equal(result.reviewers[0]?.reviewer, "gemini-helium");
  assert.equal(result.openHolds[0]?.reviewer, "gemini-hydrogen");
  assert.deepEqual(counted(helium, { rounds: [judged(helium, { declinedHolds: [
    { machine: "one", runId: "helium", reviewer: "gemini-hydrogen", reason: "declined" },
  ] })] }).openHolds, []);
  const setup = [reported("2026-12-28T00:00:00.000Z", "neon-agy", "hydrogen-agy")];
  const google = [countRun("google", [["neon-agy", "SHIP", { askedModel: "gemini-4-neon" }],
    ["hydrogen-agy", "SHIP", { observedModel: "gemini-helium-medium" }]])];
  assert.equal(counted(google, { setUp: setup }).size, "full");
});

void test("Helium HOLDs can be declined through findings by seat or recorded name", (context) => {
  const { call } = storeCalls(context);
  for (const runId of ["helium-seat", "helium-name"]) {
    assert.equal(call("review_run_record", panelRun({ runId, seats: [panelSeat("hydrogen-agy", "VERDICT: HOLD", {
      askedModel: "gemini-helium", observedModel: "gemini-helium-medium", durationSource: "measured", timedOut: false,
    })] })).status, "recorded");
    const read = call("review_run_read", { repository: "owner/repo", commit: "a".repeat(40) });
    const count = read.count as unknown as ReturnType<typeof countReview>;
    const printed = count.openHolds.find((hold) => hold.runId === runId)?.reviewer;
    assert.equal(printed, "gemini-hydrogen");
    const reviewer = runId === "helium-seat" ? "hydrogen-agy" : printed;
    const recorded = call("review_findings_record", { runId, findings: [], declinedHolds: [{ reviewer, reason: "declined" }] }) as Recorded;
    assert.equal(recorded.status, "recorded", JSON.stringify(recorded));
    assert.deepEqual(recorded.count?.openHolds, []);
  }
});

void test("old setup reports retain answers while enabled reports replace them", () => {
  const old = reported("2026-12-28T00:00:00.000Z", sol);
  const later = reported("2026-12-28T01:00:00.000Z", "sonnet");
  assert.equal(companiesNowOf([old, later]).state, "several");
  assert.equal(companiesNowOf([old, { ...later, enabledOnly: true }]).state, "one");
  const uncertain = { ...later, enabledOnly: true as const, reviewers: [{ seatId: "sonnet", state: "unknown" as const }] };
  assert.equal(companiesNowOf([old, uncertain]).state, "one");
  assert.equal(companiesNowOf([old, { ...reported("2026-12-28T02:00:00.000Z"), enabledOnly: true }]).state, "none");
});

void test("a derived approach ID is unknown to review counting", () => {
  const id = "approach.claude.max.claude-opus-5-6";
  const result = counted([countRun("approach", [[id, "HOLD"]])]);
  assert.deepEqual(result.reviewers, []);
  assert.equal(sameReviewer(id, id), false);
});

void test("a pinned approach ID is unknown to review counting", () => {
  const id = "claude-fable";
  const result = counted([countRun("approach", [[id, "HOLD"]])]);
  assert.deepEqual(result.reviewers, []);
  assert.equal(sameReviewer(id, id), false);
});

void test("an empty enabled setup clears earlier uncertainty", () => {
  const unknown = { ...reported("2026-12-28T00:00:00.000Z"), machine: "two", enabledOnly: true as const,
    reviewers: [{ seatId: sol, state: "unknown" as const }] };
  const empty = { ...reported("2026-12-28T01:00:00.000Z"), machine: "two", enabledOnly: true as const };
  assert.equal(companiesNowOf([reported("2026-12-28T00:00:00.000Z", "sonnet"), unknown, empty]).state, "one");
});

void test("an unknown enabled setup preserves an earlier empty setup", () => {
  const empty = { ...reported("2026-12-28T00:00:00.000Z"), machine: "two", enabledOnly: true as const };
  const unknown = { ...reported("2026-12-28T01:00:00.000Z"), machine: "two", enabledOnly: true as const,
    reviewers: [{ seatId: sol, state: "unknown" as const }] };
  assert.equal(companiesNowOf([reported("2026-12-28T00:00:00.000Z", "sonnet"), empty, unknown]).state, "one");
});

void test("a conventions answer cannot clear an unknown enabled setup", () => {
  const earlier = { ...reported("2026-12-28T00:00:00.000Z", sol), machine: "two", enabledOnly: true as const };
  const later = { ...reported("2026-12-28T01:00:00.000Z"), machine: "two", enabledOnly: true as const,
    reviewers: [{ seatId: sol, state: "unknown" as const }, { seatId: "conventions", state: "set-up" as const }] };
  const setup = [reported("2026-12-28T00:00:00.000Z", "sonnet"), earlier, later];
  const result = counted([countRun("r1", [["sonnet", "SHIP"], ["claude-opus", "SHIP"]])], { setUp: setup });
  assert.equal(result.result, "no-result");
});

void test("an enabled Hydrogen seat makes a Helium vote eligible", () => {
  const setup = [{ ...reported("2026-12-28T00:00:00.000Z"), enabledOnly: true as const,
    reviewers: ["hydrogen-agy", "sonnet", sol].map((seatId) => ({ seatId, state: "not-set-up" as const })) }];
  const run = countRun("helium-enabled", [["hydrogen-agy", "SHIP", { observedModel: "gemini-helium-medium" }],
    ["sonnet", "SHIP"], [sol, "SHIP"]]);
  assert.equal(counted([run], { setUp: setup }).size, "full");
});

void test("conventions does not offer a company in an enabled setup", () => {
  const setup = [{ ...reported("2026-12-28T00:00:00.000Z", sol, "conventions"), enabledOnly: true as const }];
  assert.deepEqual(companiesNowOf(setup), { state: "one", line: "Reduced: only Codex reviews." });
});

void test("findings and round corrections retain review model evidence", (context) => {
  const { store, decide, active } = decisionStore(context);
  const modelSettings = { source: "host", revision: "a".repeat(64), readAt: timestamp };
  store({ modelSettings, fastSeatIds: [sol] });
  assert.equal(decide({}).status, "recorded");
  let payload = active()[0]!.payload;
  assert.deepEqual([payload.modelSettings, payload.fastSeatIds, payload.census.find(entry => entry.seatId === "sonnet")?.askedModel],
    [modelSettings, [sol], "sonnet"]);
  assert.equal(decide({ findings: [accepted] }).status, "recorded");
  payload = active()[0]!.payload;
  assert.deepEqual([payload.modelSettings, payload.fastSeatIds, payload.census.find(entry => entry.seatId === "sonnet")?.askedModel],
    [modelSettings, [sol], "sonnet"]);
  const { open, sql } = fixture(context);
  const writer = open();
  const original = { ...input, correlationId: "evidence-original", modelSettings, fastSeatIds: ["sonnet"],
    census: input.census.map(entry => ({ ...entry, askedModel: "requested-model" })) } as ReviewRoundInput;
  const first = writer.recordRound(original, timestamp);
  assert.ok(first.ok);
  const corrected = writer.recordRound({ ...input, correlationId: "evidence-corrected", supersedesRoundKey: first.roundKey }, timestamp);
  assert.ok(corrected.ok);
  const row = sql.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(corrected.roundKey) as { payload_json: string };
  const saved = JSON.parse(row.payload_json) as ReviewRoundInput;
  assert.deepEqual([saved.modelSettings, saved.fastSeatIds, saved.census[0]?.askedModel], [modelSettings, ["sonnet"], "requested-model"]);
  const prior = { repo: "test", targetRef: "head", correlationId: "effort-before", changedFiles: [], findings: [],
    census: [{ seatId: "sonnet", askedModel: "claude-sonnet-5-6", inspected: [], outcome: { status: "unavailable", reason: "signed out" } }] } as ReviewRoundInput;
  const before = writer.recordRound(prior, timestamp);
  assert.ok(before.ok);
  const after = writer.recordRound({ ...prior, correlationId: "effort-after", supersedesRoundKey: before.roundKey,
    census: [{ ...prior.census[0]!, seatId: "review.claude.max.claude-sonnet-5-6", askedModel: undefined }] }, timestamp);
  assert.ok(after.ok);
  const revised = sql.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(after.roundKey) as { payload_json: string };
  assert.equal((JSON.parse(revised.payload_json) as ReviewRoundInput).census[0]?.askedModel, "claude-sonnet-5-6");
});

void test("fast reviewer lists reject empty and canonicalize aliases", (context) => {
  const { open, sql } = fixture(context);
  const writer = open();
  const sent = { repo: "owner/repo", correlationId: "fast-list", targetRef: "head", changedFiles: [], findings: [],
    census: [{ seatId: "sonnet", outcome: { status: "unavailable", reason: "signed out" }, inspected: [] }] };
  assert.equal(roundInput.safeParse({ ...sent, fastSeatIds: ["sonnet"] }).success, true);
  assert.equal(roundInput.safeParse({ ...sent, fastSeatIds: [] }).success, false);
  assert.equal(writer.recordRound({ ...input, fastSeatIds: [] }, timestamp).ok, false);
  assert.equal(writer.recordRound({ ...input, fastSeatIds: [""] }, timestamp).ok, false);
  const result = writer.recordRound({ ...input, fastSeatIds: ["muse-wonder-1.0"] }, timestamp);
  assert.ok(result.ok);
  const row = sql.prepare("SELECT payload_json FROM review_round WHERE round_key = ?").get(result.roundKey) as { payload_json: string };
  assert.deepEqual((JSON.parse(row.payload_json) as ReviewRoundInput).fastSeatIds, ["musewonder-1.0"]);
});

const grok5Review = "review.grok-5.v1";
const grok5Approach = "approach.grok-5.v1";

void test("Grok 5 without a verdict leaves review minimums unchanged", () => {
  const at = "2026-12-28T00:00:00.000Z";
  const companies = [sol, "sonnet", glm, "kimi-k3.1-pro-gw"];
  for (const otherCount of [2, 3, 4]) {
    const others = companies.slice(0, otherCount);
    const setup = { ...reported(at, ...others), enabledOnly: true as const };
    const votes = others.map((seat) => [seat, "SHIP"] as const);
    const baseline = counted([countRun("round", votes)], { setUp: [setup] });
    assert.deepEqual([baseline.result, baseline.size], ["passed", "full"]);
    for (const [state, status] of [
      ["left-out-for-author", "unavailable"], ["set-up", "harness_error"], ["set-up", "no_output"],
      ["set-up", "reviewed"], ["unknown", "unavailable"], ["not-set-up", "unavailable"],
    ] as const) {
      const withGrok = { ...setup, reviewers: [...setup.reviewers, { seatId: grok5Review, state }] };
      const absent: Seats[number] = [grok5Review, null, { status }];
      const actual = counted([countRun("round", [...votes, absent])], { setUp: [withGrok] });
      assert.deepEqual(actual, baseline, `${otherCount} companies, ${state}, ${status}`);
    }
  }
  const solo = reported(at, sol, "codex-gpt-6.1-terra");
  const withGrok = reported(at, sol, "codex-gpt-6.1-terra", grok5Review);
  const run = countRun("alone", [[sol, "SHIP"], ["codex-gpt-6.1-terra", "SHIP"]]);
  const baseline = counted([run], { setUp: [solo] });
  assert.deepEqual([baseline.result, baseline.size, baseline.oneCompany], ["passed", "full", true]);
  assert.deepEqual(counted([run], { setUp: [withGrok] }), baseline);
  assert.deepEqual(companiesNowOf([withGrok]), companiesNowOf([solo]));
  const silentRun = (seats: Seats) => countRun("unrecorded", seats, { changedFiles: [] });
  assert.deepEqual(counted([run, silentRun([[grok5Review, null, { status: "reviewed" }]])], { setUp: [withGrok], rounds: [judged([run])] }),
    counted([run], { setUp: [solo], rounds: [judged([run])] }));
  const setUp = [reported(at, sol, "sonnet", glm, grok5Review)];
  const threeReaders = countRun("answered", [[sol, "SHIP"], ["sonnet", "SHIP"], [grok5Review, "SHIP"]]);
  assert.equal(counted([threeReaders], { setUp }).size, "full");
});

void test("Grok 5 votes independently of the older Grok reviewer and its HOLD can be declined", (context) => {
  const { call, sql } = storeCalls(context);
  const commit = "a".repeat(40);
  const runId = "grok-hold";
  const seats = [panelSeat(sol, "VERDICT: SHIP", { askedModel: "sol" }),
    panelSeat("sonnet", "VERDICT: HOLD", { askedModel: "sonnet" }),
    panelSeat("grok-4.7", "VERDICT: SHIP", { askedModel: "grok-4.7" }), panelSeat(grok5Review, "VERDICT: HOLD")];
  const record = (extra: object) => call("review_run_record", panelRun(extra));
  const decide = (runId: string, declinedHolds: readonly object[] = []) =>
    call("review_findings_record", { runId, findings: [], declinedHolds }) as Recorded;
  assert.equal(record({ runId, seats }).status, "recorded");
  const held = decide(runId).count;
  assert.equal(held?.result, "held");
  assert.deepEqual(held?.own, { ship: 2, hold: 2 });
  assert.ok(held?.openHolds.some(({ reviewer }) => reviewer === "grok-5"));
  const declined = decide(runId, [{ reviewer: "grok-5", reason: "declined" }]).count;
  assert.equal(declined?.result, "passed");
  assert.deepEqual(declined?.counted, { ship: 2, hold: 1 });

  const shipRun = "grok-ship";
  assert.equal(record({ runId: shipRun, commit: "f".repeat(40),
    seats: [seats[0], seats[2], panelSeat(grok5Review, "VERDICT: SHIP")] }).status, "recorded");
  assert.deepEqual(decide(shipRun).count?.counted, { ship: 3, hold: 0 });
  assert.equal((call("review_run_read", { repository: "owner/repo", commit }).count as unknown as ReturnType<typeof countReview>).version, 9);

  const grokCommit = "e".repeat(40);
  const onlyGrok = { machine: "one", runId: "only-grok" };
  const silentGrok = { machine: "one", runId: "silent-grok" };
  assert.equal(record({ runId: onlyGrok.runId, commit: grokCommit, seats: [panelSeat(grok5Review, "VERDICT: SHIP")] }).status, "recorded");
  assert.equal(record({ runId: silentGrok.runId, commit: grokCommit, seats: [panelSeat(grok5Review, "No verdict")] }).status, "recorded");
  const unrecorded = call("review_run_read", { repository: "owner/repo", commit: grokCommit }).count as unknown as ReturnType<typeof countReview>;
  assert.deepEqual(unrecorded.unrecordedRuns, [onlyGrok]);
  assert.deepEqual([...readStoredRunSlices(sql, [onlyGrok, silentGrok]).values()].map(({ runId }) => runId), [onlyGrok.runId]);
  assert.equal(decide(onlyGrok.runId).status, "recorded");
  for (const seat of ["Grok 5", grok5Review]) {
    assert.deepEqual(queryLiveScorecard(sql, { seat }).seats.map((entry) => entry.seat), [grok5Review]);
  }
});

void test("older stored Grok seat IDs still count as one reviewer", (context) => {
  const { call } = storeCalls(context);
  const runId = "old-grok";
  const seats = ["grok", "grok-4.6", "grok-4.7"].map((seatId) => panelSeat(seatId, "VERDICT: SHIP", { askedModel: seatId }));
  assert.equal(call("review_run_record", panelRun({ runId, seats })).status, "recorded");
  const recorded = call("review_findings_record", { runId, findings: [], declinedHolds: [] }) as Recorded;
  assert.equal(recorded.status, "recorded");
  assert.deepEqual(recorded.count?.reviewers.map(({ reviewer, company, models }) => [reviewer, company, models]),
    [["grok", "xai", ["grok", "grok-4.6", "grok-4.7"]]]);
  assert.deepEqual(recorded.count?.counted, { ship: 1, hold: 0 });
});

void test("review storage distinguishes author exclusion from missing setup", (context) => {
  const { call } = storeCalls(context);
  const invalid = call("review_run_record", panelRun({ runId: "excluded-glm",
    setUp: [{ seatId: glm, state: "left-out-for-author" }] }));
  assert.equal(invalid.code, "BAD_INPUT");
  assert.match(JSON.stringify(invalid), /left-out-for-author/u);
  for (const [state, reason] of [["left-out-for-author", "Left out for its author"], ["not-set-up", "Not set up"]]) {
    const runId = state;
    const setUp = [{ seatId: grok5Review, state }];
    const seats = [panelSeat(grok5Review, "", { status: "unavailable", reason })];
    assert.equal(call("review_run_record", panelRun({ runId, seats, setUp })).status, "recorded");
    const { run } = call("review_run_read", { machine: "one", runId });
    const stored = run as unknown as { setUp: unknown; seats: { verdict: unknown; reason: string }[] };
    assert.deepEqual(stored.setUp, setUp);
    assert.deepEqual([stored.seats[0]?.verdict, stored.seats[0]?.reason], [null, reason]);
  }
});

void test("an approach check excludes silent Grok 5 and counts its verdict", (context) => {
  const { record, checks, stored } = approachStore(context);
  const other = word("codex");
  const silent = noWord(grok5Approach, "no-verdict");
  const cases = [
    { seats: [other, silent], expected: ["approved", 1, 1], missing: [silent] },
    { seats: [other, word(grok5Approach, "REJECT")], expected: ["not-approved", 1, 2], missing: undefined },
    { seats: [silent], expected: ["not-approved", 0, 0], missing: [silent] },
    { seats: [other, noWord(grok5Approach, "left-out-for-author")], expected: ["approved", 1, 1],
      missing: [noWord(grok5Approach, "left-out-for-author")] },
  ];
  for (const [index, { seats, expected, missing }] of cases.entries()) {
    const [ticket, runId] = [`CAI-${index + 1}`, `grok-${index}`];
    assert.equal(record({ tickets: [ticket], runId, seats }).status, "recorded");
    assert.deepEqual(checks(ticket), [[runId, ...expected]]);
    assert.deepEqual(stored(ticket)[0]?.missing, missing);
  }
});
