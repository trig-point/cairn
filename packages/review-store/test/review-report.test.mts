import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openReviewHistory } from "../src/index.ts";
import { loadSql } from "./support.mts";

type Seat = { id: string; status?: string; reason?: string; vote?: string; start?: string; minutes?: number; usage?: object; model?: string };
type Round = {
  label?: string; commit?: string; repo?: string; pr?: number; verdict?: string; recordedAt?: string; supersedes?: string;
  selected?: string[]; seats?: Seat[]; findings?: { foundBy: string; assessment: string }[];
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
      census: seats.map(({ id, status = "reviewed", reason, vote, usage, model }) =>
        ({ seatId: id, outcome: { status, reason, verdict: vote, usage, observedModel: model } })),
      findings: round.findings ?? [],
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
  return { writer, add, report };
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
const sum = (billing: string, input: number, cached: number, output: number, knownRuns: number, unknownRuns: number,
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
    sum("gateway budget", 0, 0, 0, 0, 1, true), sum("not recorded", 0, 0, 0, 0, 1, true),
    sum("subscription", 100, 90, 5, 1, 2, true),
  ]);
  assert.deepEqual(day.tokens.unknownSeats.map((entry) => entry.seat), ["codex", "empty", "judge", "muse"]);
  assert.match(markdown, /## Tokens of the day\n\nTokens are unknown for these runs, so the totals are too low: codex 1 of 1, /u);
  assert.match(markdown, /\| codex \| not recorded \| not recorded \| unknown \| unknown \| unknown \| 1 \| 0 of 0 assessed \|/u);
  assert.match(markdown, /\| sonnet \| claude-sonnet \| subscription \| 100 \| 90 \| 5 \| 0 \| 1 of 1 assessed \|/u);
  assert.match(markdown, /\| subscription \| at least 100 \| at least 90 \| at least 5 \| 2 \|/u);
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
    items: ["owner/repo#9 took 330 of the day's 330 paid tokens over 3 rounds. Read why it needed 3 rounds."] });
});

void test("a day without any token data shows unknown, never zero", (context) => {
  const { add, report } = store(context);
  add({ pr: 1 });
  const { day, proposals, markdown } = report();
  assert.deepEqual(day.tokens.total, [sum("not recorded", 0, 0, 0, 0, 1, true)]);
  assert.match(markdown, /\| not recorded \| unknown \| unknown \| unknown \| 1 \|/u);
  assert.deepEqual(proposals.items, []);
  assert.doesNotMatch(report("2026-12-20").markdown, /Tokens of the day/u);
});
