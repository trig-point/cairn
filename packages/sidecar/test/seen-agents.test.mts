import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readLaneAttemptPage, SEEN_CURSOR_BASE } from "@cairn/connector";
import type { AgentStateMessage } from "@cairn/contract";
import { LANE_ATTEMPTS_PAGE_ROWS } from "@cairn/contract/fleet";
import { SEEN_ABSENCE_MS, SEEN_KEPT_MS, SEEN_KEPT_PER_MACHINE, SeenAgents } from "../src/seen-agents.ts";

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
  return { database, clock, errors, seen, ended };
}

void test("an agent that leaves a complete roster is recorded as ended, for Claude and for Codex", (context) => {
  const { clock, seen, ended } = store(context);
  seen.observe(NODE, [agent("one", 1), agent("two", 2, { agentKind: "codex" }), agent("shell", 3, { agentKind: "muse" })]);
  seen.observe("box-b", []);
  assert.deepEqual(ended(), []);
  clock.now += 5_000;
  seen.observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS - 1;
  seen.observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += 1;
  seen.observe(NODE, []);
  seen.observe(NODE, []);
  assert.deepEqual(ended(), [`one:${sid(1)}:5000`, `two:${sid(2)}:5000`]);
});

void test("one empty roster during a restart never records an end", (context) => {
  const { clock, seen, ended } = store(context);
  const roster = [agent("one", 1)];
  seen.observe(NODE, roster);
  seen.observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, roster);
  assert.deepEqual(ended(), []);
});

void test("incomplete and unreadable rosters do not confirm an end", (context) => {
  const { clock, seen, ended } = store(context);
  const running = agent("one", 1);
  seen.observe(NODE, [running]);
  seen.observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, undefined);
  assert.deepEqual(ended(), []);
  seen.observe(NODE, [], new Set([running.agentId]));
  seen.observe(NODE, []);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, []);
  assert.deepEqual(ended(), [`one:${sid(1)}:${SEEN_ABSENCE_MS}`]);
});

void test("a conversation change with a temporarily unreadable bound identity leaves no end", (context) => {
  const { clock, seen, ended } = store(context);
  seen.observe("box-b", [agent("one", 1)]);
  const unbound = agent("one", 2, { cairnAgentId: null });
  seen.observe("box-b", [unbound]);
  assert.deepEqual(ended(), []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe("box-b", [unbound]);
  assert.deepEqual(ended(), []);
  seen.observe("box-b", [agent("one", 2)]);
  assert.deepEqual(ended(), []);
  seen.observe("box-b", []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe("box-b", []);
  assert.deepEqual(ended().map(row => row.split(":")[1]), [sid(2)]);
});

void test("only the same agent's new conversation replaces its row, and a listed conversation is no end", (context) => {
  const { clock, seen, ended } = store(context);
  seen.observe(NODE, [agent("cleared", 1), agent("quit", 2), agent("restarting", 3), agent("renamed", 4)]);
  clock.now += 1_000;
  seen.observe(NODE, [agent("cleared", 11), agent("next", 12), agent("restarting", 3, { sessionId: null }), agent("new-name", 4)]);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, [agent("cleared", 11), agent("next", 12), agent("restarting", 3, { sessionId: null }), agent("new-name", 4)]);
  assert.deepEqual(ended(), [`quit:${sid(2)}:1000`]);
  seen.observe(NODE, [agent("quit", 2)]);
  assert.equal(ended().some(row => row.startsWith("quit:")), false);
  // A replaced conversation is gone for good, not a row that ends later.
  seen.observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, []);
  assert.equal(ended().some(row => row.includes(`:${sid(1)}:`)), false);
});

void test("ended rows are kept thirty days, and a failed write is reported without stopping the roster", (context) => {
  const { database, clock, errors, seen, ended } = store(context);
  seen.observe(NODE, [agent("old", 1), agent("later", 2)]);
  seen.observe(NODE, [agent("later", 2)]);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, [agent("later", 2)]);
  clock.now += SEEN_KEPT_MS + 1;
  seen.observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, []);
  assert.deepEqual(ended().map(row => row.split(":")[0]), ["later"]);
  seen.observe(NODE, Array.from({ length: SEEN_KEPT_PER_MACHINE }, (_, index) => agent(`lane-${index}`, index + 100)));
  seen.observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, []);
  assert.equal(ended().length, SEEN_KEPT_PER_MACHINE);
  assert.ok(ended().every(row => row.startsWith("lane-")));
  database.exec("DROP TABLE seen_agents");
  seen.observe(NODE, [agent("after", 3)]);
  assert.match(errors.at(-1)!, /were not recorded/u);
});

void test("attempt pages add ended seen rows after attempts, and one conversation shows once with its newer end", (context) => {
  const { database, clock, seen } = store(context);
  const insert = database.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
  const attempt = (number: number) => JSON.stringify({ phase: "done", endedAt: new Date(START).toISOString(), workingDirectory: "/work/a",
    request: { nodeId: NODE, name: `lane-${number}`, kind: "claude" }, reply: { sessionId: sid(number) } });
  for (let number = 1; number <= LANE_ATTEMPTS_PAGE_ROWS; number += 1) insert.run(`request-${number}`, attempt(number));
  // Both tables hold these two at one time: lane-1 again, and one that only the roster saw.
  seen.observe(NODE, [agent("lane-1", 1), agent("unstarted", 5_000)]);
  seen.observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, []);
  const first = readLaneAttemptPage(database, 0);
  assert.ok(first.kind === "rows" && first.next !== undefined);
  const second = readLaneAttemptPage(database, first.next);
  assert.ok(second.kind === "rows" && second.next === undefined);
  assert.deepEqual([first.rows.length, second.rows.map(row => [row.name, row.rowid > SEEN_CURSOR_BASE])], [LANE_ATTEMPTS_PAGE_ROWS, [["unstarted", true]]]);
  const later = clock.now + 60_000;
  clock.now = later;
  seen.observe(NODE, [agent("lane-1", 1)]);
  seen.observe(NODE, []);
  clock.now += SEEN_ABSENCE_MS;
  seen.observe(NODE, []);
  const again = readLaneAttemptPage(database, 0);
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
