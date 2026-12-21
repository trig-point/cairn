import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  CalibrationStoreCorruptionError,
  ContractValidationError,
  foldIdentityEvents,
  JsonLinesCalibrationStore,
  MAX_CALIBRATION_EVENT_BYTES,
  mintTopicId,
  type TopicCalibratedEvent,
} from "../src/index.ts";

const temporaryDirectories: string[] = [];

void test.after(async () => {
  for (const temporaryDirectory of temporaryDirectories) {
    await rm(temporaryDirectory, {recursive: true, force: true});
  }
});

const topicId = mintTopicId();
const identityState = foldIdentityEvents([
  {type: "topic-created", topicId, displayName: "Distributed systems", surfaceForms: [], corpusSlug: null},
]);

function transition(overrides: Partial<Record<string, unknown>> = {}): TopicCalibratedEvent {
  return {type: "topic-calibrated", topicId, exit: "attested", at: "2026-08-25T09:00:00.000Z", ...overrides};
}

async function createStore(): Promise<{readonly filePath: string; readonly store: JsonLinesCalibrationStore}> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-calibration-store-"));
  temporaryDirectories.push(temporaryDirectory);
  const filePath = join(temporaryDirectory, "calibration.jsonl");
  return {filePath, store: new JsonLinesCalibrationStore(filePath)};
}

function hasCode(error: unknown, expectedCode: string): boolean {
  const reported = error instanceof CalibrationStoreCorruptionError ? error.cause : error;
  return reported instanceof ContractValidationError
    && reported.issues.some((issue) => issue.code === expectedCode);
}

void test("an absent control reads every topic as uncalibrated and a transition reads back", async () => {
  const {filePath, store} = await createStore();

  assert.equal((await store.load(identityState)).has(topicId), false);
  await store.append(transition({exit: "placement-floor"}), identityState);

  assert.deepEqual(
    [...(await store.load(identityState))],
    [[topicId, {exit: "placement-floor", at: "2026-08-25T09:00:00.000Z"}]],
  );
  assert.equal((await readFile(filePath, "utf8")).split("\n").length, 2);
});

const refusedTransitions: readonly {
  readonly name: string;
  readonly event: TopicCalibratedEvent;
  readonly code: string;
}[] = [
  {name: "a topic absent from identity state", event: transition({topicId: mintTopicId()}), code: "unknown-topic"},
  {name: "an exit outside the closed set", event: transition({exit: "quiz-complete"}), code: "invalid-calibration-exit"},
  {name: "a date without a time", event: transition({at: "2026-08-25"}), code: "invalid-calibration-at"},
  {name: "a time with an offset", event: transition({at: "2026-08-25T09:00:00.000+01:00"}), code: "invalid-calibration-at"},
  {name: "an impossible time", event: transition({at: "2026-02-30T09:00:00.000Z"}), code: "invalid-calibration-at"},
  {name: "a six-digit year", event: transition({at: "+010000-01-01T00:00:00.000Z"}), code: "invalid-calibration-at"},
  {name: "a negative year", event: transition({at: "-000001-01-01T00:00:00.000Z"}), code: "invalid-calibration-at"},
  {name: "another event type", event: transition({type: "topic-uncalibrated"}), code: "unknown-event-type"},
  {name: "an extra field", event: transition({sourceId: "caller"}), code: "unknown-event-field"},
];

for (const refused of refusedTransitions) {
  void test(`append and load refuse ${refused.name}`, async () => {
    const {filePath, store} = await createStore();

    await assert.rejects(() => store.append(refused.event, identityState), (error) => hasCode(error, refused.code));
    await assert.rejects(() => readFile(filePath), {code: "ENOENT"});
    await writeFile(filePath, `${JSON.stringify(refused.event)}\n`, "utf8");
    await assert.rejects(
      () => store.load(identityState),
      (error) => error instanceof CalibrationStoreCorruptionError && hasCode(error, refused.code),
    );
  });
}

void test("append and load refuse a second transition for one topic", async () => {
  const {filePath, store} = await createStore();
  await store.append(transition(), identityState);
  const onceCalibrated = await readFile(filePath, "utf8");

  await assert.rejects(
    () => store.append(transition({exit: "placement-floor"}), identityState),
    (error) => hasCode(error, "topic-already-calibrated"),
  );
  assert.equal(await readFile(filePath, "utf8"), onceCalibrated);
  await writeFile(filePath, `${onceCalibrated}${onceCalibrated}`, "utf8");
  await assert.rejects(
    () => store.load(identityState),
    (error) => error instanceof CalibrationStoreCorruptionError
      && error.lineNumber === 2
      && hasCode(error, "topic-already-calibrated"),
  );
});

void test("load reports a torn tail and an oversized line as knowledge-log-corrupt", async () => {
  const {filePath, store} = await createStore();
  const line = JSON.stringify(transition());
  const oversized = JSON.stringify({...transition(), at: "x".repeat(MAX_CALIBRATION_EVENT_BYTES)});

  const corruptLogs = [
    {contents: `${line}\n${line.slice(0, -4)}`, lineNumber: 2, cause: "truncated"},
    {contents: `${line}\n${oversized}\n`, lineNumber: 2, cause: "byte cap"},
  ];

  for (const corruptLog of corruptLogs) {
    await writeFile(filePath, corruptLog.contents, "utf8");
    await assert.rejects(
      () => store.load(identityState),
      (error) => error instanceof CalibrationStoreCorruptionError
        && error.code === "knowledge-log-corrupt"
        && error.lineNumber === corruptLog.lineNumber
        && error.cause instanceof Error
        && error.cause.message.includes(corruptLog.cause),
    );
  }
});
