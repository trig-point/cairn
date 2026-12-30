import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_LANE_MODEL_SETTINGS, LANE_MODEL_SETTINGS_PATH, LOCAL_SIGN_IN_HEADER, laneModelSettingsAnswerSchema, type ServerMessage } from "@cairn/contract";
import { createLaneModelSettings } from "../src/lane-model-settings.ts";
import { laneModelSettingsDisposition } from "../src/lane-model-settings-socket.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { closeTestSidecar, localPageCredentials, startLocalSignInTestSidecar, UNTRUSTED_ORIGIN, VALID_TOKEN } from "./helpers.mts";

const fixture = DEFAULT_LANE_MODEL_SETTINGS;

void test("lane model settings survive a host restart and reset a broken file at its current revision", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-lane-model-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "settings.json");
  let reported = true;
  const open = () => startLocalSignInTestSidecar(context, {
    laneModelSettings: createLaneModelSettings(path, () => reported ? [{ gemini: ["gemini-3.8-flash"] }, { muse: [] }] : [], () => undefined),
  });
  let host = await open();
  let credentials = await localPageCredentials(host.address.port, VALID_TOKEN);
  const request = (method: string, body?: object, origin = credentials.origin, auth = { [LOCAL_SIGN_IN_HEADER]: credentials.signIn } as Record<string, string>) =>
    fetch(credentials.origin + LANE_MODEL_SETTINGS_PATH, {
      method, headers: { origin, "content-type": "application/json", ...auth },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const read = async () => laneModelSettingsAnswerSchema.parse(await (await request("GET")).json());
  const missing = await read();
  assert.equal(missing.status, "not-set");
  const change = { document: fixture, revision: "unset" };
  for (const headers of [{}, { authorization: `Bearer ${VALID_TOKEN}` }]) {
    assert.equal((await request("GET", undefined, credentials.origin, headers)).status, 403);
    assert.equal((await request("PUT", change, credentials.origin, headers)).status, 403);
  }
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
    // Test contract corrected because: DEFAULT_LANE_MODEL_SETTINGS now starts Muse on muse-ember-1.1.
    assert.deepEqual(new Set(saved.notOffered), new Set([
      { provider: "gemini", model: "gemini-4-neon" },
      { provider: "muse", model: "muse-ember-1.1" },
    ]));
  });
  await closeTestSidecar(host);
  reported = false;
  host = await open();
  credentials = await localPageCredentials(host.address.port, VALID_TOKEN);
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
  const host = await startLocalSignInTestSidecar(context, {
    laneModelSettings: { ...store, read: () => Promise.reject(failure) },
  });
  const { origin, signIn } = await localPageCredentials(host.address.port, VALID_TOKEN);
  const response = await fetch(origin + LANE_MODEL_SETTINGS_PATH, {
    headers: { [LOCAL_SIGN_IN_HEADER]: signIn },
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

void test("a saved Muse line in Settings stays as saved when defaults change", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-saved-muse-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "settings.json");
  const savedLine = {
    steps: [{ model: "muse-wonder-full-1.0", effort: "high" }],
    starts: { helper: 0, normal: 0, hard: 0, orchestrator: 0 },
    workerRetryThrough: 0,
  };
  const savedDocument = { ...fixture, providers: { ...fixture.providers, muse: savedLine } };
  await writeFile(path, JSON.stringify({
    document: savedDocument,
    savedBy: "Operator",
    savedAt: "2026-12-28T20:00:00.000Z",
    saveId: "11111111-1111-4111-8111-111111111111",
  }), "utf8");
  const store = createLaneModelSettings(path, () => [], () => undefined);
  const answer = await store.read();
  assert.equal(answer.status, "fresh");
  assert.deepEqual(answer.document.providers.muse, savedLine);
});
