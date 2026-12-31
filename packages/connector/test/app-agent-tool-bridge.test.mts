import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { withSharedPowerShell } from "@cairn/host-service";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createToolTurn, runToolBridge, startToolBridge } from "../src/app-agent/tool-bridge.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const definition = APP_SURFACE_SCHEMAS.appDefinition.parse({
  appId: "test", name: "Test", definitionVersion: 1, kind: "claude", model: "model", effort: "low", systemPrompt: "",
  tools: [{ name: "pinned", description: "Pinned callback", inputSchema: {
    type: "object", allOf: [{ required: ["text"], properties: { text: { type: "string" } } }],
    unevaluatedProperties: false,
  } }],
  corpusGrants: [],
  limits: { maxToolCalls: 10, turnTimeoutMs: 100, questionTimeoutMs: 20, idleStopMs: 60,
    maxConcurrentTurns: 1, maxBodyBytes: 4096, maxContextNoteBytes: 4096 },
});
const binding = { conversationId: "conversation", workerGeneration: 1 };
const hit = { hits: [], searchMode: "keyword-only" as const };
const settings = { definition, questions: false };
const corpus = {
  search: () => Promise.resolve(hit),
  get: () => Promise.resolve({ path: "notes.md", h1: null, mtimeMs: 0, content: "", redactions: 0 }),
  list: () => Promise.resolve({ docs: [] }),
};
const turnSettings = { turnId: "turn", toolTimeoutMs: 40, questionTimeoutMs: 15 };
type Suspension = Parameters<Parameters<typeof createToolTurn>[0]["emit"]>[0];

function fixture() {
  let now = 0;
  const timers = new Map<() => void, number>();
  const events: Suspension[] = [];
  const emitted = new EventEmitter();
  const turn = createToolTurn({
    ...turnSettings, turnDeadlineAt: 75, emit: event => { events.push(event); emitted.emit("event", event); },
    clock: { now: () => now, at: (deadline, fire) => { timers.set(fire, deadline); return () => timers.delete(fire); } },
  });
  return {
    turn, events, nextEvent: async () => (await once(emitted, "event"))[0] as Suspension,
    step: (time: number, fireTimers = true) => {
      now = time;
      if (fireTimers) for (const [fire, deadline] of timers) if (deadline <= now) { timers.delete(fire); fire(); }
    },
  };
}

async function stdio(endpoint: Parameters<typeof runToolBridge>[0], config: typeof settings = settings) {
  const input = new PassThrough(), output = new PassThrough();
  const server = await runToolBridge(endpoint, config, new StdioServerTransport(input, output));
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioServerTransport(output, input));
  return { client, close: async () => { await client.close(); await server.close(); } };
}

void test("stdio exposes only enabled tools and rejects invalid arguments before dispatch", { timeout: CONNECTOR_TEST_HANG_CEILING_MS, skip: process.platform === "win32" }, async context => {
  const { turn, events, nextEvent } = fixture();
  const listening = await startToolBridge(binding, settings, () => turn, corpus);
  context.after(async () => { turn.stop(); await listening.close(); });
  const { client, close } = await stdio(listening.endpoint);
  context.after(close);
  assert.deepEqual((await client.listTools()).tools, definition.tools);
  for (const name of ["invented", "ask_user", "corpus_search", "pinned"]) {
    assert.equal((await client.callTool({ name, arguments: { text: 7 } })).isError, true);
  }
  const unexpected = nextEvent().then(() => false);
  const rejected = client.callTool({ name: "pinned", arguments: { text: "one", extra: true } }).then(result => result.isError);
  assert.equal(await Promise.race([rejected, unexpected]), true);
  assert.deepEqual(events, []);
  const emitted = nextEvent();
  const pending = client.callTool({ name: "pinned", arguments: { text: "one" } });
  const callback = await emitted;
  assert.ok(callback.type === "tool_call");
  assert.deepEqual(callback.args, { text: "one" });
  turn.submitToolResult(callback.callId, { ok: true, result: "done" });
  assert.deepEqual((await pending).content, [{ type: "text", text: '"done"' }]);

  const granted = { ...settings, questions: true, definition: { ...definition, corpusGrants: [{ sectionId: "notes", access: "read" as const }] } };
  const scopedTurn = fixture().turn;
  const scoped = await startToolBridge(binding, granted, () => scopedTurn, corpus);
  context.after(async () => { scopedTurn.stop(); await scoped.close(); });
  const second = await stdio(scoped.endpoint, granted);
  context.after(second.close);
  assert.deepEqual((await second.client.listTools()).tools.map(tool => tool.name),
    ["pinned", "ask_user", "corpus_search", "corpus_get", "corpus_list"]);
  for (const args of [{ query: "yes", regex: true }, { query: "😀".repeat(513) }, {}]) {
    assert.equal((await second.client.callTool({ name: "corpus_search", arguments: args })).isError, true);
  }
  const result = await second.client.callTool({ name: "corpus_search", arguments: { query: "😀".repeat(512) } });
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(hit) }]);
});

void test("private IPC refuses wrong credentials and either wrong worker identifier", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { turn } = fixture();
  const listening = await withSharedPowerShell(() => startToolBridge(binding, settings, () => turn, corpus));
  context.after(() => listening.close());
  const endpoint = listening.endpoint;
  if (process.platform !== "win32") {
    assert.equal((await stat(dirname(endpoint.tokenFile))).mode & 0o777, 0o700);
    assert.equal((await stat(endpoint.address)).mode & 0o777, 0o600);
    assert.equal((await stat(endpoint.tokenFile)).mode & 0o777, 0o600);
  }
  const badToken = join(dirname(endpoint.tokenFile), "wrong");
  await writeFile(badToken, "0".repeat(64), { mode: 0o600 });
  for (const patch of [{ conversationId: "other" }, { workerGeneration: 2 }, { tokenFile: badToken }]) {
    await assert.rejects(() => stdio({ ...endpoint, ...patch }));
  }
  const bridge = await stdio(endpoint);
  context.after(bridge.close);
  assert.deepEqual((await bridge.client.listTools()).tools, definition.tools);
  const open = turn.callback("pinned", {});
  const waiting = turn.callback("pinned", {});
  await bridge.close();
  assert.equal((await open).isError, true);
  assert.equal((await waiting).isError, true);
});

void test("queued suspensions use their emit time and cannot open at the turn deadline", async () => {
  const { turn, events, step } = fixture();
  const first = turn.callback("pinned", { text: "one" });
  const second = turn.question({ prompt: "Choose", mode: "single", options: [], allowFreeText: true });
  const third = turn.callback("pinned", { text: "three" });
  const skipped = turn.callback("pinned", { text: "four" });
  assert.equal(events.length, 1);
  const [callback] = events;
  assert.ok(callback?.type === "tool_call");
  assert.equal(callback.expiresAt, new Date(40).toISOString());
  step(30);
  turn.submitToolResult(callback.callId, { ok: true, result: 1 });
  await first;
  const question = events[1];
  assert.ok(question?.type === "question");
  assert.equal(question.expiresAt, new Date(45).toISOString());
  step(45);
  assert.equal((await second).isError, true);
  assert.deepEqual(turn.submitQuestionAnswer(question.questionId, { freeText: "late" }), { code: "question_closed" });
  const last = events[2];
  assert.ok(last?.type === "tool_call");
  assert.equal(last.expiresAt, new Date(75).toISOString());
  step(75, false);
  assert.deepEqual(turn.submitToolResult(last.callId, { ok: true, result: 3 }), { code: "tool_call_closed" });
  assert.equal((await third).isError, true);
  assert.equal((await skipped).isError, true);
  assert.equal(events.length, 3);
  const scoped = fixture();
  const relay = Promise.withResolvers<typeof hit>();
  const reading = scoped.turn.corpus(() => relay.promise);
  await Promise.resolve();
  scoped.step(75, false);
  relay.resolve(hit);
  assert.equal((await reading).isError, true);
});

void test("a tool call budget refuses the next call and resets every turn", async () => {
  for (const turnId of ["first", "second"]) {
    const turn = createToolTurn({ turnId, turnDeadlineAt: 100, toolTimeoutMs: 10, questionTimeoutMs: 10, maxToolCalls: 1,
      clock: { now: () => 0, at: () => () => undefined }, emit() {} });
    assert.notEqual((await turn.corpus(() => Promise.resolve(hit))).isError, true);
    assert.equal((await turn.corpus(() => assert.fail("tool executed beyond its limit"))).isError, true); turn.stop();
  }
});

void test("terminal results and stop preserve committed retry precedence", async () => {
  const { turn, events } = fixture();
  const question = turn.question({ prompt: "Choose", mode: "single", options: [{ id: "yes", label: "Yes" }], allowFreeText: false });
  const callback = turn.callback("pinned", {});
  const queued = turn.callback("pinned", {});
  const first = events[0];
  assert.ok(first?.type === "question");
  const answer = { selectedIds: ["yes"] };
  assert.deepEqual(turn.submitQuestionAnswer(first.questionId, answer), { accepted: true });
  await question;
  const second = events[1];
  assert.ok(second?.type === "tool_call");
  const result = { ok: true as const, result: { name: "done", count: 3 }, endTurn: true };
  assert.deepEqual(turn.submitToolResult(second.callId, result), { accepted: true, endedTurn: true });
  assert.deepEqual((await callback).content, [{ type: "text", text: JSON.stringify(result.result) }]);
  assert.equal((await queued).isError, true);
  assert.equal(events.length, 2);
  assert.deepEqual(turn.submitToolResult(second.callId, { ...result, result: { count: 3, name: "done" } }),
    { accepted: true, idempotent: true, endedTurn: true });
  assert.deepEqual(turn.submitToolResult(second.callId, { ...result, endTurn: false }), { code: "tool_result_conflict" });
  assert.deepEqual(turn.submitQuestionAnswer(first.questionId, answer), { accepted: true, idempotent: true });
  assert.deepEqual(turn.submitQuestionAnswer(first.questionId, { freeText: "no" }), { code: "idempotency_conflict" });

  const cancelled = fixture();
  const openAbort = new AbortController(), queuedAbort = new AbortController();
  const abandoned = cancelled.turn.callback("pinned", {}, openAbort.signal);
  const skipped = cancelled.turn.callback("pinned", {}, queuedAbort.signal);
  const next = cancelled.turn.callback("pinned", { text: "next" });
  queuedAbort.abort();
  openAbort.abort();
  await Promise.resolve();
  assert.deepEqual(cancelled.events.map(event => event.type === "tool_call" && event.args), [{}, { text: "next" }]);
  assert.equal((await abandoned).isError, true);
  assert.equal((await skipped).isError, true);
  cancelled.turn.stop();
  await next;

  const stopped = fixture();
  const open = stopped.turn.callback("pinned", {});
  const waiting = stopped.turn.callback("pinned", {});
  stopped.turn.stop();
  assert.equal((await open).isError, true);
  assert.equal((await waiting).isError, true);
  const emitted = stopped.events[0];
  assert.ok(emitted?.type === "tool_call");
  assert.deepEqual(stopped.turn.submitToolResult(emitted.callId, result), { code: "tool_call_closed" });
});
