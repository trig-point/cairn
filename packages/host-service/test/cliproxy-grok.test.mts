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
  const faults = { collision: false, ignoreGuard: false, dropFields: false, keepFile: false, refuseFields: false };
  const calls: string[] = [];
  const manage: CliproxyManagement = request => new Promise(resolve => { resolve(answer(request)); });
  const ok = (value: unknown) => ({ status: 200, body: JSON.stringify(value), etag });
  function patch({ name, ...fields }: Extract<Parameters<CliproxyManagement>[0], { path: "/credentials/fields" }>["body"]) {
    if (faults.refuseFields) return { status: 403, body: "" };
    if (!faults.dropFields && name === row.name) Object.assign(file, fields);
    return ok({});
  }
  const answer = (request: Parameters<CliproxyManagement>[0]) => {
    calls.push(`${request.method} ${request.path.split("?")[0]}`);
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
    if (request.path === "/credentials/fields") return patch(request.body);
    if (request.method === "DELETE" && request.path.startsWith("/credentials?")) {
      if (!faults.keepFile) files = [];
      return ok({});
    }
    throw new Error("Unexpected management request");
  };
  return { grok: createCliproxyGrok(manage), file, row, faults, calls,
    clear: () => { files = []; }, duplicate: () => { files.push({ ...row, name: "xai-second.json" }); } };
}

void test("Grok claim reads back all fields and keeps its handle across refresh and repeat", async () => {
  const { grok, file, faults, row, calls } = balancer();
  const before = await grok.list();
  assert.equal(before.status, "grok");
  assert.equal(before.accountState, "grok-not-claimed");
  assert.doesNotMatch(JSON.stringify(before), /fixture/);
  faults.dropFields = true;
  assert.deepEqual(await grok.claim(), { status: "unconfirmed" });
  faults.dropFields = false;
  calls.length = 0;
  assert.deepEqual(await grok.claim(), { status: "done", handle: before.handle });
  const fieldWrite = calls.indexOf("PATCH /credentials/fields");
  const guards = ["GET /config/api-keys", "GET /config/routing/force-model-prefix"];
  assert.deepEqual(calls.slice(fieldWrite - 4, fieldWrite - 2), guards);
  assert.deepEqual(calls.slice(-2), guards);
  assert.equal(file.prefix, "paid-grok");
  assert.equal(file.request_retry, 0);
  assert.equal(file.disable_cooling, true);
  file.access_token = "refreshed";
  row.status = "refreshing";
  assert.deepEqual(await grok.list(), { ...before, accountState: "active" });
  assert.deepEqual(await grok.claim(), { status: "done", handle: before.handle });
  assert.equal(calls.filter(call => call === "PATCH /credentials/fields").length, 1);
  for (const field of ["prefix", "request_retry", "disable_cooling"]) {
    const value = file[field];
    delete file[field];
    assert.deepEqual(await grok.list(), before, field);
    file[field] = value;
  }
});

void test("Grok claim refuses a conflicting group or a guard that did not stick", async () => {
  const { grok, faults, calls } = balancer();
  faults.collision = true;
  assert.deepEqual(await grok.claim(), { status: "grok-unavailable", reason: "grok-prefix-taken" });
  faults.collision = false;
  faults.ignoreGuard = true;
  assert.notEqual((await grok.claim()).status, "done");
  assert.ok(!calls.includes("PATCH /credentials/fields"));
});

void test("Grok claim writes nothing without exactly one account with a stable identity", async () => {
  for (const [fault, expected] of [["absent", "no-login"], ["duplicate", "duplicate-account"],
    ["missing-identity", "grok-identity-missing"]] as const) {
    const { grok, clear, duplicate, file, calls } = balancer();
    if (fault === "absent") clear();
    if (fault === "duplicate") duplicate();
    if (fault === "missing-identity") delete file.sub;
    const result = await grok.claim();
    assert.partialDeepStrictEqual(result, { reason: expected });
    assert.deepEqual(calls.filter(call => !call.startsWith("GET ")), [], fault);
  }
});

void test("Grok claim reports an explicit write refusal", async () => {
  const { grok, faults } = balancer();
  faults.refuseFields = true;
  assert.deepEqual(await grok.claim(), { status: "unavailable", reason: "write-refused" });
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
