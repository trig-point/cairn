import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { AttributedAgentStateMessage } from "../src/feed/types.ts";
import { SESSION_TICKET_LIMITS, SessionTicketStore, type SessionTicketRows } from "../src/session-ticket-store.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";

const MINUTE = 60_000;
type Seen = Readonly<{ id?: string; session?: string | null; ticket?: string; idStatus?: "bound" | "none"; name?: string; node?: string }>;
type Pass = Readonly<{ at: number; seen?: readonly Seen[]; stamping?: readonly string[]; reopen?: true }>;

const listed = ({ id = "pane", session = "s1", ticket, idStatus = "bound", name = "lane", node = "box" }: Seen) => ({
  nodeId: node,
  message: { agentId: id, agentName: name, name, sessionId: session, agentKind: "claude", cairnAgentIdStatus: idStatus,
    ticket: ticket === undefined ? { status: "unknown" } : { status: "known", key: ticket } },
}) as unknown as AttributedAgentStateMessage;
const reading = ({ seen = [], stamping = ["box"] }: Omit<Pass, "at">): FleetReading => ({ roster: seen.map(listed), stamping: new Set(stamping), notReporting: new Map() });

function setup(context: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "cairn-session-tickets-"));
  const path = join(folder, "session-tickets.sqlite");
  const reports: string[] = [];
  const open = () => new SessionTicketStore({ path, onDiagnostic: (message, error) => reports.push(`${message}: ${String(error)}`) });
  let store = open();
  context.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  return {
    path, reports,
    get store() { return store; },
    pass: ({ at, reopen, ...lists }: Pass) => {
      if (reopen) { store.close(); store = open(); }
      store.record(reading(lists), at * MINUTE);
    },
  };
}

/** Each stored row, oldest first: machine, session or agent ID, reading, first and last seen in minutes. */
function stored(path: string): unknown[][] {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT * FROM session_tickets ORDER BY seq").all().map((row) =>
      [row.node_id, row.session_id ?? `agent ${String(row.agent_id)}`, row.ticket_key ?? row.reading, Number(row.first_seen_ms) / MINUTE, Number(row.last_seen_ms) / MINUTE]);
  } finally { database.close(); }
}
const rowsOf = (answer: SessionTicketRows) => (answer.kind === "read" ? answer.rows : answer.kind);

const CASES: readonly Readonly<{ name: string; passes: readonly Pass[]; rows: readonly (readonly unknown[])[] }>[] = [
  { name: "a session seen twice is one row", passes: [{ at: 0, seen: [{ ticket: "CAI-1" }] }, { at: 1, seen: [{ ticket: "cai-1" }] }], rows: [["box", "s1", "CAI-1", 0, 1]] },
  { name: "a ticket set later begins a row, and the old one ends when its reading was last seen",
    passes: [{ at: 0, seen: [{}] }, { at: 0.5, seen: [{}] }, { at: 0.9, seen: [{ ticket: "CAI-1" }] }], rows: [["box", "s1", "unknown", 0, 0.5], ["box", "s1", "CAI-1", 0.9, 0.9]] },
  { name: "a ticket and back is three rows", passes: [{ at: 0, seen: [{ ticket: "CAI-1" }] }, { at: 1, seen: [{ ticket: "CAI-2" }] }, { at: 2, seen: [{ ticket: "CAI-1" }] }, { at: 3, seen: [{ ticket: "CAI-1" }] }],
    rows: [["box", "s1", "CAI-1", 0, 0], ["box", "s1", "CAI-2", 1, 1], ["box", "s1", "CAI-1", 2, 3]] },
  { name: "a lane that restarts with a new session gets a second row", passes: [{ at: 0, seen: [{ ticket: "CAI-1" }] }, { at: 1, seen: [{ ticket: "CAI-1", session: "s2" }] }],
    rows: [["box", "s1", "CAI-1", 0, 0], ["box", "s2", "CAI-1", 1, 1]] },
  { name: "a session on a second machine has its own row", passes: [{ at: 0, seen: [{ ticket: "CAI-1" }] }, { at: 1, seen: [{ ticket: "CAI-1", node: "lab" }], stamping: ["box", "lab"] }],
    rows: [["box", "s1", "CAI-1", 0, 0], ["lab", "s1", "CAI-1", 1, 1]] },
  { name: "a host restart goes on with the newest row", passes: [{ at: 0, seen: [{ ticket: "CAI-1" }] }, { at: 1, seen: [{ ticket: "CAI-2" }] }, { at: 5, reopen: true, seen: [{ ticket: "CAI-2" }] }],
    rows: [["box", "s1", "CAI-1", 0, 0], ["box", "s1", "CAI-2", 1, 5]] },
  { name: "only an agent proved to have no Cairn ID reads none, and a machine that cannot stamp reads unknown",
    passes: [{ at: 0, seen: [{ session: "free", idStatus: "none" }, { session: "unread" }, { session: "old", idStatus: "none", node: "lab" }, { session: "old2", ticket: "CAI-1", node: "lab" }] }],
    rows: [["box", "free", "none", 0, 0], ["box", "unread", "unknown", 0, 0], ["lab", "old", "unknown", 0, 0], ["lab", "old2", "unknown", 0, 0]] },
  { name: "an agent's row takes its session when that comes, also after a host restart",
    passes: [{ at: 0, seen: [{ session: null, ticket: "CAI-1" }] }, { at: 1, reopen: true, seen: [{ ticket: "CAI-1" }] }], rows: [["box", "s1", "CAI-1", 0, 1]] },
  { name: "an agent that takes up a session with the same ticket leaves no second row",
    passes: [{ at: 0, seen: [{ ticket: "CAI-1" }] }, { at: 1, seen: [{ id: "new", session: null, ticket: "CAI-1" }] }, { at: 2, seen: [{ id: "new", ticket: "CAI-1" }] }], rows: [["box", "s1", "CAI-1", 0, 2]] },
  { name: "an agent's row from before an earlier session is not taken by its next session",
    passes: [{ at: 0, seen: [{ session: null, ticket: "CAI-1" }] }, { at: 1, seen: [{ ticket: "CAI-2" }] }, { at: 2, reopen: true, seen: [{ session: "s2", ticket: "CAI-1" }] }],
    rows: [["box", "agent pane", "CAI-1", 0, 0], ["box", "s1", "CAI-2", 1, 1], ["box", "s2", "CAI-1", 2, 2]] },
  { name: "an agent's row older than the session's own newest row is not taken by it",
    passes: [{ at: 0, seen: [{ session: null, ticket: "CAI-1" }] }, { at: 1, seen: [{ id: "other", ticket: "CAI-2" }] }, { at: 2, seen: [{ ticket: "CAI-1" }] }, { at: 3, reopen: true, seen: [{ ticket: "CAI-1" }] }],
    rows: [["box", "agent pane", "CAI-1", 0, 0], ["box", "s1", "CAI-2", 1, 1], ["box", "s1", "CAI-1", 2, 3]] },
  { name: "two agents with one session and different tickets read unknown in one row",
    passes: [0, 1, 2].map((at) => ({ at, seen: [{ id: "left", ticket: "CAI-1" }, { id: "right", ticket: "CAI-2" }] })), rows: [["box", "s1", "unknown", 0, 2]] },
  { name: "an offline machine changes nothing, and a current list without the agent stores when it was last seen",
    passes: [{ at: 0, seen: [{ ticket: "CAI-1" }, { ticket: "CAI-1", node: "lab" }], stamping: ["box", "lab"] }, { at: 0.5, seen: [{ ticket: "CAI-1" }, { ticket: "CAI-1", node: "lab" }], stamping: ["box", "lab"] }, { at: 9, stamping: ["box"] }],
    rows: [["box", "s1", "CAI-1", 0, 0.5], ["lab", "s1", "CAI-1", 0, 0]] },
];
for (const { name, passes, rows } of CASES) {
  void test(name, (context) => {
    const world = setup(context);
    for (const step of passes) world.pass(step);
    assert.deepEqual(stored(world.path), rows);
    assert.deepEqual(world.reports, []);
  });
}

void test("a pass with nothing due writes nothing, and a listed agent is written once a minute", (context) => {
  const world = setup(context);
  world.pass({ at: 0, seen: [{ ticket: "CAI-1" }] });
  // Its data_version moves only when another connection commits, whatever that wrote.
  const watcher = new DatabaseSync(world.path, { readOnly: true });
  try {
    const version = () => watcher.prepare("PRAGMA data_version").get()?.data_version;
    const before = version();
    world.pass({ at: 0.4, seen: [{ ticket: "CAI-1" }] });
    world.pass({ at: 0.8, seen: [{ ticket: "CAI-1" }] });
    assert.equal(version(), before);
    world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
    assert.notEqual(version(), before);
    assert.equal(stored(world.path)[0]?.[4], 1);
  } finally { watcher.close(); }
});

void test("rows last seen more than 90 days ago are deleted at start and then once a day", (context) => {
  const world = setup(context);
  const day = 24 * 60;
  const keep = SESSION_TICKET_LIMITS.keepMs / MINUTE;
  world.pass({ at: 0, seen: [{ session: "first" }] });
  world.pass({ at: 60, seen: [{ session: "second" }] });
  world.pass({ at: keep + 1, reopen: true });
  assert.deepEqual(stored(world.path).map(([, session]) => session), ["second"]);
  world.pass({ at: keep + day });
  assert.equal(stored(world.path).length, 1, "a day has not passed yet");
  world.pass({ at: keep + day + 1 });
  assert.deepEqual(stored(world.path), []);
});

void test("the reader finds rows by ticket and by session with their machine, kind, name and times", (context) => {
  const world = setup(context);
  world.pass({ at: 0, seen: [{ ticket: "CAI-1", name: "builder" }, { id: "other", session: null, ticket: "CAI-2" }] });
  world.pass({ at: 1, seen: [{ ticket: "CAI-3", name: "builder" }] });
  const row = { nodeId: "box", agentKind: "claude", sessionId: "s1", name: "builder", reading: { kind: "ticket", key: "CAI-1" }, firstSeenMs: 0, lastSeenMs: 0 };
  assert.deepEqual(rowsOf(world.store.forTickets(["cai-1", "CAI-2"])), [{ ...row, sessionId: null, name: "lane", reading: { kind: "ticket", key: "CAI-2" } }, row]);
  assert.deepEqual(rowsOf(world.store.forSession("s1")), [row, { ...row, reading: { kind: "ticket", key: "CAI-3" }, firstSeenMs: MINUTE, lastSeenMs: MINUTE }]);
  assert.deepEqual(rowsOf(world.store.forSession("nobody")), []);
});

void test("a failed write is reported once, reads unavailable, and the next pass repeats it with its own times", (context) => {
  const world = setup(context);
  world.pass({ at: 0 });
  const other = new DatabaseSync(world.path);
  try {
    other.exec("BEGIN IMMEDIATE");
    world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
    world.pass({ at: 2, seen: [{ ticket: "CAI-2" }] });
    assert.equal(world.reports.length, 1);
    assert.match(world.reports[0]!, /could not be written/u);
    assert.equal(world.store.forSession("s1").kind, "unavailable");
    other.exec("ROLLBACK");
  } finally { other.close(); }
  world.pass({ at: 3 });
  assert.deepEqual(stored(world.path), [["box", "s1", "CAI-1", 1, 1], ["box", "s1", "CAI-2", 2, 2]]);
  assert.equal(world.store.forSession("s1").kind, "read");
});

void test("a file of an unknown version or that is no database stays as it is, is reported once and reads unavailable", (context) => {
  const world = setup(context);
  const newer = new DatabaseSync(world.path);
  newer.exec("CREATE TABLE later (value TEXT); PRAGMA user_version = 99");
  newer.close();
  for (const content of [readFileSync(world.path), Buffer.from("not a database, and long enough to be read as a header".repeat(20))]) {
    writeFileSync(world.path, content);
    world.reports.length = 0;
    world.pass({ at: 0, reopen: true, seen: [{ ticket: "CAI-1" }] });
    world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
    assert.equal(world.reports.length, 1);
    assert.match(world.reports[0]!, /could not be opened/u);
    assert.equal(world.store.forTickets(["CAI-1"]).kind, "unavailable");
    assert.deepEqual(readFileSync(world.path), content);
  }
});

void test("a confirmed ticket change is saved at once, and an older list never writes over it", (context) => {
  const world = setup(context);
  world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
  world.store.confirmed(listed({ ticket: "CAI-1" }), "cai-2", 2 * MINUTE);
  world.pass({ at: 3, seen: [{ ticket: "CAI-1" }] });
  world.pass({ at: 4, seen: [{ ticket: "CAI-2" }] });
  world.pass({ at: 5, seen: [{ ticket: "CAI-3" }] });
  assert.deepEqual(stored(world.path).map(row => [row[2], row[3]]), [["CAI-1", 1], ["CAI-2", 2], ["CAI-3", 5]]);
});

void test("a confirmed ticket ends with its agent's session and never overrules the next one", (context) => {
  const world = setup(context);
  world.pass({ at: 1, seen: [{ ticket: "CAI-0" }] });
  world.store.confirmed(listed({ ticket: "CAI-0" }), "CAI-1", 2 * MINUTE);
  world.pass({ at: 3, seen: [{ session: "s2", ticket: "CAI-0" }] });
  world.store.confirmed(listed({ session: "s2", ticket: "CAI-0" }), "CAI-3", 4 * MINUTE);
  world.pass({ at: 5 });
  world.pass({ at: 6, seen: [{ session: "s2", ticket: "CAI-0" }] });
  assert.deepEqual(stored(world.path).map(row => [row[1], row[2]]), [["s1", "CAI-0"], ["s1", "CAI-1"], ["s2", "CAI-0"], ["s2", "CAI-3"], ["s2", "CAI-0"]]);
});

void test("a list that shows neither the old nor the confirmed ticket wins: a lost reply, or confirmations out of order", (context) => {
  for (const changes of [["CAI-2"], ["CAI-3", "CAI-2"]]) {
    const world = setup(context);
    world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
    // The last change to CAI-3 was never confirmed, or its confirmation came before the older one.
    for (const [index, ticket] of changes.entries()) world.store.confirmed(listed({ ticket: "CAI-1" }), ticket, (2 + index) * MINUTE);
    const open = world.store.sessionsOf([changes.at(-1)!]);
    assert.equal(open.kind === "read" && open.sessions.at(-1)?.open, true);
    world.pass({ at: 5, seen: [{ ticket: "CAI-3" }] });
    assert.equal(stored(world.path).at(-1)?.[2], "CAI-3");
  }
});

void test("a second confirmed change counts from what the agent showed when it was sent", (context) => {
  const world = setup(context);
  world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
  world.store.confirmed(listed({ ticket: "CAI-1" }), "CAI-2", 2 * MINUTE);
  // The agent already showed CAI-2 when the next change was sent, and no pass came between.
  world.store.confirmed(listed({ ticket: "CAI-2" }), "CAI-3", 3 * MINUTE);
  world.pass({ at: 4, seen: [{ ticket: "CAI-2" }] });
  assert.equal(stored(world.path).at(-1)?.[2], "CAI-3");
});

void test("a change that ends without a confirmation leaves the list to decide", (context) => {
  const world = setup(context);
  world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
  world.store.confirmed(listed({ ticket: "CAI-1" }), "CAI-2", 2 * MINUTE);
  world.store.unconfirmed(listed({ ticket: "CAI-1" }));
  world.pass({ at: 3, seen: [{ ticket: "CAI-1" }] });
  assert.equal(stored(world.path).at(-1)?.[2], "CAI-1");
});

void test("a confirmed change keeps the last time the old row was seen", (context) => {
  const world = setup(context);
  world.pass({ at: 1, seen: [{ ticket: "CAI-1" }] });
  world.pass({ at: 1.5, seen: [{ ticket: "CAI-1" }] });
  world.store.confirmed(listed({ ticket: "CAI-1" }), "CAI-2", 1.75 * MINUTE);
  assert.equal(stored(world.path)[0]?.[4], 1.5);
});
