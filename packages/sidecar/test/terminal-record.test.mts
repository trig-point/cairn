import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { serverMessageSchema, wireMessageTable, type ClientMessage, type ServerMessage } from "@cairn/contract";
import type { TerminalListActionResult } from "@cairn/contract/fleet";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { TerminalProtection, TerminalRecord, type FeedView } from "../src/terminal-record.ts";

const NODE = "member-a";
const pane = { workspaceId: "w1", paneId: "p1", terminalId: "t1" };
const listed = { id: "one", ...pane };
type Options = ConstructorParameters<typeof TerminalProtection>[0];

type AttributedRow = { nodeId: string; message: Record<string, unknown> };

function world(context: TestContext, blocked = false) {
  const root = mkdtempSync(join(tmpdir(), "terminal-record-"));
  const records: TerminalRecord[] = [];
  // One hook, records first: Windows cannot delete a folder that holds an open store.
  context.after(() => {
    for (const each of records) each.close();
    rmSync(root, { recursive: true, force: true });
  });
  const diagnostics: string[] = [];
  const file = join(root, "terminals.sqlite");
  if (blocked) mkdirSync(file);
  const openRecord = () => {
    const opened = new TerminalRecord({ path: file, diagnostics: (line) => diagnostics.push(line), nowMs: () => 0 });
    records.push(opened);
    return opened;
  };
  const record = openRecord();
  let answer: TerminalListActionResult | undefined;
  let now = 100;
  /** The machines asked for their terminals, and the repeats waiting for the case to step them. */
  const asked: string[] = [];
  const timers: { delayMs: number; run: () => void; cancelled: boolean }[] = [];
  const timer: Options["timer"] = (run, delayMs) => {
    const entry = { delayMs, run, cancelled: false };
    timers.push(entry);
    return () => { entry.cancelled = true; };
  };
  const roster: AttributedRow[] = [{ nodeId: NODE, message: { paneId: "p1", agentId: "t1", occurrenceId: "o1", cairnAgentId: "cairn-1", agentKind: "claude", sessionId: "s1", name: "shell" } }];
  const statuses: unknown[] = [];
  const departures: ((event: { nodeId: string; message: unknown }) => void)[] = [];
  const feed = {
    subscribe: (listener: (event: { nodeId: string; message: unknown }) => void) => { departures.push(listener); return () => undefined; },
    getFeedStatuses: () => statuses,
    // A handler reads the unfiltered roster, so the completed one is left empty here.
    getRoster: (options?: { completedOnly?: boolean }) => options?.completedOnly === true ? [] : roster,
    locateSession: (_node: string, id: string) => id === "s1" ? { paneId: "p1" } : undefined,
    locateOccurrence: (_node: string, id: string) => id === "o1" ? { paneId: "p1" } : undefined,
    lookupKillTarget: (_node: string, id: string) => id === "t1" ? { paneId: "p1" } : undefined,
  } as unknown as Options["feed"];
  const fence: { acknowledge?: (nodeId: string) => void; refusal: string } = { refusal: "stale-fence" };
  const authority = { onFenceAcknowledged: (listener: (nodeId: string) => void) => { fence.acknowledge = listener; return () => undefined; },
    dispatch: (nodeId: string) => {
      asked.push(nodeId);
      return answer === undefined ? { kind: "refused", reason: fence.refusal }
        : { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "ok", result: answer } }) };
    } } as unknown as Options["authority"];
  const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000, nowMs: () => now, timer,
    holdsLiveOperator: (ownerId) => ownerId === "operator", diagnostics: (line) => diagnostics.push(line) });
  const open = () => {
    record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
    record.markOpen("one", pane);
  };
  const list = async (result: TerminalListActionResult | undefined, at = 100) => {
    answer = result;
    now = at;
    await protection.reconcile(NODE);
    return record.rows()?.map((row) => [row.state, row.terminalId]);
  };
  const answerWith = (result: TerminalListActionResult | undefined, at = 100) => { answer = result; now = at; };
  return { file, record, openRecord, feed, departures, roster, statuses, protection, diagnostics, open, list, asked, timers, answerWith, fence };
}

const connection = (authority: Partial<RouterHandlerContext>) => ({ nodeIdDefault: "host", ...authority }) as RouterHandlerContext;
const callers = {
  lane: connection({ laneNodeId: NODE, operatorAccess: TEST_OPERATOR_ACCESS }),
  automation: connection({ inputOrigin: "automation", operatorAccess: TEST_OPERATOR_ACCESS }),
  setup: connection({ setupHostCurrent: () => true }),
};
const names = {
  session: { sessionId: "s1" }, occurrence: { occurrenceId: "o1" }, pane: { paneId: "p1" }, agent: { agentId: "t1" },
  "ask target": { operation: { pane: "p1" } }, "pane sender": { senderRef: { kind: "pane", value: "p1" } },
  "session sender": { senderRef: { kind: "session", value: JSON.stringify(["claude", "s1"]) } },
  parent: { parentAgentId: "cairn-1", parentNodeId: NODE },
  "ask target by agent name": { operation: { pane: "shell" } },
  "occurrence lease key": { sessionId: "occurrence/o1" },
  "director occurrence": { operation: { occurrenceId: "o1", ref: { node: NODE } } },
};
const signIn = { code: "unauthorized", message: "Operator sign-in required" };
const request = (fields: object) => ({ type: "session.prompt", requestId: "r", nodeId: NODE, ...fields }) as unknown as ClientMessage;

void test("only a live operator reaches a terminal's pane, by any name a message can use", (context) => {
  const { protection, open } = world(context);
  open();
  for (const [caller, who] of Object.entries(callers)) {
    for (const [name, fields] of Object.entries(names)) {
      assert.deepEqual(protection.requestRefusal(request(fields), who), signIn, `${caller} by ${name}`);
    }
    assert.equal(protection.requestRefusal(request({ paneId: "p2" }), who), undefined, `${caller} on another pane`);
  }
  assert.equal(protection.requestRefusal(request(names.pane), connection({ operatorAccess: TEST_OPERATOR_ACCESS })), undefined);
});

void test("a non-operator attaches by session only to the pane the roster lists it in", (context) => {
  const { protection } = world(context);
  const attach = (sessionId: string, paneId: string) =>
    protection.requestRefusal({ type: "pane.attach", requestId: "r", nodeId: NODE, sessionId, paneId }, callers.automation);
  assert.equal(attach("s1", "p1"), undefined);
  assert.deepEqual(attach("s1", "p2"), { code: "not-found", message: "Session s1 is not present in pane p2" });
});

void test("a queued write or ask answer to a terminal's pane is refused as it is sent", (context) => {
  const { protection, open } = world(context);
  open();
  assert.deepEqual(["attempt-id", "ask-answer:1", "operator"].map((owner) => protection.writeAllowed(NODE, "p1", owner)),
    [false, false, true]);
  assert.equal(protection.writeAllowed(NODE, "p2", "attempt-id"), true);
});

void test("the list goes out once the machine acknowledges its fence", async (context) => {
  const { record, feed, diagnostics } = world(context);
  const replies = [{ outcome: "unsupported" }, { outcome: "refused", reason: { code: "not-found" } }, { outcome: "ok", result: { terminals: [listed], panes: [] } }];
  const settled: Promise<unknown>[] = [];
  const dispatcher = {
    dispatch: (_node: string, action: string) => {
      const reply = Promise.resolve({ requestId: "r", action, ...replies.shift() });
      settled.push(reply);
      return reply;
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  } as unknown as AuthorityDispatcherPort;
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
  const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000,
    holdsLiveOperator: () => false, diagnostics: (line) => diagnostics.push(line) });
  record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
  const leg = {};
  authority.controlAdmitted(NODE, leg);
  await protection.reconcile(NODE);
  assert.deepEqual(diagnostics, [`Terminal list on ${NODE} failed: stale-fence`]);
  const acknowledge = () => authority.fenceAcknowledged(NODE, leg,
    { type: "connector.fence.ack", fence: authority.inspect(NODE).fence, legId: "leg", daemonGeneration: 3 });
  const passed = () => new Promise((resolve) => setImmediate(resolve));
  acknowledge();
  await passed();
  assert.equal(diagnostics.at(-1), `Terminal list on ${NODE} failed: Update Harborwall on ${NODE}`);
  acknowledge();
  await passed();
  assert.equal(diagnostics.at(-1), `Terminal list on ${NODE} failed: not-found`);
  acknowledge();
  await passed();
  assert.equal(settled.length, 3);
  assert.deepEqual(record.rows()?.map((row) => row.state), ["open"]);
});

void test("only a successful list changes rows, and a live shell never loses its row", async (context) => {
  const { open, list, roster } = world(context);
  // No agent left in the pane: a row the feed still holds is its own case below.
  roster.length = 0;
  open();
  const state = (paneState: "live" | "replaced" | "gone", terminals: TerminalListActionResult["terminals"] = []) =>
    ({ terminals, panes: [{ paneId: "p1", state: paneState }] });
  assert.deepEqual(await list(undefined), [["open", "t1"]], "no answer");
  assert.deepEqual(await list(state("live")), [["open", "t1"]], "renamed workspace");
  assert.deepEqual(await list(state("gone", [{ ...listed, paneId: "p2" }])), [["open", "t1"]], "split workspace");
  assert.deepEqual(await list(state("replaced", [{ ...listed, terminalId: "t2" }])), [["open", "t2"]], "restored after a restart");
  assert.deepEqual(await list(state("gone")), []);
});

void test("a renamed terminal keeps its row and protection after a Herdr restart", async (context) => {
  const { protection, open, list } = world(context);
  open();
  // Measured on a restart: the pane ID stays, the terminal ID changes and a renamed label loses the marker.
  assert.deepEqual(await list({ terminals: [], panes: [{ paneId: "p1", state: "replaced" }] }), [["open", "t1"]]);
  assert.deepEqual(protection.requestRefusal(request(names.pane), callers.lane), signIn);
  assert.equal(protection.writeAllowed(NODE, "p1", "attempt-id"), false);
});

void test("a pending row goes only after a list that began once its open could not be running", async (context) => {
  const { record, list } = world(context);
  const insert = () => record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
  const empty = { terminals: [], panes: [] };
  insert();
  assert.deepEqual(await list(empty, 50), [["pending", null]]);
  assert.deepEqual(await list(empty, 51), []);
  insert();
  assert.deepEqual(await list({ terminals: [listed], panes: [] }, 51), [["open", "t1"]], "a lost open reply");
});

void test("an unreadable record refuses all but the operator, then recovers without a restart", (context) => {
  const { file, record, protection, diagnostics } = world(context, true);
  const unreadable = { code: "unauthorized", message: "Terminal record unreadable" };
  for (const fields of [...Object.values(names), { sessionId: "gone" }, { occurrenceId: "gone" }, { agentId: "gone" },
    { callerPaneId: "gone" }, { parentAgentId: "gone" }, { senderRef: { kind: "cairn", value: "gone" } }]) {
    assert.deepEqual(protection.requestRefusal(request(fields), callers.lane), unreadable, JSON.stringify(fields));
  }
  assert.equal(protection.requestRefusal(request({}), callers.lane), undefined, "a message that names no pane");
  assert.equal(protection.writeAllowed(NODE, "p2", "attempt-id"), false);
  assert.throws(() => record.insertPending({ id: "one", nodeId: NODE, folder: "/", label: "", openDeadline: 0 }), /unreadable/u);
  assert.equal(diagnostics.filter((line) => line.includes(file)).length, 1, "said once, naming the file");
  rmSync(file, { recursive: true });
  assert.deepEqual(record.rows(), []);
});

void test("rows and their protection survive a restart", (context) => {
  const { record, openRecord, open } = world(context);
  open();
  record.close();
  assert.deepEqual(openRecord().rows(NODE)?.map((row) => row.paneId), ["p1"]);
});

const agent = { type: "agent.state", name: "shell", parentAgentId: null, questionId: null, agentId: "t1", occurrenceId: "o1",
  sessionId: "s1", paneId: "p1", state: "running" } as const;
const online = { type: "agent.feed.status", status: "feed-available" } as const;
const offline = { type: "agent.feed.status", status: "feed-unavailable", unavailable: "offline", reason: "lost" } as const;

function watch(protection: TerminalProtection, context: RouterHandlerContext) {
  const sent: ServerMessage[] = [];
  const view = protection.feedView(context, (frame) => sent.push(serverMessageSchema.parse(frame)));
  return { view, sent, types: () => sent.splice(0).map((frame) => frame.type === "agent.feed.status" ? frame.status
    : "occurrenceId" in frame ? `${frame.type} ${String(frame.occurrenceId)}` : frame.type) };
}

/** What the consumer does: it holds the rows and statuses, and hands each change to the subscription. */
function consumer(state: ReturnType<typeof world>, ...views: ReturnType<typeof watch>[]) {
  const hand = (message: Parameters<FeedView["deliver"]>[1]) => { for (const { view } of views) view.deliver(NODE, message); };
  state.roster.length = 0;
  const status = (message: typeof online | typeof offline) => {
    state.statuses.length = 0;
    state.statuses.push({ nodeId: NODE, message });
    // A lost feed clears the machine's agents and sends no agent.gone.
    if (message === offline) state.roster.length = 0;
    hand(message);
  };
  return {
    status,
    arrive: (occurrenceId: string, paneId: string) => {
      const message = { ...agent, occurrenceId, paneId, agentId: occurrenceId, sessionId: `s-${occurrenceId}` };
      state.roster.push({ nodeId: NODE, message });
      hand(message);
    },
    depart: (occurrenceId: string) => {
      const index = state.roster.findIndex((row) => row.message.occurrenceId === occurrenceId);
      const { agentId, sessionId, paneId } = state.roster[index]!.message as typeof agent;
      state.roster.splice(index, 1);
      hand({ type: "agent.gone", agentId, sessionId, paneId, occurrenceId, reason: "snapshot-absent" });
    },
  };
}

const elsewhere = (state: ReturnType<typeof world>) => {
  state.record.insertPending({ id: "two", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
  state.record.markOpen("two", { workspaceId: "w2", paneId: "p9", terminalId: "t9" });
};

void test("a sent row is taken back when its pane is recorded", async (context) => {
  const state = world(context);
  const lane = watch(state.protection, callers.lane);
  const operator = watch(state.protection, connection({ operatorAccess: TEST_OPERATOR_ACCESS }));
  const feed = consumer(state, lane, operator);
  feed.status(online);
  feed.arrive("o1", "p1");
  assert.deepEqual([lane.types(), operator.types()], [["feed-available", "agent.state o1"], ["feed-available", "agent.state o1"]]);
  state.open();
  await Promise.resolve();
  assert.deepEqual([lane.types(), operator.types()], [["agent.gone o1"], []]);
});

void test("a lost and regained feed leaves no old row behind a later record change", async (context) => {
  const state = world(context);
  state.open();
  const lane = watch(state.protection, callers.lane);
  const feed = consumer(state, lane);
  feed.status(online);
  feed.arrive("hidden-1", "p1");
  feed.arrive("plain-1", "p2");
  feed.arrive("ended-while-lost", "p3");
  feed.status(offline);
  feed.status(online);
  feed.arrive("hidden-2", "p1");
  feed.arrive("plain-2", "p2");
  lane.types();
  elsewhere(state);
  await Promise.resolve();
  assert.deepEqual(lane.types(), [], "a terminal opening sends no row and no status");
  state.record.markOpen("two", { workspaceId: "w2", paneId: "p3", terminalId: "t9" });
  await Promise.resolve();
  assert.deepEqual(lane.types(), [], "a row lost with its feed is never taken back");
  lane.view.deliver(NODE, { type: "agent.gone", agentId: "a", sessionId: null, paneId: "p3", occurrenceId: "ended-while-lost", reason: "snapshot-absent" });
  assert.deepEqual(lane.types(), [], "nor does a late departure name it once its pane is a terminal");
});

void test("a record that turns readable sends the current rows once, then the real status", async (context) => {
  const state = world(context, true);
  const lane = watch(state.protection, callers.lane);
  const feed = consumer(state, lane);
  feed.arrive("old", "p2");
  feed.status(online);
  feed.status(offline);
  feed.status(online);
  feed.arrive("new", "p2");
  assert.deepEqual(lane.types(), ["feed-unavailable", "feed-unavailable", "feed-unavailable"]);
  rmSync(state.file, { recursive: true });
  state.record.rows();
  await Promise.resolve();
  assert.deepEqual(lane.types(), ["agent.state new", "feed-available"]);
});

void test("an operator is told of a departure this connection never saw", (context) => {
  const state = world(context);
  const operator = watch(state.protection, connection({ operatorAccess: TEST_OPERATOR_ACCESS }));
  operator.view.deliver(NODE, { type: "agent.gone", agentId: "t1", sessionId: "s1", paneId: "p1", occurrenceId: "o1", reason: "pane-closed" });
  assert.deepEqual(operator.types(), ["agent.gone o1"]);
});

void test("an expired sign-in takes back no row that was sent to an operator", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  const access = connection({ operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: 2_000 } });
  const page = watch(state.protection, access);
  const feed = consumer(state, page);
  feed.status(online);
  feed.arrive("before", "p2");
  elsewhere(state);
  await Promise.resolve();
  feed.arrive("during", "p9");
  feed.arrive("earlier", "p1");
  state.open();
  await Promise.resolve();
  page.types();
  context.mock.timers.tick(1_001);
  for (const { message } of [...state.roster]) page.view.deliver(NODE, message as typeof agent);
  state.record.markOpen("two", { workspaceId: "w2", paneId: "p9", terminalId: "t10" });
  await Promise.resolve();
  // The public row in a pane that never became a terminal is the only one still sent.
  assert.deepEqual(page.types(), ["agent.state before"]);
  feed.depart("during");
  assert.deepEqual(page.types(), ["agent.gone during"]);
});

void test("a status that finds the record readable again follows the rows", async (context) => {
  const state = world(context, true);
  const lane = watch(state.protection, callers.lane);
  const feed = consumer(state, lane);
  feed.arrive("plain", "p2");
  feed.status(online);
  lane.types();
  rmSync(state.file, { recursive: true });
  feed.status(online);
  await Promise.resolve();
  assert.deepEqual(lane.types(), ["agent.state plain", "feed-available"]);
});

void test("a record row outlives its pane while the feed still holds an agent there", async (context) => {
  const state = world(context);
  state.open();
  state.roster.splice(0, state.roster.length, { nodeId: NODE, message: { ...agent } });
  const gone = { terminals: [], panes: [{ paneId: "p1", state: "gone" as const }] };
  assert.deepEqual(await state.list(gone), [["open", "t1"]]);
  state.roster.length = 0;
  for (const departed of state.departures) departed({ nodeId: NODE, message: { type: "agent.gone", paneId: "p1" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(state.record.rows(), []);
});

void test("a lease of an agent that cannot be found is kept back only on a machine with a terminal", (context) => {
  const { protection, open } = world(context);
  const lease = { nodeId: NODE, sessionId: "unknown" };
  assert.equal(protection.hidesLease(lease), false);
  open();
  assert.equal(protection.hidesLease(lease), true);
});

void test("saved sessions are listed for the operator only", (context) => {
  const { protection } = world(context);
  const list = { type: "agent.sessions.list", requestId: "r", nodeId: NODE, kind: "claude", workingDirectory: "/repo" } as ClientMessage;
  for (const [caller, who] of Object.entries(callers)) assert.deepEqual(protection.requestRefusal(list, who), signIn, caller);
  assert.equal(protection.requestRefusal(list, connection({ operatorAccess: TEST_OPERATOR_ACCESS })), undefined);
});

void test("a caller pane is checked on its authenticated machine", (context) => {
  const { protection, open } = world(context);
  open();
  const remote = request({ nodeId: "member-b", callerPaneId: pane.paneId });
  assert.deepEqual(protection.requestRefusal(remote, callers.lane), signIn);
  assert.equal(protection.requestRefusal(remote, { ...callers.lane, laneNodeId: "member-b" }), undefined);
});

void test("every identifier a client message can carry has a decision about panes", () => {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const { fields, variants } = node as { fields?: object; variants?: Record<string, object> };
    for (const group of [fields ?? {}, ...Object.values(variants ?? {})]) {
      for (const name of Object.keys(group)) {
        if (/(?:Id|Ids|Ref|Key|Token|Name|Pane)$|^(?:id|pane|parent|target|sender|agent|session|ref|value|name|node)$/u.test(name)) found.add(name);
      }
    }
    for (const child of Object.values(node)) walk(child);
  };
  for (const definition of Object.values(wireMessageTable)) if (definition.direction === "client-to-server") walk(definition);
  // Written out by hand: a new name fails here until someone says whether it can name a pane.
  const decisions: Readonly<Record<string, string>> = {
    paneId: "checked as the pane", pane: "checked as a pane ID or agent name", sessionId: "checked through the feed, or as an occurrence lease key",
    callerPaneId: "checked as a pane on the authenticated caller's machine",
    occurrenceId: "checked through the feed", agentId: "checked through the feed", parentAgentId: "checked against the roster",
    parentNodeId: "narrows the parent's machine", senderRef: "checked against the roster", value: "the sender reference's value",
    nodeId: "the machine of the other names", node: "the machine inside a reference", ref: "an agent sent beside its occurrenceId",
    session: "a kind of reference, no pane", name: "a new or configured name; a relayed parent name is checked in the relay",
    resumeSessionId: "starts a new pane from a closed conversation", requestId: "the request itself", resumeToken: "the caller's own connection",
    joinRequestId: "a machine join", confirmationToken: "a placement offer", startId: "a new start", startAttemptId: "a reservation, never a terminal",
    questionId: "a question of the agent the sessionId names", id: "an ask, an inbox entry, or a terminal that only the operator names", itemId: "a transcript item of the named session",
    reportId: "an inbox report", saveId: "a corpus save", storeId: "a corpus store", rootId: "a directory root",
    canonicalNodeId: "the corpus machine", memberIds: "rail group members, no pane action",
    cairnAgentId: "names a stored setting; the pane beside it is checked as the pane",
    newName: "a gateway endpoint's new name, no pane", paidKey: "a paid key's name in Settings, no pane",
    switchId: "a saved switch on the named machine, no pane",
    agent: "an agent to name for a pull request, or a message target: agent-message.ts leaves out hidden panes",
    parent: "a yes or no on a message: agent-message.ts refuses a parent in a hidden pane",
    agentName: "confirms the agent the agentId and paneId name", checkPane: "a yes or no, names no pane",
    operatorTerminalId: "a recorded terminal; terminal-view.ts checks the live operator itself",
    numberTakenName: "a yes or no on a new start, names no pane", sendIds: "the operator's own waiting sends, inside a key frame that names its session", askId: "an operator ask, names no pane", runId: "one click on an ask's Run; the sidecar makes the terminal ID", endedRunId: "an earlier click on the same ask",
  };
  assert.deepEqual([...found].sort(), Object.keys(decisions).sort());
});

const movedPane = { paneId: "p1", state: "gone" as const, movedTo: { paneId: "p7", workspaceId: "w7" } };
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
/** An agent's feed row, as the protection and a subscription both receive it; its ID is its terminal's, so it is in one pane only. */
const agentIn = (state: ReturnType<typeof world>, paneId: string, agentId: string) => {
  const message = { ...agent, occurrenceId: `o-${paneId}`, paneId, agentId, sessionId: `s-${paneId}` };
  const before = state.roster.findIndex((row) => row.message.agentId === agentId);
  if (before !== -1) state.roster.splice(before, 1);
  state.roster.push({ nodeId: NODE, message });
  for (const departure of state.departures) departure({ nodeId: NODE, message });
  return message;
};
/** A recorded terminal, no agent yet, and a lane watching a connected machine. */
const moving = (context: TestContext) => {
  const state = world(context);
  state.open();
  state.roster.length = 0;
  const lane = watch(state.protection, callers.lane);
  consumer(state, lane).status(online);
  lane.types();
  return { ...state, lane };
};

void test("a moved pane keeps its row under the new pane ID, and lanes are refused there", async (context) => {
  const state = world(context);
  state.open();
  state.roster.length = 0;
  assert.equal(state.protection.requestRefusal(request({ paneId: "p7" }), callers.lane), undefined);
  await state.list({ terminals: [], panes: [movedPane] });
  assert.deepEqual(state.record.rows()?.map((row) => [row.paneId, row.workspaceId, row.terminalId]), [["p7", "w7", "t1"]]);
  assert.deepEqual(state.protection.requestRefusal(request({ paneId: "p7" }), callers.lane), signIn);
  await state.list({ terminals: [], panes: [{ paneId: "p7", state: "gone" }] });
  assert.deepEqual(state.record.rows(), []);
});

void test("a list that moves the row while the feed still has the agent at the old pane shows lanes neither pane", async (context) => {
  const state = moving(context);
  state.lane.view.deliver(NODE, agentIn(state, "p1", "t1"));
  await state.list({ terminals: [], panes: [movedPane] });
  await settle();
  const refused = (paneId: string) => {
    assert.deepEqual(state.protection.requestRefusal(request({ paneId }), callers.lane), signIn, paneId);
    assert.equal(state.protection.paneOpenToOthers(NODE, paneId, "a write"), false, paneId);
  };
  refused("p1");
  state.lane.view.deliver(NODE, agentIn(state, "p7", "t1"));
  refused("p7");
  assert.deepEqual(state.lane.types(), []);
});

void test("a moved row goes once the agent the feed still had at the old pane departs", async (context) => {
  const state = moving(context);
  const message = agentIn(state, "p1", "t1");
  await state.list({ terminals: [], panes: [movedPane] });
  await state.list({ terminals: [], panes: [{ paneId: "p7", state: "gone" }] });
  assert.deepEqual(state.record.rows()?.map((row) => row.paneId), ["p7"]);
  state.roster.length = 0;
  for (const departure of state.departures) {
    departure({ nodeId: NODE, message: { type: "agent.gone", agentId: "t1", paneId: "p1", occurrenceId: message.occurrenceId } });
  }
  await settle();
  assert.deepEqual(state.record.rows(), []);
});

void test("the terminal's agent in a new pane is kept from lanes although the list fails", async (context) => {
  const state = moving(context);
  const message = agentIn(state, "p7", "t1");
  state.lane.view.deliver(NODE, message);
  await settle();
  assert.deepEqual([state.asked, state.record.rows()?.[0]?.paneId], [[NODE], "p1"]);
  assert.deepEqual(state.protection.requestRefusal(request({ paneId: "p7" }), callers.lane), signIn);
  assert.equal(state.protection.hidesPane(NODE, "p7"), true);
  state.roster.length = 0;
  state.lane.view.deliver(NODE, { type: "agent.gone", agentId: "t1", sessionId: message.sessionId, paneId: "p7",
    occurrenceId: message.occurrenceId, reason: "pane-closed" });
  assert.deepEqual(state.lane.types(), []);
  // A departed agent is no longer in the feed, so whoever asks then names it.
  assert.equal(state.protection.hidesPane(NODE, "p7", "t1"), true);
});

void test("a gone pane without movedTo keeps its row while the feed shows its terminal's agent", async (context) => {
  const state = moving(context);
  agentIn(state, "p7", "t1");
  await state.list({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] });
  assert.deepEqual(state.record.rows()?.map((row) => row.paneId), ["p1"]);
});

void test("another terminal's agent in an ordinary pane is shown, and asks for no list", async (context) => {
  const state = moving(context);
  state.answerWith({ terminals: [], panes: [{ paneId: "p1", state: "live" }] });
  state.lane.view.deliver(NODE, agentIn(state, "p2", "t2"));
  await settle();
  assert.deepEqual([state.lane.types(), state.asked], [["agent.state o-p2"], []]);
});

void test("a pending row on a machine that is not connected is asked again by the fence, not on a timer", async (context) => {
  const state = world(context);
  state.record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
  state.fence.refusal = "not-connected";
  await state.list(undefined, 10);
  assert.deepEqual(state.timers, []);
  state.fence.acknowledge!(NODE);
  await settle();
  assert.deepEqual(state.asked, [NODE, NODE]);
});

void test("a pending row is asked again on the interval until a list settles it", async (context) => {
  const state = world(context);
  state.record.insertPending({ id: "one", nodeId: NODE, folder: "/repo", label: "shell", openDeadline: 50 });
  await state.list(undefined, 10);
  assert.deepEqual(state.timers.map((each) => [each.delayMs, each.cancelled]), [[1_000, false]]);
  state.answerWith({ terminals: [], panes: [] }, 20);
  state.timers.at(-1)!.run();
  await settle();
  assert.deepEqual(state.record.rows()?.map((row) => row.state), ["pending"], "its open may still be running");
  state.answerWith({ terminals: [listed], panes: [] }, 20);
  state.timers.at(-1)!.run();
  await settle();
  assert.deepEqual([state.record.rows()?.map((row) => row.state), state.timers.length], [["open"], 2]);
});
