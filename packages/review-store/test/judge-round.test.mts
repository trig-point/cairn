import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import ts from "typescript";
import type { ReviewHistoryOperation, ReviewHistoryResult } from "@cairn/contract/fleet";
import type { JudgeClaimReply, JudgeTerminalReceipt } from "@cairn/contract/judge-history";
import { provisionReviewAdmission, ReviewAdmission } from "@cairn/critic-harness";
import { JudgeRoundTooLargeError, type JudgeTier } from "@cairn/critic-harness/judge-execution";
import { subscriptionJudgeIdentity } from "@cairn/critic-harness/judge-identity-node";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, readJudgePreflight } from "../src/index.ts";
import { recoverSubscriptionJudgeRound, runReviewJudgeRound, type JudgeHistoryCall, type ReviewJudgeRoundOptions, type SubscriptionJudgeAdmission } from "../src/judge-round.ts";
import { loadSql } from "./support.mts";

// Requirement 22 refuses judge scoring on Windows (judge-scorer.ts resolveJudgeScorer), so the scoring path runs off Windows only.
const judgeScoringSkip = process.platform === "win32" ? "judge scoring is refused on Windows" : false;

const targetRef = `main@${"a".repeat(40)}`;
const input = { roundKey: JSON.stringify(["owner/repo", "round", targetRef]), repoRoot: join(tmpdir(), "absent-judge-checkout") };
const run = (status: string, stale = false) =>
  ({ judgeRunId: `${status}-run`, status, stale, costUsd: 0.5, costStatus: "known", costUnavailable: null, message: "done",
    ...(status === "failed" ? { failureCode: "transport_failed" } : {}) });
const judge = (result: Extract<ReviewHistoryResult, { outcome: "judge-result" }>["result"]): ReviewHistoryResult =>
  ({ outcome: "judge-result", result });
const unconfirmed: ReviewHistoryResult = { outcome: "delivery-unconfirmed" };
const unavailable: ReviewHistoryResult = { outcome: "unavailable", reason: "data-host-unavailable" };
const waitForHistoryRetry = () => Promise.resolve();

async function round(replies: ReviewHistoryResult[], roundInput: unknown = input) {
  const calls: ReviewHistoryOperation[] = [];
  let id = 0;
  const result = await runReviewJudgeRound(roundInput, (operation) => {
    calls.push(operation);
    return Promise.resolve(replies.shift() ?? assert.fail(`Unscripted ${operation.name}`));
  }, { createId: () => `id-${++id}`, waitForHistoryRetry });
  assert.deepEqual(replies, [], "every scripted reply was used");
  return { result: result as Record<string, unknown>, calls };
}

void test("reads history before any claim and returns the pinned noop or the read failure", async () => {
  const counts = judge({ ok: true, published: 2, queued: 1, suppressRecommended: 0 });
  const cases = [
    [[], { roundKey: " ", repoRoot: "." }, { code: "BAD_INPUT" }],
    [[unavailable], input, { code: "HISTORY_UNAVAILABLE", judgeRunId: null }],
    [[judge({ ok: true, runs: [run("completed")] }), judge({ ok: false, code: "STORE_ERROR", message: "partition" })], input,
      { code: "persistence_failed", message: "partition", judgeRunId: "completed-run", costUsd: 0.5 }],
    [[judge({ ok: true, runs: [run("claimed"), run("completed")] }), counts], input, { ok: true, status: "noop",
      judgeRunId: "completed-run", runStatus: "completed", costUsd: 0.5, published: 2, queued: 1, suppressRecommended: 0 }],
    [[judge({ ok: true, runs: [run("failed"), run("claimed")] })], input, { status: "noop", judgeRunId: "claimed-run", runStatus: "claimed" }],
  ] as const;
  for (const [replies, roundInput, expected] of cases) {
    const { result } = await round([...replies], roundInput);
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, result[key]])), expected);
  }
});

void test("sends one frozen claim before touching the checkout and maps every claim outcome", async () => {
  const runs = judge({ ok: true, runs: [run("claimed", true)] });
  const refused = judge({ ok: false, code: "JUDGE_CLAIM_UNAVAILABLE" });
  for (const [replies, code, judgeRunId] of [
    [[refused], "JUDGE_CLAIM_UNAVAILABLE", null],
    [[unconfirmed, refused], "JUDGE_CLAIM_IN_DOUBT", "id-1"],
    [[unconfirmed, judge({ ok: false, code: "STORE_ERROR", message: "busy" })], "JUDGE_CLAIM_IN_DOUBT", "id-1"],
    [[unconfirmed, unconfirmed, unconfirmed], "JUDGE_CLAIM_IN_DOUBT", "id-1"],
    [[unavailable, unavailable, unavailable], "HISTORY_UNAVAILABLE", null],
    [[judge({ ok: true }), unavailable, unavailable], "JUDGE_CLAIM_IN_DOUBT", "id-1"],
    [[grant(finding.locations, `main@${"b".repeat(40)}`), unavailable, unavailable], "JUDGE_CLAIM_IN_DOUBT", "id-1"],
  ] as const) {
    const { result, calls } = await round([runs, ...replies], { ...input, skip: true });
    assert.deepEqual([result.code, result.judgeRunId], [code, judgeRunId]);
    const claim = { name: "judge.claim", operationId: "id-2",
      arguments: { roundKey: input.roundKey, judgeRunId: "id-1", details: { skip: true, model: "operator-skip", effort: "none" } } };
    assert.deepEqual(calls.slice(1), replies.map(() => claim));
  }
});

void test("keeps SQLite and review storage out of the executor import graph", () => {
  const entry = new URL("../src/judge-round.ts", import.meta.url);
  const storage = new URL("../", import.meta.url).href;
  const pending = [entry];
  const visited = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file.href)) continue;
    visited.add(file.href);
    assert(file.href === entry.href || !file.href.startsWith(storage), file.href);
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      assert(!/^(?:node:)?sqlite$/u.test(fileName), file.href);
      if (fileName.startsWith(".")) pending.push(new URL(fileName, file));
      else if (fileName.startsWith("@cairn/")) {
        const built = import.meta.resolve(fileName);
        const source = built.replace(/\/dist\/(.+)\.js$/u, "/src/$1.ts");
        assert.notEqual(source, built, fileName);
        pending.push(new URL(source));
      }
    }
  }
  assert([...visited].some(path => path.endsWith("/judge-execution.ts")));
});

const timestamp = "2026-11-22T12:00:00.000Z";
const finding = { id: "finding", summary: "Recorded defect", severity: "high", locations: ["sample.ts:1:4"] } as const;
const grant = (locations: readonly string[] = finding.locations, recordedRef = targetRef) => judge({
  ok: true, status: "claimed", operationId: "id-2", judgeRunId: "id-1",
  round: { roundKey: input.roundKey, targetRef: recordedRef, findings: [{ ...finding, locations: [...locations] }] },
} satisfies JudgeClaimReply);
function receipt(status: JudgeTerminalReceipt["status"]) {
  const identity = { ok: true, operationId: "id-3", judgeRunId: "id-1", roundKey: input.roundKey } as const;
  const result: JudgeTerminalReceipt = status === "completed"
    ? { ...identity, status, judgments: 1, routings: 1, published: 1, queued: 0, suppressRecommended: 0 } : { ...identity, status };
  return judge(result);
}
const noRuns = judge({ ok: true, runs: [] });
const preflight = judge({ ok: true, status: "live", callerNodeId: "member", roundKey: input.roundKey,
  judgeRunId: "id-1", claimOperationId: "id-2" });

function executionOptions(context: TestContext, mode: "valid" | "revision" | "scorer" | "skip" = "valid"): ReviewJudgeRoundOptions {
  const directory = mkdtempSync(join(tmpdir(), "judge-round-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const registry = join(directory, "models.env");
  writeFileSync(registry, "MODEL_JUDGE=deepseek/deepseek-v4-flash-0731\nEFFORT_JUDGE=default\nPOOL_JUDGE=dollars\nBUDGET_JUDGE=0.1\n");
  let id = 0;
  const bytes = Buffer.from("const sample = true;\n");
  return { callerNodeId: "member", createId: () => `id-${++id}`, now: () => timestamp, environment: {
    MODELS_ENV: mode === "skip" ? join(directory, "absent") : registry, CRITIC_BILLING: "personal",
    CAIRN_REVIEW_OPENROUTER_BASE_URL: "https://127.0.0.1/api/v1", CAIRN_REVIEW_OPENROUTER_HEADER_FILE: registry,
  }, execution: { signal: new AbortController().signal, gate: () => Promise.reject(new Error("Unexpected subprocess")),
    unverifiedDrain: () => assert.fail("Unverified drain"),
    checkout: async (root, revision, signal, _gate, _drain, use) => {
      assert.equal(root, input.repoRoot);
      assert.equal(revision, "a".repeat(40));
      if (mode === "skip") assert.fail("Operator skip touched checkout");
      return use({ root, signal, scratch: directory, retainScratch: assert.fail,
        verify: () => mode === "revision" ? Promise.reject(new Error("HEAD mismatch")) : Promise.resolve(),
        git: (args) => Promise.resolve(args[0] === "ls-tree"
          ? Buffer.from(`100644 blob ${"b".repeat(40)} ${bytes.length}\tsample.ts\0`)
          : Buffer.concat([Buffer.from(`${"b".repeat(40)} blob ${bytes.length}\n`), bytes, Buffer.from("\n")])),
      });
    },
    openTransport: () => {
      if (mode === "skip" || mode === "revision") assert.fail("Unexpected provider");
      return () => Promise.resolve(Response.json({ choices: [{ message: {
        content: mode === "scorer" ? "{}" : '{"reasoning":"Verified","confidence":1,"producer":{"kind":1,"cite":"sample.ts:1"},"subject":"product"}',
      } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    },
  } };
}

async function execute(options: ReviewJudgeRoundOptions, replies: ReviewHistoryResult[], skip = false) {
  const operations: ReviewHistoryOperation[] = [];
  const result = await runReviewJudgeRound({ ...input, skip }, operation => {
    operations.push(operation);
    return Promise.resolve(replies.shift() ?? assert.fail(`Unscripted ${operation.name}`));
  }, { waitForHistoryRetry, ...options });
  assert.deepEqual(replies, []);
  return { result, operations };
}

void test("completes one recorded round with legacy cost and committed routing counts", { skip: judgeScoringSkip }, async context => {
  const { result, operations } = await execute(executionOptions(context), [noRuns, grant(), preflight, receipt("completed")]);
  assert.deepEqual(result, { ok: true, status: "completed", judgeRunId: "id-1", costUsd: 0.0000018, costStatus: "known",
    costUnavailable: null, judgments: 1, routings: 1, published: 1, queued: 0, suppressRecommended: 0 });
  const complete = operations[3];
  assert.equal(complete?.name, "judge.complete");
  const { judgments, recommendations } = complete.arguments.details;
  assert.ok(Array.isArray(judgments));
  assert.deepEqual((judgments as { reasoning: string; reason: string }[]).map(({ reasoning, reason, ...judgment }) => [reasoning, reason, "producer" in judgment]),
    [["Verified", "producer 1: sample.ts:1; verified evidence scored", false]]);
  assert.equal((judgments as { recordedAt: string }[])[0]?.recordedAt, timestamp);
  assert.equal((recommendations as { recommendedRoute: string }[])[0]?.recommendedRoute, "publish");
});

void test("requests fail for checkout mismatch, evidence failure, and invalid scorer output", { skip: judgeScoringSkip }, async context => {
  for (const [mode, locations, code, cost] of [
    ["revision", [...finding.locations], "revision_unavailable", 0],
    ["valid", ["../outside.ts:1"], "evidence_failed", 0],
    ["scorer", [...finding.locations], "invalid_scorer_output", 0.0000018],
  ] as const) {
    const { result, operations } = await execute(executionOptions(context, mode), [noRuns, grant(locations), preflight, receipt("failed")]);
    assert.equal(result.status, "failed");
    assert.deepEqual([result.code, result.costUsd], [code, cost]);
    const failure = operations[3];
    assert.equal(failure?.name, "judge.fail");
    assert.equal(failure.arguments.details.code, code);
  }
});

void test("records an operator skip without opening the checkout or provider", async context => {
  const { result, operations } = await execute(executionOptions(context, "skip"),
    [noRuns, grant(), unavailable, judge({ ok: false, code: "STORE_BUSY" }), preflight, receipt("skipped")], true);
  assert.deepEqual(operations.map(operation => operation.name),
    ["judge.runs", "judge.claim", "judge.preflight", "judge.preflight", "judge.preflight", "judge.skip"]);
  assert(operations.slice(2, 5).every(operation => operation === operations[2]));
  assert.deepEqual(result, { ok: false, status: "skipped", reason: "operator_requested",
    message: "operator requested validity judge skip; findings remain visible and unmodified",
    judgeRunId: "id-1", costUsd: 0, costStatus: "known" });
});

void test("replays one complete command and reports uncertainty without failing the run", { skip: judgeScoringSkip }, async context => {
  const { result, operations } = await execute(executionOptions(context), [noRuns, grant(), preflight, unconfirmed, unavailable, unavailable]);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "JUDGE_TERMINAL_IN_DOUBT");
  assert.equal(operations[3]?.name, "judge.complete");
  assert.equal(operations.length, 6);
  assert(operations.slice(3).every(operation => operation === operations[3]));
});

void test("a missing or mismatched lease prevents paid execution and terminal writes", async (context) => {
  const mismatch = judge({ ok: true, status: "live", callerNodeId: "other", roundKey: input.roundKey,
    judgeRunId: "id-1", claimOperationId: "id-2" });
  const denied = judge({ ok: false, code: "JUDGE_LEASE_NOT_HELD" });
  for (const [replies, skip] of [[[unconfirmed, unconfirmed, unconfirmed], false], [[denied], false], [[mismatch], false], [[mismatch], true]] as const) {
    const options = executionOptions(context);
    const { result, operations } = await execute({ ...options, execution: { ...options.execution!, checkout: () => assert.fail("Checkout ran") } },
      [noRuns, grant(), ...replies], skip);
    assert.equal(result.status, "failed");
    assert.equal(result.code, "JUDGE_PREFLIGHT_UNCONFIRMED");
    assert.deepEqual(operations.map(({ name }) => name), ["judge.runs", "judge.claim", ...replies.map(() => "judge.preflight")]);
  }
});

void test("subscription replay waits for cleanup committed by a refused paid request",
  { skip: process.platform !== "darwin" && process.platform !== "linux" }, async context => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "judge-replay-")));
    const directory = join(root, "admission");
    const nodeId = "member";
    await provisionReviewAdmission(nodeId, directory);
    const service = { directory, nodeId, uid: process.geteuid!() };
    const admissionDb = new DatabaseSync(join(directory, "admission.sqlite"));
    const databasePath = join(root, "history.sqlite");
    const sql = new DatabaseSync(databasePath);
    loadSql(sql, ...["revision-2", "judge-revision-2"].map(stem => readFileSync(new URL(stem + ".sql", import.meta.url), "utf8")),
      "INSERT INTO store_meta VALUES ('schema_revision', '2')");
    sql.exec("PRAGMA journal_mode = WAL");
    sql.exec("UPDATE store_meta SET value = value WHERE key = 'schema_revision'");
    const captured = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
      fixtures: [{ input: Parameters<ReturnType<typeof openReviewRoundWriter>["recordRound"]>[0];
        context: { timestamp: string; repo: string }; expected: { roundKey: string } }];
    };
    const [fixture] = captured.fixtures;
    const { timestamp } = fixture.context;
    const { roundKey } = fixture.expected;
    const clock = { wallMs: Date.parse(timestamp), elapsedMs: 0, bootId: "fixture-boot" };
    const paths = { databasePath, environment: {}, judgeWrites: true, judgeClock: () => clock };
    const writer = openReviewRoundWriter(paths);
    const reader = openReviewHistory(paths);
    context.after(() => { writer.close(); reader.close(); sql.close(); admissionDb.close(); rmSync(root, { recursive: true, force: true }); });
    assert.equal(writer.recordRound({ ...fixture.input, repo: fixture.context.repo }, timestamp).ok, true);
    provisionReviewReceipts(paths);
    const settings = { callerNodeId: nodeId, invocationId: "old", waitForHistoryRetry };
    const request = { roundKey, repoRoot: root };
    const refusals: unknown[] = [];
    let oldId: string | undefined;
    let claims = 0;
    let failures = 0;
    const call: JudgeHistoryCall = operation => {
      if (operation.name === "judge.claim") { claims++; oldId ??= operation.arguments.judgeRunId; }
      if (operation.name === "judge.fail") failures++;
      const result = operation.name === "judge.preflight" ? readJudgePreflight(paths, nodeId, operation.arguments)
        : operation.name === "judge.runs" ? { ok: true, runs: reader.queryJudgeRuns(roundKey, timestamp) }
        : writer.writeJudge(nodeId, operation);
      if (!result.ok) refusals.push(result);
      return Promise.resolve({ outcome: "judge-result", result });
    };
    const settled = (id: string) => ReviewAdmission.paidReservationSettled(service, id);
    const window = { now: () => 0, executeUntil: readTestTimeout() - 1, drainUntil: readTestTimeout() };
    const admit: SubscriptionJudgeAdmission = { identity: subscriptionJudgeIdentity, settled, withSeat: (id, _count, run) =>
      ReviewAdmission.runPaid(service, id, "fixture:fixture", window, context.signal, () => run(
        () => Promise.reject(new Error("Fixture stopped after claim")), context.signal)) };
    const keep: SubscriptionJudgeAdmission = { ...admit, settled: () => Promise.resolve(false) };
    assert.equal(await recoverSubscriptionJudgeRound(request, call, { ...settings, admission: keep }), undefined);
    assert.ok(oldId, JSON.stringify(refusals));
    const oldReservation = "@paid:" + oldId;
    await assert.rejects(ReviewAdmission.runPaid(service, "authority", "fixture:fixture", window, context.signal,
      permit => permit.supervise((_gate, retain) => {
        const owner = admissionDb.prepare("SELECT boot,pid,birth FROM panels WHERE id='@paid:authority'").get();
        assert.ok(owner);
        admissionDb.prepare("INSERT INTO panels (id,boot,pid,birth,profile,phase) VALUES (?,?,?,?,'fixture:fixture','reserved')")
          .run(oldReservation, owner.boot!, 2 ** 31 - 1, owner.birth!);
        retain();
        return Promise.resolve();
      })), /Paid review drain unverified/u);
    assert.equal(await settled(oldId), false);
    assert.equal(await recoverSubscriptionJudgeRound(request, call, { ...settings, admission: admit }), undefined);
    assert.deepEqual([claims, failures, await settled(oldId)], [1, 0, false]);
    assert.equal((await recoverSubscriptionJudgeRound(request, call, { ...settings, invocationId: "fresh", admission: admit }))?.result.status, "failed");
    assert.deepEqual([claims, failures, await settled(oldId)], [1, 0, true]);
    await recoverSubscriptionJudgeRound(request, call, { ...settings, admission: admit });
    assert.equal(failures, 1);
  });

void test("a paid round runs inside its admission with the claimed finding count, names its tier, and hands back the receipt", { skip: judgeScoringSkip }, async context => {
  const options = executionOptions(context);
  const admitted: [string, number][] = [];
  const receipts: string[] = [];
  let tier: JudgeTier | undefined;
  const { result } = await execute({ ...options, onTier: resolved => { tier = resolved; },
    onTerminalReceipt: verified => { receipts.push(verified.status); },
    admitExecution: (judgeRunId, findings, run) => { admitted.push([judgeRunId, findings]); return run(options.execution!); },
  }, [noRuns, grant(), preflight, receipt("completed")]);
  assert.equal(result.status, "completed");
  assert.deepEqual(admitted, [["id-1", 1]]);
  assert.deepEqual(receipts, ["completed"]);
  assert.deepEqual(tier && { ...tier.identity, route: tier.route }, { model: "deepseek/deepseek-v4-flash-0731", effort: "default", pool: "dollars", route: "openrouter" });
});

void test("a paid round its admission refuses is recorded as a named failure, never left claimed", async context => {
  for (const [error, code, costStatus] of [
    [new JudgeRoundTooLargeError("A round of 1 findings needs 939000 ms, over the 900000 ms ceiling"), "budget_exhausted", "known"],
    [new Error("Paid review admission is full"), "transport_failed", "unknown"],
  ] as const) {
    const receipts: string[] = [];
    const { result, operations } = await execute({ ...executionOptions(context), onTerminalReceipt: verified => { receipts.push(verified.status); },
      admitExecution: () => Promise.reject(error) }, [noRuns, grant(), preflight, receipt("failed")]);
    assert.equal(operations[3]?.name, "judge.fail");
    assert.deepEqual(operations[3]?.name === "judge.fail" && [operations[3].arguments.details.code, operations[3].arguments.details.message],
      [code, error.message]);
    assert.deepEqual(result.ok === false && result.status === "failed" && [result.code, result.costStatus], [code, costStatus]);
    assert.deepEqual(receipts, ["failed"]);
  }
});
