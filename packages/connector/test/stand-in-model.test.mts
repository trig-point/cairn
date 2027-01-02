#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFakeModelArgs } from "../src/stand-in-model/bin.ts";
import { startFakeModelServer } from "../src/stand-in-model/server.ts";

const STATUS = "engine: bm25\ndocs: 4\n";
const TOKEN = "test-random-token";
const PASS_WORD = "CAIRN_PASS_9f2a";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function post(url: string, path: string, body: unknown, headers: Record<string, string> = auth) {
  const response = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, text: await response.text() };
}

const geminiCallBody = (args: unknown, role = "model") => ({
  contents: [
    { role: "user", parts: [{ text: "go" }] },
    { role: "model", parts: [{ functionCall: { id: "g1", name: "call_mcp_tool", args } }] },
    { role, parts: [{ functionResponse: { id: "g1", name: "call_mcp_tool", response: { output: STATUS } } }] },
  ],
  tools: [{ functionDeclarations: [{ name: "call_mcp_tool" }] }],
});
const responsesCallBody = (call: Record<string, unknown>, model = "stand-in") => ({
  model,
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

function parseSseData(text: string): Record<string, unknown>[] {
  return text.split(/\n\n/u).flatMap(frame => {
    const line = frame.split("\n").find(part => part.startsWith("data: "));
    return line === undefined ? [] : [JSON.parse(line.slice(6)) as Record<string, unknown>];
  });
}

void test("missing or wrong token gets 401 while health stays open", async context => {
  const server = await startFakeModelServer({ token: TOKEN, passWord: PASS_WORD, kind: "codex" });
  context.after(() => server.stop());
  assert.equal((await fetch(`${server.url}/health`)).status, 200);
  const body = { model: "stand-in", input: [{ role: "user", content: "hi" }], tools: [] };
  assert.equal((await post(server.url, "/v1/responses", body, { "content-type": "application/json" })).status, 401);
  assert.equal((await post(server.url, "/v1/responses", body, { authorization: "Bearer wrong", "content-type": "application/json" })).status, 401);
  assert.equal((await fetch(`${server.url}/muse-code/models`, { headers: { authorization: "Bearer wrong" } })).status, 401);
});

void test("Claude ToolSearch, Codex and Muse Responses, and Gemini call index_status and pass only on both status lines", async context => {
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

  const otherServer = await post(server.url, "/v1/responses", responsesCallBody({ namespace: "mcp__other", name: "index_status" }));
  assert.doesNotMatch(otherServer.text, new RegExp(PASS_WORD, "u"));
  assert.equal(server.toolPassed(), false);

  const bareIndex = await post(server.url, "/v1/responses", responsesCallBody({ name: "index_status" }));
  assert.doesNotMatch(bareIndex.text, new RegExp(PASS_WORD, "u"));
  assert.equal(server.toolPassed(), false);

  const otherAgy = await post(server.url, "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    geminiCallBody({ ServerName: "other", ToolName: "index_status", Arguments: {} }), { "x-goog-api-key": TOKEN, "content-type": "application/json" });
  assert.doesNotMatch(otherAgy.text, new RegExp(PASS_WORD, "u"));
  assert.equal(server.toolPassed(), false);

  const partial = await post(server.url, "/v1/messages", claudeCallBody("mcp__cairn-corpus__index_status", "engine: bm25\n", [{ name: "mcp__cairn-corpus__index_status" }]));
  assert.equal((JSON.parse(partial.text) as { content: { text: string }[] }).content[0]?.text, "The tool did not answer.");
  assert.equal(server.toolPassed(), false);

  const museServer = await startFakeModelServer({ token: TOKEN, passWord: PASS_WORD, kind: "muse" });
  context.after(() => museServer.stop());
  const museCall = await post(museServer.url, "/v1/responses", {
    model: "muse-spark-1.1",
    stream: true,
    input: [{ role: "user", content: "go" }],
    tools: [{ type: "namespace", name: "mcp__cairn_corpus", tools: [{ type: "function", name: "index_status" }] }],
  });
  const museEvents = parseSseData(museCall.text);
  assert.deepEqual(museEvents.map(event => event.sequence_number), museEvents.map((_event, index) => index));
  const added = museEvents.find(event => event.type === "response.output_item.done") as { item: { name: string } };
  assert.equal(added.item.name, "mcp__cairn_corpus.index_status");

  const musePass = await post(museServer.url, "/v1/responses", responsesCallBody({ name: "mcp__cairn_corpus.index_status" }, "muse-spark-1.1"));
  assert.match(musePass.text, new RegExp(PASS_WORD, "u"));
  assert.equal(museServer.toolPassed(), true);

  assert.equal((await fetch(`${museServer.url}/muse-code/models`, { headers: auth })).status, 200);
  assert.equal((await fetch(`${museServer.url}/muse-code/config?channel=public`, { headers: auth })).status, 404);

  const geminiCall = await post(server.url, "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", {
    contents: [{ role: "user", parts: [{ text: "go" }] }],
    tools: [{ functionDeclarations: [{ name: "call_mcp_tool" }] }],
  }, { "x-goog-api-key": TOKEN, "content-type": "application/json" });
  assert.match(geminiCall.text, /"name":"call_mcp_tool"/u);
  assert.match(geminiCall.text, /"finishReason":"STOP"/u);

  const geminiPass = await post(server.url, "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    geminiCallBody({ ServerName: "cairn-corpus", ToolName: "index_status", Arguments: {} }, "model"), { "x-goog-api-key": TOKEN, "content-type": "application/json" });
  assert.match(geminiPass.text, new RegExp(PASS_WORD, "u"));
});

void test("missing or unknown kind and missing token fail argument parsing", () => {
  assert.throws(() => parseFakeModelArgs(["--token", TOKEN], {}), /--kind/u);
  assert.throws(() => parseFakeModelArgs(["--kind", "other", "--token", TOKEN], {}), /--kind/u);
  assert.throws(() => parseFakeModelArgs(["--kind", "claude"], {}), /--token/u);
  assert.equal(parseFakeModelArgs(["--kind", "muse", "--token", TOKEN], {}).kind, "muse");
});
