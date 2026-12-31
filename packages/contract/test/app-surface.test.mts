import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { APP_KEY_PREFIX, APP_SURFACE_CONTRACT_VERSION, APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS, buildAppSurfaceJsonSchemas } from "../src/app-surface.ts";

const fixtureRoot = new URL("../../../docs/app-surface-v1/", import.meta.url);
const fixtures = JSON.parse(readFileSync(new URL("conformance-fixtures.json", fixtureRoot), "utf8")) as {
  license: string; valid: Record<string, unknown[]>; invalid: Record<string, unknown[]>;
};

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
  assert.match(readFileSync(new URL("LICENSE-MIT", fixtureRoot), "utf8"), /MIT License/u);
  for (const [name, examples] of Object.entries(fixtures.valid)) {
    const schema = APP_SURFACE_SCHEMAS[name as keyof typeof APP_SURFACE_SCHEMAS];
    assert.ok(schema, name);
    assert.ok(examples.length, name);
    for (const value of examples) assert.equal(schema.safeParse(value).success, true, name);
  }
  assert.deepEqual(Object.keys(fixtures.valid).sort(), Object.keys(APP_SURFACE_SCHEMAS).sort());
  assert.deepEqual(Object.fromEntries(Object.entries(fixtures.invalid).map(([name, examples]) => [name, examples.length])), {
    appUserId: 7, capabilities: 4, createConversationRequest: 1, appDefinition: 3,
    conversation: 2, createTurnRequest: 1, event: 2, corpusSearchRequest: 4, questionAnswerRequest: 3, httpError: 2,
  });
  for (const [name, examples] of Object.entries(fixtures.invalid)) {
    const schema = APP_SURFACE_SCHEMAS[name as keyof typeof APP_SURFACE_SCHEMAS];
    assert.ok(schema, name);
    assert.ok(examples.length, name);
    for (const value of examples) assert.equal(schema.safeParse(value).success, false, name);
  }
});

void test("standalone JSON schemas match the published contract", () => {
  const source = readFileSync(new URL("schemas.json", fixtureRoot), "utf8");
  assert.equal(source, `${JSON.stringify(buildAppSurfaceJsonSchemas())}\n`);
  const schemas = JSON.parse(source) as {
    questionAnswerRequest: { anyOf: unknown }; appUserId: { minLength: number; maxLength: number; pattern: string };
    corpusSearchRequest: { properties: { query: { maxLength: number } } };
    appDefinition: { properties: { sourceHash: { maxLength: number } } };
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
  const reference = readFileSync(new URL("../../../docs/app-surface-contract.md", import.meta.url), "utf8");
  for (const detail of ["X-Harborwall-Contract-Version", "Accept: application/json", "Accept: text/event-stream",
    "event: <event.type>", ": heartbeat\\n\\n", "takes precedence", "corpus/doc?path=<posix-md-path>",
    "corpus/list?pathPrefix=<optional-prefix>", "`sha256`", "`mtimeMs`", "`h1`", "`metadata`",
    "printable non-whitespace ASCII", "`0x21` to `0x7E`", "base-10 integer strings", "at least 0", "at least 1",
    "earliest retained event", "holds one JSON-encoded", "per-app cap"])
    assert.ok(reference.includes(detail), detail);
});
