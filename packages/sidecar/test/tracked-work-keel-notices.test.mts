import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope, SourceSnapshot, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { NotReportingMachine } from "@cairn/contract/tracked-work-page";
import { planResolver } from "../src/tracked-work-plan-reading.ts";
import { parseDescriptionWait } from "../src/tracked-work-readiness.ts";
import type { TicketAskState } from "../src/operator-asks.ts";
import type { NoticeReceipts, NoticeTarget } from "../src/router/report-prompts.ts";
import type { TrackerDriver } from "../src/tracked-work-drivers.ts";
import { TrackerDriverRegistry } from "../src/tracked-work-drivers.ts";
import { KEEL_NOTICE_STARTUP_GRACE_MS, KeelNotices } from "../src/tracked-work-keel-notices.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { buildTrackedWorkPage, outsideKeel, type ConnectionPolicy } from "../src/tracked-work-page.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { ReadyWaits } from "../src/tracked-work-ready-waits.ts";
import { SWEEP_TICKS_PER_INTERVAL } from "../src/tracked-work-limits.ts";
import { TrackedWorkRefresher } from "../src/tracked-work-refresh.ts";
import { TrackedWorkStore, type TrackedWorkStoreOptions } from "../src/tracked-work-store.ts";
import { agent, restoredAgent } from "./tracked-work-fleet-fixture.mts";
import { openFastStore } from "./support/tracked-work-fast-store.mts";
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
/** For a test that lasts days: its reads never count as old. */
const LASTING: ConnectionPolicy = { ...POLICY, staleAfterMs: null };

type SourceMember = Extract<SourceSnapshot<"membership">["members"][number], { presence: "present" }>;
const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const issue = (key: string): ExternalRef => ({ connectionId: "linear", externalId: `id-${key}` });

function member(key: string, category: WorkflowCategory = "unstarted", title = `Ticket ${key}`): SourceMember {
  return {
    issueRef: issue(key), presence: "present", identifier: key, title, url: `${LINEAR}/cai/issue/${key}`, teamId: "team",
    workflowStateId: category, workflowStateName: category, category, priorityRank: 2, transitions: [], blockedBy: [], descriptionWait: null,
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

function openStore(path: string, options: Omit<TrackedWorkStoreOptions, "databaseFactory"> = {}): TrackedWorkStore {
  const opened = openFastStore(path, options);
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
  /** No membership read was ever good. */
  membershipNeverRead?: true;
  readAt?: number;
  keelAt?: number;
  keelLinkUnreadable?: true;
  /** The project read names the plan, as a Keel link does. */
  linked?: true;
  /** Extra keel fields by ticket. */
  keelRows?: Readonly<Record<string, object>>;
}>;

/** One project read, one membership read and one keel read, as a poll stores them. */
function observe(store: TrackedWorkStore, projectId: string, reads: Reads): void {
  const projectRef = { connectionId: "linear", externalId: projectId };
  const readAt = reads.readAt ?? NOW;
  commit(store, projectRef, { role: "project" }, { outcome: "read", snapshot: { name: `Board ${projectId}`, url: `${LINEAR}/cai/project/${projectId}`,
    ...reads.keelLinkUnreadable === undefined ? {} : { keelLinkUnreadable: true },
    ...reads.linked === undefined ? {} : { keelSource: KEEL_SOURCE } } }, readAt);
  if (reads.membershipNeverRead === undefined) commit(store, projectRef, { role: "membership" }, { outcome: "read", snapshot: { members: reads.members } }, readAt);
  if (reads.membershipFails === true) commit(store, projectRef, { role: "membership" }, { outcome: "failed", failure: "source-error" }, readAt + 1);
  const keelAt = reads.keelAt ?? readAt;
  if (reads.keel !== undefined) {
    const tasks = reads.keel.map((ticket, index) => ({
      task: `1.${index + 1}`, section: 1, title: `Task ${index + 1}`, text: `Task ${index + 1}`, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard", ...reads.keelRows?.[ticket],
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
  // An unread plan could name any ticket, so no rowless one would be ready. Other IDs are read by their test.
  if (projectId === "directed" || projectId === "directed-2") observe(store, projectId, { members: [], keel: [] });
  return itemId;
}

/** A notifier over the store, its sends and reads counted; `fleet` and `clock` may change between passes. */
function harness(store: TrackedWorkStore, initial: Partial<FleetReading> = {}, writesAtOnce = false, crews: readonly string[] | null = ["providers-orch"], readyMode?: "log" | "send" | "unset", startedAt = NOW) {
  /** Without a mode the harness reads the pull requests and runs the waits itself, so every open ticket of a board is a ready one. */
  const ready = readyMode ?? "send";
  const sent: Sent[] = [];
  const counts = { fleet: 0, director: 0 };
  const diagnostics: unknown[] = [];
  const state = { clock: NOW, fleet: { roster: [BOSS, BUILDER], stamping: new Set(["m5"]), notReporting: new Map<string, NotReportingMachine>(), ...initial } as FleetReading };
  state.clock = startedAt;
  const reads = { policy: POLICY, asks: [] as readonly TicketAskState[] | undefined, asksRead: 0 };
  const waits = new ReadyWaits({ hasTeam: () => true, store, fleet: () => state.fleet, now: () => state.clock });
  const notices = new KeelNotices({
    store,
    reports: { submitNotice: (target, text, receipts, delivery) => {
      assert.equal(delivery, "orchestrators"); sent.push({ target, text, receipts: receipts! });
      if (writesAtOnce) { receipts!.written(); receipts!.settled("written"); }
    } },
    fleet: () => { counts.fleet += 1; return state.fleet; },
    director: { crews: () => [...(crews ?? [])], pane: () => { counts.director += 1; return DIRECTOR; } },
    ready: { notices: ready === "unset" ? undefined : ready, answer: (item, staleAfterMs) => waits.answer(item, staleAfterMs), asks: () => { reads.asksRead += 1; return reads.asks; } },
    now: () => state.clock,
    diagnostics: (message) => diagnostics.push(message),
  });
  const readLinks = (time: number) => {
    const issues = new Set(store.listItems().flatMap((item) => loadItemEvidence(store, item).membership[0]?.confirmed?.snapshot?.members ?? []).map(({ issueRef }) => issueRef.externalId));
    for (const id of issues) commit(store, { connectionId: "linear", externalId: id }, { role: "open-links" }, { outcome: "read", snapshot: { links: [] } }, time);
  };
  const judgeWaits = (time: number) => {
    state.clock = time;
    if (readyMode === undefined) readLinks(time);
    for (const item of store.listItems()) waits.evaluate(item, reads.policy.staleAfterMs);
  };
  /** One round over all projects, as the sweep runs it. */
  const round = (evaluatedAt: number) => {
    judgeWaits(evaluatedAt);
    const pass = notices.pass();
    for (const item of store.listItems()) notices.evaluate({ item, evidence: loadItemEvidence(store, item), evaluatedAt, policy: reads.policy, refreshIntervalMs: INTERVAL }, pass);
    notices.tellTickets(pass);
  };
  /** Every ticket that waits now has waited six hours. */
  const wait = (evaluatedAt = READY) => {
    judgeWaits(evaluatedAt);
    for (const item of store.listItems()) {
      const early = store.readyWaits(item.itemId).filter(({ since }) => since !== null && Date.parse(since) > evaluatedAt - 6 * HOUR);
      if (early.length > 0) store.saveReadyWaits(item.itemId, early.map((row) => ({ ...row, since: at(evaluatedAt - 6 * HOUR) })), []);
    }
  };
  const evaluate = (evaluatedAt = READY) => { wait(evaluatedAt); round(evaluatedAt); };
  const deliver = (index = sent.length - 1) => { sent[index]!.receipts.written(); sent[index]!.receipts.settled("written"); };
  return { notices, waits, sent, counts, diagnostics, state, reads, round, wait, evaluate, deliver };
}

/** The tickets the store counts as told to anyone. */
const recorded = (store: TrackedWorkStore, itemId: string) => store.keelNotices(itemId).filter((row) => row.toldTimes > 0 || row.directorToldAt !== null).map(({ issueId }) => issueId);
const told = (store: TrackedWorkStore, itemId: string, key: string) =>
  store.saveKeelNotices(itemId, [{ issueId: issue(key).externalId, outsideSince: at(NOW), crew: "boss", toldTimes: 1, directorToldAt: null, lastNoticeAt: at(NOW) }]).kind;
const ticketsIn = (text: string) => [...text.matchAll(/\b([A-Z][A-Z0-9]*-\d+) "/gu)].map((match) => match[1]);

/** What each notice asks: of a crew, or of the director about one. */
const CREW_ASK = " Start a lane for each, or begin its description with \"Waits for:\" and what it waits for.";
const ENDS = " Ask it to start them, or to begin each description with \"Waits for:\" and what it waits for.";

/** CAI-1 is keeled and claimed; CAI-2 and CAI-3 are open outside the keel; CAI-4 is closed and CAI-5 in triage. */
const BOARD: Reads = { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3", "backlog"), member("CAI-4", "completed"), member("CAI-5", "triage")], keel: ["CAI-1"] };

void test("CAI-6167: a project's ready tickets go to its orchestrator in one notice, and the next pass sends nothing", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", BOARD);
  const run = harness(store);
  run.evaluate();
  assert.equal(run.sent.length, 1);
  assert.deepEqual(run.sent[0]!.target, BOSS_TARGET);
  assert.equal(run.sent[0]!.text, "Automated notice: ready tickets with no lane and no open pull request: CAI-2 \"Ticket CAI-2\" (Board project-1, 6 hours), "
    + "CAI-3 \"Ticket CAI-3\" (Board project-1, 6 hours)." + CREW_ASK);
  assert.equal(run.counts.director, 0);
  run.deliver();
  assert.deepEqual(recorded(store, itemId), ["id-CAI-2", "id-CAI-3"]);
  run.evaluate(READY + MINUTE);
  assert.equal(run.sent.length, 1);

  const finishedStore = storeFor(context);
  register(finishedStore, "finished-project");
  observe(finishedStore, "finished-project", { members: [member("TEST-1", "completed"), member("TEST-2")], keel: [] });
  const finishedLane = withOccurrence(agent({ id: "worker", ticket: "TEST-1", parent: "boss" }), "occ-worker");
  const finishedRun = harness(finishedStore, { roster: [BOSS, finishedLane] });
  finishedRun.evaluate();
  assert.deepEqual(finishedRun.sent.map(({ target, text }) => [target, ticketsIn(text)]), [[BOSS_TARGET, ["TEST-2"]]]);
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
  observe(first, "project-1", { ...BOARD, readAt: READY });
  const before = harness(first);
  before.evaluate();
  before.deliver();
  first.close();
  const reopened = openStore(path);
  const after = harness(reopened);
  after.evaluate(READY + HOUR);
  assert.equal(after.sent.length, 0);
});

void test("CAI-6167: an abandoned project sends nothing", (context) => {
  const store = storeFor(context);
  const abandoned = register(store);
  observe(store, "project-1", BOARD);
  assert.equal(store.updateInputs(abandoned, store.item(abandoned)!.version, { abandoned: true }).kind, "updated");
  const run = harness(store);
  run.evaluate();
  assert.equal(run.sent.length, 0);
});

void test("CAI-6167: a triage ticket waits until it leaves triage", (context) => {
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
  assert.deepEqual(run.sent.slice(1).map(({ text }) => ticketsIn(text)), [["CAI-2", "CAI-3", "CAI-8"]]);
  assert.deepEqual(run.sent.map(({ target }) => target), [BOSS_TARGET, BOSS_TARGET], "both items resend to the pane that refused");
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
    assert.equal(store.setOrchestratorName(register(store, `project-${project}`), `crew-${project}`).kind, "saved");
    observe(store, `project-${project}`, { members: [member(`P${project}-1`)], keel: [] });
  }
  const run = harness(store, { roster: [] }, false, [1, 2, 3, 4, 5].map((project) => `crew-${project}`));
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

/** One project of the crew "boss" with CAI-2 outside its plan, its reads never too old. */
function oneOutside(context: TestContext, fleet: Partial<FleetReading> = {}) {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: ["CAI-1"] });
  const run = harness(store, fleet);
  run.reads.policy = LASTING;
  return { store, itemId, run, row: () => store.keelNotices(itemId)[0]! };
}

/** One project of each name's crew, its ticket ready and told at READY. */
function crewOf(context: TestContext, projects: Readonly<Record<string, string>>, roster: FleetReading["roster"]) {
  const store = storeFor(context);
  const items = Object.entries(projects).map(([projectId, key]) => {
    const itemId = register(store, projectId);
    assert.equal(store.setOrchestratorName(itemId, "providers-orch").kind, "saved");
    observe(store, projectId, { members: [member(key)], keel: [] });
    return itemId;
  });
  const run = harness(store, { roster });
  run.reads.policy = LASTING;
  return { store, items, run };
}

void test("CAI-7294: the hour holds after the told tickets got lanes and the host restarted", (context) => {
  const { store, run } = crewOf(context, { "project-1": "CAI-2" }, [ORCH]);
  run.evaluate();
  run.deliver();
  observe(store, "project-1", { members: [member("CAI-2"), member("CAI-3")], keel: [], readAt: NOW + MINUTE });
  const after = harness(store, { roster: [ORCH, readyLane("CAI-2")] });
  after.reads.policy = LASTING;
  after.evaluate(READY + HOUR - 1);
  assert.equal(after.sent.length, 0);
  after.round(READY + HOUR);
  assert.deepEqual(after.sent.map(({ text }) => ticketsIn(text)), [["CAI-3"]]);
});

void test("CAI-7294: the director hears once an hour about a stopped orchestrator with two projects", (context) => {
  const { store, run } = crewOf(context, { "project-1": "CAI-2" }, [LONER]);
  run.evaluate();
  run.deliver();
  const second = register(store, "project-2");
  assert.equal(store.setOrchestratorName(second, "providers-orch").kind, "saved");
  observe(store, "project-2", { members: [member("CAI-9")], keel: [] });
  run.evaluate(READY + HOUR - 1);
  assert.equal(run.sent.length, 1);
  run.round(READY + HOUR);
  assert.deepEqual(run.sent.map(({ target }) => target), [DIRECTOR, DIRECTOR]);
});

void test("CAI-7294: a crew that gets a project hears of its own projects at once, whatever the project's last crew was told", (context) => {
  const other = withOccurrence(agent({ id: "other-orch", role: "orchestrator" }), "occ-other");
  const { store, items, run } = crewOf(context, { "project-1": "CAI-2" }, [ORCH, other]);
  run.evaluate();
  run.deliver();
  assert.equal(store.setOrchestratorName(items[0]!, "other-orch").kind, "saved");
  const theirs = register(store, "project-2");
  assert.equal(store.setOrchestratorName(theirs, "other-orch").kind, "saved");
  observe(store, "project-2", { members: [member("CAI-9")], keel: [] });
  run.evaluate(READY + MINUTE);
  assert.deepEqual(run.sent.slice(1).map(({ target, text }) => [target.occurrenceId, ...ticketsIn(text)]), [["occ-other", "CAI-2", "CAI-9"]]);
});

void test("CAI-7294: a refused pull request read is logged, and the ticket beside it is still named", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3")], keel: [] });
  const run = harness(store, {}, false, ["providers-orch"], "send");
  run.reads.policy = LASTING;
  const links = (time: number) => {
    commit(store, issue("CAI-2"), { role: "open-links" }, { outcome: "read", snapshot: { links: [] } }, time);
    commit(store, issue("CAI-3"), { role: "open-links" }, { outcome: "failed", failure: "request-budget" }, time);
  };
  links(READY);
  run.evaluate();
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-2"]]);
  assert.deepEqual(run.diagnostics, [`Tracked work: the tickets of ${itemId} could not all be judged, so a notice may not name them.`]);
});

void test("CAI-7294: a project without a plan whose tickets cannot be read is logged", (context) => {
  const store = storeFor(context);
  const itemId = register(store, "project-1", false);
  observe(store, "project-1", { members: [member("CAI-2")], membershipFails: true });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual(run.diagnostics, [`Tracked work: the tickets of ${itemId} could not all be judged, so a notice may not name them.`]);
});

void test("CAI-7294: a ticket told twice outside the plan is not told again once the plan gets it", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", { members: [member("CAI-2")], keel: ["CAI-2"] });
  assert.equal(store.saveKeelNotices(itemId, [outsideRow("CAI-2", 2, NOW - 2 * DAY)]).kind, "saved");
  waitedSince(store, itemId, NOW - 3 * DAY, "CAI-2");
  const run = harness(store);
  run.reads.policy = LASTING;
  run.evaluate();
  assert.deepEqual([run.sent.length, store.keelNotices(itemId).map(({ toldTimes }) => toldTimes)], [0, [2]]);
});

void test("CAI-7294: a queued message is withdrawn when the project got another orchestrator that has no session yet", (context) => {
  const starting = withOccurrence(agent({ id: "other-orch", role: "orchestrator" }), "occ-other");
  const { store, items, run } = crewOf(context, { "project-1": "CAI-2" }, [ORCH, { ...starting, message: { ...starting.message, sessionId: null } }]);
  run.evaluate();
  assert.equal(run.sent[0]!.receipts.wanted!(), true);
  assert.equal(store.setOrchestratorName(items[0]!, "other-orch").kind, "saved");
  assert.equal(run.sent[0]!.receipts.wanted!(), false);
  // The same for the orchestrator that only the lanes name.
  const lanes = oneOutside(context);
  lanes.run.evaluate();
  lanes.run.state.fleet = { ...lanes.run.state.fleet, roster: [{ ...starting, message: { ...starting.message, sessionId: null } },
    withOccurrence(agent({ id: "builder", ticket: "CAI-1", parent: "other-orch" }), "occ-builder")] };
  assert.equal(lanes.run.sent[0]!.receipts.wanted!(), false);
});

void test("CAI-7294: a send that throws is logged, and the round goes on with the other crews", (context) => {
  const { store, run } = crewOf(context, { "project-1": "CAI-2" }, [ORCH, BOSS]);
  register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-9")], keel: [] });
  run.state.fleet = { ...run.state.fleet, roster: [ORCH, BOSS, BUILDER] };
  run.sent.push = () => { Reflect.deleteProperty(run.sent, "push"); throw new Error("no pane"); };
  run.evaluate();
  assert.deepEqual([run.sent.length, run.diagnostics], [1, ["Tracked work: a ticket notice was not queued: no pane"]]);
  run.round(READY + MINUTE);
  assert.equal(run.sent.length, 2);
});

void test("CAI-7294: an hour that cannot be stored still holds, and the ticket rows are written", (context) => {
  const { store, items, run } = crewOf(context, { "project-1": "CAI-2" }, [ORCH]);
  store.saveNoticeToldAt = () => { throw new Error("disk full"); };
  run.evaluate();
  run.deliver();
  assert.deepEqual(recorded(store, items[0]!), ["id-CAI-2"]);
  observe(store, "project-1", { members: [member("CAI-2"), member("CAI-3")], keel: [], readAt: NOW + MINUTE });
  run.evaluate(READY + HOUR - 1);
  assert.equal(run.sent.length, 1);
});

void test("CAI-7294: a queued message is not typed once a late receipt has started the hour", (context) => {
  const { run } = crewOf(context, { "project-1": "CAI-2" }, [ORCH]);
  run.evaluate();
  run.sent[0]!.receipts.settled("not-written");
  run.round(READY + INTERVAL);
  assert.equal(run.sent[1]!.receipts.wanted!(), true);
  run.sent[0]!.receipts.written();
  assert.equal(run.sent[1]!.receipts.wanted!(), false);
});

void test("CAI-6840: a crew hears of a ticket after six hours ready, once more a day after it was told, and then no more", (context) => {
  const { store, itemId, run } = oneOutside(context);
  const sentAfter = (time: number) => { run.round(time); return run.sent.length; };
  assert.equal(sentAfter(READY), 0);
  assert.deepEqual(store.keelNotices(itemId), [], "nothing is stored before someone is told");
  const first = READY + 6 * HOUR;
  assert.deepEqual([sentAfter(first - 1), sentAfter(first)], [0, 1]);
  run.deliver();
  assert.deepEqual([sentAfter(first + DAY - 1), sentAfter(first + DAY)], [1, 2]);
  run.deliver();
  assert.deepEqual([sentAfter(first + 2 * DAY), sentAfter(first + 30 * DAY)], [2, 2]);
});

void test("CAI-6840: a possibly typed notice is due again a day later and uses up neither of the two", (context) => {
  const { run, row } = oneOutside(context);
  run.evaluate();
  for (const tries of [1, 2]) {
    run.sent.at(-1)!.receipts.settled("possibly-written");
    assert.equal(row().toldTimes, 0);
    run.round(READY + tries * DAY - 1);
    assert.equal(run.sent.length, tries);
    run.round(READY + tries * DAY);
    assert.equal(run.sent.length, tries + 1);
  }
  run.deliver();
  run.round(READY + 3 * DAY);
  assert.equal(run.sent.length, 4, "the second of the two");
  run.deliver();
  run.round(READY + 5 * DAY);
  assert.equal(run.sent.length, 4);
});

void test("CAI-6840: another orchestrator named for the project hears everything, and a change among the lanes' orchestrators starts nothing again", (context) => {
  const other = withOccurrence(agent({ id: "other-orch", role: "orchestrator" }), "occ-other");
  const { store, itemId, run, row } = oneOutside(context, { roster: [BOSS, BUILDER, other] });
  run.evaluate();
  run.deliver();
  run.round(READY + DAY);
  run.deliver();
  assert.deepEqual([row().crew, row().toldTimes], ["boss", 2]);
  run.state.fleet = { ...run.state.fleet, roster: [other, withOccurrence(agent({ id: "builder", ticket: "CAI-1", parent: "other-orch" }), "occ-builder")] };
  run.round(READY + 3 * DAY);
  assert.equal(run.sent.length, 2, "nobody named the new one");
  assert.equal(store.setOrchestratorName(itemId, "other-orch").kind, "saved");
  run.round(READY + 3 * DAY);
  assert.deepEqual(run.sent.slice(2).map(({ target }) => target.occurrenceId), ["occ-other"]);
  run.deliver();
  assert.deepEqual([row().crew, row().toldTimes], ["other-orch", 1]);
});

void test("CAI-6840: a row from before the update is due for the crew, and the director does not hear of it again", (context) => {
  for (const [roster, sent] of [[[BOSS, BUILDER], ["occ-boss"]], [[withOccurrence(agent({ id: "loner", ticket: "CAI-1" }), "occ-loner")], []]] as const) {
    const { store, itemId, run } = oneOutside(context, { roster });
    directedSibling(store);
    const before = at(NOW - 2 * DAY);
    assert.equal(store.saveKeelNotices(itemId, [{ issueId: "id-CAI-2", outsideSince: before, crew: null, toldTimes: 0, directorToldAt: before, lastNoticeAt: before }]).kind, "saved");
    waitedSince(store, itemId, NOW - 3 * DAY, "cai-2");
    run.evaluate();
    assert.deepEqual(run.sent.map(({ target }) => target.occurrenceId), sent);
  }
});

void test("CAI-6840: a notice the director got uses up none of the crew's", (context) => {
  const { store, run, row } = oneOutside(context, { roster: [withOccurrence(agent({ id: "loner", ticket: "CAI-1" }), "occ-loner")] });
  directedSibling(store);
  run.evaluate();
  assert.deepEqual(run.sent.map(({ target }) => target), [DIRECTOR]);
  run.deliver();
  run.round(READY + 2 * DAY);
  assert.equal(run.sent.length, 1, "the director hears once");
  run.state.fleet = { ...run.state.fleet, roster: [BOSS, BUILDER] };
  run.round(READY + 2 * DAY);
  assert.deepEqual(run.sent.slice(1).map(({ target }) => target), [BOSS_TARGET]);
  run.deliver();
  assert.deepEqual([row().crew, row().toldTimes], ["boss", 1]);
});

void test("CAI-7294: a crew with two projects gets one message that names three tickets by priority and counts the rest", (context) => {
  const store = storeFor(context);
  const ranked = (key: string, priorityRank: number | null) => ({ ...member(key), priorityRank });
  const first = register(store, "project-1");
  observe(store, "project-1", { members: [member("CAI-1", "started"), ranked("CAI-2", 3), ranked("CAI-3", 4), ranked("CAI-4", 0)], keel: ["CAI-1"] });
  const second = register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), ranked("CAI-9", 1), ranked("CAI-10", 2), ranked("CAI-11", 3), ranked("CAI-12", null)], keel: [] });
  const run = harness(store);
  run.evaluate();
  assert.equal(run.sent.length, 1);
  assert.equal(run.sent[0]!.text, "Automated notice: ready tickets with no lane and no open pull request: CAI-9 \"Ticket CAI-9\" (Board project-2, 6 hours), "
    + "CAI-10 \"Ticket CAI-10\" (Board project-2, 6 hours), CAI-2 \"Ticket CAI-2\" (Board project-1, 6 hours), and 4 more." + CREW_ASK);
  run.deliver();
  assert.deepEqual([recorded(store, first), recorded(store, second).sort()], [["id-CAI-2"], ["id-CAI-10", "id-CAI-9"]]);
});

void test("CAI-7294: a ticket with Low or no priority is never named, and alone it sends nothing", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), { ...member("CAI-2"), priorityRank: 4 }, { ...member("CAI-3"), priorityRank: null }], keel: [] });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual([run.sent.length, recorded(store, itemId)], [0, []]);
});

void test("CAI-7294: a message that names every ticket counts no rest", (context) => {
  const store = storeFor(context);
  register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: [] });
  const run = harness(store);
  run.evaluate();
  assert.equal(run.sent[0]!.text, "Automated notice: ready ticket with no lane and no open pull request: CAI-2 \"Ticket CAI-2\" (Board project-1, 6 hours)." + CREW_ASK);
});

void test("CAI-7294: a crew hears at most one message an hour, whichever of its projects spoke, also after a restart", (context) => {
  const store = storeFor(context);
  const first = register(store, "project-1");
  assert.equal(store.setOrchestratorName(first, "providers-orch").kind, "saved");
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: [] });
  const roster = [withOccurrence(agent({ id: "providers-orch", role: "orchestrator" }), "occ-orch")];
  const run = harness(store, { roster });
  run.reads.policy = LASTING;
  run.evaluate();
  run.deliver();
  const second = register(store, "project-2");
  assert.equal(store.setOrchestratorName(second, "providers-orch").kind, "saved");
  observe(store, "project-2", { members: [member("CAI-9")], keel: [] });
  const after = harness(store, { roster });
  after.reads.policy = LASTING;
  after.evaluate(READY + HOUR - 1);
  assert.equal(after.sent.length, 0);
  after.round(READY + HOUR);
  assert.deepEqual(after.sent.map(({ text }) => ticketsIn(text)), [["CAI-9"]]);
});

void test("CAI-7294: a project without a plan is told of its ready tickets", (context) => {
  const store = storeFor(context);
  register(store, "project-1", false);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")] });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-2"]]);
});

void test("CAI-7294: a description that begins with \"Waits for:\" ends a ticket's notices", (context) => {
  const store = storeFor(context);
  register(store);
  const held = { ...member("CAI-2"), descriptionWait: parseDescriptionWait("Waits for: the next release.") };
  observe(store, "project-1", { members: [member("CAI-1", "started"), held, member("CAI-3")], keel: [] });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-3"]]);
});

/** Waits as the host already had them when the old rows were written. A key in lower case is of a ticket the plan does not name. */
const waitedSince = (store: TrackedWorkStore, itemId: string, since: number, ...planKeys: readonly string[]) =>
  assert.equal(store.saveReadyWaits(itemId, planKeys.map((planKey) => ({ issueRef: issue(planKey.toUpperCase()), since: at(since), cover: null, planKey })), []).kind, "saved");

/** Rows as they were stored while tickets outside the plan were told. */
const outsideRow = (key: string, toldTimes: number, lastNotice: number | null) => ({ issueId: issue(key).externalId, outsideSince: at(NOW - 3 * DAY),
  crew: toldTimes === 0 ? null : "boss", toldTimes, directorToldAt: null, lastNoticeAt: lastNotice === null ? null : at(lastNotice) });

void test("CAI-7294: after the update a ticket told twice from outside the plan is not told again, and one told once is told once more", (context) => {
  const path = scratch(context);
  const before = openStore(path);
  const itemId = register(before);
  observe(before, "project-1", { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3")], keel: [] });
  assert.equal(before.saveKeelNotices(itemId, [outsideRow("CAI-2", 2, NOW - 2 * DAY), outsideRow("CAI-3", 1, READY - HOUR)]).kind, "saved");
  waitedSince(before, itemId, NOW - 3 * DAY, "cai-2", "cai-3");
  before.close();
  const store = openStore(path);
  const run = harness(store);
  run.reads.policy = LASTING;
  run.evaluate();
  assert.equal(run.sent.length, 0);
  run.round(READY + DAY);
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-3"]]);
});

void test("CAI-7294: a wait that began after the old notice is told as new, and one from before it stays silent", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2"), member("CAI-3")], keel: [] });
  assert.equal(store.saveKeelNotices(itemId, [outsideRow("CAI-2", 2, NOW - 2 * DAY), outsideRow("CAI-3", 2, NOW - 2 * DAY)]).kind, "saved");
  waitedSince(store, itemId, NOW - 3 * DAY, "cai-2");
  waitedSince(store, itemId, NOW - DAY, "cai-3");
  const run = harness(store);
  run.reads.policy = LASTING;
  run.evaluate();
  assert.deepEqual(run.sent.map(({ text }) => ticketsIn(text)), [["CAI-3"]]);
});

void test("CAI-7294: a held ticket outside the plan keeps its row, which goes once the ticket closes", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  const held = { ...member("CAI-2"), descriptionWait: parseDescriptionWait("Waits for: a release.") };
  observe(store, "project-1", { members: [member("CAI-1", "started"), held], keel: [] });
  const row = outsideRow("CAI-2", 1, NOW - 2 * DAY);
  assert.equal(store.saveKeelNotices(itemId, [row]).kind, "saved");
  const run = harness(store);
  run.reads.policy = LASTING;
  run.evaluate();
  assert.deepEqual([run.sent.length, store.keelNotices(itemId)], [0, [row]]);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2", "completed")], keel: [], readAt: NOW + MINUTE });
  run.round(READY + MINUTE);
  assert.deepEqual(store.keelNotices(itemId), []);
});

void test("CAI-7294: a project whose tickets cannot be read gets no notice, and the log says so once", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: [], membershipFails: true });
  const run = harness(store);
  run.evaluate();
  run.evaluate(READY + MINUTE);
  assert.deepEqual([run.sent.length, run.diagnostics], [0, [`Tracked work: the tickets of ${itemId} could not all be judged, so a notice may not name them.`]]);
});

void test("CAI-6840: a notice is withdrawn when a ticket it names changed before it was typed, its row stays as it was, and the next round builds it again", async (context) => {
  const others = [member("CAI-1", "started"), member("CAI-3")];
  const cases: readonly Readonly<{ name: string; reads: Reads; next: readonly string[] }>[] = [
    { name: "it left the project", reads: { members: others, keel: ["CAI-1"] }, next: ["CAI-3"] },
    { name: "it went to triage", reads: { members: [...others, member("CAI-2", "triage")], keel: ["CAI-1"] }, next: ["CAI-3"] },
    { name: "it was renamed", reads: { members: [...others, member("CAI-2", "unstarted", "Another title")], keel: ["CAI-1"] }, next: ["CAI-2", "CAI-3"] },
  ];
  for (const row of cases) await context.test(row.name, (inner) => {
    const store = storeFor(inner);
    const itemId = register(store);
    observe(store, "project-1", { members: [...others, member("CAI-2")], keel: ["CAI-1"] });
    const run = harness(store);
    run.evaluate();
    const before = store.keelNotices(itemId);
    assert.equal(run.sent[0]!.receipts.wanted!(), true, "nothing has changed yet");
    observe(store, "project-1", { ...row.reads, readAt: NOW + MINUTE });
    assert.equal(run.sent[0]!.receipts.wanted!(), false);
    run.sent[0]!.receipts.settled("not-written");
    assert.deepEqual(store.keelNotices(itemId), before);
    run.round(READY + MINUTE);
    assert.deepEqual(run.sent.slice(1).map(({ text }) => ticketsIn(text)), [row.next]);
  });
});

void test("CAI-6840: a waiting notice is withdrawn while its tickets cannot be confirmed, changes no row, and goes out in the next confirmed round", (context) => {
  const { store, itemId, run } = oneOutside(context);
  run.evaluate();
  const before = store.keelNotices(itemId);
  const members = [member("CAI-1", "started"), member("CAI-2")];
  observe(store, "project-1", { members, keel: ["CAI-1"], membershipFails: true, readAt: NOW + MINUTE });
  assert.equal(run.sent[0]!.receipts.wanted!(), false);
  run.sent[0]!.receipts.settled("not-written");
  run.round(READY + MINUTE);
  assert.deepEqual([run.sent.length, store.keelNotices(itemId)], [1, before]);
  observe(store, "project-1", { members, keel: ["CAI-1"], readAt: NOW + 2 * MINUTE });
  run.round(READY + 2 * MINUTE);
  assert.deepEqual(run.sent.slice(1).map(({ text }) => ticketsIn(text)), [["CAI-2"]]);
});

void test("CAI-6841: with no orchestrator left, the director hears of a told ticket only once its day is over", (context) => {
  const { store, run } = oneOutside(context);
  directedSibling(store);
  run.evaluate();
  run.deliver();
  run.state.fleet = { ...run.state.fleet, roster: [withOccurrence(agent({ id: "loner", ticket: "CAI-1" }), "occ-loner")] };
  run.round(READY + DAY - 1);
  assert.deepEqual(run.sent.map(({ target }) => target), [BOSS_TARGET]);
  run.round(READY + DAY);
  assert.deepEqual(run.sent.map(({ target }) => target), [BOSS_TARGET, DIRECTOR]);
  assert.ok(run.sent[1]!.text.endsWith(` No orchestrator could be reached.${CREW_ASK}`), run.sent[1]!.text);
});

void test("CAI-6840: a restart keeps the hour between two notices of a project, and so does a told ticket that closes", (context) => {
  for (const restarts of [true, false]) {
    const path = scratch(context);
    let store = openStore(path);
    register(store);
    observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: ["CAI-1"] });
    let run = harness(store);
    run.evaluate();
    run.deliver();
    const members = [member("CAI-1", "started"), member("CAI-2"), member("CAI-3")];
    observe(store, "project-1", { members: restarts ? members : [members[0]!, member("CAI-2", "completed"), members[2]!], keel: ["CAI-1"], readAt: NOW + MINUTE });
    if (restarts) {
      store.close();
      store = openStore(path);
      run = harness(store);
    }
    const before = run.sent.length;
    run.reads.policy = LASTING;
    run.evaluate(READY + HOUR - 1);
    assert.deepEqual(run.sent.length, before);
    run.round(READY + HOUR);
    assert.deepEqual(run.sent.slice(before).map(({ text }) => ticketsIn(text)), [["CAI-3"]], String(restarts));
  }
});

void test("CAI-6167: one pass reads the fleet once for every item with a ticket to announce, and not at all when none has one", (context) => {
  const store = storeFor(context);
  register(store, "project-1");
  observe(store, "project-1", { members: [member("CAI-1", "started"), member("CAI-2")], keel: ["CAI-1"] });
  register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-9")], keel: ["CAI-1"] });
  const run = harness(store);
  run.evaluate();
  assert.deepEqual([run.sent.length, run.counts.fleet], [1, 1]);
  run.deliver(0);
  run.evaluate(READY + MINUTE);
  assert.equal(run.counts.fleet, 1);

  const preloaded = () => store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) }));
  register(store, "project-3");
  observe(store, "project-3", { members: [member("CAI-7"), member("CAI-8")], keel: ["CAI-7"] });
  // Without the ready tickets, only the reconciliation of old rows reads the other projects.
  const reconciler = new KeelNotices({ store, reports: { submitNotice: () => assert.fail("nothing to send") }, fleet: () => run.state.fleet, director: { crews: () => [], pane: () => undefined } });
  const evaluateBeforeFleet = (items: ReturnType<typeof preloaded>) => {
    const pass = reconciler.pass();
    for (const input of items) reconciler.evaluate({ ...input, evaluatedAt: NOW, policy: POLICY, refreshIntervalMs: INTERVAL }, pass);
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

  for (const [projectId, planned, blockerKey, backlogKey] of [["project-1", "IDEA-1", "IDEA-11", "IDEA-21"], ["project-2", "IDEA-2", "IDEA-12", "IDEA-22"], ["project-3", "IDEA-3", "IDEA-13", "IDEA-23"]] as const) {
    const blocker = member(blockerKey);
    const linked = { ...member(planned), blockedBy: [{ issueRef: blocker.issueRef, identifier: blocker.identifier, category: blocker.category, stateName: blocker.workflowStateName }] };
    observe(store, projectId, { members: [linked, blocker, member(backlogKey, "backlog")], keel: [planned], readAt: NOW + 2 * MINUTE });
  }
  const covered = preloaded();
  reads.mock.resetCalls();
  evaluateBeforeFleet(covered);
  assert.equal(reads.mock.callCount(), 0, "backlog and covered blockers never load the resolver");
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
  // The hour and the rows are two writes, and each failure is logged.
  assert.equal(live.diagnostics.length, 2);
});

void test("CAI-6167: the board's outside-keel count equals the confirmed set, triage included, and a sibling that cannot be trusted hides no ticket", async (context) => {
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
  const outside = outsideKeel(item, loadItemEvidence(store, item), planResolver([{ item, evidence: loadItemEvidence(store, item) }])(item), READY, POLICY.staleAfterMs);
  assert.ok(outside.kind === "confirmed");
  assert.deepEqual(outside.members.map(({ issueRef }) => issueRef), readPage().keelNotes.notInKeel);
  assert.deepEqual(outside.members.map(({ key }) => key), ["CAI-2", "CAI-5"]);
  const blocker = member("IDEA-2");
  const planned = { ...member("IDEA-1"), blockedBy: [{ issueRef: blocker.issueRef, identifier: blocker.identifier, category: blocker.category, stateName: blocker.workflowStateName }] };
  observe(store, "project-1", { members: [planned, blocker, member("IDEA-3"), member("IDEA-4", "backlog")], keel: ["IDEA-1"], readAt: NOW + MINUTE });
  assert.equal(told(store, itemId, "IDEA-2"), "saved");
  assert.equal(told(store, itemId, "IDEA-3"), "saved");
  assert.equal(told(store, itemId, "IDEA-4"), "saved");
  const notices = new KeelNotices({ store, reports: { submitNotice: () => assert.fail("nothing to send") }, fleet: () => assert.fail("no fleet read"), director: { crews: () => [], pane: () => undefined } });
  notices.evaluate({ item, evidence: loadItemEvidence(store, item), evaluatedAt: READY, policy: POLICY, refreshIntervalMs: INTERVAL }, notices.pass());
  assert.deepEqual(recorded(store, itemId).sort(), ["id-IDEA-2", "id-IDEA-3"], "covered and unrelated active tickets keep their notice records");
  assert.equal(store.setOrchestratorName(itemId, "boss").kind, "saved");
  const readyRun = harness(store);
  readyRun.evaluate();
  assert.deepEqual(readyRun.sent.map(({ text }) => ticketsIn(text)), [["IDEA-4"]], "only the Backlog ticket can get a new ready notice");
  const checkSibling = (inner: TestContext, status: "abandoned" | "stale" | "failed") => {
    const siblingStore = storeFor(inner);
    const ownerId = register(siblingStore);
    const siblingId = register(siblingStore, "project-2");
    observe(siblingStore, "project-1", { members: BOARD.members, keel: ["CAI-1", "CAI-20"] });
    const readAt = status === "stale" ? READY - POLICY.staleAfterMs! - MINUTE : NOW;
    observe(siblingStore, "project-2", { members: [member("CAI-20")], keel: ["CAI-2", "CAI-20"], readAt, keelFails: status === "failed" });
    if (status === "abandoned") assert.equal(siblingStore.updateInputs(siblingId, siblingStore.item(siblingId)!.version, { abandoned: true }).kind, "updated");

    const items = siblingStore.listItems().map((item) => ({ item, evidence: loadItemEvidence(siblingStore, item) }));
    const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: ownerId }, evaluatedAt: READY, items, policyFor: () => POLICY,
      neglectWindowMs: new Map(), claims: [] });
    assert.ok(page.selection.kind === "project");
    const detail = page.selection.detail;
    const ticket = detail.keel?.tasks[1]?.ticket;
    assert.equal(ticket?.where === "tracked" && ticket.itemId, siblingId, "the sibling still holds CAI-20");
    assert.deepEqual({ listed: detail.keelNotes.notInKeel, hidden: detail.members?.filter(({ inAnotherKeel }) => inAnotherKeel).map(({ identifier }) => identifier) },
      { listed: [issue("CAI-2"), issue("CAI-5")], hidden: [] });
  };
  await context.test("an abandoned sibling leaves the owner's ticket listed", (inner) => checkSibling(inner, "abandoned"));
  await context.test("a stale sibling keel leaves the owner's ticket listed", (inner) => checkSibling(inner, "stale"));
  await context.test("a failed sibling keel refresh leaves the owner's ticket listed", (inner) => checkSibling(inner, "failed"));
});

void test("CAI-6167: removing an item deletes its notice records", (context) => {
  const store = storeFor(context);
  const itemId = register(store);
  assert.equal(told(store, itemId, "CAI-2"), "saved");
  assert.equal(store.remove(itemId).kind, "removed");
  assert.deepEqual([recorded(store, itemId), told(store, itemId, "CAI-3")], [[], "not-found"]);
});

void test("CAI-6167: a read sends no notice, the round after a sweep does, and a notifier that throws does not stop the round", async (context) => {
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
  const registry = new TrackerDriverRegistry(new Map([["linear", driver]]));
  const policies = new Map([["linear", POLICY]]);
  const refresherWith = (notices: KeelNotices, diagnostics: unknown[] = []) => new TrackedWorkRefresher({ store, registry, policies, now: () => new Date(READY), notices, diagnostics: (message) => diagnostics.push(message),
    schedule: (delayMs, callback) => { timers.push({ delayMs, callback }); return () => {}; } });
  const run = harness(store);
  run.wait();
  const reading = refresherWith(run.notices);
  await reading.refreshItem(itemId);
  await reading.idle();
  assert.equal(run.sent.length, 0);
  reading.reconcile(registry, policies);
  timers.splice(0).filter(({ delayMs }) => delayMs === INTERVAL / SWEEP_TICKS_PER_INTERVAL).forEach(({ callback }) => callback());
  await reading.idle();
  await reading.stop();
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
  assert.equal(store.setOrchestratorName(slow, "crew-a").kind, "saved");
  observe(store, "project-1", { ...BOARD, readAt: READY });
  const fast = register(store, "project-2");
  assert.equal(store.setOrchestratorName(fast, "crew-b").kind, "saved");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-8")], keel: ["CAI-1"], readAt: READY });
  const intervals = new Map([[slow, 45 * MINUTE], [fast, INTERVAL]]);
  const run = harness(store, { roster: [] }, false, ["crew-a", "crew-b"]);
  const evaluate = (evaluatedAt: number) => {
    const pass = run.notices.pass();
    for (const item of store.listItems()) run.notices.evaluate({ item, evidence: loadItemEvidence(store, item), evaluatedAt, policy: POLICY, refreshIntervalMs: intervals.get(item.itemId)! }, pass);
    run.notices.tellTickets(pass);
  };
  run.state.clock = READY;
  run.wait();
  evaluate(READY);
  const toSlow = run.sent.findIndex(({ text }) => text.includes("Board project-1"));
  run.sent[toSlow]!.receipts.settled("not-written");
  run.sent[1 - toSlow]!.receipts.settled("not-written");
  evaluate(READY + INTERVAL);
  assert.equal(run.sent.length, 2, "the pane keeps the slow item's 45 minute floor");
  evaluate(READY + 45 * MINUTE);
  assert.equal(run.sent.length, 4);
});

void test("CAI-6167: one sweep and the re-evaluation that ends it read the fleet once and send the crew one notice", async (context) => {
  const store = storeFor(context);
  register(store, "project-1");
  observe(store, "project-1", { members: [member("CAI-1", "started"), ...Array.from({ length: 12 }, (_, index) => member(`CAI-${100 + index}`))], keel: ["CAI-1"] });
  register(store, "project-2");
  observe(store, "project-2", { members: [member("CAI-1", "started"), member("CAI-9")], keel: ["CAI-1"] });
  const run = harness(store, {}, true);
  run.wait();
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
  assert.deepEqual([run.counts.fleet, run.sent.length, reads], [1, 1, []]);
});

void test("CAI-6167: a ticket that a read brings in during a round, for a live lane, sends the items' notice to the lane's orchestrator, and the fleet is read once", (context) => {
  const ids = ["item-a", "item-b"];
  const store = openStore(scratch(context), { newItemId: () => ids.shift()! });
  register(store, "project-a");
  observe(store, "project-a", { members: [member("CAI-1", "started"), member("CAI-2")], keel: ["CAI-1"] });
  register(store, "project-b");
  const second = [member("CAI-40"), member("CAI-41")];
  observe(store, "project-b", { members: second, keel: ["CAI-40"] });
  const run = harness(store, { roster: [BOSS, BUILDER, withOccurrence(agent({ id: "late", ticket: "CAI-50", parent: "boss" }), "occ-late")] });
  run.wait();
  const pass = run.notices.pass();
  const evaluate = (itemId: string) => run.notices.evaluate({ item: store.item(itemId)!, evidence: loadItemEvidence(store, store.item(itemId)!), evaluatedAt: READY, policy: POLICY, refreshIntervalMs: INTERVAL }, pass);
  evaluate("item-a");
  observe(store, "project-b", { members: [...second, member("CAI-50", "started")], keel: ["CAI-40"], readAt: NOW + MINUTE });
  evaluate("item-b");
  run.notices.tellTickets(pass);
  assert.deepEqual(run.sent.map(({ text, target }) => [ticketsIn(text), target]), [[["CAI-2", "CAI-40", "CAI-41"], BOSS_TARGET]]);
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
    { name: "running, while another machine sends no list", fleet: { roster: [BOSS, BUILDER, named("providers-orch")], notReporting: silent("roster-not-sent") }, state: "running", to: null },
    { name: "running, while another machine's list is old", fleet: { roster: [BOSS, BUILDER, named("providers-orch")], notReporting: silent("roster-stale") }, state: "running", to: null },
    { name: "none, while another machine sends no list", fleet: { notReporting: silent("roster-not-sent") }, state: "unknown", to: null },
    { name: "running with no session yet", fleet: { roster: [BOSS, BUILDER, { ...noSession, message: { ...noSession.message, sessionId: null } }] }, state: "running", to: null },
    { name: "two agents of that name", fleet: { roster: [BOSS, BUILDER, named("providers-orch"), agent({ id: "providers-orch" })] }, state: "ambiguous", to: DIRECTOR, why: `Its orchestrator providers-orch could not be reached: more than one agent has that name.${CREW_ASK}` },
    { name: "none, with its machine offline", fleet: { notReporting: silent("offline") }, state: "not-running", to: DIRECTOR, why: `Its orchestrator providers-orch could not be reached: it is not running.${CREW_ASK}` },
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
    if (row.to !== null) assert.ok(run.sent[0]!.text.endsWith(row.why === undefined ? CREW_ASK : ` ${row.why}`), run.sent[0]!.text);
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

void test("CAI-6891: a crew unticked after the start no longer decides a keel notice", (context) => {
  const crews = ["providers-orch"];
  const { wanted } = waiting(context, "providers-orch", [LONER], crews);
  assert.equal(wanted(), true);
  crews.length = 0;
  assert.equal(wanted(), false);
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

const ORCH = withOccurrence(agent({ id: "providers-orch", role: "orchestrator", node: "mini" }), "occ-orch");
const ORCH_TARGET: NoticeTarget = { nodeId: "mini", sessionId: "s", occurrenceId: "occ-orch" };
const SESSIONLESS = { ...ORCH, message: { ...ORCH.message, sessionId: null } } as typeof ORCH;
const LANES = [BOSS, withOccurrence(agent({ id: "builder", ticket: "CAI-1", parent: "boss" }), "occ-builder")];
const TOLD_ENDING = ` Its orchestrator providers-orch was told at least a day ago.${ENDS}`;

/** At READY, no crew was told of CAI-2, and `crew` was told of CAI-3 a day ago and of CAI-4 `since` ago. */
function toldBoard(context: TestContext, { roster = [ORCH], crew = "providers-orch", since = HOUR, crews = ["providers-orch"], named = true }: Partial<{ roster: FleetReading["roster"]; crew: string; since: number; crews: string[]; named: boolean }> = {}) {
  const store = storeFor(context);
  const itemId = named ? directedSibling(store, "project-1") : register(store);
  if (!named) directedSibling(store);
  // CAI-1 is started: its lane names the project's orchestrator, and it is never ready.
  observe(store, "project-1", { members: [member("CAI-1", "started"), ...["CAI-2", "CAI-3", "CAI-4"].map((key) => member(key))], keel: [] });
  const row = { outsideSince: at(READY - 3 * DAY), directorToldAt: null };
  assert.equal(store.saveKeelNotices(itemId, [
    { ...row, issueId: "id-CAI-2", crew: null, toldTimes: 0, lastNoticeAt: null },
    { ...row, issueId: "id-CAI-3", crew, toldTimes: 1, lastNoticeAt: at(READY - DAY) },
    { ...row, issueId: "id-CAI-4", crew, toldTimes: 1, lastNoticeAt: at(READY - since) },
  ]).kind, "saved");
  waitedSince(store, itemId, READY - 3 * DAY, "cai-2", "cai-3", "cai-4");
  const run = harness(store, { roster }, false, crews);
  run.reads.policy = LASTING;
  run.wait();
  const heard = (from = 0) => run.sent.slice(from).map(({ target, text }) => [target.occurrenceId, ...ticketsIn(text)]);
  const deliver = () => run.sent.forEach((_, index) => run.deliver(index));
  return { store, itemId, run, crews, heard, deliver, directorTold: () => store.keelNotices(itemId).flatMap(({ issueId, directorToldAt }) => directorToldAt === null ? [] : [issueId]) };
}

void test("CAI-6841: who hears of a never-told, a day-old and an hour-old ticket follows the crew's state and its place under the director", async (context) => {
  const cases: readonly Readonly<{ name: string; board: Parameters<typeof toldBoard>[1]; quiet?: true; heard: readonly (readonly string[])[]; ending?: string }>[] = [
    { name: "running", board: {}, heard: [["occ-orch", "CAI-2", "CAI-3"], ["occ-director", "CAI-3"]], ending: TOLD_ENDING },
    { name: "not running", board: { roster: [LONER] }, heard: [["occ-director", "CAI-2", "CAI-3"]], ending: `could not be reached: it is not running.${CREW_ASK}` },
    { name: "two agents of one name", board: { roster: [ORCH, agent({ id: "providers-orch" })] }, heard: [["occ-director", "CAI-2", "CAI-3"]], ending: `could not be reached: more than one agent has that name.${CREW_ASK}` },
    { name: "unknown", board: { roster: [LONER] }, quiet: true, heard: [] },
    { name: "running, not directed", board: { crews: ["other-orch"] }, heard: [["occ-orch", "CAI-2", "CAI-3"]] },
    { name: "not running, not directed", board: { roster: [LONER], crews: ["other-orch"] }, heard: [] },
    { name: "not named, its lanes' orchestrator not directed, in a directed project's repository", board: { named: false, crew: "boss", roster: LANES }, heard: [["occ-boss", "CAI-2", "CAI-3"]] },
    { name: "not named, its lanes' orchestrator directed", board: { named: false, crew: "boss", roster: LANES, crews: ["boss"] }, heard: [["occ-boss", "CAI-2", "CAI-3"], ["occ-director", "CAI-3"]] },
    { name: "newly named and running", board: { crew: "old-orch" }, heard: [["occ-orch", "CAI-2", "CAI-3", "CAI-4"]] },
    { name: "newly named and not running", board: { crew: "old-orch", roster: [LONER] }, heard: [["occ-director", "CAI-2", "CAI-3"]] },
  ];
  for (const row of cases) await context.test(row.name, (inner) => {
    const { run, heard, deliver, directorTold } = toldBoard(inner, { since: HOUR, ...row.board });
    if (row.quiet) run.state.fleet = { ...run.state.fleet, notReporting: STALE };
    run.round(READY);
    assert.deepEqual(heard(), row.heard);
    const toDirector = run.sent.find(({ target }) => target === DIRECTOR);
    if (row.ending !== undefined) assert.ok(toDirector!.text.endsWith(row.ending), toDirector!.text);
    deliver();
    assert.deepEqual(directorTold(), toDirector === undefined ? [] : ticketsIn(toDirector.text).map((key) => `id-${key}`));
  });
});

void test("CAI-6841: the director gets one copy a day after the crew was told, in the round of the crew's second notice, and none after that", (context) => {
  const { store, itemId, run, row } = oneOutside(context, { roster: [ORCH] });
  assert.equal(store.setOrchestratorName(itemId, "providers-orch").kind, "saved");
  const targets = () => run.sent.map(({ target }) => target);
  run.evaluate();
  run.deliver();
  run.round(READY + DAY - 1);
  assert.deepEqual(targets(), [ORCH_TARGET]);
  run.round(READY + DAY);
  assert.deepEqual(targets(), [ORCH_TARGET, ORCH_TARGET, DIRECTOR]);
  run.sent[1]!.receipts.settled("not-written");
  const copied = READY + DAY + INTERVAL;
  run.round(copied);
  assert.equal(run.sent.length, 3, "the copy still waits for its pane");
  run.deliver(2);
  run.round(copied + HOUR);
  assert.deepEqual(targets().slice(3), [ORCH_TARGET], "the copy does not put off the crew's refused second notice");
  run.deliver(3);
  assert.deepEqual([row().toldTimes, row().directorToldAt], [2, at(copied)]);
  for (const days of [2, 8, 30]) run.round(copied + days * DAY);
  assert.equal(run.sent.length, 4);
});

void test("CAI-6841: after a restart a crew that came back hears at once of the tickets only the director was told of, whose hour is not the crew's", (context) => {
  const { store, run, heard, deliver } = toldBoard(context, { roster: [LONER] });
  run.round(READY);
  deliver();
  assert.deepEqual(heard(), [["occ-director", "CAI-2", "CAI-3"]]);
  const after = harness(store, { roster: [ORCH] });
  after.reads.policy = LASTING;
  after.round(READY + MINUTE);
  assert.deepEqual(after.sent.map(({ target, text }) => [target, ...ticketsIn(text)]), [[ORCH_TARGET, "CAI-2", "CAI-3"]]);
});

void test("CAI-6841: a refused copy comes again after one refresh, and one that may have been typed a day after", (context) => {
  for (const [outcome, wait, copy] of [["not-written", INTERVAL, ["CAI-3", "CAI-4"]], ["possibly-written", DAY, ["CAI-2", "CAI-3", "CAI-4"]]] as const) {
    // CAI-4 was told in the same notice as CAI-3, so no other ticket falls due in between.
    const { run, heard } = toldBoard(context, { since: DAY });
    run.round(READY);
    assert.deepEqual(heard()[1], ["occ-director", "CAI-3", "CAI-4"]);
    run.deliver(0);
    run.sent[1]!.receipts.settled(outcome);
    run.round(READY + wait - 1);
    assert.equal(run.sent.length, 2, outcome);
    run.round(READY + wait);
    assert.deepEqual(heard(2).at(-1), ["occ-director", ...copy], outcome);
  }
});

void test("CAI-6841: a copy that may have been typed does not put off the crew's refused second notice", (context) => {
  const { run, heard } = toldBoard(context, { since: DAY });
  run.round(READY);
  run.sent[0]!.receipts.settled("not-written");
  run.sent[1]!.receipts.settled("possibly-written");
  run.round(READY + INTERVAL - 1);
  assert.equal(run.sent.length, 2);
  run.round(READY + INTERVAL);
  assert.deepEqual(heard(2), [["occ-orch", "CAI-2", "CAI-3", "CAI-4"]]);
  run.deliver(2);
  run.round(READY + DAY - 1);
  assert.equal(run.sent.length, 3);
  run.round(READY + DAY);
  assert.deepEqual(heard(3), [["occ-director", "CAI-3", "CAI-4"]]);
});

void test("CAI-6841: a refused copy does not shorten the hour after the crew's notice, even when the told tickets close", (context) => {
  const { store, itemId, run, heard } = toldBoard(context);
  run.round(READY);
  run.deliver(0);
  run.sent[1]!.receipts.settled("not-written");
  observe(store, "project-1", { members: [...["CAI-2", "CAI-3", "CAI-4"].map((key) => member(key, "completed")), member("CAI-9")], keel: [], readAt: NOW + MINUTE });
  run.wait(READY + INTERVAL);
  run.round(READY + INTERVAL);
  assert.deepEqual([run.sent.length, store.keelNotices(itemId).map(({ issueId }) => issueId)], [2, []]);
  run.round(READY + HOUR);
  assert.deepEqual(heard(2), [["occ-orch", "CAI-9"]]);
});

void test("CAI-6841: an orchestrator without a session counts as unreachable in the second round that finds it so, and a round that cannot judge counts for neither side", async (context) => {
  type Step = "no session" | "session, nothing due" | "unknown" | "refused";
  const cases: readonly Readonly<{ name: string; steps: readonly Step[]; director: boolean }>[] = [
    { name: "one round", steps: ["no session"], director: false },
    { name: "two rounds", steps: ["no session", "no session"], director: true },
    { name: "two with a skipped one between", steps: ["no session", "unknown", "no session"], director: true },
    { name: "one and a skipped one", steps: ["no session", "unknown"], director: false },
    { name: "a session between, with nothing to send", steps: ["no session", "session, nothing due", "no session"], director: false },
    { name: "two refused messages and one round", steps: ["refused", "refused", "no session"], director: false },
  ];
  for (const row of cases) await context.test(row.name, (inner) => {
    const { store, run } = toldBoard(inner, { since: DAY });
    const members = ["CAI-2", "CAI-3", "CAI-4"];
    row.steps.forEach((step, index) => {
      const time = READY + index * INTERVAL;
      const nothingDue = step === "session, nothing due";
      observe(store, "project-1", { members: members.map((key) => member(key, nothingDue ? "triage" : "unstarted")), keel: [], readAt: NOW + index * MINUTE });
      const [found, notReporting] = step === "unknown" ? [LONER, STALE] : [step === "no session" ? SESSIONLESS : ORCH, new Map()];
      run.state.fleet = { ...run.state.fleet, roster: [found], notReporting };
      run.round(time);
      if (step === "refused") run.sent.slice(-2).forEach(({ receipts }) => receipts.settled("not-written"));
    });
    const unreachable = run.sent.filter(({ text }) => text.endsWith(` Its orchestrator providers-orch could not be reached: it has no session.${CREW_ASK}`));
    assert.deepEqual(unreachable.map(({ target }) => target), row.director ? [DIRECTOR] : []);
    if (!row.steps.includes("refused")) assert.equal(run.sent.length, unreachable.length);
  });
});

void test("CAI-6841: a ticket told twice in a project that is not directed reads no fleet", (context) => {
  const { store, itemId, run } = toldBoard(context, { crews: ["other-orch"] });
  assert.equal(store.saveKeelNotices(itemId, store.keelNotices(itemId).map((row) => ({ ...row, crew: "providers-orch", toldTimes: 2, lastNoticeAt: at(READY - DAY) }))).kind, "saved");
  run.round(READY);
  assert.deepEqual([run.counts.fleet, run.sent.length], [0, 0]);
});

void test("CAI-6841: a waiting copy is checked again right before it is typed", async (context) => {
  type Board = ReturnType<typeof toldBoard>;
  const cases: readonly Readonly<{ name: string; change: (board: Board) => void; wanted: boolean }>[] = [
    { name: "nothing changed", change: () => {}, wanted: true },
    { name: "the crew's own notice was typed first", change: ({ run }) => run.deliver(0), wanted: true },
    { name: "the crew can no longer be reached", change: ({ run }) => { run.state.fleet = { ...run.state.fleet, roster: [LONER] }; }, wanted: false },
    { name: "the project went to a crew the director does not direct", change: ({ store, itemId }) => { store.setOrchestratorName(itemId, "other-orch"); }, wanted: false },
    { name: "the operator unticked the crew", change: ({ crews }) => { crews.length = 0; }, wanted: false },
    { name: "the ticket closed", change: ({ store }) => observe(store, "project-1", { members: [member("CAI-2"), member("CAI-3", "completed"), member("CAI-4")], keel: [], readAt: NOW + MINUTE }), wanted: false },
  ];
  for (const row of cases) await context.test(row.name, (inner) => {
    const board = toldBoard(inner);
    board.run.round(READY);
    assert.deepEqual(board.run.sent[1]!.target, DIRECTOR);
    row.change(board);
    assert.equal(board.run.sent[1]!.receipts.wanted!(), row.wanted);
    if (row.wanted) return;
    board.run.sent[1]!.receipts.settled("not-written");
    assert.deepEqual(board.directorTold(), []);
  });
});

const PR: ExternalRef = { connectionId: "github", externalId: "trig-point/cairn#7" };
const readyLane = (key: string) => agent({ id: "lane", ticket: key, node: "mini" });
type ReadyBoard = Readonly<{ notices?: "log" | "send" | "unset"; reads?: Reads; typed?: boolean }>;

/** A directed project with CAI-2 ready since `hour(0)`. `hour` runs the round that many hours later, after a fresh read of the pull requests. */
function readyBoard(context: TestContext, { notices = "send", reads = { members: [member("CAI-2")], keel: ["CAI-2"] }, typed = true }: ReadyBoard = {}) {
  const store = storeFor(context);
  const itemId = directedSibling(store, "project-1");
  const start = (mode: "log" | "send" | "unset") => {
    const started = harness(store, { roster: [ORCH], stamping: new Set(["mini"]) }, typed, ["providers-orch"], mode);
    started.reads.policy = LASTING;
    return started;
  };
  const board = { run: start(notices), pullRequest: undefined as "open" | "merged" | undefined };
  const links = (time: number) => {
    const issues = store.listItems().flatMap((item) => loadItemEvidence(store, item).membership[0]?.confirmed?.snapshot?.members ?? []).map(({ issueRef }) => issueRef.externalId);
    for (const key of issues) {
      commit(store, { connectionId: "linear", externalId: key }, { role: "open-links" }, { outcome: "read", snapshot: { links: board.pullRequest === undefined ? [] : [{ prRef: PR }] } }, time);
    }
    if (board.pullRequest !== undefined) commit(store, PR, { role: "pr-status" }, { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state: board.pullRequest, draft: false, checks: "passed", headOid: "a".repeat(40) } }, time);
  };
  const hour = (hours: number, change?: Reads) => {
    const time = READY + hours * HOUR;
    if (change !== undefined) observe(store, "project-1", { ...change, readAt: time });
    links(time);
    board.run.round(time);
  };
  const heard = (from = 0) => board.run.sent.slice(from).map(({ target, text }) => [target === DIRECTOR ? "director" : "crew", ...new Set([...text.matchAll(/\b(CAI-\d+)\b/gu)].map((match) => match[1]))]);
  observe(store, "project-1", reads);
  hour(0);
  return Object.assign(board, { store, itemId, hour, heard, restart: (mode: "log" | "send" | "unset") => { board.run = start(mode); }, rows: () => store.keelNotices(itemId) });
}
const PLAN: Reads = { members: [member("CAI-2")], keel: ["CAI-2"] };
/** The ticket has its new key, and the plan still names the old one. */
const MOVED: Reads = { members: [{ ...member("CAI-2"), identifier: "WEB-4" }], keel: ["CAI-2"] };
/** The project the ticket left was last read before the move, so the old key still leads to the ticket. */
const leftProject = (store: TrackedWorkStore) => { register(store, "project-2", false); observe(store, "project-2", { members: [member("CAI-2")], readAt: READY }); };
const IN_BOTH: Reads = { members: [member("CAI-2"), member("CAI-3")], keel: ["CAI-2"] };

void test("CAI-5281: a ready ticket is told to the crew after six hours and once more a day later, and then to the director, once", (context) => {
  const board = readyBoard(context);
  board.hour(6 - 1 / 60);
  assert.deepEqual([board.heard(), board.run.reads.asksRead], [[], 0]);
  for (const hours of [6, 7, 29.9, 30, 31, 54, 300]) board.hour(hours);
  assert.deepEqual(board.heard(), [["crew", "CAI-2"], ["crew", "CAI-2"], ["director", "CAI-2"]]);
  const said = (wait: string) => `Automated notice: ready ticket with no lane and no open pull request: CAI-2 "Ticket CAI-2" (Board project-1, ${wait}).`;
  assert.deepEqual(board.run.sent.map(({ text }) => text), [said("6 hours") + CREW_ASK, said("30 hours") + CREW_ASK,
    `${said("30 hours")} Its orchestrator providers-orch was told at least a day ago.${ENDS}`]);
});

void test("CAI-5281: with its crew not running, a ready ticket goes to the director after the same six hours", (context) => {
  const board = readyBoard(context);
  board.run.state.fleet = { ...board.run.state.fleet, roster: [] };
  board.hour(3, { members: [member("CAI-2"), member("CAI-3")], keel: ["CAI-2", "CAI-3"] });
  board.hour(5.9);
  assert.deepEqual(board.heard(), []);
  for (const hours of [6, 7, 8.9]) board.hour(hours);
  assert.deepEqual(board.heard(), [["director", "CAI-2"]], "CAI-3 waits for its own six hours");
  board.hour(9);
  assert.deepEqual(board.heard(1), [["director", "CAI-3"]]);
});

void test("CAI-5281: a moved ticket, a question under its new key and the hour after a ready one", async (context) => {
  await context.test("a plan that still has a moved ticket's old key keeps it inside the keel, and tells it once as ready", (inner) => {
    const board = readyBoard(inner, { reads: MOVED });
    leftProject(board.store);
    for (const hours of [0, 6, 7, 8, 30, 31, 60]) board.hour(hours);
    assert.deepEqual(board.run.waits.answer(board.store.item(board.itemId)!, null).waits.length, 1);
    assert.deepEqual(board.run.sent.map(({ target, text }) => [target === DIRECTOR, ticketsIn(text)]), [[false, ["WEB-4"]], [false, ["WEB-4"]], [true, ["WEB-4"]]]);
  });
  await context.test("a ticket moved after it was told under the plan's key is not told again", (inner) => {
    const board = readyBoard(inner);
    board.hour(6);
    board.restart("send");
    const waits = () => board.run.waits.answer(board.store.item(board.itemId)!, null).waits.map(({ since }) => since);
    const before = waits();
    for (const hours of [7, 8]) board.hour(hours, { members: [{ ...member("CAI-2"), identifier: "WEB-4", previousIdentifiers: ["CAI-2"] }], keel: ["CAI-2"] });
    assert.deepEqual([board.heard(), before.length, waits()], [[], 1, before]);
  });
  await context.test("a question under the new key of a ticket no project holds stops the ready message", (inner) => {
    const board = readyBoard(inner, { reads: { members: [], keel: ["OLD-9"] } });
    board.store.saveOutsideTickets("linear", new Map([["OLD-9", { failure: null, answer: { readAt: at(READY), ticket: { issueId: "id-NEW-9", key: "NEW-9",
      url: `${LINEAR}/issue/NEW-9`, statusName: "Todo", category: "unstarted", blockedBy: [], descriptionWait: null } } }]]));
    const hour = (hours: number) => {
      commit(board.store, { connectionId: "linear", externalId: "id-NEW-9" }, { role: "open-links" }, { outcome: "read", snapshot: { links: [] } }, READY + hours * HOUR);
      board.hour(hours);
    };
    board.run.reads.policy = { ...LASTING, staleAfterMs: null };
    board.run.reads.asks = [{ ticket: "NEW-9", settledAt: null }];
    for (const hours of [0, 6, 7]) hour(hours);
    assert.equal(board.run.sent.length, 0);
    board.run.reads.asks = [];
    hour(8);
    assert.equal(board.run.sent.length, 1);
    assert.match(board.run.sent[0]!.text, /: NEW-9 \(/u);
  });
  await context.test("the hour after a ready ticket, across a restart", (inner) => {
    const board = readyBoard(inner);
    board.hour(0.5, { members: [member("CAI-2"), member("CAI-4")], keel: ["CAI-2", "CAI-4"] });
    board.hour(6);
    assert.deepEqual(board.heard(), [["crew", "CAI-2"]]);
    board.restart("send");
    for (const hours of [6.5, 6.9]) board.hour(hours);
    assert.deepEqual(board.heard(), []);
    board.hour(7);
    assert.deepEqual(board.heard(), [["crew", "CAI-4"]]);
  });
});

void test("CAI-5281: a wait that ended is forgotten, so the ticket's next wait is told after six hours as new", async (context) => {
  type Board = ReturnType<typeof readyBoard>;
  const cases: readonly Readonly<{ name: string; end: (board: Board) => Reads; again?: (board: Board) => void }>[] = [
    { name: "a lane", end: ({ run }) => { run.state.fleet = { ...run.state.fleet, roster: [ORCH, readyLane("CAI-2")] }; return PLAN; }, again: ({ run }) => { run.state.fleet = { ...run.state.fleet, roster: [ORCH] }; } },
    { name: "an open pull request", end: (board) => { board.pullRequest = "open"; return PLAN; }, again: (board) => { board.pullRequest = undefined; } },
    { name: "blocked by an open task", end: () => ({ ...PLAN, keelRows: { "CAI-2": { waitsFor: "A release." } } }) },
    { name: "finished", end: () => ({ members: [member("CAI-2", "completed")], keel: ["CAI-2"] }) },
    { name: "out of the plan", end: () => ({ members: [member("CAI-2")], keel: [] }) },
  ];
  for (const { name, end, again } of cases) await context.test(name, (inner) => {
    const board = readyBoard(inner);
    board.hour(6);
    board.hour(7, end(board));
    assert.deepEqual(board.rows().filter(({ kind }) => kind === "ready"), []);
    again?.(board);
    board.hour(8, PLAN);
    board.hour(13.9);
    assert.deepEqual(board.heard(), [["crew", "CAI-2"]]);
    for (const hours of [14, 38]) board.hour(hours);
    assert.deepEqual(board.heard(1), [["crew", "CAI-2"], ["crew", "CAI-2"], ["director", "CAI-2"]]);
  });
  await context.test("the day after a copy that may have been typed", (inner) => {
    const board = readyBoard(inner, { typed: false });
    board.run.state.fleet = { ...board.run.state.fleet, roster: [] };
    board.hour(6);
    board.run.sent[0]!.receipts.settled("possibly-written");
    board.hour(7, { members: [member("CAI-2", "completed")], keel: ["CAI-2"] });
    board.hour(8, PLAN);
    board.hour(14);
    assert.deepEqual(board.heard(), [["director", "CAI-2"], ["director", "CAI-2"]]);
  });
});

void test("CAI-5281: a ready ticket that cannot be judged is not named, keeps what was told, and its day goes on", async (context) => {
  const cases: readonly Readonly<{ name: string; doubt: (board: ReturnType<typeof readyBoard>) => Reads; }>[] = [
    { name: "a machine's lanes are not current", doubt: ({ run }) => { run.state.fleet = { ...run.state.fleet, notReporting: STALE }; return PLAN; } },
    { name: "the plan cannot be read", doubt: () => ({ ...PLAN, keelFails: true }) },
  ];
  for (const { name, doubt } of cases) await context.test(name, (inner) => {
    const board = readyBoard(inner);
    board.hour(6);
    const told = board.rows();
    board.hour(7, doubt(board));
    board.hour(31);
    assert.deepEqual([board.run.sent.length, board.rows()], [1, told]);
    board.run.state.fleet = { ...board.run.state.fleet, notReporting: new Map() };
    board.hour(32, PLAN);
    assert.deepEqual(board.heard(1), [["crew", "CAI-2"], ["director", "CAI-2"]]);
  });
});

void test("CAI-5281: a question about a ready ticket holds its notice, and one still owed waits six hours from the answer", async (context) => {
  const ask = (settled: number | null): TicketAskState[] => [{ ticket: "CAI-2", settledAt: settled === null ? null : at(READY + settled * HOUR) }];
  const cases: readonly Readonly<{ name: string; asked: number; answered: number; quiet: readonly number[]; owed: number; heard: readonly (readonly string[])[] }>[] = [
    { name: "nothing told yet", asked: 1, answered: 8, quiet: [6, 7, 8, 13.9], owed: 14, heard: [["crew", "CAI-2"]] },
    { name: "the second notice owed", asked: 20, answered: 29, quiet: [30, 34.9], owed: 35, heard: [["crew", "CAI-2"], ["director", "CAI-2"]] },
    { name: "nothing owed", asked: 32, answered: 40, quiet: [41, 46], owed: 80, heard: [] },
  ];
  for (const { name, asked, answered, quiet, owed, heard } of cases) await context.test(name, (inner) => {
    const board = readyBoard(inner);
    for (const hours of [6, 30].filter((hours) => hours < asked)) board.hour(hours);
    const before = board.run.sent.length;
    for (const hours of quiet) { board.run.reads.asks = ask(hours < answered ? null : answered); board.hour(hours); }
    assert.equal(board.run.sent.length, before);
    board.hour(owed);
    assert.deepEqual(board.heard(before), heard);
  });
  await context.test("a ticket that moves to another team, asked about under its new key", (inner) => {
    const board = readyBoard(inner, { reads: MOVED });
    leftProject(board.store);
    // Another plan names the new key, so the ticket is not outside this one's.
    directedSibling(board.store, "project-3");
    observe(board.store, "project-3", { members: [], keel: ["WEB-4"], readAt: READY });
    board.run.reads.asks = [{ ticket: "WEB-4", settledAt: null }];
    for (const hours of [0, 6, 7]) board.hour(hours);
    assert.equal(board.run.sent.length, 0);
    board.run.reads.asks = [];
    board.hour(8);
    assert.deepEqual(ticketsIn(board.run.sent[0]!.text), ["WEB-4"]);
  });
  await context.test("another ticket that waits since the same time was told", (inner) => {
    const board = readyBoard(inner, { reads: { members: IN_BOTH.members, keel: ["CAI-2", "CAI-3"] } });
    for (const hours of [6, 13.9, 14]) { board.run.reads.asks = ask(hours < 8 ? null : 8); board.hour(hours); }
    assert.deepEqual(board.heard(), [["crew", "CAI-3"], ["crew", "CAI-2"]]);
  });
  await context.test("the questions cannot be read", (inner) => {
    const board = readyBoard(inner, { reads: IN_BOTH });
    board.run.reads.asks = undefined;
    // A second project with a ready ticket shows that one round reads and reports the questions once.
    register(board.store, "project-2");
    observe(board.store, "project-2", { members: [member("CAI-9")], keel: ["CAI-9"], readAt: READY });
    board.hour(0);
    board.hour(6);
    assert.deepEqual(board.heard(), []);
    assert.deepEqual([board.run.diagnostics[0], board.run.diagnostics.length], ["Tracked work: keel notice ready ticket questions read failed: the questions could not be read", 3]);
    board.run.reads.asks = [];
    board.hour(7);
    assert.deepEqual(board.heard().sort(), [["crew", "CAI-2", "CAI-3"], ["director", "CAI-9"]]);
  });
});

void test("CAI-5281: a ticket whose pull request is merged is left out of the notice and stays in the page's waits", (context) => {
  const board = readyBoard(context);
  board.pullRequest = "merged";
  board.hour(6);
  assert.deepEqual([board.heard(), board.run.waits.answer(board.store.item(board.itemId)!, null).waits.map(({ planKey }) => planKey)], [[], ["CAI-2"]]);
});

void test("CAI-5281: a waiting notice checks each ready ticket again right before it is typed", async (context) => {
  type Board = ReturnType<typeof readyBoard>;
  const time = READY + 6 * HOUR + MINUTE;
  const status = (state: "open" | "merged") => ({ store }: Board) => {
    commit(store, issue("CAI-2"), { role: "open-links" }, { outcome: "read", snapshot: { links: [{ prRef: PR }] } }, time);
    commit(store, PR, { role: "pr-status" }, { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state, draft: false, checks: "passed", headOid: "a".repeat(40) } }, time);
  };
  const cases: readonly Readonly<{ name: string; change: (board: Board) => void; wanted: boolean }>[] = [
    { name: "nothing changed", change: () => {}, wanted: true },
    { name: "a lane", change: ({ run }) => { run.state.fleet = { ...run.state.fleet, roster: [ORCH, readyLane("CAI-2")] }; }, wanted: false },
    { name: "an open pull request", change: status("open"), wanted: false },
    { name: "a merged pull request", change: status("merged"), wanted: false },
    { name: "a question", change: ({ run }) => { run.reads.asks = [{ ticket: "CAI-2", settledAt: null }]; }, wanted: false },
    { name: "its priority dropped to Low", change: ({ store }) => observe(store, "project-1", { members: [{ ...member("CAI-2"), priorityRank: 4 }], keel: ["CAI-2"], readAt: time }), wanted: false },
    { name: "another title", change: ({ store }) => observe(store, "project-1", { members: [member("CAI-2", "unstarted", "New title")], keel: ["CAI-2"], readAt: time }), wanted: false },
    { name: "another key, in the plan too", change: ({ store }) => observe(store, "project-1", { members: [{ ...member("CAI-2"), identifier: "WEB-4" }], keel: ["WEB-4"], readAt: time }), wanted: false },
    { name: "another wait", change: ({ store, itemId }) => { store.saveReadyWaits(itemId, [{ issueRef: issue("CAI-2"), since: at(READY - HOUR), cover: null, planKey: "CAI-2" }], []); }, wanted: false },
  ];
  for (const { name, change, wanted } of cases) await context.test(name, (inner) => {
    const board = readyBoard(inner, { typed: false });
    board.hour(6);
    board.run.state.clock = time;
    change(board);
    assert.equal(board.run.sent[0]!.receipts.wanted!(), wanted);
    board.run.sent[0]!.receipts.settled("not-written");
    assert.deepEqual(board.rows(), []);
  });
});

void test("CAI-5281: with \"log\" or no value each ready notice is one line in the log and stores nothing, and \"send\" then tells the tickets as new", (context) => {
  for (const notices of ["log", "unset"] as const) {
    const board = readyBoard(context, { notices, reads: IN_BOTH });
    for (const hours of [6, 7, 30, 31, 80]) board.hour(hours);
    assert.deepEqual(board.heard(), []);
    assert.deepEqual(board.run.diagnostics.map((line) => /^Tracked work: sidecar\.readyTicketNotices is not "send", so this was not sent to (.+?): Automated notice: ready tickets with .*CAI-2/u.exec(String(line))?.[1]),
      ["orchestrator providers-orch", "orchestrator providers-orch", "the director"]);
    assert.deepEqual(board.rows().map(({ kind, issueId }) => [kind, issueId]), []);
    board.restart("send");
    board.hour(81);
    assert.deepEqual([board.heard(), board.run.diagnostics], [[["crew", "CAI-2", "CAI-3"]], []]);
  }
});

void test("CAI-5281: a ticket that waits in two plans is told by the project that holds it, else by the one tracked first", async (context) => {
  const PROJECTS = ["project-1", "project-2", "project-3"];
  type Items = Readonly<{ store: TrackedWorkStore; items: readonly string[] }>;
  const cases: readonly Readonly<{ name: string; holder: number; plans: readonly (readonly string[] | null)[]; change?: (world: Items) => void; sameTime?: true; teller: number }>[] = [
    { name: "held by the first", holder: 0, plans: [["CAI-2"], ["CAI-2"], null], teller: 0 },
    { name: "held by the second", holder: 1, plans: [["CAI-2"], ["CAI-2"], null], teller: 1 },
    { name: "held by a project without a plan", holder: 2, plans: [["CAI-2"], ["CAI-2"], null], teller: 0 },
    { name: "both tracked at the same time", holder: 2, plans: [["CAI-2"], ["CAI-2"], null], sameTime: true, teller: 1 },
    { name: "the first one abandoned", holder: 2, plans: [["CAI-2"], ["CAI-2"], null], teller: 1,
      change: ({ store, items }) => assert.equal(store.updateInputs(items[0]!, store.item(items[0]!)!.version, { abandoned: true }).kind, "updated") },
    { name: "the first one waits for another ticket", holder: 2, plans: [["CAI-9"], ["CAI-2"], null], teller: 1 },
    { name: "the first one's plan unreadable before its wait began", holder: 2, plans: [["CAI-2"], ["CAI-2"], null], teller: 1, change: ({ store, items }) => {
      observe(store, "project-1", { members: [], keel: ["CAI-2"], keelFails: true, readAt: READY + 1 });
      store.saveReadyWaits(items[0]!, [{ issueRef: issue("CAI-2"), since: null, cover: null, planKey: "CAI-2" }], []);
    } },
  ];
  for (const { name, holder, plans, change, sameTime, teller } of cases) await context.test(name, (inner) => {
    // The IDs, which order the list of projects, run against the order of registration.
    let registered = 0;
    const store = openStore(scratch(inner), { now: () => new Date(NOW + (sameTime ? 0 : registered)), newItemId: () => `item-${9 - registered++}` });
    const items = PROJECTS.map((projectId) => directedSibling(store, projectId));
    PROJECTS.forEach((projectId, index) => observe(store, projectId, { members: index === holder ? [member("CAI-2"), member("CAI-9", "backlog")] : [], ...plans[index] === null ? {} : { keel: plans[index]! } }));
    const run = harness(store, { roster: [ORCH], stamping: new Set(["mini"]) }, true, ["providers-orch"], "send");
    run.reads.policy = LASTING;
    const round = (hours: number) => {
      for (const key of ["CAI-2", "CAI-9"]) commit(store, issue(key), { role: "open-links" }, { outcome: "read", snapshot: { links: [] } }, READY + hours * HOUR);
      run.round(READY + hours * HOUR);
    };
    round(0);
    change?.({ store, items });
    round(6);
    round(7);
    const tellers = items.flatMap((itemId, index) => store.keelNotices(itemId).some(({ kind, issueId }) => kind === "ready" && issueId === "id-CAI-2") ? [index] : []);
    assert.deepEqual([tellers, run.sent.filter(({ text }) => text.includes("CAI-2")).length], [[teller], 1]);
  });
});

const PLAN_FILE = "trig-point/cairn openspec/changes/tracked-work-items/tasks.md";

/** What the host does while it runs: each project is read again at `time`, and a read that failed fails again. */
function readAgain(store: TrackedWorkStore, time: number): void {
  for (const { projectRef } of store.listItems()) {
    const project = store.readObservation(projectRef, { role: "project" });
    if ("latest" in project) {
      const { outcome, failure } = project.latest;
      const again = outcome === "failed" ? { outcome, failure } : { outcome, ...project.confirmed?.outcome === "read" ? { snapshot: project.confirmed.snapshot } : {} };
      commit(store, projectRef, { role: "project" }, again, time);
    }
    const planRead = !("latest" in project) || project.latest.outcome !== "absent";
    for (const scope of [{ role: "membership" } as const, ...planRead ? [{ role: "keel", ...KEEL_SOURCE } as const] : []]) {
      const row = store.readObservation(projectRef, scope);
      if ("latest" in row && row.latest.outcome === "failed") commit(store, projectRef, scope, { outcome: "failed", failure: row.latest.failure }, time);
    }
  }
}

/** One round's message about unreadable plans, at `run.state.clock`. */
function planRound(store: TrackedWorkStore, run: ReturnType<typeof harness>): void {
  run.notices.tellUnreadable(store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item), evaluatedAt: run.state.clock, policy: run.reads.policy, refreshIntervalMs: INTERVAL })), run.notices.pass());
}

/** A directed project per ID whose keel read failed at NOW after one good read; `hour` runs the round that long after NOW. */
function brokenPlans(context: TestContext, projects = ["project-1"], options: Readonly<{ typed?: boolean; reads?: Reads; crews?: string[]; named?: boolean }> = {}) {
  const { typed = true, reads = { members: [member("CAI-2")], keel: ["CAI-2"], keelFails: true }, crews = ["providers-orch"], named = true } = options;
  const store = storeFor(context);
  const items = projects.map((projectId) => named ? directedSibling(store, projectId) : register(store, projectId));
  for (const projectId of projects) observe(store, projectId, reads);
  const start = (startedAt = NOW) => {
    const started = harness(store, { roster: [LONER] }, typed, crews, undefined, startedAt);
    started.reads.policy = LASTING;
    return started;
  };
  const board = { run: start() };
  const hour = (hours: number) => {
    const before = board.run.sent.length;
    board.run.state.clock = NOW + hours * HOUR;
    readAgain(store, board.run.state.clock);
    planRound(store, board.run);
    return board.run.sent.slice(before).map(({ text }) => text);
  };
  hour(1);
  return Object.assign(board, { store, items, hour, restart: (startedAt?: number) => { board.run = start(startedAt); } });
}

/** A project is tracked at the real time, so one never read well counts from then, not from NOW. */
const trackedAt = (store: TrackedWorkStore, itemId: string) => (Date.parse(store.item(itemId)!.registeredAt) - NOW) / HOUR;

void test("CAI-6921: the director hears of a plan that could not be read a day after its last good read, once, also after a restart", (context) => {
  const board = brokenPlans(context);
  assert.deepEqual(board.hour(24 - 1 / 60), []);
  assert.deepEqual(board.hour(24), [`Automated notice: Harborwall could not read the plan of 1 project for a day. Keel not read: source-error, for Board project-1 (${PLAN_FILE}).`]);
  assert.deepEqual(board.run.sent[0]!.target, DIRECTOR);
  assert.deepEqual([board.hour(26), board.hour(300)], [[], []]);
  board.restart();
  assert.deepEqual([board.hour(301), board.hour(303)], [[], []]);
});

void test("CAI-6921: after a good read the next failure is a new one, seen by a round or not", async (context) => {
  for (const seen of [true, false]) await context.test(seen ? "seen" : "not seen", (inner) => {
    const board = brokenPlans(inner);
    board.hour(24);
    observe(board.store, "project-1", { members: [member("CAI-2")], keel: ["CAI-2"], readAt: NOW + 30 * HOUR });
    if (seen) assert.deepEqual([board.hour(30), board.store.keelNotices(board.items[0]!)], [[], []]);
    observe(board.store, "project-1", { members: [member("CAI-2")], keel: ["CAI-2"], keelFails: true, readAt: NOW + 31 * HOUR });
    assert.deepEqual([board.hour(32), board.hour(54).length, board.hour(55).length], [[], 0, 1]);
  });
});

void test("CAI-6921: which plans count, since when and with which reason", async (context) => {
  const members = [member("CAI-2")];
  const cases: readonly Readonly<{ name: string; reads: Reads; reason?: string; plan?: false; neverRead?: true; asleep?: true; change?: (store: TrackedWorkStore, itemId: string) => void }>[] = [
    { name: "never read well", reads: { members, keelFails: true }, reason: "Keel not read: source-error", neverRead: true },
    { name: "the issue list failed", reads: { members, keel: ["CAI-2"], membershipFails: true }, reason: "Issue list not read: source-error" },
    { name: "the issue list never read, the plan read well", reads: { members, keel: ["CAI-2"], membershipNeverRead: true, membershipFails: true }, reason: "Issue list not read: source-error", neverRead: true },
    { name: "a plan link that makes no sense", reads: { members, keelLinkUnreadable: true }, reason: "Keel link is not an OpenSpec change on GitHub", plan: false, neverRead: true },
    { name: "failed just before the host slept through the day", reads: { members, keel: ["CAI-2"], keelFails: true }, reason: "Keel not read: source-error", asleep: true },
    { name: "a readable plan", reads: { members, keel: ["CAI-2"] } },
    { name: "no plan", reads: { members, membershipFails: true } },
    { name: "the project is not found any more", reads: { members, keel: ["CAI-2"], linked: true }, reason: "Project not found",
      change: (store) => commit(store, { connectionId: "linear", externalId: "project-1" }, { role: "project" }, { outcome: "absent" }, NOW + 1) },
    { name: "the project is gone after its plan read failed", reads: { members, keel: ["CAI-2"], linked: true, keelFails: true }, reason: "Project not found",
      change: (store) => commit(store, { connectionId: "linear", externalId: "project-1" }, { role: "project" }, { outcome: "absent" }, NOW + 2) },
    { name: "a failure stored before a second sleep", reads: { members, keel: ["CAI-2"] }, reason: "Keel not read: source-error", asleep: true,
      change: (store) => commit(store, { connectionId: "linear", externalId: "project-1" }, { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "source-error" }, NOW + 30 * HOUR) },
    { name: "the project read failed", reads: { members, keel: ["CAI-2"], linked: true }, reason: "Project not read: source-error",
      change: (store) => commit(store, { connectionId: "linear", externalId: "project-1" }, { role: "project" }, { outcome: "failed", failure: "source-error" }, NOW + 1) },
    { name: "a plan that is not merged", reads: { members }, change: (store) => commit(store, { connectionId: "linear", externalId: "project-1" }, { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "keel-not-found" }, NOW) },
    { name: "a plan ref that is not found", reads: { members }, neverRead: true, change: (store) => commit(store, { connectionId: "linear", externalId: "project-1" }, { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "keel-ref-not-found" }, NOW) },
    { name: "abandoned", reads: { members, keelFails: true }, change: (store, itemId) => assert.equal(store.updateInputs(itemId, store.item(itemId)!.version, { abandoned: true }).kind, "updated") },
  ];
  for (const { name, reads, reason, plan, neverRead, asleep, change } of cases) await context.test(name, (inner) => {
    const keeled = name !== "no plan" && reads.keelLinkUnreadable === undefined && reads.linked === undefined;
    const store = storeFor(inner);
    const itemId = register(store, "project-1", keeled);
    assert.equal(store.setOrchestratorName(itemId, "providers-orch").kind, "saved");
    observe(store, "project-1", reads);
    change?.(store, itemId);
    const run = harness(store);
    const from = neverRead ? trackedAt(store, itemId) : 0;
    run.reads.policy = LASTING;
    const round = (hours: number, reading = true) => {
      run.state.clock = NOW + hours * HOUR;
      if (reading) readAgain(store, run.state.clock);
      planRound(store, run);
    };
    const day = Math.max(from, 0) + 24;
    if (asleep) { round(48, false); round(50, false); assert.equal(run.sent.length, 0); }
    else { round(day - 3); round(day - 1); assert.equal(run.sent.length, 0); }
    round(asleep ? 51 : day);
    assert.deepEqual(run.sent.map(({ text }) => text), reason === undefined ? []
      : [`Automated notice: Harborwall could not read the plan of 1 project for a day. ${reason}, for Board project-1${plan === false ? "" : ` (${PLAN_FILE})`}.`]);
  });
});

void test("CAI-6921: only a project of a directed crew is told of, and none while the host has just started or the crew cannot be told", (context) => {
  assert.deepEqual(brokenPlans(context, ["project-1"], { crews: ["other-orch"] }).hour(24), []);
  const unnamed = brokenPlans(context, ["project-1"], { named: false });
  unnamed.run.state.fleet = { ...unnamed.run.state.fleet, notReporting: STALE };
  assert.deepEqual(unnamed.hour(24), []);
  const fresh = brokenPlans(context);
  fresh.restart(NOW + 24 * HOUR - KEEL_NOTICE_STARTUP_GRACE_MS + MINUTE);
  assert.deepEqual(fresh.hour(24), []);
  assert.deepEqual([fresh.hour(24.1), fresh.hour(25).length, fresh.hour(25.1).length], [[], 0, 1]);
});

void test("CAI-6921: the projects of one round share a message by reason, ten at most, one message an hour", (context) => {
  const ids = Array.from({ length: 12 }, (_, index) => `project-${index + 10}`);
  const board = brokenPlans(context, ids);
  // Six of each reason, so whichever ten are named, both reasons are among them.
  for (const projectId of ids.slice(6)) observe(board.store, projectId, { members: [member("CAI-2")], keel: ["CAI-2"], membershipFails: true, readAt: NOW + 1 });
  const [first, ...rest] = board.hour(25);
  assert.equal(rest.length, 0);
  assert.match(first!, /^Automated notice: Harborwall could not read the plan of 12 projects for a day\. /u);
  assert.equal(first!.match(/Keel not read: source-error/gu)!.length, 1);
  assert.equal(first!.match(/Issue list not read: source-error/gu)!.length, 1);
  assert.equal(first!.match(/Board project-/gu)!.length, 10);
  assert.ok(first!.endsWith(" 2 more are named in a later notice."), first);
  assert.deepEqual(board.hour(25.9), []);
  assert.equal(board.hour(26)[0]!.match(/Board project-/gu)!.length, 2);
});

void test("CAI-6921: a waiting message is withdrawn when a named project's plan is readable, abandoned or no longer directed", async (context) => {
  const crews = ["providers-orch"];
  const cases: readonly Readonly<{ name: string; change: (board: ReturnType<typeof brokenPlans>) => void; wanted: boolean }>[] = [
    { name: "as it was", change: () => {}, wanted: true },
    { name: "read again", change: ({ store }) => observe(store, "project-2", { members: [member("CAI-2")], keel: ["CAI-2"], readAt: NOW + 24 * HOUR }), wanted: false },
    { name: "abandoned", change: ({ store, items }) => assert.equal(store.updateInputs(items[1]!, store.item(items[1]!)!.version, { abandoned: true }).kind, "updated"), wanted: false },
    { name: "not directed", change: ({ store, items }) => assert.equal(store.setOrchestratorName(items[1]!, "other-orch").kind, "saved"), wanted: false },
  ];
  for (const { name, change, wanted } of cases) await context.test(name, (inner) => {
    const board = brokenPlans(inner, ["project-1", "project-2"], { typed: false, crews });
    board.hour(24);
    change(board);
    assert.equal(board.run.sent[0]!.receipts.wanted!(), wanted);
  });
});

void test("CAI-6921: possibly typed is due again a day later, also after a restart, and refused changes nothing", (context) => {
  const possibly = brokenPlans(context, ["project-1"], { typed: false });
  possibly.hour(24);
  possibly.run.sent[0]!.receipts.settled("possibly-written");
  possibly.restart();
  assert.deepEqual([possibly.hour(46).length, possibly.hour(47.9).length, possibly.hour(48).length], [0, 0, 1]);
  const refused = brokenPlans(context, ["project-1"], { typed: false });
  refused.hour(24);
  refused.run.sent[0]!.receipts.settled("not-written");
  assert.deepEqual(refused.store.keelNotices(refused.items[0]!), []);
  assert.deepEqual([refused.hour(24).length, refused.hour(24.25).length], [0, 1]);
});

void test("CAI-6921: the rounds about tickets keep the record of a told plan", (context) => {
  const board = brokenPlans(context, ["project-1"], { reads: { members: [member("CAI-2")], keel: [] } });
  const itemId = board.items[0]!;
  assert.equal(board.store.saveKeelNotices(itemId, [{ kind: "plan", issueId: "", outsideSince: at(NOW), crew: null, toldTimes: 0, directorToldAt: at(NOW + DAY), lastNoticeAt: null }]).kind, "saved");
  board.run.round(READY);
  assert.deepEqual(board.store.keelNotices(itemId).map(({ kind }) => kind), ["plan"]);
});

void test("CAI-6921: a message about plans that throws is logged, and the sweep goes on", async (context) => {
  const store = storeFor(context);
  directedSibling(store, "project-1");
  const refuse = () => Promise.reject(new Error("no read in this sweep"));
  const registry = new TrackerDriverRegistry(new Map<string, TrackerDriver>([["linear", { refreshIntervalMs: INTERVAL, readMembership: refuse, readLinks: refuse, readInitiative: refuse }]]));
  const policies = new Map([["linear", POLICY]]);
  const timers: { delayMs: number; callback: () => void }[] = [];
  const diagnostics: unknown[] = [];
  const throwing = Object.assign(Object.create(KeelNotices.prototype) as KeelNotices, { pass: () => ({}), evaluate: () => {}, tellUnreadable: () => { throw new Error("boom"); } });
  const refresher = new TrackedWorkRefresher({ store, registry, policies, now: () => new Date(READY), notices: throwing, diagnostics: (message) => diagnostics.push(message),
    schedule: (delayMs, callback) => { timers.push({ delayMs, callback }); return () => {}; } });
  refresher.reconcile(registry, policies);
  timers.splice(0).filter(({ delayMs }) => delayMs === INTERVAL / SWEEP_TICKS_PER_INTERVAL).forEach(({ callback }) => callback());
  await refresher.idle();
  await refresher.stop();
  assert.deepEqual(diagnostics.filter((line) => String(line).includes("boom")), ["Tracked work: notice about unreadable plans failed: boom"]);
});

void test("CAI-6921: the round that a sweep starts ends with the message about unreadable plans", async (context) => {
  const store = storeFor(context);
  directedSibling(store, "project-1");
  observe(store, "project-1", { members: [member("CAI-2")], keel: ["CAI-2"], keelFails: true });
  const run = harness(store);
  run.state.clock = NOW + DAY - HOUR;
  planRound(store, run);
  assert.equal(run.sent.length, 0);
  readAgain(store, NOW + DAY);
  run.state.clock = NOW + DAY;
  const refuse = () => Promise.reject(new Error("no read in this sweep"));
  const registry = new TrackerDriverRegistry(new Map<string, TrackerDriver>([["linear", { refreshIntervalMs: INTERVAL, readMembership: refuse, readLinks: refuse, readInitiative: refuse }]]));
  const policies = new Map([["linear", POLICY]]);
  const timers: { delayMs: number; callback: () => void }[] = [];
  const refresher = new TrackedWorkRefresher({ store, registry, policies, now: () => new Date(NOW + DAY), notices: run.notices,
    schedule: (delayMs, callback) => { timers.push({ delayMs, callback }); return () => {}; } });
  refresher.reconcile(registry, policies);
  timers.splice(0).filter(({ delayMs }) => delayMs === INTERVAL / SWEEP_TICKS_PER_INTERVAL).forEach(({ callback }) => callback());
  await refresher.idle();
  await refresher.stop();
  assert.deepEqual(run.sent.map(({ target, text }) => [target, text.includes("could not read the plan of 1 project")]), [[DIRECTOR, true]]);
});

void test("CAI-6921: a failure is told only after rounds have seen it for an hour, after a wake and again after a restart", async (context) => {
  for (const name of ["wake", "restart"] as const) await context.test(name, (inner) => {
    const board = brokenPlans(inner, ["project-1"], { reads: { members: [member("CAI-2")], keel: ["CAI-2"] } });
    board.hour(2);
    commit(board.store, { connectionId: "linear", externalId: "project-1" }, { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "source-error" }, NOW + 30 * HOUR);
    assert.deepEqual([board.hour(30), board.hour(30.9)], [[], []]);
    if (name === "restart") board.restart(NOW + 30.8 * HOUR);
    assert.equal(board.hour(31).length, name === "wake" ? 1 : 0);
    if (name === "restart") assert.equal(board.hour(32).length, 1);
  });
});

void test("CAI-6921: a changed link counts from the newest good read of any plan of the project", (context) => {
  const board = brokenPlans(context, ["project-1"], { reads: { members: [member("CAI-2")], keel: ["CAI-2"] } });
  observe(board.store, "project-1", { members: [member("CAI-2")], keel: ["CAI-2"], readAt: NOW + 100 * HOUR });
  const itemId = board.items[0]!;
  const changed = { ...KEEL_SOURCE, changeId: "another-change" };
  assert.equal(board.store.updateInputs(itemId, board.store.item(itemId)!.version, { keelSource: changed }).kind, "updated");
  commit(board.store, { connectionId: "linear", externalId: "project-1" }, { role: "keel", ...changed }, { outcome: "failed", failure: "source-error" }, NOW + 101 * HOUR);
  assert.deepEqual([board.hour(101), board.hour(103)], [[], []]);
  commit(board.store, { connectionId: "linear", externalId: "project-1" }, { role: "keel", ...changed }, { outcome: "failed", failure: "source-error" }, NOW + 124 * HOUR);
  assert.equal(board.hour(124).length, 1);
});

void test("CAI-6921: a message about a plan holds back no notice about the project's tickets", (context) => {
  const board = brokenPlans(context, ["project-1"], { reads: { members: [member("CAI-2")], keel: [], membershipFails: false } });
  commit(board.store, { connectionId: "linear", externalId: "project-1" }, { role: "project" }, { outcome: "failed", failure: "source-error" }, NOW + 25 * HOUR);
  assert.deepEqual([board.hour(25).length, board.hour(26).length], [0, 1]);
  observe(board.store, "project-1", { members: [member("CAI-2")], keel: [], readAt: NOW + 26 * HOUR });
  board.run.evaluate(NOW + 26 * HOUR + MINUTE);
  assert.equal(board.run.sent.length, 2);
});

