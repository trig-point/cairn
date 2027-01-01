import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { dispatchReviewHistoryTool, openReviewHistory, type ReviewToolStore } from "../src/index.ts";
import { loadSql } from "./support.mts";
import { serializeRoundPayload } from "../src/round/payload.ts";

type Seat = { voteWeight?: 1; id: string; status?: string; reason?: string; vote?: string; start?: string; minutes?: number; usage?: object; model?: string; askedModel?: string };
type Round = {
  label?: string; commit?: string; repo?: string; pr?: number; verdict?: string; recordedAt?: string; supersedes?: string | undefined;
  selected?: string[]; seats?: Seat[]; findings?: unknown; neonVotes?: boolean;
};

const later = "2026-12-30T12:00:00.000Z";
const noon = (day: string) => `${day}T17:00:00.000Z`;

function store(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "review-report-"));
  const databasePath = join(directory, "history.db");
  const writer = new DatabaseSync(databasePath);
  loadSql(writer, readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8"),
    "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  context.after(() => {
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let count = 0;
  const add = (round: Round = {}) => {
    const key = `round-${count += 1}`;
    const { seats = [{ id: "codex", start: noon("2026-12-22") }] } = round;
    const payload = {
      pr: round.pr, roundVerdict: round.verdict, selectedSeatIds: round.selected,
      census: seats.map(({ id, status = "reviewed", reason, vote, usage, model, askedModel, voteWeight }) =>
        ({ seatId: id, askedModel, voteWeight, outcome: { status, reason, verdict: vote, usage, observedModel: model } })),
      findings: "findings" in round ? round.findings : [],
      neonVotes: round.neonVotes,
    };
    writer.prepare(`INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable,
      comparability_reason, changed_files_json, payload_json, supersedes_round_key) VALUES (?, ?, ?, ?, ?, 'judge', 1, '', '[]', ?, ?)`)
      .run(key, round.label ?? key, round.repo ?? "owner/repo", round.commit ?? "sha", round.recordedAt ?? noon("2026-12-22"),
        JSON.stringify(payload), round.supersedes ?? null);
    for (const seat of seats) {
      writer.prepare(`INSERT INTO review_seat VALUES (?, ?, ?, 'block', NULL, '[]', NULL, NULL, ?, ?, NULL, NULL, 0, 0, 0, 0, 0)`)
        .run(key, seat.id, seat.status ?? "reviewed", seat.start ?? null, seat.minutes === undefined ? null : seat.minutes * 60_000);
    }
    return key;
  };
  const report = (date = "2026-12-22", now = later) => {
    const reader = openReviewHistory({ databasePath, environment: {} });
    try {
      return reader.queryReport(date, now);
    } finally {
      reader.close();
    }
  };
  const hostReviews = (pullRequests: [repository: string, number: number][], since?: string) => {
    const reader = openReviewHistory({ databasePath, environment: {} });
    try {
      const asked = pullRequests.map(([repository, number]) => ({ repository, number }));
      const store: ReviewToolStore = { ...reader, write: () => assert.fail("a read writes nothing") };
      const reply = dispatchReviewHistoryTool({ name: "host_reviews", arguments: { tickets: [], ...since === undefined ? { pullRequests: asked } : { pullRequests: [], tokens: { pullRequests: asked, since } } } }, store);
      const text = reply.outcome === "tool-result" ? reply.result.content[0]?.text : assert.fail(reply.outcome);
      return JSON.parse(typeof text === "string" ? text : "{}") as { code?: string; message?: string; pullRequests: { round: unknown }[]; tokens: { pullRequests: object[]; unnamedRounds: object[] } };
    } finally {
      reader.close();
    }
  };
  const lastRounds = (...pullRequests: [repository: string, number: number][]) => hostReviews(pullRequests);
  const tokens = (since: string, ...pullRequests: [repository: string, number: number][]) => hostReviews(pullRequests, since).tokens;
  return { writer, add, report, lastRounds, tokens };
}

void test("an Eastern day follows the clock change and leaves its end out", (context) => {
  const { add, report } = store(context);
  for (const start of ["2026-11-01T03:59:59.999Z", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z", "2026-11-02T05:00:00.000Z"]) {
    add({ seats: [{ id: "codex", start }] });
  }
  const { day, week } = report("2026-11-01");
  assert.deepEqual([day.from, day.to, day.rounds], ["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", 2]);
  assert.deepEqual([week.from, week.to], ["2026-10-26T04:00:00.000Z", day.to]);
});

void test("a round belongs to the day it started, or was recorded when no start is known", (context) => {
  const { add, report } = store(context);
  add({ recordedAt: noon("2026-12-25"), seats: [{ id: "codex", start: "2026-12-23T04:59:00.000Z" }] });
  add({ seats: [{ id: "codex" }] });
  add({ label: "backfill:bot" });
  const replaced = add();
  add({ supersedes: replaced });
  const { day } = report();
  assert.deepEqual([day.rounds, day.botRounds, day.datedByRecord], [3, 1, 1]);
});

void test("the host's read gives each pull request's recorded rounds, without one a later record replaced", (context) => {
  const { add, tokens } = store(context);
  const [first, second] = ["a".repeat(40), "b".repeat(40)];
  const replaced = add({ pr: 7, commit: first, verdict: "SHIP", recordedAt: noon("2026-12-01") });
  add({ pr: 7, commit: `agent/branch@${second}`, recordedAt: noon("2026-12-02"), supersedes: replaced, seats: [{ id: "codex" }] });
  add({ pr: 7, commit: first, verdict: "HOLD", recordedAt: noon("2026-12-03"), seats: [{ id: "codex", start: noon("2026-11-30") }] });
  const [answer, unknown] = tokens(noon("2026-11-01"), ["owner/repo", 7], ["owner/none", 7]).pullRequests as { recorded: unknown }[];
  assert.deepEqual(answer?.recorded, [{ recordedAt: noon("2026-12-03"), startedAt: noon("2026-11-30"), commit: first, judged: true }, { recordedAt: noon("2026-12-02"), commit: second, judged: false }]);
  assert.deepEqual(unknown?.recorded, []);
});

void test("a recorded round without a stored panel run of its repository and commit is counted, a bot round is not", (context) => {
  const { writer, add, report } = store(context);
  const commit = "a".repeat(40);
  add({ commit, repo: "Owner/Repo" });
  add({ commit: `owner/repo@${"b".repeat(40)}` });
  add({ commit: "c".repeat(40), label: "backfill:swept" });
  assert.equal(report().day.withoutStoredRun, 2);
  writer.exec(`CREATE TABLE review_panel_run (
  node_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  body_json TEXT NOT NULL,
  brief_gzip BLOB NOT NULL,
  PRIMARY KEY (node_id, run_id)
) STRICT, WITHOUT ROWID`);
  writer.prepare("INSERT INTO review_panel_run VALUES ('node', 'run', 'owner/repo', ?, ?, '{}', x'00')").run(commit, noon("2026-12-22"));
  assert.equal(report().day.withoutStoredRun, 1);
  assert.match(report().markdown, /^- Rounds without a stored panel run: 1$/mu);
});

void test("a day that is not over stays out of the week and an empty one says so", (context) => {
  const { report } = store(context);
  const { day, week, previousWeek, proposals, markdown } = report("2026-12-22", noon("2026-12-22"));
  assert.deepEqual([day.over, day.recorded], [false, false]);
  assert.deepEqual([week.to, previousWeek.to], [day.from, week.from]);
  assert.equal(proposals.status, "not enough data");
  assert.match(markdown, /The day is not over\.\nNo recorded rounds on this day\./u);
  assert.match(markdown, /Made Dec 22, 2026, 12:00 PM ET\. Time zone: America\/New_York\./u);
});

void test("pull requests count every round up to the window end, by stored number or the label's only one", (context) => {
  const { add, report } = store(context);
  add({ pr: 7, commit: "one", verdict: "SHIP", recordedAt: noon("2026-12-01"), seats: [] });
  add({ label: "fix-pr-7", repo: "repo", commit: "two" });
  add({ label: "owner/repo#7", commit: "two", verdict: "HOLD" });
  add({ label: "pr-7-after-#8" });
  add({ pr: 7, commit: "three", recordedAt: noon("2026-12-28"), seats: [] });
  const { day, markdown } = report();
  assert.deepEqual(day.pullRequests.list, [{ repo: "owner/repo", pr: 7, rounds: 3, commits: 2, results: ["SHIP", "?", "HOLD"] }]);
  assert.match(markdown, /\| owner\/repo#7 \| 3 \| 2 \| SHIP, \?, HOLD \|/u);
  assert.deepEqual([day.knownPr, day.rounds], [2, 3]);
  assert.deepEqual(day.results, { ship: 0, hold: 1, notRecorded: 2 });
  assert.deepEqual(day.afterShip, { rounds: 2, resultKnown: 1 });
});

void test("seats report their own votes, accepted findings, missing reviews and lone holds", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  add({ pr: 1, commit: "one", selected: ["caller:model", "codex", "grok", "qwen"], seats: [
    { id: "caller:model", start, minutes: 1 }, { id: "codex", vote: "HOLD", start, minutes: 4 },
    { id: "grok", status: "unavailable", reason: "Account limit is used up, resets Friday", start },
    { id: "qwen", status: "no_output", reason: "CLI seat stopped" },
  ], findings: [{ foundBy: "codex", assessment: "accepted" }, { foundBy: "codex", assessment: "unadjudicated" }] });
  add({ pr: 1, commit: "two", seats: [{ id: "codex", start: noon("2026-12-22").replace("17", "18"), minutes: 2 }] });
  const { day } = report();
  const [, codex, grok, qwen] = day.seats;
  assert.deepEqual([codex?.votes, codex?.findings, codex?.onlyHoldThenNewCommit],
    [{ ship: 0, hold: 1, notRecorded: 1 }, { accepted: 1, assessed: 1 }, { withAcceptedFinding: 1, without: 0 }]);
  assert.deepEqual([grok?.withoutReview, grok?.topReason, qwen?.topReason], [1, "quota", "CLI seat stopped"]);
  assert.equal(day.lostRounds, 1);
  assert.deepEqual(day.time, { medianMs: 3 * 60_000, measured: 2 });
  const before = noon("2026-12-21");
  add({ seats: [
    { id: "a", status: "under_delivered", reason: "Announced 3, delivered 1", start: before },
    { id: "b", status: "no_output", reason: "Not finished at 429.7 s" },
    { id: "c", status: "unavailable", reason: "API status 429" },
    { id: "d", status: "unavailable", reason: "Request rejected (429) · No account can serve this model" },
    { id: "caller:model" },
  ] });
  const unlisted = report("2026-12-21").day;
  assert.deepEqual(unlisted.seats.map((seat) => [seat.seat, seat.selected, seat.withoutReview, seat.withoutReviewForQuota]),
    [["a", 1, 1, 0], ["b", 1, 1, 0], ["c", 1, 1, 0], ["caller:model", 0, 0, 0], ["d", 1, 1, 1]]);
  assert.equal(unlisted.lostRounds, 1);
});

void test("a seat outside the vote reports no vote and no lone hold, and keeps its findings", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  add({ pr: 1, commit: "one", seats: [{ id: "codex", vote: "SHIP", start }, { id: "neon-agy", vote: "HOLD", start }],
    findings: [{ foundBy: "neon-agy", assessment: "accepted" }] });
  add({ pr: 1, commit: "two", seats: [{ id: "codex", vote: "SHIP", start: noon("2026-12-22").replace("17", "18") }] });
  // One voting review of two seats is no lost round: the seat outside the vote cannot lose it.
  assert.equal(report().day.lostRounds, 0);
  const neon = report().day.seats.find((seat) => seat.seat === "neon-agy");
  assert.deepEqual([neon?.votes, neon?.findings, neon?.onlyHoldThenNewCommit],
    [{ ship: 0, hold: 0, notRecorded: 0 }, { accepted: 1, assessed: 1 }, { withAcceptedFinding: 0, without: 0 }]);
});

void test("a Neon vote counts only in a round stored with the mark", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  add({ pr: 1, commit: "one", seats: [{ id: "neon-agy", vote: "HOLD", start }] });
  add({ pr: 2, commit: "two", neonVotes: true, seats: [{ id: "neon-agy", vote: "SHIP", start }] });
  assert.deepEqual(report().day.seats.find((seat) => seat.seat === "neon-agy")?.votes, { ship: 1, hold: 0, notRecorded: 0 });
});

void test("each round's judge is counted once by its furthest result", (context) => {
  const { writer, add, report } = store(context);
  const run = (round: string, id: string, status: string, failure: string | null = null, time = noon("2026-12-22")) => writer.prepare(
    "INSERT INTO review_judge_run VALUES (?, ?, 'model', 'high', 0, 'known', NULL, ?, ?, '', ?, ?)")
    .run(id, round, status, failure, time, time);
  const retried = add();
  run(retried, "a", "failed", "timeout");
  run(retried, "b", "completed");
  run(add(), "c", "failed", "timeout");
  run(add(), "d", "skipped");
  const skippedThenFailed = add();
  run(skippedThenFailed, "f", "skipped");
  run(skippedThenFailed, "g", "failed", "crash", "2026-12-22T17:01:00.000Z");
  run(add(), "e", "claimed");
  add();
  assert.deepEqual(report("2026-12-22", noon("2026-12-22")).day.judge,
    { judged: 1, running: 1, skipped: 1, neverAsked: 1, failed: { timeout: 1, crash: 1 } });
});

void test("proposals need twenty cases and name their numbers", (context) => {
  const { add, report } = store(context);
  const seats = (day: string, status: string) => [{ id: "codex", status, reason: "CLI seat stopped", start: noon(day) }];
  for (let pr = 1; pr <= 20; pr += 1) {
    add({ pr, selected: ["codex"], seats: seats("2026-12-12", "reviewed") });
    for (const commit of pr === 1 ? ["one", "two", "three"] : ["one"]) {
      add({ pr: 100 + pr, commit, selected: ["codex"], seats: seats("2026-12-20", pr <= 3 ? "no_output" : "reviewed") });
    }
  }
  assert.deepEqual(report().proposals, { status: "proposals", items: [
    "Pull requests with 3 or more reviewed commits: 1, week before 0. Read their later findings.",
    "codex: no review in 5 of 22 rounds, not for quota. Most frequent reason: CLI seat stopped",
  ] });
  for (let index = 0; index < 8; index += 1) add({ seats: seats("2026-12-20", "reviewed") });
  const unknown = report();
  assert.equal(unknown.comparable, false);
  assert.equal(unknown.proposals.items.length, 1);
});

const spent = (pool: string, inputTokens: number | null, cachedInputTokens: number | null, outputTokens: number | null) =>
  ({ pool, inputTokens, cachedInputTokens, outputTokens });
const sum = (billing: string, input: number | null, cached: number | null, output: number | null, knownRuns: number, unknownRuns: number,
  lowerBound: boolean) => ({ billing, input, cached, output, knownRuns, unknownRuns, lowerBound });

void test("a round with unknown token runs gives lower bounds and names the seats", (context) => {
  const { writer, add, report } = store(context);
  const start = noon("2026-12-22");
  const key = add({ pr: 4, seats: [
    { id: "sonnet", model: "claude-sonnet", usage: spent("claude-cap", 10, 90, 5), start },
    { id: "codex", start },
    { id: "empty", usage: spent("gateway-budget", 0, 0, 0), start },
    { id: "muse", usage: spent("muse-cap", null, null, null), start },
  ], findings: [{ foundBy: "sonnet", assessment: "accepted" }] });
  writer.prepare("INSERT INTO review_judge_run VALUES (?, ?, 'judge-model', 'high', 0, 'unknown', 'Subscription seat', 'completed', NULL, '', ?, ?)")
    .run("run", key, start, start);
  const { day, markdown } = report();
  assert.deepEqual(day.tokens.total, [
    sum("gateway budget", null, null, null, 0, 1, true), sum("not recorded", null, null, null, 0, 1, true),
    sum("subscription", 100, 90, 5, 1, 2, true),
  ]);
  assert.deepEqual(day.tokens.unknownSeats.map((entry) => entry.seat), ["codex", "empty", "judge", "muse"]);
  assert.match(markdown, /## Tokens of the day\n\nTokens are unknown for these runs, so the totals may be too low: codex 1 of 1, /u);
  assert.match(markdown, /\| codex \| not recorded \| not recorded \| unknown \| unknown \| unknown \| 1 \| 0 of 0 assessed \|/u);
  assert.match(markdown, /\| sonnet \| claude-sonnet \| subscription \| at least 100 \| at least 90 \| at least 5 \| 0 \| 1 of 1 assessed \|/u);
  assert.match(markdown, /\| subscription \| at least 100 \| at least 90 \| at least 5 \| 2 \|/u);
});

void test("GLM 5.3 and 5.4 are counted apart under their one seat ID, a failure by the model its reason names", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  const finding = { foundBy: "glm-gw", assessment: "accepted" };
  const glm = (seat: Omit<Seat, "id">, findings: object[] = []) => add({ seats: [{ id: "glm-gw", start, ...seat }], findings });
  glm({ model: "glm-5.3", vote: "SHIP", usage: spent("gateway-budget", 10, 0, 5) });
  glm({ model: "glm-5.4", vote: "HOLD", usage: spent("gateway-budget", 20, 0, 5) }, [finding]);
  glm({ status: "unavailable", reason: "Gateway answered HTTP 502 for model glm-5.3: yo-refused: 400/invalid_request_error" });
  glm({ status: "unavailable", reason: "Gateway model list has no model glm-5.4" });
  glm({ status: "unavailable", reason: "Gateway answered HTTP 502 for model glm-5.4: yo-refused" });
  glm({ status: "unavailable", reason: "Seat route unavailable" });
  add({ selected: ["glm-gw"], seats: [] });
  const { day, markdown } = report();
  assert.deepEqual(day.seats.map(({ seat, selected, withoutReview, votes, findings }) => [seat, selected, withoutReview, votes.ship, votes.hold, findings.accepted]), [
    ["glm-gw (glm-5.3)", 2, 1, 1, 0, 0], ["glm-gw (glm-5.4)", 3, 2, 0, 1, 1], ["glm-gw (model not recorded)", 2, 2, 0, 0, 0],
  ]);
  assert.match(markdown, /\| glm-gw \(glm-5\.4\) \| glm-5\.4 \| gateway budget \|.* 1 of 1 assessed \|/u);
});

void test("the daily seat and token tables group Helium reviews across efforts", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  for (const [id, model] of [["hydrogen-agy", "gemini-helium-medium"], ["review.gemini.high.gemini-helium", "gemini-helium-high"],
    ["hydrogen-agy", "gemini-4-hydrogen"]] as const) {
    add({ seats: [{ id, model, start, vote: "SHIP", usage: spent("gateway-budget", 10, 0, 5) }],
      findings: [{ foundBy: id, assessment: "accepted" }] });
  }
  add({ seats: [
    { id: "hydrogen-agy", model: "gemini-helium-medium", start, vote: "HOLD" },
    { id: "review.gemini.high.gemini-helium", start, status: "no_output" },
  ] });
  const { day, markdown } = report();
  assert.deepEqual(day.seats.map(({ seat, selected, withoutReview, votes, findings }) =>
    [seat, selected, withoutReview, votes.ship, votes.hold, findings.accepted]),
    [["gemini-helium", 3, 0, 2, 1, 2], ["hydrogen-agy", 1, 0, 1, 0, 1]]);
  assert.match(markdown, /\| gemini-helium \|[^\n]+2 of 2 assessed \|/u);
  assert.doesNotMatch(markdown, /review\.gemini\.high\.gemini-helium/u);
});

void test("duplicate Helium reviews prefer HOLD over SHIP and SHIP over an unrecorded verdict", (context) => {
  const { add, report } = store(context);
  const pinned = { id: "hydrogen-agy", model: "gemini-helium" };
  const derived = { id: "review.gemini.high.gemini-helium", vote: "SHIP" };
  for (const other of [{ ...pinned, vote: "HOLD" }, pinned]) {
    add({ seats: [other, derived] });
    add({ seats: [derived, other] });
  }
  const [helium] = report().day.seats;
  assert.equal(helium?.seat, "gemini-helium");
  assert.deepEqual(helium?.votes, { hold: 2, ship: 2, notRecorded: 0 });
});

void test("Helium token rows retain the lower bound when a run did not record its model", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  add({ seats: [{ id: "review.gemini.high.gemini-helium", start, model: "gemini-helium-high", usage: spent("gateway-budget", 20, 0, 5) }] });
  add({ seats: [{ id: "hydrogen-agy", start, askedModel: "gemini-helium", status: "unavailable" }] });
  const { day, markdown } = report();
  assert.deepEqual(day.tokens.seats, [
    { seat: "gemini-helium", model: "gemini-helium", sums: [sum("gateway budget", 20, 0, 5, 1, 0, true)] },
    { seat: "gemini-helium", model: "not recorded", sums: [sum("not recorded", null, null, null, 0, 1, true)] },
  ]);
  assert.match(markdown, /\| gemini-helium \| gemini-helium \| gateway budget \| at least 20 \|/u);
});

void test("a GLM run without a model name makes the tokens of each GLM row a lower bound", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  add({ seats: [{ id: "glm-gw", start, model: "glm-5.4", usage: spent("gateway-budget", 20, 0, 5) }] });
  add({ seats: [{ id: "glm-gw", start, status: "unavailable", reason: "Seat route unavailable" }] });
  const named = report().day.tokens.seats.find((entry) => entry.model === "glm-5.4");
  assert.deepEqual(named, { seat: "glm-gw (glm-5.4)", model: "glm-5.4", sums: [sum("gateway budget", 20, 0, 5, 1, 0, true)] });
});

void test("subscription tokens stay apart from paid ones and the busiest pull request is proposed", (context) => {
  const { add, report } = store(context);
  const seats = [
    { id: "a", usage: spent("dollars", 100, 40, 10) },
    { id: "b", usage: spent("codex-cap", 1000, 400, 100) },
    { id: "c", usage: spent("gateway-budget", 7, 0, 1) },
  ];
  for (let index = 0; index < 3; index += 1) add({ pr: 9, seats });
  for (let pr = 10; pr < 27; pr += 1) add({ pr, seats: [seats[1] as Seat] });
  const { day, proposals } = report();
  assert.deepEqual(day.tokens.total, [
    sum("gateway budget", 21, 0, 3, 3, 0, false), sum("paid", 300, 120, 30, 3, 0, false),
    sum("subscription", 20_000, 8000, 2000, 20, 0, false),
  ]);
  assert.deepEqual(day.tokens.pullRequests[0]?.sums.map((entry) => [entry.billing, entry.input]),
    [["gateway budget", 21], ["paid", 300], ["subscription", 3000]]);
  assert.equal(day.tokens.rounds.length, 20);
  assert.deepEqual(proposals, { status: "proposals",
    items: ["owner/repo#9 took 330 of the day's 330 paid tokens over 3 rounds. Read why it took 3 rounds."] });
});

void test("a day without any token data shows unknown, never zero", (context) => {
  const { add, report } = store(context);
  add({ pr: 1 });
  const { day, proposals, markdown } = report();
  assert.deepEqual(day.tokens.total, [sum("not recorded", null, null, null, 0, 1, true)]);
  assert.match(markdown, /\| not recorded \| unknown \| unknown \| unknown \| 1 \|/u);
  assert.deepEqual(proposals.items, []);
  assert.doesNotMatch(report("2026-12-20").markdown, /Tokens of the day/u);
});

void test("a run that may belong to a row or lacks some tokens makes it a lower bound", (context) => {
  const { add, report } = store(context);
  add({ seats: [
    { id: "sonnet", model: "claude-sonnet", usage: spent("claude-cap", 1, 2, 3) },
    { id: "a", model: "m1", usage: spent("dollars", 10, 0, 1) },
    { id: "cut", model: "m2", status: "no_output", usage: spent("codex-cap", 5, 0, 1) },
    { id: "short", model: "m3", status: "truncated", usage: spent("gateway-budget", 6, 0, 1) },
    { id: "caller:model" },
    { id: "caller:metered", model: "m4", usage: spent("codex-cap", 4, 0, 1) },
  ] });
  add({ seats: [{ id: "a", status: "no_output" }] });
  const { seats } = report().day.tokens;
  assert.deepEqual(seats.map((entry) => [entry.seat, entry.model, entry.sums[0]?.input, entry.sums[0]?.lowerBound]), [
    ["a", "m1", 10, true], ["a", "not recorded", null, true], ["caller:metered", "m4", 4, false],
    ["cut", "m2", 5, true], ["short", "m3", 6, true], ["sonnet", "claude-sonnet", 3, true],
  ]);
});

void test("a judge counts under its billing and not at all when it made no model call", (context) => {
  const { writer, add, report } = store(context);
  const judge = (id: string, status: string, cost: string, unavailable: string | null) => writer.prepare(
    "INSERT INTO review_judge_run VALUES (?, ?, 'judge-model', 'high', 0, ?, ?, ?, NULL, '', ?, ?)")
    .run(id, add(), cost, unavailable, status, noon("2026-12-22"), noon("2026-12-22"));
  judge("gateway", "completed", "unknown", "Gateway budget usage has no dollar rate");
  judge("empty", "completed", "known", null);
  judge("refused", "failed", "known", null);
  const runs = report().day.tokens.total.map((entry) => [entry.billing, entry.unknownRuns]);
  assert.deepEqual(runs, [["gateway budget", 1], ["not recorded", 3]]);
});

void test("the cost proposal takes only a free place and needs known pull request numbers", (context) => {
  const paid = { id: "a", usage: spent("dollars", 100, 0, 10) };
  const day = () => {
    const made = store(context);
    for (let index = 0; index < 20; index += 1) made.add({ pr: index < 3 ? 9 : 10 + index, seats: [paid] });
    return made;
  };
  const costs = (items: string[]) => items.filter((item) => item.includes("tokens")).length;
  const free = day();
  assert.equal(costs(free.report().proposals.items), 1);
  for (let index = 0; index < 6; index += 1) free.add({ seats: [paid] });
  assert.equal(costs(free.report().proposals.items), 0);
  const full = day();
  const failed = ["f1", "f2", "f3"].map((id) => ({ id, status: "config_error", reason: "broken" }));
  for (let index = 0; index < 20; index += 1) {
    full.add({ pr: 100, selected: ["f1", "f2", "f3"], seats: failed, recordedAt: noon("2026-12-20") });
  }
  const { items } = full.report().proposals;
  assert.deepEqual([items.length, costs(items)], [3, 0]);
});

void test("the text lists the biggest rounds after the weeks and each seat's findings once", (context) => {
  const { add, report } = store(context);
  for (let index = 1; index <= 21; index += 1) {
    add({ pr: index, commit: `branch@${String(index).padStart(2, "0")}abcdef0123`, seats: [
      { id: "a", model: index <= 2 ? "m1" : "m2", usage: spent(index === 2 ? "codex-cap" : "dollars", index, 0, 0) },
    ] });
  }
  const { day, markdown } = report();
  assert.equal(day.tokens.rounds.length, 21);
  assert.match(markdown, /## 7 days before[\s\S]*## Tokens per round of the day\n\nThe 20 rounds with the most tokens\. Rounds left out: 1\./u);
  assert.match(markdown, /\| 21abcdef0 \| paid \| 21 \|/u);
  assert.doesNotMatch(markdown, /01abcdef0/u);
  assert.match(markdown, /\| a \| m1 \| paid \|[^\n]*\| 0 of 0 assessed \|\n\| a \| m1 \| subscription \|[^\n]*\| {2}\|\n\| a \| m2 \| paid \|[^\n]*\| {2}\|/u);
});

void test("a pull request's last round is found by its recorded number, and a late correction keeps its place", (context) => {
  const { writer, add, lastRounds } = store(context);
  const at = (hour: number) => `2026-12-22T${hour}:00:00.000Z`;
  const panel = (hour: number) => [{ id: "codex", start: at(hour) }];
  const first = add({ pr: 1, commit: "c1", verdict: "SHIP", seats: panel(10) });
  add({ pr: 1, commit: "c2", verdict: "HOLD", seats: panel(12), recordedAt: at(13) });
  add({ pr: 1, commit: "c1", verdict: "HOLD", seats: panel(10), recordedAt: at(20), supersedes: first });
  add({ label: "pr-2-r1", commit: "c3", verdict: "SHIP", seats: panel(10) });
  add({ pr: 9, label: "pr-2-r2", verdict: "HOLD", seats: panel(12) });
  add({ label: "pr-2 and pr-3", verdict: "HOLD", seats: panel(13) });
  add({ pr: 2, label: "backfill:bot", verdict: "HOLD", seats: panel(14) });
  add({ pr: 4, commit: "c4", verdict: "SHIP", seats: panel(10) });
  // Their keys end in 9 and 10, so the later key in text order was stored first.
  add({ pr: 7, commit: `pr:7@${"a".repeat(40)}`, verdict: "SHIP", seats: panel(10) });
  add({ pr: 7, commit: "c7", verdict: "HOLD", seats: panel(10) });
  add({ pr: 8, commit: "c8", verdict: "SHIP", seats: panel(10), recordedAt: at(14) });
  add({ pr: 8, commit: "c9", verdict: "HOLD", seats: panel(10), recordedAt: at(13) });
  add({ pr: 4, commit: "c5", seats: panel(12) });
  add({ pr: 5, commit: "c6", verdict: "SHIP", repo: "repo", seats: panel(10) });
  // Neither another repository's round nor a sweep round is opened, so text that is not JSON there breaks nothing.
  for (const key of [add({ repo: "owner/other" }), add({ label: "backfill:other" })]) writer.prepare("UPDATE review_round SET payload_json = 'x' WHERE round_key = ?").run(key);
  const round = (number: number, result: string, commit: string, hour: number) => ({ number, result, commit, at: at(hour),
    ...result === "not-recorded" ? { worst: result, touches: [result] } : { worst: "none", touches: [] } });
  const cases: [string, [string, number], unknown][] = [
    ["a corrected round 1 recorded last stays round 1", ["owner/repo", 1], round(2, "HOLD", "c2", 12)],
    ["a label counts only without a number, and only when it names one", ["owner/repo", 2], round(1, "SHIP", "c3", 10)],
    ["a newest round without a result is not answered with the earlier one", ["owner/repo", 4], round(2, "not-recorded", "c5", 12)],
    ["another spelling of the repository", ["Owner/Repo", 5], round(1, "SHIP", "c6", 10)],
    ["same start and record time: the round's key decides, and the commit is given without its ref", ["owner/repo", 7], round(2, "SHIP", "a".repeat(40), 10)],
    ["same start time: the record time decides", ["owner/repo", 8], round(2, "SHIP", "c8", 10)],
    ["no round", ["owner/repo", 6], null],
  ];
  const answer = lastRounds(...cases.map(([, asked]) => asked)).pullRequests;
  for (const [index, [name, [repository, number], expected]] of cases.entries()) assert.deepEqual(answer[index], { repository, number, round: expected }, name);
});

void test("a pull request's last round answers its worst open finding and what the open findings touch, and no text of one", (context) => {
  const { add, lastRounds } = store(context);
  const finding = (marks: object) => ({ summary: "private words", foundBy: "codex", severity: "low", critical: false, touches: [], ...marks });
  const unread = ["not-recorded"];
  const cases: [string, Round, string, string[]][] = [
    ["a critical finding outranks an unmarked one", { verdict: "HOLD", findings: [finding({ critical: undefined }), finding({ critical: true })] }, "critical", []],
    ["a security finding on a round that ships", { verdict: "SHIP", findings: [finding({ severity: "medium", touches: ["security"] }), finding({})] }, "medium", ["security"]],
    ["one unmarked finding hides the worst", { verdict: "HOLD", findings: [finding({ severity: "high" }), finding({ critical: undefined })] }, "not-recorded", []],
    ["a finding judged false is closed", { verdict: "SHIP", findings: ["false_positive", "hallucination"].map((assessment) => finding({ assessment, critical: true, touches: ["keys"] })) }, "none", []],
    ["a finding without a judgment is open", { verdict: "SHIP", findings: [finding({ severity: "high", assessment: "unadjudicated" })] }, "high", []],
    ["mixed touches come in one order, with the unmarked one last", { verdict: "HOLD", findings: [finding({ touches: undefined }), finding({ touches: ["data-migration", "money"] }), finding({ touches: ["money", "security"] })] },
      "low", ["security", "money", "data-migration", "not-recorded"]],
    ["no result, all closed", { findings: [finding({ assessment: "false_positive" })] }, "not-recorded", unread],
    ["no result, an open finding that touches nothing", { findings: [finding({ severity: "high" })] }, "high", unread],
    ["no seat reviewed", { verdict: "SHIP", seats: [{ id: "codex", status: "no_output", reason: "empty" }] }, "not-recorded", unread],
    ["only the caller's own review", { verdict: "SHIP", seats: [{ id: "caller:model" }, { id: "codex", status: "no_output", reason: "empty" }] }, "not-recorded", unread],
    ["no stored list", { verdict: "SHIP", findings: undefined }, "not-recorded", unread],
    ["checked and nothing found", { verdict: "SHIP" }, "none", []],
  ];
  for (const [index, [, round]] of cases.entries()) add({ ...round, pr: index + 1 });
  const answer = lastRounds(...cases.map((_, index): [string, number] => ["owner/repo", index + 1]));
  for (const [index, [name, , worst, touches]] of cases.entries()) {
    const { worst: gotWorst, touches: gotTouches } = answer.pullRequests[index]!.round as { worst: string; touches: string[] };
    assert.deepEqual([gotWorst, gotTouches], [worst, touches], name);
  }
  assert.doesNotMatch(JSON.stringify(answer), /private words/u);
});

void test("a findings value that cannot be read fails the read by name, without its text", (context) => {
  const { add, lastRounds } = store(context);
  const good = { severity: "low", critical: false, touches: [] };
  const values = [null, "private words", ["private words"], [{ ...good, severity: "private words" }], [{ ...good, critical: "private words" }],
    [{ ...good, touches: ["private words"] }], [{ ...good, assessment: "private words" }]];
  for (const [index, findings] of values.entries()) {
    add({ pr: index + 1, verdict: "SHIP", findings });
    const { code, message } = lastRounds(["owner/repo", index + 1]);
    assert.deepEqual([code, message], ["STORE_ERROR", "Review round contains invalid findings"], JSON.stringify(findings));
  }
});

void test("a correction takes a missing pull request and start from the rounds it replaced, and nothing else", (context) => {
  const { add, lastRounds } = store(context);
  const at = (hour: number) => `2026-12-22T${hour}:00:00.000Z`;
  const chain = (...rounds: Round[]) => {
    let supersedes: string | undefined;
    for (const round of rounds) supersedes = add({ seats: [{ id: "codex" }], findings: [{ severity: "high", critical: true, touches: ["keys"] }], supersedes, ...round });
  };
  const last = { commit: "last", verdict: "SHIP", recordedAt: at(20), findings: [{ severity: "medium", critical: false, touches: ["money"] }] };
  chain({ pr: 1, verdict: "HOLD", seats: [{ id: "codex", start: at(10) }] }, { seats: [{ id: "codex", start: at(11) }], recordedAt: at(15) }, last);
  add({ pr: 1, commit: "second", verdict: "SHIP", seats: [{ id: "codex", start: at(12) }] });
  chain({ pr: 2, recordedAt: at(13) }, { pr: 3, recordedAt: at(14) }, last);
  chain({ pr: 4, seats: [{ id: "codex", start: at(10) }] }, { seats: [{ id: "codex", start: at(11) }] }, last);
  chain({ pr: 6, recordedAt: at(13) }, { repo: "owner/other", pr: 5, recordedAt: at(14) }, last);
  chain({ pr: 7, seats: [{ id: "codex", start: at(10) }] }, { ...last, pr: 7 });
  const round = (hour: number) => ({ number: 1, result: "SHIP", commit: "last", at: at(hour), worst: "medium", touches: ["money"] });
  const cases: [string, number, unknown][] = [
    ["the corrected first round stays before the second", 1, { number: 2, result: "SHIP", commit: "second", at: at(12), worst: "none", touches: [] }],
    ["the nearest replaced round names the pull request", 2, null],
    ["no start anywhere: the earliest record time", 3, round(13)],
    ["the first start, with the correction's own result, commit and findings", 4, round(10)],
    ["a replaced round of another repository names no pull request", 6, round(13)],
    ["a correction with its own number still takes the first start", 7, round(10)],
  ];
  const answer = lastRounds(...cases.map(([, number]): [string, number] => ["owner/repo", number])).pullRequests;
  for (const [index, [name, , expected]] of cases.entries()) assert.deepEqual(answer[index]!.round, expected, name);
});

void test("a read of 1,000 pull requests is answered and one more is refused by name", (context) => {
  const { lastRounds } = store(context);
  const asked = Array.from({ length: 1001 }, (_, index): [string, number] => ["owner/repo", index + 1]);
  assert.equal(lastRounds(...asked.slice(1)).pullRequests.length, 1000);
  assert.equal(lastRounds(...asked).code, "TOO_MANY_PULL_REQUESTS");
});

void test("the review tokens of a pull request count all its rounds, keep unknown counts unknown, and never count a corrected round twice", (context) => {
  const { add, tokens } = store(context);
  const old = noon("2026-12-01");
  const claude = { id: "sonnet", usage: spent("claude-cap", 10, 90, 5) };
  const codex = { id: "codex", usage: spent("codex-cap", 100, 60, 7) };
  add({ pr: 1, recordedAt: old, seats: [{ ...claude, start: old }] });
  add({ pr: 1, seats: [codex] });
  add({ pr: 2, seats: [codex, { id: "grok" }] });
  add({ pr: 3, seats: [{ id: "codex", usage: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 7 } }] });
  add({ pr: 4, supersedes: add({ pr: 4, seats: [codex] }), seats: [codex] });
  add({ pr: 5, seats: [{ id: "grok" }] });
  add({ pr: 6, repo: "Owner/Repo", seats: [codex] });
  add({ label: "no-number", seats: [codex] });
  add({ label: "no-number-before", recordedAt: old, seats: [codex] });
  const row = (rounds: number | null, [counted, uncounted, withoutPool]: number[], [newInput, cachedInput, output]: (number | null)[]) =>
    ({ rounds, counted, uncounted, withoutPool, newInput, cachedInput, output });
  const none = [null, null, null];
  const cases: [string, string, number, object][] = [
    ["two rounds, one from before the window, in two pools", "owner/repo", 1, row(2, [2, 0, 0], [50, 150, 12])],
    ["a seat without counts", "owner/repo", 2, row(1, [1, 1, 0], [40, 60, 7])],
    ["a seat without a pool", "owner/repo", 3, row(1, [1, 0, 1], [null, 60, 7])],
    ["a corrected round", "owner/repo", 4, row(1, [1, 0, 0], [40, 60, 7])],
    ["a round without token counts", "owner/repo", 5, row(1, [0, 1, 0], none)],
    ["a repository stored with another spelling", "owner/repo", 6, row(1, [1, 0, 0], [40, 60, 7])],
    ["no round", "owner/repo", 7, row(0, [0, 0, 0], none)],
    ["a repository the store does not know", "owner/unknown", 1, row(null, [0, 0, 0], none)],
  ];
  const answer = tokens(noon("2026-12-20"), ...cases.map(([, repository, number]): [string, number] => [repository, number]));
  for (const [index, [name, repository, number, expected]] of cases.entries()) assert.partialDeepStrictEqual(answer.pullRequests[index], { repository, number, ...expected }, name);
  assert.deepEqual(answer.unnamedRounds, [{ repository: "owner/repo", rounds: 1 }]);
});

void test("Terra counts in a round that marks its vote, and Hydrogen needs no mark", (context) => {
  const { add, report } = store(context);
  const start = noon("2026-12-22");
  add({ pr: 1, commit: "one", seats: [{ id: "codex-gpt-6.1-terra", vote: "HOLD", start }] });
  add({ pr: 2, commit: "two", seats: [{ id: "codex-gpt-6.1-terra", vote: "SHIP", voteWeight: 1, start },
    { id: "hydrogen-agy", vote: "SHIP", start }] });
  const votes = (id: string) => report().day.seats.find((seat) => seat.seat === id)?.votes;
  assert.deepEqual([votes("codex-gpt-6.1-terra"), votes("hydrogen-agy")],
    [{ ship: 1, hold: 0, notRecorded: 0 }, { ship: 1, hold: 0, notRecorded: 0 }]);
});

void test("a stored round keeps a seat's vote weight", () => {
  const stored = JSON.parse(serializeRoundPayload({ repo: "owner/repo", targetRef: "sha", correlationId: "c", changedFiles: [], findings: [],
    census: [{ seatId: "codex-gpt-6.1-terra", voteWeight: 1, outcome: { status: "reviewed" }, inspected: [] }] } as unknown as
    Parameters<typeof serializeRoundPayload>[0])) as { census: { voteWeight?: number }[] };
  assert.equal(stored.census[0]?.voteWeight, 1);
});

void test("a stored round carries the Neon mark only when its input does", () => {
  const stored = (mark: object) => JSON.parse(serializeRoundPayload({ repo: "owner/repo", targetRef: "sha", correlationId: "c", changedFiles: [], findings: [], ...mark,
    census: [{ seatId: "neon-agy", outcome: { status: "reviewed" }, inspected: [] }] } as unknown as Parameters<typeof serializeRoundPayload>[0])) as { neonVotes?: boolean };
  assert.deepEqual([stored({ neonVotes: true }).neonVotes, stored({}).neonVotes], [true, undefined]);
});
