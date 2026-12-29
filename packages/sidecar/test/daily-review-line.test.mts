import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ReviewHistoryResult } from "@cairn/contract/fleet";

import { dailyReviewLine, REVIEW_LINE_CHECK_MS } from "../src/daily-review-line.ts";
import type { NoticeReceipts } from "../src/router/report-prompts.ts";

const DOWN: ReviewHistoryResult = { outcome: "unavailable", reason: "data-host-unavailable" };
const toolResult = (body: unknown, isError?: true): ReviewHistoryResult => ({ outcome: "tool-result",
  result: { content: [{ type: "text", text: JSON.stringify(body) }], ...(isError === undefined ? {} : { isError }) } });
const report = (date: string, rounds = 10, more: object = {}) => toolResult({ date, day: { rounds,
  seats: rounds === 0 ? [] : [{ seat: "grok", selected: rounds, withoutReview: 2 }],
  tokens: { total: rounds === 0 ? [] : [{ billing: "paid", input: 100, output: 20, lowerBound: false }] }, ...more } });

/** 7:00 AM Eastern on the given day, so the day before is due. */
const morning = (day: string) => Date.parse(`${day}T12:00:00.000Z`);

function world(context: TestContext, toldDay: string | null = "2026-12-22") {
  const directory = mkdtempSync(join(tmpdir(), "review-line-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const statePath = join(directory, "state.json");
  if (toldDay !== null) writeFileSync(statePath, JSON.stringify({ toldDay }));
  const view = {
    at: morning("2026-12-24"), answer: (date: string): ReviewHistoryResult => report(date), present: true,
    receipt: "written" as "written" | "possibly-written" | "not-written" | "hold",
    asked: [] as string[], sent: [] as string[], held: [] as NoticeReceipts[], logged: [] as unknown[],
    ticks: [] as Array<() => void>, delays: [] as number[],
  };
  const start = () => dailyReviewLine({
    statePath, now: () => view.at, diagnostics: (message) => view.logged.push(message),
    timer: (callback, delayMs) => { view.ticks.push(callback); view.delays.push(delayMs); return () => undefined; },
    read: (date) => { view.asked.push(date); return Promise.resolve(view.answer(date)); },
    director: () => view.present ? { nodeId: "node", sessionId: "session", occurrenceId: "occurrence" } : undefined,
    reports: { submitNotice: (_target, text, receipts) => {
      view.sent.push(text);
      if (view.receipt === "written") receipts?.written();
      if (view.receipt !== "hold") receipts?.settled(view.receipt);
      else view.held.push(receipts!);
    } },
  });
  const state = () => JSON.parse(readFileSync(statePath, "utf8")) as { toldDay: string; owed?: string[]; failureToldOn?: string };
  return { view, start, state, statePath };
}

const HEAD = "Automated notice: review report for";

void test("the line is sent once, and a restart does not send it again", async (context) => {
  const { view, start, state } = world(context);
  await start().check();
  await start().check();
  assert.deepEqual(view.sent, [`${HEAD} Dec 23: 10 panel rounds. Seats with no review: grok 2 of 10. Tokens: paid 120.`]);
  assert.deepEqual([view.asked, state().toldDay], [["2026-12-23"], "2026-12-23"]);
});

void test("the first check is scheduled after the start-up delay and schedules the next one", async (context) => {
  const { view, start } = world(context);
  start();
  assert.deepEqual([view.delays, view.asked], [[REVIEW_LINE_CHECK_MS], []]);
  view.ticks[0]!();
  // The next timer is set only when the check has settled.
  while (view.ticks.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.sent.length, 1);
});

for (const [name, more] of [["a day without rounds", {}], ["a day with bot rounds only", { botRounds: 7 }]] as const) {
  void test(`no panel rounds is its own line: ${name}`, async (context) => {
    const { view, start } = world(context);
    view.answer = (date) => report(date, 0, more);
    await start().check();
    assert.deepEqual(view.sent, [`${HEAD} Dec 23: No panel rounds recorded.`]);
  });
}

void test("an unreachable store is told after two tries, once a morning, and the numbers follow", async (context) => {
  const { view, start, state } = world(context);
  view.answer = () => DOWN;
  const job = start();
  await job.check();
  assert.deepEqual(view.sent, []);
  await job.check();
  await job.check();
  assert.deepEqual(view.sent, [`${HEAD} Dec 23: Could not be made: data-host-unavailable.`]);
  assert.deepEqual([state().toldDay, state().owed], ["2026-12-23", ["2026-12-23"]]);
  view.answer = (date) => report(date);
  await job.check();
  assert.match(view.sent[1]!, /Dec 23: 10 panel rounds\./u);
});

for (const [name, answer, reason] of [
  ["isError", () => toolResult({ code: "STORE_ERROR", message: "Review history is busy" }, true), "Review history is busy"],
  ["a body without the fields", (date: string) => toolResult({ date }), "the report cannot be read"],
  ["another day's report", () => report("2026-12-01"), "the report is for another day"],
] as const) {
  void test(`a report that cannot be made says why: ${name}`, async (context) => {
    const { view, start } = world(context);
    view.answer = answer;
    const job = start();
    await job.check();
    await job.check();
    assert.deepEqual(view.sent, [`${HEAD} Dec 23: Could not be made: ${reason}.`]);
  });
}

void test("without a director nothing is asked and no failure is counted", async (context) => {
  const { view, start } = world(context);
  view.present = false;
  view.answer = () => DOWN;
  const job = start();
  await job.check();
  await job.check();
  assert.deepEqual(view.asked, []);
  view.present = true;
  await job.check();
  assert.deepEqual(view.sent, []);
});

void test("a late written receipt moves the told day, and one run is in flight until it settles", async (context) => {
  const { view, start, state } = world(context);
  view.receipt = "hold";
  const job = start();
  await job.check();
  await job.check();
  assert.equal(view.asked.length, 1);
  view.held[0]!.settled("possibly-written");
  assert.equal(state().toldDay, "2026-12-22");
  view.held[0]!.written();
  await job.check();
  assert.deepEqual([state().toldDay, view.sent.length], ["2026-12-23", 1]);
});

void test("a possibly written line is sent once more and then counts as told", async (context) => {
  const { view, start, state } = world(context);
  view.receipt = "possibly-written";
  const job = start();
  await job.check();
  await job.check();
  await job.check();
  assert.deepEqual([view.sent.length, view.sent[0], state().toldDay], [2, view.sent[1], "2026-12-23"]);
});

for (const [change, before, day] of [
  ["March", "2027-03-14T09:59:00.000Z", "2027-03-13"],
  ["November", "2027-11-07T10:59:00.000Z", "2027-11-06"],
] as const) {
  void test(`yesterday is due at 6:00 AM Eastern on the ${change} clock change`, async (context) => {
    const { view, start } = world(context, new Date(Date.parse(`${day}T12:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10));
    view.at = Date.parse(before);
    const job = start();
    await job.check();
    assert.deepEqual(view.asked, []);
    view.at = Date.parse(before) + 60_000;
    await job.check();
    assert.deepEqual(view.asked, [day]);
  });
}

void test("three missed days come as one line, with the failed one named and still untold", async (context) => {
  const { view, start, state } = world(context, "2026-12-20");
  view.answer = (date) => date === "2026-12-22" ? DOWN : report(date);
  const job = start();
  await job.check();
  await job.check();
  assert.deepEqual(view.sent, [`${HEAD} Dec 21 to Dec 23: 20 panel rounds. Seats with no review: grok 4 of 20. ` +
    "Tokens: paid 240. Could not be made for Dec 22: data-host-unavailable."]);
  assert.deepEqual([state().toldDay, state().owed], ["2026-12-23", ["2026-12-22"]]);
});

void test("a failure that lasts over midnight is told once each report morning, at 6:00", async (context) => {
  const { view, start } = world(context);
  view.answer = () => DOWN;
  const job = start();
  await job.check();
  await job.check();
  view.at = Date.parse("2026-12-25T05:05:00.000Z");
  await job.check();
  assert.equal(view.sent.length, 1);
  view.at = morning("2026-12-25");
  await job.check();
  await job.check();
  assert.deepEqual(view.sent.slice(1), [`${HEAD} Dec 23 to Dec 24:` +
    " Could not be made for Dec 23: data-host-unavailable. Could not be made for Dec 24: data-host-unavailable."]);
});

void test("a failure first met after midnight waits for 6:00", async (context) => {
  const { view, start } = world(context, "2026-12-21");
  view.at = Date.parse("2026-12-24T05:05:00.000Z");
  view.answer = () => DOWN;
  const job = start();
  await job.check();
  await job.check();
  assert.deepEqual(view.sent, []);
  view.at = morning("2026-12-24");
  await job.check();
  assert.equal(view.sent.length, 1);
});

void test("a failed middle day holds nothing back, and every day's numbers are told once", async (context) => {
  const { view, start, state } = world(context, "2026-12-20");
  view.answer = (date) => date === "2026-12-22" ? DOWN : report(date);
  const job = start();
  await job.check();
  await job.check();
  view.at = morning("2026-12-25");
  await job.check();
  assert.equal(view.sent[1], `${HEAD} Dec 22, Dec 24: 10 panel rounds. Seats with no review: grok 2 of 10. Tokens: paid 120. ` +
    "Could not be made for Dec 22: data-host-unavailable.");
  view.answer = (date) => report(date);
  await job.check();
  await job.check();
  assert.deepEqual(view.sent.slice(2), [`${HEAD} Dec 22: 10 panel rounds. Seats with no review: grok 2 of 10. Tokens: paid 120.`]);
  assert.deepEqual([state().toldDay, state().owed], ["2026-12-24", []]);
});

for (const [clock, at, kept, named] of [
  ["7:00", morning("2026-12-24"), "2026-11-24", "Nov 24"],
  ["00:05", Date.parse("2026-12-24T05:05:00.000Z"), "2026-11-23", "Nov 23"],
] as const) {
  void test(`an owed day older than 30 days is dropped, and the line says so once: at ${clock}`, async (context) => {
    const { view, start, statePath } = world(context, null);
    writeFileSync(statePath, JSON.stringify({ toldDay: "2026-12-23", owed: ["2026-11-20", kept] }));
    view.at = at;
    const job = start();
    await job.check();
    await job.check();
    assert.deepEqual([view.sent, view.asked], [[`${HEAD} ${named}: 10 panel rounds. Seats with no review: grok 2 of 10. Tokens: paid 120. No longer tried: Nov 20.`], [kept]]);
  });
}

void test("a recovered day's numbers stand alone beside the new day", async (context) => {
  const { view, start, statePath } = world(context, null);
  writeFileSync(statePath, JSON.stringify({ toldDay: "2026-12-22", owed: ["2026-12-21"] }));
  await start().check();
  assert.deepEqual(view.sent, [`${HEAD} Dec 23: 10 panel rounds. Seats with no review: grok 2 of 10. Tokens: paid 120. For Dec 21: 10 panel rounds. Seats with no review: grok 2 of 10. Tokens: paid 120.`]);
});

void test("the second try of a failure line waits out the night and gives way to the new morning's line", async (context) => {
  const { view, start } = world(context);
  view.answer = () => DOWN;
  view.receipt = "possibly-written";
  const job = start();
  await job.check();
  await job.check();
  view.at = Date.parse("2026-12-25T05:05:00.000Z");
  await job.check();
  assert.equal(view.sent.length, 1);
  view.at = morning("2026-12-25");
  await job.check();
  assert.equal(view.sent.length, 2);
  assert.match(view.sent[1]!, /review report for Dec 23 to Dec 24:/u);
});

void test("a director lookup that throws is logged and the next check runs", async (context) => {
  const { view, start } = world(context);
  Object.defineProperty(view, "present", { configurable: true, get: () => { throw new Error("database is locked"); } });
  const job = start();
  await job.check();
  assert.deepEqual([view.logged.length, view.asked], [1, []]);
  Object.defineProperty(view, "present", { configurable: true, value: true });
  await job.check();
  assert.equal(view.sent.length, 1);
});

void test("a line that may have been typed is typed twice at most, over a send that was not written", async (context) => {
  const { view, start, state } = world(context);
  const job = start();
  for (const receipt of ["possibly-written", "not-written", "possibly-written", "written"] as const) {
    view.receipt = receipt;
    await job.check();
  }
  assert.deepEqual([view.sent.length, new Set(view.sent).size, state().toldDay], [3, 1, "2026-12-23"]);
});

for (const [name, content, logged] of [["missing", undefined, 0], ["malformed", "{", 1]] as const) {
  void test(`a ${name} state file starts at Dec 17`, async (context) => {
    const { view, start, statePath } = world(context, null);
    if (content !== undefined) writeFileSync(statePath, content);
    await start().check();
    assert.deepEqual([view.asked[0], view.asked.at(-1), view.logged.length], ["2026-12-17", "2026-12-23", logged]);
  });
}

void test("the line counts the rounds that started without knowing by reason, and those with no answer apart", async (context) => {
  const { view, start } = world(context);
  view.answer = (date) => report(date, 0, { unknownWorker: { reasons: [{ reason: "the host is away", runs: 7 }, ...["b", "c", "d", "e", "f", "g"].map((reason, index) => ({ reason, runs: 6 - index }))], noAnswer: 1 } });
  await start().check();
  assert.deepEqual(view.sent, [`${HEAD} Dec 23: Started without knowing who works on the pull request: the host is away: 7; b: 6; c: 5; d: 4; e: 3; 2 more. ` +
    "Rounds with no answer on who works: 1. No panel rounds recorded."]);
});
