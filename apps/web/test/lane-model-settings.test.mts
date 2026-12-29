import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LANE_MODEL_SETTINGS, LANE_MODEL_SETTINGS_UNSET, laneModelSettingsSchema,
  type LaneModelSettings, type LaneModelSettingsAnswer, type LaneModelSettingsWrite,
} from "@cairn/contract";
import {
  addProviderStep, canRemoveStep, describeSettingsDiff, isModelNotOffered, moveNewLaneProvider, moveProviderStep,
  providerEffortChoices, providerModelChoices, removeProviderStep, setProviderMark, toggleNewLaneProvider,
  toggleStepManualOnly, updateProviderStep,
} from "../src/features/settings/models/model.ts";
import {
  createHttpLaneModelSettingsTransport, createLaneModelSettingsController,
  type LaneModelSettingsSaveResult, type LaneModelSettingsTransport,
} from "../src/features/settings/models/saveQueue.ts";
import type { MachineFeed } from "../src/shared/fleet/model.ts";

const READ_AT = "2026-12-28T20:00:00.000Z";
const freshAnswer = (document: LaneModelSettings, revision: string, savedBy = "Operator"): LaneModelSettingsAnswer =>
  ({ status: "fresh", document, revision, savedAt: READ_AT, savedBy, readAt: READ_AT, notOffered: [] });
const unsetAnswer = (): LaneModelSettingsAnswer => ({ status: "not-set", revision: LANE_MODEL_SETTINGS_UNSET, readAt: READ_AT });
const fakeFeed = (overrides: Partial<MachineFeed>): MachineFeed => ({ machine: "box-1", feed: "live", ...overrides }) as MachineFeed;

void test("moving a row carries its marks and keeps non-leader starts within the automatic ceiling", () => {
  const movedDown = moveProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 4, 1);
  assert.ok(movedDown !== null);
  assert.deepEqual([movedDown.providers.gemini.starts.hard, movedDown.providers.gemini.starts.orchestrator, movedDown.providers.gemini.workerRetryThrough], [5, 4, 5]);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(movedDown));
  const ceilingMovedUp = moveProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "claude", 5, -1);
  assert.ok(ceilingMovedUp !== null);
  assert.deepEqual([ceilingMovedUp.providers.claude.workerRetryThrough, ceilingMovedUp.providers.claude.starts.orchestrator], [4, 5]);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(ceilingMovedUp));
});

void test("removing a marked row hands its marks to the nearest allowed neighbour and blocks unsafe removals", () => {
  const withManualBeforeHelper = toggleStepManualOnly(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 1)!;
  const removedHelper = removeProviderStep(withManualBeforeHelper, "gemini", 2);
  assert.ok(removedHelper !== null);
  assert.equal(removedHelper.providers.gemini.starts.helper, 2);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(removedHelper));
  const removed = removeProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 5);
  assert.ok(removed !== null);
  assert.deepEqual([removed.providers.gemini.starts.orchestrator, removed.providers.gemini.steps[5]?.neverByItself], [4, true]);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(removed));
  assert.deepEqual([canRemoveStep(DEFAULT_LANE_MODEL_SETTINGS.providers.muse, 0), removeProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "muse", 0)], [false, null]);
  assert.deepEqual([setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 6), toggleStepManualOnly(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 3)], [null, null]);
  assert.equal(toggleStepManualOnly(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 6)?.providers.gemini.steps[6]?.neverByItself, undefined);
});

void test("model and effort choices reuse machine reports, flag unoffered models, and block unsupported efforts", () => {
  const feeds = [fakeFeed({
    launchModels: { gemini: ["gemini-4-neon-high", "gemini-3.8-flash"], codex: ["gpt-6-luna"] },
    codexModelEfforts: [{ model: "gpt-6-luna", efforts: ["low", "medium"] }],
  })];
  assert.deepEqual(providerModelChoices("gemini", feeds), ["gemini-4-neon", "gemini-3.8-flash"]);
  assert.deepEqual(providerEffortChoices("gemini", "gemini-4-neon", feeds), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(providerEffortChoices("codex", "gpt-6-luna", feeds), ["low", "medium"]);
  assert.deepEqual([isModelNotOffered("codex", { model: "gpt-custom-9", effort: "high" }, feeds, []), isModelNotOffered("gemini", { model: "gemini-helium", effort: "high" }, feeds, [])], [true, false]);
  assert.equal(addProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "codex", "gpt-custom-9", "high").ok, true);
  assert.deepEqual(addProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "muse", "muse-wonder-full-1.0", "high"), { ok: false, error: "Row already exists" });
  assert.deepEqual(updateProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 5, "gemini-4-neon", "max"), { ok: false, error: "Effort not supported for this model" });
  assert.deepEqual(moveNewLaneProvider(DEFAULT_LANE_MODEL_SETTINGS, "gemini", -1)?.newLanes.providers, ["codex", "gemini", "claude", "muse"]);
  let trimmed = DEFAULT_LANE_MODEL_SETTINGS;
  for (const kind of ["claude", "gemini", "muse"] as const) trimmed = toggleNewLaneProvider(trimmed, kind)!;
  assert.equal(toggleNewLaneProvider(trimmed, "codex"), null);
});

void test("first save from not-set writes nothing on load, saves on change, and undoes with DELETE", async () => {
  const writes: LaneModelSettingsWrite[] = [];
  const rev1 = "1".repeat(64);
  const transport: LaneModelSettingsTransport = {
    read: () => Promise.resolve(unsetAnswer()),
    write: (change) => { writes.push(change); return Promise.resolve({ kind: "saved", answer: change.document === null ? unsetAnswer() : freshAnswer(change.document, rev1) }); },
  };
  const controller = createLaneModelSettingsController(transport);
  await controller.load();
  assert.deepEqual([writes.length, controller.getSnapshot().notice, controller.getSnapshot().displayed], [0, "Not saved yet", DEFAULT_LANE_MODEL_SETTINGS]);
  const firstEdit = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  await controller.save(firstEdit);
  assert.deepEqual([writes[0], controller.getSnapshot().notice, controller.getSnapshot().canUndo], [{ revision: LANE_MODEL_SETTINGS_UNSET, document: firstEdit }, "Saved", true]);
  await controller.undo();
  assert.deepEqual([writes[1], controller.getSnapshot().notice, controller.getSnapshot().canUndo], [{ revision: rev1, document: null }, "Not saved yet", false]);
});

void test("queued saves run sequentially with each answer revision and undo restores the prior document", async () => {
  const writes: LaneModelSettingsWrite[] = [];
  const gates: Array<(result: LaneModelSettingsSaveResult) => void> = [];
  const [rev1, rev2, rev3] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
  let currentRead = freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1);
  const controller = createLaneModelSettingsController({
    read: () => Promise.resolve(currentRead),
    write: (change) => new Promise((resolve) => { writes.push(change); gates.push(resolve); }),
  });
  await controller.load();
  const edit1 = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  const edit2 = setProviderMark(edit1, "gemini", "hard", 5)!;
  const firstRun = controller.save(edit1);
  const secondRun = controller.save(edit2);
  assert.deepEqual([writes.length, writes[0]?.revision], [1, rev1]);
  gates.shift()!({ kind: "saved", answer: freshAnswer(edit1, rev2) });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual([writes.length, writes[1]], [2, { revision: rev2, document: edit2 }]);
  gates.shift()!({ kind: "saved", answer: freshAnswer(edit2, rev3) });
  await Promise.all([firstRun, secondRun]);
  const undoRun = controller.undo();
  assert.deepEqual(writes[2], { revision: rev3, document: edit1 });
  gates.shift()!({ kind: "saved", answer: freshAnswer(edit1, "d".repeat(64)) });
  await undoRun;
  assert.equal(controller.getSnapshot().canUndo, false);
  const thirdRun = controller.save(edit2);
  gates.shift()!({ kind: "saved", answer: freshAnswer(edit2, "e".repeat(64)) });
  await thirdRun;
  currentRead = freshAnswer(edit1, "f".repeat(64), "Director");
  await controller.load();
  assert.equal(controller.getSnapshot().canUndo, false);
});

void test("a 409 conflict rereads both versions without overwriting until Use mine or Keep theirs is clicked", async () => {
  const [rev1, rev2, rev3] = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
  const theirs = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "claude", "normal", 2)!;
  const mine = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  let reads = 0;
  const writes: LaneModelSettingsWrite[] = [];
  const controller = createLaneModelSettingsController({
    read: () => { reads += 1; return Promise.resolve(reads === 1 ? freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1) : freshAnswer(theirs, rev2, "Other")); },
    write: (change) => { writes.push(change); return Promise.resolve(change.revision === rev1 ? { kind: "conflict" } : { kind: "saved", answer: freshAnswer(change.document!, rev3) }); },
  });
  await controller.load();
  await controller.save(mine);
  const conflict = controller.getSnapshot().conflict;
  assert.ok(conflict !== undefined);
  assert.deepEqual([writes.length, conflict.theirs, conflict.mine], [1, theirs, mine]);
  assert.deepEqual(describeSettingsDiff(conflict.theirs, conflict.mine), { newLanesChanged: false, changedProviders: ["claude", "gemini"] });
  await controller.resolveConflict("theirs");
  assert.deepEqual([writes.length, controller.getSnapshot().conflict, controller.getSnapshot().displayed], [1, undefined, theirs]);
  reads = 0;
  await controller.load();
  await controller.save(mine);
  await controller.resolveConflict("mine");
  assert.deepEqual([writes[2], controller.getSnapshot().saved], [{ revision: rev2, document: mine }, mine]);
});

void test("unconfirmed saves reread without a blind second write, failed saves revert, and unreadable hides the editor", async () => {
  const rev1 = "1".repeat(64);
  const mine = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  let nextRead: LaneModelSettingsAnswer = freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1);
  let nextWrite: LaneModelSettingsSaveResult = { kind: "unconfirmed" };
  let readCount = 0;
  let writeCount = 0;
  const controller = createLaneModelSettingsController({
    read: () => { readCount += 1; return Promise.resolve(nextRead); },
    write: () => { writeCount += 1; return Promise.resolve(nextWrite); },
  });
  await controller.load();
  await controller.save(mine);
  assert.deepEqual([writeCount, readCount, controller.getSnapshot().notice, controller.getSnapshot().canUndo], [1, 2, "Save unconfirmed", false]);
  nextWrite = { kind: "failed", error: "Not saved" };
  await controller.save(mine);
  assert.deepEqual([controller.getSnapshot().notice, controller.getSnapshot().displayed], ["Not saved", DEFAULT_LANE_MODEL_SETTINGS]);
  nextRead = { status: "unreadable", error: "Saved model settings are invalid" };
  await controller.load();
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().displayed, controller.getSnapshot().error], ["unreadable", null, "Saved model settings are invalid"]);
});

void test("a lost write connection or unreadable 200 write reply reports unconfirmed while a clear refusal stays failed", async () => {
  const errors: unknown[] = [];
  const change: LaneModelSettingsWrite = { revision: LANE_MODEL_SETTINGS_UNSET, document: DEFAULT_LANE_MODEL_SETTINGS };
  const thrown = createHttpLaneModelSettingsTransport(undefined, (error) => errors.push(error), () => Promise.reject(new Error("reset")));
  assert.deepEqual(await thrown.write(change), { kind: "unconfirmed" });
  assert.equal(errors.length, 1);
  const brokenOk = createHttpLaneModelSettingsTransport(undefined, undefined, () => Promise.resolve(new Response("{broken", { status: 200 })));
  assert.deepEqual(await brokenOk.write(change), { kind: "unconfirmed" });
  const refused = createHttpLaneModelSettingsTransport(undefined, undefined, () =>
    Promise.resolve(new Response(JSON.stringify({ error: "Could not save model settings" }), { status: 503 })));
  assert.deepEqual(await refused.write(change), { kind: "failed", error: "Not saved" });
});
