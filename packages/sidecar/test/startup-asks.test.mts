import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { listedTuple, stampFeedEvent } from "@cairn/connector";
import { operatorAskRequestSchema, parseServerMessage, PROTOCOL_VERSION_MAX, type AskOperation, type ServerMessage } from "@cairn/contract";

import { FeedConsumer } from "../src/feed/consumer.ts";
import type { RawAgentSnapshot } from "../src/feed/types.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { isKnownStartupScreen, StartupAsks } from "../src/router/startup-asks.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { agentList, CLAUDE_APPROVAL_SCREEN, CLAUDE_EMPTY_PROMPT_SCREEN, CODEX_EMPTY_PROMPT_SCREEN, paneClosed, rawAgent, RecordingQuestionObserver, ScriptedFeedSource, ScriptedPaneReader } from "./feed-question-harness.mts";
import { SteppedClock } from "./spawn-stages-harness.mts";

const orchestrator = rawAgent("orch", { role: "orchestrator" });
const HERDR = "startup-asks";
const stuck = (overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot => rawAgent("lane", {
  agent_session: undefined, agent_status: "blocked", role: "lane", parent_node: "parent", parent_name: "agent-orch", ...overrides,
});
/** A row with a session that reads as a question, as Claude's trust screen does. */
const asking = (overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot => stuck({
  agent_session: rawAgent("lane").agent_session, ...overrides,
});
/** The row as the connector sends it for a start Cairn holds a record of, launched into this pane. */
const stamped = (agent: RawAgentSnapshot, started: boolean) => stampFeedEvent(agentList([agent]), { kind: "ok", records: started ? [{
  cairnAgentId: "0f8b0b52-9a9e-4f0e-9d0a-0b5a4c6f7d11", herdrSession: HERDR, agentKind: agent.agent === "codex" ? "codex" : "claude",
  tuple: listedTuple(agent) ?? { source: "herdr:claude", agent: "claude", kind: "id", value: "not-reported-yet" },
  launchPaneId: "pane-lane",
}] : [] }, HERDR).event;
const SECRET = "screen only marker violet heron";
const OPERATOR = { operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER } };
const TRUST_SCREEN = `${SECRET}\nDo you trust this folder?`;
const AUTO_SCREEN = `${SECRET}\nMake auto mode your default permission mode?\n❯ Yes, set auto mode as my default permission mode`;

type Failure = "load" | "director" | "post" | "withdraw" | "move";
type Setup = { screen?: string | Error; feedScreen?: string; failing?: Set<Failure> };

async function world(context: TestContext, { screen = TRUST_SCREEN, feedScreen = CLAUDE_APPROVAL_SCREEN, failing = new Set() }: Setup = {}) {
  const directory = await mkdtemp(join(tmpdir(), "startup-asks-"));
  function connect() {
    const lanes = new ScriptedFeedSource("lanes");
    const parents = new ScriptedFeedSource("parent");
    // The feed reads a blocked pane itself; that read is what makes a row say "question".
    const reader = new ScriptedPaneReader();
    reader.screens.set("pane-lane", feedScreen);
    const feed = new FeedConsumer([lanes, parents], { heartbeatSilenceMs: 3_600_000, isKnownStartupScreen,
      question: { observer: new RecordingQuestionObserver(), reader, paneReadLines: 80 } });
    lanes.open(1);
    parents.open(1);
    parents.emit(agentList([orchestrator]));
    return { lanes, parents, feed, reader };
  }
  let { lanes, parents, feed, reader } = connect();
  const notices: [string, string][] = [];
  const clock = new SteppedClock();
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true);
  const errors: string[] = [];
  /** Calls that fail until taken out again; `failing` fails a call once. */
  const down = new Set<Failure>();
  const fails = (call: Failure): void => { if (failing.delete(call) || down.has(call)) throw new Error("disk full"); };
  const writes: string[] = [];
  const store = { ...asks,
    rewordStartupAsk: (id: string, body: string) => { writes.push("reword"); asks.rewordStartupAsk(id, body); },
    openStartupAsks: () => { fails("load"); return asks.openStartupAsks(); },
    postStartupAsk: (post: Parameters<typeof asks.postStartupAsk>[0]) => { writes.push("post"); fails("post"); return asks.postStartupAsk(post); },
    withdrawStartupAsk: (id: string) => { writes.push("withdraw"); fails("withdraw"); asks.withdrawStartupAsk(id); },
    moveStartupAsk: (id: string, occurrenceId: string) => { writes.push("move"); fails("move"); asks.moveStartupAsk(id, occurrenceId); },
  };
  let reads = 0;
  const departed = new Set<string>();
  let shown: string | Error | Promise<string> = screen;
  const start = (): StartupAsks => new StartupAsks({
    feed, asks: store, timer: clock.timer,
    reports: { submitNotice: (target, text) => { notices.push([target.sessionId, text]); } }, onError: error => errors.push(error.message),
    readScreen: () => { reads += 1; return shown instanceof Error ? Promise.reject(shown) : Promise.resolve(shown); },
    owner: nodeId => `owner-${nodeId}`, crew: () => "build", directorNode: () => { fails("director"); return undefined; }, inFleet: nodeId => !departed.has(nodeId),
  });
  let watcher = start();
  context.after(() => { watcher.close(); asks.close(); feed.close(); return rm(directory, { recursive: true, force: true }); });
  async function request(operation: AskOperation, caller: object) {
    const sent: ServerMessage[] = [];
    await asks.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, ...caller, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    return parseServerMessage(JSON.parse(JSON.stringify(sent[0])));
  }
  const detail = async (id: string) => {
    const reply = await request({ action: "get", id }, OPERATOR);
    assert.ok(reply.type === "operator.ask.result" && reply.result.kind === "detail", JSON.stringify(reply));
    return reply.result.ask;
  };
  return {
    state: () => feed.getRoster().find(entry => entry.nodeId === "lanes")?.message.state,
    directory, down, writes, notices,
    briefLost: (brief: "started-not-delivered" | "delivery-unconfirmed" | undefined) => watcher.briefLost("lanes", feed.getRoster()
      .find(entry => entry.nodeId === "lanes")!.message.occurrenceId, brief), lanes: () => lanes, clock, asks, errors, request, detail, reads: () => reads,
    show: (next: string | Error | Promise<string>) => { shown = next; },
    list: (agent: RawAgentSnapshot | undefined, started = true) =>
      lanes.emit(agent === undefined ? agentList([]) : stamped(agent, started)),
    occurrence: () => feed.getRoster().find(entry => entry.nodeId === "lanes")?.message.occurrenceId,
    /** What a connector that dials again does to every row with no session. */
    dial: () => feed.evictSessionlessRecords("lanes"),
    /** The relay reads the raw record, which exists before the feed publishes a row for it. */
    lostUnpublished: (list: () => void) => {
      let id: string | undefined;
      const stop = feed.observeRawRecords("lanes", ({ occurrenceId }) => { id = occurrenceId; });
      list();
      stop();
      watcher.briefLost("lanes", id!, "started-not-delivered");
    },
    /** What the feed's own pane read finds, which words the row's state. */
    feedShows: (next: string) => { reader.screens.set("pane-lane", next); },
    /** The parent's machine dials again and has not listed yet, so the parent cannot be judged. */
    hideParent: () => { parents.close("feed lost"); parents.open(2); },
    restartSidecar: () => { watcher.close(); feed.close(); ({ lanes, parents, feed, reader } = connect()); watcher = start(); },
    removeMachine: (nodeId: string) => { departed.add(nodeId); watcher.removeMachine(nodeId); },
    /** A complete list from the other machine. */
    listParent: (agents: readonly RawAgentSnapshot[] = [orchestrator]) => parents.emit(agentList(agents)),
    /** Runs the clock, then lets the screen read settle. */
    async pass(milliseconds: number) {
      clock.advance(milliseconds);
      await new Promise(resolve => { setImmediate(resolve); });
    },
    open: () => asks.openStartupAsks(),
  };
}

void test("an agent still stuck after 120 seconds raises one ask that names the screen and quotes nothing", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(119_999);
  assert.equal(live.open().length, 0);
  await live.pass(1);
  live.list(stuck());
  await live.pass(600_000);
  const [ask, ...others] = live.open();
  assert.equal(others.length, 0);
  const shown = await live.detail(ask!.id);
  assert.equal(shown.title, "agent-lane on lanes needs you");
  assert.equal(shown.body, "Asking to trust its folder");
  assert.equal(shown.machine, "lanes");
  assert.equal(shown.crew, "build");
  assert.equal(shown.startup?.agentId, "terminal-lane");
  assert.ok(!JSON.stringify(shown).includes(SECRET));
});

void test("the auto default question raises an ask without quoting its screen", async context => {
  const screen = `${SECRET}\nMake auto mode your default permission mode?\n❯ Yes, set auto mode as my default permission mode`;
  const live = await world(context, { screen, feedScreen: screen });
  live.list(asking());
  await live.pass(0);
  await live.pass(120_000);
  const [ask, ...others] = live.open();
  assert.equal(others.length, 0);
  assert.ok(ask);
  const shown = await live.detail(ask.id);
  assert.equal(shown.body, "Asking about auto mode");
  assert.ok(!JSON.stringify(shown).includes(SECRET));
});

void test("an agent that is ready in time, or that Cairn did not start, raises no ask", async context => {
  for (const [name, agent, started] of [
    ["a session", rawAgent("lane", { agent_status: "working" }), true],
    ["ready without a session", stuck({ agent_status: "idle", interactive_ready: true }), true],
    ["no record of the start", stuck(), false],
    ["a setup check", stuck({ name: `setup-check-${"0".repeat(20)}` }), true],
  ] as const) {
    const live = await world(context);
    live.list(agent, started);
    await live.pass(600_000);
    assert.equal(live.open().length, 0, name);
  }
});

void test("the ask words a shell prompt, an unknown screen and a failed read", async context => {
  for (const [screen, words] of [
    ["mike@host:~$ ", "At a shell prompt"],
    ["zsh: command not found: claude", "Agent command not found"],
    ["Something new", "Not ready after 2 minutes"],
    [new Error("pane-read-unavailable"), "Screen not read"],
  ] as const) {
    const live = await world(context, { screen });
    live.list(stuck());
    await live.pass(120_000);
    assert.equal((await live.detail(live.open()[0]!.id)).body, words);
  }
});

void test("a trust screen on a row that reads as a question raises one ask, closed once it waits", async context => {
  const live = await world(context);
  live.list(asking());
  await live.pass(0);
  await live.pass(119_999);
  assert.equal(live.open().length, 0);
  await live.pass(1);
  live.list(asking());
  await live.pass(600_000);
  const [ask, ...others] = live.open();
  assert.equal(others.length, 0);
  assert.equal((await live.detail(ask!.id)).body, "Asking to trust its folder");
  live.list(asking({ agent_status: "working" }));
  assert.equal((await live.detail(ask!.id)).status, "withdrawn");
});

void test("an unknown row with a session raises one ask on the sign-in screen and none on another", async context => {
  for (const [screen, asks] of [["Welcome to Codex\n1. Sign in with ChatGPT\n2. Sign in with Device Code", 1], ["Something new", 0]] as const) {
    // The feed finds no question in this screen, so the blocked row reads as unknown.
    const live = await world(context, { screen, feedScreen: screen });
    live.list(asking({ agent: "codex", agent_status: "blocked" }));
    await live.pass(0);
    assert.equal(live.state(), "unknown");
    await live.pass(120_000);
    await live.pass(600_000);
    assert.equal(live.open().length, asks, screen);
    if (asks === 1) assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to sign in");
  }
});

void test("an ordinary question on a row never seen working raises none, after one read", async context => {
  const live = await world(context, { screen: "Which database should I use?\n\u276f 1. Postgres\n  2. SQLite" });
  live.list(asking());
  await live.pass(0);
  await live.pass(120_000);
  live.list(asking());
  await live.pass(600_000);
  live.list(asking());
  await live.pass(0);
  assert.equal(live.reads(), 1);
  assert.equal(live.open().length, 0);
});

void test("an idle ready Codex keeps its sign-in ask across a feed read that cannot identify the prompt", async context => {
  const signIn = "Welcome to Codex\n1. Sign in with ChatGPT\n2. Sign in with Device Code";
  const live = await world(context, { screen: signIn, feedScreen: signIn });
  const ready = asking({
    agent: "codex", agent_status: "idle", interactive_ready: true, state_change_seq: 1,
    agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "session-lane" },
  });
  live.list(ready);
  await live.pass(0);
  assert.equal(live.state(), "unknown");
  await live.pass(120_000);
  const [ask] = live.open();
  assert.ok(ask);
  assert.equal((await live.detail(ask.id)).body, "Asking to sign in");

  live.feedShows("A screen the feed does not recognize");
  live.show("A screen the feed does not recognize");
  live.list({ ...ready, state_change_seq: 2 });
  await live.pass(0);
  assert.equal(live.state(), "waiting");
  assert.deepEqual(live.open().map(entry => entry.id), [ask.id]);

  live.briefLost("started-not-delivered");
  live.list({ ...ready, state_change_seq: 2 });
  live.listParent();
  await live.pass(0);
  assert.deepEqual(live.open().map(entry => entry.id), [ask.id]);
  assert.deepEqual(live.notices, []);

  live.feedShows(CODEX_EMPTY_PROMPT_SCREEN);
  live.list({ ...ready, state_change_seq: 3 });
  await live.pass(0);
  assert.equal(live.state(), "waiting");
  assert.equal(live.open().length, 0);
});

void test("a row that worked before is never read, whatever its screen shows", async context => {
  const live = await world(context);
  live.list(asking({ agent_status: "working" }));
  live.list(asking());
  await live.pass(0);
  await live.pass(600_000);
  live.list(asking());
  await live.pass(0);
  assert.equal(live.reads(), 0);
  assert.equal(live.open().length, 0);
});

void test("a failed read of a question's screen waits for a later list, then raises on a match", async context => {
  const live = await world(context, { screen: new Error("pane-read-unavailable") });
  live.list(asking());
  await live.pass(0);
  await live.pass(120_000);
  // A changed row before the pause is over, which must not read the screen again.
  live.list(asking({ name: "agent-renamed" }));
  await live.pass(0);
  assert.equal(live.reads(), 1);
  assert.equal(live.open().length, 0);
  live.show(TRUST_SCREEN);
  await live.pass(30_000);
  assert.equal(live.reads(), 1);
  live.list(asking());
  await live.pass(0);
  assert.equal(live.open().length, 1);
});

void test("reads of a screen that keeps failing end after five", async context => {
  const live = await world(context, { screen: new Error("pane-read-unavailable") });
  live.list(asking());
  await live.pass(0);
  await live.pass(120_000);
  for (let list = 0; list < 8; list += 1) {
    await live.pass(600_000);
    live.list(asking());
    await live.pass(0);
  }
  assert.equal(live.reads(), 5);
  assert.equal(live.open().length, 0);
});

void test("an empty prompt on the screen raises no ask, even below a start-up screen's words", async context => {
  const rule = "─".repeat(40);
  const live = await world(context, { screen: `${TRUST_SCREEN}\n\n${rule}\n❯\u00a0\n${rule}\n` });
  live.list(stuck());
  await live.pass(600_000);
  assert.equal(live.reads(), 2);
  assert.equal(live.open().length, 0);
});

void test("no screen text reaches a stored file, a sent message or an error", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const sent = [await live.request({ action: "list", offset: 0 }, OPERATOR), await live.detail(live.open()[0]!.id), live.errors];
  assert.ok(!JSON.stringify(sent).includes(SECRET));
  const files = await readdir(live.directory, { recursive: true, withFileTypes: true });
  assert.ok(files.length > 0);
  for (const file of files.filter(entry => entry.isFile())) {
    assert.ok(!(await readFile(join(file.parentPath, file.name))).includes(SECRET), file.name);
  }
});

void test("the ask is withdrawn once the agent is ready or a complete list lacks it, and nothing else ends it", async context => {
  for (const [name, end] of [
    ["a session", (live: Awaited<ReturnType<typeof world>>) => live.list(rawAgent("lane"))],
    ["an empty prompt", (live: Awaited<ReturnType<typeof world>>) => live.list(stuck({ agent_status: "idle", interactive_ready: true }))],
    ["work without a session", (live: Awaited<ReturnType<typeof world>>) => live.list(stuck({ agent_status: "done" }))],
    ["left the terminal", (live: Awaited<ReturnType<typeof world>>) => live.list(undefined)],
    ["machine left", (live: Awaited<ReturnType<typeof world>>) => live.removeMachine("lanes")],
  ] as const) {
    const live = await world(context);
    live.list(stuck());
    await live.pass(120_000);
    const id = live.open()[0]!.id;
    live.lanes().close("feed lost");
    live.lanes().open(2);
    live.list(stuck());
    live.list(stuck(), false);
    live.lanes().emit(paneClosed("pane-lane"));
    assert.equal(live.open().length, 1, `${name}: a gap, a row without a record and a departure`);
    // Listed, but with no row for the roster: a status the feed cannot word.
    live.list(asking({ agent_status: "unknown" }));
    assert.equal(live.state(), undefined);
    assert.equal(live.open().length, 1, `${name}: listed without a row`);
    end(live);
    assert.equal(live.open().length, 0, name);
    assert.equal((await live.detail(id)).status, "withdrawn", name);
  }
});

void test("a new occurrence in the same terminal keeps the one ask and moves its link", async context => {
  for (const [name, again] of [
    ["a new dial", (live: Awaited<ReturnType<typeof world>>) => live.dial()],
    ["a feed gap", (live: Awaited<ReturnType<typeof world>>) => { live.lanes().close("feed lost"); live.lanes().open(2); }],
    ["a sidecar restart", (live: Awaited<ReturnType<typeof world>>) => live.restartSidecar()],
  ] as const) {
    const live = await world(context);
    live.list(stuck());
    await live.pass(120_000);
    const first = live.open()[0]!;
    again(live);
    live.list(stuck());
    await live.pass(600_000);
    assert.deepEqual(live.open().map(ask => ask.id), [first.id], name);
    assert.notEqual(live.open()[0]!.occurrenceId, first.occurrenceId, name);
    assert.equal(live.open()[0]!.occurrenceId, live.occurrence(), name);
  }
});

void test("a new occurrence before the ask starts its two minutes again", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(60_000);
  live.dial();
  live.list(stuck());
  await live.pass(119_999);
  assert.equal(live.open().length, 0);
  await live.pass(1);
  assert.equal(live.open().length, 1);
});

void test("a restart in place after work, stopped at the trust screen, raises an ask", async context => {
  const live = await world(context);
  live.list(rawAgent("lane"));
  const worked = live.occurrence();
  live.list(asking({ agent_session: { ...rawAgent("lane").agent_session!, value: "session-restarted" } }));
  assert.notEqual(live.occurrence(), worked);
  await live.pass(0);
  assert.equal(live.state(), "question");
  await live.pass(120_000);
  assert.equal(live.open().length, 1);
});

void test("a store that throws is reported and tried again", async context => {
  const failing = new Set<Failure>(["post"]);
  const live = await world(context, { failing });
  live.list(stuck());
  await live.pass(120_000);
  assert.deepEqual([live.open().length, live.errors], [0, ["Start-up ask not posted: disk full"]]);
  await live.pass(30_000);
  assert.equal(live.open().length, 1);
  failing.add("withdraw");
  live.list(undefined);
  assert.equal(live.open().length, 1);
  assert.equal(live.errors.at(-1), "Start-up ask not withdrawn: disk full");
  live.list(undefined);
  assert.equal(live.open().length, 0);
});

void test("a withdrawal that fails for a ready, unchanged agent is made at the next complete list", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  live.down.add("withdraw");
  live.list(rawAgent("lane"));
  assert.equal(live.open().length, 1);
  live.down.clear();
  live.list(rawAgent("lane"));
  assert.equal(live.open().length, 0);
});

void test("a move that fails is made at the next complete list", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!;
  live.down.add("move");
  live.dial();
  live.list(stuck());
  assert.equal(live.open()[0]!.occurrenceId, first.occurrenceId);
  live.down.clear();
  live.list(stuck());
  assert.deepEqual(live.open().map(ask => [ask.id, ask.occurrenceId]), [[first.id, live.occurrence()]]);
});

void test("a machine that left whose withdrawal fails is withdrawn at another machine's list", async context => {
  const failing = new Set<Failure>();
  const live = await world(context, { failing });
  live.list(stuck());
  await live.pass(120_000);
  failing.add("withdraw");
  live.removeMachine("lanes");
  assert.equal(live.open().length, 1);
  live.listParent();
  assert.equal(live.open().length, 0);
});

void test("asks that cannot be loaded do not stop the start, and no second ask is posted", async context => {
  const failing = new Set<Failure>();
  const live = await world(context, { failing });
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!;
  failing.add("load");
  live.restartSidecar();
  failing.add("load");
  live.list(stuck());
  await live.pass(600_000);
  // Loaded by the other machine's list, so this terminal's clock is still running.
  live.listParent();
  await live.pass(600_000);
  assert.deepEqual(live.errors, Array(2).fill("Start-up asks not loaded: disk full"));
  assert.deepEqual(live.open().map(ask => ask.id), [first.id]);
  live.list(stuck());
  await live.pass(600_000);
  assert.deepEqual(live.open().map(ask => [ask.id, ask.occurrenceId]), [[first.id, live.occurrence()]]);
  live.list(undefined);
  assert.equal((await live.detail(first.id)).status, "withdrawn");
});

void test("a director that cannot be read is reported, and the ask is posted later", async context => {
  const live = await world(context, { failing: new Set<Failure>(["director"]) });
  live.list(stuck({ parent_node: undefined, parent_name: undefined }));
  await live.pass(120_000);
  assert.deepEqual([live.open().length, live.errors], [0, ["Start-up ask not posted: disk full"]]);
  await live.pass(30_000);
  assert.equal(live.open().length, 1);
});

void test("a failed screen read is logged with its machine and cause", async context => {
  const live = await world(context, { screen: new Error("pane-read-unavailable") });
  live.list(stuck());
  await live.pass(120_000);
  // The early read and the read at the ask's time.
  assert.deepEqual(live.errors, Array(2).fill("Start-up screen not read on lanes: pane-read-unavailable"));
});

void test("no client can answer, change or take over a start-up ask, and only the operator can dismiss it", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const id = live.open()[0]!.id;
  const { updatedAt } = await live.detail(id);
  const lane = { laneNodeId: "lanes", laneAskOwner: "another", revoked: { aborted: false }, laneCredentialCurrent: () => true };
  for (const [operation, caller] of [
    [{ action: "answer", id, answer: "yes", updatedAt }, OPERATOR],
    [{ action: "retry", id }, OPERATOR],
    [{ action: "update", id, body: "changed" }, lane],
    [{ action: "withdraw", id }, lane],
  ] as const) {
    const reply = await live.request(operation, caller);
    assert.ok(reply.type === "error" && reply.message === "Answer in the agent's terminal", `${operation.action}: ${JSON.stringify(reply)}`);
  }
  const post = await live.request({ action: "post", id, crew: "build", title: "Mine now", body: "changed", options: [] }, lane);
  assert.ok(post.type === "error" && post.message === "Answer in the agent's terminal", JSON.stringify(post));
  const storedOwner = (): unknown => {
    const database = new DatabaseSync(join(live.directory, "asks.sqlite"), { readOnly: true });
    try { return database.prepare("SELECT json_extract(record, '$.owner') AS owner FROM asks WHERE id = ?").get(id)!.owner; }
    finally { database.close(); }
  };
  const owner = storedOwner();
  const read = await live.request({ action: "get", id }, lane);
  assert.equal(read.type, "operator.ask.result");
  assert.equal(storedOwner(), owner);
  assert.equal((await live.detail(id)).status, "open");
  const dismissed = await live.request({ action: "withdraw", id }, OPERATOR);
  assert.ok(dismissed.type === "operator.ask.result" && dismissed.result.kind === "detail"
    && dismissed.result.ask.status === "withdrawn", JSON.stringify(dismissed));
});

void test("an answer typed in the terminal closes the card while the feed stays silent", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const id = live.open()[0]!.id;
  live.show(CLAUDE_EMPTY_PROMPT_SCREEN);
  await live.pass(5_000);
  assert.equal(live.open().length, 0);
  assert.equal((await live.detail(id)).status, "withdrawn");
});

void test("a different question right after closes the card and posts a new one", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const id = live.open()[0]!.id;
  live.show(`${SECRET}\nMake auto mode your default permission mode?\n❯ Yes, set auto mode as my default permission mode`);
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  const posted = live.open()[0]!.id;
  assert.notEqual(posted, id);
  assert.equal((await live.detail(id)).status, "withdrawn");
  assert.equal((await live.detail(posted)).body, "Asking about auto mode");
});

void test("a screen that cannot be read does not close the card", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  assert.equal(live.open().length, 1);
  live.show(new Error("pane-read-unavailable"));
  await live.pass(15_000);
  assert.equal(live.open().length, 1);
  assert.ok(live.errors.includes("Start-up screen not read on lanes: pane-read-unavailable"));
});

void test("a known question after a close gets one card, never two", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  // The trust question goes away unrecognised: the card closes and the clock starts again.
  live.show("Something new");
  await live.pass(5_000);
  await live.pass(5_000);
  assert.equal(live.open().length, 0);
  live.show(AUTO_SCREEN);
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  const posted = live.open()[0]!.id;
  assert.notEqual(posted, first);
  const writesBefore = live.writes.length;
  // The restarted row's clock comes due too; it must not post a second card for the same question.
  await live.pass(120_000);
  assert.deepEqual(live.open().map(ask => ask.id), [posted]);
  assert.equal(live.writes.length, writesBefore);
});

void test("an unknown screen closes the card only on the second reading in a row", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const id = live.open()[0]!.id;
  // A blank screen was read and shows nothing: it does not count as the question being gone.
  live.show("");
  await live.pass(5_000);
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  const mcp = "Approve the MCP servers in this project?\n❯ 1. Approve\n  2. Continue without";
  live.show(mcp);
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  live.show(TRUST_SCREEN);
  await live.pass(5_000);
  live.show(new Error("pane-read-unavailable"));
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  live.show(mcp);
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  await live.pass(5_000);
  assert.equal(live.open().length, 0);
  assert.equal((await live.detail(id)).status, "withdrawn");
  await live.pass(119_999);
  assert.equal(live.open().length, 0);
  await live.pass(1);
  assert.equal(live.open().length, 1);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Not ready after 2 minutes");
});

void test("two readings without the dismissed question end the dismissal, also after a rebuild", async context => {
  const live = await world(context);
  live.list(stuck({ cwd: "/tmp/folder-one" }));
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  const dismissed = await live.request({ action: "withdraw", id: first }, OPERATOR);
  assert.ok(dismissed.type === "operator.ask.result" && dismissed.result.kind === "detail"
    && dismissed.result.ask.status === "withdrawn", JSON.stringify(dismissed));
  await live.pass(5_000);
  live.list(stuck({ cwd: "/tmp/folder-two" }));
  live.show("Something new");
  await live.pass(5_000);
  await live.pass(5_000);
  // The restarted clock replaces the row's first timer: nothing posts at that timer's due time.
  await live.pass(115_000);
  assert.equal(live.open().length, 0);
  await live.pass(10_000);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Not ready after 2 minutes");
  // The dismissal ended with its question and its mark is gone: after a rebuild the question posts again.
  live.restartSidecar();
  live.list(stuck({ cwd: "/tmp/folder-one" }));
  live.show(TRUST_SCREEN);
  await live.pass(120_000);
  assert.equal(live.open().length, 1);
  assert.notEqual(live.open()[0]!.id, first);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to trust its folder");
});

void test("a dismissed card stays dismissed only for the same folder after a rebuild", async context => {
  const live = await world(context);
  live.list(stuck({ cwd: "/tmp/folder-one" }));
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  const dismissed = await live.request({ action: "withdraw", id: first }, OPERATOR);
  assert.ok(dismissed.type === "operator.ask.result" && dismissed.result.kind === "detail"
    && dismissed.result.ask.status === "withdrawn", JSON.stringify(dismissed));
  live.restartSidecar();
  live.list(stuck({ cwd: "/tmp/folder-one" }));
  await live.pass(120_000);
  assert.equal(live.open().length, 0);
  live.list(stuck({ cwd: "/tmp/folder-two" }));
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  assert.notEqual(live.open()[0]!.id, first);
  const posted = live.open()[0]!.id;
  live.list(stuck({ cwd: "/tmp/folder-one" }));
  await live.pass(10_000);
  assert.equal(live.open().length, 1);
  assert.notEqual(live.open()[0]!.id, posted);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to trust its folder");
});

void test("dismissing a card loaded after a restart counts for its question only", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  live.restartSidecar();
  live.list(stuck());
  // Dismissed before the rebuilt watcher's first reading: it still knows the loaded card's question.
  const dismissed = await live.request({ action: "withdraw", id: first }, OPERATOR);
  assert.ok(dismissed.type === "operator.ask.result" && dismissed.result.kind === "detail"
    && dismissed.result.ask.status === "withdrawn", JSON.stringify(dismissed));
  await live.pass(5_000);
  assert.equal(live.open().length, 0);
  live.show(AUTO_SCREEN);
  await live.pass(5_000);
  assert.equal(live.open().length, 1);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking about auto mode");
});

void test("a dismissed screen-not-read card ends when a known question becomes readable", async context => {
  const live = await world(context, { screen: new Error("pane-read-unavailable") });
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  assert.equal((await live.detail(first)).body, "Screen not read");
  await live.request({ action: "withdraw", id: first }, OPERATOR);
  await live.pass(5_000);
  live.show("Something new");
  await live.pass(10_000);
  assert.equal(live.open().length, 0);
  live.show(TRUST_SCREEN);
  await live.pass(10_000);
  assert.equal(live.open().length, 1);
  const trustId = live.open()[0]!.id;
  assert.notEqual(trustId, first);
  assert.equal((await live.detail(trustId)).body, "Asking to trust its folder");
  live.show("Something new");
  await live.pass(5_000);
  await live.pass(5_000);
  assert.equal(live.open().length, 0);
  assert.equal((await live.detail(trustId)).status, "withdrawn");
  await live.pass(130_000);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Not ready after 2 minutes");
});

void test("after a restart an open card closes and a new one posts when the screen shows another question", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  live.restartSidecar();
  live.list(stuck());
  await live.pass(10_000);
  assert.deepEqual(live.open().map(ask => ask.id), [first]);
  live.show(AUTO_SCREEN);
  await live.pass(10_000);
  assert.equal(live.open().length, 1);
  const posted = live.open()[0]!.id;
  assert.notEqual(posted, first);
  assert.equal((await live.detail(first)).status, "withdrawn");
  assert.equal((await live.detail(posted)).body, "Asking about auto mode");
  await live.request({ action: "withdraw", id: first }, OPERATOR);
  assert.deepEqual(live.open().map(ask => ask.id), [posted]);
  assert.equal((await live.detail(posted)).body, "Asking about auto mode");
});

void test("a withdrawal that failed is made at the next list, though the agent asks a question by then", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  live.down.add("withdraw");
  live.list(rawAgent("lane"));
  live.down.clear();
  live.list(asking());
  await live.pass(0);
  assert.equal(live.state(), "question");
  assert.equal(live.open().length, 0);
});

void test("an absence proven while the asks cannot be read is remembered after its machine goes offline", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  live.down.add("load");
  live.restartSidecar();
  live.list(undefined);
  live.lanes().close("feed lost");
  live.down.clear();
  live.listParent();
  assert.equal(live.open().length, 0);
});

void test("a new stuck start after an end proven while unread withdraws the old ask and runs a new clock", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!.id;
  live.down.add("load");
  live.restartSidecar();
  live.list(undefined);
  live.list(stuck());
  live.down.clear();
  live.listParent();
  assert.equal(live.open().length, 0);
  await live.pass(120_000);
  assert.equal(live.open().length, 1);
  assert.notEqual(live.open()[0]!.id, first);
});

void test("a list in which nothing changed writes nothing", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  live.list(stuck());
  live.list(stuck());
  live.listParent();
  assert.deepEqual(live.writes, ["post"]);
});

void test("the ask says what the relay proved about the brief, told before or after the ask", async context => {
  for (const [name, brief, early, body] of [
    ["not delivered, before", "started-not-delivered", true, "Asking to trust its folder. Brief not delivered"],
    ["not delivered, after", "started-not-delivered", false, "Asking to trust its folder. Brief not delivered"],
    ["lost receipt, after", "delivery-unconfirmed", false, "Asking to trust its folder. Brief delivery unconfirmed"],
    ["unknown", undefined, false, "Asking to trust its folder"],
  ] as const) {
    const live = await world(context);
    live.list(stuck());
    if (early) live.briefLost(brief);
    await live.pass(120_000);
    if (!early && brief !== undefined) live.briefLost(brief);
    assert.equal((await live.detail(live.open()[0]!.id)).body, body, name);
    live.list(stuck());
    live.list(stuck());
    assert.deepEqual(live.writes, early || brief === undefined ? ["post"] : ["post", "reword"], name);
  }
});

void test("a brief proven undelivered to a ready agent is one notice to its parent, also after a retried withdrawal", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  await live.pass(120_000);
  live.down.add("withdraw");
  answer(live);
  live.down.clear();
  live.listParent();
  answer(live);
  await live.pass(0);
  assert.equal(live.open().length, 0);
  assert.deepEqual(live.notices, [[orchestrator.agent_session!.value, "Automated notice: lane agent-lane on lanes is ready and still needs its brief."]]);
});

void test("no notice for an agent that already works, or for a brief not proven undelivered", async context => {
  for (const [name, brief, status] of [["works", "started-not-delivered", "working"], ["unconfirmed", "delivery-unconfirmed", "idle"],
    ["unknown", undefined, "idle"]] as const) {
    const live = await world(context);
    live.list(stuck());
    if (brief !== undefined) live.briefLost(brief);
    await live.pass(120_000);
    live.show(CLAUDE_EMPTY_PROMPT_SCREEN);
    live.list(status === "working" ? rawAgent("lane", { role: "lane", parent_node: "parent", parent_name: "agent-orch" })
      : stuck({ agent_status: status, interactive_ready: true }));
    await live.pass(0);
    assert.equal(live.open().length, 0, name);
    assert.deepEqual(live.notices, [], name);
  }
});

void test("a screen that still writes letters delays the ask once, to 5 minutes", async context => {
  const live = await world(context, { screen: "Downloading the model" });
  live.list(stuck());
  await live.pass(90_000);
  live.show("Unpacking the model");
  await live.pass(30_000);
  assert.equal(live.open().length, 0);
  live.show("Installing the model");
  await live.pass(179_999);
  assert.equal(live.open().length, 0);
  await live.pass(1);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Not ready after 5 minutes");
});

void test("a spinner, a clock, a known screen or a failed early read does not delay the ask", async context => {
  for (const [name, early, late, body] of [
    ["a spinner and a clock", "\u280b Loading 12:01 40%", "\u2819 Loading 12:31 90%", "Not ready after 2 minutes"],
    ["a known screen", "Downloading", TRUST_SCREEN, "Asking to trust its folder"],
    ["a failed early read", new Error("pane-read-unavailable"), "Downloading", "Not ready after 2 minutes"],
    ["the same letters in another colour", "\u001b[31mDownloading\u001b[0m", "\u001b[1;32mDownloading", "Not ready after 2 minutes"],
  ] as const) {
    const live = await world(context, { screen: early });
    live.list(stuck());
    await live.pass(90_000);
    live.show(late);
    await live.pass(30_000);
    assert.equal((await live.detail(live.open()[0]!.id)).body, body, name);
  }
});

const answered = stuck({ agent_status: "idle", interactive_ready: true });
const NOTICE = [orchestrator.agent_session!.value, "Automated notice: lane agent-lane on lanes is ready and still needs its brief."];
const session = (value: string) => ({ ...rawAgent("lane").agent_session!, value });
/** The person answered the prompt: the screen is clear and the row reads ready. */
function answer(live: Awaited<ReturnType<typeof world>>): void {
  live.show(CLAUDE_EMPTY_PROMPT_SCREEN);
  live.list(answered);
}

void test("a brief lost on a prompt answered before any ask is one notice, whichever is reported first", async context => {
  for (const [name, early] of [["report, then ready", true], ["ready, then report", false]] as const) {
    const live = await world(context);
    live.list(stuck());
    if (early) live.briefLost("started-not-delivered");
    await live.pass(60_000);
    answer(live);
    if (!early) live.briefLost("started-not-delivered");
    answer(live);
    live.listParent();
    await live.pass(600_000);
    assert.equal(live.open().length, 0, name);
    assert.deepEqual(live.notices, [NOTICE], name);
  }
});

void test("a second start in the same terminal gets no words and no notice from the first", async context => {
  const live = await world(context);
  live.list(asking());
  await live.pass(0);
  live.briefLost("started-not-delivered");
  await live.pass(120_000);
  const id = live.open()[0]!.id;
  assert.equal((await live.detail(id)).body, "Asking to trust its folder. Brief not delivered");
  live.list(asking({ agent_session: session("session-second") }));
  await live.pass(0);
  assert.equal((await live.detail(id)).body, "Asking to trust its folder");
  answer(live);
  await live.pass(0);
  assert.deepEqual(live.notices, []);
});

void test("the same start after a feed reconnect keeps its words and its notice", async context => {
  // Accepted: a same-named start with no session, begun during a feed gap, would inherit them too.
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.dial();
  live.list(stuck());
  await live.pass(120_000);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to trust its folder. Brief not delivered");
  answer(live);
  await live.pass(0);
  assert.deepEqual(live.notices, [NOTICE]);
});

void test("a start the relay reports as delivered replaces what was kept for its terminal", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.dial();
  live.list(stuck());
  live.briefLost(undefined);
  await live.pass(120_000);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to trust its folder");
  answer(live);
  await live.pass(0);
  assert.deepEqual(live.notices, []);
});

void test("a parent that cannot be judged yet gets the notice once, from the list that finds it", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.hideParent();
  answer(live);
  await live.pass(0);
  assert.deepEqual(live.notices, []);
  live.listParent();
  live.listParent();
  await live.pass(0);
  assert.deepEqual(live.notices, [NOTICE]);
});

void test("a parent away for its restart gets the notice once, in its new session", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.listParent([]);
  answer(live);
  await live.pass(0);
  assert.deepEqual(live.notices, []);
  const restarted = rawAgent("orch", { role: "orchestrator", agent_session: session("session-restarted") });
  live.listParent([restarted]);
  await live.pass(0);
  live.listParent([restarted]);
  await live.pass(0);
  assert.deepEqual(live.notices, [["session-restarted", NOTICE[1]]]);
});

void test("a lane that never had a parent gets no notice", async context => {
  const live = await world(context);
  const orphan = { parent_node: undefined, parent_name: undefined };
  live.list(stuck(orphan));
  live.briefLost("started-not-delivered");
  live.show(CLAUDE_EMPTY_PROMPT_SCREEN);
  for (const list of [1, 2, 3]) {
    live.list({ ...answered, ...orphan });
    live.listParent();
    await live.pass(30_000);
    assert.deepEqual(live.notices, [], `list ${list}`);
  }
});

void test("a lane first seen ready because Herdr calls it done gets no notice", async context => {
  const live = await world(context, { feedScreen: CLAUDE_EMPTY_PROMPT_SCREEN });
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.show(CLAUDE_EMPTY_PROMPT_SCREEN);
  live.list(stuck({ agent_status: "done", agent_session: session("session-first") }));
  await live.pass(0);
  assert.equal(live.state(), "waiting");
  live.listParent();
  await live.pass(0);
  assert.deepEqual(live.notices, []);
});

// A Codex row: a Claude one is read again at this change, which publishes it.
void test("a turn that ends between two readings, which publishes no row, gives no notice", async context => {
  const live = await world(context, { feedScreen: CODEX_EMPTY_PROMPT_SCREEN });
  const prompted = stuck({ agent: "codex", agent_status: "idle", interactive_ready: true, agent_session: session("session-first") });
  live.list(stuck({ agent: "codex" }));
  live.briefLost("started-not-delivered");
  live.show(CODEX_EMPTY_PROMPT_SCREEN);
  live.hideParent();
  live.list(prompted);
  await live.pass(0);
  assert.equal(live.state(), "waiting");
  live.list({ ...prompted, agent_status: "done" });
  live.listParent();
  await live.pass(0);
  assert.deepEqual(live.notices, []);
});

void test("of two stored asks for one terminal, the newer is kept", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const older = live.open()[0]!;
  const newer = "1b7c9d10-2222-4333-8444-555566667777";
  live.asks.postStartupAsk({ id: newer, machine: "lanes", owner: "owner", crew: "build", title: "agent-lane on lanes needs you",
    body: "Screen not read", startup: { nodeId: older.nodeId, agentId: older.agentId, occurrenceId: older.occurrenceId } });
  live.restartSidecar();
  assert.deepEqual(live.open().map(ask => ask.id), [newer]);
});

void test("an outage of the store at 2 minutes does not push a moving screen past 5 minutes", async context => {
  const live = await world(context, { screen: "Downloading the model" });
  live.down.add("load");
  live.restartSidecar();
  live.list(stuck());
  await live.pass(90_000);
  live.show("Unpacking the model");
  await live.pass(30_000);
  live.down.clear();
  live.listParent();
  await live.pass(30_000);
  assert.equal(live.open().length, 0);
  await live.pass(149_999);
  assert.equal(live.open().length, 0);
  await live.pass(1);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Not ready after 5 minutes");
});

void test("a report that arrives before the feed publishes its start is kept for it", async context => {
  const live = await world(context);
  live.lostUnpublished(() => live.list(asking({ agent_status: "unknown" })));
  assert.equal(live.state(), undefined);
  live.list(asking());
  await live.pass(0);
  await live.pass(120_000);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to trust its folder. Brief not delivered");
});

void test("a gate on the screen of a ready row holds the notice until it is answered", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.list(answered);
  await live.pass(0);
  assert.deepEqual(live.notices, []);
  await live.pass(30_000);
  answer(live);
  await live.pass(0);
  assert.deepEqual(live.notices, [NOTICE]);
});

void test("a lane that closed while its parent could not be judged gives no notice", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  live.hideParent();
  answer(live);
  await live.pass(0);
  live.lanes().emit(paneClosed("pane-lane"));
  live.listParent();
  await live.pass(0);
  assert.deepEqual(live.notices, []);
});

void test("a session that appears during a feed gap keeps the words and the notice", async context => {
  const live = await world(context, { feedScreen: TRUST_SCREEN });
  const gap = (): void => { live.lanes().close("feed lost"); live.lanes().open(2); };
  live.list(stuck());
  live.briefLost("started-not-delivered");
  gap();
  live.list(asking());
  await live.pass(0);
  await live.pass(120_000);
  assert.equal((await live.detail(live.open()[0]!.id)).body, "Asking to trust its folder. Brief not delivered");
  gap();
  live.show(CLAUDE_EMPTY_PROMPT_SCREEN);
  live.feedShows(CLAUDE_EMPTY_PROMPT_SCREEN);
  live.list(asking({ agent_status: "idle", interactive_ready: true }));
  await live.pass(0);
  // The row reads ready once the feed's read is back, and the next list sends.
  live.listParent();
  await live.pass(0);
  assert.deepEqual(live.notices, [NOTICE]);
});

void test("a lane that starts to work while its screen is read gets no notice", async context => {
  const live = await world(context);
  live.list(stuck());
  live.briefLost("started-not-delivered");
  const screen = Promise.withResolvers<string>();
  live.show(screen.promise);
  live.list(answered);
  live.list(rawAgent("lane", { agent_status: "working", role: "lane", parent_node: "parent", parent_name: "agent-orch" }));
  screen.resolve(CLAUDE_EMPTY_PROMPT_SCREEN);
  await live.pass(0);
  assert.deepEqual(live.notices, []);
});

void test("a screen is read only for an owed notice, and at most once in 30 seconds", async context => {
  const live = await world(context);
  live.list(stuck());
  live.list(answered);
  live.listParent();
  await live.pass(0);
  assert.equal(live.reads(), 0);
  live.briefLost("started-not-delivered");
  for (let list = 0; list < 3; list += 1) {
    live.list(answered);
    await live.pass(0);
  }
  await live.pass(29_999);
  live.listParent();
  await live.pass(0);
  assert.equal(live.reads(), 1);
  await live.pass(1);
  live.listParent();
  await live.pass(0);
  assert.equal(live.reads(), 2);
});

void test("a Codex lane the feed saw at its prompt is announced without a screen read", async context => {
  const live = await world(context, { feedScreen: CODEX_EMPTY_PROMPT_SCREEN });
  const codex = stuck({ agent: "codex", agent_status: "idle", interactive_ready: true });
  live.list(stuck({ agent: "codex" }));
  live.briefLost("started-not-delivered");
  live.list(codex);
  await live.pass(0);
  live.list(codex);
  await live.pass(0);
  assert.equal(live.reads(), 0);
  assert.deepEqual(live.notices, [NOTICE]);
});
