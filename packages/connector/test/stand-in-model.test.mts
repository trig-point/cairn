#!/usr/bin/env node
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { parseFakeModelArgs } from "../src/stand-in-model/bin.ts";
import { fetchWithTimeout, startFakeModelServer } from "../src/stand-in-model/server.ts";

const STATUS = "engine: bm25\ndocs: 4\n";
const TOKEN = "test-random-token";
const PASS_WORD = "CAIRN_PASS_9f2a";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function post(url: string, path: string, body: unknown, headers: Record<string, string> = auth) {
  const response = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, text: await response.text() };
}

const responsesCallBody = (call: Record<string, unknown>) => ({
  model: "stand-in",
  input: [{ role: "user", content: "go" }, { type: "function_call", call_id: "c1", ...call, arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: STATUS }],
  tools: [{ type: "namespace", name: "mcp__cairn_corpus", tools: [{ type: "function", name: "index_status" }] }],
});
const claudeCallBody = (name: string, content: string, tools: unknown[]) => ({
  model: "claude",
  messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content }] },
  ],
  tools,
});

void test("missing or wrong token gets 401 while health stays open and control paths 404", async context => {
  const server = await startFakeModelServer({ token: TOKEN, passWord: PASS_WORD, kind: "codex" });
  context.after(() => server.stop());
  assert.equal((await fetch(`${server.url}/health`)).status, 200);
  assert.equal((await fetch(`${server.url}/__aimock/health`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${server.url}/v1/_requests`, { headers: auth })).status, 404);
  const body = { model: "stand-in", input: [{ role: "user", content: "hi" }], tools: [] };
  assert.equal((await post(server.url, "/v1/responses", body, { "content-type": "application/json" })).status, 401);
  assert.equal((await post(server.url, "/v1/responses", body, { authorization: "Bearer wrong", "content-type": "application/json" })).status, 401);
});

void test("Claude ToolSearch and Codex Responses call index_status and pass only on the newest question's status lines", async context => {
  const server = await startFakeModelServer({ token: TOKEN, passWord: PASS_WORD, kind: "codex" });
  context.after(() => server.stop());

  const side = await post(server.url, "/v1/messages", { model: "claude", messages: [{ role: "user", content: "title" }], tools: [] });
  assert.equal(side.status, 200);
  assert.equal((JSON.parse(side.text) as { content: { text: string }[] }).content[0]?.text, "READY");
  assert.equal(server.toolPassed(), false);

  const load = await post(server.url, "/v1/messages", { model: "claude", messages: [{ role: "user", content: "go" }], tools: [{ name: "ToolSearch" }] });
  assert.equal((JSON.parse(load.text) as { content: { name: string }[] }).content[0]?.name, "ToolSearch");

  const claudeCall = await post(server.url, "/v1/messages", {
    model: "claude",
    messages: [{ role: "user", content: "go" }],
    tools: [{ name: "mcp__cairn-corpus__index_status" }],
  });
  assert.equal((JSON.parse(claudeCall.text) as { content: { name: string }[] }).content[0]?.name, "mcp__cairn-corpus__index_status");

  const missingTool = await post(server.url, "/v1/messages", { model: "claude", messages: [{ role: "user", content: "go" }], tools: [{ name: "Bash" }] });
  assert.equal((JSON.parse(missingTool.text) as { content: { text: string }[] }).content[0]?.text, "The tool is not offered.");

  const spoof = await post(server.url, "/v1/messages", claudeCallBody("Bash", STATUS, [{ name: "Bash" }, { name: "mcp__cairn-corpus__index_status" }]));
  assert.equal((JSON.parse(spoof.text) as { content: { type: string }[] }).content[0]?.type, "tool_use");
  assert.equal(server.toolPassed(), false);

  for (const call of [{ namespace: "mcp__other", name: "index_status" }, { name: "index_status" }]) {
    const spoofCall = await post(server.url, "/v1/responses", responsesCallBody(call));
    assert.doesNotMatch(spoofCall.text, new RegExp(PASS_WORD, "u"));
    assert.equal(server.toolPassed(), false);
  }

  const partial = await post(server.url, "/v1/messages", claudeCallBody("mcp__cairn-corpus__index_status", "engine: bm25\n", [{ name: "mcp__cairn-corpus__index_status" }]));
  assert.equal((JSON.parse(partial.text) as { content: { text: string }[] }).content[0]?.text, "The tool did not answer.");
  assert.equal(server.toolPassed(), false);

  const stale = await post(server.url, "/v1/messages", {
    model: "claude",
    messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__cairn-corpus__index_status", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: STATUS }] },
      { role: "user", content: "second" },
    ],
    tools: [{ name: "mcp__cairn-corpus__index_status" }],
  });
  assert.doesNotMatch(stale.text, new RegExp(PASS_WORD, "u"));
  assert.equal(server.toolPassed(), false);

  const codexPass = await post(server.url, "/v1/responses", responsesCallBody({ namespace: "mcp__cairn_corpus", name: "index_status" }));
  assert.match(codexPass.text, new RegExp(PASS_WORD, "u"));
  assert.equal(server.toolPassed(), true);
});

void test("hanging upstream request aborts on a stepped clock and taken port rejects cleanly", async context => {
  const blocker = createServer(() => { /* intentionally never responds */ });
  await new Promise<void>(resolve => { blocker.listen(0, "127.0.0.1", resolve); });
  context.after(() => new Promise<void>(resolve => { blocker.close(() => { resolve(); }); }));
  const port = (blocker.address() as { port: number }).port;
  await assert.rejects(() => startFakeModelServer({ token: TOKEN, passWord: PASS_WORD, kind: "codex", port }), /EADDRINUSE/u);

  let fire: (() => void) | undefined;
  const clock = { setTimeout: (callback: () => void) => { fire = callback; return 1; }, clearTimeout: () => { /* fake */ } };
  const pending = fetchWithTimeout(`http://127.0.0.1:${port}/hang`, {}, 1_000, clock);
  assert.ok(fire !== undefined);
  fire();
  await assert.rejects(pending, { name: "AbortError" });
});

void test("missing, unknown, or deferred kind, missing token, and equals flags fail without leaking values", () => {
  assert.throws(() => parseFakeModelArgs(["--token", TOKEN], {}), /--kind/u);
  assert.throws(() => parseFakeModelArgs(["--kind", "other", "--token", TOKEN], {}), /--kind/u);
  assert.throws(() => parseFakeModelArgs(["--kind", "gemini", "--token", TOKEN], {}), /not included yet/u);
  assert.throws(() => parseFakeModelArgs(["--kind", "muse", "--token", TOKEN], {}), /not included yet/u);
  assert.throws(() => parseFakeModelArgs(["--kind", "claude"], {}), /--token/u);
  assert.throws(() => parseFakeModelArgs(["--token=topsecret", "--kind", "claude"], {}), error => error instanceof Error && error.message === "Invalid argument: --token");
  assert.equal(parseFakeModelArgs(["--kind", "codex", "--token", TOKEN], {}).kind, "codex");
});
