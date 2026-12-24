import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { validateCompletionBody } from "../src/yo-adapter/request-body-policy.ts";
import { createSseJudge, judgeBuffered, judgeHead, type ResponseLimits, type UpstreamHead } from "../src/yo-adapter/response-policy.ts";

type Outcome = Readonly<{ surface: string; verdict: string; frames?: string }>;
type Policy = Readonly<{ buffered: (head: UpstreamHead, body: Uint8Array) => Outcome; sse: (pieces: Uint8Array[]) => Outcome }>;

const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");
const json = (head: Partial<UpstreamHead> = {}): UpstreamHead => ({ status: 200, rawHeaders: ["Content-Type", "application/json"], ...head });
const frame = (data: unknown): string => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const chunk = (delta: unknown, finish: string | null = null, extra: object = {}) => ({ choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
// The role defaults to assistant so a fixture fails only for the defect it names; role fixtures override it.
const completion = (message: object, finish: unknown = "stop") => JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], model: "glm-5.3" });
const stopped = { index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" };
// The request validator takes a replayed text field up to this many characters.
const TEXT_LIMIT = 1_048_576;
const tooLong = "a".repeat(TEXT_LIMIT + 1);
// A complete tool call; a field set to undefined is left out of the JSON.
const call = (fields: object = {}, named: object = {}) => ({ id: "call_1", type: "function", ...fields, function: { name: "read", arguments: "{}", ...named } });
const withCall = (marker: string, fields: object = {}, named: object = {}) => completion({ tool_calls: [call(fields, named)], x: marker }, "tool_calls");
const DONE = frame("[DONE]");
const HALF = TEXT_LIMIT / 2;
// One streamed tool call fragment; undefined fields are omitted from JSON.
const fragment = (fields: object = {}, named: object = {}) => ({ index: 0, id: "call_1", type: "function", ...fields, function: { name: "read", arguments: "", ...named } });
const split = (bytes: Uint8Array, size: number): Uint8Array[] => {
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += size) pieces.push(bytes.subarray(at, at + size));
  return pieces;
};
const idle = { now: () => 0, idleMilliseconds: 1e9, absoluteMilliseconds: 1e9 };

function drive(judge: ReturnType<typeof createSseJudge>, pieces: Uint8Array[]): Outcome {
  let frames = "";
  let step = judge.check();
  for (const piece of pieces) {
    step = judge.push(piece);
    frames += step.frames;
    if (step.outcome !== "continue") break;
  }
  if (step.outcome === "continue") { step = judge.end(); frames += step.frames; }
  const done = step.outcome;
  const surface = typeof done === "object" ? frames + JSON.stringify(done) : frames;
  return { surface, frames, verdict: typeof done === "string" ? done : `${done.kind}:${done.code}` };
}

const real: Policy = {
  buffered(head, body) {
    const result = judgeBuffered(head, body);
    return { surface: JSON.stringify(result), verdict: result.kind === "pass" ? "pass" : `fail:${result.code}` };
  },
  sse: (pieces) => drive(createSseJudge(idle), pieces),
};
// Controls that bypass the policy forward what the upstream sent and treat stream end as success.
const forwardRaw: Policy = {
  buffered: (_head, body) => ({ surface: text(body), verdict: "pass" }),
  sse: (pieces) => ({ surface: pieces.map(text).join(""), verdict: "complete" }),
};
const parseOnly: Policy = {
  buffered(_head, body) {
    try { JSON.parse(text(body)); return { surface: text(body), verdict: "pass" }; } catch { return { surface: "", verdict: "fail:yo-response-invalid" }; }
  },
  sse(pieces) {
    let surface = "";
    for (const line of pieces.map(text).join("").split("\n")) {
      if (!line.startsWith("data:") || line.slice(5).trim() === "[DONE]") continue;
      try { JSON.parse(line.slice(5)); } catch { return { surface, verdict: "fail:yo-response-invalid" }; }
      surface += `${line}\n\n`;
    }
    return { surface, verdict: "complete" };
  },
};

const INVALID = "fail:yo-response-invalid";
const ABORT = "abort:yo-response-invalid";
type Fixture = Readonly<{ name: string; verdict: string; lenientLeaks: boolean; run: (policy: Policy, marker: string) => Outcome[] }>;
const buffered = (name: string, verdict: string, build: (marker: string) => [Partial<UpstreamHead>, string | Uint8Array], lenientLeaks = false): Fixture => ({
  name, verdict, lenientLeaks,
  run: (policy, marker) => { const [head, body] = build(marker); return [policy.buffered(json(head), typeof body === "string" ? Buffer.from(body) : body)]; },
});
const streamed = (name: string, verdict: string, build: (marker: string) => string | Uint8Array, options: { lenientLeaks?: boolean; sizes?: number[] } = {}): Fixture => ({
  name, verdict, lenientLeaks: options.lenientLeaks ?? false,
  run: (policy, marker) => (options.sizes ?? [Infinity, 5, 1]).map((size) => policy.sse(split(typeof build(marker) === "string" ? Buffer.from(build(marker) as string) : (build(marker) as Uint8Array), size))),
});

const content = (value: string, finish: string | null = null) => frame(chunk({ content: value }, finish));
const FAILURES: Fixture[] = [
  buffered("HTTP 200 JSON error envelope", INVALID, (marker) => [{}, JSON.stringify({ error: { message: marker } })], true),
  buffered("error member beside a valid completion", INVALID, (marker) => [{}, completion({ role: "assistant", content: "ok" }).replace("{", `{"error":"${marker}",`)], true),
  buffered("malformed JSON", INVALID, (marker) => [{}, `{"choices":[{"message":"${marker}`]),
  buffered("empty body", INVALID, () => [{}, ""]),
  buffered("invalid UTF-8 inside an otherwise valid completion", INVALID, (marker) => [{}, Buffer.concat([
    Buffer.from(`{"choices":[${JSON.stringify(stopped)}],"x_diagnostic":"`), Buffer.from([0xff]), Buffer.from(`${marker}"}`),
  ])], true),
  buffered("a header list with an unpaired name", INVALID, (marker) => [{ rawHeaders: ["Content-Type", "application/json", "x-lone"] }, completion({ content: marker })], true),
  buffered("wrong media type", INVALID, (marker) => [{ rawHeaders: ["Content-Type", "text/html"] }, `<html>${marker}</html>`]),
  buffered("two content types", INVALID, (marker) => [{ rawHeaders: ["Content-Type", "application/json", "content-type", "application/json"] }, completion({ content: marker })]),
  buffered("a message without a role", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ index: 0, message: { content: "x" }, finish_reason: "stop" }], x_diagnostic: marker })], true),
  buffered("a message with an empty role", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ index: 0, message: { role: "", content: "x" }, finish_reason: "stop" }], x_diagnostic: marker })], true),
  buffered("a message with a null role", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ index: 0, message: { role: null, content: "x" }, finish_reason: "stop" }], x_diagnostic: marker })], true),
  buffered("a message with a wrong role", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ index: 0, message: { role: "tool", content: "x" }, finish_reason: "stop" }], x_diagnostic: marker })], true),
  buffered("a second choice without a role", INVALID, (marker) => [{}, JSON.stringify({ choices: [stopped, { index: 1, message: { content: "y" }, finish_reason: "stop" }], x_diagnostic: marker })], true),
  buffered("no finish reason", INVALID, (marker) => [{}, completion({ role: "assistant", content: marker }, null)]),
  buffered("finish reason error alone", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ ...stopped, finish_reason: "error" }], x_diagnostic: marker })], true),
  buffered("an unlisted finish reason", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ ...stopped, finish_reason: "upstream_failure" }], x_diagnostic: marker })], true),
  buffered("no choices", INVALID, (marker) => [{}, JSON.stringify({ choices: [], x: marker })]),
  buffered("more than 64 choices", INVALID, (marker) => [{}, JSON.stringify({ choices: Array.from({ length: 65 }, () => stopped), x: marker })], true),
  buffered("choices is an object", INVALID, (marker) => [{}, JSON.stringify({ choices: { marker } })]),
  buffered("message content is a number", INVALID, (marker) => [{}, completion({ role: "assistant", content: 7, x: marker })]),
  buffered("tool_calls is not an array", INVALID, (marker) => [{}, completion({ tool_calls: { id: marker } }, "tool_calls")]),
  buffered("usage is a string", INVALID, (marker) => [{}, JSON.stringify({ choices: [stopped], usage: marker })]),
  buffered("tool call without a name", INVALID, (marker) => [{}, completion({ tool_calls: [{ id: marker, function: { arguments: "{}" } }] }, "tool_calls")]),
  buffered("tool call without an id", INVALID, (marker) => [{}, completion({ tool_calls: [{ function: { name: "read", arguments: "{}" } }], x: marker }, "tool_calls")], true),
  buffered("tool call without arguments", INVALID, (marker) => [{}, completion({ tool_calls: [{ id: "c", function: { name: "read" } }], x: marker }, "tool_calls")], true),
  buffered("a tool call with an empty id", INVALID, (marker) => [{}, withCall(marker, { id: "" })], true),
  buffered("a tool call with a whitespace-only id", INVALID, (marker) => [{}, withCall(marker, { id: " \t\n" })], true),
  buffered("a tool call with a numeric id", INVALID, (marker) => [{}, withCall(marker, { id: 7 })], true),
  buffered("a tool call with a null id", INVALID, (marker) => [{}, withCall(marker, { id: null })], true),
  buffered("a tool call with a type other than function", INVALID, (marker) => [{}, withCall(marker, { type: "retrieval" })], true),
  buffered("a tool call with an empty type", INVALID, (marker) => [{}, withCall(marker, { type: "" })], true),
  buffered("a tool call with a numeric type", INVALID, (marker) => [{}, withCall(marker, { type: 3 })], true),
  buffered("a tool call with a numeric name", INVALID, (marker) => [{}, withCall(marker, {}, { name: 5 })], true),
  buffered("a tool call with numeric arguments", INVALID, (marker) => [{}, withCall(marker, {}, { arguments: 5 })], true),
  buffered("a tool call with null arguments", INVALID, (marker) => [{}, withCall(marker, {}, { arguments: null })], true),
  buffered("tool call arguments over the replay limit", INVALID, (marker) => [{}, withCall(marker, {}, { arguments: tooLong })], true),
  buffered("content over the replay limit", INVALID, (marker) => [{}, completion({ content: tooLong, x: marker })], true),
  buffered("reasoning over the replay limit", INVALID, (marker) => [{}, completion({ reasoning: tooLong, x: marker })], true),
  buffered("reasoning_content over the replay limit", INVALID, (marker) => [{}, completion({ reasoning_content: tooLong, x: marker })], true),
  buffered("finish reason error with a choice-level error", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ ...stopped, finish_reason: "error", error: { message: marker } }] })], true),
  buffered("a choice-level error beside a stop", INVALID, (marker) => [{}, JSON.stringify({ choices: [{ ...stopped, error: { message: marker } }] })], true),
  buffered("an error member inside the message", INVALID, (marker) => [{}, completion({ role: "assistant", content: "x", error: marker })], true),
  buffered("an error member inside usage", INVALID, (marker) => [{}, JSON.stringify({ choices: [stopped], usage: { error: marker } })], true),
  buffered("an error member inside usage details", INVALID, (marker) => [{}, JSON.stringify({ choices: [stopped], usage: { prompt_tokens_details: { cached_tokens: 1, error: marker } } })], true),
  buffered("an error member inside a tool call", INVALID, (marker) => [{}, completion({ role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" }, error: marker }] })], true),
  buffered("an error member inside a tool call function", INVALID, (marker) => [{}, completion({ role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}", error: marker } }] })], true),
  buffered("upstream 401", "fail:yo-refused", (marker) => [{ status: 401 }, `{"error":"${marker}"}`], true),
  buffered("upstream 408", "fail:yo-timeout", (marker) => [{ status: 408 }, marker]),
  buffered("upstream 504", "fail:yo-timeout", (marker) => [{ status: 504 }, marker]),
  buffered("too many header fields", INVALID, (marker) => [{ rawHeaders: ["Content-Type", "application/json", ...Array.from({ length: 128 }, (_, at) => [`x-${at}`, marker]).flat()] }, completion({})]),
  buffered("oversized headers", INVALID, (marker) => [{ rawHeaders: ["Content-Type", "application/json", "x-big", marker.padEnd(17 * 1024, "a")] }, completion({})]),
  streamed("explicit error event first", INVALID, (marker) => `event: error\ndata: ${JSON.stringify({ message: marker })}\n\n`, { lenientLeaks: true }),
  streamed("an error event whose payload is a valid completion chunk", INVALID, (marker) => `event: error\ndata: ${JSON.stringify(chunk({ content: "a" }, "stop", { x_diagnostic: marker }))}\n\n${DONE}`),
  streamed("an error event repeated before a message event", INVALID, (marker) => `event: error\nevent: message\ndata: ${JSON.stringify(chunk({ content: "a" }, "stop", { x_diagnostic: marker }))}\n\n${DONE}`),
  streamed("a message event repeated before an error event", INVALID, (marker) => `event: message\nevent: error\ndata: ${JSON.stringify(chunk({ content: "a" }, "stop", { x_diagnostic: marker }))}\n\n${DONE}`),
  streamed("an error event with a valid payload after the finish chunk", ABORT, (marker) => content("a", "stop") + `event: error\ndata: ${JSON.stringify(chunk({ content: "b" }, null, { x_diagnostic: marker }))}\n\n${DONE}`),
  streamed("explicit error event after content", ABORT, (marker) => content("partial") + `event: error\ndata: ${JSON.stringify({ message: marker })}\n\n`, { lenientLeaks: true }),
  streamed("JSON error field in a chunk", INVALID, (marker) => frame({ error: { message: marker } }), { lenientLeaks: true }),
  streamed("late error after the finish chunk, before [DONE]", ABORT, (marker) => content("done", "stop") + frame({ error: marker }), { lenientLeaks: true }),
  streamed("malformed JSON", INVALID, (marker) => frame(`{"choices":[${marker}`)),
  streamed("invalid UTF-8 inside an otherwise complete stream", ABORT, (marker) => Buffer.concat([
    Buffer.from(content("a")), Buffer.from('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"x_diagnostic":"'), Buffer.from([0xff]), Buffer.from(`${marker}"}\n\n${DONE}`),
  ]), { lenientLeaks: true }),
  streamed("finish reason error alone", INVALID, (marker) => frame({ choices: [{ index: 0, delta: {}, finish_reason: "error" }], x_diagnostic: marker }) + DONE, { lenientLeaks: true }),
  streamed("an error member inside the delta", INVALID, (marker) => frame({ choices: [{ index: 0, delta: { error: marker }, finish_reason: null }] }) + DONE, { lenientLeaks: true }),
  streamed("a delta with a wrong role", INVALID, (marker) => frame(chunk({ role: "tool", content: "a" }, null, { x_diagnostic: marker })) + content("b", "stop") + DONE, { lenientLeaks: true }),
  streamed("a delta with an empty role", INVALID, (marker) => frame(chunk({ role: "", content: "a" }, null, { x_diagnostic: marker })) + content("b", "stop") + DONE, { lenientLeaks: true }),
  streamed("delta content is a number", INVALID, (marker) => frame(chunk({ content: 7, x: marker }))),
  streamed("tool_calls is not an array", INVALID, (marker) => frame(chunk({ tool_calls: { id: marker } }))),
  streamed("a first tool call delta with an empty id", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({ id: "" })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("a first tool call delta with a whitespace-only id", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({ id: " \t" })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("a first tool call delta with a null id", INVALID, (marker) => frame(chunk({ tool_calls: [fragment({ id: null })] }, null, { x: marker })), { lenientLeaks: true }),
  streamed("a first tool call delta with a numeric id", INVALID, (marker) => frame(chunk({ tool_calls: [fragment({ id: 7 })] }, null, { x: marker })), { lenientLeaks: true }),
  streamed("a first tool call delta with a type other than function", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({ type: "retrieval" })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("a first tool call delta with an empty type", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({ type: "" })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("a first tool call delta with a null type", INVALID, (marker) => frame(chunk({ tool_calls: [fragment({ type: null })] }, null, { x: marker })), { lenientLeaks: true }),
  streamed("a first tool call delta with a numeric type", INVALID, (marker) => frame(chunk({ tool_calls: [fragment({ type: 3 })] }, null, { x: marker })), { lenientLeaks: true }),
  streamed("a tool call that never shows an id", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({ id: undefined })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("a tool call that never shows a name", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({}, { name: undefined })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("a second tool call that never shows an id", ABORT, (marker) => frame(chunk({ tool_calls: [fragment(), fragment({ index: 1, id: undefined })] }, null, { x: marker })) + content("", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("content joined over the replay limit", ABORT, (marker) => frame(chunk({ content: "a".repeat(HALF) })) + frame(chunk({ content: "a".repeat(HALF + 1) })) + frame(chunk({ content: marker })), { lenientLeaks: true, sizes: [Infinity, 65_536] }),
  streamed("reasoning joined over the replay limit", ABORT, (marker) => frame(chunk({ reasoning: "a".repeat(HALF) })) + frame(chunk({ reasoning: "a".repeat(HALF + 1) })) + frame(chunk({ content: marker })), { lenientLeaks: true, sizes: [Infinity, 65_536] }),
  streamed("reasoning_content joined over the replay limit", ABORT, (marker) => frame(chunk({ reasoning_content: "a".repeat(HALF) })) + frame(chunk({ reasoning_content: "a".repeat(HALF + 1) })) + frame(chunk({ content: marker })), { lenientLeaks: true, sizes: [Infinity, 65_536] }),
  streamed("tool call arguments joined over the replay limit", ABORT, (marker) => frame(chunk({ tool_calls: [fragment({}, { arguments: "a".repeat(HALF) })] })) + frame(chunk({ tool_calls: [{ index: 0, function: { arguments: "a".repeat(HALF + 1) } }] })) + frame(chunk({ content: marker })), { lenientLeaks: true, sizes: [Infinity, 65_536] }),
  streamed("usage is a string", INVALID, (marker) => frame(chunk({}, null, { usage: marker }))),
  streamed("choices is an object", INVALID, (marker) => frame({ choices: { marker } })),
  streamed("unknown event name", INVALID, (marker) => `event: custom\ndata: ${JSON.stringify(chunk({ content: marker }))}\n\n`),
  streamed("an unknown SSE field name", INVALID, (marker) => `bogus: ${marker}\ndata: ${JSON.stringify(chunk({ content: "a" }))}\n\n`),
  streamed("a lone carriage return between JSON tokens", INVALID, (marker) => `data: {"choices":[],\r"usage":{"total_tokens":1},"x_diagnostic":"${marker}"}\n\n`, { lenientLeaks: false }),
  streamed("a number split across two data lines", INVALID, (marker) => `data: {"choices":[],"x_diagnostic":"${marker}","usage":{"total_tokens":1\ndata: 2}}\n\n`),
  streamed("[DONE] without a finish reason", ABORT, (marker) => frame(chunk({ content: "partial" }, null, { x_diagnostic: marker })) + DONE),
  streamed("stream ends before [DONE]", ABORT, (marker) => frame(chunk({ content: "done" }, "stop", { x_diagnostic: marker }))),
  streamed("incomplete event at the end", ABORT, (marker) => content("a") + `data: {"choices":[${marker}`),
  streamed("event over 1 MiB", INVALID, (marker) => content(marker.padEnd(1024 * 1024 + 8, "a")), { sizes: [Infinity, 65536] }),
  streamed("finish reason error then [DONE]", INVALID, (marker) => frame({ choices: [{ index: 0, delta: {}, finish_reason: "error", error: { message: marker } }] }) + DONE, { lenientLeaks: true }),
  streamed("a choice-level error beside a stop, after content", ABORT, (marker) => content("a") + frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop", error: { message: marker } }] }) + DONE, { lenientLeaks: true }),
  streamed("an unrecognised error-shaped chunk after the finish", ABORT, (marker) => content("a", "stop") + frame({ detail: marker }) + DONE),
  streamed("an error member inside usage after the finish chunk", ABORT, (marker) => content("a", "stop") + frame({ choices: [], usage: { error: marker } }) + DONE, { lenientLeaks: true }),
  streamed("an error member inside usage details after the finish chunk", ABORT, (marker) => content("a", "stop") + frame({ choices: [], usage: { completion_tokens_details: { reasoning_tokens: 1, error: marker } } }) + DONE, { lenientLeaks: true }),
  streamed("an error member inside a streamed tool call", INVALID, (marker) => frame(chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "read", arguments: "" }, error: marker }] })) + content("a", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("an error member inside a streamed tool call function", INVALID, (marker) => frame(chunk({ tool_calls: [{ index: 0, function: { arguments: "{}", error: marker } }] })) + content("a", "tool_calls") + DONE, { lenientLeaks: true }),
  streamed("only a second choice finishes", ABORT, (marker) => frame({ choices: [{ index: 1, delta: { content: "a" }, finish_reason: "stop" }], x_diagnostic: marker }) + DONE),
];

void test("every failure fixture ends in the fixed verdict, with its diagnostic marker absent from all output", () => {
  for (const fixture of FAILURES) {
    const marker = `SYNTHETIC-DIAGNOSTIC-${randomUUID()}`;
    for (const outcome of fixture.run(real, marker)) {
      assert.equal(outcome.verdict, fixture.verdict, fixture.name);
      assert.equal(outcome.surface.includes(marker), false, `${fixture.name} leaked its marker`);
    }
  }
});

// Their marker sits in a header or is absent from the body, so a raw forward is red only by its success verdict.
const MARKER_NOT_IN_BODY = new Set(["empty body", "too many header fields", "oversized headers"]);

void test("red controls: forwarding the upstream raw leaks the marker in every fixture, and parsing alone leaks it in the error ones", () => {
  for (const fixture of FAILURES) {
    const marker = `SYNTHETIC-DIAGNOSTIC-${randomUUID()}`;
    for (const outcome of fixture.run(forwardRaw, marker)) {
      assert.equal(outcome.surface.includes(marker), !MARKER_NOT_IN_BODY.has(fixture.name), `forwarding raw: ${fixture.name}`);
      assert.match(outcome.verdict, /^(pass|complete)$/u);
    }
    if (fixture.lenientLeaks) for (const outcome of fixture.run(parseOnly, marker)) assert.equal(outcome.surface.includes(marker), true, `parse-only: ${fixture.name}`);
  }
});

void test("normal JSON and tool-call completions pass rebuilt, with only the fixed headers", () => {
  const message = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }], x_diagnostic: "dropped" };
  const rawHeaders = ["Content-Type", "Application/JSON; charset=UTF-8", "Set-Cookie", "yo=1", "Location", "http://elsewhere", "Connection", "x-hop", "x-hop", "1"];
  const result = judgeBuffered(json({ rawHeaders }), Buffer.from(completion(message, "tool_calls")));
  assert.equal(result.kind, "pass");
  if (result.kind !== "pass") return;
  assert.deepEqual(Object.keys(result.headers).sort(), ["content-length", "content-type"]);
  assert.equal(result.headers["content-length"], String(Buffer.byteLength(result.body)));
  assert.deepEqual(JSON.parse(result.body), {
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", tool_calls: message.tool_calls }, finish_reason: "tool_calls" }],
    model: "glm-5.3",
  });
});

// What the judge must emit, written out by hand: key order is the judge's rebuilt order, whatever the upstream sent.
const rebuilt = (choices: string, rest = "") => `data: {"object":"chat.completion.chunk","choices":${choices}${rest}}\n\n`;
const choiceFrame = (delta: string, finish: string | null) => rebuilt(`[{"index":0,"delta":${delta},"finish_reason":${finish === null ? "null" : JSON.stringify(finish)}}]`);

void test("a normal stream, split at every size, is rebuilt into exactly the expected frames ending in [DONE]", () => {
  const body = [
    ": keepalive\n\n", `id: 9\nretry: 5\n${frame(chunk({ role: "assistant", reasoning_content: "think" }, null, { x_diagnostic: "dropped", model: "kimi-k3" }))}`,
    frame(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "" }, x: 1 }] })),
    frame(chunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, "tool_calls")),
    frame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), DONE, "data: ignored after done\n\n",
  ].join("");
  const expected = [
    rebuilt('[{"index":0,"delta":{"role":"assistant","reasoning_content":"think"},"finish_reason":null}]', ',"model":"kimi-k3"'),
    choiceFrame('{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":""}}]}', null),
    choiceFrame('{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}', "tool_calls"),
    rebuilt("[]", ',"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}'),
    DONE,
  ].join("");
  for (const size of [Infinity, 1, 3, 7]) {
    const outcome = real.sse(split(Buffer.from(body), size));
    assert.equal(outcome.verdict, "complete", `size ${size}`);
    assert.equal(outcome.frames, expected, `size ${size}`);
  }
});

void test("data lines without a space after the colon, and a payload split over two data lines, are read as the same payload", () => {
  const payload = JSON.stringify(chunk({ content: "é" }, "stop"));
  const cut = payload.indexOf(",") + 1;
  const expected = choiceFrame('{"content":"é"}', "stop") + DONE;
  for (const body of [`data:${payload}\n\n`, `data: ${payload.slice(0, cut)}\ndata: ${payload.slice(cut)}\n\n`, `data:${payload.slice(0, cut)}\ndata:${payload.slice(cut)}\n\n`]) {
    for (const size of [Infinity, 1, 5]) {
      const outcome = real.sse(split(Buffer.from(body + DONE), size));
      assert.equal(outcome.verdict, "complete", body);
      assert.equal(outcome.frames, expected, body);
    }
  }
});

void test("a completion keeps its listed fields at every level and drops every unlisted one", () => {
  const UNKNOWN = "UNLISTED_UPSTREAM_MEMBER";
  const upstream = {
    x_top: UNKNOWN, model: "glm-5.3", provider: "yo",
    choices: [{
      index: 0, x_choice: UNKNOWN, finish_reason: "tool_calls", logprobs: { x: UNKNOWN },
      message: {
        role: "assistant", content: "answer", reasoning: "short thought", reasoning_content: "long thought", x_message: UNKNOWN, refusal: UNKNOWN,
        tool_calls: [{ id: "call_1", type: "function", x_call: UNKNOWN, function: { name: "read", arguments: "{}", x_function: UNKNOWN } }],
      },
    }],
    usage: {
      prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, prompt_cache_hit_tokens: 1, cost: 0.5, x_usage: UNKNOWN,
      prompt_tokens_details: { cached_tokens: 2, x_prompt: UNKNOWN }, completion_tokens_details: { reasoning_tokens: 3, x_completion: UNKNOWN },
    },
  };
  const result = judgeBuffered(json(), Buffer.from(JSON.stringify(upstream)));
  assert.equal(result.kind, "pass");
  if (result.kind !== "pass") return;
  assert.equal(result.body.includes(UNKNOWN), false);
  assert.deepEqual(JSON.parse(result.body), {
    object: "chat.completion",
    choices: [{
      index: 0, finish_reason: "tool_calls",
      message: {
        role: "assistant", content: "answer", reasoning: "short thought", reasoning_content: "long thought",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
    }],
    model: "glm-5.3", provider: "yo",
    usage: {
      prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, prompt_cache_hit_tokens: 1, cost: 0.5,
      prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 },
    },
  });
});

const replayable = (message: unknown): boolean => validateCompletionBody({ model: "glm-5.3", messages: [{ role: "user", content: "review" }, message] }) !== undefined;
// Each row gives the message fields and whether the request validator accepts the message on replay.
const REPLAYS: ReadonlyArray<readonly [string, object, boolean]> = [
  ["plain content", { content: "x" }, true],
  ["empty content", { content: "" }, true],
  ["content of exactly the limit", { content: "a".repeat(TEXT_LIMIT) }, true],
  ["content one over the limit", { content: tooLong }, false],
  ["reasoning of exactly the limit", { reasoning: "a".repeat(TEXT_LIMIT) }, true],
  ["reasoning one over the limit", { reasoning: tooLong }, false],
  ["reasoning_content of exactly the limit", { reasoning_content: "a".repeat(TEXT_LIMIT) }, true],
  ["reasoning_content one over the limit", { reasoning_content: tooLong }, false],
  ["an empty tool call list", { tool_calls: [] }, true],
  ["a complete tool call", { tool_calls: [call()] }, true],
  ["a tool call without a type", { tool_calls: [call({ type: undefined })] }, true],
  ["content null", { content: null }, true],
  ["reasoning null", { reasoning: null }, false],
  ["reasoning_content null", { reasoning_content: null }, false],
  ["tool_calls null", { tool_calls: null }, false],
  ["a tool call type null", { tool_calls: [call({ type: null })] }, false],
  ["64 tool calls", { tool_calls: Array.from({ length: 64 }, () => call()) }, true],
  ["65 tool calls", { tool_calls: Array.from({ length: 65 }, () => call()) }, true],
  ["a tool call with an empty name", { tool_calls: [call({}, { name: "" })] }, true],
  ["a tool call with empty arguments", { tool_calls: [call({}, { arguments: "" })] }, true],
  ["tool call arguments of exactly the limit", { tool_calls: [call({}, { arguments: "a".repeat(TEXT_LIMIT) })] }, true],
  ["tool call arguments one over the limit", { tool_calls: [call({}, { arguments: tooLong })] }, false],
  ["an empty id", { tool_calls: [call({ id: "" })] }, false],
  ["a blank id", { tool_calls: [call({ id: " \t" })] }, false],
  ["a numeric id", { tool_calls: [call({ id: 5 })] }, false],
  ["no id", { tool_calls: [call({ id: undefined })] }, false],
  ["a type of tool", { tool_calls: [call({ type: "tool" })] }, false],
  ["an empty type", { tool_calls: [call({ type: "" })] }, false],
  ["a numeric type", { tool_calls: [call({ type: 5 })] }, false],
  ["a numeric name", { tool_calls: [call({}, { name: 5 })] }, false],
  ["no name", { tool_calls: [call({}, { name: undefined })] }, false],
  ["numeric arguments", { tool_calls: [call({}, { arguments: 5 })] }, false],
  ["no arguments", { tool_calls: [call({}, { arguments: undefined })] }, false],
];

void test("a completion passes exactly when the request validator accepts its message on replay", () => {
  for (const [name, fields, accepted] of REPLAYS) {
    assert.equal(replayable({ role: "assistant", ...fields }), accepted, `the validator on ${name}`);
    const result = judgeBuffered(json(), Buffer.from(completion(fields)));
    assert.equal(result.kind === "pass", accepted, `the response policy on ${name}`);
    if (result.kind === "pass") assert.equal(replayable((JSON.parse(result.body) as { choices: { message: unknown }[] }).choices[0]!.message), true, `the rebuilt message of ${name}`);
  }
});

type Delta = Record<string, unknown>;
// Assembled from stream fragments: calls are placed by index, so skipped indices replay as null, as do calls at an index
// no array can hold (which an array would drop silently). The first id and type win; names and arguments are concatenated.
function joinFragments(deltas: Delta[]): object {
  const parts = new Map([["content", ""], ["reasoning", ""], ["reasoning_content", ""]]);
  const seen = new Set<string>();
  const calls: ({ id?: unknown; type?: unknown; name?: string; arguments: string } | undefined)[] = [];
  let dropped = false;
  for (const delta of deltas) {
    for (const [field, joined] of parts) if (typeof delta[field] === "string") { parts.set(field, joined + delta[field]); seen.add(field); }
    for (const [place, piece] of ((delta.tool_calls ?? []) as { index?: number; id?: unknown; type?: unknown; function?: { name?: string; arguments?: string } }[]).entries()) {
      const slot = piece.index ?? place;
      if (!Number.isInteger(slot) || slot < 0 || slot >= 2 ** 32 - 1) { dropped = true; continue; }
      const call = calls[slot] ?? { arguments: "" };
      call.id ??= piece.id;
      call.type ??= piece.type;
      if (piece.function?.name !== undefined) call.name = (call.name ?? "") + piece.function.name;
      call.arguments += piece.function?.arguments ?? "";
      calls[slot] = call;
    }
  }
  return {
    role: "assistant",
    ...Object.fromEntries([...seen].map((field) => [field, parts.get(field)])),
    ...(calls.length === 0 && !dropped ? {} : { tool_calls: [...Array.from(calls, (call) => call === undefined ? null : { id: call.id, type: call.type, function: { name: call.name, arguments: call.arguments } }), ...(dropped ? [null] : [])] }),
  };
}

// The client joins what the judge forwarded, so every fragment must carry its index.
function joinForwarded(frames: string): object {
  const deltas = frames.split("\n\n").filter((line) => line.startsWith("data: {"))
    .map((line) => (JSON.parse(line.slice("data: ".length)) as { choices?: { delta?: Delta }[] }).choices?.[0]?.delta ?? {});
  for (const delta of deltas) for (const piece of (delta.tool_calls ?? []) as { index?: unknown }[]) assert.ok(Number.isInteger(piece.index), "a forwarded tool call fragment carries its index");
  return joinFragments(deltas);
}

const STREAM_REPLAYS: ReadonlyArray<readonly [string, Delta[], boolean]> = [
  ["a whole call in one fragment", [{ tool_calls: [fragment({}, { arguments: "{}" })] }], true],
  ["id and type on the first fragment, arguments in pieces", [{ tool_calls: [fragment()] }, { tool_calls: [{ index: 0, function: { arguments: "{\"a\"" } }] }, { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }], true],
  ["the name in a later fragment", [{ tool_calls: [fragment({}, { name: undefined })] }, { tool_calls: [{ index: 0, function: { name: "read" } }] }], true],
  ["a call without a type", [{ tool_calls: [fragment({ type: undefined })] }], true],
  ["two calls", [{ tool_calls: [fragment(), fragment({ index: 1, id: "call_2" })] }], true],
  ["calls without an index take their position", [{ tool_calls: [fragment({ index: undefined }), fragment({ index: undefined, id: "call_2" })] }], true],
  ["a call without an index in a later delta joins the call at its position", [{ tool_calls: [fragment({ index: undefined })] }, { tool_calls: [{ function: { name: "_more", arguments: "{}" } }] }], true],
  ["a lone call at index 2", [{ tool_calls: [fragment({ index: 2 })] }], false],
  ["a second call that skips index 1", [{ tool_calls: [fragment(), fragment({ index: 2, id: "call_2" })] }], false],
  ["a second call at index 4294967295", [{ tool_calls: [fragment(), fragment({ index: 4_294_967_295, id: "call_2" })] }], false],
  ["a second call at the largest safe integer", [{ tool_calls: [fragment(), fragment({ index: Number.MAX_SAFE_INTEGER, id: "call_2" })] }], false],
  ["a lone call at index 4294967295", [{ tool_calls: [fragment({ index: 4_294_967_295 })] }], false],
  ["a second call at index -1", [{ tool_calls: [fragment(), fragment({ index: -1, id: "call_2" })] }], false],
  ["a second call at index 1.5", [{ tool_calls: [fragment(), fragment({ index: 1.5, id: "call_2" })] }], false],
  ["a call whose index is a string", [{ tool_calls: [fragment({ index: "0" })] }], false],
  ["calls that arrive out of index order", [{ tool_calls: [fragment({ index: 1, id: "call_2" })] }, { tool_calls: [fragment()] }], true],
  ["the second call, without an index, has no id", [{ tool_calls: [fragment({ index: undefined }), fragment({ index: undefined, id: undefined })] }], false],
  ["a later fragment with an empty id", [{ tool_calls: [fragment()] }, { tool_calls: [{ index: 0, id: "", function: { arguments: "1" } }] }], true],
  ["a later fragment with a numeric id", [{ tool_calls: [fragment()] }, { tool_calls: [{ index: 0, id: 7, function: { arguments: "1" } }] }], true],
  ["a later fragment with an empty type", [{ tool_calls: [fragment()] }, { tool_calls: [{ index: 0, type: "", function: { arguments: "1" } }] }], true],
  ["a later fragment with a type of tool", [{ tool_calls: [fragment()] }, { tool_calls: [{ index: 0, type: "tool", function: { arguments: "1" } }] }], true],
  ["a later fragment with a valid id after an empty first id", [{ tool_calls: [fragment({ id: "" })] }, { tool_calls: [{ index: 0, id: "call_1", function: { arguments: "1" } }] }], false],
  ["a null first id", [{ tool_calls: [fragment({ id: null })] }], false],
  ["a null first type", [{ tool_calls: [fragment({ type: null })] }], false],
  ["65 calls in one delta", [{ tool_calls: Array.from({ length: 65 }, (_, at) => fragment({ index: at, id: `call_${at}` })) }], true],
  ["no id anywhere", [{ tool_calls: [fragment({ id: undefined })] }], false],
  ["the second call has no id", [{ tool_calls: [fragment(), fragment({ index: 1, id: undefined })] }], false],
  ["no name anywhere", [{ tool_calls: [fragment({}, { name: undefined })] }], false],
  ["an empty id", [{ tool_calls: [fragment({ id: "" })] }], false],
  ["a blank id", [{ tool_calls: [fragment({ id: " " })] }], false],
  ["a numeric id", [{ tool_calls: [fragment({ id: 5 })] }], false],
  ["a type of tool", [{ tool_calls: [fragment({ type: "tool" })] }], false],
  ["an empty type", [{ tool_calls: [fragment({ type: "" })] }], false],
  ["a numeric type", [{ tool_calls: [fragment({ type: 5 })] }], false],
  ["arguments joined to exactly the limit", [{ tool_calls: [fragment({}, { arguments: "a".repeat(HALF) })] }, { tool_calls: [{ index: 0, function: { arguments: "a".repeat(HALF) } }] }], true],
  ["arguments joined to one over the limit", [{ tool_calls: [fragment({}, { arguments: "a".repeat(HALF) })] }, { tool_calls: [{ index: 0, function: { arguments: "a".repeat(HALF + 1) } }] }], false],
  ["content joined to exactly the limit", [{ content: "a".repeat(HALF) }, { content: "a".repeat(HALF) }], true],
  ["content joined to one over the limit", [{ content: "a".repeat(HALF) }, { content: "a".repeat(HALF + 1) }], false],
  ["reasoning joined to exactly the limit", [{ reasoning: "a".repeat(HALF) }, { reasoning: "a".repeat(HALF) }], true],
  ["reasoning joined to one over the limit", [{ reasoning: "a".repeat(HALF) }, { reasoning: "a".repeat(HALF + 1) }], false],
  ["reasoning_content joined to exactly the limit", [{ reasoning_content: "a".repeat(HALF) }, { reasoning_content: "a".repeat(HALF) }], true],
  ["reasoning_content joined to one over the limit", [{ reasoning_content: "a".repeat(HALF) }, { reasoning_content: "a".repeat(HALF + 1) }], false],
];

void test("a stream completes exactly when the request validator accepts the message the client joins from it", () => {
  for (const [name, deltas, accepted] of STREAM_REPLAYS) {
    assert.equal(replayable(joinFragments(deltas)), accepted, `the validator on ${name}`);
    const body = Buffer.from(deltas.map((delta) => frame(chunk(delta))).join("") + frame(chunk({}, "stop")) + DONE);
    const outcome = drive(createSseJudge(idle), split(body, 65_536));
    assert.equal(outcome.verdict === "complete", accepted, `the stream judge on ${name}`);
    if (outcome.verdict === "complete") assert.equal(replayable(joinForwarded(outcome.frames ?? "")), true, `the client's join of what was forwarded on ${name}`);
  }
});

void test("over every combination of small field values, a completion passes exactly when the validator accepts its message", () => {
  const texts = [undefined, null, "x", 7];
  const lists = [undefined, null, [], [call()], [call({ id: "" })], [call({ type: null })], [call({ type: "tool" })], [call({}, { arguments: null })], [call(), 7], "x"];
  let passed = 0;
  for (const content of texts) for (const reasoning of texts) for (const reasoningContent of texts) for (const toolCalls of lists) {
    const message = { role: "assistant", content, reasoning, reasoning_content: reasoningContent, tool_calls: toolCalls };
    const replayed = JSON.parse(JSON.stringify(message)) as object;
    const result = judgeBuffered(json(), Buffer.from(completion(message)));
    assert.equal(result.kind === "pass", replayable(replayed), JSON.stringify(message));
    if (result.kind === "pass") passed += 1;
  }
  assert.ok(passed > 20 && passed < texts.length ** 3 * lists.length, "the combinations cover both outcomes");
});

void test("a choice without an index takes its position in the list, buffered and streamed", () => {
  const message = (text: string) => ({ role: "assistant", content: text });
  const body = JSON.stringify({ choices: [
    { index: 0, message: message("a"), finish_reason: "stop" }, { message: message("b"), finish_reason: "stop" }, { index: 5, message: message("c"), finish_reason: "stop" },
  ] });
  const result = judgeBuffered(json(), Buffer.from(body));
  assert.equal(result.kind, "pass");
  if (result.kind === "pass") assert.deepEqual((JSON.parse(result.body) as { choices: { index: number }[] }).choices.map((choice) => choice.index), [0, 1, 5]);
  const stream = frame({ choices: [{ index: 0, delta: { content: "a" } }, { delta: { content: "b" }, finish_reason: "stop" }, { index: 5, delta: { content: "c" } }] }) + content("", "stop") + DONE;
  const expected = rebuilt('[{"index":0,"delta":{"content":"a"},"finish_reason":null},{"index":1,"delta":{"content":"b"},"finish_reason":"stop"},{"index":5,"delta":{"content":"c"},"finish_reason":null}]')
    + choiceFrame('{"content":""}', "stop") + DONE;
  for (const size of [Infinity, 1]) assert.equal(real.sse(split(Buffer.from(stream), size)).frames, expected, `size ${size}`);
});

void test("CRLF event boundaries are accepted", () => {
  const body = frame(chunk({ content: "a" }, "stop")).replaceAll("\n", "\r\n") + DONE.replaceAll("\n", "\r\n");
  assert.equal(real.sse(split(Buffer.from(body), 4)).verdict, "complete");
});

void test("the head limits and the media type are judged before any body", () => {
  assert.equal(judgeHead(json(), "json"), null);
  assert.equal(judgeHead({ status: 200, rawHeaders: ["content-type", "text/event-stream;charset=utf-8"] }, "sse"), null);
  assert.equal(judgeHead({ status: 200, rawHeaders: ["content-type", "text/event-stream"] }, "json")?.code, "yo-response-invalid");
  assert.equal(judgeHead(json({ rawHeaders: ["Content-Type", "application/json; boundary=x"] }), "json")?.code, "yo-response-invalid");
  const small: ResponseLimits = { headerBytes: 64, headerFields: 2, totalBytes: 10, eventBytes: 10 };
  assert.equal(judgeHead(json({ rawHeaders: ["Content-Type", "application/json", "a", "b", "c", "d"] }), "json", small)?.code, "yo-response-invalid");
  assert.equal(judgeBuffered(json(), Buffer.from(completion({})), small).kind, "fail");
  const yoHead = ["Content-Type", "application/json", ...Array.from({ length: 49 }, (_, index) => [`x-yo-${index}`, "1"]).flat()];
  assert.equal(judgeHead({ status: 200, rawHeaders: yoHead }, "json"), null);
});

void test("an event of exactly the size limit completes however its delimiter is split, and one byte more fails", () => {
  const limits: ResponseLimits = { headerBytes: 64, headerFields: 2, totalBytes: 10_000, eventBytes: 160 };
  const eventOfSize = (size: number) => {
    const base = `data: ${JSON.stringify(chunk({ content: "" }))}`;
    return `data: ${JSON.stringify(chunk({ content: "a".repeat(size - base.length) }))}`;
  };
  // Two data lines: the event size is the lines joined by one newline, so the line break counts once.
  const twoLineEventOfSize = (size: number) => {
    const first = JSON.stringify(chunk({ content: "" }));
    const payload = JSON.stringify(chunk({ content: "a".repeat(size - 13 - first.length) }));
    const cut = payload.indexOf(",") + 1;
    return `data: ${payload.slice(0, cut)}\ndata: ${payload.slice(cut)}`;
  };
  for (const delimiter of ["\n\n", "\r\n\r\n", "\n\r\n"]) {
    for (let cut = 0; cut <= delimiter.length; cut += 1) {
      const judge = createSseJudge({ ...idle, limits });
      const bytes = Buffer.from(eventOfSize(160) + delimiter);
      const first = judge.push(bytes.subarray(0, 160 + cut));
      const second = judge.push(bytes.subarray(160 + cut));
      assert.equal(first.outcome === "continue" && second.outcome === "continue", true, `delimiter ${JSON.stringify(delimiter)} cut at ${cut}`);
      assert.match(first.frames + second.frames, /^data: .*\n\n$/u);
    }
    const unterminated = createSseJudge({ ...idle, limits }).push(Buffer.from(eventOfSize(161)));
    assert.equal(typeof unterminated.outcome === "object" && unterminated.outcome.kind, "fail", "a line past the limit fails before its newline arrives");
    const over = createSseJudge({ ...idle, limits }).push(Buffer.from(eventOfSize(161) + delimiter));
    assert.equal(typeof over.outcome === "object" && over.outcome.kind, "fail");
    const exact = createSseJudge({ ...idle, limits }).push(Buffer.from(twoLineEventOfSize(160) + delimiter));
    assert.equal(exact.outcome, "continue", "a two-line event of exactly the limit");
    const overTwo = createSseJudge({ ...idle, limits }).push(Buffer.from(twoLineEventOfSize(161) + delimiter));
    assert.equal(typeof overTwo.outcome === "object" && overTwo.outcome.kind, "fail", "a two-line event one byte over");
  }
});

void test("blank lines between events, a leading newline and an LF line before a CRLF blank line are all accepted", () => {
  const body = `\n: keepalive\n\n\n${frame(chunk({ content: "a" }, "stop")).replace(/\n\n$/u, "\n\r\n")}\n${DONE}`;
  const outcome = real.sse(split(Buffer.from(body), 3));
  assert.equal(outcome.verdict, "complete");
  assert.equal(outcome.frames, choiceFrame('{"content":"a"}', "stop") + DONE);
});

void test("multi-byte content split at every byte arrives whole", () => {
  const outcome = real.sse(split(Buffer.from(content("é€😀", "stop") + DONE), 1));
  assert.equal(outcome.verdict, "complete");
  assert.equal(outcome.frames, choiceFrame('{"content":"é€😀"}', "stop") + DONE);
});

void test("an upstream that closes after the deadline is a timeout, not a malformed response", () => {
  let now = 0;
  const judge = createSseJudge({ now: () => now, idleMilliseconds: 1_000, absoluteMilliseconds: 5_000 });
  judge.push(Buffer.from(content("a")));
  now = 1_000;
  const closed = judge.end().outcome;
  assert.deepEqual(typeof closed === "object" && [closed.kind, closed.code], ["abort", "yo-timeout"]);
});

// A finished stream of exactly the requested size, so a limit can sit on either side of its last byte.
const streamOfSize = (size: number): string => {
  const base = content("", "stop") + DONE;
  return content("a".repeat(size - base.length), "stop") + DONE;
};

void test("the total cap counts the same bytes however the stream is split: up to the terminating event, nothing after it", () => {
  const stream = streamOfSize(120);
  const tail = ": ".padEnd(106, "x") + "\n\n";
  for (const [label, limit, verdict] of [["at the limit", 120, "complete"], ["one byte under", 119, ABORT]] as const) {
    const limits: ResponseLimits = { headerBytes: 64, headerFields: 2, totalBytes: limit, eventBytes: 200 };
    const bytes = Buffer.from(stream + tail);
    const whole = drive(createSseJudge({ ...idle, limits }), [bytes]);
    assert.equal(whole.verdict, verdict, label);
    for (let cut = 0; cut <= bytes.length; cut += 1) assert.deepEqual(drive(createSseJudge({ ...idle, limits }), [bytes.subarray(0, cut), bytes.subarray(cut)]), whole, `${label}, cut at ${cut}`);
    for (const size of [1, 2, 7, 64]) assert.deepEqual(drive(createSseJudge({ ...idle, limits }), split(bytes, size)), whole, `${label}, size ${size}`);
  }
});

void test("the total cap also counts a line that has not ended yet", () => {
  const limits: ResponseLimits = { headerBytes: 64, headerFields: 2, totalBytes: 100, eventBytes: 200 };
  const outcome = createSseJudge({ ...idle, limits }).push(Buffer.from(`data: ${"a".repeat(100)}`)).outcome;
  assert.equal(typeof outcome === "object" && outcome.kind, "fail");
});

void test("the total response cap fails a stream that keeps sending valid events", () => {
  const limits: ResponseLimits = { headerBytes: 64, headerFields: 2, totalBytes: 200, eventBytes: 200 };
  const judge = createSseJudge({ ...idle, limits });
  assert.equal(judge.push(Buffer.from(content("a"))).outcome, "continue");
  assert.equal(judge.push(Buffer.from(content("b"))).outcome, "continue");
  const over = judge.push(Buffer.from(content("c"))).outcome;
  assert.equal(typeof over === "object" && over.kind, "abort");
});

void test("silence and total time end a stream as a timeout on a stepped clock, as a failure before content and an abort after", () => {
  let now = 0;
  const options = { now: () => now, idleMilliseconds: 1_000, absoluteMilliseconds: 5_000 };
  const early = createSseJudge(options);
  now = 999;
  assert.equal(early.check().outcome, "continue");
  now = 1_000;
  const failed = early.check().outcome;
  assert.deepEqual(typeof failed === "object" && [failed.kind, failed.code], ["fail", "yo-timeout"]);
  now = 0;
  const running = createSseJudge(options);
  assert.equal(running.push(Buffer.from(content("a"))).outcome, "continue");
  for (now = 900; now <= 4_500; now += 900) assert.equal(running.push(Buffer.from(": still here\n\n")).outcome, "continue");
  now = 5_400;
  const aborted = running.push(Buffer.from(content("b"))).outcome;
  assert.deepEqual(typeof aborted === "object" && [aborted.kind, aborted.code], ["abort", "yo-timeout"]);
  assert.equal(running.end().outcome, aborted);
});

// Seeded so a failing run replays; the generator and the split are both drawn from it.
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// One generated event: the bytes sent, and what the judge must do with it, written independently of the judge.
// "later" marks frames where the same call has already appeared: id and type are omitted because the first ones win.
type Step = Readonly<{ text: string; kind: "frame" | "quiet" | "finish" | "done" | "bad"; frame: string; later?: string }>;
const UNKNOWN = "UPSTREAM_ONLY_MEMBER";

void test("property: whatever the split, a generated stream gives exactly the frames and verdict built from what its events emitted", () => {
  const next = seeded(20261020);
  const choose = <Item,>(items: readonly Item[]): Item => items[Math.floor(next() * items.length)]!;
  const render = (payload: string): string => {
    const cut = payload.indexOf(",") + 1;
    return choose([
      `data: ${payload}`, `data:${payload}`, `data: ${payload.slice(0, cut)}\ndata: ${payload.slice(cut)}`,
      `id: 3\nretry: 5\nevent: message\ndata: ${payload}`,
    ]);
  };
  const frameStep = (payload: unknown, expected: string, kind: "frame" | "finish" = "frame"): Step => ({ text: render(JSON.stringify(payload)), kind, frame: expected });
  const makers: readonly (() => Step)[] = [
    () => { const value = choose(["a", "é€", "😀", "", " x "]); return frameStep(chunk({ content: value }, null, { x_diagnostic: UNKNOWN }), choiceFrame(`{"content":${JSON.stringify(value)}}`, null)); },
    () => frameStep(chunk({ reasoning_content: "r" }, null, { x_diagnostic: UNKNOWN }), choiceFrame('{"reasoning_content":"r"}', null)),
    () => ({ ...frameStep(chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "" }, x: UNKNOWN }] }), choiceFrame('{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read","arguments":""}}]}', null)), later: choiceFrame('{"tool_calls":[{"index":0,"function":{"name":"read","arguments":""}}]}', null) }),
    () => frameStep({ choices: [], usage: { total_tokens: 1, extra: 5 } }, rebuilt("[]", ',"usage":{"total_tokens":1}')),
    () => frameStep(chunk({}, "stop"), choiceFrame("{}", "stop"), "finish"),
    () => frameStep(chunk({}, "stop"), choiceFrame("{}", "stop"), "finish"),
    () => ({ text: ": keepalive", kind: "quiet", frame: "" }),
    () => ({ text: "data: [DONE]", kind: "done", frame: DONE }),
    () => ({ text: "data: [DONE]", kind: "done", frame: DONE }),
    () => ({ text: choose(["data: not json", "event: error\ndata: {}", "bogus: 1", "data: a\rb", "event: custom\ndata: {}", `data: ${JSON.stringify({ choices: [], usage: { error: UNKNOWN } })}`,
      `event: error\nevent: message\ndata: ${JSON.stringify(chunk({ content: "a" }))}`, `event: message\nevent: error\ndata: ${JSON.stringify(chunk({ content: "a" }))}`]), kind: "bad", frame: "" }),
  ];
  const fail = (frames: string): Readonly<{ frames: string; verdict: string }> => ({ frames, verdict: frames === "" ? INVALID : ABORT });
  const expectation = (steps: readonly Step[]): Readonly<{ frames: string; verdict: string }> => {
    let frames = "";
    let finished = false;
    let calledBefore = false;
    for (const step of steps) {
      if (step.kind === "bad") return fail(frames);
      if (step.kind === "done") return finished ? { frames: frames + step.frame, verdict: "complete" } : fail(frames);
      frames += calledBefore && step.later !== undefined ? step.later : step.frame;
      calledBefore ||= step.later !== undefined;
      finished ||= step.kind === "finish";
    }
    return fail(frames);
  };
  let completed = 0;
  let failed = 0;
  for (let run = 0; run < 400; run += 1) {
    const steps = Array.from({ length: 1 + Math.floor(next() * 7) }, () => choose(makers)());
    let body = choose(["", "\n", ""]);
    for (const step of steps) body += step.text + choose(["\n\n", "\r\n\r\n", "\n\r\n"]) + choose(["", "", "\n", "\r\n"]);
    if (next() < 0.2) body += 'data: {"choices":[';
    const bytes = Buffer.from(body);
    const cuts = [...new Set(Array.from({ length: Math.floor(next() * 6) }, () => Math.floor(next() * (bytes.length + 1))))].sort((left, right) => left - right);
    const bounds = [0, ...cuts, bytes.length];
    const pieces = bounds.slice(0, -1).map((from, position) => bytes.subarray(from, bounds[position + 1]));
    const expected = expectation(steps);
    for (const outcome of [real.sse([bytes]), real.sse(pieces)]) {
      assert.equal(outcome.verdict, expected.verdict, `run ${run}: ${JSON.stringify(body)} cut at ${cuts.join(",")}`);
      assert.equal(outcome.frames, expected.frames, `run ${run}: ${JSON.stringify(body)} cut at ${cuts.join(",")}`);
      assert.equal(outcome.surface.includes(UNKNOWN), false, `run ${run}`);
    }
    if (expected.verdict === "complete") completed += 1;
    else failed += 1;
  }
  // A generator that only ever fails, or only ever passes, would make the equalities above empty.
  assert.ok(completed >= 20 && failed >= 20, `completed ${completed}, failed ${failed}`);
});
