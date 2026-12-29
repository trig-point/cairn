import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readLaneAttemptPage, SEEN_CURSOR_BASE, SEEN_KEPT_MS } from "@cairn/connector";
import type { AgentStateMessage } from "@cairn/contract";
import { LANE_ATTEMPTS_PAGE_ROWS } from "@cairn/contract/fleet";
import { SEEN_ABSENCE_MS, SEEN_KEPT_PER_MACHINE, decideSeenDeparture, SeenAgents } from "../src/seen-agents.ts";

const NODE = "box-a";
const sid = (suffix: number) => `10000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const START = Date.parse("2026-12-09T10:00:00Z");
const agent = (name: string, session: number, extra: Partial<AgentStateMessage> = {}) => ({
  type: "agent.state", agentId: `terminal-${name}`, name, agentName: name, agentKind: "claude", sessionId: sid(session), cwd: `/work/${name}`,
  cairnAgentId: `id-${name}`, cairnAgentIdStatus: "bound", ...extra,
}) as AgentStateMessage;

function store(context: test.TestContext) {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  database.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
  const clock = { now: START };
  const errors: string[] = [];
  const seen = new SeenAgents(database, error => errors.push(error.message), () => clock.now);
  const ended = () => seen.candidates().map(row => `${row.name}:${row.sessionId}:${Date.parse(row.endedAt!) - START}`);
  const observe = (nodeId: string, messages: readonly AgentStateMessage[] | undefined) =>
    seen.observe(nodeId, messages?.map(message => ({ terminalId: message.agentId, kind: message.agentKind ?? "", message })));
  return { database, clock, errors, seen, observe, ended };
}

void test("an agent that leaves a complete roster is recorded as ended, for Claude and for Codex", (context) => {
  const { clock, observe, ended } = store(context);
  observe(NODE, [agent("one", 1), agent("two", 2, { agentKind: "codex" }), agent("shell", 3, { agentKind: "muse" })]);
  observe("box-b", []);
  assert.deepEqual(ended(), []);
  clock.now += 5_000;
  observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS - 1;
  observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += 1;
  observe(NODE, []);
  observe(NODE, []);
  assert.deepEqual(ended(), [`one:${sid(1)}:5000`, `two:${sid(2)}:5000`]);
});

void test("one empty roster during a restart never records an end", (context) => {
  const { clock, observe, ended } = store(context);
  const roster = [agent("one", 1)];
  observe(NODE, roster);
  observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, roster);
  assert.deepEqual(ended(), []);
});

void test("incomplete and unreadable rosters do not confirm an end", (context) => {
  const { clock, seen, observe, ended } = store(context);
  const running = agent("one", 1);
  observe(NODE, [running]);
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, undefined);
  assert.deepEqual(ended(), []);
  seen.observe(NODE, [{ terminalId: running.agentId, kind: "claude", message: undefined }]);
  observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  assert.deepEqual(ended(), [`one:${sid(1)}:${SEEN_ABSENCE_MS}`]);
});

void test("after host restart only the stored terminal can hold an unread conversation open", (context) => {
  const { database, clock, observe } = store(context);
  const held = agent("held", 1);
  observe(NODE, [held, agent("away", 2)]);
  const restarted = new SeenAgents(database, assert.fail, () => clock.now);
  const roster = [{ kind: "claude", terminalId: held.agentId, message: undefined }];
  restarted.observe(NODE, roster);
  clock.now += SEEN_ABSENCE_MS;
  restarted.observe(NODE, roster);
  assert.deepEqual(restarted.candidates().map(row => row.name), ["away"]);
});

void test("departure decisions distinguish identities, terminals, and gaps", () => {
  const other = agent("other", 2);
  const unbound = { ...other, cairnAgentId: null, cairnAgentIdStatus: "none" } as const;
  const starting = { ...unbound, sessionId: null };
  const terminal = (kind: string, message?: AgentStateMessage) => ({ terminalId: "terminal-one", kind, message });
  const cases = [
    ["empty", undefined, undefined, undefined, false, "ended"],
    ["unread in its terminal", terminal("claude"), undefined, "id-one", false, "present"],
    ["same-kind starting", terminal("claude", starting), undefined, undefined, false, "present"],
    ["different-kind starting", terminal("codex", starting), undefined, "id-one", false, "ended"],
    ["same ID starting elsewhere", undefined, agent("one", 2, { sessionId: null }), "id-one", false, "present"],
    ["same ID changed session", undefined, agent("one", 2), "id-one", false, "replaced"],
    ["other bound session", terminal("claude", other), undefined, "id-one", false, "ended"],
    ["other unbound session", terminal("claude", unbound), undefined, undefined, false, "ended"],
    ["other session with identity none", terminal("claude", unbound), undefined, "id-one", false, "ended"],
    ["unproven identity", terminal("claude", { ...unbound, cairnAgentIdStatus: "unproven" }), undefined, "id-one", false, "present"],
    ["unreadable identity store", terminal("claude", { ...unbound, cairnAgentIdStatus: "store-unreadable" }), undefined, "id-one", false, "present"],
    ["unproven identity for an unbound row", terminal("claude", { ...unbound, cairnAgentIdStatus: "unproven" }), undefined, undefined, false, "ended"],
    ["plain shell", terminal(""), undefined, "id-one", false, "ended"],
    ["gap while absent", undefined, undefined, "id-one", true, "waiting"],
    ["gap with a readable other session", terminal("claude", other), undefined, undefined, true, "waiting"],
    ["unread after a gap", terminal("claude"), undefined, "id-one", true, "present"],
  ] as const;
  for (const [label, occupant, sameAgent, cairnAgentId, gap, kind] of cases) {
    const now = START + SEEN_ABSENCE_MS + 1;
    const result = decideSeenDeparture({ kind: "claude", cairnAgentId }, occupant, sameAgent, {
      now, first: START, last: gap ? START : START + 1,
    });
    assert.deepEqual(result, kind === "ended" ? { kind, first: START } : kind === "waiting" ? { kind, first: now } : { kind }, label);
  }
});

void test("only the same agent's new conversation replaces its row, and a listed conversation is no end", (context) => {
  const { clock, observe, ended } = store(context);
  observe(NODE, [agent("cleared", 1), agent("quit", 2), agent("restarting", 3), agent("renamed", 4)]);
  clock.now += 1_000;
  observe(NODE, [agent("cleared", 11), agent("next", 12), agent("restarting", 3, { sessionId: null }), agent("new-name", 4)]);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, [agent("cleared", 11), agent("next", 12), agent("restarting", 3, { sessionId: null }), agent("new-name", 4)]);
  assert.deepEqual(ended(), [`quit:${sid(2)}:1000`]);
  observe(NODE, [agent("quit", 2)]);
  assert.equal(ended().some(row => row.startsWith("quit:")), false);
  // A replaced conversation is gone for good, not a row that ends later.
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  assert.equal(ended().some(row => row.includes(`:${sid(1)}:`)), false);
});

void test("ended rows are kept thirty days, and a failed write is reported without stopping the roster", (context) => {
  const { database, clock, errors, observe, ended } = store(context);
  observe(NODE, [agent("old", 1), agent("later", 2)]);
  observe(NODE, [agent("later", 2)]);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, [agent("later", 2)]);
  clock.now += SEEN_KEPT_MS + 1;
  assert.deepEqual(ended(), []);
  assert.deepEqual(readLaneAttemptPage(database, 0, undefined, clock.now), { kind: "rows", rows: [] });
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  assert.deepEqual(ended().map(row => row.split(":")[0]), ["later"]);
  observe(NODE, Array.from({ length: SEEN_KEPT_PER_MACHINE }, (_, index) => agent(`lane-${index}`, index + 100)));
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  assert.equal(ended().length, SEEN_KEPT_PER_MACHINE);
  assert.ok(ended().every(row => row.startsWith("lane-")));
  database.exec("DROP TABLE seen_agents");
  observe(NODE, [agent("after", 3)]);
  assert.match(errors.at(-1)!, /were not recorded/u);
  observe(NODE, [agent("after", 3)]);
  assert.equal(database.prepare("SELECT terminal_id FROM seen_agents").get()?.terminal_id, "terminal-after");
  database.exec("DROP TABLE seen_agents; CREATE TABLE seen_agents (id INTEGER PRIMARY KEY)");
  observe(NODE, [agent("after", 3)]);
  observe(NODE, [agent("after", 3)]);
  assert.equal(errors.length, 2);
});

void test("attempt pages add ended seen rows after attempts, and one conversation shows once with its newer end", (context) => {
  const { database, clock, observe } = store(context);
  const insert = database.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
  const attempt = (number: number) => JSON.stringify({ phase: "done", endedAt: new Date(START).toISOString(), workingDirectory: "/work/a",
    request: { nodeId: NODE, name: `lane-${number}`, kind: "claude" }, reply: { sessionId: sid(number) } });
  for (let number = 1; number <= LANE_ATTEMPTS_PAGE_ROWS; number += 1) insert.run(`request-${number}`, attempt(number));
  // Both tables hold these two at one time: lane-1 again, and one that only the roster saw.
  observe(NODE, [agent("lane-1", 1), agent("unstarted", 5_000)]);
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  const first = readLaneAttemptPage(database, 0, undefined, clock.now);
  assert.ok(first.kind === "rows" && first.next !== undefined);
  const second = readLaneAttemptPage(database, first.next, undefined, clock.now);
  assert.ok(second.kind === "rows" && second.next === undefined);
  assert.deepEqual([first.rows.length, second.rows.map(row => [row.name, row.rowid > SEEN_CURSOR_BASE])], [LANE_ATTEMPTS_PAGE_ROWS, [["unstarted", true]]]);
  const later = clock.now + 60_000;
  clock.now = later;
  observe(NODE, [agent("lane-1", 1)]);
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  const again = readLaneAttemptPage(database, 0, undefined, clock.now);
  assert.ok(again.kind === "rows");
  assert.equal((again.rows[0] as { endedAtMs?: number }).endedAtMs, later);
});

void test("attempt paging reports a broken roster table and still returns saved attempts", (context) => {
  const { database } = store(context);
  database.prepare("INSERT INTO lane_attempts VALUES (?, ?)").run("request", JSON.stringify({
    phase: "done", request: { nodeId: NODE, name: "started", kind: "claude" }, reply: { sessionId: sid(1) },
  }));
  database.exec("DROP TABLE seen_agents; CREATE TABLE seen_agents (id INTEGER PRIMARY KEY)");
  const errors: string[] = [];
  const page = readLaneAttemptPage(database, 0, error => errors.push(error.message));
  assert.ok(page.kind === "rows");
  assert.deepEqual(page.rows.map(row => row.name), ["started"]);
  assert.deepEqual(errors, ["seen_agents unreadable"]);
});

void test("an unreadable row after a full page fails only when that row is requested", (context) => {
  const { database } = store(context);
  const insert = database.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
  for (let number = 1; number <= LANE_ATTEMPTS_PAGE_ROWS; number += 1) {
    insert.run(`request-${number}`, JSON.stringify({ phase: "done", request: { nodeId: NODE, name: "lane", kind: "claude" },
      reply: { sessionId: sid(number) } }));
  }
  insert.run("broken", "{broken");
  const first = readLaneAttemptPage(database, 0);
  assert.ok(first.kind === "rows" && first.next !== undefined);
  assert.equal(first.rows.length, LANE_ATTEMPTS_PAGE_ROWS);
  assert.deepEqual(readLaneAttemptPage(database, first.next), { kind: "store-unavailable" });
});

void test("attempt pages cover the live session and keep a separate old roster conversation", (context) => {
  const { database, clock, observe } = store(context);
  database.prepare("INSERT INTO lane_attempts VALUES (?, ?)").run("request", JSON.stringify({
    phase: "done", request: { nodeId: NODE, name: "started", kind: "claude" }, reply: { sessionId: sid(1) }, live: { sessionId: sid(2) },
  }));
  observe(NODE, [agent("old", 1), agent("current", 2)]);
  observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  observe(NODE, []);
  const page = readLaneAttemptPage(database, 0, undefined, clock.now);
  assert.ok(page.kind === "rows");
  assert.deepEqual(page.rows.map(row => "state" in row ? undefined : [row.name, row.sessionId]), [["started", sid(2)], ["old", sid(1)]]);
});
