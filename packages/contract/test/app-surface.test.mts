import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as appSurface from "../src/app-surface.ts";
import { parseAppAgentAction } from "../src/fleet/app-agent-wire.ts";

const { APP_KEY_PREFIX, APP_SURFACE_CONTRACT_VERSION, APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS, buildAppSurfaceJsonSchemas } = appSurface;

const fixtureRoot = new URL("../../../docs/app-surface-v1/", import.meta.url);
type Fixtures = {
  license: string; valid: Record<string, unknown[]>; invalid: Record<string, unknown[]>;
};
const readFixtures = (name: string) => JSON.parse(readFileSync(new URL(name, fixtureRoot), "utf8")) as Fixtures;
const fixtures = readFixtures("conformance-fixtures.json"), photos = readFixtures("photo-fixtures.json");

void test("HTTP errors have exactly the specified statuses", () => {
  assert.deepEqual(APP_SURFACE_HTTP_ERRORS, {
    validation_failed: 400, unsupported_contract_version: 400, invalid_api_key: 401,
    corpus_not_granted: 403, not_found: 404, method_not_allowed: 405,
    definition_mismatch: 409, turn_in_progress: 409, idempotency_conflict: 409, tool_result_conflict: 409,
    tool_call_closed: 409, question_closed: 409, cursor_expired: 410,
    payload_too_large: 413, rate_limited: 429, worker_node_offline: 503,
    claude_route_unavailable: 503, internal_error: 500,
  });
});

void test("conformance fixtures accept valid wire values and reject invalid values", () => {
  assert.equal(APP_KEY_PREFIX, "hwapp_v1_");
  assert.equal(APP_SURFACE_CONTRACT_VERSION, "1");
  assert.deepEqual(Object.fromEntries(Object.entries(APP_SURFACE_SCHEMAS).map(([name, schema]) => [name, schema.type])), {
    appDefinition: "object", appUserId: "string", capabilities: "object", createConversationRequest: "object",
    conversation: "object", conversationList: "object", deleteConversationResponse: "object", createTurnRequest: "object",
    createTurnResponse: "object", event: "union", eventEnvelope: "object", eventsRequest: "object", eventsResponse: "object",
    toolResultRequest: "union", toolResultResponse: "object", questionAnswerRequest: "union", questionAnswerResponse: "object",
    stopResponse: "object", corpusSearchRequest: "object", corpusDocRequest: "object", corpusListRequest: "object",
    corpusSearchResponse: "object", corpusDocResponse: "object", corpusListResponse: "object", httpError: "object",
  });
  assert.equal(fixtures.license, "MIT");
  assert.equal(photos.license, "MIT");
  assert.match(readFileSync(new URL("LICENSE-MIT", fixtureRoot), "utf8"), /MIT License/u);
  assert.deepEqual(Object.keys(fixtures.valid).sort(), Object.keys(APP_SURFACE_SCHEMAS).sort());
  assert.deepEqual(Object.fromEntries(Object.entries(fixtures.invalid).map(([name, examples]) => [name, examples.length])), {
    appUserId: 7, capabilities: 4, createConversationRequest: 1, appDefinition: 3,
    conversation: 2, createTurnRequest: 1, event: 2, corpusSearchRequest: 4, questionAnswerRequest: 3, httpError: 2,
  });
  assert.deepEqual(Object.fromEntries(Object.entries(photos.valid).map(([name, examples]) => [name, examples.length])), {
    appDefinition: 1, capabilities: 1, createTurnRequest: 1,
  });
  assert.deepEqual(Object.fromEntries(Object.entries(photos.invalid).map(([name, examples]) => [name, examples.length])), {
    appDefinition: 1, capabilities: 1, createTurnRequest: 3,
  });
  for (const group of [fixtures, photos]) for (const kind of ["valid", "invalid"] as const) {
    for (const [name, examples] of Object.entries(group[kind])) {
      const schema = APP_SURFACE_SCHEMAS[name as keyof typeof APP_SURFACE_SCHEMAS];
      assert.ok(schema, name);
      assert.ok(examples.length, name);
      for (const value of examples) assert.equal(schema.safeParse(value).success, kind === "valid", name);
    }
  }
});

void test("text-only definitions round-trip without adding image settings", () => {
  for (const example of fixtures.valid.appDefinition!.slice(0, 3)) {
    const definition = APP_SURFACE_SCHEMAS.appDefinition.parse(example);
    assert.equal(Object.hasOwn(definition, "images"), false);
    assert.equal(JSON.stringify(definition), JSON.stringify(example));
  }
});

void test("turn images preserve the decoded byte limit on HTTP and worker payloads", () => {
  const image = (size: number) => {
    const bytes = Buffer.alloc(size);
    bytes.set([0xff, 0xd8, 0xff]);
    return { mediaType: "image/jpeg", data: bytes.toString("base64") };
  };
  const maxBytes = 1024 * 1024;
  const images = [image(maxBytes)];
  const request = { clientMessageId: "message", text: "", images };
  const payload = { conversationId: "chat", turnId: "turn", workerGeneration: 1,
    definition: fixtures.valid.appDefinition![0], questions: true, text: request.text, images };
  assert.deepEqual(APP_SURFACE_SCHEMAS.createTurnRequest.parse(request).images, images);
  assert.deepEqual(parseAppAgentAction("app-agent.turn.start", payload).payload, payload);
  for (const size of [maxBytes + 1, maxBytes + 3]) {
    const tooBig = [image(size)];
    const result = APP_SURFACE_SCHEMAS.createTurnRequest.safeParse({ ...request, images: tooBig });
    assert.equal(result.success, false, `Accepted ${String(size)} decoded bytes`);
    if (!result.success) assert.equal(result.error.message.includes(tooBig[0]!.data), false);
    assert.throws(() => parseAppAgentAction("app-agent.turn.start", { ...payload, images: tooBig }));
  }
});

void test("turn body budget fits four maximum images and the text allowance", () => {
  const limits = { maxCount: 4, maxBytes: 1024 * 1024 };
  assert.equal(appSurface.computeMaxTurnBodyBytes(limits, 512 * 1024), 5_856_096);
  assert.equal(appSurface.computeMaxTurnBodyBytes(limits, 4096), 5_598_048);
  assert.equal(appSurface.computeMaxTurnBodyBytes({ ...limits, maxCount: 8 }, 512 * 1024), 8 * 1024 * 1024);
});

void test("resolved photo limits include default and configured conversation budgets", () => {
  const images = { maxCount: 2, maxBytes: 100, mediaTypes: ["image/jpeg" as const] };
  for (const [settings, count, budget] of [[images, 20, 2720], [{ ...images, maxImagesPerConversation: 3 }, 3, 408]] as const) {
    assert.deepEqual(appSurface.resolveImageLimits(settings, 4096), { ...images,
      maxTurnBodyBytes: 5648, maxImagesPerConversation: count, maxEncodedImageBytesPerConversation: budget });
  }
});

void test("standalone JSON schemas match the published contract", () => {
  const source = readFileSync(new URL("schemas.json", fixtureRoot), "utf8");
  assert.equal(source, `${JSON.stringify(buildAppSurfaceJsonSchemas())}\n`);
  const schemas = JSON.parse(source) as {
    questionAnswerRequest: { anyOf: unknown }; appUserId: { minLength: number; maxLength: number; pattern: string };
    corpusSearchRequest: { properties: { query: { maxLength: number } } };
    appDefinition: { properties: { sourceHash: { maxLength: number } } };
    capabilities: { if: unknown; then: unknown; else: unknown; properties: { limits: { properties: { images: { required: string[] } } } } };
    createTurnRequest: { properties: { images: { items: { allOf: unknown; properties: { data: { pattern: string } } } } } };
  };
  assert.deepEqual(schemas, buildAppSurfaceJsonSchemas());
  assert.deepEqual(schemas.questionAnswerRequest.anyOf, [
    { type: "object", properties: { selectedIds: { minItems: 1, type: "array", items: { type: "string", minLength: 1 } } }, required: ["selectedIds"], additionalProperties: false },
    { type: "object", properties: { freeText: { type: "string", minLength: 1 } }, required: ["freeText"], additionalProperties: false },
  ]);
  assert.equal(schemas.appUserId.minLength, 1);
  assert.equal(schemas.appUserId.maxLength, 128);
  assert.equal(schemas.appUserId.pattern, String.raw`^[\x21-\x7E]{1,128}$(?![\s\S])`);
  assert.equal(schemas.corpusSearchRequest.properties.query.maxLength, 512);
  assert.equal(schemas.appDefinition.properties.sourceHash.maxLength, 128);
  assert.deepEqual(schemas.capabilities.if, { properties: { capabilities: { properties: { images: { const: true } } } } });
  assert.deepEqual(schemas.capabilities.then, { properties: { limits: { required: ["images"] } } });
  assert.deepEqual(schemas.capabilities.else, { properties: { limits: { not: { required: ["images"] } } } });
  assert.ok(schemas.capabilities.properties.limits.properties.images.required.includes("maxEncodedImageBytesPerConversation"));
  const image = schemas.createTurnRequest.properties.images.items;
  const base64 = new RegExp(image.properties.data.pattern, "u");
  assert.ok(base64.test("/9j/") && base64.test("iVBORw0KGgo="));
  assert.ok(!base64.test("/9j//x==") && !base64.test("/9j/\n"));
  assert.deepEqual(image.allOf, [
    { if: { properties: { mediaType: { const: "image/jpeg" } } }, then: { properties: { data: { pattern: "^/9j/" } } } },
    { if: { properties: { mediaType: { const: "image/png" } } }, then: { properties: { data: { pattern: "^iVBORw0KGg[opqr]" } } } },
  ]);
  const reference = readFileSync(new URL("../../../docs/app-surface-contract.md", import.meta.url), "utf8");
  for (const detail of ["X-Harborwall-Contract-Version", "Accept: application/json", "Accept: text/event-stream",
    "event: <event.type>", ": heartbeat\\n\\n", "takes precedence", "corpus/doc?path=<posix-md-path>",
    "corpus/list?pathPrefix=<optional-prefix>", "`sha256`", "`mtimeMs`", "`h1`", "`metadata`",
    "printable non-whitespace ASCII", "`0x21` to `0x7E`", "base-10 integer strings", "at least 0", "at least 1",
    "earliest retained event", "holds one JSON-encoded", "per-app cap"])
    assert.ok(reference.includes(detail), detail);
});
