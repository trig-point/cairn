import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import { StartAttempts, startAttemptsPath } from "../src/actions/start-attempts.ts";
import { LaneTicketReader, stampLaneTickets } from "../src/lane-tickets.ts";

const NODE_ID = "node-a";
const MARKER = { link: "/marker/link", script: "/marker/script", argvDigest: "digest" };
type Settlement = "ready" | "ready-proof" | "fenced" | "no-write" | "unsettled";

async function ticketStore(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-lane-tickets-"));
  const store = new StartAttempts(root, NODE_ID);
  const reader = new LaneTicketReader(root, NODE_ID);
  context.after(async () => { store.close(); reader.close(); await rm(root, { recursive: true, force: true }); });
  // Each launch is journaled, written and settled the way the executor drives the store.
  const launch = (attempt: string, agent: string, settlement: Settlement, ticket?: string) => {
    const pane = { paneId: `pane-${attempt}`, terminalId: `terminal-${attempt}`, workspaceId: "workspace" };
    const receipt = { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, cairnAgentId: agent,
      launch: { ...MARKER, notBeforeMs: 1, leg: "leg" } };
    assert.ok(store.consumeCreate(attempt, 7));
    store.bind(attempt, 7, pane);
    const consume = () => store.consumeStart(attempt, 7, pane.paneId, pane.terminalId, receipt);
    assert.equal(store.journalLaunch(attempt, 7, pane.paneId, "lane", consume, attempt), "ok");
    if (ticket !== undefined) store.recordTicket(attempt, ticket);
    store.endLaunchWrite(attempt, settlement !== "no-write", pane.terminalId);
    if (settlement === "ready") assert.ok(store.settleLaunch(attempt, "ready"));
    if (settlement === "fenced") assert.ok(store.settleFencedLaunch(attempt, attempt, MARKER));
    if (settlement === "ready-proof") assert.ok(store.settleReadyLaunch(attempt, MARKER, { pid: 42, startedAtMs: 3_000, sequence: 1, argvDigest: "digest" }));
    return pane;
  };
  return { root, store, launch, read: (...agents: string[]) => Object.fromEntries(reader.read(agents)) };
}

function boundLane(name: string, cairnAgentId: string | null, status: RawAgentSnapshot["cairn_agent_id_status"] = "bound"): RawAgentSnapshot {
  return { terminal_id: `terminal-${name}`, pane_id: `pane-${name}`, workspace_id: "workspace", agent_status: "idle", name,
    cairn_agent_id: cairnAgentId, cairn_agent_id_status: status };
}

function stampedTickets(event: RawFeedEvent): Record<string, string | null> {
  assert.equal(event.event, "agent.list");
  return Object.fromEntries(event.agents.map(agent => [agent.name ?? "", agent.lane_ticket ?? null]));
}

void test("a ready launch supplies its key with or without a proof, a ticketed resume replaces it and two lanes may share one", async (context) => {
  const { launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  assert.deepEqual(read("agent-a"), { "agent-a": "CAI-1" });
  launch("resume", "agent-a", "ready-proof", "CAI-2");
  launch("other", "agent-b", "ready", "CAI-2");
  assert.deepEqual(read("agent-a", "agent-b"), { "agent-a": "CAI-2", "agent-b": "CAI-2" });
});

void test("a key from another Linear team is recorded, read back and stamped on the fleet report exactly", async (context) => {
  const { launch, read } = await ticketStore(context);
  launch("war", "agent-war", "ready", "WAR-205");
  launch("short", "agent-short", "ready", "W-1");
  launch("lowercase", "agent-lower", "ready", "war-205");
  const reported = stampLaneTickets({ event: "agent.list", agents: [boundLane("war-lane", "agent-war"), boundLane("short-lane", "agent-short"),
    boundLane("lower-lane", "agent-lower")] }, agents => new Map(Object.entries(read(...agents))), () => assert.fail("the read succeeds"));
  assert.deepEqual(stampedTickets(reported), { "war-lane": "WAR-205", "short-lane": "W-1", "lower-lane": null });
});

void test("a ready launch with no recorded key reads unknown even when an older launch had one", async (context) => {
  const { launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  launch("unticketed", "agent-a", "ready");
  assert.deepEqual(read("agent-a"), {});
});

void test("a live lane whose newest launch stays unsettled after a ready listing reads unknown despite an older key", async (context) => {
  const { store, launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  const pane = launch("listed", "agent-a", "unsettled", "CAI-2");
  store.observeLaunches(7, [{ ...boundLane("lane", "agent-a"), ...{ pane_id: pane.paneId, terminal_id: pane.terminalId }, interactive_ready: true }]);
  assert.equal(store.canRetireLauncher("listed"), true);
  assert.equal(store.launchSettlement("listed"), undefined);
  const reported = stampLaneTickets({ event: "agent.list", agents: [boundLane("lane", "agent-a")] },
    agents => new Map(Object.entries(read(...agents))), () => assert.fail("the read succeeds"));
  assert.deepEqual(stampedTickets(reported), { lane: null });
});

void test("fenced and no-write launches are skipped for the next eligible launch, which alone decides", async (context) => {
  const { launch, read } = await ticketStore(context);
  for (const [agent, launches] of [
    ["skips-to-ready", [["ready", "CAI-1"], ["fenced", "CAI-2"], ["no-write", "CAI-3"]]],
    ["skips-to-unsettled", [["ready", "CAI-1"], ["unsettled", "CAI-2"], ["fenced", "CAI-3"]]],
    ["skips-to-unticketed", [["ready", "CAI-1"], ["ready", undefined], ["no-write", "CAI-3"]]],
    ["skips-to-nothing", [["fenced", "CAI-2"], ["no-write", "CAI-3"]]],
  ] as const) {
    for (const [index, [settlement, ticket]] of launches.entries()) launch(`${agent}-${String(index)}`, agent, settlement, ticket);
  }
  assert.deepEqual(read("skips-to-ready", "skips-to-unsettled", "skips-to-unticketed", "skips-to-nothing"), { "skips-to-ready": "CAI-1" });
});

void test("an unbound lane, a bound lane with no record and every lane of an unreadable store read unknown and stay listed", async (context) => {
  const { root, launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  const lanes = [boundLane("unproven", "agent-a", "unproven"), boundLane("unrecorded", "agent-new"),
    { ...boundLane("ticketed", "agent-a"), lane_ticket: "CAI-9" }];
  const readTickets = (agents: readonly string[]) => new Map(Object.entries(read(...agents)));
  assert.deepEqual(stampedTickets(stampLaneTickets({ event: "agent.list", agents: lanes }, readTickets, () => assert.fail("no diagnostic"))),
    { unproven: null, unrecorded: null, ticketed: "CAI-1" });
  const diagnostics: string[] = [];
  const unreadable = stampLaneTickets({ event: "agent.list", agents: lanes }, () => { throw new Error("database is locked"); },
    message => diagnostics.push(message));
  assert.deepEqual(stampedTickets(unreadable), { unproven: null, unrecorded: null, ticketed: null });
  assert.deepEqual(diagnostics, ["Lane tickets unreadable; lanes read Ticket unknown"]);
  assert.deepEqual(Object.fromEntries(new LaneTicketReader(join(root, "missing"), NODE_ID).read(["agent-a"])), {});
});

void test("a failed ticket write for a newer ready launch reads unknown, not the older launch's key", async (context) => {
  const { root, store, launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  const refusal = new DatabaseSync(startAttemptsPath(root, NODE_ID));
  refusal.exec("CREATE TRIGGER refuse_ticket BEFORE UPDATE OF ticket ON start_attempts BEGIN SELECT RAISE(ABORT, 'ticket write refused'); END");
  refusal.close();
  launch("reassigned", "agent-a", "ready");
  assert.throws(() => store.recordTicket("reassigned", "CAI-2"), /ticket write refused/u);
  assert.deepEqual(read("agent-a"), {});
});

void test("a launch commits while another connection's ticket read holds its read open", async (context) => {
  const { root, launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  const reading = new DatabaseSync(startAttemptsPath(root, NODE_ID), { readOnly: true });
  try {
    reading.exec("BEGIN");
    reading.prepare("SELECT count(*) FROM start_attempts").get();
    launch("second", "agent-a", "ready", "CAI-2");
    reading.exec("COMMIT");
  } finally { reading.close(); }
  assert.deepEqual(read("agent-a"), { "agent-a": "CAI-2" });
});

void test("a changed ticket shows until a later launch that may be running decides, and no launch row is touched", async (context) => {
  const { root, store, launch, read } = await ticketStore(context);
  const launches = () => {
    const database = new DatabaseSync(startAttemptsPath(root, NODE_ID), { readOnly: true });
    try { return database.prepare("SELECT id, ticket, outcome FROM start_attempts JOIN launch_settlements ON attempt = id ORDER BY id").all(); }
    finally { database.close(); }
  };
  for (const agent of ["changed", "fenced", "resumed", "unticketed", "unsettled"]) launch(`${agent}-first`, agent, "ready", "CAI-1");
  launch("before-change", "still-starting", "unsettled", "CAI-1");
  assert.equal(read("changed").changed, "CAI-1", "the reader is open before the first change");
  const before = launches();
  for (const agent of ["changed", "fenced", "resumed", "unticketed", "unsettled", "still-starting"]) store.setLaneTicket(agent, "CAI-2");
  store.setLaneTicket("changed", "CAI-3");
  assert.deepEqual(launches(), before);
  launch("fenced-later", "fenced", "fenced", "CAI-4");
  launch("fenced-no-write", "fenced", "no-write", "CAI-4");
  launch("resumed-later", "resumed", "ready", "CAI-4");
  launch("unticketed-later", "unticketed", "ready");
  launch("unsettled-later", "unsettled", "unsettled", "CAI-4");
  assert.deepEqual(read("changed", "fenced", "resumed", "unticketed", "unsettled", "still-starting"),
    { changed: "CAI-3", fenced: "CAI-2", resumed: "CAI-4", "still-starting": "CAI-2" });
  store.setLaneTicket("resumed", "CAI-5");
  assert.deepEqual(read("resumed"), { resumed: "CAI-5" }, "a change after the resume wins again");
});

void test("a changed ticket survives a restart of its writer and its reader", async (context) => {
  const { root, store, launch } = await ticketStore(context);
  launch("first", "agent-a", "ready", "CAI-1");
  store.setLaneTicket("agent-a", "CAI-2");
  store.close();
  const reopened = new StartAttempts(root, NODE_ID);
  const reader = new LaneTicketReader(root, NODE_ID);
  try {
    assert.equal(reopened.sourceHold(), null);
    assert.deepEqual(Object.fromEntries(reader.read(["agent-a"])), { "agent-a": "CAI-2" });
  } finally { reopened.close(); reader.close(); }
});

void test("a change shows in a store whose launches have no ticket column, and a store without the change table still reads its launches", async (context) => {
  const { root, store, launch, read } = await ticketStore(context);
  launch("first", "agent-a", "ready");
  store.setLaneTicket("agent-a", "CAI-2");
  assert.deepEqual(read("agent-a", "agent-b"), { "agent-a": "CAI-2" });
  launch("ticketed", "agent-b", "ready", "CAI-1");
  const earlier = new DatabaseSync(startAttemptsPath(root, NODE_ID));
  earlier.exec("DROP TABLE lane_ticket_changes");
  earlier.close();
  assert.deepEqual(read("agent-a", "agent-b"), { "agent-b": "CAI-1" });
});
