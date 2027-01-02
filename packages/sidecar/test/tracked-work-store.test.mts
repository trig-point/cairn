import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DEPLOY_RECORD_CONNECTION_ID, type EvidenceRole, type ExternalRef, type Observation, type RefreshResult, type RefreshScope, type ScopeFor, type SourceSnapshot } from "@cairn/contract/tracked-work";
import { KEEL_SNAPSHOT, KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";
import { BOARD_RECORD_KEEP_MS, type BoardEnd, type BoardFinding, type BoardPass, type BoardSubject } from "../src/tracked-work-board-record.ts";
import type { BoardAnswer } from "../src/tracked-work-board-step.ts";
import type { ListedProject } from "../src/tracked-work-drivers.ts";
import { buildTrackedWorkPage } from "../src/tracked-work-page.ts";
import { BoardPasses } from "../src/tracked-work-board-pass.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { PR_STATUS_INTERVAL_MS } from "../src/tracked-work-limits.ts";
import { MIGRATIONS, MIRROR_COLUMNS, TrackedWorkStore, type RefreshTicket, type StoredObservation, type TrackedWorkDatabase, type TrackedWorkStoreOptions } from "../src/tracked-work-store.ts";
import { fleetOf, host } from "./support/tracked-work-board-host.mts";
import { boardRestReason, startAgentRests } from "../src/agent-rests.ts";
import type { FeedMessageListener } from "../src/feed/types.ts";
import type { AgentStateMessage } from "@cairn/contract";

const ref = (externalId: string, connectionId = "linear-work"): ExternalRef => ({ connectionId, externalId });
const at = (minute: number): string => `2026-12-05T10:${String(minute).padStart(2, "0")}:00.000Z`;
const doneCheck = { kind: "merged-prs" } as const;
const registration = (externalId: string, connectionId?: string) => ({ projectRef: ref(externalId, connectionId), words: "Ship the board", tier: "now", doneCheck });
const completion = (sequence: number, minute = sequence) => ({ sourceChangedAt: at(0), sequence, startedAt: at(minute) });
const read = <Role extends EvidenceRole>(snapshot: SourceSnapshot<Role>, minute = 30): RefreshResult<Role> => ({ outcome: "read", snapshot, readAt: at(minute), sourceChangedAt: at(minute) });
const failed = { outcome: "failed", failure: "Source timed out", readAt: at(40) } as const;
const absent = { outcome: "absent", readAt: at(41), sourceChangedAt: null } as const;
const merged = { repositoryRef: ref("cairn", "github"), state: "merged", deliveredRevision: "6a11155" } as const;
const open = { repositoryRef: ref("cairn", "github"), state: "open" } as const;
const pr7 = ref("7", "github");
const project = { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" } as const;
const completedMember: SourceSnapshot<"membership">["members"][number] = {
  issueRef: ref("ISSUE-1"), presence: "present", identifier: "CAI-1", title: "Read the board", url: "https://linear.app/cairn/issue/CAI-1",
  teamId: "team", workflowStateId: "done", workflowStateName: "Done", category: "completed",
  priorityRank: 1, transitions: [], blockedBy: [], sourceChangedAt: at(0), completedAt: at(0),
};

function stored<Role extends EvidenceRole>(observation: Observation<Role>): StoredObservation<Role> {
  assert.ok("latest" in observation);
  return observation;
}

function scratch(context: TestContext, close?: () => void): string {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-store-"));
  context.after(() => { close?.(); rmSync(directory, { recursive: true, force: true }); });
  return join(directory, "state", "tracked-work.sqlite");
}

function openStore(path: string, options: TrackedWorkStoreOptions = {}): TrackedWorkStore {
  const opened = TrackedWorkStore.open(path, options);
  assert.equal(opened.kind, "opened");
  return opened.store;
}

const checkPull = ref("trig-point/cairn#7", "github");
const checkHead = "a".repeat(40);
const checkSnapshot = { repositoryRef: ref("trig-point/cairn", "github"), state: "open", draft: false, headOid: checkHead } as const;
function checkRead(store: TrackedWorkStore, minute: number, checks: SourceSnapshot<"pr-status">["checks"],
  checksActivity?: SourceSnapshot<"pr-status">["checksActivity"], overrides: Partial<SourceSnapshot<"pr-status">> = {}, pull = checkPull) {
  const result = read<"pr-status">({ ...checkSnapshot, checks,
    ...checksActivity === undefined ? {} : { checksActivity, wakeResult: checks === "pending" ? "unknown" : checks }, ...overrides }, minute);
  return store.commitRefresh(begin(store, pull, { role: "pr-status" }, minute), result);
}

void test("a migrated head is baseline and a later running episode survives restart", context => {
  let store: TrackedWorkStore | undefined;
  const path = scratch(context, () => store?.close());
  store = openStore(path);
  checkRead(store, 0, "passed");
  store.close();
  store = undefined;
  const old = new DatabaseSync(path);
  old.exec(`DROP TABLE agent_rests; DROP TABLE agent_rest_gaps; DROP TABLE agent_rest_sightings;
    DROP INDEX board_entries_open_ticket; DROP INDEX observations_rest_pull;
    DROP TABLE pr_check_episodes; DROP TABLE pr_check_wakes; PRAGMA user_version = 22`);
  old.close();
  store = openStore(path);
  assert.deepEqual(checkRead(store, 1, "passed", "idle"), { kind: "accepted" });
  assert.deepEqual(checkRead(store, 3, "passed", "idle"), { kind: "accepted" }, "the upgrade baseline gives no wake");
  const rerun = checkRead(store, 7, "pending", "running");
  assert.equal(rerun.kind === "accepted" && rerun.checkEvent?.kind, "restarted");
  store.close();
  store = openStore(path);
  assert.deepEqual(checkRead(store, 9, "passed", "idle"), { kind: "accepted" });
  const accepted = checkRead(store, 9 + PR_STATUS_INTERVAL_MS / 60_000, "passed", "idle", {}, ref("TRIG-POINT/Cairn-former-name#7", "another"));
  assert.equal(accepted.kind === "accepted" && accepted.checkEvent?.kind === "wake" && accepted.checkEvent.result, "passed");
});

void test("rest recording waits for open work and a finished background run", context => {
  const store = openStore(scratch(context));
  const base = Date.parse(at(0));
  const limit = 15 * 60_000;
  let now = base;
  let eligible = false;
  let listener: FeedMessageListener | undefined;
  let list: ((node: string) => void) | undefined;
  const errors: unknown[] = [];
  const journal = startAgentRests({ store: store.agentRests, now: () => now, limit,
    feed: { absenceProvenFor: () => true, subscribe: callback => { listener = callback; return () => { listener = undefined; }; },
      onRosterComplete: callback => { list = callback; return () => { list = undefined; }; } },
    shellExpired: () => false, onError: error => errors.push(error), decide: () => eligible ? "no-reason-known" : undefined });
  context.after(() => { journal.close(); store.close(); });
  const message: AgentStateMessage = { type: "agent.state", agentId: "agent", agentKind: "muse", sessionId: "muse-session", name: "test-agent",
    paneId: "pane", occurrenceId: "agent-occurrence", parentAgentId: null, questionId: null, state: "waiting" };
  const nodeId = "test-machine";
  const emit = (changes: Partial<AgentStateMessage>) => { assert.ok(listener); listener({ nodeId, message: { ...message, ...changes } }); };
  const readRest = (state: "all" | "ended" | "open" = "all") => store.agentRests.read(base, now + 1, state);
  emit({});
  assert.ok(list);
  list(nodeId);
  now += limit + 1;
  journal.pass();
  assert.deepEqual(readRest().rests, []);
  eligible = true;
  emit({ activeRun: { label: "background", startedAt: new Date(now).toISOString() } });
  now += limit * 2;
  journal.pass();
  assert.deepEqual(readRest().rests, []);
  emit({});
  const start = now;
  journal.act(nodeId, message.occurrenceId, "notified-parent");
  now += limit;
  journal.pass();
  assert.deepEqual(readRest().rests, []);
  now += 1;
  journal.pass();
  assert.deepEqual(readRest("open").counts, { "no-reason-known": 1 });
  emit({ state: "unknown", unknownReason: "screen-pending" });
  assert.equal(readRest("open").rests.length, 1);
  emit({ state: "running" });
  const ended = readRest("ended").rests;
  assert.equal(ended.length, 1);
  assert.deepEqual(ended.map(rest => [rest.node, rest.name, rest.start, rest.end, rest.actions]), [[nodeId, message.name, start, now, ["notified-parent"]]]);
  const reads = context.mock.method(store.agentRests, "current");
  for (const name of ["working", "still working", "working again"]) emit({ state: "running", name });
  const workingReads = reads.mock.callCount();
  emit({ lastTurn: { id: "turn-one", at: new Date(now).toISOString() } });
  now += limit + 1;
  journal.pass();
  emit({ lastTurn: { id: "turn-two", at: new Date(now).toISOString() } });
  assert.deepEqual(readRest("ended").rests.map(rest => rest.end), [start + limit + 1, now]);
  const beforeDrop = now;
  now += 10 * 60_000;
  list(nodeId);
  assert.ok(listener);
  listener({ nodeId, message: { type: "agent.feed.status", status: "feed-unavailable" } });
  const cut = now;
  now += 30_000;
  emit({ lastTurn: { id: "turn-two", at: new Date(beforeDrop).toISOString() } });
  list(nodeId);
  now += 5 * 60_000;
  journal.pass();
  assert.deepEqual(readRest("open").rests, []);
  now += 60_000;
  journal.pass();
  assert.deepEqual(readRest("open").rests.map(rest => rest.start), [beforeDrop]);
  assert.deepEqual(readRest().unseen, [{ node: nodeId, start: cut, end: cut + 30_000 }]);
  assert.equal(workingReads, 0);
  assert.deepEqual(errors, []);
});

void test("rest recording keeps a continuing rest through restart and marks unseen time", context => {
  const path = scratch(context);
  let tracked = openStore(path);
  context.after(() => tracked.close());
  const agent = { node: "test-machine", agent: "lane", name: "test-lane", turn: "one" };
  const present = new Map([[agent.agent, agent.turn]]);
  const start = Date.parse(at(0));
  const lastSeen = Date.parse(at(18));
  const restored = Date.parse(at(24));
  const id = tracked.agentRests.begin(agent, start);
  tracked.agentRests.sight(agent.node, lastSeen, true, present);
  tracked.agentRests.qualify(id, "checks-running");
  tracked.close();
  tracked = openStore(path);
  const record = tracked.agentRests;
  record.restart();
  assert.deepEqual(record.read(start, restored).unseen, [{ node: agent.node, start: lastSeen, end: restored }]);
  record.sight(agent.node, restored, true, new Map([[agent.agent, null]]));
  record.qualify(id, "checks-finished");
  assert.deepEqual(record.read(start, restored, "open").rests.map(({ id: restId, reason }) => [restId, reason]), [[id, "checks-running"]]);
  record.lost(agent.node, restored);
  assert.equal(record.read(start, restored + 1, "ended").rests[0]?.end, restored);
  assert.deepEqual(record.read(restored, restored + 1).unseen, [{ node: agent.node, start: restored, end: restored + 1 }]);
  assert.deepEqual(record.read(restored, restored + 1, "open").rests, []);
  record.sight(agent.node, restored + 1, true, new Map());
  assert.equal(record.read(start, restored + 2, "ended").rests[0]?.end, restored);
  record.prune(restored + 30 * 24 * 60 * 60_000);
  assert.deepEqual(record.read(start, restored + 1).rests, []);
});

void test("rest reasons read only a readable ticket stop and the settled check head", context => {
  const path = scratch(context);
  const store = openStore(path);
  context.after(() => store.close());
  savePass(store, 1, { answers: [finding("CAI-1", stopOf("CAI-1"), 1), finding("CAI-2", stopOf("CAI-2", "tickets-not-read"), 1)] });
  assert.deepEqual(["CAI-1", "CAI-2", "CAI-3"].map(ticket => boardRestReason(store.agentRests.boardStop(ticket))), ["draft", undefined, undefined]);
  rawSql(path, "UPDATE board_entries SET answer = '{' WHERE ticket_key = 'CAI-1'");
  assert.equal(boardRestReason(store.agentRests.boardStop("CAI-1")), undefined);
  checkRead(store, 2, "pending", "running");
  checkRead(store, 3, "passed", "idle");
  assert.equal(store.agentRests.checksSettled(checkPull.externalId, checkHead), false);
  checkRead(store, 5, "passed", "idle");
  assert.equal(store.agentRests.checksSettled(checkPull.externalId, checkHead), true);
  assert.equal(store.agentRests.checksSettled(checkPull.externalId, "f".repeat(40)), false);
});

void test("check readings produce one wake per finished run", context => {
  const store = openStore(scratch(context, () => store.close()));
  const draft = { headOid: "b".repeat(40), draft: true, wakeResult: "failed" } as const;
  const rows = [
    [1, "pending", "running", { wakeResult: "failed" }, undefined],
    [3, "failed", "idle", {}, undefined],
    [5, "failed", "idle", {}, "failed"],
    [7, "pending", "running", {}, undefined],
    [9, "passed", "idle", {}, undefined],
    [11, "passed", "idle", {}, "passed"],
    [12, "passed", "idle", {}, undefined],
    [13, "pending", "running", draft, undefined],
    [27, "pending", "running", draft, undefined],
    [28, "pending", "running", draft, "failed"],
    [30, "failed", "idle", { headOid: "b".repeat(40), draft: true }, undefined],
    [32, "failed", "idle", { headOid: "b".repeat(40), draft: true }, undefined],
    [34, "passed", "idle", { headOid: "b".repeat(40) }, undefined],
    [36, "passed", "idle", { headOid: "b".repeat(40) }, "passed"],
    [38, "none", "idle", { headOid: "c".repeat(40) }, undefined],
    [40, "failed-read", undefined, {}, undefined],
    [42, "none", "idle", { headOid: "c".repeat(40) }, undefined],
    [44, "none", "idle", { headOid: "c".repeat(40) }, "none"],
    [46, "unknown", "idle", { headOid: "d".repeat(40) }, undefined],
    [48, "unknown", "idle", { headOid: "d".repeat(40) }, "unknown"],
  ] as const;
  for (const [minute, checks, activity, snapshot, expected] of rows) {
    const result = checks === "failed-read"
      ? store.commitRefresh(begin(store, checkPull, { role: "pr-status" }, minute), { ...failed, readAt: at(minute) })
      : checkRead(store, minute, checks, activity, snapshot);
    assert.equal(result.kind, "accepted");
    assert.equal(result.checkEvent?.kind === "wake" ? result.checkEvent.result : undefined, expected, at(minute));
  }
});

void test("a failed wake write keeps its status and pending wakes survive closure and expiry", context => {
  const path = scratch(context, () => { raw.close(); store.close(); });
  const store = openStore(path);
  const raw = new DatabaseSync(path);
  checkRead(store, 3, "passed", "idle");
  raw.exec("CREATE TRIGGER reject_wake BEFORE INSERT ON pr_check_wakes BEGIN SELECT RAISE(ABORT, 'wake rejected'); END");
  const refused = checkRead(store, 5, "passed", "idle");
  assert.equal(refused.kind, "accepted");
  assert.match(refused.kind === "accepted" ? String(refused.checkError) : "", /wake rejected/u);
  assert.equal(stored(store.readObservation(checkPull, { role: "pr-status" })).latest.readAt, at(5));
  assert.equal(raw.prepare("SELECT count(*) AS count FROM pr_check_wakes").get()?.count, 0);
  raw.exec("DROP TRIGGER reject_wake");
  assert.equal(checkRead(store, 7, "passed", "idle").kind, "accepted");
  store.commitRefresh(begin(store, checkPull, { role: "pr-status" }, 8), { ...failed, readAt: at(8) });
  const cutoff = Date.parse("2026-12-12T10:08:00.000Z");
  const count = (table: "pr_check_episodes" | "pr_check_wakes") => raw.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count;
  store.pruneCheckEpisodes(cutoff);
  assert.equal(count("pr_check_episodes"), 1, "exactly seven days is still kept");
  assert.equal(count("pr_check_wakes"), 1);
  store.pruneCheckEpisodes(cutoff + 1);
  assert.equal(count("pr_check_episodes"), 0);
  assert.equal(count("pr_check_wakes"), 0);
  checkRead(store, 9, "failed", "idle");
  checkRead(store, 11, "failed", "idle");
  checkRead(store, 12, "failed", "idle", { state: "closed" });
  assert.equal(count("pr_check_episodes"), 0);
  checkRead(store, 13, "pending", "running");
  const mergeScope = { role: "merge", memberRef: completedMember.issueRef, completion: completion(1), linkGeneration: 1 } as const;
  store.commitRefresh(begin(store, checkPull, mergeScope, 15), read<"merge">({ ...merged, repositoryRef: checkSnapshot.repositoryRef }, 15));
  assert.equal(count("pr_check_episodes"), 0);
  assert.deepEqual(raw.prepare("SELECT result, head FROM pr_check_wakes ORDER BY episode").all().map(row => [row.result, row.head]),
    [["failed", checkHead]]);
});

void test("the first onMerge observation stays until cleared", (context) => {
  let activeStore: TrackedWorkStore | undefined;
  const path = scratch(context, () => activeStore?.close());
  const projectRef = ref("project");
  const store = activeStore = openStore(path);
  assert.equal(store.moveWorkflowSince(projectRef), null);
  store.recordMoveWorkflow(projectRef, at(5));
  store.recordMoveWorkflow(projectRef, at(6));
  store.close();
  activeStore = undefined;
  const reopened = activeStore = openStore(path);
  assert.equal(reopened.moveWorkflowSince(projectRef), at(5));
  reopened.recordMoveWorkflow(projectRef, null);
  assert.equal(reopened.moveWorkflowSince(projectRef), null);
  reopened.recordMoveWorkflow(projectRef, at(7));
  assert.equal(reopened.moveWorkflowSince(projectRef), at(7));
  const now = Date.parse(at(8));
  assert.equal(reopened.saveTicketMove({ issue: ref("issue"), trigger: "merge", pullRequest: pr7, projectId: projectRef.externalId,
    ticketKey: "EXAMPLE-1", mergedAt: at(6), revision: "1234567", state: { kind: "pending", since: now, failure: null } }), true);
  assert.equal(reopened.hasPendingTicketMoves(projectRef, now, 1000), false);
});

void test("ticket moves retain sent and settled outcomes after restart and project removal", (context) => {
  let activeStore: TrackedWorkStore | undefined;
  const path = scratch(context, () => activeStore?.close());
  const store = activeStore = openStore(path);
  const id = itemId(store.register(registration("project")));
  const move = {
    issue: ref("issue"), trigger: "merge", pullRequest: pr7, projectId: "project", ticketKey: "EXAMPLE-1",
    mergedAt: at(10), revision: "1234567", state: { kind: "sent", targetId: "waiting", since: Date.parse(at(12)), sourceAt: Date.parse(at(11)), failure: null },
  } as const;
  assert.equal(store.ticketMoveState(move), undefined);
  assert.equal(store.saveTicketMove(move), true);
  store.close();
  activeStore = undefined;
  const reopened = activeStore = openStore(path);
  assert.deepEqual(reopened.ticketMoveState(move), move.state);
  const settled = { kind: "settled", outcome: "target", targetId: move.state.targetId } as const;
  assert.equal(reopened.saveTicketMove({ ...move, state: settled }), true);
  reopened.remove(id);
  assert.equal(reopened.saveTicketMove({ ...move, projectId: "new-project" }), false);
  assert.deepEqual(reopened.projectTicketMoves(ref("project")), [{ ...move, state: settled }]);
  assert.equal(reopened.saveTicketMove({ ...move, pullRequest: ref("8", "github") }), true);
});

void test("ticket move writes leave both tables unchanged while the database is busy", (context) => {
  let activeStore: TrackedWorkStore | undefined;
  let activeHolder: DatabaseSync | undefined;
  const path = scratch(context, () => {
    try { activeHolder?.close(); } finally { activeStore?.close(); }
  });
  const store = activeStore = openStore(path, { busyTimeoutMs: 0 });
  const holder = activeHolder = new DatabaseSync(path);
  const projectRef = ref("project");
  const move = { issue: ref("issue"), trigger: "merge", pullRequest: pr7, projectId: projectRef.externalId, ticketKey: "EXAMPLE-1",
    mergedAt: at(10), revision: "1234567", state: { kind: "pending", since: Date.parse(at(10)), failure: null } } as const;
  assert.equal(store.recordMoveWorkflow(projectRef, at(5)), true);
  holder.exec("BEGIN IMMEDIATE");
  try {
    assert.equal(store.recordMoveWorkflow(projectRef, null), false);
    assert.equal(store.recordMoveWorkflow(ref("other-project"), at(5)), false);
    assert.equal(store.saveTicketMove(move), false);
    assert.equal(store.moveWorkflowSince(projectRef), at(5));
    assert.equal(store.ticketMoveState(move), undefined);
  } finally {
    holder.exec("ROLLBACK");
  }
  assert.equal(store.saveTicketMove(move), true);
});

function begin<Scope extends RefreshScope>(store: TrackedWorkStore, subject: ExternalRef, scope: Scope, minute = 1): RefreshTicket<Scope["role"]> {
  const begun = store.beginRefresh(subject, scope, at(minute));
  assert.equal(begun.kind, "begun");
  return begun.ticket;
}

function countedObservations(context: TestContext) {
  let database: DatabaseSync;
  const counts = { keys: 0, rows: 0 };
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (file) => {
    database = new DatabaseSync(file);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT connection_id, external_id, scope_key, sequence FROM observations")) {
        const all = statement.all.bind(statement);
        statement.all = (...parameters: SQLInputValue[]) => { counts.keys += 1; return all(...parameters); };
      }
      if (sql.startsWith("SELECT * FROM observations WHERE role = ?")) {
        const get = statement.get.bind(statement);
        const all = statement.all.bind(statement);
        statement.get = (...parameters: SQLInputValue[]) => { counts.rows += 1; return get(...parameters); };
        statement.all = (...parameters: SQLInputValue[]) => { counts.rows += 1; return all(...parameters); };
      }
      return statement;
    };
    return database;
  } });
  return { store, database: database!, counts, path };
}

function itemId(result: ReturnType<TrackedWorkStore["register"]>): string {
  assert.equal(result.kind, "registered");
  return result.itemId;
}

/** A real handle whose observation write or COMMIT can be made to throw once, as a crash at that point would. */
function faultyFactory(fault: { at: "none" | "after-write" | "after-commit"; beforeItemInsert?: (() => void) | undefined }) {
  return (path: string): TrackedWorkDatabase => {
    const database = new DatabaseSync(path);
    return {
      exec(sql: string) {
        database.exec(sql);
        if (sql === "COMMIT" && fault.at === "after-commit") throw new Error("crash after commit");
      },
      close: () => database.close(),
      get isTransaction() { return database.isTransaction; },
      prepare(sql: string) {
        const statement = database.prepare(sql);
        const run = (...values: SQLInputValue[]) => {
          if (sql.startsWith("INSERT INTO tracked_items")) fault.beforeItemInsert?.();
          const changes = statement.run(...values);
          if (sql.startsWith("INSERT INTO observations") && fault.at === "after-write") throw new Error("crash after write");
          return changes;
        };
        return { get: statement.get.bind(statement), all: statement.all.bind(statement), run } as Pick<StatementSync, "get" | "run" | "all">;
      },
    };
  };
}

/** A second real handle in a read transaction; while it holds, a write can begin but cannot commit. */
function holdReadLock(path: string): () => void {
  const reader = new DatabaseSync(path);
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) AS items FROM tracked_items").get();
  return () => {
    reader.exec("COMMIT");
    reader.close();
  };
}

void test("CAI-5691: a read lost to a busy commit stays recorded through a superseded commit, goes with its item, and leaves stored reads alone", (context) => {
  const path = scratch(context);
  const store = openStore(path, { busyTimeoutMs: 0 });
  const [first, second] = [itemId(store.register(registration("PROJ-1"))), itemId(store.register(registration("PROJ-2")))];
  const ticket = (id: string, externalId: string) => {
    const begun = store.beginRefresh(ref(externalId), { role: "membership" }, at(1), id);
    return begun.kind === "begun" ? begun.ticket : assert.fail(begun.kind);
  };
  const [older, newer, lostFirst, lostSecond] = [ticket(first, "PROJ-1"), ticket(first, "PROJ-1"), ticket(first, "PROJ-1"), ticket(second, "PROJ-2")];
  assert.equal(store.commitRefresh(newer, read({ members: [] })).kind, "accepted");
  const before = store.listObservations("membership", ref("PROJ-1"));
  const release = holdReadLock(path);
  assert.deepEqual([store.commitRefresh(lostFirst, read({ members: [] })).kind, store.commitRefresh(lostSecond, read({ members: [] })).kind], ["busy", "busy"]);
  release();
  assert.equal(store.commitRefresh(older, read({ members: [] })).kind, "superseded");
  assert.deepEqual([...store.lostAttempts().values()], [{ itemId: first }, { itemId: second }], "a superseded commit clears nothing");
  assert.deepEqual(store.listObservations("membership", ref("PROJ-1")), before, "a lost read leaves the stored rows as they were");
  assert.deepEqual(store.remove(first), { kind: "removed", found: true, itemIds: [first] });
  const again = store.item(itemId(store.register(registration("PROJ-1"))))!;
  const sources = buildTrackedWorkPage({
    request: { directors: { scope: "all" }, project: null }, evaluatedAt: Date.parse(at(50)), items: [{ item: again, evidence: loadItemEvidence(store, again) }],
    policyFor: () => ({ derive: { refreshIntervalMs: { project: 60_000, membership: 60_000 }, reviewStates: new Map() }, staleAfterMs: null }),
    neglectWindowMs: new Map(), claims: [], lostAttempts: store.lostAttempts(),
  }).sources;
  assert.deepEqual([...store.lostAttempts().values()], [{ itemId: second }], "the re-registered project starts with no lost read");
  assert.deepEqual(sources.linear, { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 2 });
  store.close();
});

void test("CAI-5370: items and one result per role read back the same after a restart", (context) => {
  const path = scratch(context);
  let store = openStore(path, { now: () => new Date(at(5)) });
  const id = itemId(store.register(registration("PROJ-1")));
  assert.equal(store.updateInputs(id, 1, { words: "Ship the tracked board", abandoned: true }).kind, "updated");
  const deployScope: RefreshScope = { role: "deploy", targetKey: "m1", revisions: [{ repositoryRef: ref("cairn", "github"), revision: "6a11155" }] };
  const deploy = { targetKey: "m1", coverage: [{ repositoryRef: ref("cairn", "github"), deployedRevision: "6a11155", verifiedAt: at(3), contains: [{ revision: "6a11155", contained: true }] }] };
  const writes: [ExternalRef, RefreshScope, SourceSnapshot<EvidenceRole>][] = [
    [ref("PROJ-1"), { role: "project" }, project],
    [ref("PROJ-1"), { role: "membership" }, { members: [completedMember] }],
    [ref("ISSUE-1"), { role: "links", completion: completion(2) }, { links: [{ prRef: pr7 }] }],
    [pr7, { role: "merge", memberRef: ref("ISSUE-1"), completion: completion(2), linkGeneration: 3 }, merged],
    [ref("m1", DEPLOY_RECORD_CONNECTION_ID), deployScope, deploy],
  ];
  for (const [subject, scope, snapshot] of writes) assert.equal(store.commitRefresh(begin(store, subject, scope), read(snapshot)).kind, "accepted");
  const before = { items: store.listItems(), rows: writes.map(([subject, scope]) => store.listObservations(scope.role, subject)) };
  assert.deepEqual(stored(store.readObservation(pr7, writes[3]![1])).lastGood?.snapshot, merged);
  store.close();
  store = openStore(path);
  assert.deepEqual({ items: store.listItems(), rows: writes.map(([subject, scope]) => store.listObservations(scope.role, subject)) }, before);
  assert.deepEqual(before.items[0], { ...registration("PROJ-1"), keelSource: null, canonicalProjectId: null, words: "Ship the tracked board", itemId: id, abandonment: { recordedAt: at(5) }, registeredAt: at(5), version: 2 });
  store.close();
});

void test("CAI-5370: a crash before COMMIT reopens on the previous pair and a crash after it on the new pair", async (context) => {
  const scope = { role: "merge", memberRef: ref("ISSUE-1"), completion: completion(1), linkGeneration: 1 } as const;
  for (const crash of ["after-write", "after-commit"] as const) await context.test(crash, (subtest) => {
    const path = scratch(subtest);
    const fault: { at: "none" | typeof crash } = { at: "none" };
    let store = openStore(path, { databaseFactory: faultyFactory(fault) });
    store.commitRefresh(begin(store, pr7, scope), read(open));
    store.commitRefresh(begin(store, pr7, scope), failed);
    const previous = store.readObservation(pr7, scope);
    const ticket = begin(store, pr7, scope);
    fault.at = crash;
    assert.throws(() => store.commitRefresh(ticket, read(merged)), /crash/u);
    store.close();
    store = openStore(path);
    const reopened = store.readObservation(pr7, scope);
    if (crash === "after-write") assert.deepEqual(reopened, previous);
    else {
      assert.ok("latest" in reopened);
      assert.deepEqual([reopened.latest.sequence, reopened.latest.outcome, reopened.confirmed?.sequence, reopened.lastGood?.sequence], [3, "read", 3, 3]);
      assert.deepEqual(reopened.lastGood?.snapshot, merged);
    }
    store.close();
  });
});

void test("CAI-5370: read, confirmed absent and failed keep their own outcomes, and an unread scope reads unread", (context) => {
  const store = openStore(scratch(context));
  const scope = { role: "project" } as const;
  assert.deepEqual(store.readObservation(ref("PROJ-1"), scope), { outcome: "unread" });
  for (const result of [read(project, 30), absent, failed]) store.commitRefresh(begin(store, ref("PROJ-1"), scope, 10), result);
  assert.deepEqual(store.readObservation(ref("PROJ-1"), scope), {
    scope,
    latest: { sequence: 3, startedAt: at(10), readAt: at(40), sourceChangedAt: null, outcome: "failed", failure: "Source timed out" },
    confirmed: { sequence: 2, startedAt: at(10), readAt: at(41), sourceChangedAt: null, outcome: "absent", snapshot: null },
    lastGood: { sequence: 1, startedAt: at(10), readAt: at(30), sourceChangedAt: at(30), snapshot: project },
  });
  store.close();
});

void test("CAI-5370: scope rows list newest first, and unknown versions and malformed rows are refused", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  const member = ref("ISSUE-1");
  for (const minute of [1, 2, 3]) {
    const scope = { role: "links", completion: { sourceChangedAt: at(minute), sequence: minute, startedAt: at(minute) } } as const;
    store.commitRefresh(begin(store, member, scope), read({ links: [] }));
  }
  assert.deepEqual(store.listObservations("links", member).map((row) => row.latest.sequence), [3, 2, 1]);
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE observations SET confirmed_snapshot = '{\"links\":\"none\"}' WHERE sequence = 2");
  assert.throws(() => store.listObservations("links", member));
  raw.exec("UPDATE observations SET outcome = 'skipped' WHERE sequence = 1");
  assert.throws(() => store.readObservation(member, { role: "links", completion: { sourceChangedAt: at(1), sequence: 1, startedAt: at(1) } }), /unreadable/u);
  store.close();
  raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 2}`);
  raw.close();
  assert.throws(() => TrackedWorkStore.open(path), /version unsupported/u);
});

void test("an observation read takes a role once, keeps scope order and reuses the statement", (context) => {
  let prepared = 0;
  const roles: SQLInputValue[] = [];
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (databasePath) => {
    const database = new DatabaseSync(databasePath);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (!sql.startsWith("SELECT * FROM observations WHERE role = ? ORDER BY")) return statement;
      prepared += 1;
      const all = statement.all.bind(statement);
      statement.all = (...parameters: SQLInputValue[]) => {
        roles.push(parameters[0]!);
        return all(...parameters);
      };
      return statement;
    };
    return database;
  } });
  const subject = ref("ISSUE-1");
  const other = ref("ISSUE-1", "linear-other");
  const older = { role: "links", completion: completion(1) } as const;
  const newer = { role: "links", completion: completion(2) } as const;
  for (const [member, scope] of [[subject, older], [subject, newer], [other, older]] as const) {
    assert.equal(store.commitRefresh(begin(store, member, scope), read({ links: [] })).kind, "accepted");
  }
  const expected = [store.listObservations("links", subject), store.listObservations("links", other), store.readObservation(subject, older)];
  const grouped = () => store.withObservationRows(() => [store.listObservations("links", subject), store.listObservations("links", other), store.readObservation(subject, older)]);
  assert.deepEqual(grouped(), expected);
  assert.deepEqual(grouped(), expected);
  assert.deepEqual({ roles, prepared }, { roles: ["links"], prepared: 1 });
});

void test("successive project reads reuse unchanged observation rows", (context) => {
  let reads = 0;
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (databasePath) => {
    const database = new DatabaseSync(databasePath);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT * FROM observations WHERE role = ? ORDER BY")) {
        const all = statement.all.bind(statement);
        statement.all = (...parameters: SQLInputValue[]) => { reads += 1; return all(...parameters); };
      }
      return statement;
    };
    return database;
  } });
  const subjects = [ref("PROJ-1"), ref("PROJ-2"), ref("PROJ-3")];
  const scope = { role: "project" } as const;
  for (const subject of subjects) assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  for (const subject of subjects) assert.equal(store.withObservationRows(() => stored(store.readObservation(subject, scope))).lastGood?.snapshot.name, project.name);
  assert.equal(store.withObservationRows(() => stored(store.readObservation(subjects[0]!, scope))).lastGood?.snapshot.name, project.name);
  assert.equal(reads, 1);
});

void test("unchanged grouped reads skip observation rows and keys", (context) => {
  const { store, counts } = countedObservations(context);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name;
  assert.equal(grouped(), project.name);
  counts.keys = 0;
  counts.rows = 0;
  assert.equal(grouped(), project.name);
  assert.equal(grouped(), project.name);
  assert.deepEqual(counts, { keys: 0, rows: 0 });
});

void test("an unrelated local write checks observation keys", (context) => {
  const { store, counts } = countedObservations(context);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name;
  assert.equal(grouped(), project.name);
  assert.equal(store.register(registration("PROJ-2")).kind, "registered");
  counts.keys = 0;
  counts.rows = 0;
  assert.equal(grouped(), project.name);
  assert.deepEqual(counts, { keys: 1, rows: 0 });
});

void test("a local observation commit refreshes the next group", (context) => {
  const { store, counts } = countedObservations(context);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name;
  assert.equal(grouped(), project.name);
  assert.equal(store.commitRefresh(begin(store, subject, scope), read({ ...project, name: "Changed" })).kind, "accepted");
  counts.keys = 0;
  counts.rows = 0;
  assert.equal(grouped(), "Changed");
  assert.deepEqual(counts, { keys: 1, rows: 1 });
});

void test("a rolled back local write checks keys and retains committed rows", (context) => {
  const { store, database, counts } = countedObservations(context);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name;
  assert.equal(grouped(), project.name);
  database.exec("BEGIN");
  database.prepare("UPDATE observations SET good_snapshot = ?, sequence = sequence + 1").run(JSON.stringify({ ...project, name: "Uncommitted" }));
  assert.equal(grouped(), "Uncommitted");
  database.exec("ROLLBACK");
  counts.keys = 0;
  counts.rows = 0;
  assert.equal(grouped(), project.name);
  assert.deepEqual(counts, { keys: 1, rows: 0 });
});

void test("a direct observation read selects only its subject", (context) => {
  const queries: string[] = [];
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (file) => {
    const database = new DatabaseSync(file);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT * FROM observations WHERE role = ?")) {
        const get = statement.get.bind(statement);
        const all = statement.all.bind(statement);
        statement.get = (...parameters: SQLInputValue[]) => { queries.push("get"); return get(...parameters); };
        statement.all = (...parameters: SQLInputValue[]) => { queries.push("all"); return all(...parameters); };
      }
      return statement;
    };
    return database;
  } });
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  queries.length = 0;
  assert.equal(stored(store.readObservation(subject, scope)).lastGood?.snapshot.name, project.name);
  assert.deepEqual(queries, ["get"]);
});

void test("a board pass reuses observations across listed projects", async (context) => {
  let membershipReads = 0;
  const visited = new Set<string>();
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (databasePath) => {
    const database = new DatabaseSync(databasePath);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT * FROM observations WHERE role = ? ORDER BY")) {
        const all = statement.all.bind(statement);
        statement.all = (...parameters: SQLInputValue[]) => { if (parameters[0] === "membership") membershipReads += 1; return all(...parameters); };
      }
      return statement;
    };
    return database;
  } });
  const fixture = host(context);
  const ids = ["PROJ-1", "PROJ-2", "PROJ-3"].map((name) => {
    const connectionId = `linear-${name}`;
    const subject = ref(name, connectionId);
    const id = itemId(store.register(registration(name, connectionId)));
    assert.equal(store.commitRefresh(begin(store, subject, { role: "membership" }), read({ members: [] })).kind, "accepted");
    return id;
  });
  assert.equal(store.changeBoardSetting({ projects: ids, limit: ids.length }, { kind: "host-command" }).kind, "saved");
  const errors: string[] = [];
  const passes = new BoardPasses({ store, sessions: fixture.sessions, starts: fixture.pool, fleet: () => fleetOf(), questions: () => [], hasTeam: () => true, diagnostics: (message) => errors.push(String(message)) });
  await passes.pass((connectionId) => { visited.add(connectionId); return 60_000; }, new AbortController().signal);
  assert.deepEqual(errors, []);
  assert.equal(membershipReads, 1);
  assert.deepEqual([...visited].sort(), ["linear-PROJ-1", "linear-PROJ-2", "linear-PROJ-3"]);
});

void test("a grouped read reloads only locally changed rows", (context) => {
  const reads: string[] = [];
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (file) => {
    const database = new DatabaseSync(file);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT * FROM observations WHERE role = ? AND")) {
        const get = statement.get.bind(statement);
        statement.get = (...parameters: SQLInputValue[]) => {
          const externalId = parameters[2];
          assert.ok(typeof externalId === "string");
          reads.push(externalId);
          return get(...parameters);
        };
      }
      if (sql.startsWith("SELECT * FROM observations WHERE role = ? ORDER BY")) {
        const all = statement.all.bind(statement);
        statement.all = (...parameters: SQLInputValue[]) => { reads.push("role"); return all(...parameters); };
      }
      return statement;
    };
    return database;
  } });
  const scope = { role: "project" } as const;
  const subjects = [ref("PROJ-1"), ref("PROJ-2")];
  for (const subject of subjects) assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => store.withObservationRows(() => subjects.map((subject) => stored(store.readObservation(subject, scope)).lastGood?.snapshot.name));
  assert.deepEqual(grouped(), [project.name, project.name]);
  assert.equal(store.commitRefresh(begin(store, subjects[0]!, scope), read({ ...project, name: "Changed" })).kind, "accepted");
  reads.length = 0;
  assert.deepEqual(grouped(), ["Changed", project.name]);
  assert.deepEqual(reads, [subjects[0]!.externalId]);
});

void test("a lower sequence on another key is still loaded", (context) => {
  const path = scratch(context, () => store.close());
  const store = openStore(path);
  const scope = { role: "project" } as const;
  const first = ref("PROJ-1");
  const second = ref("PROJ-2");
  const earlier = begin(store, first, scope);
  const later = begin(store, second, scope);
  assert.equal(store.commitRefresh(later, read(project)).kind, "accepted");
  const grouped = () => store.withObservationRows(() => store.readObservation(first, scope));
  assert.deepEqual(grouped(), { outcome: "unread" });
  assert.equal(store.commitRefresh(earlier, read(project)).kind, "accepted");
  assert.equal(stored(grouped()).lastGood?.snapshot.name, project.name);
});

void test("external deletion and insertion appear in the next grouped read", (context) => {
  const path = scratch(context, () => { external.close(); store.close(); });
  const store = openStore(path);
  const external = new DatabaseSync(path);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  external.exec("CREATE TEMP TABLE saved AS SELECT * FROM observations");
  const grouped = () => store.withObservationRows(() => store.readObservation(subject, scope));
  assert.equal(stored(grouped()).lastGood?.snapshot.name, project.name);
  external.exec("DELETE FROM observations");
  assert.deepEqual(grouped(), { outcome: "unread" });
  external.exec("INSERT INTO observations SELECT * FROM saved");
  assert.equal(stored(grouped()).lastGood?.snapshot.name, project.name);
});

void test("an external insertion appears after an empty grouped read", (context) => {
  const path = scratch(context, () => { external.close(); store.close(); });
  const store = openStore(path);
  const external = new DatabaseSync(path);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  const id = itemId(store.register(registration(subject.externalId)));
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  external.exec("CREATE TEMP TABLE saved AS SELECT * FROM observations");
  assert.equal(store.remove(id).kind, "removed");
  const grouped = () => store.withObservationRows(() => store.readObservation(subject, scope));
  assert.deepEqual(grouped(), { outcome: "unread" });
  external.exec("INSERT INTO observations SELECT * FROM saved");
  assert.equal(stored(grouped()).lastGood?.snapshot.name, project.name);
});

void test("a removed observation cannot reuse a replayed ticket's cached row", async (context) => {
  const check = <Scope extends RefreshScope>(subtest: TestContext, scope: Scope) => {
    const path = scratch(subtest, () => store.close());
    const store = openStore(path);
    const subject = ref("PROJ-1");
    const id = itemId(store.register(registration(subject.externalId)));
    const ticket = begin(store, subject, scope);
    assert.equal(store.commitRefresh(ticket, absent).kind, "accepted");
    const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).latest.outcome;
    assert.equal(grouped(), "absent");
    assert.equal(store.remove(id).kind, "removed");
    assert.equal(store.commitRefresh(ticket, failed).kind, "accepted");
    assert.equal(grouped(), "failed");
  };
  await context.test("project", (subtest) => check(subtest, { role: "project" }));
  await context.test("membership", (subtest) => check(subtest, { role: "membership" }));
  await context.test("keel", (subtest) => check(subtest, { role: "keel", ...KEEL_SOURCE }));
  await context.test("workflow", (subtest) => check(subtest, { role: "workflow", repository: null }));
  await context.test("workflow-teams", (subtest) => check(subtest, { role: "workflow-teams" }));
});

void test("clearing merge observations evicts a replayed ticket's cached row", (context) => {
  const path = scratch(context, () => store.close());
  const store = openStore(path);
  const scope = { role: "merge", memberRef: ref("ISSUE-1"), completion: completion(1), linkGeneration: 1 } as const;
  const ticket = begin(store, pr7, scope);
  assert.equal(store.commitRefresh(ticket, read(open)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(pr7, scope))).lastGood?.snapshot.state;
  assert.equal(grouped(), "open");
  assert.equal(store.clearMergeObservations().kind, "cleared");
  assert.equal(store.commitRefresh(ticket, read(merged)).kind, "accepted");
  assert.equal(grouped(), "merged");
});

void test("dropping repository observations evicts a replayed ticket's cached row", (context) => {
  const path = scratch(context, () => store.close());
  const store = openStore(path);
  const subject = ref("trig-point/cairn#7", "github");
  const scope = { role: "pr-status" } as const;
  const ticket = begin(store, subject, scope);
  const snapshot = { repositoryRef: ref("trig-point/cairn", "github"), state: "open", draft: true, checks: "pending", headOid: "a".repeat(40) } as const;
  assert.equal(store.commitRefresh(ticket, read(snapshot)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.draft;
  assert.equal(grouped(), true);
  assert.equal(store.dropFiledUnder(new Set(["trig-point/cairn"])).kind, "dropped");
  assert.equal(store.commitRefresh(ticket, read({ ...snapshot, draft: false })).kind, "accepted");
  assert.equal(grouped(), false);
});

void test("rolled back observation writes do not enter the shared cache", (context) => {
  let local: DatabaseSync;
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (file) => local = new DatabaseSync(file) });
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name;
  const version = () => local!.prepare("PRAGMA data_version").get()!.data_version;
  assert.equal(grouped(), project.name);
  const before = version();
  local!.exec("BEGIN");
  local!.prepare("UPDATE observations SET good_snapshot = ? WHERE external_id = ?").run(JSON.stringify({ ...project, name: "Uncommitted" }), subject.externalId);
  assert.equal(version(), before);
  assert.equal(grouped(), "Uncommitted");
  local!.exec("ROLLBACK");
  assert.equal(version(), before);
  assert.equal(grouped(), project.name);
});

void test("one grouped read keeps its observations after a local write", (context) => {
  const path = scratch(context, () => store.close());
  const store = openStore(path);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  const write = (name: string) => assert.equal(store.commitRefresh(begin(store, subject, scope), read({ ...project, name })).kind, "accepted");
  const current = () => stored(store.readObservation(subject, scope)).lastGood?.snapshot.name;
  write("First");
  store.withObservationRows(() => { assert.equal(current(), "First"); write("Second"); assert.equal(current(), "First"); });
  assert.equal(store.withObservationRows(current), "Second");
});

void test("a failed grouped read rolls back so a later write works", (context) => {
  let fail = false;
  const path = scratch(context, () => store.close());
  const store = openStore(path, { databaseFactory: (file) => {
    const database = new DatabaseSync(file);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT * FROM observations WHERE role = ? ORDER BY")) {
        const all = statement.all.bind(statement);
        statement.all = (...parameters: SQLInputValue[]) => {
          if (fail) { fail = false; throw new Error("observation read failed"); }
          return all(...parameters);
        };
      }
      return statement;
    };
    return database;
  } });
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  fail = true;
  assert.throws(() => store.withObservationRows(() => store.readObservation(subject, scope)), /observation read failed/u);
  assert.equal(store.register(registration("PROJ-2")).kind, "registered");
  assert.equal(stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name, project.name);
});

void test("an external commit during a grouped read appears on the next read", (context) => {
  let armed = false;
  const path = scratch(context, () => { external.close(); store.close(); });
  const store = openStore(path, { databaseFactory: (file) => {
    const database = new DatabaseSync(file);
    const prepare = database.prepare.bind(database);
    database.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql === "PRAGMA data_version") {
        const get = statement.get.bind(statement);
        statement.get = (...parameters: SQLInputValue[]) => {
          const version = get(...parameters);
          if (armed) {
            armed = false;
            external.prepare("UPDATE observations SET good_snapshot = ?").run(JSON.stringify({ ...project, name: "External" }));
          }
          return version;
        };
      }
      return statement;
    };
    return database;
  } });
  const external = new DatabaseSync(path);
  external.exec("PRAGMA journal_mode = WAL");
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  const grouped = () => stored(store.withObservationRows(() => store.readObservation(subject, scope))).lastGood?.snapshot.name;
  armed = true;
  assert.equal(grouped(), project.name);
  assert.equal(armed, false);
  assert.equal(grouped(), "External");
});

void test("an unchanged observation reuses a deeply frozen parsed row", (context) => {
  const path = scratch(context, () => store.close());
  const store = openStore(path);
  const subject = ref("PROJ-1");
  const scope = { role: "membership" } as const;
  assert.equal(store.commitRefresh(begin(store, subject, scope), read({ members: [completedMember] })).kind, "accepted");
  const grouped = () => store.withObservationRows(() => stored(store.readObservation(subject, scope)));
  const first = grouped();
  const member = first.lastGood!.snapshot.members[0]!;
  assert.ok([first, first.scope, first.latest, first.confirmed, first.lastGood, first.lastGood!.snapshot.members, member, member.issueRef, member.blockedBy].every(Object.isFrozen));
  assert.strictEqual(grouped(), first);
});

void test("the next grouped observation read sees writes from either connection", (context) => {
  const path = scratch(context, () => { raw.close(); store.close(); });
  const store = openStore(path);
  const raw = new DatabaseSync(path);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  const write = (name: string) => assert.equal(store.commitRefresh(begin(store, subject, scope), read({ ...project, name })).kind, "accepted");
  const grouped = () => store.withObservationRows(() => stored(store.readObservation(subject, scope)));
  write("First read");
  assert.equal(grouped().lastGood?.snapshot.name, "First read");
  write("Second read");
  const second = grouped();
  assert.equal(second.lastGood?.snapshot.name, "Second read");
  assert.equal(raw.prepare("UPDATE observations SET good_snapshot = ?").run(JSON.stringify({ ...project, name: "Other connection" })).changes, 1);
  const changed = grouped();
  assert.equal(changed.latest.sequence, second.latest.sequence);
  assert.equal(changed.lastGood?.snapshot.name, "Other connection");
});

void test("a full role read drops parsed rows for a removed project", (context) => {
  const path = scratch(context, () => { raw.close(); store.close(); });
  const store = openStore(path);
  const raw = new DatabaseSync(path);
  const subject = ref("PROJ-1");
  const scope = { role: "project" } as const;
  const firstId = itemId(store.register(registration(subject.externalId)));
  assert.equal(store.commitRefresh(begin(store, subject, scope), read(project)).kind, "accepted");
  raw.exec("CREATE TEMP TABLE saved_observation AS SELECT * FROM observations");
  const grouped = () => store.withObservationRows(() => store.readObservation(subject, scope));
  const first = grouped();
  assert.ok("latest" in first);
  assert.deepEqual(store.remove(firstId), { kind: "removed", found: true, itemIds: [firstId] });
  assert.notEqual(itemId(store.register(registration(subject.externalId))), firstId);
  assert.deepEqual(grouped(), { outcome: "unread" });
  raw.exec("INSERT INTO observations SELECT * FROM saved_observation");
  const restored = grouped();
  assert.deepEqual(restored, first);
  assert.notStrictEqual(restored, first, "a full read of the empty role evicted the original parsed row");
});

void test("CAI-5370: overlapping and retried registration give one item ID", (context) => {
  const path = scratch(context);
  const fault: Parameters<typeof faultyFactory>[0] = { at: "none" };
  const first = openStore(path, { databaseFactory: faultyFactory(fault) });
  const second = openStore(path, { busyTimeoutMs: 0 });
  let overlapping: ReturnType<TrackedWorkStore["register"]> | undefined;
  fault.beforeItemInsert = () => { fault.beforeItemInsert = undefined; overlapping = second.register(registration("PROJ-1")); };
  const winner = first.register(registration("PROJ-1"));
  assert.deepEqual(overlapping, { kind: "busy" });
  assert.equal(winner.kind === "registered" && winner.created, true);
  assert.deepEqual([second.register(registration("PROJ-1")), first.register(registration("PROJ-1"))], [
    { kind: "registered", itemId: itemId(winner), created: false },
    { kind: "registered", itemId: itemId(winner), created: false },
  ]);
  assert.equal(second.listItems().length, 1);
  first.close();
  second.close();
});

void test("CAI-5370: the same external ID on two connections stays distinct", (context) => {
  const store = openStore(scratch(context));
  assert.notEqual(itemId(store.register(registration("PROJ-1"))), itemId(store.register(registration("PROJ-1", "linear-personal"))));
  store.commitRefresh(begin(store, ref("PROJ-1"), { role: "project" }), read(project));
  assert.deepEqual(store.readObservation(ref("PROJ-1", "linear-personal"), { role: "project" }), { outcome: "unread" });
  store.close();
});

void test("CAI-5370: updates compare the version, keep the ref and refuse invalid input before writing", (context) => {
  const store = openStore(scratch(context), { now: () => new Date(at(9)) });
  for (const refused of [{ ...registration("PROJ-1"), doneCheck: { kind: "all-done" } }, { ...registration("PROJ-1"), doneCheck: undefined }]) {
    assert.equal(store.register(refused).kind, "invalid");
  }
  assert.deepEqual(store.listItems(), []);
  const id = itemId(store.register(registration("PROJ-1")));
  const stored = store.item(id);
  for (const patch of [{ doneCheck: { kind: "all-done" } }, { projectRef: ref("PROJ-2") }, { state: "done" }]) {
    assert.equal(store.updateInputs(id, 1, patch).kind, "invalid");
  }
  assert.deepEqual(store.item(id), stored);
  const updated = store.updateInputs(id, 1, { tier: "next", abandoned: true });
  assert.deepEqual(updated, { kind: "updated", item: { ...stored, tier: "next", abandonment: { recordedAt: at(9) }, version: 2 } });
  assert.deepEqual(store.updateInputs(id, 1, { words: "Stale words" }), { kind: "conflict", item: updated.kind === "updated" ? updated.item : undefined });
  const restored = store.updateInputs(id, 2, { abandoned: false });
  assert.deepEqual(restored.kind === "updated" && [restored.item.abandonment, restored.item.doneCheck, restored.item.projectRef], [null, doneCheck, ref("PROJ-1")]);
  assert.deepEqual(store.updateInputs("missing", 1, { tier: "now" }), { kind: "not-found" });
  store.close();
});

void test("CAI-5370: items enumerate by item ID after a reopen, not in registration order", (context) => {
  const path = scratch(context);
  const ids = ["item-c", "item-a", "item-b"];
  let store = openStore(path, { newItemId: () => ids.shift() ?? "item-z" });
  for (const project of ["PROJ-1", "PROJ-2", "PROJ-3"]) store.register(registration(project));
  store.close();
  store = openStore(path);
  assert.deepEqual(store.listItems().map((item) => [item.itemId, item.projectRef.externalId]), [["item-a", "PROJ-2"], ["item-b", "PROJ-3"], ["item-c", "PROJ-1"]]);
  store.close();
});

void test("CAI-5370: merge evidence for a shared PR is kept per linking member", async (context) => {
  const scopeA = { role: "merge", memberRef: ref("ISSUE-A"), completion: completion(1), linkGeneration: 2 } as const;
  const scopeB = { role: "merge", memberRef: ref("ISSUE-B"), completion: completion(3), linkGeneration: 4 } as const;
  for (const order of [["A", "B"], ["B", "A"]] as const) await context.test(order.join(" then "), (subtest) => {
    const path = scratch(subtest);
    let store = openStore(path);
    const tickets = { A: begin(store, pr7, scopeA), B: begin(store, pr7, scopeB) };
    const fetched = read(merged);
    for (const member of order) assert.equal(store.commitRefresh(tickets[member], fetched).kind, "accepted");
    const olderA = begin(store, pr7, scopeA);
    assert.equal(store.commitRefresh(begin(store, pr7, scopeA), read(open)).kind, "accepted");
    assert.equal(store.commitRefresh(olderA, failed).kind, "superseded");
    store.close();
    store = openStore(path);
    const rows = [store.readObservation(pr7, scopeA), store.readObservation(pr7, scopeB)];
    assert.deepEqual(rows.map((row) => [stored(row).latest.sequence, stored(row).latest.outcome, stored(row).lastGood?.snapshot]), [[4, "read", open], [2, "read", merged]]);
    store.close();
  });
});

void test("CAI-5370: a link generation carries forward only within the current link scope", (context) => {
  const store = openStore(scratch(context));
  const member = ref("ISSUE-1");
  const scopeX = { role: "links", completion: completion(1) } as const;
  const scopeY = { role: "links", completion: completion(2) } as const;
  const pr9 = ref("9", "github");
  const tickets = [1, 2, 3, 4, 5, 6, 7, 8].map((sequence) => begin(store, member, [4, 7].includes(sequence) ? scopeX : scopeY));
  store.commitRefresh(tickets[3]!, read({ links: [{ prRef: pr7 }] }));
  store.commitRefresh(tickets[5]!, read({ links: [{ prRef: pr9 }] }));
  store.commitRefresh(tickets[6]!, read({ links: [{ prRef: pr7 }] }));
  store.commitRefresh(tickets[7]!, read({ links: [{ prRef: pr7 }, { prRef: pr9 }] }));
  const generations = (scope: ScopeFor<"links">) => stored(store.readObservation(member, scope)).confirmed?.snapshot;
  assert.deepEqual(generations(scopeY), { links: [{ prRef: pr7, linkGeneration: 8 }, { prRef: pr9, linkGeneration: 6 }] });
  assert.deepEqual(generations(scopeX), { links: [{ prRef: pr7, linkGeneration: 4 }] });
  store.close();
});

void test("membership wait kind survives reopening and remains optional on older rows", (context) => {
  const path = scratch(context);
  const subject = ref("PROJ-1");
  const store = openStore(path);
  store.commitRefresh(begin(store, subject, { role: "membership" }), read({ members: [completedMember] }));
  const old = stored(store.readObservation(subject, { role: "membership" })).confirmed?.snapshot.members[0];
  assert.ok(old?.presence === "present" && old.descriptionWaitKind === undefined);
  store.commitRefresh(begin(store, subject, { role: "membership" }), read({ members: [{ ...completedMember, descriptionWait: "demand", descriptionWaitKind: "trigger" }] }));
  store.close();
  const reopened = openStore(path);
  const fresh = stored(reopened.readObservation(subject, { role: "membership" })).confirmed?.snapshot.members[0];
  assert.ok(fresh?.presence === "present");
  assert.deepEqual([fresh.descriptionWait, fresh.descriptionWaitKind], ["demand", "trigger"]);
  reopened.close();
});

void test("CAI-5370: a completion keeps its identity across polls and gets a new one after the member leaves", (context) => {
  const store = openStore(scratch(context));
  const project = ref("PROJ-1");
  const member = completedMember;
  const poll = (members: SourceSnapshot<"membership">["members"]) => {
    store.commitRefresh(begin(store, project, { role: "membership" }, 20), read({ members }));
    const first = stored(store.readObservation(project, { role: "membership" })).confirmed?.snapshot?.members[0];
    return first?.presence === "present" ? first.completion : undefined;
  };
  const observedX = poll([member]);
  assert.deepEqual(observedX, { sourceChangedAt: at(0), sequence: 1, startedAt: at(20) });
  assert.deepEqual(poll([member]), observedX);
  const linkRead = begin(store, member.issueRef, { role: "links", completion: observedX });
  poll([]);
  const observedY = poll([member]);
  assert.deepEqual(observedY, { sourceChangedAt: at(0), sequence: 5, startedAt: at(20) });
  assert.equal(store.commitRefresh(linkRead, read({ links: [{ prRef: pr7 }] })).kind, "accepted");
  assert.deepEqual(store.readObservation(member.issueRef, { role: "links", completion: observedY }), { outcome: "unread" });
  assert.equal(store.listObservations("links", member.issueRef).length, 1);
  store.close();
});

void test("CAI-5370: sequences stay ordered across two handles and past a ticket never committed", async (context) => {
  const scope = { role: "project" } as const;
  for (const [outcome, order] of [["read", "second first"], ["read", "first first"], ["failed", "second first"], ["failed", "first first"]] as const) {
    await context.test(`${outcome}, ${order}`, (subtest) => {
      const path = scratch(subtest);
      const first = openStore(path);
      const second = openStore(path);
      const result = outcome === "read" ? read(project) : failed;
      const [early, late] = [begin(first, ref("PROJ-1"), scope), begin(second, ref("PROJ-1"), scope)];
      const commits = order === "second first"
        ? [second.commitRefresh(late, result).kind, first.commitRefresh(early, result).kind]
        : [first.commitRefresh(early, result).kind, second.commitRefresh(late, result).kind];
      assert.deepEqual(commits, order === "second first" ? ["accepted", "superseded"] : ["accepted", "accepted"]);
      const abandoned = begin(first, ref("PROJ-1"), scope);
      first.close();
      second.close();
      const reopened = openStore(path);
      const next = begin(reopened, ref("PROJ-1"), scope);
      assert.ok(next.sequence > abandoned.sequence);
      assert.equal(reopened.commitRefresh(next, result).kind, "accepted");
      reopened.close();
    });
  }
});

void test("CAI-5370: role, subject and scope are validated and fixed when a refresh begins", (context) => {
  const store = openStore(scratch(context));
  const target = ref("m1", DEPLOY_RECORD_CONNECTION_ID);
  const revision = { repositoryRef: ref("cairn", "github"), revision: "6a11155" };
  const refused: [ExternalRef, ScopeFor<"deploy">["revisions"]][] = [[target, []], [target, [revision, revision]], [ref("m2", DEPLOY_RECORD_CONNECTION_ID), [revision]]];
  for (const [subject, revisions] of refused) {
    assert.throws(() => store.beginRefresh(subject, { role: "deploy", targetKey: "m1", revisions }, at(1)));
  }
  const scopeOne: ScopeFor<"deploy"> = { role: "deploy", targetKey: "m1", revisions: [revision] };
  const scopeTwo: ScopeFor<"deploy"> = { role: "deploy", targetKey: "m1", revisions: [revision, { ...revision, revision: "2856816" }] };
  const [ticketOne, ticketTwo] = [begin(store, target, scopeOne), begin(store, target, scopeTwo)];
  scopeOne.revisions = [{ ...revision, revision: "tampered" }];
  assert.throws(() => { (ticketTwo.scope as { targetKey: string }).targetKey = "m2"; }, TypeError);
  assert.throws(() => store.commitRefresh({ ...ticketOne, scopeKey: ticketTwo.scopeKey }, read({ targetKey: "m1", coverage: [] })), /not issued/u);
  const coverage = { targetKey: "m1", coverage: [] };
  assert.deepEqual([store.commitRefresh(ticketTwo, read(coverage)).kind, store.commitRefresh(ticketOne, read(coverage)).kind], ["accepted", "accepted"]);
  assert.deepEqual(store.listObservations("deploy", target).map((row) => row.scope), [{ ...scopeTwo, revisions: [scopeTwo.revisions[1], revision] }, { role: "deploy", targetKey: "m1", revisions: [revision] }]);
  store.close();
});

void test("CAI-5370: schema setup reports contention without writing and seeds the counter once", (context) => {
  const path = scratch(context);
  mkdirSync(dirname(path), { recursive: true });
  const holder = new DatabaseSync(path);
  holder.exec("BEGIN IMMEDIATE");
  assert.deepEqual(TrackedWorkStore.open(path, { busyTimeoutMs: 0 }), { kind: "busy" });
  holder.exec("ROLLBACK");
  assert.equal(holder.prepare("SELECT count(*) AS tables FROM sqlite_master").get()?.tables, 0);
  holder.close();
  let racer: TrackedWorkStore | undefined;
  const raced = TrackedWorkStore.open(path, {
    databaseFactory(file) {
      const database = new DatabaseSync(file);
      return {
        exec(sql: string) {
          if (sql === "BEGIN IMMEDIATE" && racer === undefined) {
            const opened = TrackedWorkStore.open(path);
            assert.ok(opened.kind === "opened" && opened.created);
            racer = opened.store;
            begin(racer, ref("PROJ-1"), { role: "project" });
          }
          database.exec(sql);
        },
        close: () => database.close(),
        get isTransaction() { return database.isTransaction; },
        prepare: (sql: string) => database.prepare(sql),
      };
    },
  });
  assert.equal(raced.kind === "opened" && raced.created, false);
  assert.equal(raced.kind === "opened" && begin(raced.store, ref("PROJ-1"), { role: "project" }).sequence, 2);
  if (raced.kind === "opened") raced.store.close();
  racer?.close();
});

void test("CAI-5370: an update blocked at COMMIT by a reader returns busy and the readback agrees", (context) => {
  const path = scratch(context);
  const store = openStore(path, { busyTimeoutMs: 0 });
  const id = itemId(store.register(registration("PROJ-1")));
  const release = holdReadLock(path);
  assert.deepEqual(store.updateInputs(id, 1, { words: "Held words" }), { kind: "busy" });
  release();
  assert.deepEqual([store.item(id)?.version, store.item(id)?.words], [1, "Ship the board"]);
  const retried = store.updateInputs(id, 1, { words: "Held words" });
  assert.deepEqual(retried.kind === "updated" && retried.item, store.item(id));
  store.close();
});

void test("CAI-5370: a refresh begun while a reader holds the file returns busy and spends no sequence", (context) => {
  const path = scratch(context);
  const store = openStore(path, { busyTimeoutMs: 0 });
  const release = holdReadLock(path);
  assert.deepEqual(store.beginRefresh(ref("PROJ-1"), { role: "project" }, at(1)), { kind: "busy" });
  release();
  assert.deepEqual([begin(store, ref("PROJ-1"), { role: "project" }).sequence, begin(store, ref("PROJ-1"), { role: "project" }).sequence], [1, 2]);
  store.close();
});

void test("CAI-5370: deploy evidence for another target is refused and nothing is stored", (context) => {
  const store = openStore(scratch(context));
  const target = ref("m1", DEPLOY_RECORD_CONNECTION_ID);
  const scope: ScopeFor<"deploy"> = { role: "deploy", targetKey: "m1", revisions: [{ repositoryRef: ref("cairn", "github"), revision: "6a11155" }] };
  assert.throws(() => store.commitRefresh(begin(store, target, scope), read({ targetKey: "m2", coverage: [] })), /does not match its target/u);
  assert.deepEqual(store.readObservation(target, scope), { outcome: "unread" });
  store.close();
});

void test("CAI-5370: retained evidence whose sequence is missing fails the read instead of disappearing", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  const scope = { role: "project" } as const;
  store.commitRefresh(begin(store, ref("PROJ-1"), scope), read(project));
  const raw = new DatabaseSync(path);
  for (const column of ["confirmed_sequence", "good_sequence"]) {
    raw.exec(`UPDATE observations SET ${column} = NULL`);
    assert.throws(() => store.readObservation(ref("PROJ-1"), scope), /unreadable/u, column);
    assert.throws(() => store.listObservations("project", ref("PROJ-1")), /unreadable/u, column);
    raw.exec(`UPDATE observations SET ${column} = 1`);
  }
  raw.close();
  store.close();
});

const keelSource = { repository: "trig-point/cairn", changeId: "tracked-work-items" };
/** A dump of a store the version 1 code wrote, with two items and one result per role; a dump keeps no `user_version`. */
const versionOneDump = readFileSync(new URL("./stores/tracked-work-store-v1.sql", import.meta.url), "utf8");
const userVersion = (path: string): unknown => {
  const raw = new DatabaseSync(path);
  try {
    return raw.prepare("PRAGMA user_version").get()?.user_version;
  } finally {
    raw.close();
  }
};
function versionOneCopy(context: TestContext, version = 1): string {
  const path = scratch(context);
  mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec(versionOneDump);
  for (const step of MIGRATIONS.slice(0, version - 1)) raw.exec(step);
  raw.exec(`PRAGMA user_version = ${version}`);
  raw.close();
  return path;
}

void test("CAI-5625: a version 1 store migrates in place and reads back its items and observations", (context) => {
  const path = versionOneCopy(context);
  assert.equal(userVersion(path), 1);
  const store = openStore(path);
  assert.equal(userVersion(path), MIGRATIONS.length + 1);
  assert.deepEqual(store.listItems().map((item) => [item.itemId, item.words, item.tier, item.version, item.abandonment !== null, item.keelSource]), [
    ["item-1", "Project project-1", "now", 1, false, null],
    ["item-2", "Project project-2", "later", 2, true, null],
  ]);
  const project = ref("project-1");
  assert.deepEqual(stored(store.readObservation(project, { role: "project" })).confirmed?.snapshot, { name: "Tracked work board", url: "https://localhost/project/tracked-work" });
  const [membership] = store.listObservations("membership", project);
  assert.deepEqual(membership?.confirmed?.snapshot.members[0]?.presence === "present" && membership.confirmed.snapshot.members[0].completion, completion(2, 6));
  const [pullRequest] = store.listObservations("merge", pr7);
  assert.deepEqual([pullRequest?.latest.outcome, pullRequest?.latest.failure, pullRequest?.confirmed?.snapshot, pullRequest?.lastGood?.snapshot], ["failed", "Source timed out", merged, merged]);
  assert.equal(store.updateInputs("item-1", 1, { keelSource }).kind, "updated");
  assert.equal(store.registerInitiative({ initiativeRef: ref("a1b2c3d4e5f6"), tier: "now" }).kind, "registered", "the initiative tables exist after the chain");
  store.close();
  const reopened = openStore(path);
  assert.deepEqual(reopened.item("item-1")?.keelSource, keelSource);
  reopened.close();
});

void test("new started-work roles coexist with the completion keys in a pre-change store", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length + 1);
  const store = openStore(path);
  const [delivery] = store.listObservations("merge", pr7);
  assert.ok(delivery?.confirmed?.outcome === "read");
  const issue = delivery.scope.memberRef;
  const oldLinkSubject = ref("project-1");
  const originalLinks = stored(store.readObservation(oldLinkSubject, { role: "links", completion: completion(3, 6) }));
  const openLinks = begin(store, issue, { role: "open-links" });
  assert.equal(store.commitRefresh(openLinks, read({ links: [{ prRef: pr7 }] })).kind, "accepted");
  const status = begin(store, pr7, { role: "pr-status" });
  const snapshot = { repositoryRef: ref("cairn", "github"), state: "open", draft: true, checks: "pending", headOid: "a".repeat(40) } as const;
  assert.equal(store.commitRefresh(status, read(snapshot)).kind, "accepted");
  store.close();
  const reopened = openStore(path);
  try {
    assert.deepEqual(reopened.readObservation(pr7, delivery.scope), delivery);
    assert.deepEqual(reopened.readObservation(oldLinkSubject, originalLinks.scope), originalLinks);
    assert.deepEqual(stored(reopened.readObservation(issue, { role: "open-links" })).confirmed?.snapshot, { links: [{ prRef: pr7 }] });
    assert.deepEqual(stored(reopened.readObservation(pr7, { role: "pr-status" })).confirmed?.snapshot, snapshot);
  } finally {
    reopened.close();
  }
});

void test("CAI-5625: a migration that stops before its version is written leaves a version 1 store that still opens", (context) => {
  const path = versionOneCopy(context);
  assert.throws(() => TrackedWorkStore.open(path, {
    databaseFactory(file) {
      const database = new DatabaseSync(file);
      return {
        exec(sql: string) {
          if (sql === `PRAGMA user_version = ${MIGRATIONS.length + 1}`) throw new Error("crash before the version is written");
          database.exec(sql);
        },
        close: () => database.close(),
        get isTransaction() { return database.isTransaction; },
        prepare: (sql: string) => database.prepare(sql),
      };
    },
  }), /crash before the version/u);
  assert.equal(userVersion(path), 1);
  const raw = new DatabaseSync(path);
  assert.equal(raw.prepare("SELECT count(*) AS found FROM pragma_table_info('tracked_items') WHERE name = 'keel_source'").get()?.found, 0);
  assert.equal(raw.prepare("SELECT count(*) AS found FROM sqlite_schema WHERE name = 'mirrors'").get()?.found, 0, "the mirrors table rolled back with the column");
  raw.close();
  const store = openStore(path);
  assert.equal(store.listItems().length, 2);
  assert.equal(userVersion(path), MIGRATIONS.length + 1);
  store.close();
});

void test("CAI-5625: a keel source is stored on registration, kept by other updates, and set or cleared by its own", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  const id = itemId(store.register({ ...registration("project-1"), keelSource }));
  assert.deepEqual(store.item(id)?.keelSource, keelSource);
  assert.deepEqual(store.updateInputs(id, 1, { words: "Other words" }).kind === "updated" && store.item(id)?.keelSource, keelSource);
  const other = { repository: "trig-point/cairn", changeId: "keel-source" };
  assert.deepEqual(store.updateInputs(id, 2, { keelSource: other }).kind === "updated" && store.item(id)?.keelSource, other);
  assert.equal(store.updateInputs(id, 3, { keelSource: null }).kind, "updated");
  assert.equal(store.item(id)?.keelSource, null);
  for (const bad of [{ repository: "cairn", changeId: "a" }, { repository: "a/b", changeId: "../x" }, { repository: "a/b", changeId: "x/y" }, { repository: "a/..", changeId: "x" }, { repository: "a/b", changeId: "Has Space" }, { repository: "a/b", changeId: ".." }, { repository: "a/b" }]) {
    assert.equal(store.updateInputs(id, 4, { keelSource: bad }).kind, "invalid", JSON.stringify(bad));
    assert.equal(store.register({ ...registration("project-2"), keelSource: bad }).kind, "invalid", JSON.stringify(bad));
  }
  assert.equal(store.item(id)?.version, 4);
  store.close();
});

void test("CAI-5522: removing a project deletes its item, project, membership and keel reads and nothing else", (context) => {
  const store = openStore(scratch(context));
  const first = itemId(store.register(registration("project-1")));
  const second = itemId(store.register(registration("project-2")));
  const member = ref("A");
  const seen = completion(1);
  const put = (subject: ExternalRef, scope: RefreshScope, result: object) => assert.equal(store.commitRefresh(begin(store, subject, scope), result as never).kind, "accepted");
  for (const id of ["project-1", "project-2"]) {
    put(ref(id), { role: "project" }, read(project));
    put(ref(id), { role: "membership" }, read({ members: [{ ...completedMember, issueRef: member }] }));
    put(ref(id), { role: "keel", ...KEEL_SOURCE }, read(KEEL_SNAPSHOT));
  }
  put(member, { role: "links", completion: seen }, read({ links: [{ prRef: pr7 }] }));
  put(pr7, { role: "merge", memberRef: member, completion: seen, linkGeneration: 1 }, read(merged));

  assert.deepEqual(store.remove(first), { kind: "removed", found: true, itemIds: [first] });
  const rows = (role: "project" | "membership" | "keel", id: string) => store.listObservations(role, ref(id)).length;
  assert.deepEqual([rows("project", "project-1"), rows("membership", "project-1"), rows("keel", "project-1")], [0, 0, 0]);
  assert.deepEqual([rows("project", "project-2"), rows("membership", "project-2"), rows("keel", "project-2")], [1, 1, 1], "another project's reads stay");
  assert.deepEqual([store.listObservations("links", member).length, store.listObservations("merge", pr7).length], [1, 1], "links and merge reads carry no owner and stay");
  assert.deepEqual([store.item(first), store.item(second)?.itemId], [undefined, second]);
  assert.deepEqual(store.remove(first), { kind: "removed", found: false, itemIds: [] });
  store.close();
});

void test("CAI-5426: a keel read is kept per source, a failed attempt keeps the accepted keel, and a task number over the page's limit is refused", (context) => {
  const store = openStore(scratch(context));
  const project = ref("project-1");
  const other = { ...KEEL_SOURCE, changeId: "other-change" };
  assert.equal(store.commitRefresh(begin(store, project, { role: "keel", ...KEEL_SOURCE }), read(KEEL_SNAPSHOT)).kind, "accepted");
  assert.equal(store.commitRefresh(begin(store, project, { role: "keel", ...other }, 2), read({ sections: [], tasks: [] })).kind, "accepted");
  assert.equal(store.commitRefresh(begin(store, project, { role: "keel", ...KEEL_SOURCE }, 3), failed).kind, "accepted");
  const [latest] = store.listObservations("keel", project);
  assert.deepEqual([store.listObservations("keel", project).length, latest?.latest.outcome], [2, "failed"]);
  const kept = stored(store.readObservation(project, { role: "keel", ...KEEL_SOURCE }));
  assert.deepEqual([kept.latest.outcome, kept.confirmed?.snapshot], ["failed", KEEL_SNAPSHOT]);
  const tooLong = { ...KEEL_SNAPSHOT, tasks: [{ ...KEEL_SNAPSHOT.tasks[0]!, task: "1".repeat(33) }] };
  assert.throws(() => store.commitRefresh(begin(store, project, { role: "keel", ...KEEL_SOURCE }, 4), read(tooLong)));
  store.close();
});

const initiativeRegistration = { initiativeRef: ref("a1b2c3d4e5f6"), tier: "now" };
const listedProject = (slugId: string, changes: Partial<ListedProject> = {}): ListedProject => ({ slugId, id: slugId, finished: false, ...changes });
const sync = (store: TrackedWorkStore, initiativeId: string, ...projects: (string | ListedProject)[]) =>
  store.syncInitiative(initiativeId, { name: "Launch 1.0", projects: projects.map((entry) => (typeof entry === "string" ? listedProject(entry) : entry)) });
function addInitiative(store: TrackedWorkStore, externalId = "a1b2c3d4e5f6"): string {
  const registered = store.registerInitiative({ initiativeRef: ref(externalId), tier: "now" }, { kind: "operator" });
  return registered.kind === "registered" ? registered.initiativeId : assert.fail(registered.kind);
}

void test("CAI-5732: syncing an initiative adds a listed project, drops a delisted one with its reads, takes in a project tracked on its own, and removing the initiative leaves that one", (context) => {
  const store = openStore(scratch(context));
  const own = itemId(store.register(registration("cccccccccccc")));
  const registered = store.registerInitiative(initiativeRegistration);
  const initiativeId = registered.kind === "registered" ? registered.initiativeId : assert.fail(registered.kind);
  assert.deepEqual(store.registerInitiative(initiativeRegistration), { kind: "registered", initiativeId, created: false });

  const first = sync(store, initiativeId, "aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc");
  assert.deepEqual(first.kind === "synced" && [first.added.length, first.removed], [2, []]);
  const grouped = store.listItems().filter((item) => item.initiative !== undefined);
  assert.deepEqual(grouped.map((item) => item.projectRef.externalId).sort(), ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]);
  assert.deepEqual(grouped.map((item) => [item.tier, item.initiative]), grouped.map(() => ["now", { initiativeId, name: "Launch 1.0" }]));

  const delisted = ref("bbbbbbbbbbbb");
  assert.equal(store.commitRefresh(begin(store, delisted, { role: "project" }), read(project)).kind, "accepted");
  const second = store.syncInitiative(initiativeId, { name: "Launch 1.0 renamed", projects: [listedProject("aaaaaaaaaaaa")] });
  const [dropped] = second.kind === "synced" ? second.removed : assert.fail(second.kind);
  assert.deepEqual(second.kind === "synced" && second.added, []);
  assert.deepEqual([store.item(dropped!), store.listObservations("project", delisted).length], [undefined, 0]);
  assert.deepEqual(store.listItems().filter((item) => item.initiative !== undefined).map((item) => item.initiative?.name), ["Launch 1.0 renamed"]);

  const removal = store.remove(initiativeId);
  assert.deepEqual([removal.kind === "removed" && [removal.found, removal.itemIds.length], store.listInitiatives().length, store.listItems().map((item) => item.itemId)], [[true, 1], 0, [own]]);
  store.close();
});

type PresentSource = Extract<SourceSnapshot<"membership">["members"][number], { presence: "present" }>;
type Move = PresentSource["transitions"][number];
type Category = Move["toCategory"];
/** State IDs name their category, so a move reads as from and to. */
const move = (minute: number, from: Category | null, to: Category, changes: Partial<Move> = {}): Move =>
  ({ fromStateId: from, fromCategory: from, toStateId: to, toCategory: to, changedAt: at(minute), ...changes });
const issueIn = (category: Category, transitions: readonly Move[], completedAt: string | null = null): PresentSource =>
  ({ ...completedMember, workflowStateId: category, workflowStateName: category, category, transitions: [...transitions], completedAt });

/** Commits each read to one project's membership and returns the stored member. */
function membershipReads(store: TrackedWorkStore) {
  let minute = 1;
  return (members: readonly SourceSnapshot<"membership">["members"][number][]) => {
    minute += 1;
    assert.deepEqual(store.commitRefresh(begin(store, ref("project"), { role: "membership" }, minute), read({ members: [...members] }, minute)), { kind: "accepted" });
    const confirmed = stored(store.readObservation(ref("project"), { role: "membership" })).confirmed;
    const [member] = confirmed?.outcome === "read" ? confirmed.snapshot.members : [];
    return member?.presence === "present" ? member : undefined;
  };
}
const memoryStore = () => openStore(join(tmpdir(), "tracked-work-store", "memory.sqlite"), { databaseFactory: () => new DatabaseSync(":memory:") });

void test("CAI-5480: a read's transitions are stored as read, and retained history holds only the earlier entries it no longer carries, keyed by instant and states", () => {
  const started = move(5, "unstarted", "started");
  const cases: readonly [string, readonly Move[], readonly Move[] | undefined][] = [
    ["the same key with another category is the read's", [{ ...started, toCategory: "completed" }], undefined],
    ["another target at the same instant keeps the earlier entry", [move(5, "unstarted", "canceled")], [started]],
    ["one instant spelled with an offset is the same entry", [{ ...started, changedAt: "2026-12-05T05:05:00-05:00" }], undefined],
    ["a read that lost the origin category keeps the earlier known entry", [{ ...started, fromCategory: null }], [started]],
  ];
  for (const [name, later, retained] of cases) {
    const store = memoryStore();
    const membership = membershipReads(store);
    membership([issueIn("started", [started])]);
    const member = membership([issueIn("started", later)]);
    assert.deepEqual([member?.transitions, member?.retainedHistory?.transitions], [later, retained], name);
    assert.deepEqual(membership([issueIn("started", later)])?.retainedHistory?.transitions, retained, `${name}, read again`);
    store.close();
  }
});

void test("CAI-5910: a nameless stored move kept over a named read that lost its origin category takes the read's names, and keeps them once a later read drops the move", () => {
  const store = memoryStore();
  const membership = membershipReads(store);
  const nameless = move(5, "unstarted", "started");
  const named = { ...nameless, fromCategory: null, fromStateName: null, toStateName: "In Review" };
  membership([issueIn("started", [nameless])]);
  assert.deepEqual(membership([issueIn("started", [named])])?.retainedHistory?.transitions, [{ ...nameless, toStateName: "In Review" }]);
  const dropped = membership([issueIn("canceled", [move(20, "started", "canceled")])]);
  assert.deepEqual(dropped?.retainedHistory?.transitions, [{ ...nameless, toStateName: "In Review" }]);
  store.close();
});

void test("CAI-5480: an unchanged completed member stores no retained history, a cancellation stores exactly what it dropped on every identical read, and a member absent or left off carries nothing", () => {
  const store = memoryStore();
  const membership = membershipReads(store);
  const completed = issueIn("completed", [move(5, "unstarted", "started"), move(10, "started", "completed")], at(10));
  assert.deepEqual([membership([completed]), membership([completed])].map((member) => member !== undefined && "retainedHistory" in member), [false, false]);
  const canceled = issueIn("canceled", [move(20, "completed", "canceled")]);
  const once = membership([canceled]);
  assert.deepEqual(once?.retainedHistory, { transitions: [move(5, "unstarted", "started"), move(10, "started", "completed")], completedAt: at(10) });
  assert.equal(JSON.stringify(membership([canceled])), JSON.stringify(once));
  for (const gap of [[{ issueRef: completedMember.issueRef, presence: "absent" }], []] as const) {
    membership([issueIn("started", [move(5, "unstarted", "started")])]);
    membership(gap);
    assert.equal(membership([canceled])?.retainedHistory, undefined, JSON.stringify(gap));
  }
  store.close();
});

void test("CAI-5480: retained history reads back after a restart and the next read carries it", (context) => {
  const path = scratch(context);
  const first = openStore(path);
  membershipReads(first)([issueIn("started", [move(5, "unstarted", "started")])]);
  membershipReads(first)([issueIn("canceled", [move(20, "started", "canceled")])]);
  first.close();
  const reopened = openStore(path);
  const confirmed = stored(reopened.readObservation(ref("project"), { role: "membership" })).confirmed;
  const [member] = confirmed?.outcome === "read" ? confirmed.snapshot.members : [];
  assert.deepEqual(member?.presence === "present" ? member.retainedHistory : undefined, { transitions: [move(5, "unstarted", "started")], completedAt: null });
  assert.deepEqual(membershipReads(reopened)([issueIn("canceled", [move(20, "started", "canceled")])])?.retainedHistory?.transitions, [move(5, "unstarted", "started")]);
  reopened.close();
});

/** Reads a prior, then the same cancellation twice, and returns both stored cancellation members. */
function cancelTwiceAfter(...priors: readonly PresentSource[]) {
  const store = memoryStore();
  const membership = membershipReads(store);
  for (const prior of priors) membership([prior]);
  const canceled = issueIn("canceled", [move(40, "started", "canceled")]);
  const reads = [membership([canceled]), membership([canceled])];
  store.close();
  return reads;
}

void test("CAI-5480: a prior whose history is listed latest first is retained in time order and rereads byte-identically", () => {
  const [once, again] = cancelTwiceAfter(issueIn("started", [move(20, "unstarted", "started"), move(5, "backlog", "unstarted")]));
  assert.deepEqual(once?.retainedHistory?.transitions, [move(5, "backlog", "unstarted"), move(20, "unstarted", "started")]);
  assert.equal(JSON.stringify(again), JSON.stringify(once));
});

void test("CAI-5480: a prior holding two different completion times retains the latest", () => {
  const [once] = cancelTwiceAfter(issueIn("completed", [], at(30)), issueIn("canceled", []), issueIn("completed", [], at(10)));
  assert.equal(once?.retainedHistory?.completedAt, at(30));
});

void test("CAI-5480: two moves at one instant from different origins are retained in key order and reread byte-identically", () => {
  const [once, again] = cancelTwiceAfter(issueIn("started", [move(5, "unstarted", "started"), move(5, "backlog", "started")]));
  assert.deepEqual(once?.retainedHistory?.transitions, [move(5, "backlog", "started"), move(5, "unstarted", "started")]);
  assert.equal(JSON.stringify(again), JSON.stringify(once));
});

const mirrorTuple = { targetStatusId: "status-started", state: "in-progress", nextStep: null, stale: false } as const;

void test("a store at any earlier version moves to the latest in one open, keeping its items and gaining working mirrors and initiative tables", (context) => {
  for (let version = 1; version <= MIGRATIONS.length; version += 1) {
    const path = versionOneCopy(context, version);
    const store = openStore(path);
    assert.equal(userVersion(path), MIGRATIONS.length + 1, `from version ${version}`);
    assert.deepEqual(store.listItems().map((item) => [item.itemId, item.keelSource, item.initiative]), [["item-1", null, undefined], ["item-2", null, undefined]]);
    assert.deepEqual(store.listItems().map((item) => item.workflowOverride), [undefined, undefined]);
    assert.deepEqual(store.setWorkflowOverride("item-1", null), { kind: "saved", current: null, previous: null });
    assert.equal(store.stageMirror("item-1", mirrorTuple, "State: in progress").kind, "staged");
    assert.equal(store.registerInitiative({ initiativeRef: ref("a1b2c3d4e5f6"), tier: "now" }).kind, "registered", `from version ${version}`);
    store.close();
  }
});

void test("workflow overrides reject invalid values and are removed with the project", (context) => {
  const store = openStore(scratch(context));
  const id = itemId(store.register(registration("project-1")));
  const own = { kind: "statuses", postMerge: { statuses: ["Waiting"], onMerge: "Done" } };
  assert.equal(store.setWorkflowOverride(id, own).kind, "saved");
  for (const bad of [{ kind: "statuses", postMerge: { onMerge: "" } }, { kind: "statuses", postMerge: { onMerge: "Done", extra: true } },
    { kind: "statuses", postMerge: { onMerge: "Done" }, repository: "example/repo" }, { kind: "repository", repository: "bad" }]) {
    assert.equal(store.setWorkflowOverride(id, bad).kind, "invalid");
    assert.deepEqual(store.item(id)?.workflowOverride, own);
  }
  store.remove(id);
  assert.equal(store.item(itemId(store.register(registration("project-1"))))?.workflowOverride, undefined);
  store.close();
});

void test("the prior workflow setting survives reopening", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  const id = itemId(store.register(registration("project-1")));
  const value = { kind: "repository", repository: "example/repo" } as const;
  store.setWorkflowOverride(id, value);
  store.setWorkflowOverride(id, null);
  store.close();
  const reopened = openStore(path);
  assert.deepEqual(reopened.workflowSetting(id), { current: null, previous: value });
  reopened.close();
});

void test("repeating a workflow setting preserves its previous value", (context) => {
  const store = openStore(scratch(context));
  const id = itemId(store.register(registration("project-1")));
  const value = { kind: "repository", repository: "example/repo" } as const;
  store.setWorkflowOverride(id, value);
  assert.deepEqual(store.setWorkflowOverride(id, { repository: "example/repo", kind: "repository" }), { kind: "saved", current: value, previous: null });
  store.setWorkflowOverride(id, null);
  assert.deepEqual(store.setWorkflowOverride(id, null), { kind: "saved", current: null, previous: value });
  assert.deepEqual(store.workflowSetting(id), { current: null, previous: value });
  store.close();
});

void test("initiative sync keeps a project with a workflow override", (context) => {
  const store = openStore(scratch(context));
  const initiativeId = addInitiative(store);
  const added = sync(store, initiativeId, "aaaaaaaaaaaa");
  const id = added.kind === "synced" ? added.added[0]! : assert.fail(added.kind);
  assert.equal(store.setWorkflowOverride(id, { kind: "repository", repository: "example/repo" }).kind, "saved");
  sync(store, initiativeId);
  assert.deepEqual(store.item(id)?.workflowOverride, { kind: "repository", repository: "example/repo" });
  store.close();
});

void test("clearing an override does not keep an initiative project", (context) => {
  const store = openStore(scratch(context));
  const initiativeId = addInitiative(store);
  const added = sync(store, initiativeId, "aaaaaaaaaaaa");
  const id = added.kind === "synced" ? added.added[0]! : assert.fail(added.kind);
  store.setWorkflowOverride(id, { kind: "repository", repository: "example/repo" });
  store.setWorkflowOverride(id, null);
  sync(store, initiativeId);
  assert.equal(store.item(id), undefined);
  store.close();
});

void test("a mirror version moves only when its tuple changes, and a checkpoint lands only at the version and step its caller read", (context) => {
  const store = openStore(scratch(context));
  const id = itemId(store.register(registration("project-1")));
  const first = store.stageMirror(id, mirrorTuple, "State: in progress");
  assert.ok(first.kind === "staged");
  assert.deepEqual(store.readMirror(id), { outcome: "pending", reason: null, version: 1, attemptedAt: null, confirmedAt: null });
  assert.equal(store.stageMirror(id, { ...mirrorTuple }, "State: in progress").kind, "unchanged");
  const marker = { version: 1, id: first.row.clientId, at: at(1) };
  assert.equal(store.checkpointMirror(id, 1, 0, { updateSent: marker, attempts: 1, attemptedAt: at(1) }).kind, "written");
  const second = store.stageMirror(id, { ...mirrorTuple, stale: true }, "State: in progress (stale)");
  assert.ok(second.kind === "staged");
  assert.deepEqual([second.row.version, second.row.step, second.row.updateSent, second.row.clientId === first.row.clientId], [2, 0, marker, false]);
  assert.equal(store.checkpointMirror(id, 1, 1, { updateSent: null }).kind, "conflict", "the older version's caller");
  assert.equal(store.checkpointMirror(id, 2, 1, { updateSent: null }).kind, "conflict", "a step the row never reached");
  assert.throws(() => store.checkpointMirror(id, 2, 0, { outcome: "failed" }), /unreadable/u, "a failed row needs a reason");
  assert.equal(store.mirrorRow(id)?.outcome, "pending");
  assert.deepEqual([store.withdrawMirror(id), store.readMirror(id)], [{ kind: "withdrawn" }, null], "an unresolved send keeps the row hidden");
  assert.equal(store.checkpointMirror(id, 2, 1, { updateSent: null }).kind, "written");
  assert.deepEqual([store.withdrawMirror(id), store.mirrorRow(id)], [{ kind: "deleted" }, undefined]);
  const unmapped = store.stageMirror(id, { ...mirrorTuple, targetStatusId: null }, "State: in progress");
  assert.deepEqual(unmapped.kind === "staged" && [unmapped.row.version, unmapped.row.outcome, unmapped.row.reason], [1, "not-synchronized", "state-not-mapped"]);
  store.close();
});

void test("the checkpoint column table maps each mirror field to its own mirrors column, and holds nothing else", (context) => {
  const expected: Readonly<Record<string, string>> = {
    projectId: "project_id",
    statusConfirmed: "status_confirmed",
    updateConfirmed: "update_confirmed",
    statusSent: "status_sent",
    updateSent: "update_sent",
    outcome: "outcome",
    reason: "reason",
    attempts: "attempts",
    attemptedAt: "attempted_at",
    confirmedAt: "confirmed_at",
    driftCheckedAt: "drift_checked_at",
    confirmedTuple: "confirmed_tuple",
    progressAt: "progress_at",
  };
  assert.deepEqual(MIRROR_COLUMNS, expected);
  const path = scratch(context);
  openStore(path).close();
  const raw = new DatabaseSync(path);
  const columns = new Set(raw.prepare("SELECT name FROM pragma_table_info('mirrors')").all().map((row) => row.name));
  raw.close();
  assert.deepEqual(Object.values(expected).filter((column) => !columns.has(column)), []);
});

void test("CAI-5732: a project the operator registers after its initiative added it keeps its group and stays tracked when the initiative drops it or is removed", (context) => {
  const store = openStore(scratch(context));
  const registered = store.registerInitiative(initiativeRegistration);
  const initiativeId = registered.kind === "registered" ? registered.initiativeId : assert.fail(registered.kind);
  const synced = sync(store, initiativeId, "aaaaaaaaaaaa");
  const [added] = synced.kind === "synced" ? synced.added : assert.fail(synced.kind);
  assert.deepEqual(store.register(registration("aaaaaaaaaaaa")), { kind: "registered", itemId: added, created: false });
  assert.equal(store.item(added!)?.initiative?.initiativeId, initiativeId);
  assert.equal(store.commitRefresh(begin(store, ref("aaaaaaaaaaaa"), { role: "project" }), read(project)).kind, "accepted");
  assert.deepEqual(sync(store, initiativeId), { kind: "synced", added: [], removed: [] });
  assert.equal(store.item(added!)?.initiative, undefined);
  assert.deepEqual(store.remove(initiativeId), { kind: "removed", found: true, itemIds: [] });
  assert.deepEqual([store.item(added!)?.itemId, store.listObservations("project", ref("aaaaaaaaaaaa")).length], [added, 1]);
  store.close();
});

const LINEAR_UUID = "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e70";
const OTHER_UUID = "8e1f0a3c-2b5d-4c7e-9f60-1a2b3c4d5e6f";
const LATEST_VERSION = MIGRATIONS.length + 1;
const trackedColumns = (path: string): unknown[] => {
  const raw = new DatabaseSync(path);
  try {
    return raw.prepare("SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('tracked_items') ORDER BY name").all();
  } finally {
    raw.close();
  }
};
/** Commits one project read for the item, with the fill option the refresher passes on that commit. */
function commitProject(store: TrackedWorkStore, itemId: string, externalId: string, canonicalProjectId: string | undefined, minute = 30) {
  const begun = store.beginRefresh(ref(externalId), { role: "project" }, at(minute), itemId);
  assert.ok(begun.kind === "begun");
  return store.commitRefresh(begun.ticket, read(project, minute), canonicalProjectId === undefined ? undefined : { canonicalProjectId });
}

void test("CAI-5558: a fresh store and a store at every earlier version reach the same tracked item columns, the canonical project ID empty", (context) => {
  const fresh = scratch(context);
  openStore(fresh).close();
  const columns = trackedColumns(fresh);
  assert.ok(columns.some((column) => (column as { name: string }).name === "canonical_project_id"));
  for (let version = 1; version < LATEST_VERSION; version += 1) {
    const path = versionOneCopy(context, version);
    const store = openStore(path);
    assert.equal(userVersion(path), LATEST_VERSION, `from version ${version}`);
    assert.deepEqual(store.listItems().map((item) => [item.itemId, item.canonicalProjectId]), [["item-1", null], ["item-2", null]], `from version ${version}`);
    store.close();
    assert.deepEqual(trackedColumns(path), columns, `from version ${version}`);
  }
});

void test("CAI-5558: a project commit fills the canonical project ID once, lower-cased, and later or blank fills change nothing", (context) => {
  const path = scratch(context);
  let store = openStore(path);
  const id = itemId(store.register(registration("0a1b2c3d4e5f")));
  assert.equal(store.item(id)?.canonicalProjectId, null);
  for (const blank of ["", "   ", "not-a-uuid"]) {
    assert.deepEqual(commitProject(store, id, "0a1b2c3d4e5f", blank), { kind: "accepted" }, JSON.stringify(blank));
    assert.equal(store.item(id)?.canonicalProjectId, null, JSON.stringify(blank));
  }
  store.close();
  store = openStore(path);
  assert.equal(store.item(id)?.canonicalProjectId, null, "an empty ID stays empty across a reopen");
  assert.deepEqual(commitProject(store, id, "0a1b2c3d4e5f", LINEAR_UUID.toUpperCase()), { kind: "accepted", filled: true });
  assert.deepEqual([store.item(id)?.canonicalProjectId, store.item(id)?.version], [LINEAR_UUID, 1], "filling it is not an input change");
  assert.deepEqual(commitProject(store, id, "0a1b2c3d4e5f", OTHER_UUID), { kind: "accepted" }, "a second fill with another ID reports nothing");
  assert.deepEqual(commitProject(store, id, "0a1b2c3d4e5f", LINEAR_UUID), { kind: "accepted" }, "a repeat of the same ID reports nothing");
  assert.equal(store.item(id)?.canonicalProjectId, LINEAR_UUID);
  store.close();
  store = openStore(path);
  assert.equal(store.item(id)?.canonicalProjectId, LINEAR_UUID, "the stored ID survives a reopen");
  store.close();
});

void test("CAI-5558: only an accepted project commit for a live item fills, and an input update at the version read before the fill keeps it", (context) => {
  const store = openStore(scratch(context));
  const id = itemId(store.register(registration("0a1b2c3d4e5f")));
  const versionBefore = store.item(id)!.version;
  assert.deepEqual(commitProject(store, id, "0a1b2c3d4e5f", LINEAR_UUID, 2), { kind: "accepted", filled: true });
  assert.equal(store.updateInputs(id, versionBefore, { words: "New words" }).kind, "updated");
  assert.deepEqual([store.item(id)?.canonicalProjectId, store.item(id)?.words], [LINEAR_UUID, "New words"]);
  const other = itemId(store.register(registration("1b2c3d4e5f60")));
  const stale = store.beginRefresh(ref("1b2c3d4e5f60"), { role: "project" }, at(1), other);
  assert.ok(stale.kind === "begun");
  assert.equal(commitProject(store, other, "1b2c3d4e5f60", undefined, 2).kind, "accepted");
  assert.deepEqual(store.commitRefresh(stale.ticket, read(project, 1), { canonicalProjectId: OTHER_UUID }), { kind: "superseded" });
  assert.equal(store.item(other)?.canonicalProjectId, null, "a superseded commit fills nothing");
  const membership = store.beginRefresh(ref("1b2c3d4e5f60"), { role: "membership" }, at(3), other);
  assert.ok(membership.kind === "begun");
  assert.throws(() => store.commitRefresh(membership.ticket, read({ members: [] }), { canonicalProjectId: OTHER_UUID }), /project commit/u);
  assert.deepEqual(store.remove(other), { kind: "removed", found: true, itemIds: [other] });
  store.close();
});

void test("CAI-5558: registration and input updates cannot set the canonical project ID, and a stored value that is not a UUID is unreadable", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  assert.equal(store.register({ ...registration("0a1b2c3d4e5f"), canonicalProjectId: LINEAR_UUID }).kind, "invalid");
  const id = itemId(store.register(registration("0a1b2c3d4e5f")));
  assert.equal(store.updateInputs(id, 1, { canonicalProjectId: LINEAR_UUID }).kind, "invalid");
  assert.equal(store.item(id)?.canonicalProjectId, null);
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE tracked_items SET canonical_project_id = ? WHERE item_id = ?").run("0a1b2c3d4e5f", id);
  raw.close();
  assert.throws(() => store.item(id), /unreadable/u);
  store.close();
});

void test("CAI-6840: a version 10 store keeps each notice's time and reads it as told to no crew, and what is stored later survives a reopen", (context) => {
  const path = versionOneCopy(context, 10);
  const raw = new DatabaseSync(path);
  raw.exec(`INSERT INTO keel_notices VALUES ('item-1', 'issue-a', '${at(1)}'), ('item-2', 'issue-b', '${at(2)}')`);
  raw.close();
  let store = openStore(path);
  const moved = (issueId: string, time: string) => ({ issueId, outsideSince: time, crew: null, toldTimes: 0, directorToldAt: time, lastNoticeAt: time });
  assert.deepEqual(["item-1", "item-2"].map((itemId) => store.keelNotices(itemId)), [[moved("issue-a", at(1))], [moved("issue-b", at(2))]]);
  const row = { issueId: "issue-c", outsideSince: at(3), crew: "providers-orch", toldTimes: 1, directorToldAt: null, lastNoticeAt: at(4) };
  assert.equal(store.saveKeelNotices("item-1", [row], ["issue-a"]).kind, "saved");
  store.close();
  store = openStore(path);
  assert.deepEqual([store.keelNotices("item-1"), store.keelNotices("item-2").length, store.listItems().length], [[row], 1, 2]);
  store.close();
});

void test("CAI-5281: a version 11 store keeps its notices as tickets outside the plan, and a ready one stored later survives a reopen", (context) => {
  const path = versionOneCopy(context, 11);
  const raw = new DatabaseSync(path);
  raw.exec(`INSERT INTO keel_notices VALUES ('item-1', 'issue-a', '${at(1)}', 'providers-orch', 2, '${at(3)}', '${at(2)}')`);
  raw.close();
  let store = openStore(path);
  const outside = { issueId: "issue-a", outsideSince: at(1), crew: "providers-orch", toldTimes: 2, directorToldAt: at(3), lastNoticeAt: at(2) };
  assert.deepEqual(store.keelNotices("item-1"), [outside]);
  const ready = { ...outside, kind: "ready" as const, issueId: "issue-b" };
  assert.equal(store.saveKeelNotices("item-1", [ready]).kind, "saved");
  store.close();
  store = openStore(path);
  assert.deepEqual(store.keelNotices("item-1"), [outside, ready]);
  store.close();
});

void test("a store of the version before keeps its items and takes outside ticket answers, which survive a reopen until their connection goes", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length);
  const ticket = { issueId: "issue-1", key: "OPS-7", url: "https://localhost/issue/OPS-7", statusName: "Done", category: "completed" } as const;
  const entries = new Map([["PER-7", { answer: { readAt: at(1), ticket }, failure: { at: at(2), reason: "rate-limited" } }], ["PER-8", { answer: { readAt: at(1), ticket: null }, failure: null }]]);
  let store = openStore(path);
  const before = store.outsideStamp();
  for (const connectionId of ["linear-work", "gone-work"]) assert.equal(store.saveOutsideTickets(connectionId, entries).kind, "saved");
  assert.notEqual(store.outsideStamp(), before);
  store.close();
  store = openStore(path);
  assert.deepEqual(store.outsideTicketConnections().sort(), ["gone-work", "linear-work"]);
  assert.deepEqual([store.listItems().length, store.outsideTicketsAsStored("linear-work")], [2, entries]);
  assert.equal(store.keepOutsideTickets(new Set(["linear-work"])).kind, "kept");
  assert.deepEqual([store.outsideTicketsAsStored("linear-work").size, store.outsideTicketsAsStored("gone-work").size], [2, 0]);
  store.close();
});

void test("a store of the version before keeps its items and takes ticket requirements, which survive a reopen until their connection goes", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length);
  const entries = new Map([["issue-1", { answer: { readAt: at(1), checkRun: "run-2", verdict: { outcome: "not-in-ticket", headingRun: null, missing: ["codex 1"], uncounted: [] } }, failure: null }]] as const);
  let store = openStore(path);
  for (const connectionId of ["linear-work", "gone-work"]) assert.equal(store.saveTicketRequirements(connectionId, entries).kind, "saved");
  store.close();
  store = openStore(path);
  assert.equal(store.keepTicketRequirements(new Set(["linear-work"])).kind, "kept");
  assert.deepEqual([store.listItems().length, store.ticketRequirements("linear-work"), store.ticketRequirements("gone-work").size], [2, entries, 0]);
  store.close();
});

void test("CAI-6167: the membership stamp moves on every confirmed project or membership commit, in order or not, and on a drop, but not on a failed read or a keel commit", (context) => {
  const store = openStore(scratch(context));
  const first = itemId(store.register(registration("project-1")));
  itemId(store.register(registration("project-2")));
  const moved = (label: string, change: () => void, expected: boolean) => {
    const before = store.membershipStamp();
    change();
    assert.equal(store.membershipStamp() !== before, expected, label);
  };
  moved("a confirmed project read", () => assert.equal(store.commitRefresh(begin(store, ref("project-1"), { role: "project" }, 1), read(project)).kind, "accepted"), true);
  for (const project of ["project-1", "project-2"]) assert.equal(store.commitRefresh(begin(store, ref(project), { role: "membership" }, 2), read({ members: [] })).kind, "accepted");
  // Both rows exist, so the out-of-order commit below changes neither the row count nor the newest sequence.
  const earlier = begin(store, ref("project-1"), { role: "membership" }, 3);
  const later = begin(store, ref("project-2"), { role: "membership" }, 4);
  moved("the later read committed first", () => assert.equal(store.commitRefresh(later, read({ members: [] })).kind, "accepted"), true);
  moved("the earlier read committed after it", () => assert.equal(store.commitRefresh(earlier, read({ members: [completedMember] })).kind, "accepted"), true);
  moved("a failed membership read", () => assert.equal(store.commitRefresh(begin(store, ref("project-1"), { role: "membership" }, 5), failed).kind, "accepted"), false);
  moved("a keel read", () => assert.equal(store.commitRefresh(begin(store, ref("project-1"), { role: "keel", ...KEEL_SOURCE }, 6), read(KEEL_SNAPSHOT)).kind, "accepted"), false);
  moved("removing an item drops its project and membership rows", () => assert.equal(store.remove(first).kind, "removed"), true);
  store.close();
});

void test("CAI-5428: a store of the version before keeps every item with no orchestrator named, and a name set on it survives a reopen", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length);
  let store = openStore(path);
  assert.deepEqual(store.listItems().map((item) => [item.itemId, item.words, item.orchestratorName]), [["item-1", "Project project-1", undefined], ["item-2", "Project project-2", undefined]]);
  assert.deepEqual(store.setOrchestratorName("item-1", " providers-orch "), { kind: "saved" });
  store.close();
  store = openStore(path);
  assert.deepEqual(store.listItems().map((item) => item.orchestratorName), [" providers-orch ", undefined], "the exact name is kept");
  store.close();
});

void test("CAI-5428: naming an orchestrator leaves the item version, null clears it, and an unknown item, an initiative or an unusable name stores nothing", (context) => {
  const store = openStore(scratch(context));
  const id = itemId(store.register(registration("project-1")));
  const initiative = store.registerInitiative({ initiativeRef: ref("a1b2c3d4e5f6"), tier: "now" });
  assert.ok(initiative.kind === "registered");
  assert.deepEqual(store.setOrchestratorName(id, "providers-orch"), { kind: "saved" });
  assert.deepEqual([store.item(id)?.orchestratorName, store.item(id)?.version], ["providers-orch", 1]);
  assert.equal(store.updateInputs(id, 1, { words: "New words" }).kind, "updated", "an update read before the name was set does not conflict");
  assert.equal(store.updateInputs(id, 2, { orchestratorName: "lane-1" }).kind, "invalid", "an item update cannot set it");
  for (const name of ["", "  ", "two\nlines", "n".repeat(201)]) assert.equal(store.setOrchestratorName(id, name).kind, "invalid", JSON.stringify(name));
  assert.deepEqual([store.setOrchestratorName("gone", "x"), store.setOrchestratorName(initiative.initiativeId, "x")], [{ kind: "not-found" }, { kind: "not-found" }]);
  assert.equal(store.item(id)?.orchestratorName, "providers-orch");
  assert.deepEqual(store.setOrchestratorName(id, null), { kind: "saved" });
  assert.equal(store.item(id)?.orchestratorName, undefined);
  store.close();
});

void test("a store of the version before says nothing about who made its changes, and a recorded name change is kept after a clear and a reopen", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length);
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tracked_items SET orchestrator_name = 'providers-orch' WHERE item_id = 'item-1'");
  raw.close();
  let store = openStore(path);
  const recorded = () => store.listItems().map(({ orchestratorName, addedBy, orchestratorSetBy }) => [orchestratorName, addedBy, orchestratorSetBy]);
  assert.deepEqual(recorded(), [["providers-orch", undefined, undefined], [undefined, undefined, undefined]]);
  const setBy = { kind: "director", ref: { kind: "cairn", node: "member-a", value: "director" }, name: "two\nlines" } as const;
  assert.deepEqual(store.setOrchestratorName("item-1", null, setBy), { kind: "saved" });
  store.close();
  store = openStore(path);
  assert.deepEqual(recorded(), [[undefined, undefined, { ...setBy, name: null }], [undefined, undefined, undefined]], "a name the page could not show is stored as none");
  store.close();
});

const byCommand = { kind: "host-command" } as const;
const byDirector = { kind: "director", ref: { kind: "session", node: "member-a", value: "director" }, name: "example-director" } as const;
const FIRST = { sequence: 0, listed: [], limit: 1, operatorFromRound: 4, unreadable: [], setAt: null, setBy: null };
const boardSetting = (store: TrackedWorkStore) => store.boardSetting((error) => assert.fail(String(error)));
const settingRows = (path: string) => {
  const raw = new DatabaseSync(path);
  try { return raw.prepare("SELECT * FROM board_settings ORDER BY sequence").all().map((row) => ({ ...row })); } finally { raw.close(); }
};
/** A store with three tracked projects, their IDs in the order they were added. The case closes it. */
function storeWithProjects(context: TestContext, options: TrackedWorkStoreOptions = {}) {
  const path = scratch(context);
  const store = openStore(path, options);
  const [first, second, third] = ["project-1", "project-2", "project-3"].map((name) => itemId(store.register(registration(name))));
  return { path, store, first: first!, second: second!, third: third! };
}

void test("an empty store gives the first board setting, and each change adds one row that keeps what it leaves out and gives the setting before it", (context) => {
  let minute = 0;
  const { path, store, first, second } = storeWithProjects(context, { now: () => new Date(at(minute)) });
  assert.deepEqual(boardSetting(store), { ...FIRST, projects: [], skipped: [], previous: null });
  minute = 1;
  const one = { ...FIRST, sequence: 1, listed: [first, second], setAt: at(1), setBy: { kind: "director", name: "example-director" } };
  assert.deepEqual(store.changeBoardSetting({ projects: [first, second] }, byDirector), { kind: "saved", setting: { ...one, projects: [first], skipped: [], previous: FIRST } });
  minute = 2;
  assert.equal(store.changeBoardSetting({ limit: 2 }, byCommand).kind, "saved");
  const two = { ...one, sequence: 2, limit: 2, setAt: at(2), setBy: byCommand };
  assert.deepEqual(boardSetting(store), { ...two, projects: [first, second], skipped: [], previous: one });
  assert.equal(store.changeBoardSetting({ limit: 2 }, byDirector).kind, "saved");
  assert.deepEqual(boardSetting(store).previous, one, "a change sent twice still leads back");
  minute = 3;
  assert.equal(store.changeBoardSetting({ operatorFromRound: 3 }, byCommand).kind, "saved");
  assert.partialDeepStrictEqual(boardSetting(store), { listed: [first, second], limit: 2, operatorFromRound: 3 });
  const row = { projects: JSON.stringify([first, second]), project_limit: 2, operator_from_round: 4, set_by: JSON.stringify(byCommand) };
  assert.deepEqual(settingRows(path), [
    { ...row, sequence: 1, project_limit: 1, set_at: at(1), set_by: JSON.stringify(byDirector) }, { ...row, sequence: 2, set_at: at(2) }, { ...row, sequence: 3, operator_from_round: 3, set_at: at(3) },
  ]);
  store.close();
});

void test("a bad board setting change, an untracked project and a caller whose proof ended write no row", (context) => {
  const { path, store, first, second } = storeWithProjects(context);
  for (const bad of [{}, { limit: undefined }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: "2" }, { operatorFromRound: 0 }, { operatorFromRound: 11 }, { projects: [first, first] }, { projects: [""] }, { projects: first }, { projects: null }, { limit: 2, tier: "now" }, null]) {
    assert.equal(store.changeBoardSetting(bad, byCommand).kind, "invalid", JSON.stringify(bad));
  }
  assert.deepEqual(store.changeBoardSetting({ projects: [first, "gone"] }, byCommand), { kind: "not-found" });
  assert.deepEqual(store.changeBoardSetting({ projects: [first] }, byCommand, () => false), { kind: "denied" });
  assert.deepEqual(settingRows(path), []);
  for (const projects of [[first, second], [second]]) assert.equal(store.changeBoardSetting({ projects }, byCommand).kind, "saved");
  assert.equal(store.remove(first).kind, "removed");
  assert.equal(store.changeBoardSetting({ projects: [first, second] }, byCommand).kind, "saved", "the setting before can be put back after a project left the board");
  assert.equal(store.changeBoardSetting({ limit: 50 }, byCommand).kind, "saved", "room for every project on the board");
  store.close();
});

void test("the board setting's limit cuts the list as written, so a project that left the board is named and none moves up", (context) => {
  const { store, first, second, third } = storeWithProjects(context);
  assert.equal(store.changeBoardSetting({ projects: [first, second, third], limit: 2 }, byCommand).kind, "saved");
  assert.equal(store.remove(first).kind, "removed");
  assert.partialDeepStrictEqual(boardSetting(store), { projects: [second], skipped: [first], listed: [first, second, third] });
  store.close();
});

void test("damaged board setting fields are named: projects give none, and a number gives the newest older one that can be read", (context) => {
  const { path, store, first } = storeWithProjects(context);
  for (const change of [{ projects: [first], limit: 3, operatorFromRound: 2 }, { limit: 2, operatorFromRound: 3 }, { limit: 5, operatorFromRound: 5 }]) assert.equal(store.changeBoardSetting(change, byCommand).kind, "saved");
  const good = boardSetting(store);
  const damage = (sql: string) => {
    const raw = new DatabaseSync(path);
    try { raw.exec(sql); } finally { raw.close(); }
  };
  const cases = [
    ["projects = '[7]'", { projects: [], listed: [], unreadable: ["projects"] }],
    ["projects = '[\"cut'", { projects: [], listed: [], unreadable: ["projects"] }],
    ["project_limit = 0", { limit: 2, unreadable: ["limit"] }],
    ["operator_from_round = 99", { operatorFromRound: 3, unreadable: ["operatorFromRound"] }],
    ["set_at = 'noon'", { setAt: null, unreadable: ["setAt"] }],
    ["set_by = '{'", { setBy: null, unreadable: ["setBy"] }],
    ["projects = '', project_limit = -1, operator_from_round = 0, set_at = '', set_by = '{}'",
      { projects: [], listed: [], limit: 2, operatorFromRound: 3, setAt: null, setBy: null, unreadable: ["projects", "limit", "operatorFromRound", "setAt", "setBy"] }],
  ] as const;
  const [restored] = settingRows(path).slice(-1) as Record<string, string | number>[];
  for (const [set, expected] of cases) {
    damage(`UPDATE board_settings SET ${set} WHERE sequence = 3`);
    assert.deepEqual(boardSetting(store), { ...good, ...expected }, set);
    damage(`UPDATE board_settings SET ${Object.entries(restored!).map(([column, value]) => `${column} = '${value}'`).join(", ")} WHERE sequence = 3`);
  }
  damage("UPDATE board_settings SET project_limit = 0 WHERE sequence > 1");
  assert.equal(boardSetting(store).limit, 3);
  damage("UPDATE board_settings SET project_limit = 0");
  assert.equal(boardSetting(store).limit, 1, "no older number can be read");
  assert.equal(store.changeBoardSetting({ limit: 1 }, byCommand).kind, "saved");
  assert.partialDeepStrictEqual(boardSetting(store), { sequence: 4, projects: [first], limit: 1, unreadable: [] });
  damage("ALTER TABLE board_settings RENAME TO gone");
  const failures: unknown[] = [];
  assert.deepEqual(store.boardSetting((error) => failures.push(error)),
    { ...FIRST, sequence: null, projects: [], skipped: [], previous: null, unreadable: ["projects", "limit", "operatorFromRound", "setAt", "setBy"] });
  assert.equal(failures.length, 1);
  store.close();
});

void test("a store of the version before keeps its items and takes a board setting, which survives a reopen", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length - 1);
  let store = openStore(path);
  assert.equal(boardSetting(store).sequence, 0);
  assert.equal(store.changeBoardSetting({ projects: ["item-2"] }, byCommand).kind, "saved");
  store.close();
  store = openStore(path);
  assert.deepEqual([store.listItems().length, boardSetting(store).projects], [2, ["item-2"]]);
  store.close();
});

const minuteMs = (minute: number): number => Date.parse(at(0)) + minute * 60_000;
const ticketSubject = (issueId: string): BoardSubject => ({ kind: "ticket", ref: ref(issueId) });
const leaving = (issueId: string): BoardEnd => ({ subject: ticketSubject(issueId), reason: "ticket-left" });
const NOTHING_KEPT = { order: "not-judged", commits: [] } as const;
const buildStep = (key: string, run?: string): BoardAnswer => ({ kind: "step", step: "start-build", target: { ticket: key, ...(run === undefined ? {} : { run }) }, notJudged: ["free-places"], oldestReadMs: 60_000 });
const stopOf = (key: string, type: "draft" | "same-stop-again" | "tickets-not-read" = "draft", head = "6a11155"): Extract<BoardAnswer, { kind: "stop" }> =>
  ({ kind: "stop", type, group: "decision", action: "mark-ready-or-close", facts: { head }, cause: JSON.stringify([key, "draft"]), notJudged: [], oldestReadMs: null });
const finding = (key: string, answer: BoardAnswer, minute: number, projects = ["project-1"]): BoardFinding =>
  ({ subject: ticketSubject(`issue-${key}`), ticketKey: key, projects: projects.map((project) => ref(project)), answer, firstSeenMs: minuteMs(minute) });
const boardPass = (minute: number, change: Partial<BoardPass> = {}): BoardPass =>
  ({ atMs: minuteMs(minute), recorded: { project: ref("project-1"), continues: true, ...NOTHING_KEPT }, rulesVersion: 1, setting: 3, answers: [], ended: [], cleared: [], ...change });
function savePass(store: TrackedWorkStore, minute: number, change: Partial<BoardPass> = {}): void {
  assert.deepEqual(store.saveBoardPass(boardPass(minute, change)), { kind: "saved" });
}
/** The rows as stored, for what no read of the store gives yet: ended steps and the recorded times. */
function boardRows(path: string, sql: string): unknown[][] {
  const raw = new DatabaseSync(path);
  try {
    return raw.prepare(sql).all().map((row) => Object.values(row));
  } finally {
    raw.close();
  }
}
const ENTRY_TIMES = "SELECT entry_id, first_seen_ms, ended_ms, cleared_ms, first_entry_id FROM board_entries ORDER BY entry_id";
const RECORDED_TIMES = "SELECT external_id, from_ms, until_ms FROM board_recorded ORDER BY external_id, from_ms";

void test("the board record gets one entry each time a ticket's answer changes, whole and as first given, also under another setting", (context) => {
  const path = scratch(context);
  let store = openStore(path);
  const first = finding("CAI-1", buildStep("CAI-1"), 1);
  savePass(store, 2, { answers: [first] });
  const entry = { ...first, entryId: 1, rulesVersion: 1, setting: 3, endedMs: null, clearedMs: null, firstEntryId: null };
  assert.deepEqual(store.boardRecord().open, [entry]);
  savePass(store, 3, { answers: [{ ...first, answer: { ...first.answer, oldestReadMs: 5, notJudged: [] }, firstSeenMs: minuteMs(3) }], rulesVersion: 2, setting: 4 });
  store.close();
  store = openStore(path);
  assert.deepEqual(store.boardRecord(), { open: [entry], uncleared: [], clearedCauses: new Set(), unreadable: [] }, "the same answer again");
  const changed = finding("CAI-1", buildStep("CAI-1", "run-2"), 4);
  savePass(store, 5, { answers: [changed], rulesVersion: 2, setting: 4 });
  assert.deepEqual(store.boardRecord().open, [{ ...entry, ...changed, entryId: 2, rulesVersion: 2, setting: 4 }]);
  assert.deepEqual(boardRows(path, ENTRY_TIMES), [[1, minuteMs(1), minuteMs(4), null, null], [2, minuteMs(4), null, null, null]], "the old target ends when the new one began");
  savePass(store, 6, { answers: [finding("CAI-1", stopOf("CAI-1"), 6)] });
  savePass(store, 7, { answers: [finding("CAI-1", stopOf("CAI-1", "draft", "another-head"), 7)] });
  assert.deepEqual(store.boardRecord().open.map(({ entryId, answer }) => [entryId, answer]), [[3, stopOf("CAI-1")]], "other facts, the same stop");
  const differing: readonly BoardAnswer[] = [
    stopOf("CAI-1", "same-stop-again"), { ...stopOf("CAI-1", "same-stop-again"), cause: "another cause" }, buildStep("CAI-1", "run-2"),
    { kind: "step", step: "copy-requirements", target: { ticket: "CAI-1", run: "run-2" }, notJudged: [], oldestReadMs: null },
  ];
  differing.forEach((answer, index) => {
    savePass(store, 8 + index, { answers: [finding("CAI-1", answer, 8 + index)] });
    assert.deepEqual(store.boardRecord().open.map((open) => [open.entryId, open.answer]), [[4 + index, answer]], "one part differs from the answer before");
  });
  store.close();
});

void test("a stop that ended without being cleared stays uncleared, and each return names its first entry", (context) => {
  const path = scratch(context);
  let store = openStore(path);
  for (const minute of [1, 3, 5]) {
    savePass(store, minute, { answers: [finding("CAI-1", stopOf("CAI-1"), minute)] });
    savePass(store, minute + 1, { ended: [leaving("issue-CAI-1")] });
    store.close();
    store = openStore(path);
  }
  const { open, uncleared, clearedCauses } = store.boardRecord();
  assert.deepEqual([open, uncleared.map(({ entryId, endedMs, clearedMs, firstEntryId }) => [entryId, endedMs, clearedMs, firstEntryId]), clearedCauses.size],
    [[], [[1, minuteMs(2), null, null], [2, minuteMs(4), null, 1], [3, minuteMs(6), null, 1]], 0]);
  store.close();
});

void test("a cleared stop gives its cause back, its return names no earlier entry, and another ticket's stop of the same type is not cleared", (context) => {
  const store = openStore(scratch(context));
  const [one, other] = [stopOf("CAI-1"), stopOf("CAI-2")];
  savePass(store, 1, { answers: [finding("CAI-1", one, 1), finding("CAI-2", other, 1)] });
  assert.equal(store.saveBoardPass(boardPass(2, { cleared: [one.cause] })).kind, "invalid", "a stop that is still the answer");
  savePass(store, 3, { ended: [leaving("issue-CAI-1"), leaving("issue-CAI-2")] });
  savePass(store, 4, { cleared: [one.cause] });
  const cleared = store.boardRecord();
  assert.deepEqual([[...cleared.clearedCauses], cleared.uncleared.map(({ ticketKey }) => ticketKey)], [[one.cause], ["CAI-2"]]);
  savePass(store, 5, { answers: [finding("CAI-1", stopOf("CAI-1", "same-stop-again"), 5), finding("CAI-2", other, 5)] });
  const back = store.boardRecord();
  assert.deepEqual(back.open.map(({ ticketKey, firstEntryId }) => [ticketKey, firstEntryId]), [["CAI-1", null], ["CAI-2", 2]]);
  assert.deepEqual([...back.clearedCauses], [one.cause], "the earlier entry stays cleared");
  store.close();
});

void test("a doubt about a project is one entry, and a ticket in two projects is one entry that names both", (context) => {
  const store = openStore(scratch(context));
  const doubt: BoardFinding = { subject: { kind: "project", ref: ref("project-1") }, ticketKey: null, projects: [ref("project-1")], answer: stopOf("project-1", "tickets-not-read"), firstSeenMs: minuteMs(1) };
  // A ticket with the project's own ID, so only the kind tells the two apart.
  const ticket: BoardFinding = { ...finding("CAI-1", buildStep("CAI-1"), 1), subject: ticketSubject("project-1") };
  savePass(store, 1, { answers: [doubt, ticket] });
  savePass(store, 2, { recorded: { project: ref("project-2"), continues: false, ...NOTHING_KEPT }, answers: [{ ...ticket, projects: [ref("project-2"), ref("project-1")] }] });
  assert.deepEqual(store.boardRecord().open.map(({ subject, ticketKey, projects }) => [subject.kind, ticketKey, projects.map(({ externalId }) => externalId)]),
    [["project", null, ["project-1"]], ["ticket", "CAI-1", ["project-1", "project-2"]]]);
  store.close();
});

void test("a board pass that fails halfway, meets a busy store or holds a bad value writes nothing", (context) => {
  const path = scratch(context);
  let failing = false;
  const store = openStore(path, {
    busyTimeoutMs: 0,
    databaseFactory(file) {
      const database = new DatabaseSync(file);
      return {
        exec: (sql: string) => database.exec(sql),
        close: () => database.close(),
        get isTransaction() { return database.isTransaction; },
        prepare(sql: string) {
          if (failing && sql.startsWith("DELETE FROM board_recorded")) throw new Error("crash after all is written");
          return database.prepare(sql);
        },
      };
    },
  });
  const stop = stopOf("CAI-1");
  savePass(store, 1, { answers: [finding("CAI-1", stop, 1)] });
  const rows = () => ["board_entries", "board_recorded", "board_orders", "board_commits"].map((table) => boardRows(path, `SELECT * FROM ${table}`));
  const before = rows();
  const recorded = { project: ref("project-1"), continues: false, order: [{ task: "1.1", ticket: "CAI-2", issue: ref("issue-CAI-2") }], commits: [{ pullRequest: "o/r#7", head: "6a11155", readMs: minuteMs(3) }] };
  const change = boardPass(3, { recorded, answers: [finding("CAI-2", buildStep("CAI-2"), 3)], ended: [leaving("issue-CAI-1")], cleared: [stop.cause] });
  failing = true;
  assert.throws(() => store.saveBoardPass(change), /crash after all/u);
  assert.deepEqual(rows(), before, "a crash");
  failing = false;
  const holder = new DatabaseSync(path);
  holder.exec("BEGIN IMMEDIATE");
  assert.deepEqual(store.saveBoardPass(change), { kind: "busy" });
  holder.exec("ROLLBACK");
  holder.close();
  assert.deepEqual(rows(), before, "a busy store");
  const good = finding("CAI-2", buildStep("CAI-2"), 3);
  const bad: Readonly<Record<string, Partial<BoardPass>>> = {
    "time": { atMs: Number.NaN }, "setting": { setting: -1 }, "rules version": { rulesVersion: 1.5 },
    "ticket key": { answers: [good, { ...good, ticketKey: " " }] },
    "projects": { answers: [good, { ...good, projects: [] }] },
    "cause": { answers: [good, { ...good, answer: { ...stop, cause: "" } }] },
    "ticket key of a project": { answers: [good, { ...good, subject: { kind: "project", ref: ref("project-1") } }] },
    "subject": { answers: [good], ended: [leaving("")] },
    "cleared cause": { answers: [good], cleared: [""] },
    "end reason": { ended: [{ ...leaving("issue-CAI-1"), reason: "gone" as "ticket-left" }] },
    "ticket of a task": { recorded: { ...recorded, order: [{ task: "1.1", ticket: "", issue: null }] } },
    "read of a commit": { recorded: { ...recorded, commits: [{ pullRequest: "o/r#7", head: "6a11155", readMs: Number.NaN }] } },
  };
  for (const [what, value] of Object.entries(bad)) {
    assert.deepEqual(store.saveBoardPass({ ...change, ...value }), { kind: "invalid", message: `${what} is not valid` });
    assert.deepEqual(rows(), before, what);
  }
  assert.equal(store.saveBoardPass(change).kind, "saved", "the pass itself was good");
  assert.deepEqual(rows().map(({ length }) => length), [2, 2, 2, 1]);
  store.close();
});

void test("a damaged board entry is named, never counts as cleared, hides no other, and gives way to the next answer", (context) => {
  const damages = {
    "answer that is no JSON": "answer = '{'", "answer without its kind": "answer = '{}'", "step in place of a stop": `answer = '{"kind":"step","step":"clean-up","target":{},"notJudged":[],"oldestReadMs":null}'`,
    "lost cause": "cause = NULL", "projects": "projects = '[]'", "ticket key": "ticket_key = NULL", "kind": "kind = 'lane'",
    "cleared without an end": "ended_ms = NULL", "negative time": "first_seen_ms = -1",
  };
  const [stop, other] = [stopOf("CAI-1"), stopOf("CAI-2")];
  for (const [what, damage] of Object.entries(damages)) {
    const path = scratch(context);
    const store = openStore(path);
    savePass(store, 1, { answers: [finding("CAI-1", stop, 1), finding("CAI-2", other, 1), finding("CAI-3", buildStep("CAI-3"), 1)] });
    savePass(store, 2, { ended: [leaving("issue-CAI-1"), leaving("issue-CAI-2")], cleared: [stop.cause, other.cause] });
    const raw = new DatabaseSync(path);
    raw.exec(`UPDATE board_entries SET ${damage} WHERE entry_id = 1`);
    raw.close();
    const { open, clearedCauses, unreadable } = store.boardRecord();
    assert.deepEqual([open.map(({ ticketKey }) => ticketKey), [...clearedCauses]], [["CAI-3"], [other.cause]], what);
    assert.deepEqual(unreadable.map(({ entryId, ref: { externalId }, ended }) => [entryId, externalId, ended]), [[1, "issue-CAI-1", what !== "cleared without an end"]], what);
    if (what !== "lost cause" && what !== "kind") {
      savePass(store, 3, { answers: [finding("CAI-1", stop, 3)] });
      assert.deepEqual(store.boardRecord().open.map(({ ticketKey, firstEntryId }) => [ticketKey, firstEntryId]), [["CAI-3", null], ["CAI-1", 1]], what);
    }
    store.close();
  }
});

void test("the board's recorded time goes on in one interval, a gap starts the next, and each project has its own", (context) => {
  const path = scratch(context);
  let store = openStore(path);
  const recorded = (project: string, continues: boolean) => ({ recorded: { project: ref(project), continues, ...NOTHING_KEPT } });
  savePass(store, 1, recorded("project-1", true));
  savePass(store, 2, { ...recorded("project-1", true), setting: 4 });
  savePass(store, 2, recorded("project-2", false));
  store.close();
  store = openStore(path);
  savePass(store, 9, recorded("project-1", false));
  savePass(store, 10, recorded("project-1", true));
  savePass(store, 11, { recorded: null });
  assert.deepEqual(boardRows(path, RECORDED_TIMES), [["project-1", minuteMs(1), minuteMs(2)], ["project-1", minuteMs(9), minuteMs(10)], ["project-2", minuteMs(2), minuteMs(2)]]);
  store.close();
});

void test("ended board entries and old intervals go after 90 days, also in a pass over no project, and an entry that has not ended stays", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  savePass(store, 0, { answers: [finding("CAI-1", stopOf("CAI-1"), 0), finding("CAI-2", buildStep("CAI-2"), 0)] });
  savePass(store, 1, { ended: [leaving("issue-CAI-1")] });
  savePass(store, 2, { recorded: null, answers: [finding("CAI-1", stopOf("CAI-1"), 2)] });
  savePass(store, 3, { recorded: null, ended: [leaving("issue-CAI-1")] });
  const left = () => [boardRows(path, "SELECT ticket_key FROM board_entries ORDER BY entry_id").flat(), boardRows(path, RECORDED_TIMES).length];
  assert.equal(BOARD_RECORD_KEEP_MS, 90 * 24 * 60 * 60_000);
  assert.equal(store.saveBoardPass({ ...boardPass(1, { recorded: null }), atMs: minuteMs(1) + BOARD_RECORD_KEEP_MS }).kind, "saved");
  assert.deepEqual(left(), [["CAI-1", "CAI-2", "CAI-1"], 1]);
  assert.equal(store.saveBoardPass({ ...boardPass(1, { recorded: null }), atMs: minuteMs(1) + BOARD_RECORD_KEEP_MS + 1 }).kind, "saved");
  assert.deepEqual(left(), [["CAI-2", "CAI-1"], 0]);
  savePass(store, 4, { recorded: null, answers: [finding("CAI-1", stopOf("CAI-1"), 4)] });
  assert.deepEqual(store.boardRecord().open.map(({ ticketKey, firstEntryId }) => [ticketKey, firstEntryId]), [["CAI-2", null], ["CAI-1", 1]], "the first entry is still named");
  const { cause } = stopOf("CAI-3");
  savePass(store, 5, { answers: [finding("CAI-3", stopOf("CAI-3"), 5)] });
  savePass(store, 6, { ended: [leaving("issue-CAI-3")], cleared: [cause] });
  const clearedAfter = (lateMs: number, change: Partial<BoardPass>) => {
    assert.equal(store.saveBoardPass({ ...boardPass(6, { recorded: null, ...change }), atMs: minuteMs(6) + BOARD_RECORD_KEEP_MS + lateMs }).kind, "saved");
    return [...store.boardRecord().clearedCauses];
  };
  assert.deepEqual(clearedAfter(1, { answers: [finding("CAI-3", stopOf("CAI-3", "same-stop-again"), 6)] }), [cause], "the pass that brings the stop back");
  assert.deepEqual(clearedAfter(2, {}), [cause], "while the stop is open");
  assert.deepEqual(clearedAfter(3, { ended: [leaving("issue-CAI-3")] }), [], "once it ended");
  store.close();
});

void test("a store without the board record takes it, and a project taken off the board keeps its entries until a pass ends them", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length - 2);
  let store = openStore(path);
  const [item, kept] = store.listItems();
  const stop = stopOf("CAI-1");
  savePass(store, 1, { recorded: { project: item!.projectRef, continues: false, ...NOTHING_KEPT }, answers: [{ ...finding("CAI-1", stop, 1), projects: [item!.projectRef] }] });
  assert.deepEqual(store.remove(item!.itemId), { kind: "removed", found: true, itemIds: [item!.itemId] });
  store.close();
  store = openStore(path);
  assert.deepEqual([store.listItems(), store.boardRecord().open.map(({ projects }) => projects)], [[kept], [[item!.projectRef]]]);
  savePass(store, 2, { recorded: null, ended: [leaving("issue-CAI-1")] });
  const { open, uncleared, clearedCauses } = store.boardRecord();
  assert.deepEqual([open, uncleared.map(({ ticketKey }) => ticketKey), clearedCauses.size], [[], ["CAI-1"], 0]);
  store.close();
});

const DAY_MS = 24 * 60 * 60_000;
const KEPT_PROJECT = ref("project-1");
const readyOrder = (...keys: string[]) => keys.map((key) => ({ task: key, ticket: key, issue: ref(`issue-${key}`) }));
const commitOf = (number: number, head: string, minute: number) => ({ pullRequest: `o/r#${number}`, head, readMs: minuteMs(minute) });

void test("a damaged row of what happened after a step is named by the read, spoils no entry and stops no pass", (context) => {
  const damages = {
    board_orders: "UPDATE board_orders SET ready = '{' WHERE order_id = 1",
    board_commits: "UPDATE board_commits SET head = ' ' WHERE head = 'aaa'",
    board_entries: "UPDATE board_entries SET end_reason = 'lost' WHERE entry_id = 1",
  };
  for (const [table, damage] of Object.entries(damages)) {
    const path = scratch(context);
    const store = openStore(path);
    savePass(store, 1, { answers: [finding("CAI-1", stopOf("CAI-1"), 1), finding("CAI-2", buildStep("CAI-2"), 1)], recorded: { project: KEPT_PROJECT, continues: false, order: readyOrder("CAI-2"), commits: [commitOf(7, "aaa", 1)] } });
    savePass(store, 2, { ended: [leaving("issue-CAI-1")], recorded: null });
    rawSql(path, damage);
    savePass(store, 3, { recorded: { project: KEPT_PROJECT, continues: true, order: readyOrder("CAI-2", "CAI-3"), commits: [commitOf(7, "bbb", 3)] } });
    const { entries, orders, commits, damaged } = store.boardEvidence();
    assert.deepEqual(damaged.map(({ table: named, row }) => [named, row]), [[table, 1]]);
    assert.deepEqual([entries.at(-1)!.entryId, orders.at(-1)!.order, commits.at(-1)], [2, readyOrder("CAI-2", "CAI-3"), commitOf(7, "bbb", 3)], table);
    const { open, uncleared, unreadable } = store.boardRecord();
    assert.deepEqual([open.length, uncleared.length, unreadable], [1, 1, []], table);
    store.close();
  }
});

void test("orders and commits go after 90 days, but not the order in force when they begin or a commit that is still shown", (context) => {
  const store = openStore(scratch(context));
  const pass = (atMs: number, order: ReturnType<typeof readyOrder>, ...commits: ReturnType<typeof commitOf>[]) =>
    assert.deepEqual(store.saveBoardPass({ ...boardPass(0), atMs, recorded: { project: KEPT_PROJECT, continues: true, order, commits } }), { kind: "saved" });
  const kept = () => { const { orders, commits } = store.boardEvidence(); return [orders.map(({ atMs }) => (atMs - minuteMs(0)) / 60_000), commits]; };
  const [merged, shown] = [commitOf(7, "aaa", 0), commitOf(8, "bbb", 0)];
  pass(minuteMs(0), readyOrder("CAI-1"), merged, shown);
  pass(minuteMs(1), readyOrder("CAI-2"), shown);
  const later = { ...shown, readMs: minuteMs(9) };
  pass(minuteMs(0) + BOARD_RECORD_KEEP_MS, readyOrder("CAI-2"), later);
  assert.deepEqual(kept(), [[0, 1], [merged, shown]], "the first order still held when the 90 days began");
  pass(minuteMs(1) + BOARD_RECORD_KEEP_MS, readyOrder("CAI-2"), later);
  assert.deepEqual(kept(), [[1], [merged, shown]], "a commit waits a day longer");
  pass(minuteMs(1) + BOARD_RECORD_KEEP_MS + DAY_MS, readyOrder("CAI-2"), later);
  assert.deepEqual(kept(), [[1], [shown]], "still in force and still shown, with the first read's time");
  savePass(store, 0, { recorded: null, atMs: minuteMs(3) + 3 * BOARD_RECORD_KEEP_MS });
  assert.deepEqual(kept(), [[], []], "nobody looked at the project any more");
  store.close();
});

void test("a commit last shown 89 days ago keeps its first read when another project's pass comes before it is shown again", (context) => {
  const store = openStore(scratch(context));
  const show = (atMs: number, readMs: number) => assert.equal(store.saveBoardPass({ ...boardPass(0), atMs, recorded: { project: KEPT_PROJECT, continues: true, order: [], commits: [{ ...commitOf(7, "aaa", 0), readMs }] } }).kind, "saved");
  show(minuteMs(0), minuteMs(0));
  show(minuteMs(-1) + DAY_MS, minuteMs(1));
  const backMs = minuteMs(1) + BOARD_RECORD_KEEP_MS;
  savePass(store, 0, { atMs: backMs, recorded: { project: ref("project-2"), continues: false, ...NOTHING_KEPT } });
  show(backMs, backMs);
  assert.deepEqual(store.boardEvidence().commits, [commitOf(7, "aaa", 0)]);
  store.close();
});

void test("a store of the version before keeps its board entries, which say that nobody kept why they ended", (context) => {
  const path = versionOneCopy(context, MIGRATIONS.length);
  const answer = JSON.stringify({ kind: "step", step: "start-build", target: { ticket: "CAI-1" }, notJudged: [], oldestReadMs: null });
  rawSql(path, `INSERT INTO board_entries (kind, connection_id, external_id, ticket_key, projects, answer, rules_version, setting, first_seen_ms, ended_ms)
    SELECT 'ticket', 'linear-work', 'issue-CAI-' || value, 'CAI-' || value, '[{"connectionId":"linear-work","externalId":"project-1"}]', '${answer}', 1, 3, ${minuteMs(1)}, iif(value = 1, ${minuteMs(2)}, NULL) FROM json_each('[1,2]');
    INSERT INTO board_recorded VALUES ('linear-work', 'project-1', ${minuteMs(1)}, ${minuteMs(2)})`);
  const store = openStore(path);
  assert.deepEqual([store.boardRecord().open.map(({ ticketKey }) => ticketKey), boardRows(path, RECORDED_TIMES).length], [["CAI-2"], 1]);
  const old = { entryId: 1, countedMs: null, endReason: "unknown", endedAfterGap: null };
  assert.deepEqual(store.boardEvidence(), { entries: [old, { ...old, entryId: 2, endReason: null }], orders: [], commits: [], damaged: [] });
  savePass(store, 3, { ended: [leaving("issue-CAI-2")], recorded: { project: KEPT_PROJECT, continues: true, order: "no-plan", commits: [commitOf(7, "aaa", 3)] } });
  const { entries, orders, commits } = store.boardEvidence();
  assert.deepEqual([entries, orders, commits], [[old, { ...old, entryId: 2, endReason: "ticket-left", endedAfterGap: false }],
    [{ project: KEPT_PROJECT, atMs: minuteMs(3), setting: 3, order: "no-plan" }], [commitOf(7, "aaa", 3)]]);
  store.close();
});

const WEEK_MS = 7 * DAY_MS;
/** A store whose clock is seven days and ten minutes after the first pass, so minute 10 is where the window starts. */
function boardListStore(context: TestContext, named = 2) {
  const opened = storeWithProjects(context, { now: () => new Date(minuteMs(10) + WEEK_MS) });
  const ids = [opened.first, opened.second, opened.third].slice(0, named);
  assert.equal(opened.store.changeBoardSetting({ projects: ids, limit: 3 }, byCommand).kind, "saved");
  return opened;
}
function listed(store: TrackedWorkStore, itemId?: string, take?: number) {
  const read = store.boardList(itemId, (error) => assert.fail(String(error)));
  if (read.kind !== "read") return assert.fail(read.kind);
  return read.draft.slice(take ?? read.draft.available);
}
const namedProjects = (list: ReturnType<typeof listed>) => list.projects.map((project) => (project.named ? project : assert.fail("not named")));
const stopsOf = (list: ReturnType<typeof listed>) => list.stops.map(({ group, types }) => [group, types.map(({ type, count }) => [type, count])]);
const stopAs = (key: string, type: string, group: string, cause = key): BoardAnswer =>
  ({ kind: "stop", type, group, action: "look-at-ticket", facts: {}, cause, notJudged: [], oldestReadMs: null }) as unknown as BoardAnswer;
const rawSql = (path: string, sql: string) => {
  const raw = new DatabaseSync(path);
  try { raw.exec(sql); } finally { raw.close(); }
};

void test("the board list gives every named project its open entries, stops first and oldest first, and a shared ticket in both", (context) => {
  const { store, first, second } = boardListStore(context);
  const wholeProject: BoardFinding = { subject: { kind: "project", ref: ref("project-2") }, ticketKey: null, projects: [ref("project-2")], answer: stopAs("p", "plan-not-read", "broken"), firstSeenMs: minuteMs(3) };
  savePass(store, 11, { answers: [
    finding("CAI-1", buildStep("CAI-1"), 1), finding("CAI-2", stopAs("CAI-2", "draft", "decision"), 5, ["project-1", "project-2"]),
    finding("CAI-3", stopAs("CAI-3", "no-class", "decision"), 4), wholeProject,
  ] });
  const list = listed(store);
  assert.deepEqual(namedProjects(list).map(({ itemId, name, entries }) => [itemId, name, entries.map((entry) => [entry.ticket, entry.kind, entry.name, entry.action, entry.since])]), [
    [first, "Ship the board", [["CAI-3", "stop", "no-class", "look-at-ticket", at(4)], ["CAI-2", "stop", "draft", "look-at-ticket", at(5)], ["CAI-1", "step", "start-build", null, at(1)]]],
    [second, "Ship the board", [[null, "stop", "plan-not-read", "look-at-ticket", at(3)], ["CAI-2", "stop", "draft", "look-at-ticket", at(5)]]],
  ]);
  assert.deepEqual(stopsOf(list), [["waits", []], ["decision", [["draft", 1], ["no-class", 1]]], ["broken", [["plan-not-read", 1]]]], "the shared ticket counts once");
  store.close();
});

void test("the board list says that a project the setting does not name is not named, and lists no project when the setting names none", (context) => {
  const { store, third } = boardListStore(context);
  savePass(store, 11, { answers: [finding("CAI-1", stopAs("CAI-1", "draft", "decision"), 1, ["project-3"])] });
  assert.deepEqual(listed(store, third), { ...listed(store, third), projects: [{ itemId: third, name: "Ship the board", named: false, overLimit: false }], stops: [{ group: "waits", types: [] }, { group: "decision", types: [] }, { group: "broken", types: [] }] });
  assert.deepEqual(store.boardList("gone", (error) => assert.fail(String(error))), { kind: "not-found" });
  assert.equal(store.changeBoardSetting({ projects: [] }, byCommand).kind, "saved");
  assert.deepEqual([listed(store).projects, listed(store).damaged], [[], []]);
  store.close();
});

void test("the board list counts the stops of seven days by type, the most frequent first, and a stop that came back uncleared once", (context) => {
  const { store } = boardListStore(context);
  const end = (key: string) => [leaving(`issue-${key}`)];
  const stop = (key: string, type = "no-class", group = "decision") => finding(key, stopAs(key, type, group), 1);
  savePass(store, 2, { answers: [stop("old"), stop("back"), stop("cleared"), stop("open", "draft"), stop("wait", "checks-pending", "waits")] });
  savePass(store, 9, { ended: end("old") });
  savePass(store, 20, { ended: [...end("back"), ...end("cleared")] });
  savePass(store, 21, { cleared: ["cleared"] });
  savePass(store, 30, { answers: [finding("back", stopAs("back", "no-class", "decision"), 30), finding("cleared", stopAs("cleared", "no-class", "decision"), 30), stop("step")] });
  savePass(store, 31, { answers: [finding("step", buildStep("step"), 31)] });
  assert.deepEqual(stopsOf(listed(store)), [["waits", [["checks-pending", 1]]], ["decision", [["no-class", 4], ["draft", 1]]], ["broken", []]],
    "back once, cleared twice, step once, and the one that ended before the window not at all");
  store.close();
});

void test("the board list gives each project its recorded time inside the seven days and as a share", (context) => {
  const { store } = boardListStore(context);
  const half = WEEK_MS / 2 / 60_000;
  savePass(store, 0, { recorded: { project: ref("project-1"), continues: false, ...NOTHING_KEPT } });
  savePass(store, 10 + half, {});
  savePass(store, 110 + half, { recorded: { project: ref("project-1"), continues: false, ...NOTHING_KEPT } });
  savePass(store, 111 + half, {});
  savePass(store, 20, { recorded: { project: ref("project-2"), continues: false, ...NOTHING_KEPT } });
  savePass(store, 21, { recorded: { project: ref("project-2"), continues: true, ...NOTHING_KEPT } });
  assert.deepEqual(namedProjects(listed(store)).map(({ recordedMs, recordedPercent }) => [recordedMs, recordedPercent]), [[WEEK_MS / 2 + 60_000, 50], [60_000, 0]]);
  store.close();
});

void test("the board list names a damaged entry by its ticket or number and still gives the others, with an unknown type under its own name", (context) => {
  const { path, store, first } = boardListStore(context);
  savePass(store, 11, { answers: [
    finding("CAI-1", stopAs("CAI-1", "draft", "decision"), 1), finding("CAI-2", stopAs("CAI-2", "draft", "decision"), 2),
    finding("CAI-3", stopAs("CAI-3", "a-type-of-before", "a-group-of-before"), 3), finding("CAI-4", buildStep("CAI-4"), 4, ["project-3"]), finding("CAI-5", buildStep("CAI-5"), 5),
  ] });
  rawSql(path, "UPDATE board_entries SET answer = 'cut' WHERE entry_id IN (1, 4); UPDATE board_entries SET projects = 'cut', ticket_key = NULL WHERE entry_id = 5; UPDATE board_entries SET projects = '[]' WHERE entry_id = 2");
  const list = listed(store, first);
  assert.deepEqual(list.damaged, ["CAI-1", "CAI-2", "entry 5"], "one of a project that was not asked for is left to its own answer");
  assert.deepEqual(namedProjects(list)[0]!.entries.map(({ ticket, name }) => [ticket, name]), [["CAI-3", "a-type-of-before"]]);
  assert.deepEqual(stopsOf(list).at(-1), ["a-group-of-before", [["a-type-of-before", 1]]]);
  store.close();
});

void test("the board list cuts each project to the asked number of entries and says how many it left out", (context) => {
  const { store } = boardListStore(context);
  savePass(store, 11, { answers: [1, 2, 3].map((minute) => finding(`CAI-${minute}`, buildStep(`CAI-${minute}`), minute)) });
  assert.deepEqual(namedProjects(listed(store, undefined, 1)).map(({ entries, leftOut }) => [entries.map(({ ticket }) => ticket), leftOut]), [[["CAI-1"], 2], [[], 0]]);
  store.close();
});

void test("the board list names setting fields that fell back, and refuses a setting or a record that cannot be read", (context) => {
  const { path, store, first } = boardListStore(context, 1);
  rawSql(path, "UPDATE board_settings SET operator_from_round = 99");
  assert.deepEqual([listed(store).unreadable, listed(store).projects.map(({ itemId }) => itemId)], [["operatorFromRound"], [first]]);
  rawSql(path, "ALTER TABLE board_entries RENAME TO lost");
  assert.throws(() => store.boardList(undefined, (error) => assert.fail(String(error))), /board_entries/u);
  rawSql(path, "ALTER TABLE board_settings RENAME TO gone");
  const failures: unknown[] = [];
  assert.deepEqual(store.boardList(undefined, (error) => failures.push(error)), { kind: "setting-not-read" });
  assert.equal(failures.length, 1);
  store.close();
});

void test("the board list answers a listed project over the limit as over the limit, apart from one the setting does not list", (context) => {
  const { store, first, second, third } = boardListStore(context);
  assert.equal(store.changeBoardSetting({ limit: 1 }, byCommand).kind, "saved");
  const marks = (itemId?: string) => listed(store, itemId).projects.map((project) => [project.itemId, project.named, project.named ? false : project.overLimit]);
  assert.deepEqual([marks(), marks(second), marks(third)], [[[first, true, false], [second, false, true]], [[second, false, true]], [[third, false, false]]]);
  store.close();
});

void test("the board list and the setting name a listed project that left the board as no longer tracked, also beyond the limit", (context) => {
  const { store, first, second } = boardListStore(context);
  assert.equal(store.changeBoardSetting({ limit: 1 }, byCommand).kind, "saved");
  assert.equal(store.remove(second).kind, "removed");
  const list = listed(store);
  assert.deepEqual([list.projects.map(({ itemId }) => itemId), list.skipped], [[first], [second]]);
  assert.partialDeepStrictEqual(boardSetting(store), { projects: [first], skipped: [second], listed: [first, second] });
  store.close();
});

/** Every table's rows. */
function tables(path: string): Record<string, string[]> {
  const raw = new DatabaseSync(path);
  try {
    const names = raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => String(row.name));
    return Object.fromEntries(names.map((name) => [name, raw.prepare(`SELECT * FROM "${name}"`).all()
      .map((row) => JSON.stringify(row)).sort()]));
  } finally {
    raw.close();
  }
}

const slug = (index: number): string => index.toString(16).padStart(12, "0");

void test("CAI-7358: adding an initiative to a board of 26 projects changes only their group, and removing it gives back every table as it was", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  const director = { kind: "director", ref: { kind: "session", value: "director", node: "node" }, name: "director" } as const;
  const ids = Array.from({ length: 26 }, (_, index) => itemId(store.register(registration(slug(index)), director)));
  for (const index of [0, 1, 2]) assert.equal(store.setOrchestratorName(ids[index]!, "build-orch", { kind: "operator" }).kind, "saved");
  assert.equal(store.updateInputs(ids[3]!, 1, { keelSource }).kind, "updated");
  assert.equal(store.changeBoardSetting({ projects: [ids[0], ids[4]] }, { kind: "host-command" }).kind, "saved");
  assert.equal(store.commitRefresh(begin(store, ref(slug(5)), { role: "project" }), read(project)).kind, "accepted");
  const before = tables(path);

  const initiativeId = addInitiative(store);
  const listed = [...ids.map((_, index) => listedProject(slug(index), { finished: index === 6 })), listedProject(slug(40), { finished: true })];
  assert.deepEqual(sync(store, initiativeId, ...listed), { kind: "synced", added: [], removed: [] }, "nothing new: the finished one that is not tracked stays out");
  /** Every table but the initiatives' own, each row without its group. */
  const ungrouped = (all: Record<string, string[]>) => Object.entries(all).filter(([name]) => name !== "tracked_initiatives")
    .map(([name, rows]) => [name, rows.map((row) => JSON.stringify({ ...(JSON.parse(row) as object), initiative_id: undefined })).sort()]);
  const [after, expected] = [ungrouped(tables(path)), ungrouped(before)];
  assert.deepEqual(after, expected);
  assert.deepEqual(store.listItems().map((item) => item.initiative?.initiativeId), ids.map(() => initiativeId), "the finished one that is tracked is grouped");

  const second = addInitiative(store, "0f0f0f0f0f0f");
  assert.equal(sync(store, second, slug(7)).kind, "synced");
  assert.equal(store.item(ids[7]!)?.initiative?.initiativeId, initiativeId, "the initiative that has it keeps it");
  assert.deepEqual(store.remove(initiativeId), { kind: "removed", found: true, itemIds: [] });
  sync(store, second, slug(7));
  assert.equal(store.item(ids[7]!)?.initiative?.initiativeId, second, "the other takes it at its next read");
  assert.deepEqual(store.remove(second), { kind: "removed", found: true, itemIds: [] });
  assert.deepEqual(tables(path), before);
  store.close();
});

void test("CAI-7358: a project that leaves an initiative is kept when a person set something on it, and deleted when nobody did", (context) => {
  const store = openStore(scratch(context));
  const initiativeId = addInitiative(store);
  const slugs = [0, 1, 2, 3, 4].map(slug);
  const added = sync(store, initiativeId, ...slugs);
  assert.ok(added.kind === "synced" && added.added.length === 5);
  const [named, planned, updated, listedInSetting, untouched] = [...store.listItems()].sort((left, right) => (left.projectRef.externalId < right.projectRef.externalId ? -1 : 1)).map((item) => item.itemId);
  store.setOrchestratorName(named!, "build-orch", { kind: "operator" });
  assert.equal(store.updateInputs(planned!, 1, { keelSource }).kind, "updated");
  assert.equal(store.updateInputs(updated!, 1, { words: "Changed words" }).kind, "updated");
  assert.equal(store.changeBoardSetting({ projects: [listedInSetting] }, { kind: "host-command" }).kind, "saved");
  assert.deepEqual(sync(store, initiativeId), { kind: "synced", added: [], removed: [untouched] });
  assert.deepEqual(store.listItems().map((item) => item.itemId).sort(), [named, planned, updated, listedInSetting].sort());
  // Kept once, it is tracked on its own: clearing the name later does not let a removal delete it.
  sync(store, initiativeId, ...slugs.slice(0, 1));
  store.setOrchestratorName(named!, null, { kind: "operator" });
  assert.deepEqual(store.remove(initiativeId), { kind: "removed", found: true, itemIds: [] });
  assert.equal(store.item(named!)?.initiative, undefined);
  store.close();
});

void test("CAI-7358: a project is one project by its slug ID, its UUID or its stored canonical ID, in a take-in, a drop and a registration", (context) => {
  const store = openStore(scratch(context));
  const byUuid = itemId(store.register(registration(LINEAR_UUID)));
  const bySlug = itemId(store.register(registration(slug(1))));
  assert.equal(commitProject(store, bySlug, slug(1), OTHER_UUID).kind, "accepted");
  const initiativeId = addInitiative(store);
  const listed = [listedProject(slug(0), { id: LINEAR_UUID }), listedProject(slug(1), { id: OTHER_UUID })];
  assert.deepEqual(sync(store, initiativeId, ...listed), { kind: "synced", added: [], removed: [] });
  assert.deepEqual(store.listItems().map((item) => item.initiative?.initiativeId), [initiativeId, initiativeId]);
  assert.deepEqual(store.register(registration(OTHER_UUID.toUpperCase())), { kind: "registered", itemId: bySlug, created: false });
  assert.deepEqual(store.register(registration(LINEAR_UUID.toUpperCase())), { kind: "registered", itemId: byUuid, created: false });
  assert.equal(store.listItems().length, 2);
  store.close();
});

void test("CAI-7358: an update from the store version before marks the projects outside an initiative as tracked on their own, and no others", (context) => {
  // The version before the step that added the mark, not before the newest step.
  const path = versionOneCopy(context, MIGRATIONS.findIndex((step) => step.includes("ADD COLUMN on_own")) + 1);
  const raw = new DatabaseSync(path);
  raw.exec("INSERT INTO tracked_initiatives VALUES ('initiative-1', 'linear-work', 'a1b2c3d4e5f6', 'Launch 1.0', 'now', '2026-12-05T10:00:00.000Z'); UPDATE tracked_items SET initiative_id = 'initiative-1' WHERE item_id = 'item-1'");
  raw.close();
  const store = openStore(path);
  assert.deepEqual(store.remove("initiative-1"), { kind: "removed", found: true, itemIds: ["item-1"] });
  assert.deepEqual(store.listItems().map((item) => item.itemId), ["item-2"]);
  store.close();
  const upgraded = new DatabaseSync(path);
  assert.deepEqual(upgraded.prepare("SELECT on_own FROM tracked_items").all().map((row) => row.on_own), [1]);
  upgraded.close();
});

void test("CAI-7358: the first added of two initiatives comes first, whatever their IDs", (context) => {
  const ids = ["zzz", "aaa"];
  let minute = 0;
  const store = openStore(scratch(context), { newItemId: () => ids.shift()!, now: () => new Date(at((minute += 1))) });
  const first = addInitiative(store);
  const second = addInitiative(store, "0f0f0f0f0f0f");
  assert.deepEqual(store.listInitiatives().map((initiative) => initiative.initiativeId), [first, second]);
  store.close();
});

void test("CAI-7358: an initiative keeps a project stored by its UUID while it lists it, and drops it when it no longer does", (context) => {
  const store = openStore(scratch(context));
  const initiativeId = addInitiative(store);
  const own = itemId(store.register(registration(LINEAR_UUID)));
  const listed = listedProject(slug(0), { id: LINEAR_UUID });
  sync(store, initiativeId, listed);
  assert.deepEqual([sync(store, initiativeId, listed), store.item(own)?.initiative?.initiativeId], [{ kind: "synced", added: [], removed: [] }, initiativeId]);
  sync(store, initiativeId);
  assert.equal(store.item(own)?.initiative, undefined);
  store.close();
});

void test("CAI-7358: a project an initiative added is found by its UUID before its first read", (context) => {
  const store = openStore(scratch(context));
  const added = sync(store, addInitiative(store), listedProject(slug(0), { id: LINEAR_UUID }));
  const [addedId] = added.kind === "synced" ? added.added : assert.fail(added.kind);
  assert.deepEqual(store.register(registration(LINEAR_UUID)), { kind: "registered", itemId: addedId, created: false });
  store.close();
});

void test("CAI-7358: an unreadable board setting keeps the projects that leave, and a plan source by itself keeps one", (context) => {
  for (const damage of ["UPDATE board_settings SET projects = 'not a list'", `UPDATE tracked_items SET keel_source = '${JSON.stringify(keelSource)}'`]) {
    const path = scratch(context);
    const store = openStore(path);
    const initiativeId = addInitiative(store);
    sync(store, initiativeId, slug(0));
    assert.equal(store.changeBoardSetting({ limit: 2 }, { kind: "host-command" }).kind, "saved");
    const raw = new DatabaseSync(path);
    raw.exec(damage);
    raw.close();
    assert.deepEqual(sync(store, initiativeId), { kind: "synced", added: [], removed: [] }, damage);
    store.close();
  }
});

void test("CAI-7434: a changed list keeps the earlier one, and a failed read keeps the last list and its time", (context) => {
  const store = openStore(scratch(context));
  const build = [{ name: "build", app: 15368, sources: ["rule"] }] as const;
  const save = (hour: number, read: Parameters<TrackedWorkStore["saveRequiredChecks"]>[1]) =>
    assert.equal(store.saveRequiredChecks("trig-point/cairn", read, `2026-12-08T0${hour}:00:00.000Z`).kind, "saved");
  const list = (checks: typeof build | [], first: number, last = first) => ({ checks: [...checks], firstReadAt: `2026-12-08T0${first}:00:00.000Z`, readAt: `2026-12-08T0${last}:00:00.000Z` });
  const main = () => store.requiredChecks("trig-point/cairn", "main");

  assert.deepEqual(main(), { answer: "not-read", failure: "never-read", failedAt: null, current: null, earlier: [] });
  save(0, { failure: "unreachable", branches: new Map() });
  assert.deepEqual(main(), { answer: "not-read", failure: "unreachable", failedAt: "2026-12-08T00:00:00.000Z", current: null, earlier: [] });
  save(1, { branches: new Map([["main", { checks: build }]]) });
  save(2, { branches: new Map([["main", { checks: build }]]) });
  assert.deepEqual(main(), { answer: "listed", current: list(build, 1, 2), earlier: [] });
  save(3, { failure: "http-403", branches: new Map() });
  assert.deepEqual(main(), { answer: "not-read", failure: "http-403", failedAt: "2026-12-08T03:00:00.000Z", current: list(build, 1, 2), earlier: [] });
  save(4, { branches: new Map([["main", { checks: [] }]]) });
  assert.deepEqual(main(), { answer: "nothing-required", current: list([], 4), earlier: [list(build, 1, 2)] });
  // A branch with no open pull request is no longer returned.
  save(5, { branches: new Map([["release", { checks: build }]]) });
  assert.deepEqual(main(), { answer: "nothing-required", current: list([], 4), earlier: [list(build, 1, 2)] });
  store.close();
});

void test("CAI-7434: a branch that was read is not first marked not read by another part's failure", (context) => {
  const path = scratch(context);
  const store = openStore(path);
  const save = (hour: number, failure: string | undefined, checks: readonly { name: string; app: null; sources: ["rule"] }[]) => {
    const saved = store.saveRequiredChecks("trig-point/cairn", { ...failure === undefined ? {} : { failure }, branches: new Map([["main", { checks }]]) }, `2026-12-08T0${hour}:00:00.000Z`);
    assert.ok(saved.kind === "saved");
    return saved.changes;
  };
  save(0, undefined, [{ name: "build", app: null, sources: ["rule"] }]);
  assert.deepEqual(save(1, "read-error", []), [": not read (read-error)", " at main: nothing is required"]);
  store.close();
  const raw = new DatabaseSync(path);
  assert.deepEqual(raw.prepare("SELECT failure FROM required_checks WHERE branch = 'main' ORDER BY sequence").all().map((row) => row.failure), [null, null]);
  raw.close();
});

void test("CAI-7434: a part's failure is kept for a branch without a list, until a read without one", (context) => {
  const store = openStore(scratch(context));
  const save = (failure?: string) => {
    const saved = store.saveRequiredChecks("trig-point/cairn", { ...failure === undefined ? {} : { failure }, branches: new Map([["main", { checks: [] }]]) }, "2026-12-08T00:00:00.000Z");
    assert.ok(saved.kind === "saved");
    return saved.changes;
  };
  const release = () => {
    const found = store.requiredChecks("trig-point/cairn", "release");
    return found.answer === "not-read" ? found.failure : found.answer;
  };
  assert.deepEqual(save("read-error"), [": not read (read-error)", " at main: nothing is required"]);
  assert.equal(release(), "read-error");
  save();
  assert.equal(release(), "never-read");
  store.close();
});

void test("CAI-7895: recentRequiredCheckRepositories returns repositories with a read or failure younger than the cutoff", (context) => {
  const store = openStore(scratch(context));
  const empty = new Map([["main", { checks: [] }]]);
  assert.equal(store.saveRequiredChecks("trig-point/stale", { branches: empty }, "2026-12-08T00:00:00.000Z").kind, "saved");
  assert.equal(store.saveRequiredChecks("trig-point/boundary", { branches: empty }, "2026-12-08T01:00:00.000Z").kind, "saved");
  assert.equal(store.saveRequiredChecks("trig-point/fresh-read", { branches: empty }, "2026-12-08T01:00:00.001Z").kind, "saved");
  assert.equal(store.saveRequiredChecks("trig-point/fresh-read", { branches: new Map([["release", { checks: [] }]]) }, "2026-12-08T01:30:00.000Z").kind, "saved");
  assert.equal(store.saveRequiredChecks("trig-point/fresh-fail", { failure: "http-503", branches: new Map() }, "2026-12-08T01:05:00.000Z").kind, "saved");
  assert.deepEqual(store.recentRequiredCheckRepositories("2026-12-08T01:00:00.000Z"), ["trig-point/fresh-fail", "trig-point/fresh-read"]);
  store.close();
});

void test("pull request status chooses the newest confirmed read across its names", context => {
  const store = openStore(scratch(context, () => store.close()));
  const scope = { role: "pr-status" } as const;
  const former = ref("owner/old#7", "github");
  const present = ref("Owner/NeW#7", "github-work");
  const addresses = ["OWNER/OLD#7", "owner/new#7"];
  assert.deepEqual(store.readPullRequestStatus(addresses), { outcome: "unread" });
  const save = (subject: ExternalRef, state: "closed" | "open" | "merged") => {
    const snapshot = { repositoryRef: ref("owner/new", subject.connectionId), state, draft: false, checks: "none", headOid: "a".repeat(40) } as const;
    assert.equal(store.commitRefresh(begin(store, subject, scope), read(snapshot)).kind, "accepted");
  };
  const state = (expected: "closed" | "open" | "merged") => {
    const readStatus = () => stored(store.readPullRequestStatus(addresses)).confirmed?.snapshot?.state;
    assert.equal(readStatus(), expected);
    assert.equal(store.withObservationRows(readStatus), expected);
  };
  save(former, "closed");
  save(present, "open");
  save(ref("owner/other#7", "github"), "merged");
  state("open");
  assert.equal(store.commitRefresh(begin(store, former, scope), failed).kind, "accepted");
  state("open");
  assert.equal(store.commitRefresh(begin(store, ref("owner/new#7", "github-other"), scope), absent).kind, "accepted");
  state("open");
  save(former, "closed");
  state("closed");
  save(former, "open");
  state("open");
  save(present, "merged");
  state("merged");
});

void test("batched PR status follows changed rows and writes from another connection", context => {
  const { store, counts, path } = countedObservations(context);
  const scope = { role: "pr-status" } as const;
  const repository = "owner/engine";
  const subject = ref(`${repository}#7`, "github");
  const snapshot = { repositoryRef: ref(repository, "github"), draft: false, checks: "none", headOid: "a".repeat(40) } as const;
  const save = (writer: TrackedWorkStore, state: "open" | "closed" | "merged") =>
    assert.equal(writer.commitRefresh(begin(writer, subject, scope), read({ ...snapshot, state })).kind, "accepted");
  const status = () => store.withObservationRows(() => store.readPullRequestStatus([subject.externalId]));
  const state = () => stored(status()).confirmed?.snapshot?.state;

  save(store, "open");
  assert.equal(state(), "open");
  const before = { ...counts };
  save(store, "closed");
  assert.equal(state(), "closed");
  assert.equal(counts.keys - before.keys, 1);

  assert.equal(store.dropFiledUnder(new Set([repository])).kind, "dropped");
  assert.deepEqual(status(), { outcome: "unread" });
  save(store, "open");
  assert.equal(state(), "open");

  const other = openStore(path);
  try {
    save(other, "merged");
    assert.equal(state(), "merged");
  } finally {
    other.close();
  }
});
