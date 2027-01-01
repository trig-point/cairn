import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope, TrackedItem, WorkflowCategory } from "@cairn/contract/tracked-work";
import { decodeTrackedWorkPage, decodeTrackedWorkSummary, type NotReportingReason } from "@cairn/contract/tracked-work-page";
import type { AttributedAgentStateMessage } from "../src/feed/types.ts";
import { TrackerDriverRegistry, type TrackerDriver } from "../src/tracked-work-drivers.ts";
import type { OutsideEntry } from "../src/tracked-work-outside-tickets.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { createTrackedWorkDispositions, loadItemEvidence } from "../src/tracked-work-read.ts";
import { parseDescriptionWait } from "../src/tracked-work-readiness.ts";
import { ReadyWaits } from "../src/tracked-work-ready-waits.ts";
import { TrackedWorkRefresher } from "../src/tracked-work-refresh.ts";
import type { OutsideEntry } from "../src/tracked-work-outside-tickets.ts";
import { refKey } from "../src/tracked-work-state.ts";
import { readyOrderOf, readyTickets } from "../src/tracked-work-page.ts";
import { ticketNaming } from "../src/tracked-work-plan-reading.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { agent, DEFAULT_NODE } from "./tracked-work-fleet-fixture.mts";
import { KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const MINUTE = 60_000;
const STALE_MS = 60 * MINUTE;
const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const at = (epoch: number) => new Date(epoch).toISOString();
const issue = (key: string): ExternalRef => ({ connectionId: "linear", externalId: `id-${key}` });
const PR: ExternalRef = { connectionId: "github", externalId: "trig-point/cairn#7" };
const failed = { outcome: "failed", failure: "source-error" } as const;

type Task = Readonly<{ task?: string; ticket: string; dependsOn?: readonly string[]; waitsFor?: string }>;
type Members = Readonly<Record<string, WorkflowCategory>>;

/** One host with its own clock. Every read is stored at the clock's time, as a poll stores it. */
function host(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-ready-waits-"));
  const path = join(directory, "tracked-work.sqlite");
  const state = { now: NOW, fleet: fleetOf() as FleetReading | Error };
  const diagnostics: string[] = [];
  const open = () => {
    const opened = TrackedWorkStore.open(path, { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
    assert.ok(opened.kind === "opened");
    return opened.store;
  };
  const start = () => new ReadyWaits({ hasTeam: (_connection, prefix) => prefix !== "GONE", store: run.store, now: () => state.now, diagnostics: (message) => diagnostics.push(String(message)),
    fleet: () => { if (state.fleet instanceof Error) throw state.fleet; return state.fleet; } });
  const run = { state, diagnostics, store: open(), waits: undefined as unknown as ReadyWaits };
  run.waits = start();
  const connections: DatabaseSync[] = [];
  const connect = () => { const connection = new DatabaseSync(path); connections.push(connection); return connection; };
  // Hooks run in the order they were added, and Windows won't delete open files, so this hook closes every connection first.
  context.after(() => { for (const connection of connections) connection.close(); run.store.close(); rmSync(directory, { recursive: true, force: true }); });
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object) => {
    const begun = run.store.beginRefresh(subject, scope, at(state.now));
    assert.ok(begun.kind === "begun");
    assert.equal(run.store.commitRefresh(begun.ticket, { readAt: at(state.now), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  const project = (name: string): ExternalRef => ({ connectionId: "linear", externalId: name });
  const membership = (name: string, members: Members, renamed: Readonly<Record<string, string>> = {}, extra: Readonly<Record<string, object>> = {}) => {
    commit(project(name), { role: "project" }, { outcome: "read", snapshot: { name, url: `${LINEAR}/cai/project/${name}` } });
    commit(project(name), { role: "membership" }, { outcome: "read", snapshot: { members: membersOf(members, renamed, extra) } });
  };
  // Linear keeps the keys a moved ticket had.
  const had = new Map<string, Set<string>>();
  const earlierKeys = (key: string, now: string) => {
    const keys = had.get(key) ?? had.set(key, new Set([key])).get(key)!;
    keys.add(now);
    const before = [...keys].filter((earlier) => earlier !== now);
    return before.length === 0 ? {} : { previousIdentifiers: before };
  };
  const membersOf = (members: Members, renamed: Readonly<Record<string, string>> = {}, extra: Readonly<Record<string, object>> = {}) => Object.entries(members).map(([key, category]) => ({
    issueRef: issue(key), presence: "present", identifier: renamed[key] ?? key, ...earlierKeys(key, renamed[key] ?? key), title: key, url: `${LINEAR}/cai/issue/${key}`, teamId: "team", workflowStateId: category, workflowStateName: category,
    category, priorityRank: null, transitions: [], blockedBy: [], descriptionWait: null, sourceChangedAt: at(NOW), completedAt: category === "completed" ? at(NOW) : null, ...extra[key] }));
  const keel = (name: string, tasks: readonly Task[]) => commit(project(name), { role: "keel", ...KEEL_SOURCE }, { outcome: "read", snapshot: { sections: [{ section: 1, title: "Build" }],
    tasks: tasks.map(({ task, ticket, dependsOn = [], ...rest }, index) => ({ task: task ?? `1.${index + 1}`, section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn, complexity: "standard", ...rest })) } });
  const links = (key: string, linked: readonly ExternalRef[] = []) => commit(issue(key), { role: "open-links" }, { outcome: "read", snapshot: { links: linked.map((prRef) => ({ prRef })) } });
  const pullRequest = (prState: "open" | "merged") => commit(PR, { role: "pr-status" }, { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state: prState, draft: false, checks: "passed", headOid: "a".repeat(40) } });
  const register = (name: string, keeled = true) => {
    const registered = run.store.register({ projectRef: project(name), words: name, tier: "now", doneCheck: { kind: "merged-prs" }, ...keeled ? { keelSource: KEEL_SOURCE } : {} });
    assert.ok(registered.kind === "registered");
    return registered.itemId;
  };
  const pass = () => { for (const item of run.store.listItems()) run.waits.evaluate(item, STALE_MS); };
  const later = (minutes: number) => { state.now += minutes * MINUTE; };
  const answer = (itemId: string) => {
    const { waits, cannotTell, switchedOff } = run.waits.answer(run.store.item(itemId)!, STALE_MS);
    return { waits: waits.map(({ issueRef, since }) => [issueRef.externalId, since]), cannotTell: cannotTell.map(({ issueRef, reason }) => [issueRef.externalId, reason]), switchedOff };
  };
  const restart = () => { run.store.close(); run.store = open(); run.waits = start(); };
  return Object.assign(run, { commit, project, membersOf, membership, keel, links, pullRequest, register, pass, later, answer, restart, connect });
}

function fleetOf(roster: readonly AttributedAgentStateMessage[] = [], silent: Readonly<Record<string, NotReportingReason>> = {}): FleetReading {
  return { roster, stamping: new Set([DEFAULT_NODE].filter((node) => !(node in silent))), notReporting: new Map(Object.entries(silent).map(([node, reason]) => [node, { machine: `${node} machine`, reason }])) };
}

/** A project whose plan has one ready ticket, CAI-1, first seen with nobody on it at NOW. */
function waiting(context: TestContext, fleet = fleetOf()) {
  const run = host(context);
  run.state.fleet = fleet;
  const itemId = run.register("board");
  run.membership("board", { "CAI-1": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }]);
  run.links("CAI-1");
  run.pass();
  assert.deepEqual(run.answer(itemId), { waits: [["id-CAI-1", at(NOW)]], cannotTell: [], switchedOff: [] });
  return Object.assign(run, { itemId });
}

const WAITS_SINCE_NOW = { waits: [["id-CAI-1", at(NOW)]], cannotTell: [], switchedOff: [] };
const LANE = agent({ id: "lane-a", ticket: "CAI-1" });
const NO_TICKET = agent({ id: "lane-b", role: "lane" });
/** A review or design lane: bound to its Cairn agent ID, started without a ticket. */
const UNTICKETED = { ...NO_TICKET, message: { ...NO_TICKET.message, cairnAgentIdStatus: "bound" } } as AttributedAgentStateMessage;

void test("a restart and new task numbers keep the time a ready ticket was first seen with nobody on it", (context) => {
  const run = waiting(context);
  run.later(10);
  run.restart();
  run.keel("board", [{ task: "4.7", ticket: "CAI-1" }]);
  run.pass();
  assert.deepEqual(run.answer(run.itemId), WAITS_SINCE_NOW);
});

void test("each confirmed reason ends a wait, and the ticket gets a new time when it is ready again", async (context) => {
  const rows: Readonly<Record<string, (run: ReturnType<typeof waiting>) => void>> = {
    started: (run) => run.membership("board", { "CAI-1": "started" }),
    finished: (run) => run.membership("board", { "CAI-1": "completed" }),
    "waits for an event": (run) => run.keel("board", [{ ticket: "CAI-1", waitsFor: "A release." }]),
    "waits for an open task": (run) => { run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" }); run.keel("board", [{ ticket: "CAI-1", dependsOn: ["1.2"] }, { ticket: "CAI-2", waitsFor: "A release." }]); },
  };
  for (const [name, change] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = waiting(inner);
    run.later(5);
    change(run);
    run.pass();
    assert.deepEqual(run.store.readyWaits(run.itemId), []);
    run.later(5);
    run.membership("board", { "CAI-1": "unstarted" });
    run.keel("board", [{ ticket: "CAI-1" }]);
    run.pass();
    assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", at(NOW + 10 * MINUTE)]]);
  });
});

void test("a ticket that moves to another team keeps its time until the plan names neither its old key nor its new one", async (context) => {
  const moved = (run: ReturnType<typeof waiting>) => run.membership("board", { "CAI-1": "unstarted" }, { "CAI-1": "WEB-4" });
  await context.test("the plan is renamed after the move", (inner) => {
    const run = waiting(inner);
    run.later(5);
    moved(run);
    run.pass();
    assert.deepEqual(run.answer(run.itemId), WAITS_SINCE_NOW, "the plan's old key is the ticket's earlier one");
    run.keel("board", [{ ticket: "WEB-4" }]);
    run.pass();
    assert.deepEqual(run.answer(run.itemId), WAITS_SINCE_NOW);
    run.membership("board", { "CAI-1": "unstarted" }, { "CAI-1": "OPS-9" });
    run.pass();
    run.keel("board", [{ ticket: "OPS-9" }]);
    run.pass();
    assert.deepEqual(run.answer(run.itemId), WAITS_SINCE_NOW);
  });
  await context.test("the plan names the new key while two tickets have it", (inner) => {
    const run = waiting(inner);
    for (const [name, key] of [["other", "CAI-1"], ["twin", "CAI-9"]] as const) {
      run.register(name, false);
      run.membership(name, { [key]: "unstarted" }, { [key]: "WEB-4" });
    }
    run.membership("board", {});
    run.keel("board", [{ ticket: "WEB-4" }]);
    run.pass();
    assert.equal(run.store.readyWaits(run.itemId)[0]?.since, at(NOW));
  });
  await context.test("the plan drops the ticket while another of its tickets is unknown", (inner) => {
    const run = waiting(inner);
    run.later(5);
    moved(run);
    run.keel("board", [{ ticket: "CAI-404" }]);
    run.pass();
    assert.deepEqual(run.answer(run.itemId).waits, [], "nobody knows what CAI-404 is, so it may be this ticket");
    run.store.saveOutsideTickets("linear", new Map([["CAI-404", { failure: null, answer: { readAt: at(run.state.now), ticket: null } }]]));
    run.pass();
    assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", at(NOW + 5 * MINUTE)]], "without a row it waits anew");
  });
  await context.test("the ticket leaves the project and the plan while another of its tickets is unknown", (inner) => {
    const run = waiting(inner);
    run.membership("board", {});
    run.keel("board", [{ ticket: "CAI-404" }]);
    run.pass();
    assert.equal(run.store.readyWaits(run.itemId).length, 1, "an unknown plan name may still be it");
    run.store.saveOutsideTickets("linear", new Map([["CAI-404", { failure: null, answer: { readAt: at(run.state.now), ticket: null } }]]));
    run.pass();
    assert.deepEqual(run.store.readyWaits(run.itemId), []);
  });
});

void test("a finished ticket's pull requests are not read", (context) => {
  const run = waiting(context);
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "completed" });
  run.keel("board", [{ ticket: "CAI-1" }, { ticket: "CAI-2" }]);
  const asked: string[] = [];
  const read = run.store.readObservation.bind(run.store);
  run.store.readObservation = (subject: ExternalRef, scope: RefreshScope) => {
    if (scope.role === "open-links") asked.push(subject.externalId);
    return read(subject, scope as never);
  };
  run.pass();
  assert.deepEqual(asked, ["id-CAI-1"]);
});

void test("a read that is missing, failed or old keeps the time, also when it is the other project that holds an earlier task", async (context) => {
  const rows: Readonly<Record<string, (run: ReturnType<typeof waiting>) => void>> = {
    "failed membership": (run) => run.commit(run.project("board"), { role: "membership" }, failed),
    "failed keel": (run) => run.commit(run.project("board"), { role: "keel", ...KEEL_SOURCE }, failed),
    "old reads": (run) => { run.later(120); run.links("CAI-1"); },
    "unknown earlier task": (run) => run.keel("board", [{ ticket: "CAI-1", dependsOn: ["1.2"] }, { ticket: "CAI-404" }]),
    "other project failed": (run) => {
      run.register("other");
      run.membership("other", { "CAI-2": "unstarted" });
      run.commit(run.project("other"), { role: "membership" }, failed);
      run.keel("board", [{ ticket: "CAI-1", dependsOn: ["1.2"] }, { ticket: "CAI-2" }]);
    },
    "other project old": (run) => {
      run.register("other");
      run.membership("other", { "CAI-2": "unstarted" });
      run.later(120);
      run.membership("board", { "CAI-1": "unstarted" });
      run.keel("board", [{ ticket: "CAI-1", dependsOn: ["1.2"] }, { ticket: "CAI-2" }]);
      run.links("CAI-1");
    },
  };
  for (const [name, change] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = waiting(inner);
    run.later(5);
    change(run);
    run.pass();
    assert.deepEqual(run.store.readyWaits(run.itemId), [{ issueRef: issue("CAI-1"), since: at(NOW), cover: null, planKey: "CAI-1" }]);
    assert.deepEqual(run.answer(run.itemId).cannotTell, [["id-CAI-1", "readiness-not-confirmed"]]);
  });
});

void test("a lane ends the wait, and a new time starts only when its machine and the pull request read both say nobody is left", (context) => {
  const run = waiting(context);
  run.state.fleet = fleetOf([LANE]);
  run.pass();
  assert.deepEqual(run.answer(run.itemId), { waits: [], cannotTell: [], switchedOff: [] });
  run.later(6);
  run.state.fleet = { ...fleetOf([], { [DEFAULT_NODE]: "offline" }), stamping: new Set(["other"]) };
  run.pass();
  assert.deepEqual(run.answer(run.itemId), { waits: [], cannotTell: [["id-CAI-1", "last-lane-machine-not-reporting"]], switchedOff: [`${DEFAULT_NODE} machine`] });
  run.state.fleet = fleetOf();
  run.commit(issue("CAI-1"), { role: "open-links" }, failed);
  run.pass();
  assert.deepEqual(run.answer(run.itemId).cannotTell, [["id-CAI-1", "pull-requests-failed"]]);
  run.links("CAI-1");
  run.pass();
  assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", at(NOW + 6 * MINUTE)]]);
  run.state.fleet = { ...fleetOf([], { [DEFAULT_NODE]: "offline" }), stamping: new Set(["other"]) };
  assert.deepEqual(run.answer(run.itemId), { waits: [["id-CAI-1", at(NOW + 6 * MINUTE)]], cannotTell: [], switchedOff: [`${DEFAULT_NODE} machine`] });
});

void test("a running lane that names no ticket gives no doubt: the wait of a ready ticket beside it starts and is reported", (context) => {
  waiting(context, fleetOf([UNTICKETED]));
  const unknown = { ...UNTICKETED, message: { ...UNTICKETED.message, ticket: { status: "unknown" as const } } };
  waiting(context, fleetOf([unknown]));
});

void test("no wait starts while the lane that last covered the ticket is still listed without its ticket", (context) => {
  const run = waiting(context);
  run.state.fleet = fleetOf([LANE]);
  run.pass();
  run.later(6);
  run.state.fleet = fleetOf([agent({ id: "lane-a", role: "lane" }), UNTICKETED]);
  run.pass();
  assert.deepEqual(run.answer(run.itemId), { waits: [], cannotTell: [["id-CAI-1", "lane-ticket-not-read"]], switchedOff: [] });
  run.state.fleet = fleetOf([UNTICKETED]);
  run.pass();
  assert.deepEqual(run.answer(run.itemId), { waits: [["id-CAI-1", at(NOW + 6 * MINUTE)]], cannotTell: [], switchedOff: [] });
});

void test("an open pull request ends the wait, and a new time starts once it is merged", (context) => {
  const run = waiting(context);
  run.links("CAI-1", [PR]);
  run.pullRequest("open");
  run.pass();
  assert.deepEqual(run.store.readyWaits(run.itemId), [{ issueRef: issue("CAI-1"), since: null, cover: { kind: "pull-request", id: PR.externalId }, planKey: "CAI-1" }]);
  run.later(5);
  run.pullRequest("merged");
  run.pass();
  assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", at(NOW + 5 * MINUTE)]]);
  run.later(60);
  const ticket = LANE.message.ticket;
  assert.equal(ticket?.status, "known");
  if (ticket?.status !== "known") assert.fail("Expected a ticket");
  run.membership("board", { [ticket.key]: "unstarted" });
  run.keel("board", [{ ticket: ticket.key }]);
  run.links(ticket.key, [PR]);
  run.pass();
  assert.deepEqual(run.answer(run.itemId).waits, [[issue(ticket.key).externalId, at(NOW + 5 * MINUTE)]]);
});

void test("each reason the lanes or the pull requests cannot be judged is named, and none of them moves the time", async (context) => {
  const lane = (reading: FleetReading | Error) => (run: ReturnType<typeof waiting>) => { run.state.fleet = reading; };
  const rows: readonly (readonly [string, string, (run: ReturnType<typeof waiting>) => void])[] = [
    ["the lanes were not read", "lanes-not-read", lane(new Error("no feed"))],
    ["no machine names its lanes' tickets", "lanes-not-read", lane(fleetOf([], { [DEFAULT_NODE]: "host-not-set-up" }))],
    ["a machine sent no list", "machine-list-not-current", lane(fleetOf([], { other: "roster-not-sent" }))],
    ["a machine sent an old list", "machine-list-not-current", lane(fleetOf([], { other: "roster-stale" }))],
    ["a lane's ticket key names two issues", "lane-ticket-not-read", (run) => {
      for (const [name, key] of [["board", "CAI-1"], ["twin", "CAI-5"]] as const) {
        if (name === "twin") run.register(name, false);
        run.membership(name, { [key]: "unstarted" }, {}, { [key]: { previousIdentifiers: ["OLD-1"] } });
      }
      run.state.fleet = fleetOf([agent({ id: "lane-a", ticket: "OLD-1" })]);
    }],
    ["the links were refused", "pull-requests-refused", (run) => run.commit(issue("CAI-1"), { role: "open-links" }, { outcome: "failed", failure: "request-budget" })],
    ["the links failed", "pull-requests-failed", (run) => run.commit(issue("CAI-1"), { role: "open-links" }, failed)],
    ["the pull request was not read", "pull-requests-not-read", (run) => run.links("CAI-1", [PR])],
    ["the links are too old", "pull-requests-too-old", (run) => run.later(41)],
    ["a machine is not connected just after the start", "host-just-started", (run) => { run.restart(); run.state.fleet = fleetOf([], { other: "offline" }); }],
  ];
  for (const [name, reason, change] of rows) await context.test(name, (inner) => {
    const run = waiting(inner);
    run.later(5);
    change(run);
    run.pass();
    const { waits, cannotTell } = run.answer(run.itemId);
    assert.deepEqual([waits, cannotTell], [[], [["id-CAI-1", reason]]]);
    assert.equal(run.store.readyWaits(run.itemId)[0]?.since, at(NOW));
  });
});

void test("a machine that is switched off is named beside the waits, and links up to 45 minutes old still count", (context) => {
  const run = waiting(context);
  run.later(35);
  run.state.fleet = fleetOf([], { other: "offline" });
  assert.deepEqual(run.answer(run.itemId), { ...WAITS_SINCE_NOW, switchedOff: ["other machine"] });
});

void test("a lane counts on a ticket that another project holds, and the longest wait comes first", (context) => {
  const run = host(context);
  run.register("other", false);
  const itemId = run.register("board");
  const poll = (tickets: readonly string[], held?: string) => {
    run.membership("other", { "CAI-9": "unstarted" });
    run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" });
    run.keel("board", tickets.map((ticket) => ({ ticket, ...ticket === held && { waitsFor: "A release." } })));
    for (const key of ["CAI-1", "CAI-2", "CAI-9"]) run.links(key);
    run.pass();
  };
  run.state.fleet = fleetOf([agent({ id: "lane-a", ticket: "CAI-9" })]);
  poll(["CAI-1", "CAI-2", "CAI-9"], "CAI-1");
  run.later(1);
  poll(["CAI-1", "CAI-2", "CAI-9"]);
  assert.deepEqual(run.answer(itemId).waits, [["id-CAI-2", at(NOW)], ["id-CAI-1", at(NOW + MINUTE)]]);
  assert.equal(run.store.readyWaits(itemId).find(({ issueRef }) => issueRef.externalId === "id-CAI-9")?.cover?.kind, "lane");
});

void test("a removed project leaves no wait, and a busy store is tried again on the next pass", (context) => {
  const run = waiting(context);
  const other = run.connect();
  run.later(5);
  run.state.fleet = fleetOf([LANE]);
  other.exec("BEGIN IMMEDIATE");
  run.pass();
  assert.equal(run.store.readyWaits(run.itemId)[0]?.since, at(NOW));
  assert.match(run.diagnostics.join(), /the store was busy/u);
  other.exec("ROLLBACK");
  run.pass();
  assert.equal(run.store.readyWaits(run.itemId)[0]?.since, null);
  assert.equal(run.store.remove(run.itemId).kind, "removed");
  assert.equal(other.prepare("SELECT count(*) AS total FROM ready_waits").get()?.total, 0);
});

void test("lists of lanes that arrive together or repeat are one pass, a short lane is not missed, and none runs after a stop", async (context) => {
  const run = waiting(context);
  let judged = 0;
  const evaluate = run.waits.evaluate.bind(run.waits);
  run.waits.evaluate = (...args) => { judged += 1; evaluate(...args); };
  const driver: TrackerDriver = { refreshIntervalMs: 15 * MINUTE, readMembership: () => Promise.reject(new Error("no read here")), readInitiative: () => Promise.reject(new Error("no read here")),
    readLinks: () => Promise.reject(new Error("no read here")) };
  const refresher = new TrackedWorkRefresher({ store: run.store, registry: new TrackerDriverRegistry(new Map([["linear", driver]])), waits: run.waits, now: () => new Date(run.state.now), schedule: () => () => {},
    policies: new Map([["linear", { derive: { refreshIntervalMs: { project: STALE_MS, membership: STALE_MS }, reviewStates: new Map() }, staleAfterMs: STALE_MS }]]) });
  const listed = async (reading: FleetReading, times = 1) => {
    run.state.fleet = reading;
    for (let call = 0; call < times; call += 1) refresher.lanesListed();
    await refresher.idle();
  };
  await listed(fleetOf([LANE]), 3);
  assert.deepEqual([judged, run.store.readyWaits(run.itemId)[0]?.since], [1, null]);
  await listed(fleetOf([LANE]));
  assert.equal(judged, 1);
  run.later(2);
  await listed(fleetOf());
  assert.deepEqual([judged, run.answer(run.itemId).waits], [2, [["id-CAI-1", at(NOW + 2 * MINUTE)]]]);
  await refresher.stop();
  await listed(fleetOf([LANE]));
  assert.equal(judged, 2);
});

const routesOf = (run: ReturnType<typeof host>) => createTrackedWorkDispositions({
  store: () => run.store, connections: [{ connectionId: "linear" }], refreshItem: () => {}, refreshInitiative: () => {}, cancelItem: () => {}, readyWaits: run.waits,
  policyFor: () => ({ derive: { refreshIntervalMs: { project: MINUTE, membership: MINUTE }, reviewStates: new Map() }, staleAfterMs: STALE_MS }),
}, { now: () => run.state.now, fleet: () => { if (run.state.fleet instanceof Error) throw run.state.fleet; return run.state.fleet; } });

function pageDetail(run: ReturnType<typeof host>, project: string) {
  const route = routesOf(run)["tracked-work.page.get"];
  assert.ok(route.kind === "handler");
  const replies: string[] = [];
  void route.handle({ requestId: "r1", request: JSON.stringify({ directors: { scope: "all" }, project }) } as never, { operatorAccess: TEST_OPERATOR_ACCESS, send: (reply: { page: string }) => replies.push(reply.page) } as never);
  const decoded = decodeTrackedWorkPage(replies[0] ?? "");
  assert.ok(decoded.ok && decoded.value.selection.kind === "project");
  return decoded.value.selection.detail;
}

/** What the page and the summary say about the one project's ready tickets, after checking that both say the same. */
function shown(run: ReturnType<typeof host>) {
  const routes = routesOf(run);
  const [page, summary] = (["tracked-work.page.get", "tracked-work.summary.get"] as const).map((type) => {
    const route = routes[type];
    assert.ok(route.kind === "handler");
    let fields: object | undefined;
    const send = (reply: { type: string; page?: string; summary?: string }) => {
      const decoded = reply.page === undefined ? decodeTrackedWorkSummary(reply.summary ?? "") : decodeTrackedWorkPage(reply.page);
      assert.ok(decoded.ok && decoded.value.selection.kind === "project", reply.type);
      const { readyTickets } = decoded.value.selection.detail;
      fields = { rail: decoded.value.rail[0]?.readyWaits, tickets: readyTickets?.map((ticket) => [ticket.identifier, ticket.task, "since" in ticket ? ticket.since : ticket.reason]) };
    };
    void route.handle({ requestId: "r1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) } as never, { operatorAccess: TEST_OPERATOR_ACCESS, send } as never);
    return fields;
  });
  assert.deepEqual(page, summary);
  return page;
}

void test("the page and the summary carry the same waits: a count with the oldest time, the tickets that cannot be judged apart, and no started ticket", (context) => {
  const run = host(context);
  run.register("board");
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted", "CAI-3": "unstarted", "CAI-4": "started" });
  run.keel("board", ["CAI-1", "CAI-2", "CAI-3", "CAI-4"].map((ticket) => ({ ticket })));
  run.links("CAI-2");
  run.pass();
  run.later(5);
  run.links("CAI-1");
  run.commit(issue("CAI-3"), { role: "open-links" }, failed);
  run.state.fleet = fleetOf([], { "node-off": "offline" });
  run.pass();
  assert.deepEqual(shown(run), {
    rail: { waiting: 2, longestSince: at(NOW), cannotTell: 1, notConnected: ["node-off machine"], judged: "yes" },
    tickets: [["CAI-2", "1.2", at(NOW)], ["CAI-1", "1.1", at(NOW + 5 * MINUTE)], ["CAI-3", "1.3", "pull-requests-failed"]],
  });
});

void test("a project without lanes shows no wait fields, and one with nothing to report names no machine", (context) => {
  const run = waiting(context);
  run.state.fleet = fleetOf([], { [DEFAULT_NODE]: "host-not-set-up" });
  assert.deepEqual(shown(run), { rail: undefined, tickets: undefined });
  run.state.fleet = new Error("feed closed");
  assert.deepEqual(shown(run), { rail: { waiting: 0, longestSince: null, cannotTell: 1, notConnected: [], judged: "yes" }, tickets: [["CAI-1", "1.1", "lanes-not-read"]] });
  run.state.fleet = fleetOf([], { "node-off": "offline" });
  run.membership("board", { "CAI-1": "started" });
  run.pass();
  assert.deepEqual(shown(run), { rail: { waiting: 0, longestSince: null, cannotTell: 0, notConnected: [], judged: "yes" }, tickets: [] });
});

void test("a project with nothing counted says whether it was judged, so an old, failed or missing read never looks like no waiting ticket", async (context) => {
  const doubt = "readiness-not-confirmed";
  const other = (run: ReturnType<typeof host>) => {
    run.register("other", false);
    run.membership("other", { "CAI-2": "unstarted" });
    run.commit(run.project("other"), { role: "membership" }, failed);
  };
  const rows: readonly (readonly [string, string, (run: ReturnType<typeof host>) => void, boolean?])[] = [
    ["current reads", "yes", () => {}],
    ["the plan was read before and failed now", doubt, (run) => run.commit(run.project("board"), { role: "keel", ...KEEL_SOURCE }, failed)],
    ["the tickets were read before and failed now", doubt, (run) => run.commit(run.project("board"), { role: "membership" }, failed)],
    ["the reads are old", doubt, (run) => run.later(120)],
    ["another project holds a ready task and its read failed", doubt, (run) => { other(run); run.keel("board", [{ ticket: "CAI-1" }, { ticket: "CAI-2" }]); }],
    ["a task's ticket was never read", doubt, (run) => run.keel("board", [{ ticket: "CAI-1" }, { ticket: "CAI-404" }])],
    ["a task without a current read waits for an event", "yes", (run) => { other(run); run.keel("board", [{ ticket: "CAI-1" }, { ticket: "CAI-2", waitsFor: "A release." }]); }],
    ["no plan", "yes", () => {}, false],
    ["no plan known, and the project's read failed", doubt, (run) => run.commit(run.project("board"), { role: "project" }, failed), false],
  ];
  for (const [name, judged, change, keeled = true] of rows) await context.test(name, (inner) => {
    const run = host(inner);
    const itemId = run.register("board", keeled);
    run.membership("board", { "CAI-1": "started" });
    if (keeled) run.keel("board", [{ ticket: "CAI-1" }]);
    change(run);
    run.pass();
    const { waits, cannotTell, judged: answered } = run.waits.answer(run.store.item(itemId)!, STALE_MS);
    assert.deepEqual([waits, cannotTell, answered], [[], [], judged]);
  });
  await context.test("a plan never read reaches the page and the summary", (inner) => {
    const run = host(inner);
    run.register("board");
    run.membership("board", { "CAI-1": "unstarted" });
    run.pass();
    assert.deepEqual(shown(run), { rail: { waiting: 0, longestSince: null, cannotTell: 0, notConnected: [], judged: doubt }, tickets: [] });
  });
  await context.test("a ready ticket whose wait is not stored yet, new or after its lane left", (inner) => {
    const run = host(inner);
    const itemId = run.register("board");
    run.membership("board", { "CAI-1": "unstarted" });
    run.keel("board", [{ ticket: "CAI-1" }]);
    run.links("CAI-1");
    const judged = () => run.waits.answer(run.store.item(itemId)!, STALE_MS).judged;
    const seen = [judged()];
    run.state.fleet = fleetOf([LANE]);
    run.pass();
    seen.push(judged());
    run.state.fleet = fleetOf();
    seen.push(judged());
    run.pass();
    assert.deepEqual([...seen, judged()], [doubt, "yes", doubt, "yes"]);
  });
});

void test("a ticket without a plan row is judged from its own read: ready, blocked, or not told", async (context) => {
  const blockedBy = [{ issueRef: issue("CAI-9"), identifier: "CAI-9", category: "started", stateName: "In Progress" }];
  const seen = (run: ReturnType<typeof host>, itemId: string) => {
    run.pass();
    const { waits, cannotTell, judged } = run.waits.answer(run.store.item(itemId)!, STALE_MS);
    return [waits.map(({ issueRef }) => issueRef.externalId), cannotTell.map(({ issueRef }) => issueRef.externalId), judged];
  };
  const members = { "CAI-1": "unstarted", "CAI-2": "unstarted", "CAI-3": "backlog" } as const;
  const extra = { "CAI-2": { blockedBy }, "CAI-3": { descriptionWait: undefined } };
  await context.test("a project without a plan", (inner) => {
    const run = host(inner);
    const itemId = run.register("board", false);
    run.membership("board", members, {}, extra);
    run.links("CAI-1");
    run.links("CAI-3");
    assert.deepEqual(seen(run, itemId), [["id-CAI-1"], [], "readiness-not-confirmed"]);
  });
  await context.test("a plan that now names it takes over its wait", (inner) => {
    const run = host(inner);
    const itemId = run.register("board", false);
    run.register("planned");
    run.membership("board", { "CAI-1": "unstarted" });
    run.membership("planned", {});
    run.keel("planned", []);
    run.links("CAI-1");
    seen(run, itemId);
    run.keel("planned", [{ ticket: "CAI-1" }]);
    run.pass();
    assert.deepEqual(run.store.readyWaits(itemId), []);
  });
  await context.test("a plan that now names it takes over its wait, also while this project's own plan cannot be read", (inner) => {
    const run = host(inner);
    const itemId = run.register("board", false);
    run.register("planned");
    run.membership("board", { "CAI-1": "unstarted" });
    run.membership("planned", {});
    run.keel("planned", []);
    run.links("CAI-1");
    seen(run, itemId);
    run.commit(run.project("board"), { role: "project" }, { outcome: "read", snapshot: { name: "board", url: `${LINEAR}/cai/project/board`, keelLinkUnreadable: true } });
    run.keel("planned", [{ ticket: "CAI-1" }]);
    run.pass();
    assert.deepEqual(run.store.readyWaits(itemId), []);
  });
  await context.test("a plan whose newest read failed still names its ticket", (inner) => {
    const run = host(inner);
    const itemId = run.register("board");
    run.membership("board", { "CAI-1": "unstarted", "CAI-4": "unstarted" });
    run.keel("board", [{ ticket: "CAI-1" }]);
    run.commit(run.project("board"), { role: "keel", ...KEEL_SOURCE }, failed);
    run.links("CAI-4");
    assert.deepEqual(seen(run, itemId), [["id-CAI-4"], [], "readiness-not-confirmed"]);
  });
  for (const [name, failure, expected] of [["a missing plan file names no ticket", "keel-not-found", [["id-CAI-1"], [], "readiness-not-confirmed"]],
    ["a plan that was never read may name any", "source-error", [[], [], "readiness-not-confirmed"]]] as const) await context.test(name, (inner) => {
    const run = host(inner);
    const itemId = run.register("board", false);
    run.register("planned");
    run.membership("board", { "CAI-1": "unstarted" });
    run.membership("planned", {});
    run.commit(run.project("planned"), { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure });
    run.links("CAI-1");
    const [waits, cannotTell] = seen(run, itemId);
    assert.deepEqual([waits, cannotTell], expected.slice(0, 2));
  });
});

void test("a blocker that another project lists without a row, also read as an outside ticket, is told from that project's read", (context) => {
  const run = host(context);
  const itemId = run.register("board", false);
  run.register("other", false);
  run.membership("board", { "CAI-1": "unstarted" }, {}, { "CAI-1": { blockedBy: [{ issueRef: issue("PER-1"), identifier: "PER-1", category: "started", stateName: "In Progress" }] } });
  run.later(1);
  run.membership("other", { "PER-1": "completed" });
  run.store.saveOutsideTickets("linear", new Map([["PER-1", { failure: { at: at(NOW), reason: "offline" }, answer: { readAt: at(NOW),
    ticket: { issueId: "id-PER-1", key: "PER-1", url: `${LINEAR}/cai/issue/PER-1`, statusName: "Todo", category: "unstarted" } } }]]));
  run.links("CAI-1");
  run.pass();
  assert.deepEqual(run.answer(itemId), { waits: [["id-CAI-1", at(run.state.now)]], cannotTell: [], switchedOff: [] });
});

void test("one pass over several projects parses a plan again only after a new read of it landed", (context) => {
  const run = host(context);
  const names = ["board", "other", "third"];
  for (const name of names) {
    run.register(name);
    run.membership(name, {});
    run.keel(name, []);
  }
  const list = run.store.listObservations.bind(run.store);
  let parsed = 0;
  run.store.listObservations = ((role, subject) => { parsed += role === "keel" ? 1 : 0; return list(role, subject); });
  const passParses = () => { parsed = 0; run.pass(); return parsed; };
  assert.deepEqual([passParses(), passParses()], [3, 0]);
  run.keel("other", []);
  assert.equal(passParses(), 1);
});

const readyIds = (run: ReturnType<typeof host>, itemId: string) => run.answer(itemId).waits.map(([id]) => id);

void test("the ticket read that started last decides, and a read without the ticket takes nothing from another project", async (context) => {
  const two = (inner: TestContext) => {
    const run = host(inner);
    const [board, other] = [run.register("board", false), run.register("other", false)];
    run.membership("board", { "CAI-1": "unstarted" });
    run.links("CAI-1");
    return Object.assign(run, { boardId: board, otherId: other });
  };
  const listed = (run: ReturnType<typeof two>) => { run.pass(); return [readyIds(run, run.boardId), readyIds(run, run.otherId)]; };
  await context.test("moved and started there", (inner) => {
    const run = two(inner);
    run.later(1);
    run.membership("other", { "CAI-1": "started" });
    assert.deepEqual(listed(run), [[], []]);
  });
  await context.test("moved and not started is counted once, where the newer read has it", (inner) => {
    const run = two(inner);
    run.later(1);
    run.membership("other", { "CAI-1": "unstarted" });
    assert.deepEqual(listed(run), [[], ["id-CAI-1"]]);
  });
  await context.test("a newer read without it says only that its project lacks it", (inner) => {
    const run = two(inner);
    run.later(1);
    run.membership("other", {});
    assert.deepEqual(listed(run), [["id-CAI-1"], []]);
  });
  await context.test("a read that began earlier and landed later is the older one", (inner) => {
    const run = two(inner);
    run.membership("other", {});
    run.later(1);
    const begun = run.store.beginRefresh(run.project("other"), { role: "membership" }, at(run.state.now));
    assert.ok(begun.kind === "begun");
    run.later(1);
    run.membership("board", { "CAI-1": "unstarted" });
    run.later(1);
    const members = run.membersOf({ "CAI-1": "started" });
    assert.equal(run.store.commitRefresh(begun.ticket, { outcome: "read", readAt: at(run.state.now), sourceChangedAt: null, snapshot: { members } } as never).kind, "accepted");
    assert.deepEqual(listed(run), [["id-CAI-1"], []]);
  });
});

void test("a project the operator gave up changes neither the page's row nor the waits, also with a newer read of the ticket", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  const given = run.register("dropped", false);
  run.membership("board", { "CAI-1": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }]);
  run.links("CAI-1");
  run.later(1);
  run.membership("dropped", { "CAI-1": "started" });
  assert.equal(run.store.updateInputs(given, run.store.item(given)!.version, { abandoned: true }).kind, "updated");
  run.pass();
  assert.deepEqual([readyIds(run, itemId), pageDetail(run, itemId).keel?.tasks.map(({ state }) => state)], [["id-CAI-1"], ["ready"]]);
});

void test("what could not be judged keeps the stored row, and what a current read shows as started ends it", async (context) => {
  const stored = (run: ReturnType<typeof host>, itemId: string) => run.store.readyWaits(itemId).map(({ planKey, since }) => [planKey, since]);
  await context.test("a failed ticket read under a row without a plan task", (inner) => {
    const run = host(inner);
    const itemId = run.register("board", false);
    run.membership("board", { "CAI-1": "unstarted" });
    run.links("CAI-1");
    run.pass();
    run.later(5);
    run.commit(run.project("board"), { role: "membership" }, failed);
    run.pass();
    assert.deepEqual(stored(run, itemId), [["cai-1", at(NOW)]]);
  });
  await context.test("another project's plan that was never read, over a planned row", (inner) => {
    const run = waiting(inner);
    run.register("planned");
    run.commit(run.project("planned"), { role: "keel", ...KEEL_SOURCE }, failed);
    run.later(5);
    run.commit(run.project("board"), { role: "membership" }, failed);
    run.pass();
    assert.deepEqual(stored(run, run.itemId), [["CAI-1", at(NOW)]]);
  });
  await context.test("Linear saying there is no such ticket ends a row nothing else judges", (inner) => {
    const run = waiting(inner);
    run.membership("board", {});
    run.keel("board", [{ ticket: "CAI-1" }]);
    run.commit(run.project("board"), { role: "membership" }, failed);
    run.store.saveOutsideTickets("linear", new Map([["CAI-1", { failure: null, answer: { readAt: at(run.state.now), ticket: null } }]]));
    run.pass();
    assert.deepEqual(stored(run, run.itemId), []);
  });
  await context.test("an own plan that was read and dropped a ticket another project lists ends its row", (inner) => {
    const run = waiting(inner);
    run.register("other", false);
    // While another plan is unread, a ticket that only left the project keeps its row.
    run.register("planned");
    run.commit(run.project("planned"), { role: "keel", ...KEEL_SOURCE }, failed);
    run.later(5);
    run.membership("board", {});
    run.membership("other", { "CAI-1": "unstarted" });
    run.keel("board", []);
    run.pass();
    assert.deepEqual(stored(run, run.itemId), []);
  });
  await context.test("started, whatever an unread plan says", (inner) => {
    const run = waiting(inner);
    run.register("planned");
    run.commit(run.project("planned"), { role: "keel", ...KEEL_SOURCE }, failed);
    run.commit(run.project("board"), { role: "keel", ...KEEL_SOURCE }, failed);
    run.membership("board", { "CAI-1": "started" });
    run.pass();
    assert.deepEqual(stored(run, run.itemId), []);
  });
});

void test("two projects that list a ticket from reads started together each judge it by their own", (context) => {
  const run = host(context);
  run.register("other", false);
  const itemId = run.register("board");
  run.membership("other", { "CAI-1": "started" });
  run.membership("board", { "CAI-1": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }]);
  run.links("CAI-1");
  run.pass();
  assert.deepEqual([readyIds(run, itemId), pageDetail(run, itemId).keel?.tasks.map(({ state }) => state)], [["id-CAI-1"], ["ready"]]);
});

void test("a plan file read before and now confirmed missing names nothing, for the waits and the page alike", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.membership("board", { "CAI-1": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1", waitsFor: "a release" }]);
  run.links("CAI-1");
  run.pass();
  assert.deepEqual(readyIds(run, itemId), []);
  run.commit(run.project("board"), { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "keel-not-found" });
  run.pass();
  assert.deepEqual(readyIds(run, itemId), ["id-CAI-1"]);
  const detail = pageDetail(run, itemId);
  assert.deepEqual([detail.keel, detail.keelNotMerged, detail.nextStep?.identifier], [null, undefined, "CAI-1"]);
});

void test("the stored order keeps a ticket that cannot be judged, and without a plan or lanes it is not judged", (context) => {
  const run = host(context);
  const itemId = run.register("board", false);
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" });
  run.links("CAI-1");
  run.pass();
  const item = run.store.item(itemId)!;
  const order = (fleet: FleetReading | undefined) => readyOrderOf(item, loadItemEvidence(run.store, item), { items: run.store.listItems().map((tracked) => ({ item: tracked, evidence: loadItemEvidence(run.store, tracked) })),
    evaluatedAt: run.state.now, policyFor: () => ({ staleAfterMs: STALE_MS }), ...fleet === undefined ? {} : { fleet } }, run.waits.answer(item, STALE_MS));
  assert.deepEqual(order(fleetOf()), [{ task: null, ticket: "CAI-1", issue: issue("CAI-1") }, { task: null, ticket: "CAI-2", issue: null }]);
  assert.equal(order({ roster: [], stamping: new Set(), notReporting: new Map() }), "not-judged");
});

void test("a ticket name is an issue by a present key, then an earlier one, then Linear's answer, and otherwise not known", (context) => {
  const run = host(context);
  run.register("board", false);
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted", "CAI-3": "unstarted" }, {},
    { "CAI-1": { previousIdentifiers: ["OLD-1", "CAI-2"] }, "CAI-3": { previousIdentifiers: ["OLD-1"] }, "CAI-2": { previousIdentifiers: ["OLD-2"] } });
  const answer = (readAt: number, category: WorkflowCategory | null, failure: OutsideEntry["failure"] = null): OutsideEntry => ({ failure, answer: { readAt: at(readAt),
    ticket: category === null ? null : { issueId: "uuid-9", key: "NEW-9", url: `${LINEAR}/cai/issue/NEW-9`, statusName: category, category } } });
  const old = NOW - 100 * STALE_MS;
  const outside = new Map([["PER-1", answer(NOW, "unstarted")], ["PER-2", answer(NOW, null)], ["PER-3", answer(NOW, "unstarted", { at: at(NOW), reason: "offline" })],
    ["PER-4", answer(old, "unstarted")], ["PER-5", answer(old, "completed")]]);
  const [item] = run.store.listItems();
  const naming = ticketNaming([{ item: item!, evidence: loadItemEvidence(run.store, item!) }], "linear", outside, { now: NOW, staleAfterMs: STALE_MS, hasTeam: (_connection, prefix) => prefix === "PER" });
  const said = (name: string) => { const found = naming.named(name); return found.kind === "issue" ? found.issueRef.externalId : found.kind; };
  assert.deepEqual(naming.namesOf(issue("CAI-2"), ["cai-20"]), ["CAI-2", "OLD-2", "CAI-20"]);
  outside.set("GONE-1", answer(NOW, null));
  assert.equal(said("GONE-1"), "not-known", "no team has the prefix, so it may be a renamed team's key");
  assert.deepEqual(["cai-1", "OLD-2", "CAI-2", "OLD-1", "PER-1", "PER-2", "PER-3", "PER-4", "PER-5", "PER-6"].map(said),
    ["id-CAI-1", "id-CAI-2", "id-CAI-2", "not-known", "uuid-9", "no-ticket", "uuid-9", "uuid-9", "uuid-9", "not-known"]);
  // A ticket's key is the newest counted read's, also when a project given up is listed after it.
  const dropped = run.register("dropped", false);
  run.later(1);
  run.membership("board", { "CAI-1": "unstarted" }, { "CAI-1": "WEB-1" });
  run.later(1);
  run.membership("dropped", { "CAI-1": "unstarted" });
  assert.equal(run.store.updateInputs(dropped, run.store.item(dropped)!.version, { abandoned: true }).kind, "updated");
  const entries = run.store.listItems().map((tracked) => ({ item: tracked, evidence: loadItemEvidence(run.store, tracked) }))
    .sort((left, right) => Number(left.item.abandonment !== null) - Number(right.item.abandonment !== null));
  assert.equal(ticketNaming(entries, "linear", new Map(), { now: run.state.now, staleAfterMs: STALE_MS, hasTeam: () => true }).memberKeyOf(issue("CAI-1")), "WEB-1");
});

void test("the answer from reads a page has loaded equals the answer from the store, also when a Linear read came between two pages", (context) => {
  const run = host(context);
  // Each keeps its own index, so neither can lend the other a fresh one.
  const fromStore = new ReadyWaits({ hasTeam: () => true, store: run.store, now: () => run.state.now, fleet: () => run.state.fleet as FleetReading });
  const itemId = run.register("board");
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }, { ticket: "CAI-2" }]);
  run.links("CAI-1");
  run.state.fleet = fleetOf([agent({ id: "lane-a", ticket: "WEB-4" })], { "node-off": "offline" });
  run.later(10);
  run.pass();
  const both = () => {
    const loaded = new Map(run.store.listItems().map((item) => [item.itemId, loadItemEvidence(run.store, item)]));
    const answer = run.waits.answer(run.store.item(itemId)!, STALE_MS, (item) => loaded.get(item.itemId)!);
    assert.deepEqual(answer, fromStore.answer(run.store.item(itemId)!, STALE_MS));
    return { waits: answer.waits.map(({ issueRef }) => issueRef.externalId), cannotTell: answer.cannotTell.map(({ issueRef }) => issueRef.externalId), switchedOff: answer.switchedOff };
  };
  assert.deepEqual(both(), { waits: ["id-CAI-1"], cannotTell: ["id-CAI-2"], switchedOff: ["node-off machine"] });
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" }, { "CAI-1": "WEB-4" });
  assert.deepEqual(both(), { waits: [], cannotTell: ["id-CAI-2"], switchedOff: ["node-off machine"] }, "the new key in Linear joins the lane to its ticket");
});

void test("a counted ticket that left the tracked projects keeps its task and the key the plan names it by", (context) => {
  const run = waiting(context);
  run.membership("board", { "CAI-2": "unstarted" });
  run.links("CAI-2");
  assert.deepEqual(shown(run), { rail: { waiting: 0, longestSince: null, cannotTell: 1, notConnected: [], judged: "readiness-not-confirmed" }, tickets: [["CAI-1", "1.1", "readiness-not-confirmed"]] });
  run.keel("board", [{ ticket: "CAI-2" }]);
  run.commit(run.project("board"), { role: "membership" }, failed);
  assert.deepEqual(shown(run), { rail: { waiting: 0, longestSince: null, cannotTell: 1, notConnected: [], judged: "readiness-not-confirmed" }, tickets: [["CAI-1", null, "readiness-not-confirmed"]] });
});

void test("handed-in reads also decide whether the project that holds a plan's ticket is up to date", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.register("other", false);
  run.membership("board", {});
  run.membership("other", { "CAI-1": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }]);
  run.links("CAI-1");
  run.pass();
  const item = run.store.item(itemId)!;
  const loaded = new Map(run.store.listItems().map((listed) => [listed.itemId, loadItemEvidence(run.store, listed)]));
  run.commit(run.project("other"), { role: "membership" }, failed);
  assert.equal(run.waits.answer(item, STALE_MS, (listed) => loaded.get(listed.itemId)!).waits.length, 1);
  assert.equal(run.waits.answer(item, STALE_MS).cannotTell.length, 1);
});

void test("a ready ticket that no tracked project holds can be the next step, and a lane on it is seen", async (context) => {
  const OUT: ExternalRef = { connectionId: "linear", externalId: "uuid-1" };
  const answered = (run: ReturnType<typeof host>, key = "PER-1", failure: { at: string; reason: string } | null = null) => run.store.saveOutsideTickets("linear", new Map([["PER-1",
    { failure, answer: { readAt: at(run.state.now), ticket: { issueId: OUT.externalId, key, url: `${LINEAR}/cai/issue/${key}`, statusName: "Todo", category: "unstarted", blockedBy: [], descriptionWait: null } } }]]));
  const outsideLinks = (run: ReturnType<typeof host>) => run.commit(OUT, { role: "open-links" }, { outcome: "read", snapshot: { links: [] } });
  /** The plan names PER-1 first, then a member that would be next if PER-1 were not. */
  const planned = (inner: TestContext, tasks: readonly Task[] = [{ ticket: "PER-1" }, { ticket: "CAI-2" }]) => {
    const run = host(inner);
    const itemId = run.register("board");
    run.membership("board", { "CAI-2": "unstarted" });
    run.keel("board", tasks);
    run.links("CAI-2");
    return Object.assign(run, { itemId });
  };
  const seen = (run: ReturnType<typeof planned>) => {
    run.pass();
    const { nextStep, noNextStep } = pageDetail(run, run.itemId);
    return nextStep === null ? noNextStep : nextStep?.identifier;
  };
  const lane = (key: string) => fleetOf([agent({ id: "lane-a", ticket: key })]);
  const notRead = { state: "not-read" };
  const rows: readonly (readonly [string, (run: ReturnType<typeof planned>) => void, unknown, (readonly Task[])?])[] = [
    ["nobody on it", (run) => { answered(run); outsideLinks(run); }, "PER-1"],
    ["a lane holds it", (run) => { answered(run); outsideLinks(run); run.state.fleet = lane("PER-1"); }, "CAI-2"],
    ["the lanes are not read", (run) => { answered(run); outsideLinks(run); run.state.fleet = new Error("feed closed"); }, { ...notRead, ticket: "PER-1", why: "lanes not read" }],
    ["the ticket was not read again", (run) => { answered(run, "PER-1", { at: at(NOW), reason: "unreachable" }); outsideLinks(run); }, "CAI-2"],
    ["its links are not read", (run) => answered(run), "CAI-2"],
    ["moved, nobody on it", (run) => { answered(run, "WEB-7"); outsideLinks(run); }, "WEB-7"],
    ["moved, a lane under its older key", (run) => { answered(run, "WEB-7"); outsideLinks(run); run.state.fleet = lane("PER-1"); }, "CAI-2"],
    ["moved, a lane under its new key", (run) => { answered(run, "WEB-7"); outsideLinks(run); run.state.fleet = lane("WEB-7"); }, "CAI-2"],
    ["the waits-for line passes over a lane's ticket", (run) => { answered(run, "WEB-7"); outsideLinks(run); run.state.fleet = lane("PER-1"); },
      { state: "nothing-ready", task: "1.2", after: [], event: "A release." }, [{ ticket: "PER-1", dependsOn: ["1.2"] }, { ticket: "CAI-2", waitsFor: "A release." }]],
  ];
  for (const [name, change, expected, tasks] of rows) await context.test(name, (inner) => {
    const run = planned(inner, tasks);
    change(run);
    assert.deepEqual(seen(run), expected);
  });
  await context.test("two plans name it, and each lists and counts it", (inner) => {
    const run = planned(inner);
    const second = run.register("second");
    run.membership("second", {});
    run.keel("second", [{ ticket: "PER-1" }]);
    answered(run);
    outsideLinks(run);
    run.pass();
    for (const itemId of [run.itemId, second]) assert.deepEqual(run.answer(itemId).waits.filter(([id]) => id === OUT.externalId), [[OUT.externalId, at(NOW)]]);
  });
});

void test("a Linear-only blocker holds a planned ticket until it closes, and reopening by issue ID holds it again", (context) => {
  const run = waiting(context);
  run.register("other", false);
  const blocker = (category: WorkflowCategory) => [{ issueRef: issue("CAI-90"), identifier: "CAI-90", category, stateName: category }];
  run.later(5);
  run.membership("board", { "CAI-1": "unstarted" }, {}, { "CAI-1": { blockedBy: blocker("started") } });
  run.pass();
  assert.deepEqual([run.answer(run.itemId).waits, run.store.readyWaits(run.itemId)], [[], []], "open Linear blocker drops the wait row");
  run.later(5);
  run.membership("other", { "CAI-90": "completed" });
  run.pass();
  assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", at(NOW + 10 * MINUTE)]], "closing the blocker starts a new wait");
  run.later(5);
  run.membership("board", { "CAI-1": "unstarted" }, {}, { "CAI-1": { blockedBy: blocker("completed") } });
  run.later(1);
  run.membership("other", { "CAI-90": "started" }, { "CAI-90": "OPS-90" });
  run.pass();
  assert.deepEqual([run.answer(run.itemId).waits, run.store.readyWaits(run.itemId)], [[], []], "reopening the same issue ID under a new key holds it again");
});

void test("a ticket whose description begins with Waits for or Trigger is not ready, while a pre-change member without the field keeps its wait row as unread", (context) => {
  const run = waiting(context);
  for (const raw of ["Waits for: the release", "**Waits for:** the release", "**Trigger:**\nWeb V1 ships", "**Waits for:**", "Waits for: not-read"]) {
    run.later(1);
    run.membership("board", { "CAI-1": "unstarted" }, {}, { "CAI-1": { descriptionWait: parseDescriptionWait(raw) } });
    run.pass();
    assert.deepEqual([run.answer(run.itemId).waits, run.answer(run.itemId).cannotTell, run.store.readyWaits(run.itemId)], [[], [], []], raw);
  }
  run.later(5);
  run.membership("board", { "CAI-1": "unstarted" });
  run.pass();
  const restartedAt = at(run.state.now);
  assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", restartedAt]]);
  run.later(5);
  run.membership("board", { "CAI-1": "unstarted" }, {}, { "CAI-1": { descriptionWait: undefined } });
  run.pass();
  assert.deepEqual(run.answer(run.itemId).cannotTell, [["id-CAI-1", "readiness-not-confirmed"]], "pre-change member without descriptionWait is unread");
  assert.equal(run.store.readyWaits(run.itemId)[0]?.since, restartedAt, "unread keeps the wait row instead of restarting the six hours");
  run.later(5);
  run.membership("board", { "CAI-1": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }]);
  run.pass();
  assert.deepEqual(run.answer(run.itemId).waits, [["id-CAI-1", restartedAt]], "fresh read resumes the original wait time");
  run.keel("board", [{ ticket: "PER-9" }]);
  run.store.saveOutsideTickets("linear", new Map([["PER-9", { failure: null, answer: { readAt: at(run.state.now), ticket: { issueId: "uuid-9", key: "PER-9", url: `${LINEAR}/cai/issue/PER-9`, statusName: "Todo", category: "unstarted" } } }]]));
  run.pass();
  assert.equal(run.waits.answer(run.store.item(run.itemId)!, STALE_MS).judged, "readiness-not-confirmed", "outside entry without blockers and descriptionWait is unread");
});

void test("an outside ticket with an open blocker is held, a failed blocker refresh keeps its last answer, and a moved ticket in the project uses its own read first", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  const movedBlocker = [{ issueRef: issue("CAI-91"), identifier: "CAI-91", category: "started" as const, stateName: "In Progress" }];
  run.membership("board", { "CAI-2": "unstarted" }, {}, { "CAI-2": { blockedBy: movedBlocker } });
  run.keel("board", [{ ticket: "PER-1" }, { ticket: "PER-2" }]);
  const outRef = (id: string): ExternalRef => ({ connectionId: "linear", externalId: id });
  run.commit(outRef("uuid-PER-1"), { role: "open-links" }, { outcome: "read", snapshot: { links: [] } });
  run.links("CAI-2");
  const saveOutside = (entries: ReadonlyArray<readonly [string, OutsideEntry]>) => run.store.saveOutsideTickets("linear", new Map(entries));
  const per2Entry = (readAt: string): OutsideEntry => ({ failure: null, answer: { readAt, ticket: { issueId: "id-CAI-2", key: "CAI-2", url: `${LINEAR}/cai/issue/CAI-2`, statusName: "Todo", category: "unstarted", blockedBy: [], descriptionWait: null } } });
  saveOutside([
    ["PER-1", { failure: null, answer: { readAt: at(NOW), ticket: { issueId: "uuid-PER-1", key: "PER-1", url: `${LINEAR}/cai/issue/PER-1`, statusName: "Todo", category: "unstarted", blockedBy: [{ issueId: "id-CAI-90", identifier: "CAI-90", category: "started" }], descriptionWait: null } } }],
    ["PER-2", per2Entry(at(NOW))],
  ]);
  run.pass();
  assert.deepEqual(run.answer(itemId).waits, [], "outside open blocker holds PER-1 and ownByRef holds moved PER-2");
  run.later(5);
  saveOutside([
    ["PER-1", { failure: null, answer: { readAt: at(run.state.now), ticket: { issueId: "uuid-PER-1", key: "PER-1", url: `${LINEAR}/cai/issue/PER-1`, statusName: "Todo", category: "unstarted", blockedBy: [{ issueId: "id-CAI-90", identifier: "CAI-90", category: "completed" }], descriptionWait: null } } }],
    ["PER-2", per2Entry(at(run.state.now))],
  ]);
  run.pass();
  assert.deepEqual(run.answer(itemId).waits, [["uuid-PER-1", at(run.state.now)]], "closing PER-1's blocker starts its wait while moved PER-2 stays held by ownByRef");
  run.later(5);
  saveOutside([
    ["PER-1", { failure: null, answer: { readAt: at(NOW + 5 * MINUTE), ticket: { issueId: "uuid-PER-1", key: "PER-1", url: `${LINEAR}/cai/issue/PER-1`, statusName: "Todo", category: "unstarted", blockedBy: [{ issueId: "id-CAI-90", identifier: "CAI-90", category: "completed" }], descriptionWait: null } } }],
    ["CAI-90", { failure: { at: at(run.state.now + MINUTE), reason: "linear-502" }, answer: { readAt: at(run.state.now), ticket: { issueId: "id-CAI-90", key: "OPS-90", url: `${LINEAR}/cai/issue/OPS-90`, statusName: "In Progress", category: "started", blockedBy: [], descriptionWait: null } } }],
    ["PER-2", per2Entry(at(run.state.now))],
  ]);
  run.pass();
  assert.deepEqual(run.answer(itemId).waits, [], "a blocker's last reopened answer still holds PER-1 after a later failed refresh");
});

void test("a blocker on a ticket another project holds blocks readiness, an unknown plan task is not read, and unrelated projects are not re-read per check", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.register("other", false);
  run.register("third", false);
  const blocker = [{ issueRef: issue("CAI-90"), identifier: "CAI-90", category: "started" as const, stateName: "In Progress" }];
  run.membership("board", {});
  run.membership("other", { "CAI-1": "unstarted" }, {}, { "CAI-1": { blockedBy: blocker } });
  run.membership("third", { "CAI-3": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }]);
  run.links("CAI-1");
  run.pass();
  assert.deepEqual(run.answer(itemId).waits, [], "open blocker on another project's ticket holds readiness");
  let thirdReads = 0;
  const origRead = run.store.readObservation.bind(run.store);
  const thirdRef = run.project("third").externalId;
  run.store.readObservation = (subject, scope) => { if (subject.externalId === thirdRef) thirdReads++; return origRead(subject, scope); };
  run.waits.evaluate(run.store.item(itemId)!, STALE_MS);
  assert.equal(thirdReads, 0, "unrelated project membership is not re-read from store on each check");
  run.store.readObservation = origRead;
  run.later(5);
  run.membership("other", { "CAI-1": "unstarted" }, {}, { "CAI-1": { blockedBy: [{ ...blocker[0]!, category: "completed" }] } });
  run.pass();
  assert.deepEqual(run.answer(itemId).waits, [["id-CAI-1", at(run.state.now)]], "closing the blocker on another project's ticket makes it ready");
  run.later(5);
  run.membership("other", { "CAI-1": "unstarted" }, { "CAI-1": "PER-7" });
  run.membership("third", { "CAI-3": "unstarted" }, { "CAI-3": "PER-7" });
  run.keel("board", [{ ticket: "PER-7" }]);
  run.store.saveOutsideTickets("linear", new Map([["PER-7", { failure: null, answer: { readAt: at(run.state.now), ticket: { issueId: "uuid-PER-7", key: "PER-7", url: `${LINEAR}/cai/issue/PER-7`, statusName: "Todo", category: "unstarted", blockedBy: [], descriptionWait: null } } }]]));
  run.pass();
  assert.deepEqual([run.answer(itemId).waits, run.waits.answer(run.store.item(itemId)!, STALE_MS).judged], [[], "readiness-not-confirmed"], "ambiguous task whose plan state is unknown is not read");
});

void test("a skipped holder stays current for another project's ready wait", (context) => {
  const run = host(context);
  const asker = run.register("asker");
  const holder = run.register("holder", false);
  run.membership("holder", { "FAKE-19": "unstarted" });
  run.later(70);
  run.membership("asker", {});
  run.keel("asker", [{ ticket: "FAKE-19" }]);
  run.links("FAKE-19");
  const waits = new ReadyWaits({ store: run.store, fleet: () => fleetOf(), hasTeam: () => true, now: () => run.state.now,
    staleAfterFor: (item) => item.itemId === holder ? 2 * STALE_MS : STALE_MS });
  waits.evaluate(run.store.item(asker)!, STALE_MS);
  assert.deepEqual(waits.answer(run.store.item(asker)!, STALE_MS).waits.map(({ issueRef }) => issueRef.externalId), ["id-FAKE-19"]);
});

/** Linear's answer to a plan key that no tracked ticket has: the issue behind it, or none. */
const linearAnswers = (run: ReturnType<typeof host>, name: string, key: string | null) => run.store.saveOutsideTickets("linear", new Map([[name, { failure: null,
  answer: { readAt: at(run.state.now), ticket: key === null ? null : { issueId: `id-${key}`, key, url: `${LINEAR}/cai/issue/${key}`, statusName: "Todo", category: "unstarted" as const, blockedBy: [], descriptionWait: null } } }]]));

void test("a skipped project does not extend an outside ticket's freshness", (context) => {
  const run = host(context), itemId = run.register("board");
  linearAnswers(run, "FAKE-19", "FAKE-19");
  run.later(100);
  run.membership("board", {});
  run.keel("board", [{ ticket: "FAKE-19" }]);
  const waits = new ReadyWaits({ store: run.store, fleet: () => fleetOf(), hasTeam: () => true, now: () => run.state.now, staleAfterFor: (_item, scope) => scope === "connection" ? STALE_MS : 2 * STALE_MS });
  waits.evaluate(run.store.item(itemId)!, 2 * STALE_MS);
  assert.equal(waits.answer(run.store.item(itemId)!, 2 * STALE_MS).judged, "readiness-not-confirmed");
});

void test("a plan key of a renamed team leaves tickets without a row in doubt until Linear names the ticket, which then is held", async (context) => {
  for (const [name, prefix] of [["not asked yet", "OLD"], ["not found under a prefix no team has", "GONE"]] as const) await context.test(name, (inner) => {
    const run = host(inner);
    const itemId = run.register("board");
    run.membership("board", { "CAI-1": "unstarted" });
    run.keel("board", [{ ticket: `${prefix}-1`, waitsFor: "A release." }]);
    run.links("CAI-1");
    if (prefix === "GONE") linearAnswers(run, "GONE-1", null);
    run.pass();
    assert.deepEqual([run.answer(itemId).waits, run.waits.answer(run.store.item(itemId)!, STALE_MS).judged], [[], "readiness-not-confirmed"]);
    linearAnswers(run, `${prefix}-1`, "CAI-1");
    run.pass();
    assert.deepEqual([run.answer(itemId).waits, run.answer(itemId).cannotTell], [[], []], "the plan holds it");
  });
});

/** Linear's answers, each under the name asked, for one issue: `minutes` after NOW its read began. */
const answersFor = (run: ReturnType<typeof host>, issueId: string, entries: Readonly<Record<string, readonly [key: string, category: WorkflowCategory, minutes: number]>>) =>
  run.store.saveOutsideTickets("linear", new Map(Object.entries(entries).map(([asked, [key, category, minutes]]) => [asked, { failure: null,
    answer: { readAt: at(NOW + minutes * MINUTE), ticket: { issueId, key, url: `${LINEAR}/cai/issue/${key}`, statusName: category, category, blockedBy: [], descriptionWait: null } } }])));
const railStatus = (run: ReturnType<typeof host>, project: string) => {
  const route = routesOf(run)["tracked-work.page.get"];
  assert.ok(route.kind === "handler");
  const replies: string[] = [];
  void route.handle({ requestId: "r1", request: JSON.stringify({ directors: { scope: "all" }, project }) } as never, { operatorAccess: TEST_OPERATOR_ACCESS, send: (reply: { page: string }) => replies.push(reply.page) } as never);
  const decoded = decodeTrackedWorkPage(replies[0] ?? "");
  return decoded.ok ? decoded.value.rail.find(({ itemId }) => itemId === project)?.status : assert.fail();
};
const orderOf = (run: ReturnType<typeof host>, itemId: string) => {
  const evidenceOf = (item: TrackedItem) => loadItemEvidence(run.store, item);
  const item = run.store.item(itemId)!;
  return readyOrderOf(item, evidenceOf(item), { items: run.store.listItems().map((tracked) => ({ item: tracked, evidence: evidenceOf(tracked) })), evaluatedAt: run.state.now, fleet: undefined,
    policyFor: () => ({ derive: { refreshIntervalMs: { project: MINUTE, membership: MINUTE }, reviewStates: new Map() }, staleAfterMs: STALE_MS }),
    outsideTickets: (connectionId) => run.store.outsideTickets(connectionId) }, { waits: [], cannotTell: [], switchedOff: [], judged: "yes" });
};

void test("two tasks that name one ticket judge neither, and nothing after them is ready", async (context) => {
  const held: Task = { task: "1.1", ticket: "OLD-1", waitsFor: "A release." };
  const free: Task = { task: "1.2", ticket: "CAI-1" };
  const after: Task = { task: "1.3", ticket: "CAI-2", dependsOn: ["1.2"] };
  for (const [name, tasks] of [["the holding task first", [held, free, after]], ["the holding task last", [free, held, after]]] as const) await context.test(name, (inner) => {
    const run = host(inner);
    const itemId = run.register("board");
    // A started ticket makes the project one that has begun, so its status says what holds it; this one has its own blocker.
    run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted", "CAI-9": "started" }, {}, { "CAI-1": { previousIdentifiers: ["OLD-1"] },
      "CAI-9": { blockedBy: [{ issueRef: issue("CAI-404"), identifier: "CAI-404", category: "unstarted", stateName: "Todo" }] } });
    run.keel("board", tasks);
    run.links("CAI-1");
    run.links("CAI-2");
    run.links("CAI-9");
    run.pass();
    const detail = pageDetail(run, itemId);
    // As for any task that cannot be read, no order is stored.
    assert.deepEqual([run.answer(itemId).waits, run.answer(itemId).cannotTell, detail.nextStep, orderOf(run, itemId)], [[], [], null, "not-judged"]);
    assert.deepEqual(detail.keel?.tasks.map(({ task, state, notRead }) => [task, state, notRead]).sort(), [["1.1", "not-read", "named-twice"], ["1.2", "not-read", "named-twice"], ["1.3", "waiting", undefined]]);
    assert.deepEqual([detail.keelNotes.notInKeel, railStatus(run, itemId)], [[issue("CAI-9")], { word: "blocked", reason: "Waits for CAI-404" }]);
  });
});

void test("a name answered once keeps its ticket through a failed try, which readies nothing and frees no hold", async (context) => {
  const failure = { at: at(NOW), reason: "offline" };
  const entry = (failed: boolean, category: WorkflowCategory): OutsideEntry => ({ failure: failed ? failure : null,
    answer: { readAt: at(NOW), ticket: { issueId: "uuid-9", key: "NEW-1", url: `${LINEAR}/cai/issue/NEW-1`, statusName: category, category, blockedBy: [], descriptionWait: null } } });
  const planned = (inner: TestContext, tasks: readonly Task[], entries: ReadonlyArray<readonly [string, OutsideEntry]>) => {
    const run = host(inner);
    const itemId = run.register("board");
    run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" });
    run.links("CAI-1");
    run.links("CAI-2");
    run.keel("board", tasks);
    run.store.saveOutsideTickets("linear", new Map(entries));
    run.pass();
    return { waits: readyIds(run, itemId), states: pageDetail(run, itemId).keel?.tasks.map(({ state }) => state) };
  };
  await context.test("two names of one ticket stay doubled when one of them fails", (inner) => {
    assert.deepEqual(planned(inner, [{ ticket: "OLD-1" }, { ticket: "NEW-1" }], [["OLD-1", entry(true, "unstarted")], ["NEW-1", entry(false, "unstarted")]]).states, ["not-read", "not-read"]);
  });
  await context.test("what comes after an open ticket whose try failed is not ready", (inner) => {
    assert.deepEqual(planned(inner, [{ ticket: "OLD-1" }, { ticket: "CAI-2", dependsOn: ["1.1"] }], [["OLD-1", entry(true, "unstarted")]]).waits, ["id-CAI-1"]);
  });
  await context.test("a finished ticket stays done", (inner) => {
    assert.deepEqual(planned(inner, [{ ticket: "OLD-1" }, { ticket: "CAI-2", dependsOn: ["1.1"] }], [["OLD-1", entry(true, "completed")]]).states?.[0], "done");
  });
  await context.test("it puts no other ticket in doubt", (inner) => {
    assert.deepEqual(planned(inner, [{ ticket: "OLD-1" }], [["OLD-1", entry(true, "unstarted")]]).waits, ["id-CAI-1", "id-CAI-2"]);
  });
});

void test("a hold under the key the ticket has now, which Linear was not asked for, still counts", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.membership("board", {});
  run.keel("board", [{ ticket: "OLD-1" }, { ticket: "NEW-1", waitsFor: "A release." }]);
  answersFor(run, "uuid-9", { "OLD-1": ["NEW-1", "unstarted", 0] });
  run.pass();
  assert.deepEqual([pageDetail(run, itemId).nextStep, orderOf(run, itemId), run.answer(itemId).waits], [null, "not-judged", []]);
  assert.deepEqual(pageDetail(run, itemId).keel?.tasks.map(({ state }) => state), ["not-read", "not-read"]);
});

void test("an older answer that there is no such ticket under an issue's new key yields to the answer that gave it that key", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.membership("board", {});
  run.keel("board", [{ ticket: "OLD-1" }, { ticket: "NEW-1", waitsFor: "A release." }]);
  run.store.saveOutsideTickets("linear", new Map<string, OutsideEntry>([
    ["NEW-1", { failure: null, answer: { readAt: at(NOW - 60_000), ticket: null } }],
    ["OLD-1", { failure: null, answer: { readAt: at(NOW), ticket: { issueId: "uuid-9", key: "NEW-1", url: `${LINEAR}/cai/issue/NEW-1`, statusName: "unstarted", category: "unstarted", blockedBy: [], descriptionWait: null } } }],
  ]));
  run.pass();
  assert.deepEqual(pageDetail(run, itemId).keel?.tasks.map(({ state }) => state), ["not-read", "not-read"]);
});

void test("a ticket another plan names under its new key, reopened since, blocks what comes after it", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.register("other");
  run.membership("board", { "CAI-2": "unstarted" });
  run.membership("other", {});
  run.links("CAI-2");
  run.keel("board", [{ ticket: "OLD-1" }, { ticket: "CAI-2", dependsOn: ["1.1"] }]);
  run.keel("other", [{ ticket: "NEW-7" }]);
  answersFor(run, "uuid-9", { "NEW-7": ["NEW-7", "unstarted", 1], "OLD-1": ["NEW-7", "completed", 0] });
  run.later(2);
  run.pass();
  assert.deepEqual([run.answer(itemId).waits, pageDetail(run, itemId).nextStep?.identifier === "CAI-2"], [[], false]);
});

void test("a plan's old key stands for the project's own ticket on the page and in the waits", async (context) => {
  for (const [name, renamed] of [["renamed in the project's own read", true], ["renamed only in another project's newer read", false]] as const) await context.test(name, (inner) => {
    const run = waiting(inner);
    run.later(5);
    if (renamed) run.membership("board", { "CAI-1": "unstarted" }, { "CAI-1": "WEB-4" });
    else {
      run.register("other", false);
      run.membership("other", { "CAI-1": "unstarted" }, { "CAI-1": "WEB-4" });
    }
    run.pass();
    const { keel, taskMapping, keelNotes } = pageDetail(run, run.itemId);
    assert.deepEqual(keelNotes.notInKeel, [], "the plan notes find it too");
    assert.deepEqual([keel?.tasks.map(({ ticket, state }) => [ticket?.where, state]), taskMapping.length, run.answer(run.itemId)], [[["here", "ready"]], 1, WAITS_SINCE_NOW]);
  });
});

void test("a neighbour's plan that writes a ticket's old key keeps it out of this project's outside-the-plan list", (context) => {
  const run = waiting(context);
  run.register("other");
  run.membership("other", {});
  run.keel("other", [{ ticket: "CAI-2" }]);
  run.later(5);
  run.membership("board", { "CAI-1": "unstarted", "CAI-2": "unstarted" }, { "CAI-2": "WEB-4" });
  assert.deepEqual(pageDetail(run, run.itemId).keelNotes.notInKeel, []);
});

void test("a third project's plan finds a ticket that two projects list under different keys", async (context) => {
  for (const [name, order, givenUp] of [["the old list first", ["older", "newer"], false], ["the new list first", ["newer", "older"], false], ["the old list given up", ["newer", "older"], true]] as const) await context.test(name, (inner) => {
    const run = host(inner);
    const ids = new Map(order.map((project) => [project, run.register(project, false)]));
    const itemId = run.register("board");
    run.membership("older", { "CAI-2": "unstarted" });
    run.later(1);
    run.membership("newer", { "CAI-2": "started" }, { "CAI-2": "WEB-2" });
    if (givenUp) assert.equal(run.store.updateInputs(ids.get("older")!, run.store.item(ids.get("older")!)!.version, { abandoned: true }).kind, "updated");
    run.membership("board", {});
    run.keel("board", [{ ticket: "CAI-2" }]);
    assert.deepEqual(pageDetail(run, itemId).keel?.tasks.map(({ state }) => state), ["in-flight"]);
  });
});

void test("a ticket finished only in the newer of two other lists frees the task that waits for it", (context) => {
  const run = host(context);
  run.register("older", false);
  run.register("newer", false);
  run.register("board");
  run.membership("older", { "CAI-1": "unstarted" });
  run.later(1);
  run.membership("newer", { "CAI-1": "completed" });
  run.membership("board", { "CAI-2": "unstarted" });
  run.keel("board", [{ ticket: "CAI-1" }, { ticket: "CAI-2", dependsOn: ["1.1"] }]);
  const items = run.store.listItems().map((item) => ({ item, evidence: loadItemEvidence(run.store, item) }));
  assert.deepEqual([...readyTickets(items)], [refKey(issue("CAI-2"))]);
});

void test("a lane that began under a ticket's old key counts on it without a row", (context) => {
  const run = host(context);
  const itemId = run.register("board");
  run.membership("board", { "CAI-1": "unstarted" }, {}, { "CAI-1": { previousIdentifiers: ["OLD-1"] } });
  run.keel("board", []);
  run.links("CAI-1");
  run.state.fleet = fleetOf([agent({ id: "lane-a", ticket: "OLD-1" })]);
  run.pass();
  assert.deepEqual([run.answer(itemId).waits, run.answer(itemId).cannotTell], [[], []]);
});
