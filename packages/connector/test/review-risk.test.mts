import assert from "node:assert/strict";
import { defaultReviewModelSettings, REVIEW_MODEL_SETTINGS_FILE_NAME, reviewSeatIdentity } from "@cairn/contract";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { CairnConfig } from "@cairn/contract/config";
import type { MergeReviewsInput } from "@cairn/contract/review-history-tools";
import { hostReviewRequest, prepareReviewHistoryRelay, REVIEW_HISTORY_PROTOCOL_VERSION, type ReviewHistoryServeOperation } from "@cairn/contract/fleet";
import { checkReviewHistory, createReviewHistory, openReviewHistory, ReviewHistoryError, openReviewRoundWriter } from "@cairn/review-store";
import { defaultReviewFastSeatIds } from "@cairn/critic-harness";
import { RISK_RULES, SCORE_VERSION, type StoredRiskAnswer } from "@cairn/review-store/risk";
import { createReviewHistoryHost } from "../src/review-history-host.ts";
import { KEPT } from "../src/review-risk.ts";

const commit = (letter: string) => letter.repeat(40);
const mergeBase = commit("c");
const note = "recording only, this is no permission to skip a panel";
const off = { picksPanel: false, note };

// GitHub for one changed file; `away` fails every request, `held` never answers.
function setup(context: TestContext, riskPicksPanel?: boolean, changed = "src/a.ts", existingDatabase?: string) {
  const directory = mkdtempSync(join(tmpdir(), "review-risk-"));
  const handles: { close: () => void }[] = [];
  // Windows can't remove an open database.
  context.after(() => {
    for (const handle of handles) handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const databasePath = existingDatabase ?? join(directory, "history.sqlite");
  if (existingDatabase === undefined) createReviewHistory(databasePath);
  const github = { away: false, held: false, headAway: false, limited: 0, workflows: false, cappedComparison: false, stalePage: false,
    baseTip: mergeBase, loads: 0, unloadable: 0, gone: "", asked: [] as { url: string; signal: AbortSignal }[], owners: [] as string[] };
  const limits: { milliseconds: number; expire: () => void }[] = [];
  const reports: string[] = [];
  let riskNow = Date.now() + 3_600_000;
  const answer = (url: string): unknown => {
    const head = /\.\.\.([0-9a-f]{40})/u.exec(url)?.[1] ?? commit("a");
    if (url.includes("/compare/")) {
      return { status: "ahead", total_commits: 1, commits: [{ sha: head }], merge_base_commit: { sha: mergeBase },
        files: github.cappedComparison
          ? Array.from({ length: 300 }, (_, index) => ({ filename: `src/file-${index}.ts`, status: "modified", additions: 1, deletions: 0 }))
          : [{ filename: changed, status: "modified", additions: 1, deletions: 0 }] };
    }
    if (url.includes("/commits/")) return [{ number: 1, state: "closed", head: { sha: url.split("/commits/")[1]!.slice(0, 40) } }];
    if (url.includes("/files?")) return [{ filename: changed, status: "modified", additions: 1, deletions: 0,
      contents_url: new URL(`?ref=${github.stalePage ? commit("b") : head}`, url).href }];
    if (url.includes("/pulls/")) return { number: Number(url.split("/").at(-1)), head: { sha: commit("a") },
      base: { sha: github.cappedComparison ? commit("d") : github.baseTip, ref: "main" }, changed_files: 1 };
    const rows = url.includes(mergeBase) ? [] : [{ path: changed, mode: "100644", type: "blob", sha: "head" }];
    return { truncated: false, tree: rows };
  };
  const nodeId = "writer";
  const config = { daemon: { nodeId }, reviewHistory: { dataHostNodeId: nodeId, databasePath, serveOnDataHost: true, ...(riskPicksPanel === undefined ? {} : { riskPicksPanel }) } } as CairnConfig;
  const route = createReviewHistoryHost(config, databasePath, join(directory, "config.json"), undefined, undefined, {
    requestToken: (owner) => {
      github.owners.push(owner);
      return Promise.resolve({ kind: "available", token: "fake", expiresAt: null });
    },
    report: (message) => {
      reports.push(message);
    },
    load: () => {
      github.loads += 1;
      if (github.unloadable === 0) return import("@cairn/review-store/risk");
      github.unloadable -= 1;
      return Promise.reject(new Error("not loaded"));
    },
    // After every round a case records, so a cut-off taken from the clock would count them.
    now: () => new Date(riskNow),
    deadline: (milliseconds) => {
      const controller = new AbortController();
      limits.push({ milliseconds, expire: () => controller.abort(new Error("time")) });
      return { signal: controller.signal, clear: () => {} };
    },
    fetch: (input, init) => {
      github.asked.push({ url: (input as string), signal: init!.signal! });
      if (github.held) return new Promise(() => {});
      if (github.headAway && (input as string).endsWith("/pulls/1")) return Promise.resolve(new Response("", { status: 502 }));
      if (github.limited) return Promise.resolve(new Response("", { status: 403, headers: github.limited === 1 ? { "x-ratelimit-remaining": "0" } : {} }));
      if (github.gone && (input as string).includes(`...${github.gone}`)) return Promise.resolve(new Response("", { status: 404 }));
      // Two workflow files are read at once: one request never answers, the other fails.
      if (github.workflows && (input as string).includes("/git/")) {
        if ((input as string).includes("/blobs/held")) return new Promise(() => {});
        if ((input as string).includes("/blobs/")) return Promise.resolve(new Response("", { status: 502 }));
        return Promise.resolve(Response.json({ truncated: false, tree: ["held", "failed"].map(sha =>
          ({ path: `.github/workflows/${sha}.yml`, mode: "100644", type: "blob", sha })) }));
      }
      return Promise.resolve(github.away ? new Response("", { status: 502 }) : Response.json(answer((input as string))));
    },
  });
  context.after(() => route.close!());
  const send = async (operation: ReviewHistoryServeOperation) => {
    const leg = (node: string) => ({ nodeId: node, role: "control" as const, current: true, protocolVersion: REVIEW_HISTORY_PROTOCOL_VERSION });
    const relayed = prepareReviewHistoryRelay({ ...hostReviewRequest("request", nodeId, { name: "review_report", arguments: { date: "" } }), operation },
      "forwarded", nodeId, leg("caller"), leg(nodeId));
    assert.equal(relayed.outcome, "forward");
    return route.serve!((relayed).frame, () => true);
  };
  const serve = async (operation: ReviewHistoryServeOperation) => {
    const reply = await send(operation);
    assert.ok(reply.outcome === "tool-result" && reply.result.isError !== true, JSON.stringify(reply));
    return JSON.parse((reply.result.content[0] as unknown as { text: string }).text) as Record<string, unknown>;
  };
  const ask = (arguments_: Record<string, string | number | undefined>) =>
    serve({ name: "review_risk_read", arguments: JSON.parse(JSON.stringify({ repo: "Owner/Repo", base: "main", ...arguments_ })) as Record<string, string> });
  let recorded = 0;
  const record = (target: string, extra: Record<string, unknown> = {}, census: Record<string, unknown> = {}) => serve({
    name: "review_record", operationId: `record-${++recorded}`, arguments: JSON.parse(JSON.stringify({
      repo: "Owner/Repo", correlationId: `round-${recorded}`, targetRef: target, pr: 1, changedFiles: ["src/a.ts"], findings: [],
      census: [{ seatId: "codex", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null }, ...census }],
      ...extra,
    })) as Record<string, never> });
  const rows = () => {
    const reading = new DatabaseSync(databasePath, { readOnly: true });
    try {
      if (!reading.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'review_risk_answer'").get()) return [];
      return reading.prepare("SELECT commit_sha, base, level, pr, cut_off, asked_by, answer_json FROM review_risk_answer ORDER BY commit_sha")
        .all() as { commit_sha: string; base: string; level: string | null; pr: number | null; cut_off: string; asked_by: string; answer_json: string }[];
    } finally {
      reading.close();
    }
  };
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise(setImmediate);
  };
  const opened = <Handle extends { close: () => void }>(handle: Handle) => {
    handles.push(handle);
    return handle;
  };
  return { opened, send, directory, databasePath, github, limits, reports, route, ask, record, rows, until,
    step: (milliseconds: number) => { riskNow += milliseconds; } };
}

void test("readiness risk isolates pull requests sharing a commit and preserves a completed legacy answer", async (context) => {
  const host = setup(context);
  const options = { databasePath: host.databasePath, environment: {} };
  const writer = host.opened(openReviewRoundWriter(options));
  const key = { repository: "owner/repo", commit: commit("a"), scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version };
  writer.recordRiskAnswer({ ...key, base: "main", mergeBase, pr: 1, cutOff: null, askedBy: "recording",
    answeredAt: "2026-12-02T00:00:00.000Z", level: "none", answer: { reasons: ["harmless-text"], causes: [] } });
  const withoutBase = [1, 2].map((number) => ({ repository: key.repository, number, head: key.commit, targetBranch: "main", baseTip: mergeBase }));
  const asks = withoutBase.map((pull) => ({ ...pull, mergeBase }));
  const read = async (asked: MergeReviewsInput["pullRequests"] = asks) => {
    const reply = await host.send({ name: "host_merge_reviews", arguments: { pullRequests: asked } });
    assert.ok(reply.outcome === "tool-result" && reply.result.isError !== true);
    const body = reply.result.content[0]?.text;
    assert.ok(typeof body === "string");
    return (JSON.parse(body) as { risk?: { state: string; level?: string } }[]).map(({ risk }) => risk);
  };
  assert.deepEqual(await read(withoutBase), [undefined, undefined]);
  assert.equal(host.github.asked.length, 0);
  assert.deepEqual((await read()).map((risk) => risk?.state), ["calculating", "calculating"]);
  const reader = host.opened(openReviewHistory(options));
  const exact = (pr: number) => reader.readRiskAnswer({ ...key, scope: { pr, targetBranch: "main", mergeBase } });
  await host.until(() => exact(1) !== undefined && exact(2) !== undefined);
  assert.deepEqual([reader.readRiskAnswer(key)?.level, exact(1)?.level, exact(2)?.level], ["none", "quick", "quick"]);
  assert.deepEqual((await read()).map((risk) => risk?.state), ["answered", "answered"]);
});

void test("readiness risk backs off and stops after repeated unread inputs", async (context) => {
  const host = setup(context);
  const repository = "owner/repo", head = commit("a"), pr = 1;
  const pull = { repository, number: pr, head, targetBranch: "main", mergeBase, baseTip: mergeBase };
  const ask = () => host.send({ name: "host_merge_reviews", arguments: { pullRequests: [pull] } });
  const reader = host.opened(openReviewHistory({ databasePath: host.databasePath, environment: {} }));
  const exact = (number = pr) => reader.readRiskAnswer({ repository, commit: head, scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version,
    scope: { pr: number, targetBranch: "main", mergeBase } });
  host.github.away = true;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await Promise.all([ask(), ask()]);
    await host.until(() => exact()?.answer.attempts === attempt);
    assert.equal(host.github.asked.length, attempt);
    await ask();
    await new Promise(setImmediate);
    assert.equal(host.github.asked.length, attempt);
    host.step(120_000);
  }
  const exhausted = exact();
  assert.ok(exhausted);
  assert.equal(exhausted.answer.retryAt, undefined);
  const terminal = await ask();
  assert.match(JSON.stringify(terminal), /could-not-decide/u);
  await new Promise(setImmediate);
  assert.equal(host.github.asked.length, 3);
  host.github.away = false;
  host.step(180_000);
  await host.send({ name: "review_report", arguments: { date: "2026-12-02" } });
  await new Promise(setImmediate);
  assert.ok(host.github.asked.length > 3, "the report starts a new exact risk request");
  await host.until(() => exact()?.answer.attempts === 4);
  assert.equal(exact()?.level, "quick");
  assert.equal(exact()?.answer.baseCommit, mergeBase);
  const writer = host.opened(openReviewRoundWriter({ databasePath: host.databasePath, environment: {} }));
  const nextPr = 2, baseTip = commit("d");
  host.github.baseTip = baseTip;
  const prior = host.github.asked.length;
  writer.recordRiskAnswer({ ...exhausted, pr: nextPr, scope: { pr: nextPr, targetBranch: "main", mergeBase } });
  await host.send({ name: "host_merge_reviews", arguments: { pullRequests: [{ ...pull, number: nextPr, baseTip }] } });
  await new Promise(setImmediate);
  assert.ok(host.github.asked.length > prior, "the live poll starts a new exact risk request");
  await host.until(() => exact(nextPr)?.answer.attempts === 4);
  assert.deepEqual([exact(nextPr)?.level, exact(nextPr)?.answer.baseCommit], ["quick", baseTip]);
});

void test("readiness risk retries a stale file page for the same pinned pull", async (context) => {
  const host = setup(context);
  host.github.cappedComparison = true;
  host.github.stalePage = true;
  const repository = "owner/repo", head = commit("a"), pr = 1;
  const pull = { repository, number: pr, head, targetBranch: "main", mergeBase, baseTip: commit("d") };
  const ask = () => host.send({ name: "host_merge_reviews", arguments: { pullRequests: [pull] } });
  const reader = host.opened(openReviewHistory({ databasePath: host.databasePath, environment: {} }));
  const exact = () => reader.readRiskAnswer({ repository, commit: head, scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version,
    scope: { pr, targetBranch: "main", mergeBase } });
  await ask();
  await host.until(() => exact() !== undefined);
  assert.deepEqual(exact()?.answer.causes, ["head"]);
  assert.ok(exact()?.answer.retryAt);
  host.github.stalePage = false;
  host.step(120_000);
  await ask();
  await host.until(() => exact()?.answer.attempts === 2);
  assert.equal(exact()?.level, "quick");
});

void test("one commit has one answer, whoever asks and with whatever base, and another rules version its own", async (context) => {
  const host = setup(context);
  assert.deepEqual(await host.ask({ commit: commit("a") }), { state: "calculating", ...off });
  await host.until(() => host.rows().length === 1);
  const again = await host.ask({ commit: commit("a"), base: "release" });
  assert.deepEqual([again.state, again.level, again.scoreVersion, again.rulesVersion, again.note], ["answered", "quick", 1, RISK_RULES.version, note]);
  assert.deepEqual(again.facts, { lines: 1, files: 1, areas: 1, entropy: 0, tests: 0, docs: 0, deleted: 0, fresh: 0, linesNotCounted: false, ci: 0,
    prs30: 0, hot60: 0, recentRound: false });
  await host.record(commit("a"));
  await new Promise(setImmediate);
  assert.deepEqual(host.rows().map((row) => [row.base, row.asked_by]), [["main", "panel-start"]]);

  const writer = host.opened(openReviewRoundWriter({ databasePath: host.databasePath, environment: {} }));
  const reader = host.opened(openReviewHistory({ databasePath: host.databasePath, environment: {} }));
  const next = RISK_RULES.version + 1;
  const key = { repository: "owner/repo", commit: commit("a"), scoreVersion: 1, rulesVersion: RISK_RULES.version };
  const other: StoredRiskAnswer = { ...key, base: "", rulesVersion: next, mergeBase: null, pr: null, cutOff: null, askedBy: "recording",
    answeredAt: "2026-12-02T00:00:00.000Z", level: "full", answer: { reasons: [], causes: [] } };
  writer.recordRiskAnswer(other);
  writer.recordRiskAnswer({ ...other, rulesVersion: RISK_RULES.version });
  assert.deepEqual([reader.readRiskAnswer(key)?.level, reader.readRiskAnswer({ ...key, rulesVersion: next })?.level], ["quick", "full"]);
});

void test("with GitHub away the round is recorded, and only the unread answer is replaced", async (context) => {
  const host = setup(context);
  host.github.away = true;
  assert.equal((await host.record(`Owner/Repo@${commit("a")}`)).ok, true);
  await host.until(() => host.rows().length === 1);
  const [unread] = host.rows();
  assert.deepEqual([unread!.level, (JSON.parse(unread!.answer_json) as { input: string }).input, unread!.asked_by, unread!.base],
    [null, "unread-change", "recording", ""]);
  assert.deepEqual(host.github.owners, ["owner"]);
  host.github.away = false;
  const shown = await host.ask({ commit: commit("a"), base: undefined, pr: 1 });
  assert.deepEqual([shown.state, shown.input], ["could-not-decide", "unread-change"]);
  await host.until(() => host.rows()[0]!.level !== null);
  host.github.away = true;
  const asked = host.github.asked.length;
  const kept = await host.ask({ commit: commit("a"), base: undefined, pr: 1 });
  assert.deepEqual([kept.state, kept.level], ["answered", "quick"]);
  await new Promise(setImmediate);
  assert.deepEqual([host.github.asked.length, host.rows().length], [asked, 1]);
});

void test("reading the daily report asks again for an answer that GitHub failed, and not for a repository it can't read", async (context) => {
  const host = setup(context);
  host.github.away = true;
  await host.record(commit("a"));
  await host.until(() => host.rows().length === 1);
  host.github.away = false;
  await host.send({ name: "review_report", arguments: { date: "2026-12-22" } });
  await host.until(() => host.rows()[0]!.level !== null);
  assert.equal(host.rows().length, 1);
});

void test("a tree under a fixed ID is asked for once across calculations", async (context) => {
  const host = setup(context);
  await host.record(commit("a"));
  await host.until(() => host.rows().length === 1);
  await host.record(commit("b"));
  await host.until(() => host.rows().length === 2);
  assert.equal(host.github.asked.filter((request) => request.url.includes(`/git/trees/${mergeBase}`)).length, 1);
});

void test("a round without a commit, or with one GitHub no longer has, is read at the pull request's head and says so", async (context) => {
  const host = setup(context);
  await host.record("head");
  await host.until(() => host.rows().length === 1);
  host.github.gone = commit("b");
  await host.record(commit("b"));
  await host.until(() => host.rows().length === 2);
  assert.deepEqual(host.rows().map((row) => [row.commit_sha, row.level, (JSON.parse(row.answer_json) as { fromHead?: true }).fromHead]),
    [[commit("a"), "quick", true], [commit("b"), "quick", true]]);
});

void test("a head that can't be read for a round without a commit writes one line", async (context) => {
  const host = setup(context);
  host.github.away = true;
  await host.record("head");
  await host.until(() => host.reports.length > 0);
  for (let turn = 0; turn < 20; turn += 1) await new Promise(setImmediate);
  assert.deepEqual(host.reports, ["The pull request's head was not read"]);
});

void test("an input that is no commit is named, and nothing is calculated", async (context) => {
  const host = setup(context);
  assert.deepEqual(await host.ask({ commit: "main" }), { state: "could-not-decide", input: "no commit", ...off });
  await host.record("head", { pr: undefined });
  await host.until(() => host.reports.includes("Risk answer: unread, no commit"));
  assert.deepEqual([host.github.asked.length, host.rows().length], [0, 0]);
});

void test("a commit is cut off at its earliest stored round, also when its calculation was never made", async (context) => {
  const host = setup(context);
  await host.record(commit("a"), {}, { startedAt: "2026-11-02T03:04:05.000Z", durationMs: 1, durationSource: "measured", timedOut: false });
  await host.until(() => host.rows().length === 1);
  const unasked = await host.record(commit("b"), { correlationId: "backfill:owner/repo#1:codex" });
  await host.ask({ commit: commit("b") });
  await host.until(() => host.rows().length === 2);
  const reader = host.opened(openReviewHistory({ databasePath: host.databasePath, environment: {} }));
  const recordedAt = reader.readRound(String(unasked.roundKey))!.round.recorded_at;
  assert.deepEqual(host.rows().map((row) => row.cut_off), ["2026-11-02T03:04:05.000Z", recordedAt]);
});

void test("an unread answer tried again keeps its cut-off, asker and history", async (context) => {
  const score = async (later: boolean) => {
    const host = setup(context);
    host.github.away = true;
    await host.record(commit("a"));
    await host.until(() => host.rows().length === 1);
    const [first] = host.rows();
    if (later) {
      await host.record(commit("b"), { pr: 2 });
      await host.until(() => host.rows().length === 2);
    }
    host.github.away = false;
    await host.ask({ commit: commit("a"), pr: 1 });
    await host.until(() => host.rows()[0]!.level !== null);
    const [again] = host.rows();
    assert.deepEqual([again!.cut_off, again!.asked_by, again!.base], [first!.cut_off, "recording", ""]);
    return (JSON.parse(again!.answer_json) as { score: number }).score;
  };
  assert.equal(await score(true), await score(false));
});

void test("a calculation that waits for GitHub holds up no record", async (context) => {
  const host = setup(context);
  host.github.held = true;
  assert.equal((await host.ask({ commit: commit("a") })).state, "calculating");
  await host.until(() => host.github.asked.length === 1);
  assert.equal((await host.record(commit("b"))).ok, true);
});

void test("two calculations run at once, and ten seconds or a closing connector cancels their requests", async (context) => {
  const host = setup(context);
  host.github.held = true;
  for (const letter of ["a", "a", "b", "d"]) await host.ask({ commit: commit(letter) });
  await host.until(() => host.github.asked.length === 2);
  await new Promise(setImmediate);
  assert.deepEqual([host.github.asked.length, host.limits.map((limit) => limit.milliseconds)], [2, [10_000, 10_000]]);
  host.limits[0]!.expire();
  await host.until(() => host.github.asked.length === 3);
  assert.equal(host.rows().length, 1);
  host.route.close!();
  await host.until(() => host.github.asked.every((request) => request.signal.aborted));
  assert.equal(host.rows().length, 1);
});

void test("a round of the review-bot sweep starts nothing", async (context) => {
  const host = setup(context);
  await host.record(commit("a"), { correlationId: "backfill:owner/repo#1:codex" });
  await host.record(commit("d"), { correlationId: "bot-review:owner/repo#1:abc:coderabbit" });
  await host.record(commit("b"));
  await host.until(() => host.rows().some((row) => row.commit_sha === commit("b")));
  assert.deepEqual(host.rows().map((row) => row.commit_sha), [commit("b")]);
  assert.ok(!host.github.asked.some((request) => request.url.includes(commit("a"))));
});

void test("a revision 5 store with the answer table opens for reading and writing", async (context) => {
  const host = setup(context);
  await host.ask({ commit: commit("a"), pr: 1 });
  await host.until(() => host.rows().length === 1);
  const writer = host.opened(openReviewRoundWriter({ databasePath: host.databasePath, environment: {} }));
  const called = writer.writeWithReceipt({ callerNodeId: "host", operationId: "wrong" },
    { operation: "risk-wrong", input: { number: 1, level: "full", words: "it moved data" }, timestamp: "2026-12-02T00:00:00.000Z" });
  assert.match(JSON.stringify(called), /"recorded"/u);
  // Setup's check, with all three risk tables and the receipt in the store.
  checkReviewHistory(host.databasePath);
  openReviewHistory({ databasePath: host.databasePath, environment: {} }).close();
  openReviewRoundWriter({ databasePath: host.databasePath, environment: {} }).close();
  assert.equal((await host.record(commit("b"))).ok, true);
});

void test("a failed GitHub request ends the calculation's other requests", async (context) => {
  const host = setup(context);
  host.github.workflows = true;
  await host.ask({ commit: commit("a") });
  await host.until(() => host.rows().length === 1);
  assert.ok(host.github.asked.find((request) => request.url.includes("/blobs/held"))!.signal.aborted);
});

void test("a base is sent to GitHub as a path, and one that would leave it is refused", async (context) => {
  const host = setup(context);
  const refused = await host.send({ name: "review_risk_read", arguments: { repo: "Owner/Repo", commit: commit("a"), base: "release/../../x" } });
  assert.match(JSON.stringify(refused), /BAD_INPUT/u);
  await host.ask({ commit: commit("a"), base: "release/1 0" });
  await host.until(() => host.rows().length === 1);
  assert.ok(host.github.asked.some((request) => request.url.includes(`/compare/release/1%200...${commit("a")}`)));
});

void test("a recorded round starts one calculation and a refused record none", async (context) => {
  const host = setup(context);
  const refused = await host.send({ name: "review_record", operationId: "refused", arguments: {
    repo: "Owner/Repo", correlationId: "refused", targetRef: commit("b"), changedFiles: [], findings: [], supersedesRoundKey: "no-such-round",
    census: [{ seatId: "codex", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }] } });
  assert.ok(refused.outcome === "tool-result" && refused.result.isError === true, JSON.stringify(refused));
  await host.record(commit("a"));
  await host.until(() => host.rows().length === 1);
  assert.equal(host.limits.length, 1);
});

void test("decisions about a stored run start the risk answer from the round the host built", async (context) => {
  const host = setup(context);
  const run = { version: 1, runId: "panel-run", repository: "owner/repo", commit: commit("a"), tree: commit("b"), targetBranch: "main",
    targetCommit: commit("c"), mergeBase: commit("c"), changedFiles: ["src/a.ts"], filesNotInPatch: [], cleanBefore: true, cleanAfter: true,
    complete: true, stopCode: null, brief: { text: "Review it", bytes: 9, sha256: "d".repeat(64) },
    seats: [{ seatId: "sonnet", askedModel: "sonnet", cannotRunHere: false, votes: true, status: "reviewed", text: "VERDICT: SHIP",
      startedAt: "2026-12-28T00:00:00.000Z", durationMs: 5 }] };
  const stored = await host.send({ name: "review_run_record", operationId: "run", arguments: run });
  assert.ok(stored.outcome === "tool-result" && stored.result.isError !== true, JSON.stringify(stored));
  const missing = await host.send({ name: "review_findings_record", operationId: "missing", arguments: { runId: "no-run", findings: [] } });
  assert.ok(missing.outcome === "tool-result" && missing.result.isError === true, JSON.stringify(missing));
  await host.send({ name: "review_findings_record", operationId: "decided", arguments: { runId: "panel-run", findings: [], pr: 1 } });
  await host.until(() => host.rows().length === 1);
  assert.deepEqual(host.rows().map((row) => [row.commit_sha, row.asked_by]), [[commit("a"), "recording"]]);
});

void test("a question past a hundred waiting ones is reported", async (context) => {
  const host = setup(context);
  host.github.held = true;
  for (let index = 0; index < 103; index += 1) await host.ask({ commit: index.toString(16).padStart(40, "0") });
  assert.ok(host.reports.includes("Risk answer was dropped, too many are waiting"));
});

void test("a panel's unread answer keeps its own cut-off after the round is recorded, in one row", async (context) => {
  const host = setup(context);
  host.github.away = true;
  await host.ask({ commit: commit("a") });
  await host.until(() => host.rows().length === 1);
  const [first] = host.rows();
  host.github.away = false;
  await host.record(commit("a"));
  await host.until(() => host.rows()[0]!.level !== null);
  assert.deepEqual(host.rows().map((row) => [row.cut_off, row.asked_by, row.base]), [[first!.cut_off, "panel-start", "main"]]);
});

void test("a pull request number that GitHub does not name for the commit is not stored", async (context) => {
  const host = setup(context);
  await host.ask({ commit: commit("a"), pr: 9 });
  await host.ask({ commit: commit("b"), pr: 1 });
  await host.until(() => host.rows().length === 2);
  assert.deepEqual(host.rows().map((row) => row.pr), [null, 1]);
});

void test("the comparison starts at the panel's base commit, and the row says so", async (context) => {
  const host = setup(context);
  await host.ask({ commit: commit("a"), baseCommit: commit("e") });
  await host.until(() => host.rows().length === 1);
  assert.ok(host.github.asked.some((request) => request.url.includes(`/compare/${commit("e")}...${commit("a")}`)));
  assert.equal((JSON.parse(host.rows()[0]!.answer_json) as { baseCommit: string }).baseCommit, commit("e"));
});

void test("a refused record loads nothing, and a service that failed to start is started again", async (context) => {
  const host = setup(context);
  host.github.unloadable = 1;
  await host.send({ name: "review_record", operationId: "refused", arguments: {
    repo: "Owner/Repo", correlationId: "refused", targetRef: commit("b"), changedFiles: [], findings: [], supersedesRoundKey: "no-such-round",
    census: [{ seatId: "codex", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }] } });
  assert.equal(host.github.loads, 0);
  const question: ReviewHistoryServeOperation = { name: "review_risk_read", arguments: { repo: "Owner/Repo", commit: commit("a") } };
  assert.match(JSON.stringify(await host.send(question)), /STORE_ERROR/u);
  assert.equal((await host.ask({ commit: commit("a") })).state, "calculating");
  assert.equal(host.github.loads, 2);
});

void test("a store that cannot be read is named", async (context) => {
  const host = setup(context);
  await host.ask({ commit: commit("a") });
  await host.until(() => host.rows().length === 1);
  writeFileSync(host.databasePath, "not a database".repeat(512));
  const reply = await host.send({ name: "review_risk_read", arguments: { repo: "Owner/Repo", commit: commit("a") } });
  assert.match(JSON.stringify(reply), /Review history could not be read/u);
});

void test("only a failure that can pass is tried again, the longest waiting first, and a retry keeps the mark of the present head", async (context) => {
  const host = setup(context);
  const writer = host.opened(openReviewRoundWriter({ databasePath: host.databasePath, environment: {} }));
  const unread = (index: number, cause: string, fromHead?: true) => writer.recordRiskAnswer({
    repository: "owner/repo", commit: index.toString(16).padStart(40, "0"), scoreVersion: 1, rulesVersion: RISK_RULES.version, base: "main", mergeBase: null, pr: 1,
    cutOff: "2026-12-01T00:00:00.000Z", askedBy: "panel-start", answeredAt: `2026-12-01T00:${String(index).padStart(2, "0")}:00.000Z`, level: null,
    answer: { reasons: ["unread-change"], causes: [cause], ...(fromHead && { fromHead }) },
  });
  const settled = ["Error: The commit is already in the base", "Error: GitHub answered 404", "Error: GitHub answered 403",
    "Error: No GitHub token for owner: missing", "SyntaxError: the map is not valid JSON"];
  settled.forEach((cause, index) => unread(index + 1, cause));
  const passing = ["Error: GitHub answered 502", "Error: GitHub answered 429", "Error: GitHub answered 403 (rate limit)",
    "Error: No GitHub token for owner: unavailable", "Error: Risk calculation ran out of time", "TypeError: fetch failed",
    String(new ReviewHistoryError("busy", "Review history lock is busy")), "TypeError: terminated", "changed"];
  for (let index = 0; index < 26; index += 1) unread(index + 10, passing[index % passing.length]!, index === 0 ? true : undefined);
  await host.send({ name: "review_report", arguments: { date: "2026-12-22" } });
  await host.until(() => host.rows().filter((row) => row.level !== null).length === 25);
  const open = host.rows().filter((row) => row.level === null).map((row) => Number.parseInt(row.commit_sha, 16));
  assert.deepEqual(open, [1, 2, 3, 4, 5, 35]);
  const marked = host.rows().find((row) => Number.parseInt(row.commit_sha, 16) === 10)!;
  assert.equal((JSON.parse(marked.answer_json) as { fromHead?: true }).fromHead, true);
});

void test("a 403 is stored as a rate limit only when GitHub says it is one", async (context) => {
  const host = setup(context);
  host.github.limited = 1;
  await host.ask({ commit: commit("a") });
  await host.until(() => host.rows().length === 1);
  host.github.limited = 2;
  await host.ask({ commit: commit("b") });
  await host.until(() => host.rows().length === 2);
  const causes = host.rows().map((row) => (JSON.parse(row.answer_json) as { causes: string[] }).causes[0]);
  assert.deepEqual(causes, ["Error: GitHub answered 403 (rate limit)", "Error: GitHub answered 403"]);
});

void test("at most four trees are kept, so an older one is asked for again", async (context) => {
  const host = setup(context);
  for (const [index, letter] of ["a", "b", "d", "e", "f"].entries()) {
    await host.record(commit(letter));
    await host.until(() => host.rows().length === index + 1);
  }
  assert.ok(host.github.asked.filter((request) => request.url.includes(`/git/trees/${mergeBase}`)).length > 1);
});

void test("a head that can't be read for a lost commit is the cause kept, so it is tried again", async (context) => {
  const host = setup(context);
  host.github.gone = commit("b");
  host.github.headAway = true;
  await host.ask({ commit: commit("b"), pr: 1 });
  await host.until(() => host.rows().length === 1);
  assert.deepEqual((JSON.parse(host.rows()[0]!.answer_json) as { causes: string[] }).causes, ["Error: GitHub answered 502"]);
});

void test("a lost commit that is still the head is read once and isn't marked as another commit", async (context) => {
  const host = setup(context);
  host.github.gone = commit("a");
  await host.ask({ commit: commit("a"), pr: 1 });
  await host.until(() => host.rows().length === 1);
  assert.equal(host.github.asked.filter((request) => request.url.includes(`...${commit("a")}`)).length, 1);
  assert.equal((JSON.parse(host.rows()[0]!.answer_json) as { fromHead?: true }).fromHead, undefined);
});

void test("a report that failed retries nothing", async (context) => {
  const host = setup(context);
  host.github.away = true;
  await host.ask({ commit: commit("a") });
  await host.until(() => host.rows().length === 1);
  host.github.away = false;
  const asked = host.github.asked.length;
  const reply = await host.send({ name: "review_report", arguments: { date: "2026-02-30" } });
  assert.ok(reply.outcome === "tool-result" && reply.result.isError === true, JSON.stringify(reply));
  for (let turn = 0; turn < 20; turn += 1) await new Promise(setImmediate);
  assert.equal(host.github.asked.length, asked);
});

void test("the kept counts are four trees and two hundred blobs", () => {
  assert.deepEqual(Object.entries(KEPT), [["trees", 4], ["blobs", 200]]);
});

void test("a capped comparison cannot use today's README-only pull request to approve a skip against an older base", async (context) => {
  const host = setup(context, true, "README.md");
  host.github.cappedComparison = true;
  const question = { commit: commit("a"), baseCommit: mergeBase, pr: 1 };
  await host.ask(question);
  await host.until(() => host.rows().length === 1);
  const answer = await host.ask(question);
  const reply = await host.send({ name: "review_no_panel_record", operationId: "capped-skip",
    arguments: { runId: "capped-skip", repository: "owner/repo", commit: question.commit, targetBranch: "main", mergeBase,
      scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version } });
  assert.ok(reply.outcome === "tool-result", JSON.stringify(reply));
  const { code } = JSON.parse((reply.result.content[0] as unknown as { text: string }).text) as { code?: string };
  assert.deepEqual([answer.state, answer.mergeBase, code], ["could-not-decide", null, "PANEL_NEEDED"]);
});

void test("the risk answer uses the default fast roster when the legacy rule differs", async context => {
  const original = RISK_RULES.quickSeats;
  Object.defineProperty(RISK_RULES, "quickSeats", { value: ["sonnet"] });
  context.after(() => Object.defineProperty(RISK_RULES, "quickSeats", { value: original }));
  const host = setup(context, true);
  await host.ask({ commit: commit("a"), pr: 1 });
  await host.until(() => host.rows().length === 1);
  const answer = await host.ask({ commit: commit("a"), pr: 1 });
  assert.equal(answer.state, "answered");
  assert.notDeepEqual(defaultReviewFastSeatIds, RISK_RULES.quickSeats);
  assert.deepEqual(answer.quickSeats, defaultReviewFastSeatIds);
});

void test("no panel is stored only with the switch on, and only for the text change, base and merge base the host judged", async (context) => {
  const change = (more: object = {}) => ({ runId: "no-panel-1", repository: "owner/repo", commit: commit("a"), targetBranch: "main", mergeBase,
    scoreVersion: 1, rulesVersion: RISK_RULES.version, ...more });
  let sent = 0;
  const store = async (host: ReturnType<typeof setup>, more: object = {}, operationId = `no-panel-${++sent}`) => {
    const reply = await host.send({ name: "review_no_panel_record", operationId, arguments: change(more) });
    assert.ok(reply.outcome === "tool-result", JSON.stringify(reply));
    const { status, code, message } = JSON.parse((reply.result.content[0] as unknown as { text: string }).text) as Record<string, string>;
    return status ?? `${code}: ${message}`;
  };
  const answered = async (picks: boolean | undefined, file: string, pr?: number) => {
    const host = setup(context, picks, file);
    await host.ask({ commit: commit("a"), pr });
    await host.until(() => host.rows().length === 1);
    return host;
  };
  for (const picks of [undefined, false]) assert.match(await store(await answered(picks, "README.md", 1)), /^PANEL_NEEDED: The risk level picks no panel on this host/u);
  const withoutPr = await answered(true, "README.md");
  assert.equal((await withoutPr.ask({ commit: commit("a") })).pr, null);
  assert.match(await store(withoutPr), /^PANEL_NEEDED: no pull request is known for the commit/u);
  const text = await answered(true, "README.md", 1);
  const legacy = await answered(true, "README.md", 1);
  const legacyDB = legacy.opened(new DatabaseSync(legacy.databasePath));
  legacyDB.exec("UPDATE review_risk_answer SET base = ''");
  assert.equal(await store(legacy), "recorded");
  const said = await text.ask({ commit: commit("a") });
  assert.deepEqual([said.picksPanel, said.level, said.mergeBase, said.quickSeats, said.pr], [true, "none", mergeBase, ["codex-gpt-6.2-sol", "sonnet", "conventions"], 1]);
  for (const other of [{ commit: commit("b") }, { rulesVersion: RISK_RULES.version + 1 }]) assert.match(await store(text, other), /^PANEL_NEEDED: no answer is stored/u);
  assert.match(await store(text, { mergeBase: commit("d") }), /^PANEL_NEEDED: the answer was read against another merge base/u);
  const writer = text.opened(openReviewRoundWriter({ databasePath: text.databasePath, environment: {} }));
  writer.recordRiskAnswer({ repository: "owner/repo", commit: commit("d"), scoreVersion: 1, rulesVersion: RISK_RULES.version, base: "main", mergeBase, pr: 1, cutOff: null,
    askedBy: "recording", answeredAt: "2026-12-02T00:00:00.000Z", level: "none", answer: { reasons: ["very-low-score"], causes: [] } });
  assert.match(await store(text, { commit: commit("d") }), /^PANEL_NEEDED: the stored level is not none for text/u, "code");
  text.github.gone = commit("b");
  await text.ask({ commit: commit("b"), pr: 1 });
  await text.until(() => text.rows().length === 3);
  assert.match(await store(text, { commit: commit("b") }), /^PANEL_NEEDED: the answer was read at another commit/u);
  const readings = async () => Promise.all(([
    { name: "host_reviews", arguments: { pullRequests: [{ repository: "owner/repo", number: 1, head: commit("a") }], tickets: [] } },
    { name: "review_run_read", arguments: { repository: "owner/repo", commit: commit("a") } }, { name: "review_query", arguments: { pr: 1 } },
  ] satisfies ReviewHistoryServeOperation[]).map(text.send));
  const before = await readings();
  assert.match(JSON.stringify(before), /not-recorded/u);
  assert.deepEqual([await store(text, {}, "same"), await store(text, {}, "same")], ["recorded", "recorded"]);
  assert.deepEqual(await readings(), before, "no reader of reviews takes the row for one");
  const head = commit("a"), targetBranch = "main";
  const pulls = [
    { repository: "owner/repo", number: 1, noPanel: { head, targetBranch } },
    { repository: "owner/repo", number: 1, noPanel: { head: commit("b"), targetBranch } },
    { repository: "owner/repo", number: 1, noPanel: { head, targetBranch: "release" } },
    { repository: "owner/repo", number: 2, noPanel: { head, targetBranch } },
    { repository: "other/repo", number: 1, noPanel: { head, targetBranch } },
    { repository: "owner/repo", number: 1 },
  ];
  const answer = await text.send({ name: "host_reviews", arguments: { pullRequests: pulls, tickets: [] } });
  assert.ok(answer.outcome === "tool-result", JSON.stringify(answer));
  const body = JSON.parse((answer.result.content[0] as unknown as { text: string }).text) as { pullRequests?: unknown };
  assert.deepEqual(body.pullRequests, pulls.map(({ repository, number }, index) => ({
    repository, number, round: null, ...(index === 0 && { noPanel: { head, targetBranch } }),
  })));

  // Its printed result is no run and no round either.
  const printed = { version: 11, panelStatus: "not-needed", headSha: commit("a"), ...change(), level: "none", reasons: said.reasons } as unknown as Record<string, string>;
  for (const name of ["review_run_record", "review_record"] as const) {
    assert.match(JSON.stringify(await text.send({ name, operationId: `printed-${name}`, arguments: printed })), /BAD_INPUT/u, name);
  }
  const reading = text.opened(new DatabaseSync(text.databasePath, { readOnly: true }));
  const rows = reading.prepare("SELECT * FROM review_no_panel").all().map((row) => ({ ...row, recorded_at: "" }));
  assert.deepEqual(rows, [{ node_id: "caller", run_id: "no-panel-1", repo: "owner/repo", pr: 1, commit_sha: commit("a"), target_branch: "main", merge_base: mergeBase,
    level: "none", reasons_json: JSON.stringify(said.reasons), score_version: 1, rules_version: RISK_RULES.version, recorded_at: "" }]);
});

void test("host reviews find decisions under linked repository names and hide them after the switch is off", async (context) => {
  const host = setup(context, true, "README.md");
  const head = commit("a"), targetBranch = "main";
  await host.ask({ commit: head, pr: 1 });
  await host.until(() => host.rows().length === 1);
  const stored = await host.send({ name: "review_no_panel_record", operationId: "rename", arguments: {
    runId: "rename", repository: "owner/repo", commit: head, targetBranch, mergeBase, scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version,
  } });
  assert.ok(stored.outcome === "tool-result" && stored.result.isError !== true);
  const writer = openReviewRoundWriter({ databasePath: host.databasePath, environment: {} });
  try {
    writer.changeRepositoryLink({ action: "link", githubId: 77, from: "owner/old", to: "owner/repo" });
    writer.changeRepositoryLink({ action: "link", githubId: 77, from: "owner/repo", to: "new/renamed" });
  } finally {
    writer.close();
  }
  const repositories = ["owner/old", "new/renamed", "other/renamed"];
  const decisions = async (reader: ReturnType<typeof setup>) => {
    const result = await reader.send({ name: "host_reviews", arguments: { tickets: [], pullRequests: repositories.map((repository) => ({
      repository, number: 1, noPanel: { head, targetBranch },
    })) } });
    assert.ok(result.outcome === "tool-result" && result.result.isError !== true);
    const answer = JSON.parse((result.result.content[0] as unknown as { text: string }).text) as { pullRequests: { noPanel?: unknown }[] };
    return answer.pullRequests.map(({ noPanel }) => noPanel ?? null);
  };
  assert.deepEqual(await decisions(host), [{ head, targetBranch }, { head, targetBranch }, null]);
  const disabled = setup(context, false, "README.md", host.databasePath);
  assert.deepEqual(await decisions(disabled), [null, null, null]);
});

void test("risk answers name the fast reviewers saved in Settings", async context => {
  const host = setup(context, true);
  const document = defaultReviewModelSettings();
  document.fast = document.fast.map(row => row.provider === "codex" ? { ...row, effort: "high" } : row);
  const file = join(host.directory, REVIEW_MODEL_SETTINGS_FILE_NAME);
  writeFileSync(file, JSON.stringify({ document, savedBy: "fixture", savedAt: new Date().toISOString(), previous: null, saveId: randomUUID() }));
  await host.ask({ commit: commit("a"), pr: 1 });
  await host.until(() => host.rows().length === 1);
  const expected = [...document.fast.map(row => reviewSeatIdentity("review", row.provider, row.model, row.effort).id), "conventions"];
  assert.deepEqual((await host.ask({ commit: commit("a"), pr: 1 })).quickSeats, expected);
  writeFileSync(file, "{invalid");
  assert.equal((await host.ask({ commit: commit("a"), pr: 1 })).quickSeats, undefined);
});

void test("merge reviews resolve pre-round asks across legacy rounds, later answers, and new file kinds", async (context) => {
  const host = setup(context, true);
  await host.ask({ commit: commit("a"), pr: 1 });
  await host.until(() => host.rows().length === 1);
  const reply = await host.ask({ commit: commit("a"), pr: 1 });
  assert.equal(reply.commit, commit("a"));
  assert.equal(typeof reply.answeredAt, "string");

  const brief = "brief";
  const sha = "0".repeat(64);
  const makeRun = (runId: string, headSha: string, pr: number, changedFiles: string[], startedAt: string, askedRisk?: Record<string, unknown>) => ({
    version: 1, runId, repository: "owner/repo", commit: headSha, tree: commit("9"), targetBranch: "main", targetCommit: mergeBase, mergeBase,
    changedFiles, filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
    pullRequest: { repository: "owner/repo", number: pr },
    brief: { text: brief, bytes: brief.length, sha256: sha },
    seats: [{ seatId: "codex", askedModel: "gpt-6.2-sol", cannotRunHere: false, votes: true, status: "reviewed", text: "VERDICT: SHIP", startedAt, durationMs: 1000 }],
    ...(askedRisk && { askedRisk }),
  });
  const storeRun = async (id: string, body: Record<string, unknown>, pr: number) => {
    const saved = await host.send({ name: "review_run_record", operationId: `run-${id}`, arguments: body as Record<string, never> });
    assert.ok(saved.outcome === "tool-result" && saved.result.isError !== true, JSON.stringify(saved));
    const findings = await host.send({ name: "review_findings_record", operationId: `fin-${id}`, arguments: { runId: id, findings: [], declinedHolds: [], pr } });
    assert.ok(findings.outcome === "tool-result" && findings.result.isError !== true, JSON.stringify(findings));
  };
  const readRoundRisk = async (pr: number, headSha: string, headFiles: string[]) => {
    const res = await host.send({ name: "host_merge_reviews", arguments: {
      pullRequests: [{ repository: "owner/repo", number: pr, head: headSha, targetBranch: "main", mergeBase, baseTip: mergeBase, headFiles }],
    } });
    assert.ok(res.outcome === "tool-result" && res.result.isError !== true);
    const body = res.result.content[0]?.text;
    assert.ok(typeof body === "string");
    return (JSON.parse(body) as { roundRisk?: Record<string, unknown> }[])[0]!.roundRisk;
  };

  // Legacy run without askedRisk reports unknown.
  await storeRun("legacy-1", makeRun("legacy-1", commit("1"), 10, ["src/a.ts"], "2027-01-01T22:17:00.000Z"), 10);
  assert.deepEqual(await readRoundRisk(10, commit("1"), ["src/a.ts"]), { state: "unknown", commit: commit("1") });

  // PR #11: first round asked quick, fix adds only another production file + test; first round's quick ask still governs over a later full ask.
  const quickAsk = { state: "answered", level: "quick", reasons: ["production-file"], commit: commit("2"), answeredAt: "2027-01-01T22:15:00.000Z", scoreVersion: 1, rulesVersion: 2 };
  const laterFull = { state: "answered", level: "full", reasons: ["score-full"], commit: commit("3"), answeredAt: "2027-01-01T22:30:00.000Z", scoreVersion: 1, rulesVersion: 2 };
  await storeRun("same-1", makeRun("same-1", commit("2"), 11, ["src/a.ts"], "2027-01-01T22:17:00.000Z", quickAsk), 11);
  await storeRun("same-2", makeRun("same-2", commit("3"), 11, ["src/a.ts", "src/b.ts", "test/a.test.ts"], "2027-01-01T22:31:00.000Z", laterFull), 11);
  assert.deepEqual(await readRoundRisk(11, commit("3"), ["src/a.ts", "src/b.ts", "test/a.test.ts"]), quickAsk);

  // PR #12: fix adds an auth dangerous place not covered by the first round; the second round's full ask now counts.
  const authFull = { state: "answered", level: "full", reasons: ["auth-place"], commit: commit("5"), answeredAt: "2027-01-01T22:30:00.000Z", scoreVersion: 1, rulesVersion: 2 };
  await storeRun("new-1", makeRun("new-1", commit("4"), 12, ["src/a.ts"], "2027-01-01T22:17:00.000Z", { ...quickAsk, commit: commit("4") }), 12);
  await storeRun("new-2", makeRun("new-2", commit("5"), 12, ["src/a.ts", "src/auth/login.ts"], "2027-01-01T22:31:00.000Z", authFull), 12);
  assert.deepEqual(await readRoundRisk(12, commit("5"), ["src/a.ts", "src/auth/login.ts"]), authFull);
});
