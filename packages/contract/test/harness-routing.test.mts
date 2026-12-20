import assert from "node:assert/strict";
import { test } from "node:test";

import { claudeRouteOf, codexRouteOf } from "../src/fleet/harness-routing.ts";

const NOT_SET = { outcome: "not-set" } as const;
const UNREADABLE = { outcome: "unreadable" } as const;

void test("a Codex routing key absent at every level reads not set", () => {
  assert.deepEqual(codexRouteOf({}, undefined), NOT_SET);
  assert.deepEqual(codexRouteOf({ approval_policy: "never", model_providers: { pool: { name: "pool" } } }, undefined), NOT_SET);
  assert.deepEqual(codexRouteOf({ model_provider: "openai" }, undefined), NOT_SET);
});

void test("a selected Codex provider with no base_url reads unreadable, and one with a base_url reads it", () => {
  assert.deepEqual(codexRouteOf({ model_provider: "pool" }, undefined), UNREADABLE);
  assert.deepEqual(codexRouteOf({ model_provider: "pool", model_providers: { pool: {} } }, undefined), UNREADABLE);
  assert.deepEqual(codexRouteOf({ model_providers: { other: { base_url: "https://other" } } }, "pool"), UNREADABLE);
  assert.deepEqual(codexRouteOf({ model_provider: "constructor" }, undefined), UNREADABLE);
  assert.deepEqual(codexRouteOf({ model_provider: "pool", model_providers: { pool: { base_url: "https://pool:8443/v1" } } }, undefined),
    { outcome: "endpoint", url: "https://pool:8443/v1" });
  assert.deepEqual(codexRouteOf({ model_provider: "pool", model_providers: { other: { base_url: "https://other" } } }, "other"),
    { outcome: "endpoint", url: "https://other" });
});

void test("Claude settings read not set when the URL is absent and unreadable when a key has the wrong shape", () => {
  for (const document of [{}, { env: {} }, { env: { ANTHROPIC_AUTH_TOKEN: "private" } }, { permissions: [] }]) {
    assert.deepEqual(claudeRouteOf(document), NOT_SET, JSON.stringify(document));
  }
  for (const document of [[], { env: [] }, null, "text", { env: { ANTHROPIC_BASE_URL: 7 } }, { env: { ANTHROPIC_BASE_URL: null } }, { env: "x" }]) {
    assert.deepEqual(claudeRouteOf(document), UNREADABLE, JSON.stringify(document));
  }
  assert.deepEqual(claudeRouteOf({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3456" } }), { outcome: "endpoint", url: "http://127.0.0.1:3456" });
});
