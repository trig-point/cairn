import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope, SourceSnapshot, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { NotReportingMachine } from "@cairn/contract/tracked-work-page";
import type { NoticeReceipts, NoticeTarget } from "../src/router/report-prompts.ts";
import type { TrackerDriver } from "../src/tracked-work-drivers.ts";
import { TrackerDriverRegistry } from "../src/tracked-work-drivers.ts";
import { KEEL_NOTICE_STARTUP_GRACE_MS, KeelNotices, noticeText } from "../src/tracked-work-keel-notices.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { buildTrackedWorkPage, outsideKeel, type ConnectionPolicy } from "../src/tracked-work-page.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { SWEEP_TICKS_PER_INTERVAL } from "../src/tracked-work-limits.ts";
import { TrackedWorkRefresher } from "../src/tracked-work-refresh.ts";
import { TrackedWorkStore, type TrackedWorkStoreOptions } from "../src/tracked-work-store.ts";
import { agent, restoredAgent } from "./tracked-work-fleet-fixture.mts";
import { KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const MINUTE = 60_000;
/** Past the startup grace, so a recipient may be chosen. */
const READY = NOW + KEEL_NOTICE_STARTUP_GRACE_MS;
const INTERVAL = 15 * MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (epoch: number) => new Date(epoch).toISOString();
const POLICY: ConnectionPolicy = { derive: { refreshIntervalMs: { project: INTERVAL, membership: INTERVAL }, reviewStates: new Map() }, staleAfterMs: 60 * MINUTE };
/** Durable flushes are not under test here, so macOS skips its full flush. */
const FAST = { platform: process.platform === "darwin" ? "linux" as const : process.platform };

type SourceMember = Extract<SourceSnapshot<"membership">["members"][number], { presence: "present" }>;
const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const issue = (key: string): ExternalRef => ({ connectionId: "linear", externalId: `id-${key}` });

function member(key: string, category: WorkflowCategory = "unstarted", title = `Ticket ${key}`): SourceMember {
  return {
    issueRef: issue(key), presence: "present", identifier: key, title, url: `${LINEAR}/cai/issue/${key}`, teamId: "team",
    workflowStateId: category, workflowStateName: category, category, priorityRank: null, transitions: [], blockedBy: [],
    sourceChangedAt: at(NOW - MINUTE), completedAt: category === "completed" ? at(NOW - MINUTE) : null,
  };
}

const storesOn = new Map<string, TrackedWorkStore[]>();

/** A fresh store path. Its one cleanup hook closes every store opened on it before removing the directory, since Windows cannot delete an open SQLite file. */
function scratch(context: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-keel-notices-"));
  const path = join(directory, "tracked-work.sqlite");
  context.after(() => {
    for (const store of storesOn.get(path) ?? []) {
      try { store.close(); } catch { /* closed by the test */ }
    }
    storesOn.delete(path);
    rmSync(directory, { recursive: true, force: true });
  });
  return path;
}

function openStore(path: string, options: TrackedWorkStoreOptions = {}): TrackedWorkStore {
  const opened = TrackedWorkStore.open(path, { ...FAST, ...options });
  assert.ok(opened.kind === "opened");
  storesOn.set(path, [...storesOn.get(path) ?? [], opened.store]);
  return opened.store;
}

function storeFor(context: TestContext): TrackedWorkStore {
  return openStore(scratch(context));
}

function register(store: TrackedWorkStore, projectId = "project-1", keeled = true): string {
  const registered = store.register({ projectRef: { connectionId: "linear", externalId: projectId }, words: "Ship the board", tier: "now", doneCheck: { kind: "merged-prs" },
    ...keeled ? { keelSource: KEEL_SOURCE } : {} });
  assert.ok(registered.kind === "registered");
  return registered.itemId;
}

function commit(store: TrackedWorkStore, subject: ExternalRef, scope: RefreshScope, result: object, readAt: number): void {
  const begun = store.beginRefresh(subject, scope, at(readAt));
  assert.ok(begun.kind === "begun");
  assert.equal(store.commitRefresh(begun.ticket, { readAt: at(readAt), sourceChangedAt: null, ...result } as never).kind, "accepted");
}

type Reads = Readonly<{
  members: readonly SourceMember[];
  /** The keel's task tickets, or a failed keel read after them. */
  keel?: readonly string[];
  keelFails?: boolean;
  membershipFails?: boolean;
  readAt?: number;
  keelAt?: number;
  keelLinkUnreadable?: true;
}>;

/** One project read, one membership read and one keel read, as a poll stores them. */
function observe(store: TrackedWorkStore, projectId: string, reads: Reads): void {
  const projectRef = { connectionId: "linear", externalId: projectId };
  const readAt = reads.readAt ?? NOW;
  commit(store, projectRef, { role: "project" }, { outcome: "read", snapshot: { name: `Board ${projectId}`, url: `${LINEAR}/cai/project/${projectId}`,
    ...reads.keelLinkUnreadable === undefined ? {} : { keelLinkUnreadable: true } } }, readAt);
  commit(store, projectRef, { role: "membership" }, { outcome: "read", snapshot: { members: reads.members } }, readAt);
  if (reads.membershipFails === true) commit(store, projectRef, { role: "membership" }, { outcome: "failed", failure: "source-error" }, readAt + 1);
  const keelAt = reads.keelAt ?? readAt;
  if (reads.keel !== undefined) {
    const tasks = reads.keel.map((ticket, index) => ({
      task: `1.${index + 1}`, section: 1, title: `Task ${index + 1}`, text: `Task ${index + 1}`, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard",
    }));
    commit(store, projectRef, { role: "keel", ...KEEL_SOURCE }, { outcome: "read", snapshot: { sections: [{ section: 1, title: "Build" }], tasks } }, keelAt);
  }
  if (reads.keelFails === true) commit(store, projectRef, { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "source-error" }, keelAt + 1);
}

const withOccurrence = (row: ReturnType<typeof agent>, occurrenceId: string) => ({ ...row, message: { ...row.message, occurrenceId } }) as ReturnType<typeof agent>;
const BOSS = withOccurrence(agent({ id: "boss", role: "orchestrator" }), "occ-boss");
const BUILDER = withOccurrence(agent({ id: "builder", ticket: "CAI-1", parent: "boss" }), "occ-builder");
const BOSS_TARGET: NoticeTarget = { nodeId: "m5", sessionId: "s", occurrenceId: "occ-boss" };
const DIRECTOR: NoticeTarget = { nodeId: "host", sessionId: "director", occurrenceId: "occ-director" };

type Sent = Readonly<{ target: NoticeTarget; text: string; receipts: NoticeReceipts }>;

/** A project of a directed crew with nothing to announce; its plan repository makes unnamed projects there directed. */
function directedSibling(store: TrackedWorkStore, projectId = "directed"): string {
  const itemId = register(store, projectId);
  assert.equal(store.setOrchestratorName(itemId, "providers-orch").kind, "saved");
  return itemId;
}

/** A notifier over the store, its sends and reads counted; `fleet` and `clock` may change between passes. */
function harness(store: TrackedWorkStore, initial: Partial<FleetReading> = {}, writesAtOnce = false, crews: readonly string[] | null = ["providers-orch"]) {
  const sent: Sent[] = [];
  const counts = { fleet: 0, director: 0 };
  const diagnostics: unknown[] = [];
  const state = { clock: NOW, fleet: { roster: [BOSS, BUILDER], stamping: new Set(["m5"]), notReporting: new Map<string, NotReportingMachine>(), ...initial } as FleetReading, policy: POLICY };
  const notices = new KeelNotices({
    store,
    reports: { submitNotice: (target, text, receipts) => {
      sent.push({ target, text, receipts: receipts! });
      if (writesAtOnce) { receipts!.written(); receipts!.settled("written"); }
    } },
    fleet: () => { counts.fleet += 1; return state.fleet; },
    director: { crews: crews ?? undefined, pane: () => { counts.director += 1; return DIRECTOR; } },
    now: () => state.clock,
    diagnostics: (message) => diagnostics.push(message),
  });
  /** One round over all projects, as the sweep runs it. */
  const round = (evaluatedAt: number) => {
    state.clock = evaluatedAt;
    const pass = notices.pass();
    for (const item of store.listItems()) notices.evaluate({ item, evidence: loadItemEvidence(store, item), evaluatedAt, policy: state.policy, refreshIntervalMs: INTERVAL }, pass);
  };
  /** A round in which every ticket now outside the plan has already waited its six hours. */
  const evaluate = (evaluatedAt = READY) => { round(evaluatedAt - 6 * HOUR); round(evaluatedAt); };
  const deliver = (index = sent.length - 1) => { sent[index]!.receipts.written(); sent[index]!.receipts.settled("written"); };
  return { notices, sent, counts, diagnostics, state, round, evaluate, deliver };
}

/** The tickets the store counts as told to anyone. */
const recorded = (store: TrackedWorkStore, itemId: string) => store.keelNotices(itemId).filter((row) => row.toldTimes > 0 || row.directorToldAt !== null).map(({ issueId }) => issueId);
const told = (store: TrackedWorkStore, itemId: string, key: string) =>
  store.saveKeelNotices(itemId, [{ issueId: issue(key).externalId, outsideSince: at(NOW), crew: "boss", toldTimes: 1, directorToldAt: null, lastNoticeAt: at(NOW) }]).kind;
const ticketsIn = (text: string) => [...text.matchAll(/\b([A-Z][A-Z0-9]*-\d+) "/gu)].map((match) => match[1]);

/** CAI-1 is keeled and claimed; CAI-2 and CAI-3 are open outside the keel; CAI-4 is closed and CAI-5 in triage. */
const BOARD: Reads = { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3", "backlog"), member("CAI-4", "completed"), member("CAI-5", "triage")], keel: ["CAI-1"] };

void test("CAI-6167: a keeled project's new outside tickets go to its orchestrator in one notice, and the next pass sends nothing", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const run = harness(store);
  run.evaluate();
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.sent[0]!.target, BOSS_TARGET);
  assert.equal(run.sent[0]!.text, "Automated notice: 2 open tickets in Board project-1 are outside its keel: CAI-2 \"Ticket CAI-2\", CAI-3 \"Ticket CAI-3\". "
    + "Keel: trig-point/cairn openspec/changes/tracked-work-items/tasks.md on the default branch.");
  assert.equal(run.counts.director, 0);
  run.deliver();
  assert.deepEqual(recorded(store, itemId), ["id-CAI-2", "id-CAI-3"]);
  run.evaluate(READY + MINUTE);
  assert.equal(run.sent.length, 1);
});

void test("CAI-6167: a second pass while the notice is still queued sends nothing", (context) => {
  const store = storeFor(context);
  register(store);
  observe(store, "project-1", BOARD);
  const run = harness(store);
  run.evaluate();
  run.evaluate(READY + MINUTE);
  assert.equal(run.sent.length, 1);
});

void test("CAI-6167: the director gets the notice only when a current roster shows no orchestrator for the project", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  directedSibling(store);
  const run = harness(store, { roster: [withOccurrence(agent({ id: "loner", ticket: "CAI-1" }), "occ-loner")] });
  run.evaluate();
  assert.deepEqual(run.sent.map(({ target }) => target), [DIRECTOR]);
  run.deliver();
  assert.deepEqual(recorded(store, itemId), ["id-CAI-2", "id-CAI-3"]);
});

void test("CAI-6167: a roster that is not current, no current roster, an orchestrator with no live session and the startup grace all wait without a director", async (context) => {
  const cases: readonly Readonly<{ name: string; fleet: Partial<FleetReading>; evaluatedAt?: number }>[] = [
    { name: "a connected machine's roster is stale", fleet: { notReporting: new Map([["m1", { machine: "m1", reason: "roster-stale" }]]) } },
    { name: "a connected machine has sent no roster", fleet: { roster: [], notReporting: new Map([["m1", { machine: "m1", reason: "roster-not-sent" }]]) } },
    { name: "no machine reports lanes", fleet: { roster: [], stamping: new Set() } },
    { name: "the orchestrator has no live session", fleet: { roster: [{ ...BOSS, message: { ...BOSS.message, sessionId: null } }, BUILDER] } },
    { name: "the sidecar started moments ago", fleet: {}, evaluatedAt: NOW + MINUTE },
  ];
  for (const row of cases) {
    await context.test(row.name, (inner) => {
      const store = storeFor(inner);
      const itemId = register(store);
      observe(store, "project-1", BOARD);
      // Without a directed project no row could reach the director, whatever the guard does.
      directedSibling(store);
      const run = harness(store, row.fleet);
      run.evaluate(row.evaluatedAt);
      assert.deepEqual([run.sent.length, run.counts.director, recorded(store, itemId)], [0, 0, []]);
    });
  }
});

void test("CAI-6167: a ticket announced before a restart is not announced again from the reopened store", (context) => {
  const path = scratch(context);
  const first = openStore(path);
  register(first);
  observe(first, "project-1", BOARD);
  const before = harness(first);
  before.evaluate();
  before.deliver();
  first.close();
  const reopened = openStore(path);
  const after = harness(reopened);
  after.evaluate();
  assert.equal(after.sent.length, 0);
});

void test("CAI-6167: a record clears when its ticket enters the keel or closes, and a ticket that leaves the keel again is announced once more", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const run = harness(store);
  run.evaluate();
  run.deliver();
  observe(store, "project-1", { ...BOARD, keel: ["CAI-1", "CAI-2"], readAt: NOW + MINUTE });
  run.evaluate(READY + MINUTE);
  assert.deepEqual([run.sent.length, recorded(store, itemId)], [1, ["id-CAI-3"]], "CAI-2 entered the keel");
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3", "completed")], keel: ["CAI-1", "CAI-2"], readAt: NOW + 2 * MINUTE });
  run.evaluate(READY + 2 * MINUTE);
  assert.deepEqual([run.sent.length, recorded(store, itemId)], [1, []], "CAI-3 closed");
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3")], keel: ["CAI-1"], readAt: NOW + 3 * MINUTE });
  run.evaluate(READY + 3 * MINUTE);
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-2", "CAI-3"], ["CAI-2", "CAI-3"]]);
});

void test("CAI-6167: a project with no keel sends nothing and clears its records, and an abandoned project sends nothing", (context) => {
  const store = storeFor(context);
  const itemId = register(store, "project-1", false);
  observe(store, "project-1", { members: BOARD.members });
  assert.equal(told(store, itemId, "CAI-2"), "saved");
  const run = harness(store);
  run.evaluate();
  assert.deepEqual([run.sent.length, run.counts.fleet, recorded(store, itemId)], [0, 0, []]);
  const abandoned = register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-7")], keel: ["CAI-1"] });
  const version = store.item(abandoned)!.version;
  assert.equal(store.updateInputs(abandoned, version, { abandoned: true }).kind, "updated");
  run.evaluate();
  assert.equal(run.sent.length, 0);
});

void test("CAI-6167: a triage ticket outside the keel waits until it leaves triage", (context) => {
  const store = storeFor(context);
  register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-5", "triage")], keel: ["CAI-1"] });
  const run = harness(store);
  run.evaluate();
  assert.equal(run.sent.length, 0);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-5", "unstarted")], keel: ["CAI-1"], readAt: NOW + MINUTE });
  run.evaluate(READY + MINUTE);
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-5"]]);
});

void test("CAI-6167: a not-written notice leaves no record and waits one refresh interval for the item and for its target, then sends again", (context) => {
  const store = storeFor(context);
  const first = register(store, "project-1");
  observe(store, "project-1", BOARD);
  directedSibling(store);
  const run = harness(store);
  run.state.clock = READY;
  run.evaluate();
  run.sent[0]!.receipts.settled("not-written");
  assert.deepEqual(recorded(store, first), []);
  const orchestrated = run.state.fleet;
  run.state.fleet = { ...orchestrated, roster: [] };
  run.evaluate(READY + INTERVAL - 1);
  assert.equal(run.sent.length, 1, "the item waits even when its recipient is now the director");
  run.state.fleet = orchestrated;
  register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-8")], keel: ["CAI-1"] });
  run.evaluate(READY + INTERVAL - 1);
  assert.equal(run.sent.length, 1, "another item for the same pane waits too");
  run.evaluate(READY + INTERVAL);
  assert.deepEqual(run.sent.slice(1).map(({ text }) => ticketsIn(text)).sort(), [["CAI-2", "CAI-3"], ["CAI-8"]]);
  assert.deepEqual(run.sent.map(({ target }) => target), [BOSS_TARGET, BOSS_TARGET, BOSS_TARGET], "both items resend to the pane that refused");
});

void test("CAI-6167: a written receipt that arrives after a not-written settle still records", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const run = harness(store);
  run.evaluate();
  run.sent[0]!.receipts.settled("not-written");
  run.sent[0]!.receipts.written();
  assert.deepEqual(recorded(store, itemId), ["id-CAI-2", "id-CAI-3"]);
});

void test("CAI-6167: a failed, behind or stale keel and a failed membership neither clear records nor send", async (context) => {
  // A current read of these members would clear CAI-2 (now keeled) and announce CAI-3.
  const members = [member("CAI-1", "started"), member("CAI-2"), member("CAI-3")];
  const cases: readonly Readonly<{ name: string; reads: Reads; evaluatedAt?: number }>[] = [
    { name: "the keel read failed", reads: { members, keel: ["CAI-1", "CAI-2"], keelFails: true } },
    { name: "the keel is behind membership", reads: { members, keel: ["CAI-1", "CAI-2"], keelAt: NOW - 20 * MINUTE } },
    { name: "the membership read failed", reads: { members, keel: ["CAI-1", "CAI-2"], membershipFails: true } },
    { name: "both reads are past the stale limit", reads: { members, keel: ["CAI-1", "CAI-2"] }, evaluatedAt: NOW + 61 * MINUTE },
  ];
  for (const row of cases) {
    await context.test(row.name, (inner) => {
      const store = storeFor(inner);
      const itemId = register(store);
      observe(store, "project-1", row.reads);
      assert.equal(told(store, itemId, "CAI-2"), "saved");
      const run = harness(store);
      run.evaluate(row.evaluatedAt);
      assert.deepEqual([run.sent.length, recorded(store, itemId)], [0, ["id-CAI-2"]]);
    });
  }
});

void test("CAI-6167: at most four notices are in flight across projects, and a later pass tops up in item order", (context) => {
  const store = storeFor(context);
  for (let project = 1; project <= 5; project += 1) {
    directedSibling(store, `project-${project}`);
    observe(store, `project-${project}`, { members: [member(`P${project}-1`)], keel: [] });
  }
  const run = harness(store, { roster: [] });
  run.evaluate();
  const waiting = store.listItems().at(-1)!;
  assert.equal(run.sent.length, 4);
  assert.ok(!run.sent.some(({ text }) => text.includes(`Board ${waiting.projectRef.externalId}`)));
  run.evaluate(READY + MINUTE);
  assert.equal(run.sent.length, 4);
  run.deliver(0);
  run.evaluate(READY + 2 * MINUTE);
  assert.equal(run.sent.length, 5);
  assert.ok(run.sent[4]!.text.includes(`Board ${waiting.projectRef.externalId}`));
});

void test("CAI-6167: one notice names ten tickets and counts the rest, and only the ten are recorded", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  const outside = Array.from({ length: 12 }, (_, index) => member(`CAI-${100 + index}`));
  observe(store, "project-1", { members: [member("CAI-1", "started"), ...outside], keel: ["CAI-1"] });
  const run = harness(store);
  run.evaluate();
  assert.equal(ticketsIn(run.sent[0]!.text).length, 10);
  assert.match(run.sent[0]!.text, /^Automated notice: 12 open tickets in .*, and 2 more\. Keel: /u);
  run.deliver();
  assert.equal(recorded(store, itemId).length, 10);
  run.evaluate(READY + MINUTE);
  assert.deepEqual(ticketsIn(run.sent[1]!.text), ["CAI-110", "CAI-111"]);
});

void test("CAI-6167: the notice is one line with bounded titles and names the keel branch when the source has one", () => {
  const listed = [{ issueRef: issue("CAI-2"), key: "CAI-2", title: `Two\nlines ${"x".repeat(200)}`, category: "unstarted" as const }];
  const text = noticeText("Board", { ...KEEL_SOURCE, ref: "agent/keel" }, listed, 0);
  assert.ok(!text.includes("\n"));
  assert.ok(text.length < 300);
  assert.match(text, /^Automated notice: 1 open ticket in Board is outside its keel: CAI-2 "Two lines x+\.\.\."\. Keel: trig-point\/cairn openspec\/changes\/tracked-work-items\/tasks\.md on agent\/keel\.$/u);
});

void test("CAI-6167: one pass reads the fleet once for every item with a ticket to announce, and not at all when none has one", (context) => {
  const store = storeFor(context);
  register(store, "project-1");
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: ["CAI-1"] });
  register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-9")], keel: ["CAI-1"] });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual([run.sent.length, run.counts.fleet], [2, 1]);
  run.deliver(0);
  run.deliver(1);
  run.evaluate(READY + MINUTE);
  assert.equal(run.counts.fleet, 1);

  const preloaded = () => store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) }));
  register(store, "project-3");
  observe(store, "project-3", { members: [member("CAI-7"), member("CAI-8")], keel: ["CAI-7"] });
  const evaluateBeforeFleet = (items: ReturnType<typeof preloaded>) => {
    const pass = run.notices.pass();
    for (const input of items) run.notices.evaluate({ ...input, evaluatedAt: NOW, policy: POLICY, refreshIntervalMs: INTERVAL }, pass);
  };
  const candidates = preloaded();
  const reads = context.mock.method(store, "listObservations");
  evaluateBeforeFleet(candidates);
  const keys = reads.mock.calls.map(({ arguments: [role, subject] }) => `${role}:${subject.externalId}`);
  assert.equal(keys.length, 6);
  assert.equal(new Set(keys).size, keys.length, "each sibling's resolver rows are read once");
  for (const [projectId, ...keys] of [["project-1", "CAI-1", "CAI-2"], ["project-2", "CAI-1", "CAI-9"], ["project-3", "CAI-7", "CAI-8"]] as const) {
    observe(store, projectId, { members: keys.map((key) => member(key)), keel: keys, readAt: NOW + MINUTE });
  }
  const noCandidates = preloaded();
  reads.mock.resetCalls();
  evaluateBeforeFleet(noCandidates);
  assert.equal(reads.mock.callCount(), 0, "an empty pass never loads the resolver");
});

void test("CAI-6167: after stop nothing is sent and a late written receipt records nothing, and a receipt never throws", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const run = harness(store);
  run.evaluate();
  run.notices.stop();
  run.sent[0]!.receipts.written();
  run.evaluate(READY + INTERVAL);
  assert.deepEqual([run.sent.length, recorded(store, itemId)], [1, []]);
  const live = harness(store);
  live.evaluate();
  store.close();
  assert.doesNotThrow(() => live.deliver());
  assert.equal(live.diagnostics.length, 1);
});

void test("CAI-6167: the board's outside-keel count equals the notifier's confirmed set, triage included", async (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const readPage = () => {
    const items = store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) }));
    const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: itemId }, evaluatedAt: READY, items, policyFor: () => POLICY,
      neglectWindowMs: new Map(), claims: [] });
    assert.ok(page.selection.kind === "project");
    return page.selection.detail;
  };
  const item = store.item(itemId)!;
  const outside = outsideKeel(item, loadItemEvidence(store, item), READY, POLICY.staleAfterMs);
  assert.ok(outside.kind === "confirmed");
  assert.deepEqual(outside.members.map(({ issueRef }) => issueRef), readPage().keelNotes.notInKeel);
  assert.deepEqual(outside.members.map(({ key }) => key), ["CAI-2", "CAI-3", "CAI-5"]);
  register(store, "project-2");
  observe(store, "project-2", { members: [], keel: ["CAI-2"] });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-3"]]);
  const owner = readPage();
  assert.deepEqual(owner.keelNotes.notInKeel, [issue("CAI-3"), issue("CAI-5")]);
  assert.deepEqual(owner.notes.flatMap((note) => note.code === "ticket-not-in-keel" ? [note.subject] : []), [issue("CAI-3")]);
  run.deliver(0);
  commit(store, { connectionId: "linear", externalId: "project-2" }, { role: "keel", ...KEEL_SOURCE },
    { outcome: "read", snapshot: { sections: [], tasks: [] } }, NOW + MINUTE);
  run.evaluate(READY + MINUTE);
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-3"], ["CAI-2"]], "the next pass sees a keel-only commit");

  const checkSibling = (inner: TestContext, status: "abandoned" | "stale" | "failed") => {
    const siblingStore = storeFor(inner);
    const ownerId = register(siblingStore);
    const siblingId = register(siblingStore, "project-2");
    observe(siblingStore, "project-1", { members: BOARD.members, keel: ["CAI-1", "CAI-20"] });
    const readAt = status === "stale" ? READY - POLICY.staleAfterMs! - MINUTE : NOW;
    observe(siblingStore, "project-2", { members: [member("CAI-20")], keel: ["CAI-2", "CAI-20"], readAt, keelFails: status === "failed" });
    if (status === "abandoned") assert.equal(siblingStore.updateInputs(siblingId, siblingStore.item(siblingId)!.version, { abandoned: true }).kind, "updated");

    const notifier = harness(siblingStore);
    notifier.evaluate();
    const items = siblingStore.listItems().map((item) => ({ item, evidence: loadItemEvidence(siblingStore, item) }));
    const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: ownerId }, evaluatedAt: READY, items, policyFor: () => POLICY,
      neglectWindowMs: new Map(), claims: [] });
    assert.ok(page.selection.kind === "project");
    const detail = page.selection.detail;
    const ticket = detail.keel?.tasks[1]?.ticket;
    assert.equal(ticket?.where === "tracked" && ticket.itemId, siblingId, "the sibling still holds CAI-20");
    assert.deepEqual({ notice: notifier.sent.map(({ text }) => ticketsIn(text)), listed: detail.keelNotes.notInKeel,
      hidden: detail.members?.filter(({ inAnotherKeel }) => inAnotherKeel).map(({ identifier }) => identifier) },
    { notice: [["CAI-2", "CAI-3"]], listed: [issue("CAI-2"), issue("CAI-3"), issue("CAI-5")], hidden: [] });
  };
  await context.test("an abandoned sibling leaves the owner's ticket listed and announced", (inner) => checkSibling(inner, "abandoned"));
  await context.test("a stale sibling keel leaves the owner's ticket listed and announced", (inner) => checkSibling(inner, "stale"));
  await context.test("a failed sibling keel refresh leaves the owner's ticket listed and announced", (inner) => checkSibling(inner, "failed"));
});

void test("CAI-6167: removing an item deletes its notice records", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  assert.equal(told(store, itemId, "CAI-2"), "saved");
  assert.equal(store.remove(itemId).kind, "removed");
  assert.deepEqual([recorded(store, itemId), told(store, itemId, "CAI-3")], [[], "not-found"]);
});

void test("CAI-6167: the refresher tells the notifier after each evaluation, and a notifier that throws does not stop the read", async (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const membership = { outcome: "read", readAt: at(READY), sourceChangedAt: null } as const;
  const driver: TrackerDriver = {
    refreshIntervalMs: INTERVAL,
    readMembership: () => Promise.resolve({ project: { ...membership, snapshot: { name: "Board project-1", url: `${LINEAR}/cai/project/project-1` } }, membership: { ...membership, snapshot: { members: [...BOARD.members] } }, cost: { requests: 0, points: 0 } }),
    readLinks: () => Promise.resolve(Object.assign(new Map(), { cost: { requests: 0, points: 0 } })),
    readInitiative: () => Promise.reject(new Error("no initiatives here")),
  };
  const timers: { delayMs: number; callback: () => void }[] = [];
  const refresherWith = (notices: KeelNotices, diagnostics: unknown[] = []) => new TrackedWorkRefresher({ store, registry: new TrackerDriverRegistry(new Map([["linear", driver]])),
    policies: new Map([["linear", POLICY]]), now: () => new Date(READY), notices, diagnostics: (message) => diagnostics.push(message),
    schedule: (delayMs, callback) => { timers.push({ delayMs, callback }); return () => {}; } });
  const run = harness(store);
  await refresherWith(run.notices).refreshItem(itemId);
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-2", "CAI-3"]]);
  const other = register(store, "project-2");
  const diagnostics: unknown[] = [];
  const evaluated: string[] = [];
  const throwing = Object.assign(Object.create(KeelNotices.prototype) as KeelNotices, { pass: () => ({}), evaluate: ({ item }: { item: { itemId: string } }) => {
    evaluated.push(item.itemId);
    throw new Error("boom");
  } });
  const refresher = refresherWith(throwing, diagnostics);
  await refresher.start();
  evaluated.length = 0;
  timers.splice(0).filter(({ delayMs }) => delayMs === INTERVAL / SWEEP_TICKS_PER_INTERVAL).forEach(({ callback }) => callback());
  await refresher.idle();
  await refresher.stop();
  assert.deepEqual([...new Set(evaluated)].sort(), [itemId, other].sort(), "the sweep evaluated both items although each notice threw");
  assert.ok(diagnostics.some((message) => String(message).includes("keel notice for") && String(message).includes("boom")));
});

void test("CAI-6167: an unreadable Keel link keeps the records and sends nothing", (context) => {
  const store = storeFor(context);
  const itemId = register(store, "project-1", false);
  observe(store, "project-1", { members: BOARD.members, keelLinkUnreadable: true });
  assert.equal(told(store, itemId, "CAI-2"), "saved");
  const run = harness(store);
  run.evaluate();
  assert.deepEqual([run.sent.length, recorded(store, itemId)], [0, ["id-CAI-2"]]);
});

void test("CAI-6167: a shorter refusal never shortens a longer floor already set for the same pane", (context) => {
  const store = storeFor(context);
  const slow = register(store, "project-1");
  observe(store, "project-1", { ...BOARD, readAt: READY });
  const fast = register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-8")], keel: ["CAI-1"], readAt: READY });
  const intervals = new Map([[slow, 45 * MINUTE], [fast, INTERVAL]]);
  const run = harness(store);
  const evaluate = (evaluatedAt: number) => {
    for (const item of store.listItems()) run.notices.evaluate({ item, evidence: loadItemEvidence(store, item), evaluatedAt, policy: POLICY, refreshIntervalMs: intervals.get(item.itemId)! });
  };
  run.state.clock = READY;
  evaluate(READY);
  const toSlow = run.sent.findIndex(({ text }) => text.includes("Board project-1"));
  run.sent[toSlow]!.receipts.settled("not-written");
  run.sent[1 - toSlow]!.receipts.settled("not-written");
  evaluate(READY + INTERVAL);
  assert.equal(run.sent.length, 2, "the pane keeps the slow item's 45 minute floor");
  evaluate(READY + 45 * MINUTE);
  assert.equal(run.sent.length, 4);
});

void test("CAI-6167: one sweep and the re-evaluation that ends it read the fleet once and send each project at most one notice", async (context) => {
  const store = storeFor(context);
  register(store, "project-1");
  observe(store, "project-1", { members: [member("CAI-1", "started"), ...Array.from({ length: 12 }, (_, index) => member(`CAI-${100 + index}`))], keel: ["CAI-1"] });
  register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-9")], keel: ["CAI-1"] });
  const run = harness(store, {}, true);
  const reads: string[] = [];
  const driver: TrackerDriver = {
    refreshIntervalMs: INTERVAL,
    readMembership: (projectId) => { reads.push(projectId); return Promise.reject(new Error("no read in this sweep")); },
    readLinks: () => Promise.resolve(Object.assign(new Map(), { cost: { requests: 0, points: 0 } })),
    readInitiative: () => Promise.reject(new Error("no initiatives here")),
  };
  const timers: { delayMs: number; callback: () => void }[] = [];
  const registry = new TrackerDriverRegistry(new Map([["linear", driver]]));
  const policies = new Map([["linear", POLICY]]);
  const refresher = new TrackedWorkRefresher({ store, registry, policies, now: () => new Date(READY), notices: run.notices,
    schedule: (delayMs, callback) => { timers.push({ delayMs, callback }); return () => {}; } });
  // Arms the sweep without a poll pass, so only the sweep and its due follow-ups evaluate.
  refresher.reconcile(registry, policies);
  timers.splice(0).filter(({ delayMs }) => delayMs === INTERVAL / SWEEP_TICKS_PER_INTERVAL).forEach(({ callback }) => callback());
  await refresher.idle();
  await refresher.stop();
  assert.deepEqual([run.counts.fleet, run.sent.length, reads], [1, 2, []]);
});

void test("CAI-6167: in one poll pass, a ticket the second item's read brings in for a live lane sends that item's notice to the lane's orchestrator, and the fleet is read once", async (context) => {
  const path = scratch(context);
  const ids = ["item-a", "item-b", "item-c"];
  const store = openStore(path, { newItemId: () => ids.shift()! });
  register(store, "project-a");
  observe(store, "project-a", { members: [member("CAI-1", "started"), member("CAI-2")], keel: ["CAI-1", "CAI-51"] });
  register(store, "project-b");
  observe(store, "project-b", { members: [member("CAI-40"), member("CAI-41")], keel: ["CAI-40"] });
  register(store, "project-c");
  observe(store, "project-c", { members: [], keel: [] });
  const late = withOccurrence(agent({ id: "late", ticket: "CAI-50", parent: "boss" }), "occ-late");
  const run = harness(store, { roster: [BOSS, BUILDER, late] });
  const fresh = new Map([
    ["project-a", [member("CAI-1", "started"), member("CAI-2")]],
    ["project-b", [member("CAI-40"), member("CAI-41"), member("CAI-50", "started")]],
    ["project-c", [member("CAI-51")]],
  ]);
  const read = { outcome: "read", readAt: at(READY), sourceChangedAt: null } as const;
  const driver: TrackerDriver = {
    refreshIntervalMs: INTERVAL,
    readMembership: (projectId) => Promise.resolve({ project: { ...read, snapshot: { name: `Board ${projectId}`, url: `${LINEAR}/cai/project/${projectId}` } },
      membership: { ...read, snapshot: { members: fresh.get(projectId)! } }, cost: { requests: 0, points: 0 } }),
    readLinks: () => Promise.resolve(Object.assign(new Map(), { cost: { requests: 0, points: 0 } })),
    readInitiative: () => Promise.reject(new Error("no initiatives here")),
  };
  const refresher = new TrackedWorkRefresher({ store, registry: new TrackerDriverRegistry(new Map([["linear", driver]])), policies: new Map([["linear", POLICY]]),
    now: () => new Date(READY), notices: run.notices, schedule: () => () => {} });
  await refresher.start();
  await refresher.idle();
  await refresher.stop();
  assert.deepEqual(loadItemEvidence(store, store.item("item-c")!).membership[0]?.confirmed?.snapshot?.members.map(({ issueRef }) => issueRef), [issue("CAI-51")]);
  assert.deepEqual(run.sent.map(({ text, target }) => [text.match(/in (Board [a-z-]+)/u)?.[1], target]), [["Board project-a", BOSS_TARGET], ["Board project-b", BOSS_TARGET]]);
  assert.deepEqual([run.counts.fleet, run.counts.director], [1, 0]);
});

void test("CAI-5428: the page and the notices read a stored name the same way, and the director is told when it is not running or not unique", async (context) => {
  const named = (id: string) => withOccurrence(agent({ id, node: "mini" }), `occ-${id}`);
  const target = (id: string): NoticeTarget => ({ nodeId: "mini", sessionId: "s", occurrenceId: `occ-${id}` });
  const silent = (reason: NotReportingMachine["reason"]) => new Map([["quiet", { machine: "quiet", reason }]]);
  const noSession = named("providers-orch");
  const cases: readonly Readonly<{ name: string; fleet: Partial<FleetReading>; state: string; to: NoticeTarget | null; why?: string }>[] = [
    { name: "running, beside the lanes' own orchestrator", fleet: { roster: [BOSS, BUILDER, named("providers-orch")] }, state: "running", to: target("providers-orch") },
    { name: "running under its restored name", fleet: { roster: [BOSS, BUILDER, withOccurrence(restoredAgent({ id: "pane-4", node: "mini" }, "providers-orch"), "occ-pane-4")] }, state: "running", to: target("pane-4") },
    { name: "running, while another machine sends no list", fleet: { roster: [BOSS, BUILDER, named("providers-orch")], notReporting: silent("roster-not-sent") }, state: "running", to: target("providers-orch") },
    { name: "none, while another machine sends no list", fleet: { notReporting: silent("roster-not-sent") }, state: "unknown", to: null },
    { name: "running with no session yet", fleet: { roster: [BOSS, BUILDER, { ...noSession, message: { ...noSession.message, sessionId: null } }] }, state: "running", to: null },
    { name: "two agents of that name", fleet: { roster: [BOSS, BUILDER, named("providers-orch"), agent({ id: "providers-orch" })] }, state: "ambiguous", to: DIRECTOR, why: "More than one agent is named providers-orch, its orchestrator." },
    { name: "none, with its machine offline", fleet: { notReporting: silent("offline") }, state: "not-running", to: DIRECTOR, why: "Its orchestrator providers-orch is not running." },
    { name: "none, with a stale roster", fleet: { notReporting: silent("roster-stale") }, state: "unknown", to: null },
    { name: "none, and no machine can stamp", fleet: { stamping: new Set() }, state: "not-running", to: null },
  ];
  for (const row of cases) await context.test(row.name, (inner) => {
    const store = storeFor(inner);
    assert.equal(store.setOrchestratorName(register(store), "providers-orch").kind, "saved");
    observe(store, "project-1", BOARD);
    const run = harness(store, row.fleet);
    const items = store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) }));
    const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: READY, items, policyFor: () => POLICY, neglectWindowMs: new Map(), claims: [], fleet: run.state.fleet });
    assert.deepEqual(page.rail[0]?.namedOrchestrator, { name: "providers-orch", state: row.state });
    assert.equal(page.rail[0]?.orchestrator !== null, row.state === "running");
    run.evaluate();
    assert.deepEqual(run.sent.map((sent) => sent.target), row.to === null ? [] : [row.to]);
    if (row.to !== null) assert.ok(run.sent[0]!.text.endsWith(`on the default branch.${row.why === undefined ? "" : ` ${row.why}`}`), run.sent[0]!.text);
  });
});

const LONER = withOccurrence(agent({ id: "loner", ticket: "CAI-1" }), "occ-loner");

void test("CAI-6819: the director is told nothing about another crew's project, with no orchestrator or one not running", (context) => {
  // Null is a project alone in its repository; a named one shares it with a directed project.
  for (const orchestratorName of [null, "other-orch"]) {
    const store = storeFor(context);
    const itemId = register(store);
    observe(store, "project-1", BOARD);
    if (orchestratorName !== null) {
      assert.equal(store.setOrchestratorName(itemId, orchestratorName).kind, "saved");
      directedSibling(store);
    }
    const run = harness(store, { roster: [LONER] });
    run.evaluate();
    assert.deepEqual([run.sent.length, run.counts.director, recorded(store, itemId)], [0, 0, []], String(orchestratorName));
  }
});

void test("CAI-6819: a project with no orchestrator is the director's when its plan repository has a directed crew's project", (context) => {
  const store = storeFor(context);
  register(store);
  observe(store, "project-1", BOARD);
  const sibling = directedSibling(store);
  const run = harness(store, { roster: [LONER] });
  assert.equal(store.updateInputs(sibling, store.item(sibling)!.version, { abandoned: true }).kind, "updated");
  run.evaluate();
  assert.equal(run.sent.length, 0, "an abandoned project is not on the board");
  directedSibling(store, "directed-2");
  run.evaluate();
  assert.deepEqual(run.sent.map(({ target }) => target), [DIRECTOR]);
});

void test("CAI-6819: without the setting the director is told nothing, even for a named orchestrator that is not running", (context) => {
  const store = storeFor(context);
  const itemId = directedSibling(store, "project-1");
  observe(store, "project-1", BOARD);
  const run = harness(store, { roster: [] }, false, null);
  run.evaluate();
  assert.deepEqual([run.sent.length, run.counts.director, recorded(store, itemId)], [0, 0, []]);
});

void test("CAI-6819: a notice for the director is withdrawn when another crew's orchestrator is named while it waits, and goes to that one next pass", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  directedSibling(store);
  const run = harness(store, { roster: [LONER] });
  run.state.clock = READY;
  run.evaluate();
  assert.deepEqual(run.sent.map(({ target }) => target), [DIRECTOR]);
  assert.equal(run.sent[0]!.receipts.wanted!(), true, "nothing has changed yet");
  assert.equal(store.setOrchestratorName(itemId, "other-orch").kind, "saved");
  run.state.fleet = { ...run.state.fleet, roster: [LONER, withOccurrence(agent({ id: "other-orch" }), "occ-other")] };
  assert.equal(run.sent[0]!.receipts.wanted!(), false);
  run.sent[0]!.receipts.settled("not-written");
  run.evaluate();
  assert.deepEqual(run.sent.slice(1).map(({ target }) => target.occurrenceId), ["occ-other"], "no wait after a withdrawn notice");
  assert.deepEqual(recorded(store, itemId), []);
});

const STALE = new Map<string, NotReportingMachine>([["quiet", { machine: "quiet", reason: "roster-stale" }]]);

/** One notice waiting for its pane: the project's running orchestrator, or the director when `named` is not running. */
function waiting(context: TestContext, named: string | null, roster: FleetReading["roster"], crews = ["providers-orch"]) {
  const store = storeFor(context);
  const itemId = register(store);
  if (named !== null) assert.equal(store.setOrchestratorName(itemId, named).kind, "saved");
  observe(store, "project-1", BOARD);
  const run = harness(store, { roster }, false, crews);
  run.state.clock = READY;
  run.evaluate();
  assert.equal(run.sent.length, 1);
  return { store, itemId, run, wanted: () => run.sent[0]!.receipts.wanted!() };
}

void test("CAI-6819: a roster that is not current keeps a waiting notice for a running orchestrator and for a directing director", (context) => {
  for (const [named, roster, target] of [[null, [BOSS, BUILDER], BOSS_TARGET], ["providers-orch", [LONER], DIRECTOR]] as const) {
    const { run, wanted } = waiting(context, named, [...roster]);
    assert.deepEqual(run.sent[0]!.target, target);
    run.state.fleet = { ...run.state.fleet, notReporting: STALE };
    assert.equal(wanted(), true, target.sessionId);
  }
});

void test("CAI-6819: a waiting director notice is withdrawn without a lane list once its project is not directed", (context) => {
  const store = storeFor(context);
  register(store);
  observe(store, "project-1", BOARD);
  const sibling = directedSibling(store);
  const run = harness(store, { roster: [LONER] });
  run.state.clock = READY;
  run.evaluate();
  assert.deepEqual(run.sent.map(({ target }) => target), [DIRECTOR]);
  run.state.fleet = { ...run.state.fleet, notReporting: STALE };
  assert.equal(store.updateInputs(sibling, store.item(sibling)!.version, { abandoned: true }).kind, "updated");
  assert.equal(run.sent[0]!.receipts.wanted!(), false);
});

void test("CAI-6819: a waiting notice is withdrawn when another recipient or none is determined", (context) => {
  for (const named of ["other-orch", "stopped-orch"]) {
    const { store, itemId, run, wanted } = waiting(context, null, [BOSS, BUILDER]);
    run.state.fleet = { ...run.state.fleet, roster: [BOSS, BUILDER, withOccurrence(agent({ id: "other-orch", node: "mini" }), "occ-other")] };
    assert.equal(store.setOrchestratorName(itemId, named).kind, "saved");
    assert.equal(wanted(), false, named);
  }
});

void test("CAI-6819: a waiting director notice is withdrawn once the orchestrator it names, or the reason, no longer fits", (context) => {
  const renamed = waiting(context, "providers-orch", [LONER], ["providers-orch", "second-orch"]);
  renamed.run.state.fleet = { ...renamed.run.state.fleet, notReporting: STALE };
  assert.equal(renamed.store.setOrchestratorName(renamed.itemId, "second-orch").kind, "saved");
  assert.equal(renamed.wanted(), false, "another name");
  const doubled = waiting(context, "providers-orch", [LONER]);
  doubled.run.state.fleet = { ...doubled.run.state.fleet, roster: [LONER, agent({ id: "providers-orch" }), agent({ id: "providers-orch", node: "mini" })] };
  assert.equal(doubled.wanted(), false, "another reason");
});
