import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  defaultReviewModelSettings, LOCAL_SIGN_IN_HEADER, REVIEW_MODEL_SETTINGS_PATH,
  reviewModelSettingsAnswerSchema, type LaunchModels, type ServerMessage,
} from "@cairn/contract";
import { createReviewModelSettings } from "../src/review-model-settings.ts";
import { reviewModelSettingsDisposition } from "../src/review-model-settings-socket.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { localPageCredentials, startLocalSignInTestSidecar, TEST_HANG_CEILING_MILLISECONDS, VALID_TOKEN } from "./helpers.mts";
async function settingsPath(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-review-settings-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "settings.json");
}

void test("page and director saves share one revision and queued directors must still be named", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const path = await settingsPath(context);
  let releaseGateway = () => {};
  const firstGate = Promise.withResolvers<void>();
  let gatewayEntered: typeof firstGate | undefined = firstGate;
  const store = createReviewModelSettings(path, () => named ? [] : [{ codex: [] }], async () => {
    const gate = gatewayEntered;
    if (gate !== undefined) {
      gatewayEntered = undefined;
      gate.resolve();
      await new Promise<void>(resolve => { releaseGateway = resolve; });
    }
    return undefined;
  }, assert.fail);
  const host = await startLocalSignInTestSidecar(context, { reviewModelSettings: store });
  const { origin, signIn } = await localPageCredentials(host.address.port, VALID_TOKEN);
  const url = origin + REVIEW_MODEL_SETTINGS_PATH;
  const page = (body: object) => fetch(url, { method: "PUT",
    headers: { origin, "content-type": "application/json", [LOCAL_SIGN_IN_HEADER]: signIn },
    body: JSON.stringify(body) });
  assert.equal((await fetch(url)).status, 403);
  let named = true;
  const directorChecked = Promise.withResolvers<void>();
  const disposition = reviewModelSettingsDisposition(store, (_context, paneId) => {
    if (!named || paneId !== "director") return { refused: "not-the-director" };
    directorChecked.resolve();
    return { name: "Crew director", ref: { kind: "cairn", node: "member", value: "director" } };
  });
  assert.equal(disposition.kind, "handler");
  const socket = async (change: object, paneId = "director") => {
    const reply = Promise.withResolvers<ServerMessage>();
    await disposition.handle({
      type: "review-model-settings.request", requestId: "request", operation: { op: "write", paneId, change: JSON.stringify(change) },
    }, { laneNodeId: "member", laneAskOwner: "owner", revoked: new AbortController().signal,
      laneCredentialCurrent: () => true, send: reply.resolve } as unknown as RouterHandlerContext);
    const message = await reply.promise;
    assert.equal(message.type, "review-model-settings.result");
    return reviewModelSettingsAnswerSchema.parse(JSON.parse(message.answer));
  };
  const change = { revision: "unset", document: defaultReviewModelSettings() };
  assert.partialDeepStrictEqual(await socket(change, "worker"), { status: "refused", code: "denied" });
  const first = page(change);
  await firstGate.promise;
  const racing = socket(change);
  await directorChecked.promise;
  releaseGateway();
  const response = await first;
  assert.equal(response.status, 200);
  const saved = reviewModelSettingsAnswerSchema.parse(await response.json());
  assert.equal(saved.status, "fresh");
  assert.partialDeepStrictEqual(await racing, { status: "refused", code: "revision-conflict" });
  const secondGate = Promise.withResolvers<void>();
  gatewayEntered = secondGate;
  const fromDirector = socket({ ...change, revision: saved.revision });
  await secondGate.promise;
  const waiting = socket({ ...change, revision: saved.revision, document: null });
  named = false;
  releaseGateway();
  assert.partialDeepStrictEqual(await fromDirector, { status: "refused", code: "denied" });
  assert.partialDeepStrictEqual(await waiting, { status: "refused", code: "denied" });
  named = true;
  assert.partialDeepStrictEqual(await socket({ revision: saved.revision, document: null }), { status: "not-set", savedBy: "Crew director" });
});

void test("undo restores a prior document or unset across restarts, even after offers change", async context => {
  const path = await settingsPath(context);
  let reports: LaunchModels[] = [];
  let discovery = 0;
  const open = () => createReviewModelSettings(path, () => reports, () => { discovery += 1; return Promise.resolve(undefined); }, () => {});
  const author = () => "Operator";
  const document = defaultReviewModelSettings();
  const saved = (await open().write({ revision: "unset", document }, author)).body;
  assert.equal(saved.status, "fresh");
  assert.equal(saved.previous?.document, null);
  reports = [{ codex: [] }];
  const firstUndo = (await open().write({ revision: saved.revision, undo: true }, author)).body;
  assert.equal(firstUndo.status, "not-set");
  assert.deepEqual(firstUndo.previous?.document, document);
  assert.equal((await open().read()).status, "not-set");
  assert.partialDeepStrictEqual((await open().write({ revision: saved.revision, undo: true }, author)).body, { code: "revision-conflict" });
  const restored = (await open().write({ revision: firstUndo.revision, undo: true }, author)).body;
  assert.partialDeepStrictEqual(restored, { status: "fresh", document });
  assert.equal(restored.status, "fresh");
  const current = await open().read();
  assert.equal(current.status, "fresh");
  assert.ok(current.notOffered.some(row => row.provider === "codex"));
  assert.deepEqual(restored.notOffered, current.notOffered);
  const reset = (await open().write({ revision: restored.revision, document: null }, author)).body;
  assert.partialDeepStrictEqual(reset, { status: "not-set", previous: { document }, savedBy: author() });
  assert.equal(reset.status, "not-set");
  assert.partialDeepStrictEqual(await open().read(), { status: "not-set", revision: reset.revision, previous: { document } });
  assert.equal(discovery, 3);
  await writeFile(path, "{broken");
  const broken = await open().read();
  assert.equal(broken.status, "unreadable");
  assert.partialDeepStrictEqual((await open().write({ revision: broken.revision, document: null }, author)).body, { status: "refused", code: "validation" });
  assert.equal(await readFile(path, "utf8"), "{broken");
});

void test("offers distinguish Gemini efforts, Helium, gateway models and unchanged disabled rows", async context => {
  let reports: LaunchModels[] = [{ gemini: ["gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-3.8-flash-medium"] }];
  const document = defaultReviewModelSettings();
  const catalogue = document.full.filter(row => row.provider === "gateway").map(row => row.model);
  let gateway: string[] | undefined = catalogue;
  const store = createReviewModelSettings(await settingsPath(context), () => reports, () => Promise.resolve(gateway), assert.fail);
  const retired = { provider: "gemini", model: "gemini-3.8-flash", effort: "medium", on: false } as const;
  document.full.push(retired);
  const save = async (revision: string) => (await store.write({ revision, document }, () => "Operator")).body;
  const first = await save("unset");
  assert.equal(first.status, "fresh");
  reports = [{ gemini: reports[0]!.gemini!.filter(offer => !offer.startsWith(retired.model)) }];
  const kept = await save(first.revision);
  assert.equal(kept.status, "fresh");
  assert.deepEqual(kept.notOffered, [{ provider: retired.provider, model: retired.model, effort: retired.effort }]);
  assert.partialDeepStrictEqual(await store.read(), { status: "fresh", notOffered: kept.notOffered });
  reports = [{ gemini: ["gemini-4-neon-medium"] }];
  assert.partialDeepStrictEqual(await save(kept.revision), { code: "validation", list: "approach" });
  reports = [];
  gateway = undefined;
  document.full.pop();
  const without = await save(kept.revision);
  assert.equal(without.status, "fresh");
  document.full.push(retired);
  const current = await save(without.revision);
  assert.equal(current.status, "fresh");
  document.fast.push(retired);
  assert.partialDeepStrictEqual(await save(current.revision), { code: "validation", list: "fast", field: "model" });
  document.fast.pop();
  document.full.push({ provider: "gateway", model: "glm-unlisted", effort: "high", on: false });
  gateway = [...catalogue, "glm-unlisted"];
  const refused = await save(current.revision);
  assert.equal(refused.status, "refused");
  assert.match(refused.error, /glm-unlisted/u);
  document.full.pop();
  gateway = ["ember-1", "qwen3.8-2.4t-a95b"];
  assert.partialDeepStrictEqual(await save(current.revision), { code: "validation", list: "full" });
});

void test("invalid review settings return pinned-model and numeric floor refusals", async context => {
  const store = createReviewModelSettings(await settingsPath(context), () => [], () => Promise.resolve(undefined), assert.fail);
  const write = async (document: unknown) => (await store.write({ revision: "unset", document }, () => "Operator")).body;
  const defaults = defaultReviewModelSettings();
  assert.partialDeepStrictEqual(await write({ ...defaults, fast: [] }), {
    status: "refused", code: "floor", list: "fast", field: "models", required: 2, actual: 0,
  });
  assert.partialDeepStrictEqual(await write({ ...defaults, conventions: { ...defaults.conventions, model: "claude-sonnet" } }), {
    code: "validation", issues: [{ path: ["conventions", "model"], message: "Choose a pinned Claude model" }],
  });
  assert.partialDeepStrictEqual(await write({ ...defaults, fast: "invalid" }), { code: "validation", issues: [{ path: ["fast"] }] });
  assert.equal((await store.read()).status, "not-set");
});
void test("first save accepts an unchanged disabled default whose model is unavailable", async context => {
  const store = createReviewModelSettings(await settingsPath(context), () => [{ muse: ["muse-ember-1.1"] }],
    () => Promise.resolve(undefined), assert.fail);
  const document = defaultReviewModelSettings();
  const result = await store.write({ revision: "unset", document }, () => "Operator");
  assert.partialDeepStrictEqual(result.body, { status: "fresh", document });
});

void test("saved retired reviewer settings remain readable and undo restores them", async context => {
  const path = await settingsPath(context);
  const old = defaultReviewModelSettings();
  old.fast.push({ provider: "gemini", model: "gemini-4-neon", effort: "xhigh", on: true });
  old.cheap = old.cheap.map(row => row.provider === "gemini" ? { ...row, model: "gemini-4-neon", effort: "xhigh", on: true } : row);
  const savedAt = "2026-12-28T00:00:00.000Z";
  await writeFile(path, JSON.stringify({ document: old, savedBy: "Operator", savedAt,
    saveId: "a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1", previous: { document: old, savedBy: "Operator", savedAt } }));
  const store = createReviewModelSettings(path, () => [], () => Promise.resolve(undefined), () => {});
  const author = () => "Operator";
  const read = await store.read();
  assert.equal(read.status, "fresh");
  assert.deepEqual(read.document, old);
  assert.deepEqual(read.previous?.document, old);
  assert.equal(reviewModelSettingsAnswerSchema.safeParse(read).success, true);
  assert.equal((await store.write({ revision: read.revision, document: old }, author)).body.status, "refused");
  const reset = (await store.write({ revision: read.revision, document: null }, author)).body;
  assert.equal(reset.status, "not-set");
  const undo = (await store.write({ revision: reset.revision, undo: true }, author)).body;
  assert.equal(undo.status, "fresh");
  const disable = (row: typeof old.full[number]) => row.provider === "gemini" && row.model === "gemini-4-neon" && row.effort === "xhigh"
    ? { ...row, on: false } : row;
  const restored = { ...old, full: old.full.map(disable), cheap: old.cheap.map(disable), fast: old.fast.map(disable) };
  assert.deepEqual(undo.document, restored);
  const reread = await store.read();
  assert.equal(reread.status, "fresh");
  assert.deepEqual(reread.document, restored);
  assert.equal(reviewModelSettingsAnswerSchema.safeParse(reread).success, true);
  assert.equal(reviewModelSettingsAnswerSchema.safeParse({ ...reread, document: { ...restored, cheap: [] } }).success, false);
  assert.partialDeepStrictEqual((await store.write({ revision: undo.revision, document: restored }, author)).body, { status: "refused", code: "floor" });
  assert.equal((await store.write({ revision: undo.revision, document: defaultReviewModelSettings() }, author)).body.status, "fresh");
});
