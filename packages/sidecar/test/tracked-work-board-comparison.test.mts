import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { REVIEW_TOKENS_SUBJECT } from "@cairn/contract/tracked-work";
import { boardListLines, decodeBoardListTolerant } from "@cairn/contract/tracked-work-page";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { CLOCK_TOLERANCE_MS, compareSteps, COMPARISON_CUTOFF_MS, type ComparisonInput, type TicketEvidence } from "../src/tracked-work-board-comparison.ts";
import type { BoardFinding, BoardPass, ReadyOrder, RecordedStep } from "../src/tracked-work-board-record.ts";
import { createTrackedWorkDispositions, type TrackedWorkAccess } from "../src/tracked-work-read.ts";
import { fleetOf, host, issue, laneOn, MINUTE, PROJECT, START, unstamped } from "./support/tracked-work-board-host.mts";

const [HEAD, NEXT] = ["a".repeat(40), "b".repeat(40)];
const PULL = "o/r#7";
const LANE = { node: "box", name: "lane" };
const NOW = 5_000;
const atMinute = (minute: number) => START + minute * MINUTE;
const NEVER = -Infinity;

const step = (name: string, target: object = {}, more: Partial<Omit<RecordedStep, "firstSeenMs" | "endedMs">> & { first?: number; ended?: number } = {}): RecordedStep => {
  const { first = 100, ended, ...rest } = more;
  return { entryId: first, ticket: issue("CAI-1"), key: "CAI-1", projects: [PROJECT], step: name, target: { ticket: "CAI-1", ...target }, notJudged: [], firstSeenMs: atMinute(first), endedMs: ended === undefined ? null : atMinute(ended), endedAfterGap: false, ...rest };
};
const session = (first: number, last: number, ended = true, lane: { node: string; name: string } = LANE): TicketEvidence["sessions"][number] =>
  ({ ...lane, spans: [[atMinute(first), atMinute(last)]], endedMs: ended ? atMinute(last) : null });
const opened = (minute: number | null, merged: TicketEvidence["pulls"][number]["merged"] = null): TicketEvidence["pulls"][number] =>
  ({ id: PULL, openedMs: minute === null ? null : atMinute(minute), isClosed: false, merged });
const mergedAt = (minute: number, head: string | null = HEAD) => ({ pulls: [opened(10, { atMs: atMinute(minute), head })] });
const round = (started: number | null, done: number, commit = HEAD): TicketEvidence["rounds"][number] => ({ pullRequest: PULL, commit, startedMs: started === null ? null : atMinute(started), doneMs: atMinute(done) });
const checked = (minute: number) => ({ check: { run: "run-1", endedMs: atMinute(minute) } });
const readUntil = (minute: number, ...sources: (keyof TicketEvidence["reads"])[]): TicketEvidence["reads"] => ({ sessions: atMinute(NOW), deliveries: atMinute(NOW), "pull-requests": atMinute(NOW), rounds: atMinute(NOW), checks: atMinute(NOW), ...Object.fromEntries(sources.map((source) => [source, atMinute(minute)])) });

type Seen = Partial<TicketEvidence> & Partial<Pick<ComparisonInput, "recorded">> & Partial<ComparisonInput["record"]> & { now?: number };
function compare(steps: readonly RecordedStep[], { now = NOW, recorded = [{ project: PROJECT, fromMs: atMinute(0), untilMs: atMinute(now) }], orders = [], commits = [], damaged = [], ...evidence }: Seen): string[] {
  const ticket: TicketEvidence = { reads: readUntil(NOW), sessions: [], pulls: [], deliveriesMs: [], rounds: [], check: null, ...evidence };
  return compareSteps({ nowMs: atMinute(now), steps, recorded, record: { orders, commits, damaged }, tickets: new Map([[JSON.stringify([issue("CAI-1").connectionId, issue("CAI-1").externalId]), ticket]]) })
    .map((entry) => `${entry.result}${"why" in entry ? ` ${entry.why}` : entry.isOrderNotCompared ? " order-not-compared" : ""}`);
}
const order = (minute: number, ready: readonly string[] | "not-judged", project = PROJECT) =>
  ({ project, atMs: atMinute(minute), setting: 1, order: typeof ready === "string" ? ready : ready.map((key) => ({ task: key, ticket: key, issue: issue(key) })) });
const built = { sessions: [session(110, 300)], pulls: [opened(200)], orders: [order(90, ["CAI-1", "CAI-2"])] };
const about = { pullRequest: PULL, commit: HEAD };
const BUILD = [step("start-build")];
const ROUND = [step("start-review-round", { ...about, round: 1 })];
const MERGE = [step("clear-to-merge", { ...about, round: 1 })];
const SEND = [step("send-findings-back", { ...about, lane: LANE, round: 1 })];
const CHECK = [step("approach-check")];
const CLEAN = [step("clean-up", { lane: LANE, pullRequest: PULL })];
const idle = (ended?: number) => step("nothing-to-do", { lane: LANE }, { first: 111, ...ended === undefined ? {} : { ended } });
const pushed = (...commits: readonly (readonly [string, number])[]) => commits.map(([head, minute]) => ({ pullRequest: PULL, head, readMs: atMinute(minute) }));
const hour = 60;

type Case = readonly [name: string, expected: readonly string[], steps: readonly RecordedStep[], seen: Seen];
const CASES: readonly Case[] = [
  ["a build by the ticket's one session, in the board's order, is the same", ["same"], BUILD, built],
  ["a review lane that carries the ticket proves no build", ["nothing-yet"], BUILD, { sessions: [session(110, 300)] }],
  ["two sessions at the opening leave the builder unknown", ["cannot-tell several-sessions"], BUILD, { ...built, sessions: [session(110, 300), session(150, 250, true, { node: "box", name: "review" })] }],
  ["an opening that no session saw has no known start", ["cannot-tell no-session"], BUILD, { ...built, sessions: [] }],
  ["a pull request without an opening time is no proof", ["cannot-tell no-start"], BUILD, { ...built, pulls: [opened(null)] }],
  ["a pull request opened a minute before the step was first seen was already there", ["another under-way"], BUILD, { ...built, sessions: [session(50, 300)], pulls: [opened(99)] }],
  ["a build whose session was there before the step was under way", ["another under-way"], BUILD, { ...built, sessions: [session(99, 300)] }],
  ["a pull request that had merged before the step is not its build", ["nothing-yet"], BUILD, { sessions: [session(50, 300)], ...mergedAt(60) }],
  ["a build out of the board's order is another step", ["another out-of-order"], BUILD, { ...built, orders: [order(90, ["CAI-2", "CAI-1"]), order(120, ["CAI-1"])] }],
  ["an order that was not judged is not compared", ["same order-not-compared"], BUILD, { ...built, orders: [order(80, ["CAI-2", "CAI-1"]), order(90, "not-judged")] }],
  ["a ticket without a place in the order is not compared", ["same order-not-compared"], BUILD, { ...built, orders: [order(90, ["CAI-2"])] }],
  ["a damaged order hides which one was in force", ["cannot-tell damaged"], BUILD, { ...built, damaged: [{ table: "board_orders", row: 1, reason: "cut" }] }],
  ["an opening in a gap of the record", ["cannot-tell in-gap"], BUILD, { ...built, recorded: [{ project: PROJECT, fromMs: atMinute(0), untilMs: atMinute(190) }, { project: PROJECT, fromMs: atMinute(210), untilMs: atMinute(NOW) }] }],
  ["an entry that ended after a gap", ["cannot-tell ended-after-gap"], [step("start-build", {}, { ended: 111, endedAfterGap: true })], built],
  ["an entry whose end nobody kept", ["cannot-tell end-not-kept"], [step("start-build", {}, { ended: 111, endedAfterGap: null })], built],
  ["a step does not settle because its entry ended", ["nothing-yet"], [step("start-build", {}, { ended: 111 })], {}],
  ["a build waits for the read of the pull requests after it", ["nothing-yet"], BUILD, { ...built, now: 210, reads: readUntil(200, "pull-requests") }],
  ["a day without that read ends the wait", ["cannot-tell not-read"], BUILD, { ...built, reads: readUntil(200, "pull-requests") }],
  ["a source that could not be read ends in cannot tell", ["cannot-tell not-read"], BUILD, { reads: readUntil(NEVER, "sessions") }],
  ["one act settles the step in force at its start and no earlier one", ["cannot-tell act-of-another-step", "same"], [...BUILD, step("start-build", {}, { first: 105 })], built],
  ["a build after the approach check was named is another step", ["another another-act"], CHECK, built],
  ["a check by the one session that began after the step", ["same"], CHECK, { ...checked(200), sessions: [session(110, 300)] }],
  ["a check that a session from before the step can have run", ["cannot-tell no-start"], CHECK, { ...checked(200), sessions: [session(50, 150), session(110, 300)] }],
  ["a check that a second session can have run", ["cannot-tell no-start"], CHECK, { ...checked(200), sessions: [session(110, 300), session(120, 130)] }],
  ["a session that began after the check does not hide who ran it", ["same"], CHECK, { ...checked(200), sessions: [session(110, 300), session(400, 500)] }],
  ["a check that ended as the one session began", ["cannot-tell no-start"], CHECK, { ...checked(110.3), sessions: [session(110, 300)] }],
  ["a check of a step first seen as the record began", ["cannot-tell no-start"], CHECK, { ...checked(200), sessions: [session(110, 300)], recorded: [{ project: PROJECT, fromMs: atMinute(100), untilMs: atMinute(NOW) }] }],
  ["a check that had ended before the step was first seen", ["another under-way"], CHECK, checked(90)],
  ["requirements that the board read in the ticket", ["same", "nothing-yet"], [step("copy-requirements", { run: "run-1" }), step("start-build", { run: "run-1" }, { first: 105 })], {}],
  ["a build before the requirements were in the ticket", ["another another-act"], [step("copy-requirements", { run: "run-1" })], built],
  ["a round of the named commit after the step", ["same"], ROUND, { rounds: [round(110, 130)] }],
  ["a round that started before the step", ["another under-way"], ROUND, { rounds: [round(99, 130)] }],
  ["a round of another commit", ["another another-act"], ROUND, { rounds: [round(110, 130, NEXT)] }],
  ["a round without a known start", ["cannot-tell no-start"], ROUND, { rounds: [round(null, 130)] }],
  ["a round within the tolerance of two clocks", ["cannot-tell times-too-close"], ROUND, { rounds: [{ ...round(100, 130), startedMs: atMinute(100) + CLOCK_TOLERANCE_MS - 1 }] }],
  ["a merge waits for a later read of the rounds", ["nothing-yet"], MERGE, { ...mergedAt(200), now: 210, reads: readUntil(150, "rounds") }],
  ["a round that was read later and turns out to be earlier than the merge", ["another another-act"], MERGE, { ...mergedAt(200), now: 210, rounds: [round(120, 140)] }],
  ["a merge of the step's commit", ["same"], MERGE, mergedAt(200)],
  ["a merge with another head", ["another another-act"], MERGE, mergedAt(200, NEXT)],
  ["a merge without a known head", ["cannot-tell head-not-known"], MERGE, mergedAt(200, null)],
  ["a pull request's step counts once for each commit", ["same"], [...MERGE, step("clear-to-merge", { ...about, round: 1 }, { first: 150 })], mergedAt(200)],
  ["a message and a new commit that may only merge main", ["cannot-tell merge-of-main-not-known"], SEND, { deliveriesMs: [atMinute(110)], pulls: [opened(10)], commits: pushed([HEAD, 50], [NEXT, 130]) }],
  ["a new commit without a message proves nothing", ["nothing-yet"], SEND, { pulls: [opened(10)], commits: pushed([HEAD, 50], [NEXT, 130]) }],
  ["the lane that the step names ended", ["same"], CLEAN, { ...mergedAt(90), sessions: [session(20, 200)] }],
  ["a lane that is only disconnected has not ended", ["nothing-yet"], CLEAN, { ...mergedAt(90), sessions: [session(20, 200, false)] }],
  ["a lane of that name on another machine ended", ["another another-act"], CLEAN, { ...mergedAt(90), sessions: [session(20, 200, false), session(20, 180, true, { node: "laptop", name: "lane" })] }],
  ["a later session of the same name keeps the lane in doubt", ["cannot-tell several-sessions"], CLEAN, { ...mergedAt(90), sessions: [session(20, 200), session(205, 300, false)] }],
  ["no act while there was nothing to do", ["same"], [idle(300)], { ...built, pulls: [opened(200)] }],
  ["a merge while there was nothing to do", ["another another-act"], [idle(300)], mergedAt(200)],
  ["a merge that settles the step before is no act against nothing to do", ["same", "same"], [...MERGE, idle(300)], mergedAt(200)],
  ["nothing to do is open until it ends", ["nothing-yet"], [idle()], {}],
  ["a step this version does not know", ["cannot-tell unknown-step"], [step("a-later-step")], built],
];

for (const [name, expected, steps, seen] of CASES) void test(name, () => { assert.deepEqual(compare(steps, seen), expected); });

void test("the wait for a read ends exactly a day after the act", () => {
  const waited = (minutes: number) => compare(BUILD, { ...built, now: 200 + minutes, reads: readUntil(200, "pull-requests") });
  const day = COMPARISON_CUTOFF_MS / MINUTE;
  assert.deepEqual([day, waited(day - 1), waited(day)], [24 * hour, ["nothing-yet"], ["cannot-tell not-read"]]);
});

const operator = { operatorAuthenticated: true };
/** A board of one named project on the real stores, with the answer that the host sends. */
function board(context: TestContext) {
  const run = host(context, { "CAI-1": "started", "CAI-2": "completed" });
  const folder = mkdtempSync(join(tmpdir(), "board-comparison-"));
  const deliveries = new SenderIdentityStore({ path: join(folder, "sender.sqlite"), nowMs: () => run.now });
  context.after(() => { deliveries.close(); rmSync(folder, { recursive: true, force: true }); });
  const [item] = run.store.listItems();
  assert.equal(run.store.changeBoardSetting({ projects: [item!.itemId] }, { kind: "host-command" }).kind, "saved");
  const pass = (minute: number, change: Partial<BoardPass> = {}, order: ReadyOrder = "not-judged") => assert.deepEqual(run.store.saveBoardPass({ atMs: atMinute(minute), rulesVersion: 1, setting: 1, answers: [], ended: [], cleared: [],
    recorded: { project: PROJECT, continues: minute > 0, order, commits: [] }, ...change }), { kind: "saved" });
  const found = (key: string, name: string, minute: number, target: object = {}): BoardFinding => ({ subject: { kind: "ticket", ref: issue(key) }, ticketKey: key, projects: [PROJECT], firstSeenMs: atMinute(minute),
    answer: { kind: "step", step: name, target: { ticket: key, ...target }, notJudged: ["free-places"], oldestReadMs: null } });
  /** Steps that all ended after a gap, so each is a case that nobody can tell. */
  const gaps = (count: number) => {
    const keys = Array.from({ length: count }, (_, index) => `GAP-${index}`);
    pass(1, { answers: keys.map((key) => found(key, "start-build", 1)) });
    const subjects = keys.map((key) => ({ kind: "ticket" as const, ref: issue(key) }));
    pass(2, { ended: subjects.map((subject) => ({ subject, reason: "no-answer" as const })), afterGap: subjects });
  };
  const access = { store: () => run.store, connections: [{ connectionId: "linear" }] } as unknown as TrackedWorkAccess;
  const route = createTrackedWorkDispositions(access, { now: () => run.now, board: { sessions: run.sessions, deliveries } })["tracked-work.slice.get"];
  const answer = () => {
    const sent: { slice?: string }[] = [];
    assert.ok(route.kind === "handler");
    void (route.handle as (message: unknown, context: unknown) => void)({ type: "tracked-work.slice.get", requestId: "r1", version: "1", request: JSON.stringify({ list: "board" }) }, { ...operator, send: (message: object) => sent.push(message) });
    const read = decodeBoardListTolerant(sent[0]?.slice ?? assert.fail(JSON.stringify(sent)));
    return read.ok ? read.value : assert.fail(read.detail);
  };
  /** CAI-1's one session from minute 10 to 40, without its tag for a while, which opened pull request 7 at minute 30. */
  const build = () => {
    const lane = laneOn("box", "CAI-1");
    for (const [minute, seen] of [[10, lane], [25, unstamped(lane)], [28, lane], [40, lane]] as const) { run.now = atMinute(minute); run.see(fleetOf([seen])); }
    run.now = atMinute(41);
    run.see(fleetOf());
    run.now = atMinute(60);
    run.links("CAI-1", 7);
    run.commit({ connectionId: "github", externalId: PULL }, { role: "pr-status" }, { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state: "open", draft: false, checks: "passed", headOid: HEAD, openedAt: new Date(atMinute(30)).toISOString() } });
  };
  /** Pull request 8 of CAI-2, merged with another head than its round saw. */
  const merge = (minute: number) => {
    const ref = { connectionId: "github", externalId: "o/r#8" };
    const time = (at: number) => new Date(atMinute(at)).toISOString();
    run.merged("CAI-2", 8, "merged");
    run.commit(ref, run.store.listObservations("merge", ref)[0]!.scope, { sourceChangedAt: time(minute), snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state: "merged", deliveredRevision: NEXT, headOid: NEXT, openedAt: time(1) } });
  };
  return { run, pass, found, gaps, answer, build, merge };
}

void test("the host's answer prints each kind of step against what the stores say happened, and a damaged step spoils no other", (context) => {
  const { run, pass, found, answer, build, merge } = board(context);
  const time = (minute: number) => new Date(atMinute(minute)).toISOString();
  const target = { pullRequest: "o/r#8", commit: HEAD, round: 1 };
  pass(0, {}, [{ task: "1.1", ticket: "CAI-1", issue: issue("CAI-1") }]);
  pass(5, { answers: [found("CAI-1", "start-build", 5), found("CAI-2", "start-review-round", 5, target), found("CAI-3", "start-build", 5)] }, [{ task: "1.1", ticket: "CAI-1", issue: issue("CAI-1") }]);
  pass(25, { answers: [found("CAI-2", "clear-to-merge", 25, target)] });
  build();
  merge(45);
  run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { snapshot: { unnamedRounds: [], pullRequests: [{ repository: "o/r", number: 8, rounds: 1, counted: 0, uncounted: 1, withoutPool: 0, newInput: null, cachedInput: null, output: null,
    recorded: [{ recordedAt: time(20), startedAt: time(10), commit: HEAD, judged: true }] }] } });
  pass(61);
  run.openRows().exec("UPDATE board_entries SET projects = 'cut' WHERE ticket_key = 'CAI-3'");
  run.now = atMinute(62);
  const lines = boardListLines(answer(), (stamp) => stamp.slice(11, 16));
  assert.deepEqual(lines.slice(lines.findIndex((line) => line.startsWith("Steps of")), -1), [
    "Steps of the last 7 days against what then happened:",
    "  Start the build: 1 the same, 0 another, 0 can't tell, 0 nothing yet; 1 of 10 cases needed for a share",
    "  Start a review round: 1 the same, 0 another, 0 can't tell, 0 nothing yet; 1 of 10 cases needed for a share",
    "  Clear to merge: 0 the same, 1 another, 0 can't tell, 0 nothing yet; 1 of 10 cases needed for a share",
    "  Not settled yet: 0. Open for more than 24 hours: 0. Gaps in the record: 0. Unreadable steps: 1",
    "  Can't tell, by reason:",
    "    1  Record is damaged",
    "  CAI-2  Clear to merge, since 12:25: another step. Something else came first. Merged: o/r#8, 12:45. Not looked at: free-places",
    "  CAI-3  damaged: can't tell. Record is damaged",
    "  Would a wrong step have done harm: not judged. A person has to decide that.",
  ]);
  assert.equal(lines.at(-1), "Entries that cannot be read: CAI-3");
});

void test("a share is given from ten cases on, with those nobody can tell among them", (context) => {
  for (const [others, expected] of [[8, [1, 8, null]], [9, [1, 9, 10]]] as const) {
    const { run, pass, found, gaps, answer, build } = board(context);
    pass(0);
    gaps(others);
    pass(5, { answers: [found("CAI-1", "start-build", 5)] });
    build();
    pass(61);
    run.now = atMinute(62);
    const kind = answer().comparison!.kinds.find(({ step: name }) => name === "start-build")!;
    assert.deepEqual([kind.same, kind.cannotTell, kind.sharePercent], expected);
  }
});

void test("a list over the answer's size limit is cut with the number left out, and the counts stay whole", (context) => {
  const { run, pass, gaps, answer } = board(context);
  pass(0);
  gaps(900);
  run.now = atMinute(3);
  const { rows, rowsLeftOut, reasons } = answer().comparison!;
  assert.ok(rows.length > 0 && rowsLeftOut > 0);
  assert.deepEqual([rows.length + rowsLeftOut, reasons], [900, [{ why: "ended-after-gap", count: 900 }]]);
});

void test("a session that lost its tag for a while began before that, and one that left the ticket has not ended", (context) => {
  const { run, pass, found, answer, build, merge } = board(context);
  pass(0);
  pass(15, { answers: [found("CAI-1", "start-build", 15), found("CAI-2", "clean-up", 5, { lane: { node: "box", name: "helper" }, pullRequest: "o/r#8" })] });
  build();
  const helper = (minute: number, ticket: string) => { run.now = atMinute(minute); run.see(fleetOf([laneOn("box", ticket, "running", "helper")])); };
  run.now = atMinute(60);
  merge(45);
  helper(61, "CAI-2");
  helper(62, "CAI-9");
  pass(63);
  run.now = atMinute(64);
  const kinds = new Map(answer().comparison!.kinds.map((kind) => [kind.step, [kind.same, kind.another, kind.cannotTell, kind.nothingYet]]));
  assert.deepEqual([kinds.get("start-build"), kinds.get("clean-up")], [[0, 1, 0, 0], [0, 0, 0, 1]]);
});
