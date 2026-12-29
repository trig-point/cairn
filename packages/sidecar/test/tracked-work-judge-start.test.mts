import assert from "node:assert/strict";
import test from "node:test";
import type { StartReason } from "@cairn/contract/lifted-stops";
import type { WorkflowCategory } from "@cairn/contract/tracked-work";
import { createStartJudge, createStartReasons, linkedPullsBefore, startVerdict, START_JUDGE_LIMITS, type EarlierWork, type Judgment, type ReadStartReasons, type StartReasonsOptions, type StartReasons, type StartToJudge } from "../src/tracked-work-judge-start.ts";
import type { Worked } from "../src/start-earlier-work.ts";

const HOLD: StartReason = { kind: "blocker", connectionId: "work", issueId: "uuid-9", ticket: "CAI-9", holds: true };
const UNREAD = { kind: "description" };

void test("every line of the answer table", () => {
  const cases: readonly [string, WorkflowCategory | undefined, readonly StartReason[], boolean, Worked, string, boolean | null][] = [
    ["finished", "completed", [{ kind: "finished", holds: false }], false, "no", "clear", false],
    ["hold, in progress, worked on", "started", [HOLD], false, "yes", "waits", false],
    ["hold, in progress, earlier work unread", "started", [HOLD], false, "unread", "not-read", null],
    ["hold, in progress, never worked on", "started", [HOLD], false, "no", "waits", true],
    ["hold, not started, something unread", "unstarted", [HOLD], true, "no", "waits", true],
    ["hold, status not read", undefined, [HOLD], true, "no", "not-read", null],
    ["unread, in progress, worked on", "started", [], true, "yes", "not-read", false],
    ["unread, otherwise", "unstarted", [], true, "no", "not-read", null],
    ["unread, in progress, never worked on", "started", [], true, "no", "not-read", null],
    ["nothing holds", "unstarted", [], false, "no", "clear", false],
  ];
  for (const [name, status, reasons, unread, worked, answer, wouldRefuse] of cases) {
    assert.deepEqual(startVerdict({ ...status === undefined ? {} : { status }, reasons, unread: unread ? [UNREAD] : [] }, worked), { answer, wouldRefuse }, name);
  }
});

type World = {
  status?: WorkflowCategory;
  key?: string;
  earlierKeys?: string[];
  wait?: string;
  blockers?: readonly (readonly [string, WorkflowCategory])[];
  plan?: readonly Readonly<{ task: string; ticket: string | null; waitsFor?: string }>[] | "broken";
  /** Blocker pages fail, or Linear does not find the ticket. */
  fails?: "blockers" | "not-found" | "ticket" | "earlier" | "plan-slow";
};

function reasonsOf(world: World): ReadStartReasons {
  const reader = {
    readTicket: () => Promise.resolve(world.fails === "ticket" ? { kind: "failed" as const } : world.fails === "not-found" ? { kind: "not-found" as const } : {
      kind: "read" as const, ticket: { key: world.key ?? "CAI-1", title: "t", status: { name: "s", category: world.status ?? "unstarted" } },
      earlierKeys: world.earlierKeys ?? [], project: { id: "p", slugId: "p", name: "p", link: { keelSource: { repository: "acme/app", changeId: "change" } } },
      start: { descriptionWait: world.wait ?? null, blockers: [] } }),
    readTickets: (keys: readonly string[]) => world.fails === "earlier" && keys.includes("OLD-1") ? Promise.reject(new Error("Linear")) : Promise.resolve({ cost: {}, reads: new Map(keys.map((key) => [key,
      world.fails === "blockers" && key === "CAI-1" ? { kind: "failed" as const, reason: "read-error" } : { kind: "answered" as const,
        ticket: { issueId: `uuid-${key}`, key, url: "", statusName: "s", category: world.status ?? "unstarted" as const, descriptionWait: world.wait ?? null,
          blockedBy: (world.blockers ?? []).map(([identifier, category]) => ({ issueId: `uuid-${identifier}`, identifier, category })) } }])) }),
  };
  const tasks = (world.plan === "broken" || world.plan === undefined ? [] : world.plan)
    .map((task, index, all) => ({ dependsOn: all.slice(0, index).map((earlier) => earlier.task), section: 1, done: false, title: task.task, text: task.task, ...task }));
  return createStartReasons({
    store: () => ({ listItems: () => [] }) as unknown as ReturnType<StartReasonsOptions["store"]>,
    choose: () => ({ scope: { holder: "work" }, reader }) as unknown as ReturnType<StartReasonsOptions["choose"]>,
    github: { readPlansNow: () => Promise.resolve([() => world.plan === "broken"
      ? { outcome: "failed", failure: "read-error" } : { outcome: "read", snapshot: { tasks } }]) } as unknown as NonNullable<StartReasonsOptions["github"]>,
    now: () => 5_000,
    diagnostics: () => undefined,
  });
}

async function judgeOne(world: World, earlier: Partial<EarlierWork> = {}): Promise<Judgment> {
  const saved = Promise.withResolvers<Judgment>();
  const none = { workedOn: () => "no" as const };
  createStartJudge({ reasons: () => reasonsOf(world), schedule: () => () => undefined, now: () => 1_000, diagnostics: () => undefined,
    save: (_start, judgment) => { saved.resolve(judgment); },
    earlier: { attempts: none, sessions: { forTickets: () => ({ kind: "read", rows: [] }) }, starts: none, pulls: () => Promise.resolve("no"), ...earlier },
  })({ startId: "s", attemptId: "a", ticket: "CAI-1", acceptedMs: 1_000 });
  return saved.promise;
}

void test("the facts of a ticket decide its start, and one failed read hides no hold", async () => {
  const blockers = [["CAI-9", "unstarted"], ["CAI-8", "completed"]] as const;
  const open = { kind: "blocker", connectionId: "work", issueId: "uuid-CAI-9", ticket: "CAI-9" };
  const cases: readonly [string, World, Partial<EarlierWork>, string, boolean | null, readonly object[], readonly string[]][] = [
    ["a blocker only in Linear", { blockers }, {}, "waits", true, [open], []],
    ["in progress before its first agent", { status: "started", blockers }, {}, "waits", true, [open], []],
    ["a repair on a ticket in work", { status: "started", blockers }, { starts: { workedOn: () => "yes" } }, "waits", false, [open], []],
    ["earlier work that can't be read", { status: "started", blockers }, { attempts: { workedOn: () => "unread" } }, "not-read", null, [open], ["earlier-work"]],
    ["a session seen only after this start", { status: "started", blockers }, { sessions: { forTickets: () => ({ kind: "read", rows: [{ firstSeenMs: 1_001 }] }) } }, "waits", true, [open], []],
    ["another project's broken plan is never asked", { plan: [{ task: "1.1", ticket: "CAI-2" }] }, {}, "clear", false, [], []],
    ["its own broken plan hides no description wait", { plan: "broken", wait: "a key" }, {}, "waits", true,
      [{ kind: "wait", words: "a key", where: "description" }], ["plan"]],
    ["a plan that names the earlier key", { key: "NEW-1", earlierKeys: ["CAI-1"], plan: [{ task: "1.1", ticket: "OLD-1" }, { task: "1.2", ticket: "CAI-1", waitsFor: "a yes" }] }, {},
      "waits", true, [{ kind: "wait", words: "a yes", where: "plan", repository: "acme/app", change: "change", task: "1.2" },
        { kind: "plan-task", repository: "acme/app", change: "change", task: "1.1", ticket: "OLD-1" }], []],
    ["a finished ticket", { status: "completed", blockers }, {}, "clear", false, [{ kind: "finished" }], []],
    ["the ticket's read failed but its blockers' read says finished", { fails: "ticket", status: "completed", blockers }, {}, "clear", false, [{ kind: "finished" }], []],
    ["the ticket's read failed, and the other read holds the description's wait", { fails: "ticket", wait: "a key" }, {}, "waits", true,
      [{ kind: "wait", words: "a key", where: "description" }], ["ticket"]],
    ["the earlier tickets' read failed, the plan's own holds stay", { fails: "earlier", plan: [{ task: "1.0", ticket: null }, { task: "1.1", ticket: "OLD-1" }, { task: "1.2", ticket: "CAI-1", waitsFor: "a yes" }] }, {},
      "waits", true, [{ kind: "wait", words: "a yes", where: "plan", repository: "acme/app", change: "change", task: "1.2" },
        { kind: "plan-task", repository: "acme/app", change: "change", task: "1.0" }], ["earlier-tickets", "earlier-task"]],
    ["the blockers are unread, the plan's and the description's holds stay", { fails: "blockers", wait: "a key", plan: [{ task: "1.2", ticket: "CAI-1", waitsFor: "a yes" }] }, {},
      "waits", true, [{ kind: "wait", words: "a key", where: "description" }, { kind: "wait", words: "a yes", where: "plan", repository: "acme/app", change: "change", task: "1.2" }], ["blockers"]],
    ["in work and the ticket's read failed: nobody under today's key proves nothing", { fails: "ticket", status: "started", blockers }, {}, "not-read", null, [open], ["ticket", "earlier-work"]],
    ["a ticket Linear does not find", { fails: "not-found" }, {}, "not-read", null, [], ["ticket-not-found"]],
  ];
  for (const [name, world, earlier, answer, wouldRefuse, reasons, unread] of cases) {
    const judged = await judgeOne(world, earlier);
    assert.deepEqual([judged.answer, judged.wouldRefuse, judged.reasons, judged.unread.map(({ kind }) => kind), judged.factsAt],
      [answer, wouldRefuse, reasons, unread, 5_000], name);
  }
});

void test("two starts are judged at once, and one whose time ends while it waits is not read for want of time", async () => {
  const facts: StartReasons = { keys: ["CAI-1"], status: "unstarted", factsAt: 0, reasons: [], unread: [] };
  const held: PromiseWithResolvers<StartReasons>[] = [];
  const timers: (() => void)[] = [];
  const saved: [string, string, string[]][] = [];
  const done = Promise.withResolvers<void>();
  const judge = createStartJudge({
    reasons: () => () => { const next = Promise.withResolvers<StartReasons>(); held.push(next); return next.promise; },
    earlier: {} as EarlierWork, now: () => 0, diagnostics: () => undefined,
    schedule: (delayMs, callback) => { assert.equal(delayMs, START_JUDGE_LIMITS.ms); timers.push(callback); return () => undefined; },
    save: (start, judgment) => { saved.push([start.startId, judgment.answer, judgment.unread.map(({ kind }) => kind)]); if (saved.length === 3) done.resolve(); },
  });
  const start = (startId: string): StartToJudge => ({ startId, attemptId: undefined, ticket: "CAI-1", acceptedMs: 0 });
  for (const startId of ["first", "second", "third"]) judge(start(startId));
  await Promise.resolve();
  assert.equal(held.length, 2);
  timers[2]!();
  for (const read of held) read.resolve(facts);
  await done.promise;
  assert.deepEqual(saved, [["third", "not-read", ["no-time"]], ["first", "clear", []], ["second", "clear", []]]);
});

void test("a start whose time is over reads nothing, and the host's own records are asked without the time limit", async () => {
  const saved: string[] = [];
  createStartJudge({ reasons: () => () => assert.fail("read after the time was over"), earlier: {} as EarlierWork, schedule: () => () => undefined,
    now: () => START_JUDGE_LIMITS.ms, diagnostics: () => undefined, save: (_start, judgment) => { saved.push(...judgment.unread.map(({ kind }) => kind)); },
  })({ startId: "late", attemptId: undefined, ticket: "CAI-1", acceptedMs: 0 });
  await Promise.resolve();
  assert.deepEqual(saved, ["no-time"]);
  // The ticket's read used up the time; an earlier start the host recorded still counts.
  let expire = () => {};
  const judged = Promise.withResolvers<Judgment>();
  const none = { workedOn: () => "no" as const };
  createStartJudge({ reasons: () => () => { expire(); return Promise.resolve({ keys: ["CAI-1"], status: "started", factsAt: 0, unread: [], reasons: [HOLD] }); },
    earlier: { attempts: none, sessions: { forTickets: () => ({ kind: "read", rows: [] }) }, starts: { workedOn: () => "yes" }, pulls: () => Promise.resolve("no") },
    schedule: (_delay, callback) => { expire = callback; return () => undefined; }, now: () => 0, diagnostics: () => undefined,
    save: (_start, judgment) => { judged.resolve(judgment); },
  })({ startId: "s", attemptId: undefined, ticket: "CAI-1", acceptedMs: 0 });
  assert.deepEqual([(await judged.promise).answer, (await judged.promise).wouldRefuse], ["waits", false]);
});

void test("a slow read of the blockers costs no plan, and the earlier tickets read in time still hold", async () => {
  const limit = new AbortController();
  const asked = Promise.withResolvers<void>();
  const answered = (key: string) => ({ kind: "answered" as const, ticket: { issueId: `uuid-${key}`, key, url: "", statusName: "s", category: "unstarted" as const, blockedBy: [] } });
  const reader = {
    readTicket: () => Promise.resolve({ kind: "read" as const, ticket: { key: "CAI-1", title: "t", status: { name: "s", category: "unstarted" as const } }, earlierKeys: [],
      project: { id: "p", slugId: "p", name: "p", link: { keelSource: { repository: "acme/app", changeId: "change" } } }, start: { descriptionWait: null, blockers: [] } }),
    // The ticket's own blockers never come. The earlier tickets come in part, once the time is over.
    readTickets: (keys: readonly string[], signal: AbortSignal) => keys.includes("CAI-1") ? new Promise<never>(() => undefined) : new Promise((resolve) => {
      asked.resolve();
      signal.addEventListener("abort", () => resolve({ cost: {}, reads: new Map([["OLD-1", answered("OLD-1")], ["OLD-2", { kind: "failed", reason: "aborted" }]]) }));
    }),
  };
  const tasks = [["1.1", "OLD-1"], ["1.2", "OLD-2"], ["1.3", "CAI-1"]].map(([task, ticket], index, all) => ({ task: task!, ticket: ticket!,
    dependsOn: all.slice(0, index).map(([earlier]) => earlier!), section: 1, done: false, title: task!, text: task! }));
  const read = createStartReasons({
    store: () => ({ listItems: () => [] }) as unknown as ReturnType<StartReasonsOptions["store"]>,
    choose: () => ({ scope: { holder: "work" }, reader }) as unknown as ReturnType<StartReasonsOptions["choose"]>,
    github: { readPlansNow: () => Promise.resolve([() => ({ outcome: "read", snapshot: { tasks } })]) } as unknown as NonNullable<StartReasonsOptions["github"]>,
    diagnostics: () => undefined,
  });
  let asksEarlier = false;
  void asked.promise.then(() => { asksEarlier = true; });
  const reading = read("CAI-1", limit.signal).then((facts) => structuredClone(facts));
  await new Promise(setImmediate);
  assert.equal(asksEarlier, true, "the plan was read while the blockers were still out");
  limit.abort();
  const facts = await reading;
  assert.deepEqual([facts.reasons.map((reason) => reason.kind === "plan-task" ? reason.task : reason.kind), facts.unread.map(({ kind }) => kind)],
    [["1.1"], ["no-time", "no-time", "earlier-task"]]);
});

void test("only a pull request opened before the start counts, and one with no known time can't tell", async () => {
  const opened = new Map([["a#1", "2026-12-01T00:00:00.000Z"], ["a#2", "2026-12-03T00:00:00.000Z"]]);
  const store = { listObservations: (_role: string, ref: { externalId: string }) => [{ confirmed: { snapshot: { openedAt: opened.get(ref.externalId) } } }] };
  const ask = (ids: readonly string[]) => linkedPullsBefore(() => store as unknown as ReturnType<StartReasonsOptions["store"]>, () => ({
    readLinks: (issues, _signal, keepReserve) => {
      assert.equal(keepReserve, true);
      return Promise.resolve(new Map(issues.map((issue) => [issue, { outcome: "read", snapshot: { links: ids.map((externalId) => ({ prRef: { connectionId: "gh", externalId } })) } }])));
    },
  }))({ connectionId: "work", issueId: "uuid" }, Date.parse("2026-12-02T00:00:00.000Z"), new AbortController().signal);
  assert.deepEqual(await Promise.all([ask(["a#1"]), ask(["a#2"]), ask(["a#3"]), ask([])]), ["yes", "no", "unread", "no"]);
});

void test("a lifted reason no longer holds a judged start, and the start names the lift and who gave it", async () => {
  const lift = { id: "lift-1", by: "operator@cairn.invalid", subject: { kind: "start" as const, connectionId: "work", issueId: "uuid-CAI-1" },
    ticket: "CAI-1", why: "x", at: "2027-01-15T18:30:00.000Z", reasons: [{ reason: { kind: "blocker" as const, connectionId: "work", issueId: "uuid-CAI-9" }, text: "" }] };
  const saved = Promise.withResolvers<Judgment>();
  createStartJudge({
    reasons: () => reasonsOf({ blockers: [["CAI-9", "started"]] }),
    lifts: () => [lift],
    earlier: {} as EarlierWork,
    save: (_start, judgment) => saved.resolve(judgment),
    schedule: () => () => undefined,
    now: () => 5_000,
    diagnostics: () => undefined,
  })({ startId: "s", attemptId: undefined, ticket: "CAI-1", acceptedMs: 5_000 });
  const { answer, wouldRefuse, reasons } = await saved.promise;
  assert.deepEqual([answer, wouldRefuse], ["clear", false]);
  assert.deepEqual(reasons, [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-9", ticket: "CAI-9", liftId: "lift-1", liftedBy: "operator@cairn.invalid" }]);
});

void test("a judged start still waits when reading its lifts throws", async () => {
  const saved = Promise.withResolvers<Judgment>();
  const error = new Error("lift store unreadable");
  const diagnostics: unknown[] = [];
  createStartJudge({
    reasons: () => reasonsOf({ blockers: [["CAI-9", "started"]] }),
    lifts: () => { throw error; },
    earlier: {} as EarlierWork,
    save: (_start, judgment) => saved.resolve(judgment),
    schedule: () => () => undefined,
    now: () => 5_000,
    diagnostics: (detail) => diagnostics.push(detail),
  })({ startId: "s", attemptId: undefined, ticket: "CAI-1", acceptedMs: 5_000 });
  const { answer, wouldRefuse, reasons } = await saved.promise;
  assert.deepEqual([answer, wouldRefuse], ["waits", true]);
  assert.deepEqual(reasons, [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-9", ticket: "CAI-9" }]);
  assert.deepEqual(diagnostics, [error]);
});
