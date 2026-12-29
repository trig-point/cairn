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
} from "../src/features/settings/models/saveController.ts";
import type { MachineFeed } from "../src/shared/fleet/model.ts";

const READ_AT = "2026-12-28T20:00:00.000Z";
const freshAnswer = (document: LaneModelSettings, revision: string, savedBy = "Operator"): LaneModelSettingsAnswer =>
  ({ status: "fresh", document, revision, savedAt: READ_AT, savedBy, readAt: READ_AT, notOffered: [] });
const unsetAnswer = (): LaneModelSettingsAnswer => ({ status: "not-set", revision: LANE_MODEL_SETTINGS_UNSET, readAt: READ_AT });
const fakeFeed = (overrides: Partial<MachineFeed>): MachineFeed => ({ machine: "box-1", feed: "live", ...overrides }) as MachineFeed;

void test("moving a row carries its marks and keeps Normal on its row when moved and moved back", () => {
  const rowFiveUp = moveProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 4, -1);
  assert.ok(rowFiveUp !== null);
  assert.deepEqual([rowFiveUp.providers.gemini.starts.normal, rowFiveUp.providers.gemini.starts.hard, rowFiveUp.providers.gemini.workerRetryThrough], [4, 3, 4]);
  assert.deepEqual(rowFiveUp.providers.gemini.steps[rowFiveUp.providers.gemini.starts.normal], DEFAULT_LANE_MODEL_SETTINGS.providers.gemini.steps[3]);
  assert.deepEqual(moveProviderStep(rowFiveUp, "gemini", 3, 1), DEFAULT_LANE_MODEL_SETTINGS);
  const rowFourDown = moveProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 3, 1);
  assert.ok(rowFourDown !== null);
  assert.deepEqual([rowFourDown.providers.gemini.starts.normal, rowFourDown.providers.gemini.workerRetryThrough], [4, 4]);
  assert.deepEqual(moveProviderStep(rowFourDown, "gemini", 4, -1), DEFAULT_LANE_MODEL_SETTINGS);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(rowFiveUp));
});

void test("removing a marked row hands its marks past Only by hand to the next cheaper allowed row", () => {
  const manualBeforeHelper = toggleStepManualOnly(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 1)!;
  const removedHelper = removeProviderStep(manualBeforeHelper, "gemini", 2);
  assert.ok(removedHelper !== null);
  assert.equal(removedHelper.providers.gemini.starts.helper, 0);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(removedHelper));
  const manualFirst = toggleStepManualOnly(setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "helper", 1)!, "gemini", 0)!;
  const removedSecond = removeProviderStep(manualFirst, "gemini", 1);
  assert.ok(removedSecond !== null);
  assert.equal(removedSecond.providers.gemini.starts.helper, 1);
  assert.deepEqual([canRemoveStep(DEFAULT_LANE_MODEL_SETTINGS.providers.muse, 0), removeProviderStep(DEFAULT_LANE_MODEL_SETTINGS, "muse", 0)], [false, null]);
  assert.equal(toggleStepManualOnly(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 3), null);
  assert.equal(toggleStepManualOnly(DEFAULT_LANE_MODEL_SETTINGS, "gemini", 6)?.providers.gemini.steps[6]?.neverByItself, undefined);
});

void test("picking marks raises and lowers starts and the automatic ceiling while refusing Only by hand rows", () => {
  const raisedNormal = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 5);
  assert.ok(raisedNormal !== null);
  assert.deepEqual([raisedNormal.providers.gemini.starts.normal, raisedNormal.providers.gemini.workerRetryThrough], [5, 5]);
  const loweredCeiling = setProviderMark(raisedNormal, "gemini", "ceiling", 3);
  assert.ok(loweredCeiling !== null);
  assert.deepEqual([
    loweredCeiling.providers.gemini.starts.helper, loweredCeiling.providers.gemini.starts.normal,
    loweredCeiling.providers.gemini.starts.hard, loweredCeiling.providers.gemini.starts.orchestrator,
    loweredCeiling.providers.gemini.workerRetryThrough,
  ], [2, 3, 3, 5, 3]);
  assert.equal(setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 6), null);
  assert.doesNotThrow(() => laneModelSettingsSchema.parse(loweredCeiling));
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
  let currentRead: LaneModelSettingsAnswer = unsetAnswer();
  const transport: LaneModelSettingsTransport = {
    read: () => Promise.resolve(currentRead),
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
  await controller.save(firstEdit);
  currentRead = freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, "2".repeat(64), "Director");
  await controller.load();
  assert.equal(controller.getSnapshot().canUndo, false);
});

void test("a change during a save or a conflict reread is ignored and never written later", async () => {
  const writes: LaneModelSettingsWrite[] = [];
  const writeGates: Array<(result: LaneModelSettingsSaveResult) => void> = [];
  const readGates: Array<(answer: LaneModelSettingsAnswer) => void> = [];
  const [rev1, rev2, rev3] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
  const edit1 = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  const ignoredDuringSave = setProviderMark(edit1, "gemini", "hard", 5)!;
  const theirs = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "claude", "normal", 2)!;
  const ignoredDuringReread = setProviderMark(edit1, "codex", "normal", 1)!;
  let initialLoaded = false;
  const controller = createLaneModelSettingsController({
    read: () => {
      if (!initialLoaded) { initialLoaded = true; return Promise.resolve(freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1)); }
      return new Promise((resolve) => { readGates.push(resolve); });
    },
    write: (change) => new Promise((resolve) => { writes.push(change); writeGates.push(resolve); }),
  });
  await controller.load();
  const firstRun = controller.save(edit1);
  const ignoredSaveRun = controller.save(ignoredDuringSave);
  assert.equal(writes.length, 1);
  writeGates.shift()!({ kind: "saved", answer: freshAnswer(edit1, rev2) });
  await Promise.all([firstRun, ignoredSaveRun]);
  assert.deepEqual(writes, [{ revision: rev1, document: edit1 }]);
  const conflictRun = controller.save(ignoredDuringSave);
  writeGates.shift()!({ kind: "conflict" });
  await Promise.resolve();
  assert.equal(readGates.length, 1);
  const ignoredRereadRun = controller.save(ignoredDuringReread);
  assert.equal(writes.length, 2);
  readGates.shift()!(freshAnswer(theirs, rev3, "Other"));
  await Promise.all([conflictRun, ignoredRereadRun]);
  await controller.resolveConflict("theirs");
  assert.deepEqual(writes, [{ revision: rev1, document: edit1 }, { revision: rev2, document: ignoredDuringSave }]);
  assert.deepEqual(controller.getSnapshot().displayed, theirs);
});

void test("a 409 conflict shows both versions and Use mine of a reset lets Undo bring theirs back", async () => {
  const [rev1, rev2, rev3] = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
  const firstSaved = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  const theirs = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "claude", "normal", 2)!;
  const writes: LaneModelSettingsWrite[] = [];
  let currentRead: LaneModelSettingsAnswer = unsetAnswer();
  const controller = createLaneModelSettingsController({
    read: () => Promise.resolve(currentRead),
    write: (change) => {
      writes.push(change);
      if (change.revision === LANE_MODEL_SETTINGS_UNSET && change.document !== null && writes.length === 1) {
        return Promise.resolve({ kind: "saved", answer: freshAnswer(change.document, rev1) });
      }
      if (change.revision === rev1) return Promise.resolve({ kind: "conflict" });
      if (change.document === null) return Promise.resolve({ kind: "saved", answer: unsetAnswer() });
      return Promise.resolve({ kind: "saved", answer: freshAnswer(change.document, rev3) });
    },
  });
  await controller.load();
  await controller.save(firstSaved);
  currentRead = freshAnswer(theirs, rev2, "Other");
  await controller.undo();
  const conflict = controller.getSnapshot().conflict;
  assert.ok(conflict !== undefined);
  assert.deepEqual([conflict.theirs, conflict.mine], [theirs, null]);
  assert.deepEqual(describeSettingsDiff(conflict.theirs, conflict.mine), { newLanesChanged: true, changedProviders: ["claude", "codex", "muse", "gemini"] });
  await controller.resolveConflict("mine");
  assert.deepEqual([writes[2], controller.getSnapshot().notice, controller.getSnapshot().canUndo], [{ revision: rev2, document: null }, "Saved", true]);
  await controller.undo();
  assert.deepEqual(writes[3], { revision: LANE_MODEL_SETTINGS_UNSET, document: theirs });
  assert.deepEqual(controller.getSnapshot().saved, theirs);
});

void test("a lost write answer says Saved with Undo when the reread matches and Save unconfirmed otherwise", async () => {
  const [rev1, rev2] = ["1".repeat(64), "2".repeat(64)];
  const edit = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  let nextRead: LaneModelSettingsAnswer = freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1);
  let nextWrite: LaneModelSettingsSaveResult = { kind: "unconfirmed" };
  let writeCount = 0;
  const controller = createLaneModelSettingsController({
    read: () => Promise.resolve(nextRead),
    write: () => { writeCount += 1; return Promise.resolve(nextWrite); },
  });
  await controller.load();
  nextRead = freshAnswer(edit, rev2);
  await controller.save(edit);
  assert.deepEqual([writeCount, controller.getSnapshot().notice, controller.getSnapshot().canUndo], [1, "Saved", true]);
  const secondEdit = setProviderMark(edit, "gemini", "hard", 5)!;
  await controller.save(secondEdit);
  assert.deepEqual([writeCount, controller.getSnapshot().notice, controller.getSnapshot().canUndo], [2, "Save unconfirmed", false]);
  nextWrite = { kind: "failed", error: "Not saved" };
  await controller.save(secondEdit);
  assert.deepEqual([controller.getSnapshot().notice, controller.getSnapshot().displayed], ["Not saved", edit]);
  nextRead = { status: "unreadable", error: "Saved model settings are invalid" };
  await controller.load();
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().displayed, controller.getSnapshot().error], ["unreadable", null, "Saved model settings are invalid"]);
});

void test("a lost write connection, unreadable 200 reply, or 502 HTML page reports unconfirmed while a clear refusal stays failed", async () => {
  const errors: unknown[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const change: LaneModelSettingsWrite = { revision: LANE_MODEL_SETTINGS_UNSET, document: DEFAULT_LANE_MODEL_SETTINGS };
  const thrown = createHttpLaneModelSettingsTransport(undefined, (error) => errors.push(error), (_input, init) => {
    signals.push(init?.signal);
    return Promise.reject(new Error("reset"));
  });
  assert.deepEqual(await thrown.write(change), { kind: "unconfirmed" });
  assert.equal(errors.length, 1);
  assert.ok(signals[0] instanceof AbortSignal);
  const brokenOk = createHttpLaneModelSettingsTransport(undefined, undefined, () => Promise.resolve(new Response("{broken", { status: 200 })));
  assert.deepEqual(await brokenOk.write(change), { kind: "unconfirmed" });
  const badGateway = createHttpLaneModelSettingsTransport(undefined, undefined, () =>
    Promise.resolve(new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } })));
  assert.deepEqual(await badGateway.write(change), { kind: "unconfirmed" });
  const refused = createHttpLaneModelSettingsTransport(undefined, undefined, () =>
    Promise.resolve(new Response(JSON.stringify({ error: "Could not save model settings" }), { status: 503 })));
  assert.deepEqual(await refused.write(change), { kind: "failed", error: "Not saved" });
});

void test("a stale read answering during a save, after a save, as unreadable, or behind a newer read changes nothing", async () => {
  const [rev1, rev2, rev3, rev4] = ["1".repeat(64), "2".repeat(64), "3".repeat(64), "4".repeat(64)];
  const edit1 = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "gemini", "normal", 4)!;
  const edit2 = setProviderMark(edit1, "gemini", "hard", 5)!;
  const newer = setProviderMark(DEFAULT_LANE_MODEL_SETTINGS, "claude", "normal", 2)!;
  const readGates: Array<(answer: LaneModelSettingsAnswer) => void> = [];
  const writeGates: Array<(result: LaneModelSettingsSaveResult) => void> = [];
  const controller = createLaneModelSettingsController({
    read: () => new Promise((resolve) => { readGates.push(resolve); }),
    write: () => new Promise((resolve) => { writeGates.push(resolve); }),
  });
  const initialLoad = controller.load();
  readGates.shift()!(freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1));
  await initialLoad;

  // 1. Stale read answers during an in-flight save; 2. another stale read answers after the save completes.
  const duringSaveRead = controller.load();
  const afterSaveRead = controller.load();
  const save1 = controller.save(edit1);
  readGates.shift()!(freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1));
  await duringSaveRead;
  assert.deepEqual([controller.getSnapshot().saving, controller.getSnapshot().displayed], [true, edit1]);
  writeGates.shift()!({ kind: "saved", answer: freshAnswer(edit1, rev2) });
  await save1;
  readGates.shift()!(freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1));
  await afterSaveRead;
  assert.deepEqual([controller.getSnapshot().saved, controller.getSnapshot().notice, controller.getSnapshot().canUndo], [edit1, "Saved", true]);

  // 3. Old read fails as unreadable during a save without clobbering the editor or write.
  const failingRead = controller.load();
  const save2 = controller.save(edit2);
  readGates.shift()!({ status: "unreadable", error: "Read failed" });
  await failingRead;
  assert.deepEqual([controller.getSnapshot().phase, controller.getSnapshot().saving, controller.getSnapshot().displayed], ["ready", true, edit2]);
  writeGates.shift()!({ kind: "saved", answer: freshAnswer(edit2, rev3) });
  await save2;
  assert.deepEqual([controller.getSnapshot().saved, controller.getSnapshot().notice, controller.getSnapshot().canUndo], [edit2, "Saved", true]);

  // 4. Two overlapping reads: only the newest read counts.
  const olderLoad = controller.load();
  const newerLoad = controller.load();
  const [resolveOlder, resolveNewer] = [readGates.shift()!, readGates.shift()!];
  resolveNewer(freshAnswer(newer, rev4, "Other"));
  await newerLoad;
  resolveOlder(freshAnswer(DEFAULT_LANE_MODEL_SETTINGS, rev1));
  await olderLoad;
  assert.deepEqual([controller.getSnapshot().saved, controller.getSnapshot().canUndo], [newer, false]);
});
