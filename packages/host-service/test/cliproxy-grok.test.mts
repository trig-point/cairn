import assert from "node:assert/strict";
import test from "node:test";
import { createCliproxyGrok } from "../src/cliproxy-grok.ts";
import type { CliproxyManagement } from "../src/cliproxy-management.ts";

function balancer() {
  const file: Record<string, unknown> = { type: "xai", auth_kind: "oauth", sub: "fixture-subject" };
  const row = { name: "xai-fixture@example.invalid.json", provider: "xai", account_type: "oauth", status: "active" };
  let files = [row];
  let forced = false;
  let endpoints: unknown = [];
  const etag = '"config"';
  const faults = { collision: false, ignoreGuard: false, dropFields: false, keepFile: false };
  let patches = 0;
  const manage: CliproxyManagement = request => new Promise(resolve => { resolve(answer(request)); });
  const answer = (request: Parameters<CliproxyManagement>[0]) => {
    const ok = (value: unknown) => ({ status: 200, body: JSON.stringify(value), etag });
    if (request.path === "/config/api-keys") {
      return ok({ "openai-compatibility": endpoints, gemini: faults.collision ? [{ prefix: "paid-grok" }] : [] });
    }
    if (request.path === "/config/routing/force-model-prefix") {
      if (request.method === "PUT") forced = request.body === true;
      return ok(forced);
    }
    if (request.path === "/config/api-keys/openai-compatibility" && request.method === "PUT") {
      if (!faults.ignoreGuard) endpoints = request.body;
      return ok({});
    }
    if (request.path === "/credentials") return ok({ files });
    if (request.path.startsWith("/credentials/download?")) return ok(file);
    if (request.path === "/credentials/fields" && request.method === "PATCH") {
      assert.equal(forced, true);
      assert.ok(Array.isArray(endpoints) && endpoints.length === 1);
      patches += 1;
      const { name, ...fields } = request.body;
      assert.equal(name, row.name);
      if (!faults.dropFields) Object.assign(file, fields);
      return ok({});
    }
    if (request.method === "DELETE" && request.path.startsWith("/credentials?")) {
      if (!faults.keepFile) files = [];
      return ok({});
    }
    throw new Error("Unexpected management request");
  };
  return { grok: createCliproxyGrok(manage), file, row, faults, patches: () => patches,
    duplicate: () => { files.push({ ...row, name: "xai-second.json" }); } };
}

void test("Grok claim reads back all fields and keeps its handle across refresh and repeat", async () => {
  const { grok, file, faults, patches } = balancer();
  const before = await grok.list();
  assert.equal(before.status, "grok");
  assert.equal(before.accountState, "grok-not-claimed");
  assert.doesNotMatch(JSON.stringify(before), /fixture/);
  faults.dropFields = true;
  assert.deepEqual(await grok.claim(), { status: "unconfirmed" });
  faults.dropFields = false;
  assert.deepEqual(await grok.claim(), { status: "done", handle: before.handle });
  assert.equal(file.prefix, "paid-grok");
  assert.equal(file.request_retry, 0);
  assert.equal(file.disable_cooling, true);
  file.access_token = "refreshed";
  assert.deepEqual(await grok.list(), { ...before, accountState: "active" });
  assert.deepEqual(await grok.claim(), { status: "done", handle: before.handle });
  assert.equal(patches(), 2);
});

void test("Grok claim refuses a conflicting group or a guard that did not stick", async () => {
  const { grok, faults, patches } = balancer();
  faults.collision = true;
  assert.deepEqual(await grok.claim(), { status: "grok-unavailable", reason: "grok-prefix-taken" });
  faults.collision = false;
  faults.ignoreGuard = true;
  assert.notEqual((await grok.claim()).status, "done");
  assert.equal(patches(), 0);
});

void test("Grok list distinguishes inactive, missing identity, and duplicate sign-ins", async () => {
  const { grok, file, row, duplicate } = balancer();
  row.status = "disabled";
  const inactive = await grok.list();
  assert.equal(inactive.status, "grok");
  assert.equal(inactive.accountState, "grok-inactive");
  delete file.sub;
  assert.deepEqual(await grok.list(), { status: "grok-unavailable", reason: "grok-identity-missing" });
  duplicate();
  assert.deepEqual(await grok.list(), { status: "unavailable", reason: "duplicate-account" });
});

void test("Grok removal requires the credential to disappear on readback", async () => {
  const { grok, faults } = balancer();
  const before = await grok.list();
  assert.equal(before.status, "grok");
  faults.keepFile = true;
  assert.deepEqual(await grok.remove(before.handle), { status: "unconfirmed" });
  faults.keepFile = false;
  assert.deepEqual(await grok.remove(before.handle), { status: "done" });
  assert.deepEqual(await grok.list(), { status: "unavailable", reason: "no-login" });
});
