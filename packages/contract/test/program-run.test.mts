import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readRunJournal, saveRunJournal, setJournalDirection, writeRunJournalAtomically } from "../src/run-journal.ts";
import { openProgramRun, programRunProgress, readProgramRun, resolveProgramRunPath, saveProgramRun, type ProgramRun } from "../src/program-run.ts";

const START = "2027-01-15T18:30:00.000Z";
const LATER = "2027-01-15T18:31:00.000Z";

void test("a new run is refused while one of its kind is open or unreadable, and replaces an ended one", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const request = { run: "role-move", id: "host-2", steps: ["copy", "start-new"] };
  assert.deepEqual(await readProgramRun("role-move", environment), { kind: "none" });
  const opened = await openProgramRun(request, environment);
  assert.deepEqual(await readProgramRun("role-move", environment), { kind: "run", run: opened });
  await assert.rejects(openProgramRun({ ...request, id: "gateways-3" }, environment), { message: "host-2 is still running." });
  await openProgramRun({ ...request, run: "host-update", id: "update-1" }, environment);
  await saveProgramRun({ ...opened, end: "went-back" }, environment);
  assert.partialDeepStrictEqual(await openProgramRun({ ...request, id: "gateways-3" }, environment), { id: "gateways-3", end: null });
  const path = resolveProgramRunPath("role-move", environment);
  await writeFile(path, "{\"version\": 1");
  assert.partialDeepStrictEqual(await readProgramRun("role-move", environment), { kind: "unreadable", path });
  await assert.rejects(openProgramRun(request, environment), (error: Error) => error.message.startsWith(`Can't read ${path}: `));
  assert.equal(await readFile(path, "utf8"), "{\"version\": 1");
});

void test("the progress names the step a run is at, since when, what comes next in its direction, and why it failed", () => {
  const step = (name: string, state: ProgramRun["steps"][number]["state"], reason: string | null = null) => ({ name, state, reason, at: state === "waiting" ? null : LATER });
  const run = (steps: ProgramRun["steps"], rest: Partial<ProgramRun> = {}): ProgramRun =>
    ({ version: 1, run: "role-move", id: "host-2", startedAt: START, direction: "forward", reason: null, end: null, steps, ...rest });
  assert.deepEqual(programRunProgress(run([step("stop", "waiting"), step("copy", "waiting")])), { step: "stop", since: START, next: "copy", reason: null });
  assert.deepEqual(programRunProgress(run([step("stop", "finished"), step("copy", "begun", "disk full"), step("start", "waiting")])),
    { step: "copy", since: LATER, next: "start", reason: "disk full" });
  assert.deepEqual(programRunProgress(run([step("stop", "finished"), step("copy", "undoing"), step("start", "waiting")], { direction: "back", reason: "disk full" })),
    { step: "copy", since: LATER, next: "stop", reason: "disk full" });
  assert.deepEqual(programRunProgress(run([step("stop", "undone"), step("copy", "undone")], { direction: "back", reason: "disk full", end: "went-back" })),
    { step: null, since: LATER, next: null, reason: "disk full" });
});

void test("a flushed journal survives interruption before replacement and its first direction stands", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-run-journal-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const request = { run: "role-move", id: "host-2", steps: ["copy"] };
  const opened = await openProgramRun(request, environment);
  const path = resolveProgramRunPath(request.run, environment);
  const staged = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const interrupted = saveRunJournal(path, { ...opened, direction: "back" }, (target, bytes) =>
    writeRunJournalAtomically(target, bytes, async temporary => {
      staged.resolve(temporary);
      await resume.promise;
      throw new Error("replacement interrupted");
    }));
  const temporary = await Promise.race([staged.promise, interrupted.then(() => { throw new Error("replacement was skipped"); })]);
  try {
    assert.partialDeepStrictEqual(await readRunJournal(temporary), { kind: "run", run: { direction: "back" } });
    assert.deepEqual(await readRunJournal(path), { kind: "run", run: opened });
    const decided = await setJournalDirection(path, "open", "past the last check");
    assert.partialDeepStrictEqual(decided, { direction: "open", reason: "past the last check" });
    assert.match(decided.directionAt ?? "", /^\d{4}-/u);
    assert.deepEqual(await setJournalDirection(path, "back", "late request"), decided);
    assert.deepEqual(await readRunJournal(path), { kind: "run", run: decided });
    assert.partialDeepStrictEqual(await readProgramRun(request.run, environment), { kind: "unreadable", path });
    await writeFile(path, "{");
    assert.partialDeepStrictEqual(await readRunJournal(path), { kind: "unreadable", path });
    await assert.rejects(setJournalDirection(path, "back", "late request"), /Can't read/u);
  } finally {
    resume.resolve();
    await assert.rejects(interrupted, /replacement interrupted/u);
  }
});
