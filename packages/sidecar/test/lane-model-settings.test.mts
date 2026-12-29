import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LANE_MODEL_SETTINGS_PATH, laneModelSettingsAnswerSchema, laneModelSettingsSchema, type ServerMessage } from "@cairn/contract";
import { createLaneModelSettings } from "../src/lane-model-settings.ts";
import { laneModelSettingsDisposition } from "../src/lane-model-settings-socket.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { ALLOWED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";

const fixture = laneModelSettingsSchema.parse(JSON.parse(await readFile(new URL("./fixtures/lane-model-settings.json", import.meta.url), "utf8")));

void test("lane model settings survive a host restart and reset a broken file at its current revision", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-lane-model-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "settings.json");
  const config = sidecarConfig({ authToken: VALID_TOKEN });
  let reported = true;
  const open = () => startHandshakeTestSidecar(config, {
    laneModelSettings: createLaneModelSettings(path, () => reported ? [{ gemini: ["gemini-3.8-flash"] }, { muse: [] }] : [], () => undefined),
  });
  let host = await open();
  context.after(() => closeTestSidecar(host));
  const request = (method: string, body?: object, origin = ALLOWED_ORIGIN, signedIn = true) =>
    fetch(`http://${host.address.host}:${host.address.port}${LANE_MODEL_SETTINGS_PATH}`, {
      method, headers: { origin, "content-type": "application/json", ...(signedIn ? { authorization: `Bearer ${VALID_TOKEN}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const read = async () => laneModelSettingsAnswerSchema.parse(await (await request("GET")).json());
  const missing = await read();
  assert.equal(missing.status, "not-set");
  const change = { document: fixture, revision: "unset" };
  assert.equal((await request("PUT", change, ALLOWED_ORIGIN, false)).status, 403);
  assert.equal((await request("PUT", change, UNTRUSTED_ORIGIN)).status, 403);
  const invalid = structuredClone(change);
  invalid.document.providers.gemini.starts.orchestrator = 6;
  const rejected = await request("PUT", invalid);
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: "Invalid field: document.providers.gemini.starts.orchestrator" });
  invalid.document.providers.gemini.starts.orchestrator = 5;
  invalid.document.providers.gemini.workerRetryThrough = 6;
  const retryRejected = await request("PUT", invalid);
  assert.equal(retryRejected.status, 400);
  assert.deepEqual(await retryRejected.json(), { error: "Invalid field: document.providers.gemini.workerRetryThrough" });
  const manualStep = structuredClone(change);
  manualStep.document.providers.gemini.steps[1]!.neverByItself = true;
  await context.test("the operator can save a manual step below the worker retry ceiling", async () => {
    assert.equal((await request("PUT", manualStep)).status, 200);
  });
  const saved = await read();
  assert.equal(saved.status, "fresh");
  assert.equal(saved.savedBy, "Operator");
  assert.deepEqual(saved.document, manualStep.document);
  await context.test("only a reported provider list can mark a model as not offered", () => {
    assert.deepEqual(new Set(saved.notOffered), new Set([
      { provider: "gemini", model: "gemini-4-neon" },
      { provider: "muse", model: "muse-wonder-full-1.0" },
    ]));
  });
  await closeTestSidecar(host);
  reported = false;
  host = await open();
  const restarted = await read();
  assert.equal(restarted.status, "fresh");
  assert.equal(restarted.revision, saved.revision);
  assert.deepEqual(restarted.document, manualStep.document);
  assert.deepEqual(restarted.notOffered, []);
  await writeFile(path, "{broken", "utf8");
  const broken = await read();
  assert.equal(broken.status, "unreadable");
  assert.ok(broken.revision);
  assert.equal((await request("DELETE", { revision: saved.revision, document: null })).status, 409);
  assert.equal((await request("DELETE", { revision: broken.revision, document: null }, UNTRUSTED_ORIGIN)).status, 403);
  assert.equal((await request("DELETE", { revision: broken.revision, document: null })).status, 200);
  assert.equal((await read()).status, "not-set");
  await context.test("the operator cannot save Neon at max effort", async () => {
    const unsupported = structuredClone(change);
    unsupported.document.providers.gemini.steps[5]!.effort = "max";
    const response = await request("PUT", unsupported);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid field: document.providers.gemini.steps.5.effort" });
    assert.equal((await read()).status, "not-set");
  });
});

void test("an unexpected model settings route error is reported before the HTTP 503", async context => {
  const failure = new Error("Settings read failed");
  const errors: unknown[] = [];
  const store = createLaneModelSettings("unused", () => [], error => errors.push(error));
  const host = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), {
    laneModelSettings: { ...store, read: () => Promise.reject(failure) },
  });
  context.after(() => closeTestSidecar(host));
  const response = await fetch(`http://${host.address.host}:${host.address.port}${LANE_MODEL_SETTINGS_PATH}`, {
    headers: { authorization: `Bearer ${VALID_TOKEN}` },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Model settings unavailable" });
  assert.deepEqual(errors, [failure]);
});

void test("the named director can save and an ordinary lane can only read model settings", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-director-model-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = createLaneModelSettings(join(directory, "settings.json"), () => [], () => undefined);
  const disposition = laneModelSettingsDisposition(store, (_context, paneId) => paneId === "director"
    ? { name: "Crew director", ref: { kind: "cairn", node: "member", value: "director" } }
    : { refused: "not-the-director" });
  assert.equal(disposition.kind, "handler");
  const ask = async (operation: Parameters<typeof disposition.handle>[0]["operation"]) => {
    const reply = Promise.withResolvers<ServerMessage>();
    await disposition.handle({ type: "lane-model-settings.request", requestId: "request", operation }, {
      laneNodeId: "member", laneAskOwner: "owner", revoked: new AbortController().signal,
      laneCredentialCurrent: () => true, send: reply.resolve,
    } as unknown as RouterHandlerContext);
    const message = await reply.promise;
    assert.equal(message.type, "lane-model-settings.result");
    return laneModelSettingsAnswerSchema.parse(JSON.parse(message.answer));
  };
  const change = JSON.stringify({ revision: "unset", document: fixture });
  assert.equal((await ask({ op: "write", paneId: "worker", change })).status, "unreadable");
  assert.equal((await ask({ op: "read" })).status, "not-set");
  const saved = await ask({ op: "write", paneId: "director", change });
  assert.equal(saved.status, "fresh");
  assert.equal(saved.savedBy, "Crew director");
  assert.equal((await ask({ op: "read" })).status, "fresh");
});
