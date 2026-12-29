import type { Lift } from "@cairn/contract/lifted-stops";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { READINESS_START_LIMITS, ReadinessStartStore, resumeTicketLookup, type StartFacts, type ResumeTicketLookup } from "../src/readiness-start-store.ts";
import { createStartJudge } from "../src/tracked-work-judge-start.ts";

const FACTS: StartFacts = { startId: "start", requestId: "request", attemptId: "attempt", via: "command", requesterNode: "source",
  requesterName: "orch", nodeId: "machine-a", agentName: "lane", agentKind: "claude", resumeSessionId: undefined, ticket: undefined };

async function world(context: TestContext, options: { lookup?: ResumeTicketLookup; limits?: typeof READINESS_START_LIMITS; proofs?: () => ReadonlyMap<string, "started" | "failed"> } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "cairn-starts-"));
  // One hook closes and then removes: Windows cannot delete an open SQLite file, also after a failed assertion.
  const opened: { close(): void }[] = [];
  context.after(async () => { for (const each of opened) each.close(); await rm(folder, { recursive: true, force: true }); });
  const path = join(folder, "starts.sqlite");
  let time = 1_000;
  const faults: string[] = [];
  const create = () => new ReadinessStartStore({ path, lookup: options.lookup ?? (() => ({ kind: "none" })), now: () => time += 1,
    // The test drains, so nothing is written behind its back.
    schedule: () => undefined, onDiagnostic: message => faults.push(message), ...(options.limits === undefined ? {} : { limits: options.limits }), proofs: options.proofs });
  const open = () => { const store = create(); opened.push(store); return store; };
  const query = (sql: string) => {
    const database = new DatabaseSync(path);
    try { return database.prepare(sql).all().map(row => ({ ...row })); } finally { database.close(); }
  };
  const rows = (columns: string) => query(`SELECT ${columns} FROM readiness_starts ORDER BY started_ms`);
  return { path, open, opened, rows, query, faults };
}

void test("a start is recorded with its answer, and one queued on a store that cannot be opened is written later", async context => {
  const { path, open, rows, query, faults } = await world(context);
  await mkdir(path);
  const store = open();
  store.accepted({ ...FACTS, ticket: "CAI-1" }).ended("started");
  store.accepted({ ...FACTS, startId: undefined, attemptId: undefined }).ended("failed");
  store.drain();
  store.drain();
  assert.deepEqual(faults, [`Agent starts at ${path} could not be opened`]);
  await rm(path, { recursive: true });
  store.drain();
  assert.deepEqual(rows("ticket, ticket_from, outcome, answer, would_refuse, unread_causes, via, requester_name"), [
    { ticket: "CAI-1", ticket_from: "named", outcome: "started", answer: "not-read", would_refuse: null, unread_causes: '[{"kind":"not-judged-yet"}]', via: "command", requester_name: "orch" },
    { ticket: null, ticket_from: null, outcome: "failed", answer: "no-ticket", would_refuse: 0, unread_causes: "[]", via: "command", requester_name: "orch" },
  ]);
  assert.equal(query("SELECT * FROM host_runs").length, 1);
  store.close();
});

void test("a retry after not sent goes on in its row, and the same ID for another agent does not", async context => {
  const { open, rows } = await world(context);
  const store = open();
  store.accepted(FACTS).ended("not-sent");
  store.drain();
  store.accepted({ ...FACTS, attemptId: "second" }).ended("started");
  store.drain();
  assert.deepEqual(rows("start_id, attempt_id, started_ms, outcome"), [{ start_id: "start", attempt_id: "second", started_ms: 1_002, outcome: "started" }]);
  store.accepted({ ...FACTS, startId: "other-start" }).ended("not-sent");
  store.accepted({ ...FACTS, startId: "other-start", agentName: "someone-else" }).ended("started");
  store.drain();
  assert.deepEqual(rows("agent_name, outcome").slice(1), [{ agent_name: "lane", outcome: "not-sent" }, { agent_name: "someone-else", outcome: "started" }]);
  store.close();
});

void test("a later proof changes only its own attempt's row, and only to a stronger word", async context => {
  const { open, rows } = await world(context);
  const store = open();
  for (const [name, outcome] of [["pending", "unconfirmed"], ["other", "unconfirmed"], ["lost", "failed"]] as const) {
    store.accepted({ ...FACTS, startId: name, attemptId: name }).ended(outcome);
  }
  store.settled("pending", "started");
  store.settled("lost", "started");
  store.drain();
  // Test contract corrected because: review round one, a proof of started wins over every weaker word.
  assert.deepEqual(rows("outcome").map(row => row.outcome), ["started", "unconfirmed", "started"]);
  store.settled("pending", "failed");
  store.settled("other", "not-sent");
  store.drain();
  assert.deepEqual(rows("outcome").map(row => row.outcome), ["started", "not-sent", "started"]);
  store.close();
});

void test("an outcome is replaced only by a stronger word, from the end of a start and from a proof alike", async context => {
  const { path, open, rows } = await world(context);
  const store = open();
  const olds = [null, "unconfirmed", "not-sent", "failed", "started"] as const;
  const news = ["unconfirmed", "not-sent", "failed", "started"] as const;
  const ends = olds.flatMap(old => news.map(next => {
    const id = `end:${old}:${next}`;
    return { id, old, next, ref: store.accepted({ ...FACTS, startId: id, attemptId: id }) };
  }));
  const proofs = olds.flatMap(old => news.flatMap(next => next === "unconfirmed" ? [] : [{ id: `proof:${old}:${next}`, old, next }]));
  for (const { id } of proofs) store.accepted({ ...FACTS, startId: id, attemptId: id });
  store.drain();
  const database = new DatabaseSync(path);
  const put = database.prepare("UPDATE readiness_starts SET outcome = ? WHERE start_id = ?");
  for (const { id, old } of [...ends, ...proofs]) put.run(old, id);
  database.close();
  for (const { ref, next } of ends) ref.ended(next);
  for (const { id, next } of proofs) store.settled(id, next);
  store.drain();
  // Old word across, new word down: written out by hand.
  const kept = {
    "null": { unconfirmed: "unconfirmed", "not-sent": "not-sent", failed: "failed", started: "started" },
    "unconfirmed": { unconfirmed: "unconfirmed", "not-sent": "not-sent", failed: "failed", started: "started" },
    "not-sent": { unconfirmed: "not-sent", "not-sent": "not-sent", failed: "not-sent", started: "started" },
    "failed": { unconfirmed: "failed", "not-sent": "failed", failed: "failed", started: "started" },
    "started": { unconfirmed: "started", "not-sent": "started", failed: "started", started: "started" },
  };
  const read = new Map(rows("start_id, outcome").map(row => [row.start_id, row.outcome]));
  for (const { id, old, next } of [...ends, ...proofs]) assert.equal(read.get(id), kept[`${old}`][next], id);
  store.close();
});

void test("a host stop leaves open starts unconfirmed and keeps the answers it had", async context => {
  const { open, rows } = await world(context, { lookup: () => assert.fail("a stopping host looks nothing up") });
  const store = open();
  store.accepted({ ...FACTS, startId: "named", ticket: "CAI-1" });
  store.accepted({ ...FACTS, startId: "resumed", resumeSessionId: "session" });
  store.close();
  assert.deepEqual(rows("outcome, answer, unread_causes"), [
    { outcome: "unconfirmed", answer: "not-read", unread_causes: '[{"kind":"not-judged-yet"}]' },
    { outcome: "unconfirmed", answer: "not-read", unread_causes: '[{"kind":"host-stopped"}]' },
  ]);
});

void test("a start left open by a host that died reads unconfirmed once the next one records", async context => {
  const { open, rows, query } = await world(context);
  const first = open();
  first.accepted(FACTS);
  first.drain();
  assert.deepEqual(rows("outcome"), [{ outcome: null }]);
  const next = open();
  next.drain();
  assert.deepEqual(rows("outcome"), [{ outcome: "unconfirmed" }]);
  assert.equal(query("SELECT * FROM host_runs").length, 2);
  next.close();
});

void test("a proof that was never written is asked for once by the next host", async context => {
  let proofs = new Map<string, "started" | "failed">();
  const { open, rows } = await world(context, { proofs: () => proofs });
  const first = open();
  first.accepted(FACTS).ended("unconfirmed");
  first.close();
  proofs = new Map([["attempt", "failed"]]);
  const next = open();
  next.drain();
  assert.deepEqual(rows("outcome"), [{ outcome: "failed" }]);
  next.close();
});

void test("a resume takes the session's old ticket, else an attempt's, and says no ticket only of a conversation it knows", async context => {
  type Reading = { kind: "ticket"; key: string } | { kind: "none" | "unknown" };
  const history = (...readings: Reading[]) => () => ({ kind: "read" as const,
    rows: readings.map(reading => ({ nodeId: "a", agentKind: "claude", sessionId: "s", name: null, reading, firstSeenMs: 1, lastSeenMs: 1 })) });
  const sessions = new Map<string, ReturnType<typeof history> | (() => { kind: "unavailable" })>(Object.entries({
    old: history({ kind: "ticket", key: "CAI-1" }, { kind: "ticket", key: "CAI-2" }, { kind: "none" }), bare: history({ kind: "none" }),
    attempt: history(), unseen: history(), unclear: history({ kind: "unknown" }), broken: () => ({ kind: "unavailable" as const }), locked: history(),
  }));
  const attempts = { newestTicketOfSession: (session: string) => {
    if (session === "locked") throw new Error("storage unavailable");
    return session === "attempt" ? "CAI-3" : undefined;
  } };
  const { open, rows } = await world(context, { lookup: resumeTicketLookup({ forSession: session => sessions.get(session)!() }, attempts) });
  const store = open();
  for (const session of sessions.keys()) store.accepted({ ...FACTS, startId: session, resumeSessionId: session }).ended("started");
  store.drain();
  assert.deepEqual(rows("start_id, ticket, ticket_from, answer, unread_causes").map(row => Object.values(row)), [
    ["old", "CAI-2", "session", "not-read", '[{"kind":"not-judged-yet"}]'],
    ["bare", null, null, "no-ticket", "[]"],
    ["attempt", "CAI-3", "attempt", "not-read", '[{"kind":"not-judged-yet"}]'],
    ["unseen", null, null, "not-read", '[{"kind":"conversation-unseen"}]'],
    ["unclear", null, null, "not-read", '[{"kind":"session-history"}]'],
    ["broken", null, null, "not-read", '[{"kind":"session-history"}]'],
    ["locked", null, null, "not-read", '[{"kind":"attempts"}]'],
  ]);
  store.close();
});

void test("past the caps a lookup is left unread and a row is counted as lost", async context => {
  const { open, rows, query } = await world(context, { limits: { rows: 2, lookups: 1, busyMs: 50 } });
  const store = open();
  for (const startId of ["first", "second", "third"]) store.accepted({ ...FACTS, startId, resumeSessionId: startId }).ended("started");
  store.drain();
  assert.deepEqual(rows("unread_causes").map(row => row.unread_causes), ["[]", '[{"kind":"queue-full"}]']);
  assert.deepEqual(query("SELECT lost FROM host_runs"), [{ lost: 1 }]);
  for (const startId of ["kept", "also-kept"]) store.accepted({ ...FACTS, startId, attemptId: startId }).ended("unconfirmed");
  store.drain();
  for (const attemptId of ["none", "also-none", "kept"]) store.settled(attemptId, "started");
  store.drain();
  assert.deepEqual(rows("outcome").slice(2).map(row => row.outcome), ["unconfirmed", "unconfirmed"]);
  store.close();
});

void test("the table takes every answer the next step can give and no other", async context => {
  const { path, open, opened, query } = await world(context);
  const store = open();
  store.drain();
  const database = new DatabaseSync(path);
  opened.push(database);
  const insert = database.prepare("INSERT INTO readiness_starts (start_id, started_ms, via, node_id, agent_name, agent_kind, resumed, answer, would_refuse) VALUES (?, 1, 'web', 'a', 'b', 'claude', 0, ?, ?)");
  const taken: string[] = [];
  for (const answer of [null, "no-ticket", "clear", "waits", "not-read"]) {
    for (const wouldRefuse of [null, 0, 1]) {
      try { insert.run(`${answer}:${wouldRefuse}`, answer, wouldRefuse); taken.push(`${answer}:${wouldRefuse}`); }
      catch (error) { assert.match(String(error), /CHECK constraint/u); }
    }
  }
  assert.deepEqual(taken, ["null:null", "no-ticket:0", "clear:0", "waits:0", "waits:1", "not-read:null", "not-read:0"]);
  assert.equal(query("SELECT * FROM readiness_starts").length, 7);
  store.close();
});

void test("a written start with a ticket is judged once, and the answer goes to its own attempt's row", async context => {
  const { open, rows } = await world(context);
  const store = open();
  const asked: string[] = [];
  store.judgeWith(start => asked.push(start.startId));
  store.accepted({ ...FACTS, startId: "judged", attemptId: "first", ticket: "CAI-1" }).ended("started");
  store.accepted({ ...FACTS, startId: "bare" }).ended("started");
  store.drain();
  store.drain();
  const judgment = { answer: "waits", wouldRefuse: true, factsAt: 2_000, reasons: [{ kind: "wait", words: "a key" }], unread: [] } as const;
  store.judged({ startId: "judged", attemptId: "first" }, judgment);
  store.judged({ startId: "judged", attemptId: "an-older-try" }, { ...judgment, answer: "clear", wouldRefuse: false });
  store.drain();
  assert.deepEqual([asked, rows("answer, would_refuse, reasons, facts_at_ms").map(row => Object.values(row))],
    [["judged"], [["waits", 1, '[{"kind":"wait","words":"a key"}]', 2000], ["no-ticket", 0, "[]", null]]]);
  const ask = (startId: string, keys: string[]) => store.workedOn({ startId, attemptId: undefined, keys, beforeMs: Number.MAX_SAFE_INTEGER });
  assert.deepEqual([ask("other", ["CAI-1"]), ask("judged", ["CAI-1"]), ask("other", ["CAI-2"])], ["yes", "no", "no"]);
  store.close();
});

void test("a start still coming up when another was accepted is not earlier work yet", async context => {
  const { open } = await world(context);
  const store = open();
  const first = store.accepted({ ...FACTS, startId: "first", ticket: "CAI-1" });
  const second = store.accepted({ ...FACTS, startId: "second", ticket: "CAI-1" });
  first.ended("started");
  store.drain();
  const ask = (beforeMs: number) => store.workedOn({ startId: "second", attemptId: undefined, keys: ["CAI-1"], beforeMs });
  second.ended("failed");
  // The clock steps once per read: the first was accepted at 1002, the second at 1003, the first came up at 1004.
  assert.deepEqual([ask(1_003), ask(1_005)], ["no", "yes"]);
  store.close();
});

void test("a start written before the judge is there is handed to it", async context => {
  const { open } = await world(context);
  const store = open();
  store.accepted({ ...FACTS, startId: "early", ticket: "CAI-1", resumeSessionId: "conv-1" }).ended("started");
  store.drain();
  const asked: [string, string | undefined][] = [];
  store.judgeWith(start => asked.push([start.startId, start.resumeSessionId]));
  assert.deepEqual(asked, [["early", "conv-1"]]);
  store.close();
});

void test("two starts at once on a held ticket in progress are both refused, while an open start from an earlier host still cannot tell", async context => {
  const { open } = await world(context);
  const store = open();
  const judged: [string, string, boolean | null][] = [];
  const done = Promise.withResolvers<void>();
  const none = { workedOn: () => "no" as const, sessionWorkedOn: () => undefined };
  store.judgeWith(createStartJudge({
    reasons: () => () => Promise.resolve({
      issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "started", factsAt: 1, unread: [],
      reasons: [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-9", ticket: "CAI-9", holds: true }],
    }),
    earlier: {
      attempts: none,
      sessions: { forTickets: () => ({ kind: "read", rows: [] }), forSession: () => ({ kind: "read", rows: [] }) },
      starts: store,
      pulls: () => Promise.resolve("no"),
    },
    save: (start, judgment) => {
      judged.push([start.startId, judgment.answer, judgment.wouldRefuse]);
      if (judged.length === 2) done.resolve();
    },
    schedule: () => () => undefined,
    now: () => 1_000,
    diagnostics: () => undefined,
  }));
  store.accepted({ ...FACTS, startId: "first", attemptId: "first", ticket: "CAI-1" });
  store.accepted({ ...FACTS, startId: "second", attemptId: "second", ticket: "CAI-1" });
  store.drain();
  await done.promise;
  assert.deepEqual(judged, [["first", "waits", true], ["second", "waits", true]]);
  const next = open();
  assert.equal(next.workedOn({ startId: "third", attemptId: undefined, keys: ["CAI-1"], beforeMs: Number.MAX_SAFE_INTEGER }), "unread");
  next.close();
  store.close();
});

void test("a start left open by an earlier host run and proved started after another start was accepted still cannot tell", async context => {
  const { open } = await world(context);
  const first = open();
  first.accepted({ ...FACTS, startId: "old", attemptId: "old-att", ticket: "CAI-1" });
  first.drain();
  const next = open();
  next.accepted({ ...FACTS, startId: "second", attemptId: "second-att", ticket: "CAI-1" });
  next.settled("old-att", "started");
  next.drain();
  assert.equal(next.workedOn({ startId: "second", attemptId: undefined, keys: ["CAI-1"], beforeMs: 1_004 }), "unread");
  next.close();
  first.close();
});

void test("a ticket waits by its newest judged start, which retains its holds and lifts", async context => {
  const { open } = await world(context);
  const store = open();
  const judged = (startId: string, ticket: string, answer: "waits" | "clear", reasons: Record<string, string>[]) => {
    store.accepted({ ...FACTS, startId, attemptId: startId, ticket }).ended("started");
    store.drain();
    store.judged({ startId, attemptId: startId }, { answer, wouldRefuse: false, factsAt: 1, reasons, unread: [] });
  };
  judged("one", "CAI-1", "waits", [{ kind: "blocker", ticket: "CAI-9" }, { kind: "blocker", ticket: "CAI-8", liftId: "lift-0", liftedBy: "op" }]);
  judged("two", "CAI-2", "waits", [{ kind: "blocker", ticket: "CAI-9" }]);
  judged("three", "CAI-2", "clear", [{ kind: "blocker", ticket: "CAI-9", liftId: "lift-1", liftedBy: "op" }]);
  assert.deepEqual(store.waitingTickets(0).rows.map(({ ticket, outcome, holding }) => ({ ticket, outcome, holding })), [{
    ticket: "CAI-1", outcome: "started", holding: [
      { kind: "blocker", ticket: "CAI-9", holds: true },
      { kind: "blocker", ticket: "CAI-8", holds: true, liftId: "lift-0", liftedBy: "op" },
    ],
  }]);
  assert.deepEqual(store.waitingTickets(1_000_000).rows, [], "an older start is not listed");
  store.accepted({ ...FACTS, startId: "four", attemptId: "four", ticket: "CAI-3" }).ended("unconfirmed");
  store.drain();
  store.judged({ startId: "four", attemptId: "four" }, { answer: "clear", wouldRefuse: false, factsAt: 1, reasons: [{ kind: "blocker", ticket: "CAI-9", liftId: "lift-2" }], unread: [] });
  assert.deepEqual([...store.liftsStarted([])!].sort(), [["lift-0", true], ["lift-1", true], ["lift-2", null]]);
  store.close();
});

void test("starts that can't be read are not read, never an empty answer", async context => {
  const { path, open } = await world(context);
  await mkdir(path);
  const store = open();
  assert.deepEqual([store.liftsStarted([]), store.waitingTickets(0).state], [undefined, "not-read"]);
  store.close();
});

void test("a start can leave use of a lift unknown until its judgment names the lift", async context => {
  const { open } = await world(context);
  const store = open();
  const lift: Lift = { id: "lift-new", ticket: "CAI-1", by: "operator", why: "Verified blocker",
    at: new Date(1_001).toISOString(), subject: { kind: "start", connectionId: "work", issueId: "issue-1" }, reasons: [] };
  const start = { ...FACTS, ticket: lift.ticket };
  const pending = store.accepted(start);
  assert.equal(store.liftsStarted([lift])?.get(lift.id), null);
  pending.ended("started");
  const judged = { startId: "start", attemptId: start.attemptId };
  store.judged(judged, { answer: "not-read", wouldRefuse: null, factsAt: 1_001, reasons: [], unread: [{ kind: "plan" }] });
  assert.equal(store.liftsStarted([lift])?.get(lift.id), null);
  store.judged(judged, { answer: "clear", wouldRefuse: false, factsAt: 1_001, unread: [],
    reasons: [{ kind: "blocker", ticket: "CAI-9", liftId: lift.id, liftedBy: lift.by }] });
  assert.equal(store.liftsStarted([lift])?.get(lift.id), true);
});

void test("a waiting ticket retains the unread sources of its judgment", async context => {
  const { open } = await world(context);
  const store = open();
  store.accepted({ ...FACTS, ticket: "CAI-1" }).ended("started");
  store.judged({ startId: "start", attemptId: FACTS.attemptId }, { answer: "waits", wouldRefuse: true, factsAt: 1_001,
    reasons: [{ kind: "blocker", ticket: "CAI-9" }], unread: [{ kind: "plan" }] });
  assert.deepEqual(store.waitingTickets(0).rows.map(({ unread }) => unread), [true]);
});

void test("refused writes refused_starts and outcome not-sent as one job, retries on lock, and ignores ended", async context => {
  const { path, open, rows, query } = await world(context);
  const store = open();
  const recorded = store.accepted({ ...FACTS, startId: "refused-1", attemptId: "att-1", ticket: "CAI-1" });
  store.drain();
  store.judged({ startId: "refused-1", attemptId: "att-1" }, { answer: "waits", wouldRefuse: true, factsAt: 1_005, reasons: [{ kind: "blocker", ticket: "CAI-2" }], unread: [] });
  store.drain();
  const blocker = new DatabaseSync(path);
  try {
    blocker.exec("BEGIN IMMEDIATE");
    recorded.refused("ticket-waits");
    recorded.ended("not-sent");
    store.drain();
    assert.deepEqual(query("SELECT * FROM refused_starts"), []);
    blocker.exec("COMMIT");
  } finally { blocker.close(); }
  store.drain();
  assert.deepEqual(rows("start_id, outcome"), [{ start_id: "refused-1", outcome: "not-sent" }]);
  assert.deepEqual(query("SELECT start_id, attempt_id, cause FROM refused_starts"), [{ start_id: "refused-1", attempt_id: "att-1", cause: "ticket-waits" }]);
  assert.deepEqual(store.waitingTickets(0).rows.map(({ ticket, refused }) => ({ ticket, refused })), [{ ticket: "CAI-1", refused: true }]);

  // Newer unread start of the same ticket keeps it in the list, takes its outcome, and clears the older refusal.
  store.accepted({ ...FACTS, startId: "unread-2", attemptId: "att-u", ticket: "CAI-1" }).ended("started");
  store.drain();
  store.judged({ startId: "unread-2", attemptId: "att-u" }, { answer: "not-read", wouldRefuse: null, factsAt: 1_010, reasons: [], unread: [{ kind: "plan" }] });
  store.drain();
  assert.deepEqual(store.waitingTickets(0).rows.map(({ ticket, outcome, refused }) => ({ ticket, outcome, refused })), [{ ticket: "CAI-1", outcome: "started", refused: false }]);

  // Two attempts of one start ID where only the earlier attempt was refused: the retry is not refused.
  const firstAttempt = store.accepted({ ...FACTS, startId: "retry-refuse", attemptId: "att-1", ticket: "CAI-2" });
  store.drain();
  store.judged({ startId: "retry-refuse", attemptId: "att-1" }, { answer: "waits", wouldRefuse: true, factsAt: 1_020, reasons: [{ kind: "blocker", ticket: "CAI-9" }], unread: [] });
  firstAttempt.refused("ticket-waits");
  store.drain();
  assert.equal(store.waitingTickets(0).rows.find(({ ticket }) => ticket === "CAI-2")?.refused, true);
  store.accepted({ ...FACTS, startId: "retry-refuse", attemptId: "att-2", ticket: "CAI-2" }).ended("started");
  store.drain();
  store.judged({ startId: "retry-refuse", attemptId: "att-2" }, { answer: "waits", wouldRefuse: true, factsAt: 1_025, reasons: [{ kind: "blocker", ticket: "CAI-9" }], unread: [] });
  store.drain();
  assert.equal(store.waitingTickets(0).rows.find(({ ticket }) => ticket === "CAI-2")?.refused, false);
  store.close();
});

void test("a starts file from before refused_starts opens at version 1 with no refusals", async context => {
  const { path, open, query } = await world(context);
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE readiness_starts (start_id TEXT PRIMARY KEY NOT NULL, request_id TEXT, attempt_id TEXT, started_ms INTEGER NOT NULL, ended_ms INTEGER, via TEXT NOT NULL, requester_node TEXT, requester_name TEXT, node_id TEXT NOT NULL, agent_name TEXT NOT NULL, agent_kind TEXT NOT NULL, resumed INTEGER NOT NULL, ticket TEXT, ticket_from TEXT, outcome TEXT, answer TEXT, would_refuse INTEGER, reasons TEXT NOT NULL DEFAULT '[]', unread_causes TEXT NOT NULL DEFAULT '[]', facts_at_ms INTEGER) STRICT;
    CREATE TABLE host_runs (started_ms INTEGER PRIMARY KEY NOT NULL, lost INTEGER NOT NULL) STRICT; PRAGMA user_version = 1;`);
  legacy.prepare(`INSERT INTO readiness_starts (start_id, started_ms, via, node_id, agent_name, agent_kind, resumed, ticket, ticket_from, outcome, answer, would_refuse, reasons) VALUES ('old', 500, 'command', 'm1', 'lane', 'claude', 0, 'CAI-1', 'named', 'started', 'waits', 1, '[{"kind":"blocker","ticket":"CAI-2"}]')`).run();
  legacy.close();
  const store = open();
  assert.deepEqual([store.waitingTickets(0).rows.map(({ ticket, refused }) => ({ ticket, refused })), query("PRAGMA user_version"), query("SELECT * FROM refused_starts")],
    [[{ ticket: "CAI-1", refused: false }], [{ user_version: 1 }], []]);
  store.close();
});

void test("judgment waits end at once when no answer can come and ignore an earlier attempt's judgment", async context => {
  const { path, open } = await world(context, { limits: { rows: 2, lookups: 1, busyMs: 50 } });
  const store = open();
  const signal = new AbortController().signal;
  assert.equal(await store.accepted({ ...FACTS, startId: "no-judge", ticket: "CAI-1" }, true).waitForJudgment!(signal), undefined, "no judge");
  store.drain();
  store.judgeWith(() => undefined);
  assert.equal(await store.accepted({ ...FACTS, startId: "no-ticket", ticket: undefined }, true).waitForJudgment!(signal), undefined, "no ticket");
  store.drain();
  store.accepted({ ...FACTS, startId: "lookup-1", resumeSessionId: "session-1" });
  assert.equal(await store.accepted({ ...FACTS, startId: "lookup-2", resumeSessionId: "session-2" }, true).waitForJudgment!(signal), undefined, "full lookups");
  let droppedSettled = false;
  void store.accepted({ ...FACTS, startId: "dropped", ticket: "CAI-1" }, true).waitForJudgment!(signal).then(() => { droppedSettled = true; });
  await new Promise(setImmediate);
  assert.equal(droppedSettled, true, "dropped job");
  store.drain();
  const locker = new DatabaseSync(path);
  try {
    locker.exec("BEGIN IMMEDIATE");
    const lockedWait = store.accepted({ ...FACTS, startId: "locked", attemptId: "att-locked", ticket: "CAI-1" }, true).waitForJudgment!(signal);
    store.drain();
    assert.equal(await lockedWait, undefined, "locked file");
    locker.exec("COMMIT");
  } finally { locker.close(); }
  store.drain();
  store.accepted({ ...FACTS, startId: "retry-row", attemptId: "attempt-1", ticket: "CAI-1" }, true).ended("not-sent");
  store.drain();
  const secondWait = store.accepted({ ...FACTS, startId: "retry-row", attemptId: "attempt-2", ticket: "CAI-1" }, true).waitForJudgment!(signal);
  store.drain();
  let settled = false;
  void secondWait.then(() => { settled = true; });
  store.judged({ startId: "retry-row", attemptId: "attempt-1" }, { answer: "waits", wouldRefuse: true, factsAt: 2_000, reasons: [{ kind: "blocker", ticket: "CAI-2" }], unread: [] });
  store.drain();
  await new Promise(setImmediate);
  assert.equal(settled, false, "earlier attempt judgment never settles retry");
  store.judged({ startId: "retry-row", attemptId: "attempt-2" }, { answer: "clear", wouldRefuse: false, factsAt: 2_001, reasons: [], unread: [] });
  store.drain();
  assert.equal((await secondWait)?.judgment.answer, "clear");
  store.close();
});

void test("waitingTickets marks workBegan only when a waiting start would not have refused", async context => {
  const { open } = await world(context);
  const store = open();
  for (const [ticket, wouldRefuse] of [["CAI-10", false], ["CAI-11", true]] as const) {
    store.accepted({ ...FACTS, startId: ticket, attemptId: ticket, ticket }).ended("started");
    store.drain();
    store.judged({ startId: ticket, attemptId: ticket }, {
      answer: "waits", wouldRefuse, factsAt: 2_000, reasons: [{ kind: "blocker", ticket: "CAI-9" }], unread: [],
    });
  }
  assert.deepEqual(
    store.waitingTickets(0).rows.map(({ ticket, workBegan }) => [ticket, workBegan]),
    [["CAI-11", false], ["CAI-10", true]],
  );
  store.close();
});
