import assert from "node:assert/strict";
import { test } from "node:test";
import { JudgeRoundBudget, JudgeRoundTooLargeError, skipJudgeShares, subscriptionJudgeShares } from "../src/judge-round-budget.ts";
import { requireSubscriptionTime } from "../src/judge-seat-supervisor.ts";
import { JudgeBudgetExhaustedError } from "../src/judge-scorer.ts";

function steppedClock() {
  let current = 0;
  let nextId = 0;
  const timers = new Map<number, { deadline: number; callback: () => void }>();
  return {
    now: () => current,
    setTimeout(callback: () => void, delayMilliseconds: number) {
      timers.set(++nextId, { deadline: current + delayMilliseconds, callback });
      return nextId;
    },
    clearTimeout(timer: unknown) { timers.delete(timer as number); },
    step(to: number) {
      current = to;
      const due = [...timers].filter(([, timer]) => timer.deadline <= to).sort(([, left], [, right]) => left.deadline - right.deadline);
      for (const [id, timer] of due) { timers.delete(id); timer.callback(); }
    },
  };
}

function seatWork(window: ReturnType<JudgeRoundBudget["plan"]>) {
  return { ...window, signal: new AbortController().signal,
    gate: () => assert.fail("No child starts here"), unverifiedDrain: () => assert.fail("No child to drain") };
}

void test("a three-finding subscription round fits its cap and keeps a reserve for each later score", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares);
  clock.step(1_000);
  const work = seatWork(budget.plan(3));
  assert.deepEqual([work.executeUntil, work.drainUntil, budget.settleUntil, budget.readbackUntil, budget.cancelUntil, budget.replyUntil],
    [111_000, 114_000, 116_000, 118_000, 119_000, 120_000]);
  requireSubscriptionTime(work, 5);
  clock.step(6_000);
  requireSubscriptionTime(work, 4);
  clock.step(11_000);
  for (const [left, startsAt, cutoff] of [[3, 11_000, 71_000], [2, 30_000, 91_000], [1, 49_000, 111_000]] as const) {
    clock.step(startsAt);
    requireSubscriptionTime(work, left);
    assert.equal(work.launchUntil(left), cutoff);
  }
  clock.step(68_000);
  requireSubscriptionTime(work, 0);
  clock.step(91_000);
  assert.throws(() => requireSubscriptionTime(work, 2), JudgeBudgetExhaustedError);
  assert.throws(() => budget.plan(3), JudgeBudgetExhaustedError);
  assert.throws(() => new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares).plan(5), JudgeRoundTooLargeError);
  for (const findings of [-1, 1.5, Number.NaN]) {
    assert.throws(() => new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares).plan(findings), JudgeBudgetExhaustedError);
  }
  const empty = seatWork(new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares).plan(0));
  requireSubscriptionTime(empty, 2);
  assert.equal(empty.launchUntil(2), 91_000 + subscriptionJudgeShares.qualificationMs);
});

const ceilingMs = 540_000;
const floorMs = 120_000;

void test("a 540 s budget ends at today's 120 s for up to 4 findings, scales past that, fits 25 and refuses 26 as too large", () => {
  const clock = steppedClock();
  const plannedEnd = (findings: number) => {
    const budget = new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs);
    const window = budget.plan(findings);
    return [budget.replyUntil, window.executeUntil, window.drainUntil];
  };
  assert.deepEqual([1, 4, 5, 11, 25].map(plannedEnd), [
    [120_000, 111_000, 114_000], [120_000, 111_000, 114_000], [124_000, 115_000, 118_000],
    [244_000, 235_000, 238_000], [524_000, 515_000, 518_000],
  ], "planned reply, execute and drain deadlines per finding count");
  assert.throws(() => new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs).plan(26), JudgeRoundTooLargeError);
  assert.throws(() => new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares).plan(26), JudgeRoundTooLargeError);
});

void test("before planning, history deadlines come from the 120 s floor; after planning they follow the scaled end", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs);
  const readiness = { name: "judge.preflight", arguments: { subscription: 1, check: "readiness", roundKey: "round" } } as const;
  const receipts = { name: "judge.preflight", arguments: { subscription: 1, check: "receipts", roundKey: "round", judgeRunId: "run",
    claimOperationId: "claim", completeOperationId: "complete", failOperationId: "fail" } } as const;
  const runs = { name: "judge.runs", arguments: { roundKey: "round" } } as const;
  assert.deepEqual([budget.historyUntil(readiness), budget.historyUntil(receipts), budget.historyUntil(runs), budget.replyUntil],
    [96_000, 118_000, 118_000, 540_000], "pre-plan readiness, receipts, runs and reply deadlines");
  clock.step(2_000);
  budget.plan(11);
  assert.deepEqual([budget.historyUntil(readiness), budget.historyUntil(receipts), budget.replyUntil],
    [17_000, 244_000, 246_000], "post-plan readiness, receipts and reply deadlines");
});

void test("a reply timer armed before planning fires at the scaled end, and planning keeps an earlier shutdown cutoff", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs);
  const fired: number[] = [];
  budget.schedule(budget.replyUntil, () => fired.push(clock.now()));
  clock.step(2_000);
  budget.plan(11);
  clock.step(245_999);
  assert.deepEqual(fired, [], "the reply timer fired before the scaled end at 246 s");
  clock.step(246_000);
  assert.deepEqual(fired, [246_000], "the reply timer did not fire at the scaled end of 246 s");

  const stopping = new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs);
  const stoppedAt: number[] = [];
  stopping.schedule(stopping.replyUntil, () => stoppedAt.push(clock.now()));
  stopping.shorten(100_000);
  const window = stopping.plan(1);
  assert.deepEqual([stopping.replyUntil, window.executeUntil, window.drainUntil], [346_000, 346_000, 346_000],
    "planning moved deadlines past the shutdown cutoff at 346 s");
  clock.step(346_000);
  assert.deepEqual(stoppedAt, [346_000], "the reply timer did not fire at the shutdown cutoff");
  const cutShort = new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs);
  cutShort.shorten(30_000);
  assert.throws(() => cutShort.plan(1), JudgeBudgetExhaustedError);
});

void test("a round planned late refuses for the time left, while a count past the ceiling refuses as too large at any time", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, ceilingMs, subscriptionJudgeShares, floorMs);
  clock.step(100_000);
  assert.throws(() => budget.plan(26), JudgeRoundTooLargeError);
  assert.throws(() => budget.plan(25), JudgeBudgetExhaustedError);
  const window = budget.plan(20);
  assert.equal(window.executeUntil, 100_000 + 15_000 + 20 * 20_000, "a round that still fits plans after both refusals");
  assert.throws(() => budget.plan(1), JudgeBudgetExhaustedError);
});

void test("a shorter shutdown deadline re-arms timers that were already armed", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares);
  const window = budget.plan(1);
  const fired: string[] = [];
  window.schedule(window.executeUntil, () => fired.push("execute"));
  window.schedule(window.drainDeadline(), () => fired.push("cleanup"));
  const cancelled = budget.schedule(budget.replyUntil, () => fired.push("cancelled"));
  budget.schedule(budget.replyUntil, () => fired.push("reply"));
  cancelled();
  clock.step(10_000);
  budget.shorten(800);
  budget.shorten(5_000);
  assert.deepEqual([window.drainDeadline(), budget.settleUntil, budget.cancelUntil, budget.replyUntil],
    [10_800, 10_800, 10_800, 10_800]);
  clock.step(10_799);
  assert.equal(fired.length, 0);
  clock.step(10_800);
  assert.deepEqual(fired.sort(), ["cleanup", "execute", "reply"]);
  budget.schedule(60_000, () => fired.push("after stop"));
  clock.step(10_801);
  assert.equal(fired.at(-1), "after stop");
});

void test("history requests get the deadline of the phase they belong to", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares);
  const preflight = (check: "readiness" | "receipts") =>
    ({ name: "judge.preflight", arguments: { subscription: 1, check, roundKey: "round" } }) as Parameters<JudgeRoundBudget["historyUntil"]>[0];
  const terminal = { name: "judge.fail", operationId: "fail", arguments: { judgeRunId: "run", details: {} } } as unknown as Parameters<JudgeRoundBudget["historyUntil"]>[0];
  const runs = { name: "judge.runs", arguments: { roundKey: "round" } } as const;
  assert.deepEqual([budget.historyUntil(preflight("readiness")), budget.historyUntil(terminal), budget.historyUntil(preflight("receipts")),
    budget.historyUntil(runs)], [96_000, 116_000, 118_000, 118_000]);
  clock.step(2_000);
  budget.plan(2);
  assert.equal(budget.historyUntil(preflight("readiness")), 17_000);
  const skip = new JudgeRoundBudget(clock, 60_000, skipJudgeShares);
  assert.deepEqual([skip.historyUntil(terminal), skip.historyUntil(runs), skip.cancelUntil, skip.replyUntil, skip.stopDrainMs],
    [61_000, 61_000, 62_000, 62_000, 1_000]);
});

void test("a cut-off history request's cancel gives up after its 1 s share, not the 89 s left in the round, and a shorter shutdown reaches it", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares);
  clock.step(30_000);
  const cutOff = budget.cancelSignal();
  clock.step(30_999);
  assert.equal(cutOff.aborted, false);
  clock.step(31_000);
  assert.equal(cutOff.aborted, true);
  const pending = budget.cancelSignal();
  budget.shorten(200);
  clock.step(31_200);
  assert.equal(pending.aborted, true);
});

void test("a receipt readback retry pauses at most to the readback deadline, where the 2 s and 4 s connector pauses ran 4 s past it", async () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 120_000, subscriptionJudgeShares);
  const receipts = { name: "judge.preflight", arguments: { subscription: 1, check: "receipts", roundKey: "round", judgeRunId: "run",
    claimOperationId: "claim", completeOperationId: "complete", failOperationId: "fail" } } as const;
  const resumed: number[] = [];
  clock.step(budget.settleUntil);
  void budget.historyRetry(receipts, 500 * 4).then(() => resumed.push(clock.now()));
  clock.step(budget.readbackUntil);
  await Promise.resolve();
  void budget.historyRetry(receipts, 1_000 * 4).then(() => resumed.push(clock.now()));
  clock.step(budget.readbackUntil);
  await Promise.resolve();
  assert.deepEqual(resumed, [118_000, 118_000]);
  const stopped = new AbortController();
  const waiting = budget.historyRetry(receipts, 4_000, stopped.signal);
  stopped.abort();
  await waiting;
});

void test("a hung score in a one-finding round ends where it did before, after a start of 20 s, with and without spare time for the start", () => {
  for (const [ceiling, startUsesSpare] of [[540_000, true], [900_000, false]] as const) {
    const clock = steppedClock();
    const budget = new JudgeRoundBudget(clock, ceiling, subscriptionJudgeShares, floorMs);
    const work = seatWork(budget.plan(1, startUsesSpare));
    const fired: string[] = [];
    work.schedule(work.executeUntil, () => fired.push(`execute ${clock.now()}`));
    budget.schedule(budget.replyUntil, () => fired.push(`reply ${clock.now()}`));
    clock.step(20_000);
    work.endStart();
    assert.deepEqual([work.launchUntil(1), work.drainDeadline(), budget.replyUntil], [111_000, 114_000, 120_000]);
    clock.step(111_000);
    clock.step(120_000);
    assert.deepEqual(fired, ["execute 111000", "reply 120000"]);
  }
});

void test("a start of 20 s goes on in a round with room, and a round without spare time ends the start at 15 s", () => {
  for (const [ceiling, startedMs, allowed] of [[540_000, 20_000, true], [84_000, 14_999, true], [84_000, 15_000, false]] as const) {
    const clock = steppedClock();
    const budget = new JudgeRoundBudget(clock, ceiling, subscriptionJudgeShares);
    const work = seatWork(budget.plan(3, true));
    clock.step(startedMs);
    const start = () => requireSubscriptionTime(work, 5);
    if (allowed) assert.doesNotThrow(start);
    else assert.throws(start, JudgeBudgetExhaustedError);
    const readiness = { name: "judge.preflight", arguments: { subscription: 1, check: "readiness", roundKey: "round" } } as const;
    assert.equal(budget.historyUntil(readiness), work.launchUntil(5));
  }
});

void test("after a quick start, six findings keep the end and the first score's time they had before", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 540_000, subscriptionJudgeShares, floorMs);
  const window = budget.plan(6, true);
  clock.step(3_000);
  window.endStart();
  assert.deepEqual([window.launchUntil(6), budget.replyUntil], [35_000, 144_000]);
});

void test("a round with no findings, once its start is over, stops a hung last write where it did before", () => {
  const clock = steppedClock();
  const budget = new JudgeRoundBudget(clock, 540_000, subscriptionJudgeShares, floorMs);
  const window = budget.plan(0, true);
  clock.step(3_000);
  window.endStart();
  const write = { name: "judge.complete", operationId: "complete", arguments: { judgeRunId: "run", details: {} } } as unknown as Parameters<JudgeRoundBudget["historyUntil"]>[0];
  const ended: number[] = [];
  void budget.historyRetry(write, 600_000).then(() => ended.push(clock.now()));
  clock.step(116_000);
  return Promise.resolve().then(() => assert.deepEqual([ended, budget.replyUntil], [[116_000], 120_000]));
});

void test("the window reads its execute and drain deadlines from the budget after the start is over", () => {
  const clock = steppedClock();
  const window = new JudgeRoundBudget(clock, 540_000, subscriptionJudgeShares, floorMs).plan(1, true);
  assert.deepEqual([window.executeUntil, window.drainUntil], [531_000, 534_000]);
  window.endStart();
  assert.deepEqual([window.executeUntil, window.drainUntil], [111_000, 114_000]);
});
