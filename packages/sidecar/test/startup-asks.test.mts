import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { operatorAskRequestSchema, parseServerMessage, PROTOCOL_VERSION_MAX, type AskOperation, type ServerMessage } from "@cairn/contract";

import { FeedConsumer } from "../src/feed/consumer.ts";
import type { RawAgentSnapshot } from "../src/feed/types.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { StartupAsks } from "../src/router/startup-asks.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { agentList, CLAUDE_APPROVAL_SCREEN, paneClosed, rawAgent, RecordingQuestionObserver, ScriptedFeedSource, ScriptedPaneReader } from "./feed-question-harness.mts";
import { SteppedClock } from "./spawn-stages-harness.mts";

const orchestrator = rawAgent("orch", { role: "orchestrator" });
const stuck = (overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot => rawAgent("lane", {
  agent_session: undefined, agent_status: "blocked", role: "lane", parent_node: "parent", parent_name: "agent-orch",
  cairn_agent_id: "0f8b0b52-9a9e-4f0e-9d0a-0b5a4c6f7d11", cairn_agent_id_status: "bound", ...overrides,
});
/** A row with a session that reads as a question, as Claude's trust screen does. */
const asking = (overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot => stuck({
  agent_session: rawAgent("lane").agent_session, ...overrides,
});
const SECRET = "screen only marker violet heron";
const OPERATOR = { operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER } };
const TRUST_SCREEN = `${SECRET}\nDo you trust this folder?`;

async function world(context: TestContext, { screen = TRUST_SCREEN, feedScreen = CLAUDE_APPROVAL_SCREEN }: { screen?: string | Error; feedScreen?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "startup-asks-"));
  function connect() {
    const lanes = new ScriptedFeedSource("lanes");
    const parents = new ScriptedFeedSource("parent");
    // The feed reads a blocked pane itself; that read is what makes a row say "question".
    const reader = new ScriptedPaneReader();
    reader.screens.set("pane-lane", feedScreen);
    const feed = new FeedConsumer([lanes, parents], { heartbeatSilenceMs: 3_600_000,
      question: { observer: new RecordingQuestionObserver(), reader, paneReadLines: 80 } });
    lanes.open(1);
    parents.open(1);
    parents.emit(agentList([orchestrator]));
    return { lanes, feed };
  }
  let { lanes, feed } = connect();
  const clock = new SteppedClock();
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true);
  const errors: string[] = [];
  let reads = 0;
  let shown = screen;
  const start = (): StartupAsks => new StartupAsks({
    feed, asks, timer: clock.timer, onError: error => errors.push(error.message),
    readScreen: () => { reads += 1; return shown instanceof Error ? Promise.reject(shown) : Promise.resolve(shown); },
    owner: nodeId => `owner-${nodeId}`, crew: () => "build", directorNode: () => undefined, inFleet: () => true,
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
    directory, lanes: () => lanes, clock, asks, errors, request, detail, reads: () => reads,
    show: (next: string | Error) => { shown = next; },
    list: (agent: RawAgentSnapshot | undefined) => lanes.emit(agentList(agent === undefined ? [] : [agent])),
    restartSidecar: () => { watcher.close(); feed.close(); ({ lanes, feed } = connect()); watcher = start(); },
    removeMachine: (nodeId: string) => watcher.removeMachine(nodeId),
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

void test("an agent that is ready in time, or that Cairn did not start, raises no ask", async context => {
  for (const [name, agent] of [
    ["a session", rawAgent("lane", { cairn_agent_id: "0f8b0b52-9a9e-4f0e-9d0a-0b5a4c6f7d11", cairn_agent_id_status: "bound", agent_status: "working" })],
    ["ready without a session", stuck({ agent_status: "idle", interactive_ready: true })],
    ["no Cairn agent ID", stuck({ cairn_agent_id: undefined, cairn_agent_id_status: undefined })],
    ["a setup check", stuck({ name: `setup-check-${"0".repeat(20)}` })],
  ] as const) {
    const live = await world(context);
    live.list(stuck({ name: agent.name, cairn_agent_id: agent.cairn_agent_id, cairn_agent_id_status: agent.cairn_agent_id_status }));
    live.list(agent);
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
  assert.equal(live.reads(), 1);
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

void test("the ask is withdrawn once the agent is ready or proven gone, and a feed gap withdraws nothing", async context => {
  for (const [name, end] of [
    ["session", (live: Awaited<ReturnType<typeof world>>) => live.list(rawAgent("lane", { agent_status: "idle" }))],
    ["empty prompt", (live: Awaited<ReturnType<typeof world>>) => live.list(stuck({ agent_status: "idle", interactive_ready: true }))],
    ["left the list", (live: Awaited<ReturnType<typeof world>>) => live.list(undefined)],
    ["pane closed", (live: Awaited<ReturnType<typeof world>>) => {
      live.list(stuck());
      live.lanes().emit(paneClosed("pane-lane"));
    }],
    ["machine left", (live: Awaited<ReturnType<typeof world>>) => live.removeMachine("lanes")],
  ] as const) {
    const live = await world(context);
    live.list(stuck());
    await live.pass(120_000);
    const id = live.open()[0]!.id;
    live.lanes().close("feed lost");
    assert.equal(live.open().length, 1, `${name}: a gap`);
    live.lanes().open(2);
    end(live);
    assert.equal(live.open().length, 0, name);
    assert.equal((await live.detail(id)).status, "withdrawn", name);
  }
});

void test("an agent that comes back from a feed gap keeps its one ask", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!;
  live.lanes().close("feed lost");
  live.lanes().open(2);
  live.list(stuck());
  await live.pass(600_000);
  assert.deepEqual(live.open().map(ask => ask.id), [first.id]);
  assert.notEqual(live.open()[0]!.occurrenceId, first.occurrenceId);
});

void test("a feed gap before the ask does not restart its two minutes", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(60_000);
  live.lanes().close("feed lost");
  live.lanes().open(2);
  live.list(stuck());
  await live.pass(60_000);
  assert.equal(live.open().length, 1);
});

void test("a sidecar restart keeps the one ask and points it at the new occurrence", async context => {
  const live = await world(context);
  live.list(stuck());
  await live.pass(120_000);
  const first = live.open()[0]!;
  live.restartSidecar();
  live.list(stuck());
  await live.pass(600_000);
  const [kept, ...others] = live.open();
  assert.equal(others.length, 0);
  assert.equal(kept!.id, first.id);
  assert.notEqual(kept!.occurrenceId, first.occurrenceId);
});

void test("a new start in the same pane withdraws the ask and raises its own, also over a sidecar restart", async context => {
  for (const restart of [false, true]) {
    const live = await world(context);
    live.list(stuck());
    await live.pass(120_000);
    const first = live.open()[0]!;
    if (restart) live.restartSidecar();
    live.list(stuck({ cairn_agent_id: "7c1d2a90-5b44-4c2e-8f21-3e9d6a1b2c33" }));
    assert.equal((await live.detail(first.id)).status, "withdrawn");
    await live.pass(120_000);
    const [next, ...others] = live.open();
    assert.equal(others.length, 0);
    assert.notEqual(next!.id, first.id);
  }
});

void test("no client can answer, change, withdraw or take over a start-up ask", async context => {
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
  await live.request({ action: "get", id }, lane);
  assert.equal((await live.detail(id)).status, "open");
});
