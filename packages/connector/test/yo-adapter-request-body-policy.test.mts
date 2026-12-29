#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { glmReviewModelId } from "@cairn/contract/review-panel";
import { normalizeModelListing, REVIEW_MODEL_IDS, validateCompletionBody } from "../src/yo-adapter/request-body-policy.ts";

interface CapturedFile {
  readonly bodies?: readonly ({ readonly model: string; readonly body: string } | string)[];
  readonly body?: string;
}

/** Serialized request bodies built by the clients themselves; each fixture file names its source. */
function capturedFile(file: string): CapturedFile {
  return JSON.parse(readFileSync(new URL(`./fixtures/yo-adapter/${file}`, import.meta.url), "utf8")) as CapturedFile;
}

function capturedBodies(file: string): string[] {
  const captured = capturedFile(file);
  return captured.body === undefined ? (captured.bodies ?? []).map((entry) => (typeof entry === "string" ? entry : entry.body)) : [captured.body];
}

const BASE_BODY = { model: "glm-5.3", messages: [{ role: "user", content: "hello" }] };
const WELL_FORMED_CALL = { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } };
const WELL_FORMED_TOOL = { type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object" } } };
const assistantWith = (fields: Record<string, unknown>): unknown => ({ ...BASE_BODY, messages: [{ role: "assistant", content: null, ...fields }] });
const overCap = "x".repeat(1_048_577);

void test("captured client shapes pass for an active model, and retired model pins are refused", () => {
  const registry = capturedBodies("registry-bodies.json");
  const toolRounds = [...capturedBodies("pr-tool-round-reasoning.json"), ...capturedBodies("pr-tool-round-message-reasoning.json")];
  const approach = capturedBodies("approach-grok-bodies.json");
  const labelled = (capturedFile("registry-bodies.json").bodies ?? []) as { model: string; body: string }[];
  assert.deepEqual(labelled.map((entry) => entry.model), labelled.map((entry) => (JSON.parse(entry.body) as { model: string }).model));
  assert.equal(approach.length, 2);
  assert.match(toolRounds[0] ?? "", /"reasoning_content":"[^"]+"[^]*"role":"tool"/);
  assert.match(toolRounds[1] ?? "", /"reasoning":"[^"]+"[^]*"role":"tool"/);
  for (const raw of [...registry, ...toolRounds, ...approach]) {
    const body = JSON.parse(raw) as { model: string };
    const retired = body.model === "grok-4.7" || body.model === "kimi-k3";
    if (retired) assert.equal(validateCompletionBody(body), undefined);
    const modelField = `"model":"${body.model}"`;
    assert.ok(raw.startsWith(`{${modelField},`));
    const expected = retired ? raw.replace(modelField, '"model":"qwen3.8-2.4t-a95b"') : raw;
    assert.equal(validateCompletionBody(JSON.parse(expected))?.payload, expected);
  }
});

void test("the payload is rebuilt compactly from the validated fields and the documented bounds are admitted", () => {
  const spaced = JSON.parse('{ "model" : "glm-5.3", "messages" : [ { "role" : "user", "content" : "hello" } ] }') as unknown;
  assert.equal(validateCompletionBody(spaced)?.payload, '{"model":"glm-5.3","messages":[{"role":"user","content":"hello"}]}');
  const admitted: unknown[] = [
    { ...BASE_BODY, max_tokens: 131_072, temperature: 2, top_p: 1, prompt_cache_key: "k".repeat(256) },
    { ...BASE_BODY, max_completion_tokens: 1, temperature: 0, top_p: 0 },
    { ...BASE_BODY, tools: [WELL_FORMED_TOOL], tool_choice: "required", usage: { include: true } },
    assistantWith({ tool_calls: [{ id: "call_2", function: { name: "read_file", arguments: "{}" } }] }),
  ];
  for (const body of admitted) {
    assert.ok(validateCompletionBody(body), JSON.stringify(body).slice(0, 90));
  }
});

void test("a body outside the policy is refused", () => {
  const refused: Record<string, unknown> = {
    "not an object": [BASE_BODY],
    "unknown field": { ...BASE_BODY, user: "someone" },
    "endpoint override": { ...BASE_BODY, base_url: "http://127.0.0.1:9" },
    "provider override": { ...BASE_BODY, provider: { order: ["x"] } },
    "model outside the roster": { ...BASE_BODY, model: "gpt-6.2-sol" },
    "no model": { messages: BASE_BODY.messages },
    "no messages": { model: "glm-5.3" },
    "empty messages": { ...BASE_BODY, messages: [] },
    "unknown message field": { ...BASE_BODY, messages: [{ role: "user", content: "x", cache_control: {} }] },
    "message content as parts": { ...BASE_BODY, messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] },
    "message content over the cap": { ...BASE_BODY, messages: [{ role: "user", content: overCap }] },
    "reasoning on a user message": { ...BASE_BODY, messages: [{ role: "user", content: "x", reasoning: "r" }] },
    "reasoning as a number": assistantWith({ reasoning: 1 }),
    "reasoning_content as a number": assistantWith({ reasoning_content: 1 }),
    "reasoning_content over the cap": assistantWith({ reasoning_content: overCap }),
    "tool call without an id": assistantWith({ tool_calls: [{ function: WELL_FORMED_CALL.function }] }),
    "tool call with a blank id": assistantWith({ tool_calls: [{ ...WELL_FORMED_CALL, id: " " }] }),
    "tool message with a blank tool_call_id": { ...BASE_BODY, messages: [{ role: "tool", tool_call_id: "", content: "x" }] },
    "tool message with a numeric tool_call_id": { ...BASE_BODY, messages: [{ role: "tool", tool_call_id: 7, content: "x" }] },
    "tool call without a function": assistantWith({ tool_calls: [{ id: "c" }] }),
    "tool call of another type": assistantWith({ tool_calls: [{ ...WELL_FORMED_CALL, type: "code_interpreter" }] }),
    "tool call type as a number": assistantWith({ tool_calls: [{ ...WELL_FORMED_CALL, type: 42 }] }),
    "tool call with an extra key": assistantWith({ tool_calls: [{ ...WELL_FORMED_CALL, extra_content: { signature: "x" } }] }),
    "tool call function with an extra key": assistantWith({ tool_calls: [{ ...WELL_FORMED_CALL, function: { ...WELL_FORMED_CALL.function, url: "x" } }] }),
    "tool call arguments as an object": assistantWith({ tool_calls: [{ ...WELL_FORMED_CALL, function: { name: "x", arguments: {} } }] }),
    "tool of another type with a valid function": { ...BASE_BODY, tools: [{ ...WELL_FORMED_TOOL, type: "code_interpreter" }] },
    "tool with an extra key": { ...BASE_BODY, tools: [{ ...WELL_FORMED_TOOL, endpoint: "x" }] },
    "tool function with an extra key": { ...BASE_BODY, tools: [{ type: "function", function: { ...WELL_FORMED_TOOL.function, url: "x" } }] },
    "tool description over the cap": { ...BASE_BODY, tools: [{ type: "function", function: { ...WELL_FORMED_TOOL.function, description: overCap } }] },
    "tool description as a number": { ...BASE_BODY, tools: [{ type: "function", function: { ...WELL_FORMED_TOOL.function, description: 42 } }] },
    "tool parameters as an array": { ...BASE_BODY, tools: [{ type: "function", function: { ...WELL_FORMED_TOOL.function, parameters: [] } }] },
    "tools as an object": { ...BASE_BODY, tools: WELL_FORMED_TOOL },
    "tool_choice naming a tool": { ...BASE_BODY, tool_choice: { type: "function", function: { name: "x" } } },
    "temperature above range": { ...BASE_BODY, temperature: 2.5 },
    "temperature below range": { ...BASE_BODY, temperature: -0.1 },
    "top_p above range": { ...BASE_BODY, top_p: 1.5 },
    "both token limits": { ...BASE_BODY, max_tokens: 10, max_completion_tokens: 10 },
    "fractional token limit": { ...BASE_BODY, max_tokens: 1.5 },
    "zero token limit": { ...BASE_BODY, max_tokens: 0 },
    "token limit one over the cap": { ...BASE_BODY, max_tokens: 131_073 },
    "empty prompt_cache_key": { ...BASE_BODY, prompt_cache_key: "" },
    "prompt_cache_key over 256": { ...BASE_BODY, prompt_cache_key: "k".repeat(257) },
    "usage with an extra key": { ...BASE_BODY, usage: { include: true, route: "x" } },
    "usage.include as a string": { ...BASE_BODY, usage: { include: "yes" } },
    "thinking with an extra key": { ...BASE_BODY, thinking: { type: "enabled", budget_tokens: 100, url: "x" } },
    "thinking budget as a string": { ...BASE_BODY, thinking: { type: "enabled", budget_tokens: "lots" } },
    "thinking type as a number": { ...BASE_BODY, thinking: { type: 1, budget_tokens: 100 } },
    "reasoning with an extra key": { ...BASE_BODY, reasoning: { effort: "high", exclude: true } },
    "reasoning effort as a number": { ...BASE_BODY, reasoning: { effort: 42 } },
    "reasoning_effort as a number": { ...BASE_BODY, reasoning_effort: 1 },
    "stream_options with an extra key": { ...BASE_BODY, stream_options: { include_usage: true, extra: 1 } },
    "stream_options.include_usage as a number": { ...BASE_BODY, stream_options: { include_usage: 1 } },
    "stream as a string": { ...BASE_BODY, stream: "true" },
  };
  for (const [name, body] of Object.entries(refused)) {
    assert.equal(validateCompletionBody(body), undefined, name);
  }
});

void test("a model listing yields the required review models only when each appears exactly once under a real id", () => {
  assert.deepEqual(REVIEW_MODEL_IDS, ["ember-1", "qwen3.8-2.4t-a95b"]);
  const listed = REVIEW_MODEL_IDS.map((id) => ({ id, object: "model", owned_by: "upstream" }));
  const normalized = normalizeModelListing({ object: "list", data: [{ id: "other-model" }, ...listed] });
  assert.deepEqual(normalized, { object: "list", data: REVIEW_MODEL_IDS.map((id) => ({ id, object: "model" })) });
  const unusable: Record<string, unknown> = {
    "one model missing": { data: listed.slice(1) },
    "one model repeated": { data: [...listed, listed[0]] },
    "an unrelated id repeated": { data: [...listed, { id: "x" }, { id: "x" }] },
    "entry without an id": { data: [...listed, { name: "x" }] },
    "an empty id beside the roster": { data: [...listed, { id: "" }] },
    "a blank id beside the roster": { data: [...listed, { id: "  \t" }] },
    "an error envelope with data": { data: listed, error: null },
    "data is not a list": { data: "models" },
    "no data": { object: "list" },
    "not an object": null,
  };
  for (const [name, listing] of Object.entries(unusable)) {
    assert.equal(normalizeModelListing(listing), undefined, name);
  }
});

void test("a listing without the old or the new GLM still lists the other review models", () => {
  const others = ["ember-1", "qwen3.8-2.4t-a95b", "kimi-k3.1-pro"];
  for (const present of [[glmReviewModelId, "glm-5.3"], [glmReviewModelId], ["glm-5.3"], []]) {
    const listed = normalizeModelListing({ data: [...present, ...others].map((id) => ({ id })) })?.data.map(({ id }) => id);
    assert.deepEqual(listed?.toSorted(), [...present, ...others].toSorted(), present.join());
  }
  assert.ok(validateCompletionBody({ ...BASE_BODY, model: glmReviewModelId }));
});

void test("the new full-panel requests pass and retired Kimi is refused", () => {
  for (const [model, temperature] of [
    ["deepseek-v4.1-flash-1214", 1], ["kimi-k3.1-pro", 1], ["minimax-m3.1-flash", 1],
  ] as const) {
    const body = { ...BASE_BODY, model, temperature, reasoning_effort: "high", max_tokens: 131_072,
      stream: true, stream_options: { include_usage: true }, tools: [WELL_FORMED_TOOL], tool_choice: "auto" };
    assert.equal(validateCompletionBody(body)?.payload, JSON.stringify(body), model);
  }
  assert.equal(validateCompletionBody({ ...BASE_BODY, model: "kimi-k3" }), undefined);
});

void test("the judge request from Cairn main passes unchanged", () => {
  const body = JSON.parse(readFileSync(new URL("./fixtures/yo-adapter/judge-body.json", import.meta.url), "utf8")) as { model: string };
  assert.equal(validateCompletionBody(body)?.payload, JSON.stringify(body));
  assert.equal(validateCompletionBody({ ...body, model: "unlisted-model" }), undefined);
  assert.equal(validateCompletionBody({ ...body, response_format: { type: "json_object", extra: true } }), undefined);
  assert.equal(validateCompletionBody({ ...body, response_format: { type: "text" } }), undefined);
  assert.equal(validateCompletionBody({ ...body, response_format: { type: "json_schema", json_schema: { schema: [] } } }), undefined);
});

void test("model listings keep the judge beside the required review models when present", () => {
  const roster = [...REVIEW_MODEL_IDS, "deepseek-v4.1-flash-1017"];
  assert.deepEqual(normalizeModelListing({ data: roster.map((id) => ({ id })) })?.data.map(({ id }) => id), roster);
});

void test("Ergo is listed only when the upstream catalog has it, and never decides readiness", () => {
  const listedIds = (ids: readonly string[]): string[] | undefined => normalizeModelListing({ data: ids.map((id) => ({ id })) })?.data.map(({ id }) => id);
  assert.deepEqual(listedIds(["ergo-1.0", ...REVIEW_MODEL_IDS]), [...REVIEW_MODEL_IDS, "ergo-1.0"]);
  assert.deepEqual(listedIds(REVIEW_MODEL_IDS), [...REVIEW_MODEL_IDS]);
  assert.equal(listedIds(["ergo-1.0", ...REVIEW_MODEL_IDS.slice(1)]), undefined);
});

void test("the Ergo seat's first-turn and tool-turn bodies pass unchanged, and an unknown model is refused", () => {
  const bodies = capturedBodies("ergo-bodies.json");
  assert.equal(bodies.length, 2);
  const { messages: toolTurn } = JSON.parse(bodies[1] ?? "{}") as { messages: { role: string; tool_calls?: { id: string }[]; tool_call_id?: string }[] };
  const callIds = toolTurn.flatMap((message) => message.role === "assistant" ? (message.tool_calls ?? []).map(({ id }) => id) : []);
  assert.ok(callIds.length > 0, "the tool-turn fixture carries no assistant tool call");
  assert.ok(toolTurn.some((message) => message.role === "tool" && callIds.includes(message.tool_call_id ?? "")), "no tool result answers the call");
  for (const raw of bodies) {
    assert.ok(raw.startsWith('{"model":"ergo-1.0",'));
    assert.equal(validateCompletionBody(JSON.parse(raw))?.payload, raw);
    assert.equal(validateCompletionBody({ ...JSON.parse(raw), model: "ergo-2.0" }), undefined);
  }
});

const judgeListingPath = process.env["REVIEW_GATEWAY_JUDGE_LISTING"];
void test("judge catalog probe", { skip: judgeListingPath === undefined }, () => {
  assert.ok(judgeListingPath);
  const listing = normalizeModelListing(JSON.parse(readFileSync(judgeListingPath, "utf8")));
  const body = JSON.parse(readFileSync(new URL("./fixtures/yo-adapter/judge-body.json", import.meta.url), "utf8")) as { model: string };
  assert.ok(listing?.data.some(({ id }) => id === body.model), "judge missing from normalized catalog");
  assert.equal(validateCompletionBody(body)?.payload, JSON.stringify(body), "judge body refused");
});
