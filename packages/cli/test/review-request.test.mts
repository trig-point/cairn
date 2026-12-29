import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import { MAX_REVIEW_HISTORY_FRAME_BYTES } from "@cairn/contract/fleet";
import { admissionClock } from "../src/admission-probe.ts";
import { waitForHistory } from "../src/review-busy.ts";
import { isUnenrolledMember, runReviewReport, runReviewRequest, panelAnswer, companiesLine, companiesAnswer, addReviewerFrom } from "../src/review-request.ts";

void test("preserves the caller mutation ID and raw tool result", async () => {
  const operation = { name: "review_record", arguments: { repo: "réview" }, operationId: "caller-edit-1" };
  const bytes = Buffer.from(JSON.stringify(operation));
  const split = bytes.indexOf(Buffer.from("é")) + 1;
  const result = { isError: true, content: [{ type: "text", text: "  exact\n雪 " }], _meta: { receipt: 1 } };
  const output: string[] = [];
  assert.equal(await runReviewRequest([], {
    input: Readable.from([bytes.subarray(0, split), bytes.subarray(split)]),
    write: body => output.push(body), warn: assert.fail,
    judge: () => assert.fail("Record reached judge dispatch"), judgeUnenrolled: () => assert.fail("Record read judge enrollment"),
    dispatch: received => {
      assert.deepEqual(received, operation);
      return Promise.resolve({ kind: "fleet", result: { outcome: "tool-result", result } });
    },
  }), 0);
  assert.deepEqual(output, [JSON.stringify(result)]);
});

void test("an approach record succeeds only when the store confirms that run", async () => {
  const operation = { name: "approach_record", operationId: "approach-op", arguments: { runId: "approach-run" } };
  const stored = { ok: true, status: "recorded", runId: "approach-run", tickets: ["CAI-1"] };
  const reply = (body: unknown, isError?: true) => ({ outcome: "tool-result" as const, result: { ...isError && { isError }, content: [{ type: "text", text: JSON.stringify(body) }] } });
  for (const [name, result, expected] of [
    ["stored", reply(stored), 0], ["stored before", reply({ ...stored, status: "already_recorded" }), 0],
    ["refused", reply({ code: "RUN_CONFLICT", message: "other content" }, true), 1], ["another run", reply({ ...stored, runId: "other-run" }), 1],
    ["no confirmation", reply({ ok: true }), 1], ["no reply", { outcome: "delivery-unconfirmed" as const }, 1],
  ] as const) {
    const output: string[] = [], warnings: string[] = [];
    const exitCode = await runReviewRequest([], { input: Readable.from([JSON.stringify(operation)]), write: body => output.push(body), warn: line => warnings.push(line),
      judge: () => assert.fail("Record reached judge dispatch"), judgeUnenrolled: () => assert.fail("Record read judge enrollment"),
      dispatch: () => Promise.resolve({ kind: "fleet", result }) });
    assert.deepEqual([exitCode, output.length, warnings.length], expected === 0 ? [0, 1, 0] : [1, 0, 1], name);
  }
});

void test("rejects invalid review request envelopes before dispatch", async () => {
  for (const payload of ["", "{}{}", Buffer.of(0xff), '{"name":"review_record","arguments":{}}',
    '{"name":"review_query","arguments":{},"operationId":"write"}', Buffer.alloc(MAX_REVIEW_HISTORY_FRAME_BYTES + 1)]) {
    const warnings: string[] = [];
    let readToEnd = false;
    const input = { async *[Symbol.asyncIterator]() { yield* Readable.from([payload]); readToEnd = true; } };
    assert.equal(await runReviewRequest([], {
      input, write: assert.fail, warn: line => warnings.push(line),
      dispatch: () => assert.fail("Invalid request reached dispatch"),
      judge: () => assert.fail("Invalid request reached judge dispatch"),
      judgeUnenrolled: () => assert.fail("Invalid request read judge enrollment"),
    }), 2);
    assert.deepEqual(warnings, ['{"kind":"invalid-request"}']);
    if (payload instanceof Buffer && payload.byteLength > MAX_REVIEW_HISTORY_FRAME_BYTES) assert.equal(readToEnd, false);
  }
});

void test("judge failures preserve the invocation ID until receipt replay", async context => {
  const input = { name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId: " caller-judge " };
  const invocationId = input.operationId;
  const result = { ok: true, status: "completed", judgeRunId: "run", judgments: 1, routings: 1,
    published: 1, queued: 0, suppressRecommended: 0, costUsd: null, costStatus: "unknown" } as const;
  const receipt = { ok: true, status: "completed", subscription: 1, operationId: "complete", roundKey: "round",
    judgeRunId: "run", judgments: 1, routings: 1, published: 1, queued: 0, suppressRecommended: 0 } as const;
  const verified = { kind: "judge", invocationId, result, receipt } as const;
  for (const [failure, firstReply] of [
    ["unavailable for another invocation", { kind: "judge-unavailable", invocationId: "other", reason: "busy" }],
    ["handshake close", { kind: "local-unavailable", reason: "auth" }],
    ["replaced claim abandoned", { kind: "judge", invocationId, result: { ok: false, status: "failed", code: "JUDGE_TERMINAL_IN_DOUBT",
      message: "fixture", judgeRunId: "run", costUsd: 0, costStatus: "known" } }],
    ["late cancellation", { kind: "delivery-unconfirmed", invocationId }],
    ["receipt read failure", { kind: "judge", invocationId, result: { ok: false, status: "failed", code: "HISTORY_INVALID_REPLY",
      message: "fixture", judgeRunId: "run", costUsd: 0, costStatus: "known" } }],
    ["invalid completion", { ...verified, receipt: { ...receipt, judgeRunId: "other" } }],
    ["unexpected exception", undefined],
    ["wrong invocation", { ...verified, invocationId: "other" }],
    ["legacy result", { kind: "judge", invocationId, result }],
  ] as const) await context.test(failure, async () => {
    const output: string[] = [], warnings: string[] = [];
    let dispatches = 0;
    const run = () => runReviewRequest([], {
      input: Readable.from([JSON.stringify(input)]),
      write: value => output.push(value), warn: value => warnings.push(value),
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
      judge: request => {
        assert.deepEqual(request, { name: input.name, arguments: input.arguments, invocationId, subscription: 1 });
        if (++dispatches > 1) return Promise.resolve(verified);
        if (firstReply === undefined) throw new Error("unexpected");
        return Promise.resolve(firstReply);
      },
    });
    assert.equal(await run(), 3, failure);
    assert.deepEqual(output, []);
    assert.deepEqual(warnings, [JSON.stringify({ kind: "delivery-unconfirmed", operationId: invocationId })]);
    assert.equal(await run(), 0);
    assert.deepEqual(output, [JSON.stringify(result)]);
    assert.equal(dispatches, 2);
  });
});

void test("a non-skip judge refusal names the existing run and round", async context => {
  const operationId = "caller-judge";
  const roundKey = "round";
  const input = { name: "review_judge_round", arguments: { roundKey, repoRoot: "." }, operationId };
  const noop = { ok: true, status: "noop", judgeRunId: "existing-run", message: "fixture",
    costUsd: 0, costStatus: "known" } as const;
  const check = async (run: { runStatus: "claimed" } | {
    runStatus: "completed"; published: number; queued: number; suppressRecommended: number;
  }, code: string, message: string) => {
    const output: unknown[] = [], warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify(input)]),
      write: line => output.push(JSON.parse(line)), warn: line => warnings.push(line),
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
      judge: () => Promise.resolve({ kind: "judge", invocationId: operationId, result: { ...noop, ...run } }),
    });
    assert.deepEqual({ exitCode, output, warnings }, {
      exitCode: 4, warnings: [], output: [{ ok: false, status: "failed", code, message,
        judgeRunId: "existing-run", roundKey, costUsd: 0, costStatus: "known" }],
    });
  };
  await context.test("live claim exits four with the held run", () =>
    check({ runStatus: "claimed" }, "JUDGE_ALREADY_CLAIMED", "Round already has an active judge. fixture"));
  await context.test("completed claim exits four with the completed run", () =>
    check({ runStatus: "completed", published: 1, queued: 0, suppressRecommended: 0 },
      "JUDGE_ALREADY_COMPLETED", "Round is already complete. fixture"));
});

void test("an unconfigured judge request exits four with not-configured", async () => {
  const observed = [];
  for (const operationId of ["caller-judge", undefined]) {
    const output: string[] = [], warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId })]),
      write: value => output.push(value), warn: value => warnings.push(value),
      dispatch: () => assert.fail("Judge reached generic dispatch"),
      judge: () => Promise.resolve({ kind: "not-configured" }), judgeUnenrolled: () => Promise.resolve(false),
    });
    observed.push({ exitCode, warnings, output: output.map(line => JSON.parse(line) as unknown) });
  }
  // A caller's ID may name an earlier request that spent; an ID this CLI minted names none.
  const failure = { ok: false, status: "failed", code: "not-configured", message: "Review history is not configured", judgeRunId: null };
  assert.deepEqual(observed, [
    { exitCode: 4, warnings: [], output: [{ ...failure, costUsd: null, costStatus: "unknown" }] },
    { exitCode: 4, warnings: [], output: [{ ...failure, costUsd: 0, costStatus: "known" }] },
  ]);
});

void test("a definite judge refusal exits four", async () => {
  const operationId = "skip-judge";
  const input = { name: "review_judge_round", arguments: { roundKey: "round", repoRoot: ".", skip: true }, operationId };
  const cost = { costUsd: 0, costStatus: "known" } as const;
  const completed = { ok: true, status: "noop", runStatus: "completed", judgeRunId: "run",
    message: "completed", published: 1, queued: 0, suppressRecommended: 0, ...cost } as const;
  const serverRefusal = (code: string, message: string) => ({ kind: "judge", invocationId: operationId,
    result: { ok: false, status: "failed", code, message, judgeRunId: null, ...cost } } as const);
  const missing = serverRefusal("JUDGE_ROUND_NOT_FOUND", "Recorded review round was not found");
  const lost = serverRefusal("JUDGE_LEASE_NOT_HELD", "Judge claim is no longer held. Retry with a new request ID.");
  const cases = [
    [{ kind: "local-unavailable", reason: "request-too-large" }, "REQUEST_TOO_LARGE", "Judge request is too large"],
    [{ kind: "local-unavailable", reason: "invalid-request" }, "INVALID_REQUEST", "Connector refused the skip. Upgrade it to this CLI's release."],
    [missing, missing.result.code, missing.result.message],
    [lost, lost.result.code, lost.result.message],
    [{ kind: "judge", invocationId: operationId, result: completed }, "JUDGE_ALREADY_COMPLETED", "Round is already complete. completed"],
    [{ kind: "judge", invocationId: operationId, result: { ...completed, runStatus: "claimed", message: "held" } },
      "JUDGE_ALREADY_CLAIMED", "Round already has an active judge. held"],
  ] as const;
  const observed = [];
  for (const [reply, code] of cases) {
    const output: string[] = [], warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify(input)]), write: value => output.push(value), warn: value => warnings.push(value),
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
      judge: () => Promise.resolve(reply),
    });
    const line = output[0];
    const result = line === undefined ? undefined : JSON.parse(line) as { code: string; message: string; costStatus: string };
    observed.push({ case: code, exitCode, lines: output.length, code: result?.code, message: result?.message, costStatus: result?.costStatus, warnings });
  }
  for (const [reply, code] of cases.slice(4)) {
    const output: string[] = [];
    await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ ...input, operationId: undefined })]), write: value => output.push(value), warn: assert.fail,
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
      judge: request => Promise.resolve({ ...reply, invocationId: request.invocationId }),
    });
    observed.push({ case: `${code} under a minted ID`, costStatus: (JSON.parse(output[0] ?? "{}") as { costStatus?: string }).costStatus });
  }
  // A caller's ID may follow an earlier paid request that spent, so a skip's own refusal is unknown under that ID.
  // The server's refusals print the fixture's cost as sent. An ID this CLI minted refers to no earlier request.
  const costs = ["unknown", "unknown", "known", "known", "unknown", "unknown"];
  assert.deepEqual(observed, [...cases.map(([, code, message], index) => ({
    case: code, exitCode: 4, lines: 1, code, message, costStatus: costs[index], warnings: [],
  })), { case: "JUDGE_ALREADY_COMPLETED under a minted ID", costStatus: "known" },
  { case: "JUDGE_ALREADY_CLAIMED under a minted ID", costStatus: "known" }]);
});

void test("a judge-unavailable reply names its reason and exits four", async () => {
  const operationId = "caller-judge";
  const input = { name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId };
  const cases = [
    ["busy", "JUDGE_BUSY", "Judge is busy with another round. Retry with the same operation ID."],
    ["deadline", "JUDGE_DEADLINE", "Judge ran out of time before writing. Retry with the same operation ID."],
    ["in-doubt", "JUDGE_IN_DOUBT", "Judge outcome is unknown. Retry with the same operation ID to read it. "
      + "A member without a review judge also reports this."],
    ["control-unavailable", "JUDGE_CONTROL_UNAVAILABLE", "Connector has no link to the history writer. Check the connector."],
    ["stopped", "JUDGE_STOPPED", "Connector is stopping. Start it again, then retry."],
    ["runner-failed", "JUDGE_RUNNER_FAILED", "Judge runner failed. Check the connector log."],
    ["reply-too-large", "JUDGE_REPLY_TOO_LARGE", "Judge reply is too large for the local connection."],
    ["replay-capacity", "JUDGE_REPLAY_CAPACITY", "Connector cannot hold another judge replay. Retry later."],
    ["round-too-large", "JUDGE_ROUND_TOO_LARGE", "Round has too many findings for one judge run. Split the round."],
    ["conflict", "OPERATION_CONFLICT", "Judge invocation ID is in use"],
  ] as const;
  const observed = [];
  for (const [reason] of cases) {
    const output: string[] = [], warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify(input)]), write: value => output.push(value), warn: value => warnings.push(value),
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
      judge: () => Promise.resolve({ kind: "judge-unavailable", invocationId: operationId, reason }),
    });
    observed.push({ reason, exitCode, warnings, output: output.map(line => JSON.parse(line) as unknown) });
  }
  const minted: string[] = [], mintedIds: string[] = [];
  const busy = await runReviewRequest([], {
    input: Readable.from([JSON.stringify({ ...input, operationId: undefined })]), write: value => minted.push(value), warn: assert.fail,
    dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
    judge: request => {
      mintedIds.push(request.invocationId);
      return Promise.resolve({ kind: "judge-unavailable", invocationId: request.invocationId, reason: "busy" });
    },
  });
  observed.push({ reason: "busy with a minted ID", exitCode: busy, warnings: [], output: minted.map(line => JSON.parse(line) as unknown) });
  // A caller's ID may name an earlier request that spent, so no reply here proves a cost; an ID this CLI minted names none.
  assert.deepEqual(observed, [...cases.map(([reason, code, message]) => ({
    reason, exitCode: 4, warnings: [],
    output: [{ ok: false, status: "failed", code, message, judgeRunId: null, costUsd: null, costStatus: "unknown",
      ...(reason === "conflict" ? {} : { reason }), operationId }],
  })), { reason: "busy with a minted ID", exitCode: 4, warnings: [], output: [{ ok: false, status: "failed", code: "JUDGE_BUSY",
    message: "Judge is busy with another round. Retry with the same operation ID.", judgeRunId: null, costUsd: 0, costStatus: "known", reason: "busy", operationId: mintedIds[0] }] }]);
});

void test("a member without a judge handoff or subscriptionJudge fails JUDGE_CREDENTIAL_UNAVAILABLE without sending, naming the command", async () => {
  const output: string[] = [], warnings: string[] = [];
  const exitCode = await runReviewRequest([], {
    input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." } })]),
    write: value => output.push(value), warn: value => warnings.push(value),
    dispatch: () => assert.fail("Judge reached generic dispatch"),
    judge: () => assert.fail("Unenrolled judge request was sent"),
    judgeUnenrolled: () => Promise.resolve(true),
  });
  const failure = { ok: false, status: "failed", code: "JUDGE_CREDENTIAL_UNAVAILABLE",
    message: "No judge credential handoff, and this machine has no reviewHistory.subscriptionJudge, reviewHistory.codexJudge or reviewHistory.claudeJudge. Run review_judge_round under the "
      + "credential owner: cairn-review-credential-owner --judge-handoff --google <Google API base URL> -- cairn review-request",
    judgeRunId: null };
  // An ID this CLI minted names no earlier request, so nothing was spent.
  assert.deepEqual({ exitCode, warnings, output: output.map(line => JSON.parse(line) as unknown) },
    { exitCode: 4, warnings: [], output: [{ ...failure, costUsd: 0, costStatus: "known" }] });
});

void test("a member without a judge sends a request that carries an operation ID and prints the connector's answer", async () => {
  const operationId = "caller-judge";
  const output: string[] = [], sent: string[] = [];
  const exitCode = await runReviewRequest([], {
    input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId })]),
    write: value => output.push(value), warn: assert.fail,
    dispatch: () => assert.fail("Judge reached generic dispatch"),
    judge: request => {
      sent.push(request.invocationId);
      return Promise.resolve({ kind: "judge-unavailable", invocationId: operationId, reason: "not-enrolled" });
    },
    judgeUnenrolled: () => Promise.resolve(true),
  });
  assert.deepEqual(sent, [operationId]);
  assert.deepEqual({ exitCode, output: output.map(line => JSON.parse(line) as unknown) }, { exitCode: 4, output: [{
    ok: false, status: "failed", code: "JUDGE_NOT_ENROLLED",
    message: "Connector has no subscription judge. Run the round on a member with a review judge.",
    judgeRunId: null, costUsd: null, costStatus: "unknown", reason: "not-enrolled", operationId,
  }] });
});

void test("a skip request on an unenrolled member still sends", async () => {
  const operationId = "skip-judge";
  const skipped = { ok: false, status: "skipped", reason: "operator_requested", judgeRunId: "run", message: "skipped",
    costUsd: 0, costStatus: "known" } as const;
  const receipt = { ok: true, status: "skipped", operationId: "skip", roundKey: "round", judgeRunId: "run" } as const;
  const sent: unknown[] = [], output: string[] = [];
  const exitCode = await runReviewRequest([], {
    input: Readable.from([JSON.stringify({
      name: "review_judge_round", arguments: { roundKey: "round", repoRoot: ".", skip: true }, operationId,
    })]),
    write: value => output.push(value), warn: assert.fail,
    dispatch: () => assert.fail("Judge reached generic dispatch"),
    judge: request => { sent.push(request); return Promise.resolve({ kind: "judge", invocationId: operationId, result: skipped, receipt }); },
    judgeUnenrolled: () => Promise.resolve(true),
  });
  assert.equal(sent.length, 1);
  assert.deepEqual({ exitCode, output }, { exitCode: 0, output: [JSON.stringify(skipped)] });
});

void test("only a member without subscriptionJudge is unenrolled", () => {
  const subscriptionJudge = { command: "C:/judge.exe", fingerprint: "0".repeat(64), profile: "C:/profile", registryPath: "C:/registry" };
  assert.deepEqual({
    memberWithout: isUnenrolledMember({ dataHostNodeId: "host" }, "member"),
    memberWith: isUnenrolledMember({ dataHostNodeId: "host", subscriptionJudge }, "member"),
    memberWithCodex: isUnenrolledMember({ dataHostNodeId: "host", codexJudge: {} }, "member"),
    memberWithClaude: isUnenrolledMember({ dataHostNodeId: "host", claudeJudge: {} }, "member"),
    dataHost: isUnenrolledMember({ dataHostNodeId: "host" }, "host"),
  }, { memberWithout: true, memberWith: false, memberWithCodex: false, memberWithClaude: false, dataHost: false });
});

void test("a judge handoff sends a paid request and prints its tier, an enrolled member without one sends the subscription request, and an invalid handoff sends nothing", async () => {
  const completed = { ok: true, status: "completed", judgeRunId: "run", costUsd: 0.01, costStatus: "known", costUnavailable: null,
    judgments: 1, routings: 1, published: 1, queued: 0, suppressRecommended: 0 } as const;
  const receipt = { ok: true, status: "completed", operationId: "complete", judgeRunId: "run", roundKey: "round",
    judgments: 1, routings: 1, published: 1, queued: 0, suppressRecommended: 0 } as const;
  const operation = JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId: "caller-judge" });
  for (const [credentialRef, tier] of [
    ["seat-Fixt01", { model: "gemini-helium", effort: "medium", pool: "dollars", route: "direct" }],
    [undefined, { model: "claude-sonnet-5-5", effort: "high", pool: "claude-cap", route: "subscription" }],
  ] as const) {
    const sent: unknown[] = [], output: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([operation]), write: value => output.push(value), warn: () => undefined,
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false), judgeCredentialRef: credentialRef,
      judge: request => {
        sent.push([request.credentialRef, request.subscription]);
        return Promise.resolve({ kind: "judge", invocationId: request.invocationId, result: completed,
          receipt: credentialRef === undefined ? { ...receipt, subscription: 1 } : receipt, tier });
      },
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(sent, [credentialRef === undefined ? [undefined, 1] : [credentialRef, undefined]]);
    assert.deepEqual(output.map(line => JSON.parse(line) as unknown), [{ ...completed, tier }]);
  }
  const output: string[] = [];
  const exitCode = await runReviewRequest([], {
    input: Readable.from([operation]), write: value => output.push(value), warn: () => undefined,
    dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => Promise.resolve(false),
    judgeCredentialRef: "not a reference", judge: () => assert.fail("An invalid handoff was sent"),
  });
  assert.equal(exitCode, 4);
  assert.equal((JSON.parse(output[0] ?? "{}") as { code?: string }).code, "JUDGE_CREDENTIAL_UNAVAILABLE");
});

void test("a paid judge refused before its claim prints the connector's named cause and exits four", async () => {
  const operation = JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId: "paid-judge" });
  const observed = [];
  const none = { costUsd: 0, costStatus: "known" } as const, unknown = { costUsd: null, costStatus: "unknown" } as const;
  for (const [code, message, cost] of [
    ["JUDGE_ROUND_NOT_FOUND", "Recorded review round was not found", none],
    ["registry_missing", "Judge model registry is unavailable", none],
    // Refused before the operation ledger, so the runner reports it unknown.
    ["JUDGE_WRITES_DISABLED", "Judge writes are disabled", unknown],
  ] as const) {
    const result = { ok: false, status: "failed", code, message, judgeRunId: null, ...cost } as const;
    const output: string[] = [], warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([operation]), write: value => output.push(value), warn: value => warnings.push(value),
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => assert.fail("A paid request checked enrollment"),
      judgeCredentialRef: "seat-Fixt01", judge: request => Promise.resolve({ kind: "judge", invocationId: request.invocationId, result }),
    });
    observed.push({ exitCode, output: output.map(line => JSON.parse(line) as unknown), warnings });
  }
  assert.deepEqual(observed.map(({ exitCode, output, warnings }) => ({ exitCode, warnings,
    printed: output.map(line => { const { code, costStatus } = line as { code: string; costStatus: string }; return { code, costStatus }; }) })), [
    { exitCode: 4, printed: [{ code: "JUDGE_ROUND_NOT_FOUND", costStatus: "known" }], warnings: [] },
    { exitCode: 4, printed: [{ code: "registry_missing", costStatus: "known" }], warnings: [] },
    { exitCode: 4, printed: [{ code: "JUDGE_WRITES_DISABLED", costStatus: "unknown" }], warnings: [] },
  ]);
});

void test("a paid retry answered from its settled run prints that outcome with its recorded cost and tier, and a run in progress keeps its unknown cost", async () => {
  const operation = JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId: "paid-retry" });
  const tier = { model: "gemini-helium", effort: "medium", pool: "dollars", route: "direct" } as const;
  const completed = { ok: true, status: "noop", runStatus: "completed", judgeRunId: "run", message: "Judged", costUsd: 0.0123,
    costStatus: "known", published: 0, queued: 2, suppressRecommended: 0 } as const;
  const failed = { ok: false, status: "failed", code: "budget_exhausted", message: "Too large", judgeRunId: "run", costUsd: 0, costStatus: "known" } as const;
  const running = { ok: true, status: "noop", runStatus: "claimed", judgeRunId: "run", message: "Claimed", costUsd: null, costStatus: "unknown" } as const;
  const observed = [];
  for (const reply of [{ result: completed, replayed: true, tier }, { result: failed, replayed: true, tier }, { result: running }] as const) {
    const output: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([operation]), write: value => output.push(value), warn: () => undefined,
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => assert.fail("A paid request checked enrollment"),
      judgeCredentialRef: "seat-Fixt01", judge: request => Promise.resolve({ kind: "judge", invocationId: request.invocationId, ...reply }),
    });
    const printed = JSON.parse(output[0] ?? "{}") as Record<string, unknown>;
    observed.push({ exitCode, printed: { status: printed.status, code: printed.code, costUsd: printed.costUsd, costStatus: printed.costStatus, tier: printed.tier } });
  }
  assert.deepEqual(observed, [
    { exitCode: 0, printed: { status: "noop", code: undefined, costUsd: 0.0123, costStatus: "known", tier } },
    { exitCode: 4, printed: { status: "failed", code: "budget_exhausted", costUsd: 0, costStatus: "known", tier } },
    { exitCode: 4, printed: { status: "failed", code: "JUDGE_ALREADY_CLAIMED", costUsd: null, costStatus: "unknown", tier: undefined } },
  ]);
});

void test("a paid judge call the connector had no room for names busy and stays unconfirmed", async () => {
  const output: string[] = [], warnings: string[] = [];
  assert.equal(await runReviewRequest([], {
    input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId: "paid-busy" })]),
    write: value => output.push(value), warn: value => warnings.push(value),
    dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => assert.fail("A paid request checked enrollment"),
    judgeCredentialRef: "seat-Fixt01", judge: () => Promise.resolve({ kind: "local-unavailable", reason: "busy" }),
  }), 3);
  assert.deepEqual(output, []);
  assert.deepEqual(warnings, [JSON.stringify({ kind: "delivery-unconfirmed", operationId: "paid-busy", reason: "busy" })]);
});

void test("every paid reply without a settled cost prints unknown, and known 0 only where nothing was claimed", async () => {
  const unavailable = (reason: string) => ({ kind: "judge-unavailable", reason });
  const judged = (result: object) => ({ kind: "judge", result });
  const cases = {
    "in doubt": unavailable("in-doubt"),
    conflict: unavailable("conflict"),
    busy: unavailable("busy"),
    "deadline before any write": unavailable("deadline"),
    "control link lost before any write": unavailable("control-unavailable"),
    stopped: unavailable("stopped"),
    "runner failed before any write": unavailable("runner-failed"),
    "round too large": unavailable("round-too-large"),
    "credential unavailable": unavailable("credential-unavailable"),
    "connector refuses the handoff": { kind: "local-unavailable", reason: "credential-handoff-unsupported" },
    "request too large for the connector": { kind: "local-unavailable", reason: "request-too-large" },
    "history not configured": { kind: "not-configured" },
    "history unavailable": judged({ ok: false, status: "failed", code: "HISTORY_UNAVAILABLE", message: "Down", judgeRunId: null, costUsd: null, costStatus: "unknown" }),
    "run in progress": judged({ ok: true, status: "noop", runStatus: "claimed", judgeRunId: "run", message: "Claimed", costUsd: null, costStatus: "unknown" }),
    "round completed by its run": judged({ ok: true, status: "noop", runStatus: "completed", judgeRunId: "run", message: "Done", costUsd: 0.0123,
      costStatus: "known", published: 0, queued: 2, suppressRecommended: 0 }),
  } as const;
  const printedCost = async (reply: object, operationId: string | undefined) => {
    const output: string[] = [];
    await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId })]),
      write: value => output.push(value), warn: () => undefined,
      dispatch: () => assert.fail("Judge reached generic dispatch"), judgeUnenrolled: () => assert.fail("A paid request checked enrollment"),
      judgeCredentialRef: "seat-Fixt01", judge: request => Promise.resolve({ ...reply, invocationId: request.invocationId }) as never,
    });
    const printed = JSON.parse(output[0] ?? "{}") as { costUsd?: unknown; costStatus?: unknown };
    return [printed.costUsd, printed.costStatus];
  };
  const observed: [string, unknown][] = [];
  for (const [name, reply] of Object.entries(cases)) {
    observed.push([name, { callerId: await printedCost(reply, "paid-cost"), freshId: await printedCost(reply, undefined) }]);
  }
  // Written from the contract: the connector reports in-doubt once this request sent a write, so other refusals sent none.
  // A caller's operation ID may name an earlier run that spent; an ID this CLI minted names none.
  const unknown = [null, "unknown"], none = [0, "known"];
  const refusal = { callerId: unknown, freshId: none }, undecided = { callerId: unknown, freshId: unknown };
  assert.deepEqual(Object.fromEntries(observed), {
    "in doubt": undecided, conflict: undecided, busy: refusal, "deadline before any write": refusal,
    "control link lost before any write": refusal, stopped: refusal, "runner failed before any write": refusal,
    "round too large": refusal, "credential unavailable": refusal, "connector refuses the handoff": refusal,
    "request too large for the connector": refusal, "history not configured": refusal, "history unavailable": undecided,
    "run in progress": undecided, "round completed by its run": { callerId: [0.0123, "known"], freshId: [0.0123, "known"] },
  });
});

void test("a subscription request under a caller's operation ID prints unknown cost without a receipt, and a minted ID known 0 only where nothing was claimed", async () => {
  const cases = {
    busy: { kind: "judge-unavailable", reason: "busy" },
    "run in progress": { kind: "judge", result: { ok: true, status: "noop", runStatus: "claimed", judgeRunId: "run", message: "Claimed",
      costUsd: null, costStatus: "unknown" } },
    "round completed by its run": { kind: "judge", result: { ok: true, status: "noop", runStatus: "completed", judgeRunId: "run",
      message: "Done", costUsd: 0.0123, costStatus: "known", published: 0, queued: 2, suppressRecommended: 0 } },
  } as const;
  const printedCost = async (reply: object, operationId: string | undefined) => {
    const output: string[] = [];
    await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId })]),
      write: value => output.push(value), warn: () => undefined, dispatch: () => assert.fail("Judge reached generic dispatch"),
      judgeUnenrolled: () => Promise.resolve(false), judge: request => Promise.resolve({ ...reply, invocationId: request.invocationId }) as never,
    });
    const printed = JSON.parse(output[0] ?? "{}") as { costUsd?: unknown; costStatus?: unknown };
    return [printed.costUsd, printed.costStatus];
  };
  const observed: [string, unknown][] = [];
  for (const [name, reply] of Object.entries(cases)) {
    observed.push([name, { callerId: await printedCost(reply, "subscription-cost"), freshId: await printedCost(reply, undefined) }]);
  }
  // Written from the contract: a caller's ID may follow an earlier paid request under the same ID, whatever this request asks for.
  // A named run's cost comes from that run, so a run in progress is unknown and a completed one prints what it recorded.
  const unknown = [null, "unknown"];
  assert.deepEqual(Object.fromEntries(observed), {
    busy: { callerId: unknown, freshId: [0, "known"] },
    "run in progress": { callerId: unknown, freshId: unknown },
    "round completed by its run": { callerId: [0.0123, "known"], freshId: [0.0123, "known"] },
  });
});

void test("a skip an old connector refuses prints unknown cost under a caller's operation ID and known 0 under a minted one", async () => {
  const printedCost = async (operationId: string | undefined) => {
    const output: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: ".", skip: true }, operationId })]),
      write: value => output.push(value), warn: assert.fail, dispatch: () => assert.fail("Judge reached generic dispatch"),
      judgeUnenrolled: () => Promise.resolve(false), judge: () => Promise.resolve({ kind: "local-unavailable", reason: "invalid-request" }),
    });
    const printed = JSON.parse(output[0] ?? "{}") as { code?: unknown; costUsd?: unknown; costStatus?: unknown };
    return [exitCode, printed.code, printed.costUsd, printed.costStatus];
  };
  // A caller's ID may follow an earlier paid request that spent, whatever this request asks for; a minted ID names none.
  assert.deepEqual({ callerId: await printedCost("skip-cost"), freshId: await printedCost(undefined) }, {
    callerId: [4, "INVALID_REQUEST", null, "unknown"], freshId: [4, "INVALID_REQUEST", 0, "known"],
  });
});

void test("a subscription seat refused before its claim prints its own text, and a reply naming a run stays unconfirmed", async () => {
  const message = "Subscription judge needs Claude Code 2.1.330 or later, found 2.1.320";
  const run = async (judgeRunId: string | null, operationId: string | undefined) => {
    const output: string[] = [];
    const warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ name: "review_judge_round", arguments: { roundKey: "round", repoRoot: "." }, operationId })]),
      write: value => output.push(value), warn: line => warnings.push(line), dispatch: () => assert.fail("Judge reached generic dispatch"),
      judgeUnenrolled: () => Promise.resolve(false), judge: request => Promise.resolve({ kind: "judge", invocationId: request.invocationId,
        result: { ok: false, status: "failed", code: "transport_failed", message, judgeRunId, costUsd: 0, costStatus: "known" } }),
    });
    return { exitCode, printed: output.map(line => JSON.parse(line) as unknown) };
  };
  const printed = (cost: object) => ({ exitCode: 4,
    printed: [{ ok: false, status: "failed", code: "transport_failed", message, judgeRunId: null, ...cost }] });
  assert.deepEqual(await run(null, "caller-id"), printed({ costUsd: null, costStatus: "unknown" }));
  assert.deepEqual(await run(null, undefined), printed({ costUsd: 0, costStatus: "known" }));
  assert.deepEqual(await run("run", undefined), { exitCode: 3, printed: [] });
});

void test("review-report prints yesterday's Markdown and fails when there is no report", async () => {
  const run = async (args: readonly string[], report: object, isError?: true) => {
    const printed: string[] = [], failed: string[] = [], asked: unknown[] = [];
    const code = await runReviewReport(args, {
      now: Date.parse("2026-12-24T12:00:00.000Z"), print: line => printed.push(line), fail: line => failed.push(line),
      io: (input, write) => ({
        input, write, warn: assert.fail, judge: () => assert.fail("judge"), judgeUnenrolled: () => assert.fail("enrollment"),
        dispatch: operation => {
          asked.push(operation);
          return Promise.resolve({ kind: "fleet", result: { outcome: "tool-result",
            result: { content: [{ type: "text", text: JSON.stringify(report) }], ...(isError === undefined ? {} : { isError }) } } });
        },
      }),
    });
    return { code, printed, failed: failed.length, asked };
  };
  const report = { date: "2026-12-23", markdown: "# Review report" };
  const asked = [{ name: "review_report", arguments: { date: "2026-12-23" } }];
  assert.deepEqual(await run([], report), { code: 0, printed: ["# Review report"], failed: 0, asked });
  assert.deepEqual(await run([], report, true), { code: 1, printed: [], failed: 1, asked });
  assert.deepEqual(await run(["2026-12-22"], report), { code: 1, printed: [], failed: 1,
    asked: [{ name: "review_report", arguments: { date: "2026-12-22" } }] });
  assert.deepEqual(await run(["yesterday"], report), { code: 2, printed: [], failed: 1, asked: [] });
  const failures: string[] = [], warned: string[] = [];
  await runReviewReport(["2026-12-23"], {
    print: assert.fail, fail: line => failures.push(line),
    io: (input, write) => ({
      input, write, warn: line => warned.push(line), judge: () => assert.fail("judge"), judgeUnenrolled: () => assert.fail("enrollment"),
      dispatch: () => Promise.resolve({ kind: "fleet", result: { outcome: "unavailable", reason: "data-host-unavailable" } }),
    }),
  });
  assert.deepEqual([failures.length, warned], [1, []]);
  assert.match(failures[0]!, /data-host-unavailable/u);
  assert.doesNotMatch(failures[0]!, /no reply/u);
});

void test("a review query names the fix for a too-large answer and says when limit cut it off", async () => {
  const run = async (name: string, result: Extract<Awaited<ReturnType<Parameters<typeof runReviewRequest>[1]["dispatch"]>>, { kind: "fleet" }>["result"]) => {
    const output: string[] = [];
    const warnings: string[] = [];
    const exitCode = await runReviewRequest([], {
      input: Readable.from([JSON.stringify({ name, arguments: {} })]),
      write: body => output.push(body), warn: line => warnings.push(line),
      judge: () => assert.fail("Query reached judge dispatch"), judgeUnenrolled: () => assert.fail("Query read judge enrollment"),
      dispatch: () => Promise.resolve({ kind: "fleet", result }),
    });
    return { exitCode, output, warnings };
  };
  const tooLarge = { outcome: "unavailable", reason: "reply-too-large" } as const;
  assert.deepEqual(await run("review_query", tooLarge), { exitCode: 1, output: [], warnings: [JSON.stringify({ ...tooLarge,
    message: "The answer is too large. Ask for a shorter period or a lower `limit`." })] });
  assert.deepEqual(await run("review_scorecard", tooLarge), { exitCode: 1, output: [], warnings: [JSON.stringify(tooLarge)] });
  const cut = { content: [{ type: "text", text: "[]" }], _meta: { moreRoundsMatch: true } };
  assert.deepEqual(await run("review_query", { outcome: "tool-result", result: cut }), { exitCode: 0, output: [JSON.stringify(cut)],
    warnings: ["More rounds match than `limit` returned."] });
});

/** The command's history wait over scripted connector answers, on a clock that only its own pauses move. */
async function requestAgainst(operation: object, answer: (asked: number) => object) {
  let now = 0;
  const sent: { operationId?: string }[] = [], output: string[] = [], progress: string[] = [], warnings: string[] = [];
  const clock = { now: () => now, schedule: () => () => {}, wait: (milliseconds: number) => { now += milliseconds; return Promise.resolve(); } };
  const exitCode = await runReviewRequest([], {
    input: Readable.from([JSON.stringify(operation)]), write: body => output.push(body), warn: line => warnings.push(line),
    judge: () => assert.fail("History request reached judge dispatch"), judgeUnenrolled: () => Promise.resolve(false),
    dispatch: operation => waitForHistory(operation.name,
      () => { sent.push(operation as { operationId?: string }); return Promise.resolve(answer(sent.length) as never); },
      { isTerminal: false, write: line => { progress.push(line); } }, clock),
  });
  return { exitCode, sent, output, progress, warnings, waited: now };
}
const busy = { kind: "local-unavailable", reason: "busy" };
const answered = { kind: "fleet", result: { outcome: "tool-result", result: { content: [] } } };

void test("a busy history request is asked again and answered", async () => {
  for (const name of ["review_query", "review_scorecard", "review_report"]) {
    const run = await requestAgainst({ name, arguments: {} }, asked => asked === 1 ? busy : answered);
    assert.deepEqual([run.exitCode, run.sent.length, run.waited, run.warnings], [0, 2, 500, []], name);
    assert.deepEqual(run.output, [JSON.stringify(answered.result.result)], name);
    assert.equal(run.progress[0], "cairn: Waiting for review history (0s)\n", name);
  }
});

void test("a history request that stays busy ends after twenty seconds with the busy refusal", async () => {
  const run = await requestAgainst({ name: "review_query", arguments: {} }, () => busy);
  assert.deepEqual([run.exitCode, run.waited, run.sent.length, run.output], [1, 20_000, 13, []]);
  assert.deepEqual(run.warnings, [JSON.stringify(busy)]);
  assert.equal(run.progress.at(-1), "cairn: Waiting for review history (20s)\n");
});

void test("a history request whose store stays busy ends with the connector's busy refusal", async () => {
  const locked = { kind: "fleet", result: { outcome: "tool-result", result: { isError: true,
    content: [{ type: "text", text: JSON.stringify({ code: "STORE_ERROR", message: "Review history lock is busy" }) }] } } };
  const run = await requestAgainst({ name: "review_query", arguments: {} }, () => locked);
  assert.deepEqual([run.exitCode, run.sent.length, run.output, run.warnings], [1, 13, [], [JSON.stringify(busy)]]);
});

void test("a busy record keeps one operation ID, and a record without one is never sent", async () => {
  const run = await requestAgainst({ name: "review_record", arguments: {}, operationId: "caller-record" }, asked => asked < 3 ? busy : answered);
  assert.deepEqual([run.exitCode, run.sent.map(operation => operation.operationId)], [0, ["caller-record", "caller-record", "caller-record"]]);
  const decided = await requestAgainst({ name: "review_findings_record", arguments: {}, operationId: "decided" }, asked => asked < 2 ? busy : answered);
  assert.deepEqual([decided.exitCode, decided.sent.map(operation => operation.operationId)], [0, ["decided", "decided"]]);
  const unnamed = await requestAgainst({ name: "review_record", arguments: {} }, () => busy);
  assert.deepEqual([unnamed.exitCode, unnamed.sent], [2, []]);
});

void test("only the store's confirmation of that run counts, and only a named refusal stops further sends", () => {
  const reply = (body: unknown, isError?: true) => ({ kind: "fleet" as const, result: { outcome: "tool-result" as const,
    result: { ...isError && { isError }, content: [{ type: "text", text: JSON.stringify(body) }] } } });
  const stored = { ok: true, status: "recorded", runId: "run-1" };
  for (const [name, answer, expected] of [
    ["stored", reply(stored), "stored"], ["stored before", reply({ ...stored, status: "already_recorded" }), "stored"],
    ["another run", reply({ ...stored, runId: "run-2" }), "unreached"], ["other content", reply({ code: "RUN_CONFLICT", message: "other" }, true), "refused"],
    ["invalid write", reply({ code: "BAD_INPUT", message: "no" }, true), "refused"], ["store error", reply({ code: "STORE_ERROR", message: "no" }, true), "unreached"],
    ["no host", { kind: "fleet" as const, result: { outcome: "unavailable" as const, reason: "data-host-unavailable" as const } }, "unreached"],
  ] as const) assert.equal(panelAnswer(answer, "run-1").kind, expected, name);
  const failed = panelAnswer(reply({ code: "STORE_FAILED", message: "The store\nis locked" }, true), "run-1");
  assert.deepEqual(failed, { kind: "unreached", why: "The store is locked" });
});

void test("the line about one company links to Providers, says when it was not read and is silent otherwise", () => {
  const one = { state: "one", line: "Reduced: only Codex reviews.", settings: "/settings#providers" } as const;
  const config = (fleet: object | undefined, modelGateway: object | undefined) => ({ sidecar: { fleet, allowedOrigins: ["https://web-host"] },
    tunnel: { browserHostname: "web-host" }, connector: { uplink: { browserOrigin: fleet ? undefined : "https://web-member" }, modelGateway } }) as unknown as Parameters<typeof addReviewerFrom>[0];
  const line = (of: Parameters<typeof addReviewerFrom>[0]) => companiesLine(one, addReviewerFrom(of));
  const twoKinds = { mode: "client", codex: { port: 8001 }, claude: { port: 8002 } };
  assert.equal(line(config({}, twoKinds)), "Reduced: only Codex reviews.: https://web-host/settings#providers", "a host serves its own address");
  assert.equal(line(config(undefined, twoKinds)), "Reduced: only Codex reviews.: https://web-member/settings#providers");
  assert.equal(line(config({}, undefined)), "Reduced: only Codex reviews.: sign in to it on this computer");
  assert.equal(companiesLine(one, { gateway: true }), "Reduced: only Codex reviews.: Settings on the host, under Providers");
  assert.equal(companiesLine({ state: "not-read" }, { gateway: true }), "Reviewer companies: not read");
  for (const state of ["none", "several", "unknown"] as const) assert.equal(companiesLine({ state }, { gateway: true }), undefined, state);
});

void test("a busy host is asked again about the companies, and a refusal is not read without a dump", async context => {
  const reply = (text: string, isError: boolean) => ({ kind: "fleet", result: { outcome: "tool-result", result: { isError, content: [{ type: "text", text }] } } }) as never;
  const replies = [reply('{"message":"Review history lock is busy"}', true), reply('{"companies":{"state":"several"}}', false)];
  const clock = { ...admissionClock, now: () => 0, wait: () => Promise.resolve() };
  const signal = new AbortController().signal;
  const logged = context.mock.method(console, "error", () => undefined);
  const progress = context.mock.method(process.stderr, "write", () => true);
  await companiesAnswer("review_set_up_record", () => Promise.resolve(reply('{"companies":{"state":"several"}}', false)), signal, clock);
  assert.equal(progress.mock.callCount(), 0, "setup shows its own progress line only");
  assert.deepEqual(await companiesAnswer("review_set_up_record", () => Promise.resolve(replies.shift()!), signal, clock), { state: "several" });
  assert.deepEqual(await companiesAnswer("review_set_up_record", () => Promise.resolve(reply('{"code":"BAD_INPUT"}', true)), signal, clock), { state: "not-read" });
  assert.equal(logged.mock.callCount(), 0);
});

void test("the Providers link requires two configured gateway kinds", () => {
  const one = { state: "one", line: "Reduced: only Codex reviews.", settings: "/settings#providers" } as const;
  const codex = { port: 8001 }, claude = { port: 8002 };
  for (const mode of ["client", "gateway"] as const) {
    const line = (modelGateway: object) => companiesLine(one, addReviewerFrom({
      sidecar: { fleet: {}, allowedOrigins: ["https://web-host"] }, tunnel: { browserHostname: "web-host" },
      connector: { uplink: {}, modelGateway },
    } as unknown as Parameters<typeof addReviewerFrom>[0]));
    assert.equal(line({ mode, codex }), `${one.line}: sign in to it on this computer`);
    assert.equal(line({ mode, codex, claude }), `${one.line}: https://web-host/settings#providers`);
  }
});

void test("ending setup interrupts a busy reviewer retry without a second ask or a late diagnostic", async context => {
  const controller = new AbortController();
  const stopped = new Error("setup deadline");
  const logged = context.mock.method(console, "error", () => undefined);
  const paused = Promise.withResolvers<AbortSignal | undefined>();
  const clock = { ...admissionClock, now: () => 0, wait: (_milliseconds: number, signal?: AbortSignal) => {
    paused.resolve(signal);
    return new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
  } };
  let asks = 0;
  const answer = companiesAnswer("review_set_up_record", () => {
    asks++;
    return Promise.resolve({ kind: "local-unavailable", reason: "busy" });
  }, controller.signal, clock);
  assert.equal(await paused.promise, controller.signal);
  controller.abort(stopped);
  await assert.rejects(answer, stopped);
  assert.equal(asks, 1);
  assert.equal(logged.mock.callCount(), 0);
});
