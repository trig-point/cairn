import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { CairnConfig } from "@cairn/contract/config";
import { hostReviewRequest, prepareReviewHistoryRelay, REVIEW_HISTORY_PROTOCOL_VERSION, type ReviewHistoryOperation } from "@cairn/contract/fleet";
import { openReviewHistory, openReviewRoundWriter, provisionReviewReceipts } from "@cairn/review-store";
import type { StoredRiskAnswer } from "@cairn/review-store/risk";
import { createReviewHistoryHost } from "../src/review-history-host.ts";

const ddl = readFileSync(new URL("../../review-store/test/fixtures/revision-5-a22f0896.sql", import.meta.url), "utf8");
const commit = (letter: string) => letter.repeat(40);
const mergeBase = commit("c");
const note = "recording only, this is no permission to skip a panel";

// GitHub for one changed file; `away` fails every request, `held` never answers.
function setup(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "review-risk-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "history.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`BEGIN; ${ddl}; COMMIT`);
  database.close();
  provisionReviewReceipts({ databasePath, environment: {} });
  const github = { away: false, held: false, asked: [] as { url: string; signal: AbortSignal }[], owners: [] as string[] };
  const limits: { milliseconds: number; expire: () => void }[] = [];
  const reports: string[] = [];
  const answer = (url: string): unknown => {
    const head = /\.\.\.([0-9a-f]{40})/u.exec(url)?.[1] ?? commit("a");
    if (url.includes("/compare/")) {
      return { status: "ahead", total_commits: 1, commits: [{ sha: head }], merge_base_commit: { sha: mergeBase },
        files: [{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0 }] };
    }
    if (url.includes("/commits/")) return [];
    if (url.includes("/pulls/")) return { head: { sha: head }, base: { sha: mergeBase, ref: "main" }, changed_files: 1 };
    const rows = url.includes(mergeBase) ? [] : [{ path: "src/a.ts", mode: "100644", type: "blob", sha: "head" }];
    return { truncated: false, tree: rows };
  };
  const nodeId = "writer";
  const config = { daemon: { nodeId }, reviewHistory: { dataHostNodeId: nodeId, databasePath, serveOnDataHost: true } } as CairnConfig;
  const route = createReviewHistoryHost(config, databasePath, join(directory, "config.json"), undefined, undefined, {
    requestToken: (owner) => {
      github.owners.push(owner);
      return Promise.resolve({ kind: "available", token: "fake", expiresAt: null });
    },
    report: (message) => reports.push(message),
    now: () => new Date("2026-12-01T00:00:00.000Z"),
    deadline: (milliseconds) => {
      const controller = new AbortController();
      limits.push({ milliseconds, expire: () => controller.abort(new Error("time")) });
      return { signal: controller.signal, clear: () => {} };
    },
    fetch: (input, init) => {
      github.asked.push({ url: (input as string), signal: init!.signal! });
      if (github.held) return new Promise(() => {});
      return Promise.resolve(github.away ? new Response("", { status: 502 }) : Response.json(answer((input as string))));
    },
  });
  context.after(() => route.close!());
  const serve = async (operation: ReviewHistoryOperation) => {
    const leg = (node: string) => ({ nodeId: node, role: "control" as const, current: true, protocolVersion: REVIEW_HISTORY_PROTOCOL_VERSION });
    const relayed = prepareReviewHistoryRelay({ ...hostReviewRequest("request", nodeId, { name: "review_report", arguments: { date: "" } }), operation },
      "forwarded", nodeId, leg("caller"), leg(nodeId));
    assert.equal(relayed.outcome, "forward");
    const reply = await route.serve!((relayed).frame, () => true);
    assert.ok(reply.outcome === "tool-result" && reply.result.isError !== true, JSON.stringify(reply));
    return JSON.parse((reply.result.content[0] as unknown as { text: string }).text) as Record<string, unknown>;
  };
  const ask = (arguments_: Record<string, string | number | undefined>) =>
    serve({ name: "review_risk_read", arguments: JSON.parse(JSON.stringify({ repo: "Owner/Repo", base: "main", ...arguments_ })) as Record<string, string> });
  let recorded = 0;
  const record = (target: string, extra: Record<string, unknown> = {}, census: Record<string, unknown> = {}) => serve({
    name: "review_record", operationId: `record-${++recorded}`, arguments: {
      repo: "Owner/Repo", correlationId: `round-${recorded}`, targetRef: target, pr: 1, changedFiles: ["src/a.ts"], findings: [],
      census: [{ seatId: "codex", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null }, ...census }],
      ...extra,
    } });
  const rows = () => {
    const reading = new DatabaseSync(databasePath, { readOnly: true });
    try {
      if (!reading.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'review_risk_answer'").get()) return [];
      return reading.prepare("SELECT commit_sha, base, level, cut_off, asked_by, answer_json FROM review_risk_answer ORDER BY commit_sha, base")
        .all() as { commit_sha: string; base: string; level: string | null; cut_off: string; asked_by: string; answer_json: string }[];
    } finally {
      reading.close();
    }
  };
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise(setImmediate);
  };
  return { databasePath, github, limits, reports, route, ask, record, rows, until };
}

void test("the same commit asked twice keeps one answer, and another base or rules version its own", async (context) => {
  const host = setup(context);
  assert.deepEqual(await host.ask({ commit: commit("a") }), { state: "calculating", note });
  await host.until(() => host.rows().length === 1);
  const again = await host.ask({ commit: commit("a") });
  assert.deepEqual([again.state, again.level, again.scoreVersion, again.rulesVersion, again.note], ["answered", "quick", 1, 1, note]);
  await host.ask({ commit: commit("a"), base: "release" });
  await host.until(() => host.rows().length === 2);
  assert.deepEqual(host.rows().map((row) => row.base), ["main", "release"]);

  const writer = openReviewRoundWriter({ databasePath: host.databasePath, environment: {} });
  const reader = openReviewHistory({ databasePath: host.databasePath, environment: {} });
  context.after(() => {
    writer.close();
    reader.close();
  });
  const key = { repository: "owner/repo", commit: commit("a"), base: "main", scoreVersion: 1, rulesVersion: 1 };
  const other: StoredRiskAnswer = { ...key, rulesVersion: 2, mergeBase: null, pr: null, cutOff: null, askedBy: "recording",
    answeredAt: "2026-12-02T00:00:00.000Z", level: "full", answer: { reasons: [], causes: [] } };
  writer.recordRiskAnswer(other);
  writer.recordRiskAnswer({ ...other, rulesVersion: 1 });
  assert.deepEqual([reader.readRiskAnswer(key)?.level, reader.readRiskAnswer({ ...key, rulesVersion: 2 })?.level], ["quick", "full"]);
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

void test("an input that is no commit is named, and nothing is calculated", async (context) => {
  const host = setup(context);
  assert.deepEqual(await host.ask({ commit: "main" }), { state: "could-not-decide", input: "no commit", note });
  await host.record("head");
  await host.until(() => host.reports.includes("Risk answer: unread, no commit"));
  assert.deepEqual([host.github.asked.length, host.rows().length], [0, 0]);
});

void test("the history is cut off at the first seat's start, or at the earliest record of the corrected chain", async (context) => {
  const host = setup(context);
  await host.record(commit("a"), {}, { startedAt: "2026-11-02T03:04:05.000Z", durationMs: 1, durationSource: "measured", timedOut: false });
  await host.until(() => host.rows().length === 1);
  const first = await host.record(commit("b"));
  await host.record(commit("d"), { supersedesRoundKey: first.roundKey });
  await host.until(() => host.rows().length === 3);
  const reader = openReviewHistory({ databasePath: host.databasePath, environment: {} });
  context.after(() => reader.close());
  const recordedAt = reader.readRound(String(first.roundKey))!.round.recorded_at;
  assert.deepEqual(host.rows().map((row) => row.cut_off), ["2026-11-02T03:04:05.000Z", recordedAt, recordedAt]);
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
  await host.record(commit("b"));
  await host.until(() => host.rows().length === 1);
  assert.deepEqual(host.rows().map((row) => row.commit_sha), [commit("b")]);
  assert.ok(!host.github.asked.some((request) => request.url.includes(commit("a"))));
});

void test("a revision 5 store with the answer table opens for reading and writing", async (context) => {
  const host = setup(context);
  await host.ask({ commit: commit("a") });
  await host.until(() => host.rows().length === 1);
  openReviewHistory({ databasePath: host.databasePath, environment: {} }).close();
  openReviewRoundWriter({ databasePath: host.databasePath, environment: {} }).close();
  assert.equal((await host.record(commit("b"))).ok, true);
});
