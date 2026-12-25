import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { REVIEWS_SUBJECT, type ApproachCheck, type ExternalRef, type RefreshScope, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { NotReportingReason } from "@cairn/contract/tracked-work-page";
import type { AttributedAgentStateMessage } from "../src/feed/types.ts";
import type { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { SessionTicketStore } from "../src/session-ticket-store.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { loadBoardFacts, type BoardSources } from "../src/tracked-work-board-facts.ts";
import { boardStep, type BoardInput } from "../src/tracked-work-board-step.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { withRequirementReads, type DescriptionReads } from "../src/tracked-work-ticket-requirements.ts";
import { agent } from "./tracked-work-fleet-fixture.mts";
import { KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";

const START = Date.parse("2026-12-24T12:00:00.000Z");
const MINUTE = 60_000;
const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const HEAD = "a".repeat(40);
const at = (epoch: number) => new Date(epoch).toISOString();
const issue = (key: string): ExternalRef => ({ connectionId: "linear", externalId: `id-${key}` });
const pull = (number: number): ExternalRef => ({ connectionId: "github", externalId: `o/r#${number}` });
const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };
const nameOf = (input: BoardInput) => { const answer = boardStep(input, SETTINGS); return answer.kind === "step" ? answer.step : answer.type; };
const SETTINGS = { operatorFromRound: 4, operatorSteps: new Set<never>(), clearedCauses: new Set<string>() };

const OTHER: ExternalRef = { connectionId: "linear", externalId: "other" };
type Off = Readonly<Record<string, NotReportingReason>>;
const fleetOf = (roster: readonly AttributedAgentStateMessage[] = [], off: Off = {}, on: readonly string[] = ["box"]): FleetReading =>
  ({ roster, stamping: new Set(on), notReporting: new Map(Object.entries(off).map(([node, reason]) => [node, { machine: `${node} machine`, reason }])) });
const laneOn = (node: string, ticket: string, state: "running" | "waiting" = "running", id = `${node}-${ticket}`) => {
  const lane = agent({ id, ticket, node, state });
  return { ...lane, message: { ...lane.message, sessionId: `session-${id}` } } as AttributedAgentStateMessage;
};
/** The same lane after its connector lost the ticket. */
const unstamped = ({ nodeId, message: { ticket: _lost, ...message } }: AttributedAgentStateMessage) => ({ nodeId, message }) as AttributedAgentStateMessage;

/** One host with real stores and its own clock. The project's plan names CAI-1; every read lands at the clock's time. */
function host(context: TestContext, members: Readonly<Record<string, WorkflowCategory>> = { "CAI-1": "unstarted" }, planned: readonly string[] = ["CAI-1"]) {
  const folder = mkdtempSync(join(tmpdir(), "tracked-work-board-facts-"));
  const opened = TrackedWorkStore.open(join(folder, "tracked-work.sqlite"), { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  const openSessions = () => new SessionTicketStore({ path: join(folder, "session-tickets.sqlite") });
  const pool = LaneReservations.open(":memory:", { ceilings: { box: 9, laptop: 9 }, loadAllowsStart: () => true },
    () => ({ nodes: { box: { slotOccupancy: 0, launchCredits: [] }, laptop: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<typeof readFleetOccupancy>);
  const run = { store, pool, sessions: openSessions(), now: START, fleet: fleetOf() as FleetReading | undefined, refuses: false, blocker: undefined as string | undefined, classes: ["standard"], check: undefined as ApproachCheck | undefined, changed: START };
  context.after(() => { run.sessions.close(); if (!run.refuses) pool.close(); store.close(); rmSync(folder, { recursive: true, force: true }); });
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object) => {
    const begun = store.beginRefresh(subject, scope, at(run.now));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", readAt: at(run.now), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  assert.ok(store.register({ projectRef: PROJECT, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind === "registered");
  const poll = () => {
    commit(PROJECT, { role: "project" }, { snapshot: { name: "board", url: `${LINEAR}/cai/project/board`, keelSource: KEEL_SOURCE } });
    commit(PROJECT, { role: "membership" }, { snapshot: { members: Object.entries(members).map(([key, category]) => ({
      issueRef: issue(key), presence: "present", identifier: key, title: key, url: `${LINEAR}/cai/issue/${key}`, teamId: "team", workflowStateId: category, workflowStateName: category, category,
      priorityRank: null, transitions: [], blockedBy: run.blocker === undefined ? [] : [{ issueRef: issue(run.blocker), identifier: run.blocker, category: "started", stateName: "started" }], classLabels: run.classes, sourceChangedAt: at(run.changed), completedAt: category === "completed" ? at(START) : null })) } });
    commit(PROJECT, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }], tasks: planned.map((ticket, index) =>
      ({ task: `1.${index + 1}`, section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard" })) } });
  };
  poll();
  const links = (key: string, ...numbers: readonly number[]) => commit(issue(key), { role: "open-links" }, { snapshot: { links: numbers.map((number) => ({ prRef: pull(number) })) } });
  const status = (number: number, state = "open") => commit(pull(number), { role: "pr-status" }, { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state, draft: false, checks: "passed", headOid: HEAD } });
  const reviews = (...numbers: readonly number[]) => commit(REVIEWS_SUBJECT, { role: "reviews" }, { snapshot: { tickets: run.check === undefined ? [] : [{ ticket: "CAI-1", check: run.check }],
    pullRequests: numbers.map((number) => ({ repository: "o/r", number, round: { number: 1, result: "SHIP", commit: HEAD, at: at(run.now), worst: "none", touches: [] } })) } });
  const merged = (key: string, number: number, state: "merged" | "open") => {
    const row = store.readObservation(PROJECT, { role: "membership" });
    const member = "latest" in row ? row.confirmed!.snapshot!.members.find(({ issueRef }) => issueRef.externalId === `id-${key}`)! : assert.fail();
    const completion = member.presence === "present" ? member.completion! : assert.fail();
    commit(issue(key), { role: "links", completion }, { snapshot: { links: [{ prRef: pull(number) }] } });
    commit(pull(number), { role: "merge", memberRef: issue(key), completion, linkGeneration: store.listObservations("links", issue(key))[0]!.confirmed!.snapshot!.links[0]!.linkGeneration },
      { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state, ...state === "merged" ? { deliveredRevision: HEAD } : {} } });
  };
  const fail = (subject: ExternalRef, scope: RefreshScope) => commit(subject, scope, { outcome: "failed", failure: "source-error" });
  const outside = (key: string, category: WorkflowCategory, failed = false) => store.saveOutsideTickets("linear", new Map([[key, {
    answer: { readAt: at(run.now), ticket: { issueId: `id-${key}`, key, url: `${LINEAR}/cai/issue/${key}`, statusName: category, category } }, failure: failed ? { at: at(run.now), reason: "source-error" } : null }]]));
  /** The lanes as they are now, as the host's own pass stores them. */
  const see = (fleet: FleetReading) => { run.fleet = fleet; run.sessions.record(fleet, run.now); };
  const start = (nodeId: string, ticket?: string) => { pool.claim({ requestId: `${nodeId}-${ticket}`, nodeId, name: "lane", kind: "claude" }, { admissionOwner: "operator", ...ticket === undefined ? {} : { ticket } }); };
  const refuseStarts = () => { run.refuses = true; pool.close(); };
  const load = (sources: Partial<BoardSources> = {}) => loadBoardFacts(store.listItems().find(({ projectRef }) => projectRef.externalId === "board")!, { store, evidenceOf: (item) => loadItemEvidence(store, item), fleet: run.fleet, sessions: run.sessions, starts: pool,
    questions: [], staleAfterMs: () => 60 * MINUTE, now: run.now, startedAt: START - 60 * MINUTE, ...sources });
  const facts = (key = "CAI-1", sources?: Partial<BoardSources>): BoardInput => load(sources).inputs.find((input) => input.key === key) ?? assert.fail(`${key} has no input`);
  const reopenSessions = () => { run.sessions.close(); run.sessions = openSessions(); };
  return Object.assign(run, { poll, links, status, reviews, merged, commit, fail, outside, see, start, refuseStarts, load, facts, reopenSessions });
}

void test("each ticket of the plan or the project gives one input, and a finished one is listed while something is left on it", (context) => {
  const run = host(context, { "CAI-1": "unstarted", "CAI-2": "started", "CAI-3": "completed", "CAI-4": "completed", "CAI-5": "completed", "CAI-6": "completed", "CAI-7": "completed" }, ["CAI-1", "CAI-3"]);
  for (const [key, number, state] of [["CAI-3", 3, "merged"], ["CAI-4", 4, "merged"], ["CAI-5", 5, "open"], ["CAI-6", 6, "merged"]] as const) run.merged(key, number, state);
  run.see(fleetOf([laneOn("box", "CAI-4", "waiting")]));
  const { inputs, incomplete, finishedNotRead } = run.load();
  assert.deepEqual(inputs.map(({ key }) => key).sort(), ["CAI-1", "CAI-2", "CAI-3", "CAI-4", "CAI-5"]);
  assert.deepEqual([incomplete, finishedNotRead], [null, ["CAI-7"]]);
  assert.deepEqual(["CAI-4", "CAI-5"].map((key) => nameOf(run.facts(key))), ["clean-up", "open-after-finish"]);
  run.now += 121 * MINUTE;
  assert.deepEqual(run.load().incomplete, "tickets-not-read");
  run.poll();
  assert.deepEqual(run.facts("CAI-4").delivery, { doubt: "too-old" });
  assert.deepEqual(run.load().finishedNotRead, ["CAI-5", "CAI-6", "CAI-7"]);
});

void test("a machine that is off is named for a ticket only while a session of it was open there", async (context) => {
  type Pass = readonly [minute: number, ...tickets: readonly string[]];
  const lastSeen: Readonly<Record<string, readonly [expected: boolean, passes: readonly Pass[]]>> = {
    "its session was open": [true, [[0, "CAI-1"], [10, "CAI-1"]]],
    "its session had ended": [false, [[0, "CAI-1", "CAI-9"], [10, "CAI-9"]]],
    "the machine's last list was empty": [false, [[0, "CAI-1"], [10]]],
    "only another ticket's session": [false, [[0, "CAI-9"]]],
    "the session went to another ticket": [false, [[0, "same:CAI-1"], [10, "same:CAI-9"]]],
    "the session came back while the clock stepped back": [true, [[10, "same:CAI-9"], [0, "same:CAI-1"]]],
  };
  for (const [name, [expected, passes]] of Object.entries(lastSeen)) await context.test(name, (inner) => {
    const run = host(inner);
    for (const [minute, ...tickets] of passes) run.sessions.record(fleetOf(tickets.map((ticket) => laneOn("laptop", ticket.replace("same:", ""), "running", ticket.startsWith("same:") ? "same" : undefined)), {}, ["box", "laptop"]), START + minute * MINUTE);
    run.fleet = fleetOf([], { laptop: "offline" });
    const lanes = (sources?: Partial<BoardSources>) => { const { lastSeenOn, silent, doubt } = run.facts("CAI-1", sources).lanes; return { lastSeenOn, silent, doubt }; };
    assert.deepEqual(lanes(), { lastSeenOn: expected ? ["laptop machine"] : [], silent: expected ? [] : ["laptop machine"], doubt: null });
    run.reopenSessions();
    // After a host restart an empty last list is not known any more, so the lane before it still counts.
    const afterRestart = expected || name === "the machine's last list was empty";
    assert.deepEqual(lanes().lastSeenOn, afterRestart ? ["laptop machine"] : []);
    run.sessions.close();
    assert.equal(lanes().doubt, "lane-ticket-not-read");
    run.fleet = fleetOf();
    assert.equal(lanes().doubt, "lane-ticket-not-read");
  });
});

void test("an old or never read fact says so and is never handed over as none", (context) => {
  const run = host(context, { "CAI-1": "started" });
  assert.equal(run.facts().pullRequests.doubt, "pull-requests-not-read");
  run.links("CAI-1", 7);
  run.status(7);
  const read = () => { const { open: [open], doubt } = run.facts().pullRequests; return [open?.checks, open === undefined || "doubt" in open.review ? open?.review : open.review.value?.result, doubt]; };
  assert.deepEqual(read(), ["passed", { doubt: "not-read" }, null]);
  run.reviews(8);
  assert.deepEqual(read(), ["passed", { doubt: "not-read" }, null]);
  run.reviews(7);
  assert.deepEqual(read(), ["passed", "SHIP", null]);
  run.now += 16 * MINUTE;
  assert.deepEqual(read(), ["unknown", { doubt: "too-old" }, "pull-requests-too-old"]);
  assert.deepEqual(run.facts("CAI-1", { questions: undefined, fleet: undefined }).questions, { doubt: "not-read" });
  assert.equal(run.facts("CAI-1", { fleet: undefined }).lanes.doubt, "lanes-not-read");
  assert.deepEqual(run.facts("CAI-1", { questions: [{ id: "ask-1", ticket: "cai-1" }, { id: "ask-2", ticket: "CAI-2" }] }).questions, { value: ["ask-1"], readAt: null });
});

void test("a read that failed after a good one leaves no clear answer standing", async (context) => {
  const rows: Readonly<Record<string, readonly [stop: string, fail: (run: ReturnType<typeof host>) => void]>> = {
    "the pull request": ["pull-requests-not-read", (run) => run.fail(pull(7), { role: "pr-status" })],
    "the ticket's links": ["pull-requests-not-read", (run) => run.fail(issue("CAI-1"), { role: "open-links" })],
    "the reviews": ["review-not-read", (run) => run.fail(REVIEWS_SUBJECT, { role: "reviews" })],
    "the project's tickets": ["tickets-not-read", (run) => run.fail(PROJECT, { role: "membership" })],
    "the plan": ["plan-not-read", (run) => run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE })],
    "the project, whose link names the plan": ["plan-not-read", (run) => run.fail(PROJECT, { role: "project" })],
  };
  for (const [name, [stop, fail]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": "started" });
    run.links("CAI-1", 7);
    run.status(7);
    run.reviews(7);
    assert.equal(nameOf(run.facts()), "clear-to-merge");
    fail(run);
    assert.equal(nameOf(run.facts()), stop);
    assert.deepEqual(run.facts().pullRequests.open.map(({ id }) => id), ["o/r#7"]);
  });
  const run = host(context, { "CAI-1": "unstarted", "CAI-3": "completed" }, ["CAI-1", "CAI-3", "CAI-8"]);
  run.merged("CAI-3", 3, "merged");
  run.blocker = "CAI-8";
  run.poll();
  run.links("CAI-1");
  run.now += MINUTE;
  run.outside("CAI-8", "completed");
  assert.deepEqual([nameOf(run.facts()), nameOf(run.facts("CAI-3")), "value" in run.facts("CAI-8").ticket], ["start-build", "nothing-to-do", true]);
  run.outside("CAI-8", "completed", true);
  const row = run.store.listObservations("links", issue("CAI-3"))[0]!;
  run.fail(issue("CAI-3"), row.scope);
  assert.deepEqual([nameOf(run.facts()), nameOf(run.facts("CAI-3")), run.facts("CAI-8").ticket], ["waits-for-blocker", "merge-not-read", { doubt: "failed" }]);
});

void test("whether the ticket holds the requirements of its approach check comes from the stored read", (context) => {
  const run = host(context);
  const check: ApproachCheck = { runId: "run-2", result: "approved-with-requirements", approved: 2, asked: 2, at: at(START), requirements: [{ seatId: "codex", count: 1 }] };
  Object.assign(run, { classes: ["judgment"], check });
  run.poll();
  run.links("CAI-1");
  run.reviews();
  type Answer = DescriptionReads["reads"] extends ReadonlyMap<string, infer Read> ? Read : never;
  const answerAfter = (answer: Answer) => {
    const entries = withRequirementReads(run.store.ticketRequirements("linear"), [{ issueId: "id-CAI-1", updatedAt: at(run.changed), check }], new Map([["id-CAI-1", answer]]), at(run.now));
    assert.equal(run.store.saveTicketRequirements("linear", entries).kind, "saved");
    return nameOf(run.facts());
  };
  const holding = (description: string) => answerAfter({ kind: "answered", found: true, description });
  assert.equal(nameOf(run.facts()), "requirements-not-recorded");
  assert.equal(holding("No list yet"), "copy-requirements");
  assert.equal(holding("## Approach requirements, run run-1\n- codex 1"), "copy-requirements");
  assert.equal(holding("## Approach requirements, run run-2\n- codex 1"), "start-build");
  run.now = run.changed = START + MINUTE;
  run.poll();
  assert.equal(answerAfter({ kind: "failed", reason: "unreachable" }), "requirements-not-recorded");
  assert.equal(holding("## Approach requirements, run run-2\n- codex 1"), "start-build");
  run.fail(REVIEWS_SUBJECT, { role: "reviews" });
  assert.deepEqual([nameOf(run.facts()), run.facts().requirements], ["approach-not-read", "not-recorded"]);
});

void test("a lane that lost its ticket still counts, and one that ended does not", async (context) => {
  for (const [category, free] of [["started", "clear-to-merge"], ["unstarted", "start-build"]] as const) await context.test(category, (inner) => {
    const run = host(inner, { "CAI-1": category });
    run.links("CAI-1", ...category === "started" ? [7] : []);
    run.status(7);
    run.reviews(7);
    const lane = laneOn("box", "CAI-1");
    run.see(fleetOf([lane]));
    assert.equal(nameOf(run.facts()), "nothing-to-do");
    run.see(fleetOf([unstamped(lane)]));
    assert.deepEqual([nameOf(run.facts()), run.facts().lanes.doubt], ["lanes-not-read", "lane-ticket-not-read"]);
    run.see(fleetOf());
    assert.deepEqual([nameOf(run.facts()), run.facts().lanes.doubt], [free, null]);
  });
});

void test("another project's unread plan holds a ticket only when it named the ticket or was never read", async (context) => {
  type Run = ReturnType<typeof host>;
  const project = (run: Run, link: object = {}, ref = OTHER) => run.commit(ref, { role: "project" }, { snapshot: { name: ref.externalId, url: `${LINEAR}/cai/project/${ref.externalId}`, ...link } });
  const plan = (run: Run, ticket: string) => { project(run, { keelSource: KEEL_SOURCE }); run.commit(OTHER, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }],
    tasks: [{ task: "1.1", section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard" }] } }); };
  const failed = (run: Run) => run.fail(OTHER, { role: "keel", ...KEEL_SOURCE });
  const deleted = (run: Run) => run.commit(OTHER, { role: "project" }, { outcome: "absent" });
  const rows: Readonly<Record<string, readonly [held: boolean, change: (run: Run) => void]>> = {
    "it named the ticket and failed since": [true, (run) => { plan(run, "CAI-1"); failed(run); }],
    "it did not name the ticket and failed since": [false, (run) => { plan(run, "CAI-9"); failed(run); }],
    "it was never read": [true, (run) => project(run, { keelSource: KEEL_SOURCE })],
    "its link cannot be read": [true, (run) => project(run, { keelLinkUnreadable: true })],
    "its project was never read": [true, () => {}],
    "it named the ticket and its project was deleted": [true, (run) => { plan(run, "CAI-1"); deleted(run); }],
    "it did not name the ticket and its project was deleted": [false, (run) => { plan(run, "CAI-9"); deleted(run); }],
    "its project had no plan and was deleted": [false, (run) => { project(run); deleted(run); }],
  };
  for (const [name, [held, change]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": "unstarted", "CAI-2": "unstarted" }, ["CAI-2"]);
    assert.ok(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind === "registered");
    change(run);
    assert.equal(nameOf(run.facts()), held ? "plan-not-read" : "not-in-plan");
  });
  const run = host(context, { "CAI-1": "unstarted" }, ["CAI-9"]);
  assert.equal(run.load().incomplete, "plan-ticket-not-read");
  project(run, {}, PROJECT);
  assert.equal(run.load().incomplete, null, "a plan whose link was taken away names nothing");
});

void test("a finished ticket outside the plan stays listed while a session of it may still be open", (context) => {
  const run = host(context, { "CAI-1": "unstarted", "CAI-4": "completed" });
  run.merged("CAI-4", 4, "merged");
  run.see(fleetOf([laneOn("laptop", "CAI-4", "waiting")], {}, ["box", "laptop"]));
  assert.equal(nameOf(run.facts("CAI-4")), "clean-up");
  run.fleet = fleetOf([], { laptop: "offline" });
  assert.equal(nameOf(run.facts("CAI-4")), "lane-not-visible");
  run.fleet = fleetOf([], { laptop: "roster-stale" });
  assert.equal(nameOf(run.facts("CAI-4")), "lanes-not-read");
  run.sessions.close();
  assert.equal(run.load().incomplete, "sessions-not-read");
  run.fail(PROJECT, { role: "membership" });
  assert.equal(run.load().incomplete, "tickets-not-read");
});

void test("a start that nobody confirmed holds its ticket, and one that may be its own is not recorded", async (context) => {
  const rows: Readonly<Record<string, readonly [BoardInput["unconfirmed"], (run: ReturnType<typeof host>) => void]>> = {
    "no open start": ["none", () => {}],
    "an open start of this ticket": ["held", (run) => run.start("box", "CAI-1")],
    "an open start of another ticket": ["none", (run) => run.start("box", "CAI-2")],
    "a resume where this ticket's lane was": ["not-recorded", (run) => { run.see(fleetOf([laneOn("box", "CAI-1")])); run.start("box"); }],
    "a resume on another machine": ["none", (run) => { run.see(fleetOf([laneOn("box", "CAI-1")])); run.start("laptop"); }],
    "a resume while the sessions cannot be read": ["not-recorded", (run) => { run.sessions.close(); run.start("laptop"); }],
    "a store that refuses": ["not-recorded", (run) => run.refuseStarts()],
  };
  for (const [name, [expected, change]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner);
    change(run);
    assert.equal(run.facts().unconfirmed, expected);
  });
  const run = host(context);
  const unnamed = { openStartsForTicket: () => ({ starts: [], ticketNotRecorded: 1 }), openStartsWithoutTicket: () => [] };
  assert.equal(run.facts("CAI-1", { starts: unnamed }).unconfirmed, "not-recorded");
});

void test("the facts of a project read each stored row once", (context) => {
  const keys = Array.from({ length: 60 }, (_, index) => `CAI-${index + 1}`);
  const run = host(context, Object.fromEntries(keys.map((key, index) => [key, index % 3 === 0 ? "started" : "unstarted"])), keys);
  // Two tickets share each pull request, so a read for each ticket would show.
  keys.forEach((key, index) => run.links(key, Math.floor(index / 2) + 1));
  for (let number = 1; number <= 30; number += 1) run.status(number);
  run.reviews(...Array.from({ length: 30 }, (_, index) => index + 1));
  const reads = new Map<string, number>();
  const counted = (name: string) => reads.set(name, (reads.get(name) ?? 0) + 1);
  const [readObservation, listObservations] = [run.store.readObservation.bind(run.store), run.store.listObservations.bind(run.store)];
  run.store.readObservation = (subject, scope) => { counted(`${scope.role} ${subject.externalId}`); return readObservation(subject, scope); };
  run.store.listObservations = (role, subject) => { counted(`${role} ${subject.externalId}`); return listObservations(role, subject); };
  for (const name of ["readyWaits", "outsideTickets", "ticketRequirements", "listItems"] as const) {
    const read = run.store[name].bind(run.store) as (argument: string) => never;
    run.store[name] = ((argument: string) => { counted(name); return read(argument); }) as never;
  }
  const item = run.store.listItems()[0]!;
  reads.clear();
  const began = performance.now();
  const { inputs } = loadBoardFacts(item, { store: run.store, evidenceOf: (tracked) => loadItemEvidence(run.store, tracked), fleet: run.fleet, sessions: run.sessions, starts: run.pool,
    questions: [], staleAfterMs: () => 60 * MINUTE, now: run.now, startedAt: START - 60 * MINUTE });
  const loaded = performance.now();
  const answers = inputs.map((input) => boardStep(input, SETTINGS));
  context.diagnostic(`${inputs.length} tickets: load ${(loaded - began).toFixed(0)} ms, judge ${(performance.now() - loaded).toFixed(0)} ms`);
  assert.equal(answers.length, 60);
  assert.deepEqual([...reads].filter(([, count]) => count > 1), []);
  // 60 link rows, 30 pull requests, and one each of project, membership, keel, reviews, ready waits, outside tickets, requirements and items.
  assert.equal(reads.size, 98);
});
