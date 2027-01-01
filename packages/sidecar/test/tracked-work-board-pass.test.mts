import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { WorkflowCategory } from "@cairn/contract/tracked-work";
import { BoardPasses, type BoardPassReaders } from "../src/tracked-work-board-pass.ts";
import { buildTrackedWorkPage } from "../src/tracked-work-page.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { ReadyWaits } from "../src/tracked-work-ready-waits.ts";
import { TrackerDriverRegistry } from "../src/tracked-work-drivers.ts";
import { TrackedWorkRefresher } from "../src/tracked-work-refresh.ts";
import { KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";
import { fleetOf, host, issue, laneOn, LINEAR, MINUTE, OTHER, PROJECT, pull, START } from "./support/tracked-work-board-host.mts";

type Members = Record<string, WorkflowCategory>;
const STALE_MS = 60 * MINUTE;
const DIRECTOR = { kind: "host-command" } as const;

/** Passes over the listed projects with the real stores and rules. Each pass is a minute after the last one, and `reads` land just before it. */
function board(context: TestContext, members: Members = { "CAI-1": "started" }, planned: readonly string[] = ["CAI-1"]) {
  const run = host(context, members, planned);
  const raw = run.openRows();
  const state = { questions: [] as { id: string; ticket: string }[] | undefined, store: run.store, starts: run.pool as BoardPassReaders["starts"], passes: undefined as unknown as BoardPasses, workers: undefined as ReturnType<NonNullable<BoardPassReaders["agents"]>>,
    signal: new AbortController(), reported: [] as string[], reads: () => { run.poll(); run.links("CAI-1"); } };
  const itemOf = (ref = PROJECT) => run.store.listItems().find(({ projectRef }) => projectRef.externalId === ref.externalId)!.itemId;
  const list = (...refs: readonly (typeof PROJECT)[]) => assert.equal(run.store.changeBoardSetting({ projects: refs.map(itemOf), limit: 9 }, DIRECTOR).kind, "saved");
  const fleet = () => run.fleet ?? assert.fail("no lanes");
  const restart = () => { state.passes = new BoardPasses({ hasTeam: (_, prefix) => prefix !== "GONE", store: state.store, sessions: run.sessions, starts: state.starts, fleet: () => fleet(), questions: () => state.questions, agents: () => state.workers, now: () => run.now, diagnostics: (message) => state.reported.push(String(message)) }); };
  const pass = async (count = 1, minutes = 1) => {
    for (let index = 0; index < count; index++) {
      run.now += minutes * MINUTE;
      state.reads();
      await state.passes.pass(() => STALE_MS, state.signal.signal);
    }
  };
  /** Each entry as its ticket or project, its answer, the minutes it was first seen and ended, and marks for cleared and for one that came back. */
  const entries = () => raw.prepare("SELECT * FROM board_entries ORDER BY entry_id").all().map((row) => {
    const answer = JSON.parse(String(row.answer)) as { step?: string; type?: string };
    const minute = (value: unknown) => (Number(value) - START) / MINUTE;
    return [row.ticket_key ?? String(row.external_id), answer.step ?? answer.type, `${minute(row.first_seen_ms)}-${row.ended_ms === null ? "" : minute(row.ended_ms)}`,
      ...row.cleared_ms === null ? [] : ["cleared"], ...row.first_entry_id === null ? [] : [`again ${Number(row.first_entry_id)}`]].join(" ");
  });
  const recorded = () => raw.prepare("SELECT * FROM board_recorded ORDER BY external_id, from_ms").all().map((row) => `${String(row.external_id)} ${(Number(row.from_ms) - START) / MINUTE}-${(Number(row.until_ms) - START) / MINUTE}`);
  const second = (holds: Members, tasks: readonly string[] = Object.keys(holds)) => {
    if (!run.store.listItems().some(({ projectRef }) => projectRef.externalId === OTHER.externalId)) assert.equal(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
    run.poll(OTHER, holds, tasks);
  };
  restart();
  list(PROJECT);
  return Object.assign(state, { run, raw, list, restart, pass, entries, recorded, second });
}

type Board = ReturnType<typeof board>;
const laneIn = (state: "running" | "waiting", minute: number) => fleetOf([laneOn("box", "CAI-1", state, "lane", new Date(START + minute * MINUTE - 1).toISOString())]);

void test("a removed connection's ticket is not current in a board pass", async (context) => {
  const run = board(context, {}, ["FAKE-19"]), removed = { connectionId: "removed", externalId: "retired" };
  assert.equal(run.run.store.register({ projectRef: removed, words: "retired", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  run.run.poll(removed, { "FAKE-19": "unstarted" }, []);
  for (let count = 0; count < 6; count += 1) { run.run.now += MINUTE; run.run.poll(); await run.passes.pass((id) => id === "removed" ? undefined : STALE_MS, run.signal.signal); }
  assert.deepEqual(run.entries(), ["FAKE-19 tickets-not-read 1-"]);
});

void test("a stop counts after five minutes in a row, a step and a stop of normal work on the second pass, each from when it was first seen", async (context) => {
  const it = board(context, { "CAI-1": "started", "CAI-2": "unstarted", "CAI-3": "unstarted", "CAI-4": "completed" }, ["CAI-1", "CAI-2", "CAI-3"]);
  it.questions = [{ id: "ask-1", ticket: "CAI-3" }];
  it.reads = () => { it.run.poll(); for (const key of ["CAI-1", "CAI-2", "CAI-3"]) it.run.links(key); };
  await it.pass();
  assert.deepEqual(it.entries(), []);
  await it.pass();
  assert.deepEqual(it.entries(), ["CAI-2 start-build 1-", "CAI-3 operator-question 1-"]);
  await it.pass(3);
  assert.equal(it.entries().length, 2, "four minutes");
  await it.pass();
  assert.deepEqual(it.entries().slice(2), ["CAI-1 started-without-work 1-"]);
  assert.deepEqual(it.passes.counted().map(({ ticketKey, firstSeenMs }) => [ticketKey, (firstSeenMs - START) / MINUTE]).sort(), [["CAI-1", 1], ["CAI-2", 1], ["CAI-3", 1]]);
  it.run.now += 3 * MINUTE;
  assert.deepEqual(it.passes.counted(), [], "after a missed pass");
});

void test("a stop is not cleared by one more turn of its lane, is cleared by its pull request, and is then the same stop under a new key", async (context) => {
  const it = board(context, { "CAI-1": "started" }, []);
  it.run.see(laneIn("waiting", 0));
  await it.pass(6);
  it.run.see(laneIn("running", 7));
  await it.pass(2);
  it.run.see(laneIn("waiting", 9));
  await it.pass(6);
  const TURN = ["CAI-1 lane-without-pull-request 1-7", "CAI-1 nothing-to-do 7-9", "CAI-1 lane-without-pull-request 9- again 1"];
  assert.deepEqual(it.entries(), TURN);
  const opened = (...numbers: number[]) => () => { it.run.poll(); it.run.links("CAI-1", ...numbers); for (const number of numbers) it.run.status(number); it.run.reviews(...numbers); };
  it.reads = opened(7);
  await it.pass(2);
  const CLEARED = ["CAI-1 lane-without-pull-request 1-7 cleared", "CAI-1 nothing-to-do 7-9", "CAI-1 lane-without-pull-request 9-15 cleared again 1", "CAI-1 clear-to-merge 15-"];
  assert.deepEqual(it.entries(), CLEARED);
  it.reads = opened(8, 7);
  await it.pass(6);
  it.reads = opened(7, 8);
  await it.pass(6);
  assert.deepEqual(it.entries().slice(4), ["CAI-1 two-pull-requests 17-"], "the other order is the same stop");
  it.run.renamed = { "CAI-1": "NEW-1" };
  it.run.see(fleetOf([laneOn("box", "NEW-1", "waiting", "lane")]));
  it.reads = opened();
  await it.pass(6);
  assert.deepEqual(it.entries().slice(4), ["CAI-1 two-pull-requests 17-29 cleared", "NEW-1 same-stop-again 29-"]);
});

void test("no fact that hides a stop clears it, and the stop goes on or comes back uncleared", async (context) => {
  const HIDDEN = "CAI-1 started-without-work 1-7";
  const SHOWN = "CAI-1 started-without-work 1-";
  const rows: Readonly<Record<string, readonly [expected: readonly string[], hide: (it: Board) => void]>> = {
    "a start that nobody confirmed": [[HIDDEN, "CAI-1 start-not-confirmed 7-"], ({ run }) => run.loseStart("box", "CAI-1")],
    "a start on its way": [[HIDDEN, "CAI-1 nothing-to-do 7-"], ({ run }) => { run.start("box", "CAI-1"); }],
    "a question": [[HIDDEN, "CAI-1 operator-question 7-"], (it) => { it.questions = [{ id: "ask-1", ticket: "CAI-1" }]; }],
    "its lane went to sleep with its machine": [[HIDDEN, "CAI-1 lane-not-visible 7-"], ({ run }) => { run.sessions.record(fleetOf([laneOn("laptop", "CAI-1")], {}, ["box", "laptop"]), run.now); run.fleet = fleetOf([], { laptop: "offline" }); }],
    "its links were not read": [[HIDDEN, "CAI-1 pull-requests-not-read 7-"], (it) => { it.reads = () => { it.run.poll(); it.run.fail(issue("CAI-1"), { role: "open-links" }); }; }],
    "a machine's list is missing": [[SHOWN, "board lanes-not-read 7-"], ({ run }) => { run.fleet = fleetOf([], { laptop: "roster-stale" }); }],
    "the lanes cannot be read": [[SHOWN, "board lanes-not-read 7-"], ({ run }) => { run.fleet = undefined; }],
    "the questions cannot be read": [[SHOWN, "board questions-not-read 7-"], (it) => { it.questions = undefined; }],
    "the sessions cannot be read": [[SHOWN, "board lanes-not-read 7-"], ({ run }) => run.sessions.close()],
    "the tickets cannot be read": [[SHOWN, "board tickets-not-read 7-"], (it) => { it.reads = () => it.run.fail(PROJECT, { role: "membership" }); }],
  };
  for (const [name, [expected, hide]] of Object.entries(rows)) await context.test(name, async (inner) => {
    const it = board(inner);
    await it.pass(6);
    hide(it);
    await it.pass(6);
    assert.deepEqual(it.entries(), expected);
  });
  const it = board(context);
  await it.pass(6);
  it.questions = undefined;
  await it.pass(6);
  it.questions = [];
  await it.pass();
  assert.deepEqual(it.entries(), [SHOWN, "board questions-not-read 7-13 cleared"], "the project's own stop is cleared when everything was read");
  const members: Members = { "CAI-1": "started" };
  const done = board(context, members, []);
  done.questions = undefined;
  await done.pass(6);
  members["CAI-1"] = "completed";
  done.reads = () => { done.run.poll(); done.run.merged("CAI-1", 1, "merged"); };
  await done.pass();
  assert.deepEqual(done.entries(), ["board questions-not-read 1-7"], "with no ticket left to ask about, nobody read the questions");
});

void test("a restart or a missed pass starts the count and the recorded time again, and an entry that counted goes on", async (context) => {
  const it = board(context);
  await it.pass(4);
  it.restart();
  await it.pass(5);
  assert.deepEqual([it.entries(), it.recorded()], [[], ["board 1-4", "board 5-9"]]);
  await it.pass(1, 3);
  await it.pass(4);
  assert.deepEqual([it.entries(), it.recorded().at(-1)], [[], "board 12-16"]);
  await it.pass();
  it.run.now += MINUTE;
  it.restart();
  it.reads = () => it.run.links("CAI-1");
  await it.pass(3);
  assert.equal(it.recorded().at(-1), "board 12-17", "nothing is written before the tickets were read again");
  it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7); it.run.status(7); };
  await it.pass(3);
  assert.deepEqual(it.entries(), ["CAI-1 started-without-work 12-"], "no review was read since the start");
  it.reads = () => { it.run.poll(); it.run.status(7); it.run.reviews(7); };
  await it.pass(2);
  assert.deepEqual(it.entries(), ["CAI-1 started-without-work 12-25 cleared", "CAI-1 clear-to-merge 25-"]);
});

void test("a new version of the rules clears no stop of the version before", async (context) => {
  const it = board(context);
  await it.pass(6);
  it.raw.exec("UPDATE board_entries SET rules_version = 0");
  it.restart();
  it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7); it.run.status(7); it.run.reviews(7); };
  await it.pass(3);
  assert.deepEqual(it.entries(), ["CAI-1 started-without-work 1-7", "CAI-1 clear-to-merge 7-"]);
});

void test("a merge before the ticket is read, a cancelled ticket and one that left the project each end the answer they had", async (context) => {
  const members: Members = { "CAI-1": "started", "CAI-2": "started", "CAI-3": "started", "CAI-4": "started" };
  const it = board(context, members, ["CAI-1", "CAI-2"]);
  const links = () => { for (const key of ["CAI-2", "CAI-3", "CAI-4"]) it.run.links(key); };
  it.reads = () => { it.run.poll(); links(); it.run.links("CAI-1", 7); it.run.status(7); it.run.reviews(7); };
  await it.pass(6);
  const [MERGE, CANCELLED, FINISHED, LEFT] = ["CAI-1 clear-to-merge 1-", "CAI-2 started-without-work 1-", "CAI-3 started-without-work 1-", "CAI-4 started-without-work 1-"];
  assert.deepEqual(it.entries(), [MERGE, CANCELLED, FINISHED, LEFT]);
  it.reads = () => { links(); it.run.status(7, "merged"); };
  await it.pass(6);
  assert.deepEqual(it.entries().filter((entry) => entry.startsWith("CAI-1")), [`${MERGE}7`, "CAI-1 tickets-not-read 7-"]);
  Object.assign(members, { "CAI-1": "completed", "CAI-2": "canceled", "CAI-3": "completed" });
  delete members["CAI-4"];
  it.reads = () => { it.run.poll(); it.run.merged("CAI-1", 7, "merged"); it.run.fail(PROJECT, { role: "membership" }); };
  await it.pass(2);
  assert.deepEqual(it.entries().slice(1, 4), [CANCELLED, FINISHED, LEFT], "a failed read ends nothing");
  it.reads = () => { it.run.poll(); it.run.merged("CAI-1", 7, "merged"); };
  await it.pass();
  assert.deepEqual(it.entries().slice(2, 4), [FINISHED, `${LEFT}15`], "the finished ticket's pull requests are not read yet");
  it.reads = () => { it.run.poll(); it.run.merged("CAI-1", 7, "merged"); it.run.merged("CAI-3", 9, "merged"); };
  await it.pass();
  assert.deepEqual(it.entries(), [`${MERGE}7`, `${CANCELLED}15 cleared`, `${FINISHED}16 cleared`, `${LEFT}15`, "CAI-1 tickets-not-read 7-15 cleared", "CAI-1 nothing-to-do 15-", "CAI-2 nothing-to-do 15-"]);
});

void test("a finished ticket clears the stops about its work only once its lanes were read, and one that opens again is the same stop only then", async (context) => {
  const members: Members = { "CAI-1": "started", "CAI-2": "started", "CAI-3": "started" };
  const it = board(context, members, []);
  it.questions = [{ id: "ask-1", ticket: "CAI-2" }];
  it.run.see(fleetOf([laneOn("box", "CAI-1", "question", "lane")]));
  it.reads = () => { it.run.poll(); for (const key of ["CAI-1", "CAI-2", "CAI-3"]) it.run.links(key); };
  await it.pass(6);
  const [ASKED, QUESTION, WORK] = ["CAI-1 lane-asks 1-", "CAI-2 operator-question 1-", "CAI-3 started-without-work 1-"];
  assert.deepEqual(it.entries(), [ASKED, QUESTION, WORK]);
  Object.assign(members, { "CAI-1": "completed", "CAI-2": "completed", "CAI-3": "completed" });
  it.questions = [];
  it.reads = () => { it.run.poll(); for (const [key, number] of [["CAI-1", 1], ["CAI-2", 2], ["CAI-3", 3]] as const) it.run.merged(key, number, "merged"); };
  it.run.see(fleetOf());
  it.run.fleet = undefined;
  await it.pass(3);
  assert.deepEqual(it.entries(), [ASKED, QUESTION, WORK], "nobody read the lanes");
  it.run.fleet = fleetOf();
  await it.pass();
  assert.deepEqual(it.entries(), [`${ASKED}10 cleared`, `${QUESTION}10`, `${WORK}10 cleared`]);
  Object.assign(members, { "CAI-3": "started" });
  it.reads = () => { it.run.poll(); it.run.links("CAI-3"); };
  await it.pass(6);
  assert.deepEqual(it.entries().slice(3), ["CAI-3 same-stop-again 11-"]);
});

void test("a ticket of two listed projects has one entry that names both in either order, and a failed project beside a good one keeps its entries", async (context) => {
  const it = board(context, { "CAI-1": "started", "CAI-2": "started" });
  const both = () => { it.run.poll(); it.second({ "CAI-1": "started", "CAI-3": "unstarted" }); for (const key of ["CAI-1", "CAI-2", "CAI-3"]) it.run.links(key); };
  it.reads = both;
  both();
  it.list(PROJECT, OTHER);
  await it.pass(6);
  it.list(OTHER, PROJECT);
  await it.pass(6);
  const ENTRIES = ["CAI-3 start-build 1-", "CAI-1 started-without-work 1-", "CAI-2 started-without-work 1-"];
  assert.deepEqual(it.entries(), ENTRIES);
  assert.deepEqual(it.raw.prepare("SELECT projects FROM board_entries WHERE ticket_key = 'CAI-1'").get()?.projects, JSON.stringify([PROJECT, OTHER]));
  it.reads = () => { both(); it.run.fail(PROJECT, { role: "membership" }); };
  await it.pass(6);
  assert.deepEqual(it.entries(), [...ENTRIES, "board tickets-not-read 13-"]);
  it.run.now += MINUTE;
  it.restart();
  it.reads = () => { it.second({ "CAI-1": "unstarted", "CAI-3": "unstarted" }); for (const key of ["CAI-1", "CAI-3"]) it.run.links(key); };
  await it.pass(6);
  assert.deepEqual(it.entries(), [...ENTRIES, "board tickets-not-read 13-"], "the first project was not read since the restart, so the second gives no answer for its ticket");
});

void test("a ticket keeps its entry while any listed project may still have it", async (context) => {
  const STUCK = "CAI-1 started-without-work 1-";
  const projectsOf = (it: Board) => it.raw.prepare("SELECT projects FROM board_entries WHERE ticket_key = 'CAI-1'").all().map(({ projects }) => projects);
  for (const [name, holds, tasks] of [["as its ticket", { "CAI-1": "started" }, ["CAI-1"]], ["in its plan only", { "CAI-3": "completed" }, ["CAI-1"]]] as const) {
    await context.test(`the setting changes to another project that has it ${name}, and the host restarts before that one is read`, async (inner) => {
      const it = board(inner);
      const other = () => it.second(holds, tasks);
      other();
      await it.pass(6);
      it.list(OTHER);
      it.run.now += MINUTE;
      it.restart();
      it.reads = () => {};
      await it.pass(2);
      assert.deepEqual(it.entries(), [STUCK], "the other project was not read yet");
      it.reads = () => { it.run.poll(); other(); it.run.links("CAI-1"); };
      await it.pass(6);
      assert.deepEqual([it.entries(), projectsOf(it)], [[STUCK], [JSON.stringify([PROJECT, OTHER])]]);
    });
  }
  await context.test("the plan of the project that answers for it cannot be read", async (inner) => {
    const it = board(inner, { "CAI-2": "unstarted" }, ["CAI-1", "CAI-2"]);
    const both = () => { it.run.poll(); it.second({ "CAI-1": "started" }, []); it.run.links("CAI-1"); it.run.links("CAI-2"); };
    both();
    it.list(PROJECT, OTHER);
    it.reads = both;
    await it.pass(6);
    assert.deepEqual(it.entries(), ["CAI-2 start-build 1-", STUCK]);
    it.reads = () => { both(); it.run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE }); };
    await it.pass(7);
    assert.deepEqual(it.entries(), ["CAI-2 start-build 1-", STUCK, "board plan-not-read 7-"]);
  });
});

void test("a finished ticket with nothing left ends although another ticket of the plan stays unread, and not while a listed project may have it", async (context) => {
  const members: Members = { "CAI-1": "started", "CAI-2": "started", "CAI-4": "started" };
  const it = board(context, members, ["CAI-9"]);
  const own = () => { it.run.poll(); for (const key of ["CAI-1", "CAI-2", "CAI-4"]) if (members[key] === "completed") it.run.merged(key, Number(key.at(-1)), "merged"); else it.run.links(key); };
  it.second({ "CAI-2": "started" }, []);
  it.list(PROJECT, OTHER);
  it.reads = () => { own(); it.second({ "CAI-2": "started" }, []); };
  await it.pass(6);
  const [FIRST, SECOND, LEFT, UNREAD] = ["CAI-1 started-without-work 1-", "CAI-2 started-without-work 1-", "CAI-4 started-without-work 1-", "board tickets-not-read 1-"];
  assert.deepEqual(it.entries(), [UNREAD, FIRST, SECOND, LEFT]);
  Object.assign(members, { "CAI-1": "completed", "CAI-2": "completed" });
  delete members["CAI-4"];
  it.reads = () => { own(); it.run.fail(OTHER, { role: "membership" }); };
  await it.pass(2);
  assert.deepEqual(it.entries().slice(0, 4), [UNREAD, `${FIRST}7 cleared`, SECOND, LEFT], "the one that left may be in the other project now");
  it.reads = () => { own(); it.run.poll(PROJECT, members, []); it.run.fail(OTHER, { role: "membership" }); };
  await it.pass(2);
  assert.equal(it.entries()[3], LEFT, "also when its own project was read whole");
});

void test("an error in the middle of one project keeps its entries, and the other project goes on", async (context) => {
  const it = board(context, { "CAI-1": "started", "CAI-2": "started" }, ["CAI-1", "CAI-2"]);
  let other: Members = { "CAI-1": "started", "CAI-3": "unstarted" };
  it.reads = () => { it.run.poll(); it.second(other, Object.keys(other)); for (const key of ["CAI-1", "CAI-2", "CAI-3", "CAI-4"]) it.run.links(key); };
  it.reads();
  it.list(PROJECT, OTHER);
  await it.pass(6);
  const KEPT = ["CAI-3 start-build 1-", "CAI-1 started-without-work 1-", "CAI-2 started-without-work 1-"];
  assert.deepEqual(it.entries(), KEPT);
  const broken = it.run.store.listItems().find(({ projectRef }) => projectRef.externalId === PROJECT.externalId)!.itemId;
  const { store } = it.run;
  it.store = new Proxy(store, { get: (_, name) => name === "readyWaits" ? (itemId: string) => itemId === broken ? assert.fail("broken row") : store.readyWaits(itemId)
    : typeof Reflect.get(store, name, store) === "function" ? (Reflect.get(store, name, store) as (...given: unknown[]) => unknown).bind(store) : Reflect.get(store, name, store) as unknown });
  other = { "CAI-1": "unstarted", "CAI-3": "unstarted", "CAI-4": "unstarted" };
  it.restart();
  await it.pass(6);
  assert.deepEqual(it.entries(), [...KEPT, "CAI-4 start-build 7-"]);
  assert.equal(it.recorded()[0], "board 1-6");
  assert.match(it.reported.join(), /failed: broken row/u);
});

void test("a project taken off the setting ends its entries uncleared, an unreadable setting changes nothing, and neither loads evidence", async (context) => {
  const it = board(context);
  await it.pass(6);
  const calls = new Set<string>();
  it.store = spied(it.run.store, calls);
  it.restart();
  it.raw.exec("INSERT INTO board_settings (projects, project_limit, operator_from_round, set_at, set_by) VALUES ('{', 9, 4, '', '{}')");
  await it.pass(3);
  assert.deepEqual(it.entries(), ["CAI-1 started-without-work 1-"]);
  it.list();
  await it.pass();
  assert.deepEqual(it.entries(), ["CAI-1 started-without-work 1-10"]);
  assert.deepEqual([...calls].sort(), ["boardRecord", "boardSetting", "saveBoardPass"]);
  it.list(PROJECT);
  await it.pass(6);
  assert.deepEqual(it.entries(), ["CAI-1 started-without-work 1-10", "CAI-1 started-without-work 11- again 1"]);
});

void test("a busy store keeps the entries and the count, and the recorded time does not go on over it", async (context) => {
  const it = board(context);
  await it.pass(5);
  const { reads } = it;
  it.reads = () => { reads(); it.raw.exec("BEGIN IMMEDIATE"); };
  await it.pass();
  it.raw.exec("ROLLBACK");
  assert.deepEqual([it.entries(), it.reported.length, it.passes.counted()], [[], 2, []]);
  it.reads = reads;
  await it.pass();
  assert.deepEqual([it.entries(), it.recorded()], [["CAI-1 started-without-work 1-"], ["board 1-5", "board 7-7"]]);
  assert.equal(it.passes.counted().length, 1);
  it.reads = () => { reads(); it.raw.exec("BEGIN IMMEDIATE"); };
  await it.pass();
  it.raw.exec("ROLLBACK");
  assert.deepEqual(it.passes.counted(), [], "nothing counts that was not written");
});

void test("a damaged open entry is ended once, and the answer that follows gets its own", async (context) => {
  const it = board(context);
  await it.pass(6);
  it.raw.exec("UPDATE board_entries SET answer = '{}'");
  it.restart();
  await it.pass(6);
  assert.deepEqual(it.entries(), ["CAI-1  1-7", "CAI-1 started-without-work 7- again 1"]);
  assert.equal(it.reported.length, 1);
});

/** Each entry as its ticket or project, the minute it counted, why it ended, and whether that was in a gap. */
function ends(it: Board): string[] {
  const names = it.entries().map((entry) => entry.split(" ")[0]);
  return it.run.store.boardEvidence().entries.map(({ entryId, countedMs, endReason, endedAfterGap }) =>
    [names[entryId - 1], (countedMs! - START) / MINUTE, endReason ?? "open", ...endedAfterGap === true ? ["gap"] : []].join(" "));
}
const ask = (it: Board) => { it.questions = [{ id: "ask-1", ticket: "CAI-1" }]; };

void test("an entry keeps the pass that made it count and the one reason why it ended", async (context) => {
  const rows: Readonly<Record<string, readonly [expected: readonly string[], end: (it: Board, members: Members) => void]>> = {
    "another answer, which counts on its second pass": [["CAI-1 6 another-answer", "CAI-1 8 open"], ask],
    "the ticket ended": [["CAI-1 6 ticket-ended"], (it, members) => { members["CAI-1"] = "completed"; it.reads = () => { it.run.poll(); it.run.merged("CAI-1", 7, "merged"); }; }],
    "the ticket left the project": [["CAI-1 6 ticket-left"], (_, members) => { delete members["CAI-1"]; }],
    "the project left the setting": [["CAI-1 6 project-not-listed"], (it) => it.list()],
    "damaged, which only a restart finds": [["CAI-1 6 damaged gap"], (it) => { it.raw.exec("UPDATE board_entries SET answer = '{}'"); it.restart(); }],
  };
  for (const [name, [expected, end]] of Object.entries(rows)) await context.test(name, async (inner) => {
    const members: Members = { "CAI-1": "started" };
    const it = board(inner, members, []);
    await it.pass(6);
    end(it, members);
    await it.pass(2);
    assert.deepEqual(ends(it), expected);
  });
  const it = board(context);
  it.questions = undefined;
  await it.pass(6);
  it.questions = [];
  await it.pass();
  assert.deepEqual(ends(it), ["board 6 no-answer"], "a doubt about the project that is over");
});

void test("a project's own entry ends for the project's reason, and its doubt is no gap", async (context) => {
  const members: Members = { "CAI-1": "started", "CAI-2": "started" };
  const it = board(context, members, []);
  // Linear gives both kinds of ID, so only the kind of the entry tells this project from the ticket.
  const sameId = issue("CAI-2");
  assert.equal(it.run.store.register({ projectRef: sameId, words: "same", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  const own = () => { it.run.poll(); it.run.links("CAI-1"); if (members["CAI-2"] === "completed") it.run.merged("CAI-2", 2, "merged"); else it.run.links("CAI-2"); };
  const doubt = () => { it.run.poll(sameId, {}, []); it.run.fail(sameId, { role: "membership" }); };
  it.list(PROJECT, sameId);
  it.reads = () => { own(); doubt(); };
  await it.pass(6);
  it.reads = () => { own(); it.run.poll(sameId, {}, []); };
  await it.pass();
  it.reads = () => { own(); doubt(); };
  await it.pass(6);
  members["CAI-2"] = "completed";
  it.list(PROJECT);
  await it.pass();
  assert.deepEqual(ends(it).filter((entry) => entry.startsWith(sameId.externalId)), [`${sameId.externalId} 6 no-answer`, `${sameId.externalId} 13 project-not-listed`]);
});

void test("an entry that ended while the project's passes did not go on says so, also when the new answer comes later", async (context) => {
  const off = (it: Board) => { it.run.now += MINUTE; it.restart(); };
  const unread = async (it: Board, ref: typeof PROJECT) => {
    const { reads } = it;
    it.reads = () => { reads(); it.run.fail(ref, { role: "membership" }); };
    await it.pass();
    it.reads = reads;
  };
  const rows: Readonly<Record<string, readonly [expected: string, change: (it: Board, members: Members) => Promise<void> | void]>> = {
    "a restart": ["CAI-1 6 another-answer gap", (it) => { off(it); ask(it); }],
    "a missed pass": ["CAI-1 6 another-answer gap", (it) => { it.run.now += 3 * MINUTE; ask(it); }],
    "a restart, and the ticket is gone": ["CAI-1 6 ticket-left gap", (it, members) => { off(it); delete members["CAI-1"]; }],
    "a restart, and the project is off the setting": ["CAI-1 6 project-not-listed gap", (it) => { off(it); it.list(); }],
    "a restart, and the first review is read later": ["CAI-1 6 another-answer gap", async (it) => {
      off(it);
      it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7); it.run.status(7); };
      await it.pass(3);
      it.reads = () => { it.run.poll(); it.run.status(7); it.run.reviews(7); };
    }],
    "a pass that failed": ["CAI-1 6 another-answer gap", async (it) => {
      const { reads } = it;
      it.reads = () => { reads(); it.raw.exec("BEGIN IMMEDIATE"); };
      await it.pass();
      it.raw.exec("ROLLBACK");
      it.reads = reads;
      ask(it);
    }],
    "a pass that did not read the project whole": ["CAI-1 6 another-answer gap", async (it) => { await unread(it, PROJECT); ask(it); }],
    "the same of a second project that has the ticket": ["CAI-1 6 another-answer gap", async (it) => { await unread(it, OTHER); ask(it); }],
    "the same, and that project was taken off the setting before": ["CAI-1 6 another-answer", async (it) => { await unread(it, OTHER); it.list(PROJECT); await it.pass(2); ask(it); }],
    "a restart, and the old answer came again before the new one": ["CAI-1 6 another-answer", async (it) => { off(it); await it.pass(); ask(it); }],
  };
  for (const [name, [expected, change]] of Object.entries(rows)) await context.test(name, async (inner) => {
    const members: Members = { "CAI-1": "started" };
    const it = board(inner, members, []);
    if (name.includes("project that has") || name.includes("taken off")) {
      const { reads } = it;
      it.reads = () => { reads(); it.second({ "CAI-1": "started" }, []); };
      it.reads();
      it.list(PROJECT, OTHER);
    }
    await it.pass(6);
    await change(it, members);
    await it.pass(2);
    assert.equal(ends(it)[0], expected);
  });
});

/** A board whose ready tickets are kept as the host keeps them, with the page's next step for the same facts. */
function readyBoard(context: TestContext) {
  const it = board(context, { "CAI-1": "unstarted", "CAI-2": "unstarted", "CAI-3": "unstarted" });
  const waits = new ReadyWaits({ hasTeam: () => true, store: it.run.store, fleet: () => it.run.fleet!, now: () => it.run.now });
  const plan = { tasks: ["CAI-1", "CAI-2", "CAI-3"], after: () => {} };
  it.reads = () => {
    it.run.poll(PROJECT, undefined, plan.tasks);
    for (const key of ["CAI-1", "CAI-2", "CAI-3"]) it.run.links(key);
    waits.evaluate(it.run.store.listItems()[0]!, STALE_MS);
    plan.after();
  };
  const orders = () => it.run.store.boardEvidence().orders.map(({ atMs, order }) =>
    `${(atMs - START) / MINUTE} ${typeof order === "string" ? order : order.map(({ ticket, issue: judged }) => judged === null ? `${ticket}?` : ticket).join(" ")}`);
  const onPage = () => {
    const items = it.run.store.listItems().map((item) => ({ item, evidence: loadItemEvidence(it.run.store, item) }));
    const { selection } = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: items[0]!.item.itemId }, evaluatedAt: it.run.now, items, fleet: it.run.fleet, claims: [], neglectWindowMs: new Map(),
      policyFor: () => ({ derive: { refreshIntervalMs: { project: STALE_MS, membership: STALE_MS }, reviewStates: new Map() }, staleAfterMs: STALE_MS }), readyWaits: new Map([[items[0]!.item.itemId, waits.answer(items[0]!.item, STALE_MS)]]) });
    return selection.kind === "project" ? selection.detail.nextStep?.identifier ?? selection.detail.noNextStep?.state : assert.fail(selection.kind);
  };
  return Object.assign(it, { plan, orders, onPage });
}

void test("the order of the ready tickets starts with the page's next step and is stored only when it or the setting changes, or after a gap", async (context) => {
  const it = readyBoard(context);
  await it.pass(3);
  assert.deepEqual([it.orders(), it.onPage()], [["1 CAI-1 CAI-2 CAI-3"], "CAI-1"]);
  it.plan.tasks = ["CAI-3", "CAI-1", "CAI-2"];
  await it.pass(2);
  assert.deepEqual([it.orders().slice(1), it.onPage()], [["4 CAI-3 CAI-1 CAI-2"], "CAI-3"]);
  it.plan.after = () => it.run.fail(issue("CAI-1"), { role: "open-links" });
  await it.pass(2);
  assert.deepEqual([it.orders().slice(2), it.onPage()], [["6 CAI-3 CAI-1? CAI-2"], "CAI-3"], "one ticket that could not be judged");
  it.plan.after = () => {};
  await it.pass(2);
  assert.equal(it.run.store.changeBoardSetting({ operatorFromRound: 5 }, DIRECTOR).kind, "saved");
  await it.pass(2);
  it.run.now += MINUTE;
  it.restart();
  await it.pass(2);
  assert.deepEqual(it.orders().slice(3), ["8 CAI-3 CAI-1 CAI-2", "10 CAI-3 CAI-1 CAI-2", "13 CAI-3 CAI-1 CAI-2"], "judged again, only the setting's number, and a restart");
  const settings = it.run.store.boardEvidence().orders.map(({ setting }) => setting);
  assert.deepEqual(settings.map((setting) => setting - settings[0]!), [0, 0, 0, 0, 1, 1]);
});

void test("an order that could not be judged is stored as that, and a project without a plan orders its ready tickets", async (context) => {
  const it = readyBoard(context);
  it.plan.after = () => it.run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE });
  await it.pass(2);
  assert.equal(it.onPage(), "not-read");
  it.plan.after = () => it.run.commit(PROJECT, { role: "project" }, { snapshot: { name: "board", url: `${LINEAR}/cai/project/board`, keelSource: null } });
  await it.pass(2);
  it.plan.after = () => {};
  it.plan.tasks = [];
  await it.pass(2);
  assert.deepEqual(it.orders(), ["1 not-judged", "3 CAI-1 CAI-2 CAI-3"]);
});

void test("a plan name nobody can resolve starts nothing that no plan holds, until Linear names it or the name goes", async (context) => {
  const answered = (it: Board, ticket: object | null, failure: object | null) =>
    it.run.store.saveOutsideTickets("linear", new Map([["GONE-1", { answer: failure === null ? { readAt: new Date(it.run.now).toISOString(), ticket } : null, failure }]]) as never);
  const unknown: Readonly<Record<string, (it: Board) => void>> = {
    "never asked": () => {},
    "answered with a failure": (it) => answered(it, null, { at: new Date(it.run.now).toISOString(), reason: "source-error" }),
    "not found under a prefix no team has": (it) => answered(it, null, null),
  };
  const held = { issueId: "id-CAI-1", key: "CAI-1", url: `${LINEAR}/cai/issue/CAI-1`, statusName: "unstarted", category: "unstarted", blockedBy: [], descriptionWait: null };
  for (const place of ["own", "another project's"] as const) for (const [name, answer] of Object.entries(unknown)) for (const [label, step] of [["mechanical", "start-build"], ["judgment", "approach-check"]] as const) {
    await context.test(`${place} plan, ${name}, ${label}`, async (inner) => {
      const it = board(inner, { "CAI-1": "unstarted" }, []);
      it.run.classes = [label];
      it.run.check = null as never;
      const plan = { names: ["GONE-1"], answer: () => answer(it) };
      const holding = place === "own" ? PROJECT : OTHER;
      if (holding === OTHER) it.second({}, []);
      it.reads = () => {
        it.run.poll();
        if (holding === OTHER) it.run.poll(OTHER, {}, []);
        it.run.commit(holding, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }], tasks: plan.names.map((ticket) =>
          ({ task: "1.1", section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard", waitsFor: "a release" })) } });
        it.run.links("CAI-1");
        it.run.reviews();
        plan.answer();
      };
      const said = () => it.entries().filter((entry) => entry.startsWith("CAI-1 ")).map((entry) => entry.split(" ")[1]);
      await it.pass(7);
      assert.deepEqual(said(), ["plan-not-read"]);
      plan.answer = () => answered(it, held, null);
      await it.pass(7);
      assert.deepEqual(said(), ["plan-not-read", "waits-for-event"]);
      plan.names = [];
      await it.pass(7);
      assert.deepEqual(said(), ["plan-not-read", "waits-for-event", step]);
    });
  }
});

void test("an error in the order is reported and costs the project no answer", async (context) => {
  const it = readyBoard(context);
  const { store } = it.run;
  it.store = new Proxy(store, { get: (_, name) => {
    const value = Reflect.get(store, name, store) as unknown;
    return name === "membershipStamp" ? () => assert.fail("broken order") : typeof value === "function" ? (value as (...given: unknown[]) => unknown).bind(store) : value;
  } });
  it.restart();
  await it.pass(2);
  assert.deepEqual([it.orders(), it.entries().length, it.recorded()], [["1 not-judged"], 3, ["board 1-2"]]);
  assert.match(it.reported.join(), /broken order/u);
});

void test("a ready task whose ticket is not known makes the whole order not judged, and the project is still written", async (context) => {
  const gone = board(context);
  const [item] = gone.run.store.listItems();
  assert.equal(gone.run.store.updateInputs(item!.itemId, item!.version, { keelSource: KEEL_SOURCE }).kind, "updated");
  gone.run.fleet = fleetOf([], {}, []);
  gone.reads = () => { gone.run.poll(); gone.run.commit(PROJECT, { role: "project" }, { outcome: "absent" }); };
  await gone.pass(2);
  assert.deepEqual([gone.run.store.boardEvidence().orders.map(({ order }) => order), gone.recorded(), gone.reported], [["not-judged"], ["board 1-2"], []]);
});

void test("each last commit of an open pull request is stored once, with the first read that showed it", async (context) => {
  const it = board(context);
  const show = (head: string) => { it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7);
    it.run.commit(pull(7), { role: "pr-status" }, { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state: "open", draft: false, checks: "passed", headOid: head } }); }; };
  const [first, second] = ["a".repeat(40), "b".repeat(40)];
  show(first);
  await it.pass(2);
  show(second);
  await it.pass(2);
  it.run.now += MINUTE;
  it.restart();
  show(first);
  await it.pass(2);
  assert.deepEqual(it.run.store.boardEvidence().commits, [{ pullRequest: "o/r#7", head: first, readMs: START + MINUTE }, { pullRequest: "o/r#7", head: second, readMs: START + 3 * MINUTE }]);
});

void test("what a busy store kept out is written by the next pass, all of it once", async (context) => {
  const it = readyBoard(context);
  const kept = () => { const { entries, orders, commits } = it.run.store.boardEvidence(); return [entries.length, orders.length, commits.length]; };
  await it.pass();
  it.plan.tasks = ["CAI-3", "CAI-1", "CAI-2"];
  it.plan.after = () => { it.run.links("CAI-1", 7); it.run.status(7); it.raw.exec("BEGIN IMMEDIATE"); };
  await it.pass();
  it.raw.exec("ROLLBACK");
  assert.deepEqual(kept(), [0, 1, 0]);
  it.plan.after = () => { it.run.links("CAI-1", 7); it.run.status(7); };
  await it.pass();
  const written = kept();
  assert.deepEqual([written, it.orders()], [[2, 2, 1], ["1 CAI-1 CAI-2 CAI-3", "3 CAI-3 CAI-2"]]);
  await it.pass();
  assert.deepEqual(kept(), written);
});

/** Every method called on it goes into `calls`. */
const spied = <Target extends object>(target: Target, calls: Set<string>): Target => new Proxy(target, { get: (_, name) => {
  const value = Reflect.get(target, name, target) as unknown;
  return typeof value !== "function" ? value : (...given: unknown[]) => { calls.add(String(name)); return Reflect.apply(value, target, given) as unknown; };
} });

void test("a pass writes only its record and asks the lane starts only what is open, so it starts, sends and merges nothing", async (context) => {
  const it = board(context, { "CAI-1": "started", "CAI-2": "unstarted" });
  const [stored, started] = [new Set<string>(), new Set<string>()];
  it.store = spied(it.run.store, stored);
  it.starts = spied(it.run.pool, started);
  it.restart();
  await it.pass(6);
  assert.equal(it.entries().length, 2);
  assert.deepEqual([...started].sort(), ["openStartsForTicket", "openStartsWithoutTicket"]);
  assert.deepEqual([...stored].filter((name) => /^(?:save|set|change|commit|begin|register|update|remove|keep)/u.test(name)), ["saveBoardPass"]);
});

void test("the refresher runs one pass a minute, one at a time, and a stop in the middle of a pass writes nothing afterwards", async (context) => {
  const it = board(context);
  it.second({ "CAI-3": "unstarted" });
  it.list(PROJECT, OTHER);
  const timers: { delayMs: number; callback: () => void }[] = [];
  const refresher = new TrackedWorkRefresher({ store: it.run.store, registry: new TrackerDriverRegistry(new Map()), board: it.passes, now: () => new Date(it.run.now),
    policies: new Map([["linear", { derive: { refreshIntervalMs: { project: STALE_MS, membership: STALE_MS }, reviewStates: new Map() }, staleAfterMs: STALE_MS }]]),
    schedule: (delayMs, callback) => { const timer = { delayMs, callback }; timers.push(timer); return () => void timers.splice(timers.indexOf(timer), 1); } });
  await refresher.start();
  assert.deepEqual(timers.map(({ delayMs }) => delayMs), [MINUTE]);
  const fire = () => { it.run.now += MINUTE; it.reads(); it.second({ "CAI-3": "unstarted" }); timers.shift()!.callback(); };
  fire();
  assert.equal(timers.length, 0, "no second pass while one runs");
  await refresher.idle();
  assert.deepEqual([timers.length, it.recorded()], [1, ["board 1-1", "other 1-1"]]);
  let stopped: Promise<void> | undefined;
  const { fleet } = it.run;
  Object.defineProperty(it.run, "fleet", { get: () => { stopped ??= refresher.stop(); return fleet; } });
  fire();
  await refresher.idle();
  await stopped;
  assert.deepEqual([timers.length, it.recorded()], [0, ["board 1-2", "other 1-1"]]);
});

void test("a row says who works on its open pull request, and follows a change without becoming a new entry", async (context) => {
  const it = board(context);
  it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7); it.run.status(7); it.run.reviews(7); };
  const rows = () => it.raw.prepare("SELECT entry_id, answer FROM board_entries ORDER BY entry_id").all().map((row) => {
    const { step, agents } = JSON.parse(String(row.answer)) as { step: string; agents: { state: string; agents: { name: string }[] }[] };
    return [row.entry_id, step, ...agents.map(({ state, agents: found }) => [state, ...found.map(({ name }) => name)].join(" "))];
  });
  it.workers = () => ({ state: "nobody", agents: [] });
  await it.pass(3);
  assert.deepEqual(rows(), [[1, "clear-to-merge", "nobody"]]);
  it.workers = () => ({ state: "orchestrator", agents: [{ name: "boss", node: "box" }] });
  await it.pass();
  assert.deepEqual(rows(), [[1, "clear-to-merge", "orchestrator boss"]]);
  it.workers = () => { throw new Error("not readable"); };
  await it.pass();
  assert.deepEqual(rows(), [[1, "clear-to-merge", "not-known"]]);
});

void test("findings sent to the agent named for a pull request stay one entry when another agent is named", async (context) => {
  const it = board(context);
  const failed = () => it.run.commit(pull(7), { role: "pr-status" }, { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state: "open", draft: false, checks: "failed", headOid: "a".repeat(40) } });
  it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7); failed(); it.run.reviews(7); };
  const rows = () => it.raw.prepare("SELECT entry_id, first_seen_ms, answer FROM board_entries ORDER BY entry_id").all().map((row) => {
    const { step, agents } = JSON.parse(String(row.answer)) as { step: string; agents: { agents: { name: string }[] }[] };
    return [row.entry_id, row.first_seen_ms, step, ...agents.flatMap((each) => each.agents.map(({ name }) => name))];
  });
  const named = (name: string) => () => ({ state: "orchestrator" as const, agents: [{ name, node: "box" }] });
  it.workers = named("first");
  await it.pass(3);
  const [first] = rows();
  assert.deepEqual(first?.slice(2), ["send-findings-back", "first"]);
  it.workers = named("second");
  await it.pass(3);
  assert.deepEqual(rows(), [[first[0], first[1], "send-findings-back", "second"]]);
});

void test("a stored agent line that does not parse reads as not known", async (context) => {
  const it = board(context);
  it.reads = () => { it.run.poll(); it.run.links("CAI-1", 7); it.run.status(7); it.run.reviews(7); };
  it.workers = () => ({ state: "nobody", agents: [] });
  await it.pass(3);
  const writer = it.run.openRows();
  writer.prepare("UPDATE board_entries SET answer = json_set(answer, '$.agents', json('[{\"state\":7}]'))").run();
  const read = it.store.boardList(undefined, assert.ifError);
  assert.ok(read.kind === "read");
  const [project] = read.draft.slice(9).projects;
  assert.deepEqual(project?.named && project.entries.map(({ pullRequests }) => pullRequests), [[{ pullRequest: "?", state: "not-known", agents: [] }]]);
});
