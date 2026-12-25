import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  atomicResult, AtomicSessionError, createCloser,
  type AtomicObservations, type AtomicOutcome, type AtomicResult, type AtomicTerminal,
} from "../src/windows-atomic-result.ts";
import { ATOMIC_SESSION_SOURCE } from "../src/windows-atomic-session.ts";
import { ATOMIC_TERMINAL_STATUS } from "../src/windows-atomic-terminal.ts";
import { verifiedAtomicReceipt } from "../src/windows-atomic-supervisor.ts";

const ALL_SEEN: AtomicObservations = { guardianExitedClean: true, supervisorSignaled: true, pathAbsentBeforeAck: true, pathAbsentAfterExit: true, streamsDrained: true, terminalAcknowledged: true };
const OBSERVATION_NAMES = Object.keys(ALL_SEEN) as readonly (keyof AtomicObservations)[];
const RUN_UNTIL = "123456789";

// Mostly everything seen, or everything but one, so the rows past the cleanup check are reached as often as the failures.
const terminals = fc.record({
  status: fc.oneof(fc.constantFrom(0, 1, 2, 124), fc.integer({ min: 0, max: 255 })),
  workerExit: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffffffff })),
  filesRemoved: fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
});


void test("the status table and the C# CairnStatus constants are the same four pairs", () => {
  const expected: readonly (readonly [string, string, number])[] = [["normal", "Clean", 0], ["unconfirmed", "Unconfirmed", 1], ["fault", "Fault", 2], ["deadline", "Deadline", 124]];
  const statusClass = ATOMIC_SESSION_SOURCE.slice(ATOMIC_SESSION_SOURCE.indexOf("public static class CairnStatus"));
  const declared = /public const byte ([^;]+);/u.exec(statusClass)?.[1];
  assert.ok(declared, "the C# status constants");
  const csharp = declared.split(",").map((pair) => {
    const [name, value] = pair.split("=").map((part) => part.trim());
    return [name ?? "", Number(value)] as const;
  });
  assert.deepEqual(csharp, expected.map(([, native, status]) => [native, status]));
  assert.deepEqual(Object.entries(ATOMIC_TERMINAL_STATUS), expected.map(([name, , status]) => [name, status]));
});

void test("each row of the exit table gives its exit and outcome, in the order the rows are checked", () => {
  const rows: readonly (readonly [string, AtomicTerminal | undefined, AtomicObservations, AtomicOutcome, number])[] = [
    ["no terminal frame", undefined, ALL_SEEN, "unconfirmed", 1],
    ["a status outside the table", { status: 3, workerExit: 0, filesRemoved: true }, ALL_SEEN, "unconfirmed", 1],
    ["the guardian says unconfirmed", { status: 1, workerExit: 0, filesRemoved: true }, ALL_SEEN, "unconfirmed", 1],
    ["a deadline whose cleanup nobody confirmed", { status: 124, workerExit: 0x4341, filesRemoved: true }, { ...ALL_SEEN, streamsDrained: false }, "unconfirmed", 1],
    ["a clean worker exit with the directory still there", { status: 0, workerExit: 0, filesRemoved: false }, ALL_SEEN, "unconfirmed", 1],
    ["a confirmed deadline", { status: 124, workerExit: 0x4341, filesRemoved: true }, ALL_SEEN, "deadline", 124],
    ["a confirmed cancellation or protocol fault", { status: 2, workerExit: 0, filesRemoved: true }, ALL_SEEN, "fault", 1],
    ["a confirmed worker failure keeps the worker's own exit", { status: 0, workerExit: 7, filesRemoved: true }, ALL_SEEN, "worker-failed", 7],
    ["everything confirmed and a clean worker exit", { status: 0, workerExit: 0, filesRemoved: true }, ALL_SEEN, "success", 0],
  ];
  for (const [name, terminal, seen, outcome, exitCode] of rows) {
    const result = atomicResult(terminal, seen, RUN_UNTIL);
    assert.deepEqual([result.outcome, result.exitCode], [outcome, exitCode], name);
  }
});

void test("an unconfirmed cleanup keeps the guardian's own answer and each observation", () => {
  const rows = [
    ["no terminal frame", undefined, "unconfirmed", "no answer", undefined],
    ["the guardian says unconfirmed", { status: 1, workerExit: 7, filesRemoved: false, folderRemoved: false }, "unconfirmed", "unconfirmed", false],
    ["a normal end", { status: 0, workerExit: 0, filesRemoved: true, folderRemoved: true }, "unconfirmed", "normal", true],
    ["a deadline", { status: 124, workerExit: 0x4341, filesRemoved: true, folderRemoved: true }, "deadline", "deadline", true],
    ["a fault", { status: 2, workerExit: 0, filesRemoved: true, folderRemoved: true }, "fault", "fault", true],
    ["a worker failure", { status: 0, workerExit: 7, filesRemoved: true, folderRemoved: true }, "worker failed", "normal", true],
  ] as const;
  const seen = { ...ALL_SEEN, streamsDrained: false, pathAbsentBeforeAck: undefined };
  for (const [name, terminal, ended, guardian, folderRemoved] of rows) {
    const result = atomicResult(terminal, seen, RUN_UNTIL);
    assert.deepEqual(new AtomicSessionError(result).unproven, { ended, guardian, folderRemoved, seen }, name);
  }
  assert.equal(atomicResult({ status: 0, workerExit: 0, filesRemoved: true }, ALL_SEEN, RUN_UNTIL).unproven, undefined);
});

void test("one missing or forged observation can never produce a passing receipt", () => {
  fc.assert(fc.property(terminals, fc.constantFrom(...OBSERVATION_NAMES), (terminal, missing) => {
    const result = atomicResult(terminal, { ...ALL_SEEN, [missing]: false }, RUN_UNTIL);
    assert.equal(result.outcome, "unconfirmed");
    assert.equal(verifiedAtomicReceipt(result.receipt), false);
    assert.equal(result.receipt.cleanup, false);
  }), { numRuns: 300 });
  const success = atomicResult({ status: 0, workerExit: 0, filesRemoved: true }, ALL_SEEN, RUN_UNTIL);
  assert.equal(verifiedAtomicReceipt(success.receipt), true);
});

void test("the receipt guard refuses raw native output and any receipt missing a named observation", () => {
  const good = atomicResult({ status: 0, workerExit: 0, filesRemoved: true }, ALL_SEEN, RUN_UNTIL).receipt;
  for (const raw of [undefined, null, "receipt", {}, { cleanup: true, active: 0, signaled: true, failure: null, workerExit: 0, runUntil: RUN_UNTIL }]) assert.equal(verifiedAtomicReceipt(raw), false);
  for (const name of Object.keys(good)) assert.equal(verifiedAtomicReceipt({ ...good, [name]: undefined }), false, name);
  assert.equal(verifiedAtomicReceipt({ ...good, runUntil: "12e3" }), false);
});

const settled = (outcome: AtomicOutcome, terminal: AtomicTerminal | undefined, seen: AtomicObservations): AtomicResult => {
  const result = atomicResult(terminal, seen, RUN_UNTIL);
  assert.equal(result.outcome, outcome);
  return result;
};

void test("an operation error survives a failed cleanup as the cause, with the cleanup evidence kept apart and no secret in the text", async () => {
  const operation = new Error("SECRET-sentinel worker source and stderr");
  const result = settled("unconfirmed", { status: 1, workerExit: 0, filesRemoved: false }, ALL_SEEN);
  const error = await createCloser(() => Promise.resolve(result)).close(operation).then(() => undefined, (reason: unknown) => reason);
  assert.ok(error instanceof AtomicSessionError);
  assert.equal(error.cause, operation);
  assert.equal(error.exitCode, 1);
  assert.deepEqual(error.evidence, result.receipt);
  assert.equal(error.message.includes("SECRET"), false);
  assert.equal(JSON.stringify(error.evidence).includes("SECRET"), false);
});

void test("a clean cleanup cannot clear an operation error, and a cleanup that cannot be read counts as unconfirmed", async () => {
  const operation = new Error("the operation failed");
  const clean = settled("success", { status: 0, workerExit: 0, filesRemoved: true }, ALL_SEEN);
  await assert.rejects(createCloser(() => Promise.resolve(clean)).close(operation), (reason: unknown) => reason === operation);
  const unreadable = await createCloser(() => Promise.reject(new Error("could not look"))).close(operation).then(() => undefined, (reason: unknown) => reason);
  assert.ok(unreadable instanceof AtomicSessionError);
  assert.equal(unreadable.outcome, "unconfirmed");
  assert.equal(unreadable.cause, operation);
  assert.equal(await createCloser(() => Promise.resolve(clean)).close(), clean.receipt);
});
