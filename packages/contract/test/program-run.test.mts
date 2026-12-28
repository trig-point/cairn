import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { readUpdatesHeldSync, resolveHostRecordPaths } from "../src/host-record.ts";
import { openProgramRun, programRunProgress, readInstallMoveRefusal, readProgramRun, resolveProgramRunPath, saveProgramRun, type ProgramRun } from "../src/program-run.ts";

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

void test("an install is refused while a move is open or started on this machine, by its record or its journal, or while either can't be read", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const entry = (role: "host" | "gateways", outcome: string) => ({ version: 1, entries: [{ role, number: 1, machine: "studio", previousMachine: "desk", at: START, by: "operator", how: "button", outcome }] });
  const see = "See: cairn role-move status";
  for (const [name, record, journal, refusal] of [
    ["nothing", undefined, undefined, undefined],
    ["open", entry("gateways", "open"), undefined, `Gateways are moving to studio. ${see}`],
    ["started", entry("host", "started"), undefined, `Host is moving to studio. ${see}`],
    ["over", entry("gateways", "done"), "completed", undefined],
    ["undone", entry("host", "went-back"), "went-back", undefined],
    ["journal", undefined, null, `The move host-2 isn't over. ${see}`],
    ["bad-record", "{", undefined, "record"],
    ["bad-journal", entry("host", "done"), "{", "journal"],
  ] as const) {
    const environment = { HOME: join(root, name) };
    const { recordPath } = resolveHostRecordPaths(environment), journalPath = resolveProgramRunPath("role-move", environment);
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    if (record !== undefined) await writeFile(recordPath, typeof record === "string" ? record : JSON.stringify(record), { mode: 0o600 });
    if (journal !== undefined) await saveProgramRun({ ...await openProgramRun({ run: "role-move", id: "host-2", steps: ["copy"] }, environment), end: journal === "{" ? null : journal }, environment);
    if (journal === "{") await writeFile(journalPath, journal);
    const said = await readInstallMoveRefusal(environment);
    const unreadable = new Map<string | undefined, string>([["record", recordPath], ["journal", journalPath]]).get(refusal);
    if (unreadable === undefined) assert.equal(said, refusal, name);
    else assert.ok(said?.startsWith(`Can't read ${unreadable}: `), name);
    // The page goes by the record alone: a plan that still waits for its yes holds no update back.
    assert.equal(readUpdatesHeldSync(environment), ["open", "started", "bad-record"].includes(name), name);
  }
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
