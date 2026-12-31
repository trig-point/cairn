import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { APP_SURFACE_HTTP_ERRORS, appSurfaceSchemas, buildAppSurfaceJsonSchemas } from "../src/app-surface.ts";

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
    claude_route_unavailable: 503,
  });
});

void test("conformance fixtures accept valid wire values and reject invalid values", () => {
  assert.equal(fixtures.license, "MIT");
  assert.match(readFileSync(new URL("LICENSE-MIT", fixtureRoot), "utf8"), /MIT License/u);
  for (const [name, examples] of Object.entries(fixtures.valid)) {
    const schema = appSurfaceSchemas[name as keyof typeof appSurfaceSchemas];
    assert.ok(schema, name);
    assert.ok(examples.length, name);
    for (const value of examples) assert.equal(schema.safeParse(value).success, true, name);
  }
  assert.deepEqual(Object.keys(fixtures.valid).sort(), Object.keys(appSurfaceSchemas).sort());
  assert.deepEqual(Object.fromEntries(Object.entries(fixtures.invalid).map(([name, examples]) => [name, examples.length])), {
    appUserId: 2, capabilities: 3, createConversationRequest: 1, appDefinition: 2,
    conversation: 2, createTurnRequest: 1, event: 1, corpusSearchRequest: 3,
  });
  for (const [name, examples] of Object.entries(fixtures.invalid)) {
    const schema = appSurfaceSchemas[name as keyof typeof appSurfaceSchemas];
    assert.ok(schema, name);
    assert.ok(examples.length, name);
    for (const value of examples) assert.equal(schema.safeParse(value).success, false, name);
  }
});

void test("standalone JSON schemas match the published contract", () => {
  assert.deepEqual(JSON.parse(readFileSync(new URL("schemas.json", fixtureRoot), "utf8")), buildAppSurfaceJsonSchemas());
});
