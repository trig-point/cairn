import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { JOURNAL_REPLACE_DELAYS_MS, readRunJournal, saveRunJournal, setJournalDirection, writeRunJournalAtomically } from "../src/run-journal.ts";
import { endedMoveOf } from "../src/fleet/role-number.ts";
import { nodeConfigWriteOperations } from "../src/config-writer.ts";
import { writeHostMove } from "../src/host-move.ts";
import type { MovePlan } from "../src/host-move-view.ts";
import { readEndedMoveSync, readRecordEntries, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "../src/host-record.ts";
import { archiveDamagedProgramRun, followEndedMove, openProgramRun, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress, readInstallMoveRefusal, readProgramRun, readRoleMoveDecision, readUpdatesHeldSync, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, saveReceivedMoveEnd, saveRoleMoveDecision, type ProgramRun } from "../src/program-run.ts";

const START = "2027-01-15T18:30:00.000Z";
const LATER = "2027-01-15T18:31:00.000Z";

void test("the role move journal resolves without an inherited HOME", () => {
  assert.equal(resolveProgramRunPath(ROLE_MOVE_RUN, {}), resolveProgramRunPath(ROLE_MOVE_RUN, { HOME: homedir() }));
});

void test("archiving a damaged journal that disappeared leaves no empty archive", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const path = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  await mkdir(dirname(path), { recursive: true });
  assert.equal(await archiveDamagedProgramRun(ROLE_MOVE_RUN, environment), undefined);
  assert.deepEqual(await readdir(dirname(path)), []);
});

void test("a failed journal rename preserves the journal and removes the empty archive", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const path = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "{");
  const failure = Object.assign(new Error("rename denied"), { code: "EACCES" });
  const rename = context.mock.method(fs, "rename", () => Promise.reject(failure));
  syncBuiltinESMExports();
  try { await assert.rejects(archiveDamagedProgramRun(ROLE_MOVE_RUN, environment), failure); }
  finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readdir(dirname(path)), ["role-move.json"]);
  assert.equal(await readFile(path, "utf8"), "{");
});

void test("an end-wait decision applies only to the host entry that was confirmed", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const run = { id: "gateways-7", startedAt: START };
  await saveRoleMoveDecision(run, "end-wait", environment, undefined, START);
  assert.equal(await readRoleMoveDecision(run, environment, LATER), undefined);
  assert.equal(await readRoleMoveDecision(run, environment), undefined);
  assert.equal(await readRoleMoveDecision(run, environment, START), "end-wait");
});

void test("the new host keeps its Update hold until the final journal reads back", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const entry = await recordOpenMove({ role: "host", machine: "new", previousMachine: "old", at: START, by: "operator", how: "button" }, environment);
  await recordMoveOutcome(entry, "started", environment);
  const done = { ...entry, outcome: "done" } as const;
  const announced = { role: done.role, number: done.number, machine: done.machine, at: done.at, outcome: done.outcome };
  assert.equal(await followEndedMove(announced, environment, undefined, "new"), false);
  const journal: ProgramRun = { version: 1, run: "role-move", id: "host-1", startedAt: START, recordAt: START, direction: "forward", end: "completed",
    steps: [{ name: "done", state: "finished", at: LATER, reason: null }], reason: null };
  const lostWrite = { ...nodeConfigWriteOperations, commitReplacing: (temporary: string) => rm(temporary) };
  await assert.rejects(saveReceivedMoveEnd(done, journal, environment, lostWrite), /did not read back/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
  assert.equal(readUpdatesHeldSync(environment), "moving");
  const plan: MovePlan = { role: "host", from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["Host"],
    away: { minutes: 1, measuredAt: START }, copyCheckedAt: START, modelCalls: "stop", agents: [], leftovers: [], notReported: [],
    wayBack: "Return to Old.", waitsForWindowsSignIn: false, madeAt: START };
  const operations = { ...nodeConfigWriteOperations, flushFolder: () => Promise.reject(new Error("lost plan folder flush")) };
  await assert.rejects(saveReceivedMoveEnd(done, journal, environment, undefined, () =>
    writeHostMove({ plan, seenAt: START }, environment, { flushFolder: true, operations })), { outcome: "unconfirmed" });
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
  await saveReceivedMoveEnd(done, journal, environment);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "done");
  assert.equal(readUpdatesHeldSync(environment), undefined);
});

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
  for (const [name, record, journal, refusal, held] of [
    ["nothing", undefined, undefined, undefined, undefined],
    ["open", entry("gateways", "open"), undefined, "Gateways are moving to studio. BY HAND", "moving"],
    ["host open", entry("host", "open"), undefined, "Host is moving to studio. BY HAND", "moving"],
    ["started", entry("host", "started"), undefined, "Host is moving to studio. BY HAND", "moving"],
    ["another move's journal", entry("host", "open"), "completed", "Host is moving to studio. BY HAND", "moving"],
    ["another open journal", entry("host", "open"), "unrelated", `Host is moving to studio. ${see}`, "moving"],
    ["open, with the program here", entry("gateways", "open"), null, `Gateways are moving to studio. ${see}`, "moving"],
    ["over", entry("gateways", "done"), "completed", undefined, undefined],
    ["undone", entry("host", "went-back"), "went-back", undefined, undefined],
    // The page holds nothing back while a plan waits for its yes.
    ["plan", undefined, null, `The move host-2 isn't over. ${see}`, undefined],
    ["way back", entry("host", "went-back"), "goes back", `The move host-2 isn't over. ${see}`, "moving"],
    ["bad-record", "{", undefined, "record", "move-unknown"],
    ["bad-journal", entry("host", "done"), "{", "journal", "move-unknown"],
  ] as const) {
    const environment = { HOME: join(root, name) };
    const { recordPath } = resolveHostRecordPaths(environment), journalPath = resolveProgramRunPath("role-move", environment);
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    if (record !== undefined) await writeFile(recordPath, typeof record === "string" ? record : JSON.stringify(record), { mode: 0o600 });
    if (journal !== undefined) {
      const run = await openProgramRun({ run: "role-move", id: journalId(name), steps: ["plan", "open"] }, environment);
      const end = journal === "completed" || journal === "went-back" ? journal : null;
      await saveProgramRun({ ...run, end, steps: run.steps.map((step) => journal === "goes back" ? { ...step, state: "undone" } : step) }, environment);
    }
    if (journal === "{") await writeFile(journalPath, journal);
    const said = await readInstallMoveRefusal(environment);
    const unreadable = new Map<string | undefined, string>([["record", recordPath], ["journal", journalPath]]).get(refusal);
    const byHand = `If that move is over, connect this machine to the host, or set its outcome in ${recordPath} to done if the new machine took over, or went-back if it did not. Remove receiverKey from that entry.`;
    if (unreadable === undefined) assert.equal(said, refusal?.replace("BY HAND", byHand), name);
    else assertUnreadableMove(said, unreadable, journalPath, name);
    const logged: string[] = [];
    assert.equal(readUpdatesHeldSync(environment, (error) => logged.push(error.message)), held, name);
    await assertMoveCanStall(journal, environment, journalPath, recordPath, name);
    assert.equal(logged[0]?.startsWith(`Can't read ${unreadable ?? ""}: `), unreadable === undefined ? undefined : true, name);
  }
});

function journalId(name: string): string {
  return name === "open, with the program here" ? "gateways-1" : "host-2";
}

function assertUnreadableMove(said: string | undefined, path: string, journal: string, name: string): void {
  assert.ok(said?.startsWith(`Can't read ${path}: `), name);
  if (path === journal) assert.ok(said?.endsWith("See: cairn role-move status"), name);
}

async function assertMoveCanStall(state: string | null | undefined, environment: { HOME: string }, journal: string, record: string, name: string): Promise<void> {
  if (name === "host open") {
    const seenAt = (await stat(record)).mtimeMs;
    assert.equal(readUpdatesHeldSync(environment, undefined, seenAt + PROGRAM_RUN_SILENT_AFTER_MILLISECONDS), "moving", name);
    return;
  }
  if (state !== null && state !== "goes back" && state !== "unrelated" && name !== "another move's journal") return;
  const seenAt = (await stat(journal)).mtimeMs;
  const expected = name === "plan" ? undefined : name.startsWith("another") ? "moving" : "move-stuck";
  assert.equal(readUpdatesHeldSync(environment, undefined, seenAt + PROGRAM_RUN_SILENT_AFTER_MILLISECONDS), expected, name);
}

void test("a machine left out of a move's end takes the host's word on that move, and only on that one", async (context) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-program-run-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const move = { role: "gateways", machine: "studio", previousMachine: "desk", by: "operator", how: "button", at: START } as const;
  for (const [outcome, started] of [["done", false], ["done", true], ["went-back", false]] as const) {
    const [host, left] = ["host", "left"].map((name) => ({ HOME: join(root, `${outcome}-${String(started)}`, name) })) as [{ HOME: string }, { HOME: string }];
    for (const environment of [host, left]) await mkdir(dirname(resolveHostRecordPaths(environment).recordPath), { recursive: true, mode: 0o700 });
    const open = await recordOpenMove(move, host);
    await recordOpenMove({ ...move, number: 1 }, left);
    // As an old machine has it that was given up in the middle of a transfer.
    if (!started) await writeFile(resolveHostRecordPaths(left).recordPath, JSON.stringify({ version: 1, entries: [{ ...open, receiverKey: "c".repeat(64) }] }), { mode: 0o600 });
    assert.equal(readEndedMoveSync(open, host), undefined, "still running");
    if (started) await recordMoveOutcome(open, "started", left);
    if (outcome === "done") await recordMoveOutcome(open, "started", host);
    assert.equal(readEndedMoveSync(open, host), undefined, "still running");
    await recordMoveOutcome(open, outcome, host);
    assert.equal(readEndedMoveSync({ role: "gateways", number: 2 }, host), undefined, "a move the host doesn't know");
    const ended = readEndedMoveSync(open, host);
    assert.deepEqual(ended, { role: "gateways", number: 1, machine: "studio", at: START, outcome });
    for (const other of [{ ...ended, at: LATER }, { ...ended, machine: "desk" }, { ...ended, role: "host" as const }]) assert.equal(await followEndedMove(other, left), false);
    const run = await openProgramRun({ run: "role-move", id: "gateways-1", steps: ["open"] }, left);
    assert.equal(await followEndedMove(ended, left), false, "the program here ends it");
    await saveProgramRun({ ...run, end: "completed" }, left);
    assert.ok(await readInstallMoveRefusal(left) !== undefined);
    assert.equal(await followEndedMove(ended, left), true);
    assert.deepEqual(await readRecordEntries(left), [{ ...open, outcome }]);
    assert.equal(await readInstallMoveRefusal(left), undefined);
    assert.equal(await followEndedMove(ended, left), false, "nothing runs any more");
  }
  const ahead = { HOME: join(root, "went-back-false", "ahead") };
  await mkdir(dirname(resolveHostRecordPaths(ahead).recordPath), { recursive: true, mode: 0o700 });
  await recordMoveOutcome(await recordOpenMove(move, ahead), "started", ahead);
  const back = { role: "gateways", number: 1, machine: "studio", at: START, outcome: "went-back" } as const;
  assert.equal(await followEndedMove(back, ahead), false, "a started move never goes back");
  assert.deepEqual([endedMoveOf(back), endedMoveOf({ ...back, outcome: "open" }), endedMoveOf({ ...back, at: undefined }), endedMoveOf(undefined)], [back, undefined, undefined, undefined]);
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

void test("a run journal rejects a timestamp without seconds", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-journal-timestamp-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const opened = await openProgramRun({ run: "role-move", id: "host-2", steps: ["copy"] }, environment);
  const path = resolveProgramRunPath(opened.run, environment);
  await writeFile(path, JSON.stringify({ ...opened, startedAt: "2027-01-15T18:30Z" }));
  assert.partialDeepStrictEqual(await readRunJournal(path), { kind: "unreadable", path });
});

void test("the move refuses a journal with the failed end", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-journal-move-end-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const opened = await openProgramRun({ run: "role-move", id: "host-2", steps: ["copy"] }, environment);
  const path = resolveProgramRunPath(opened.run, environment);
  await saveRunJournal(path, { ...opened, end: "failed" });
  assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "unreadable", path, cause: "Not a journal of a move" });
});

void test("a move journal keeps the record timestamp and rejects a malformed one", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-record-time-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const opened = await openProgramRun({ run: "role-move", id: "host-2", steps: ["wait-for-yes"] }, environment);
  const ended = { ...opened, end: "completed" as const, recordAt: START };
  await saveProgramRun(ended, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: ended });
  await saveProgramRun(opened, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: opened });
  const path = resolveProgramRunPath(opened.run, environment);
  await writeFile(path, JSON.stringify({ ...ended, recordAt: "invalid" }));
  assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "unreadable", path });
  const blockedRemoval = { name: "remove-source", state: "begun", at: START, reason: "Removal refused.", removalNeedsVerification: true } as const;
  const removing = { ...opened, id: "gateways-2", recordAt: START, steps: [blockedRemoval] };
  await saveProgramRun(removing, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: removing });
  for (const step of [{ ...blockedRemoval, removalNeedsVerification: false }, { ...blockedRemoval, name: "start" }, { ...blockedRemoval, state: "finished" }]) {
    await writeFile(path, JSON.stringify({ ...removing, steps: [step] }));
    assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "unreadable", path });
  }
});

void test("a move journal keeps the agents that ended without a handoff", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-agents-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const opened = await openProgramRun({ run: "role-move", id: "host-2", steps: ["wait-for-yes"] }, environment);
  const ended = { ...opened, end: "completed" as const, agentsWithoutHandoff: [{ name: "lane-one", machine: "node-one" }] };
  await saveProgramRun(ended, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: ended });
  await saveProgramRun({ ...opened, agentsWithoutHandoff: [] }, environment);
  assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "run", run: { agentsWithoutHandoff: [] } });
  await saveProgramRun(opened, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: opened });
  const path = resolveProgramRunPath(opened.run, environment);
  await writeFile(path, JSON.stringify({ ...ended, agentsWithoutHandoff: [{ name: "", machine: "node-one" }] }));
  assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "unreadable", path });
});

void test("a move journal keeps measured outcome details without inventing missing values", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-summary-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const opened = await openProgramRun({ run: "role-move", id: "host-2", steps: ["wait-for-yes"] }, environment);
  const ended = { ...opened, end: "completed" as const, summary: { awayMilliseconds: 15_000, connectedMachines: 3, oldCopyKept: true } };
  await saveProgramRun(ended, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: ended });
  await saveProgramRun({ ...opened, end: "completed", summary: {} }, environment);
  assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "run", run: { summary: {} } });
  await saveProgramRun(opened, environment);
  assert.deepEqual(await readProgramRun(opened.run, environment), { kind: "run", run: opened });
  const path = resolveProgramRunPath(opened.run, environment);
  for (const summary of [{ connectedMachines: -1 }, { awayMilliseconds: 1.5 }, { oldCopyKept: "yes" }, { stoppedAtStep: "" }]) {
    await writeFile(path, JSON.stringify({ ...ended, summary }));
    assert.partialDeepStrictEqual(await readProgramRun(opened.run, environment), { kind: "unreadable", path });
  }
});

void test("writeRunJournalAtomically retries replacement while the target is held with EPERM or EBUSY", async context => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-journal-held-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "journal.json");
  let attempts = 0;
  const waits: number[] = [];
  await writeRunJournalAtomically(target, "{\"ok\":1}\n", async (temporary, dest) => {
    attempts += 1;
    if (attempts <= 2) {
      const error = Object.assign(new Error("held"), { code: attempts === 1 ? "EPERM" : "EBUSY" });
      throw error;
    }
    await writeFile(dest, await readFile(temporary, "utf8"));
  }, (ms) => { waits.push(ms); return Promise.resolve(); });
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [20, 40]);
  assert.equal(await readFile(target, "utf8"), "{\"ok\":1}\n");

  let exhausted = 0;
  const fullWaits: number[] = [];
  await assert.rejects(
    writeRunJournalAtomically(target, "{\"ok\":2}\n", () => {
      exhausted += 1;
      return Promise.reject(Object.assign(new Error("still held"), { code: "EPERM" }));
    }, (ms) => { fullWaits.push(ms); return Promise.resolve(); }),
    /still held/u,
  );
  assert.equal(exhausted, 6);
  assert.deepEqual(fullWaits, [20, 40, 80, 140, 220]);
  assert.equal(JOURNAL_REPLACE_DELAYS_MS.length, 5);
});

void test("host update holds follow the pointer, journal, build and decision", async context => {
  const { HOST_UPDATE_HOLD_FILE_NAME, readHostUpdateHold, hostUpdateDecisionPath } = await import("../src/host-state-list.ts");
  const root = await mkdtemp(join(tmpdir(), "host-update-hold-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const digest = "a".repeat(64), targetSha = "b".repeat(40), nodeId = "host";
  const journalPath = join(root, "journal.json"), pointerPath = join(root, HOST_UPDATE_HOLD_FILE_NAME);
  const pointer = { digest, journalPath, targetSha, nodeId };
  const journal = { version: 1, run: "host-update", id: digest, startedAt: START, reason: null, direction: "forward",
    steps: [{ name: "start", state: "waiting", at: null, reason: null }], end: null };
  const read = (build: string | undefined = targetSha) => readHostUpdateHold(root, build, nodeId, () => {});
  assert.deepEqual(await read(), { kind: "none" });
  await writeFile(pointerPath, "{");
  assert.ok("unreadableReason" in await read());
  await writeFile(pointerPath, JSON.stringify(pointer));
  assert.ok("unreadableReason" in await read());
  await writeFile(journalPath, "{");
  assert.ok("unreadableReason" in await read());
  for (const run of [{ ...journal, id: "wrong", end: "completed" }, { ...journal, run: "role-move", end: "completed" }]) {
    await writeFile(journalPath, JSON.stringify(run));
    assert.ok("unreadableReason" in await read("unknown"));
  }
  await writeFile(journalPath, JSON.stringify({ ...journal, end: "completed" }));
  assert.deepEqual(await read("unknown"), { kind: "none" });
  assert.deepEqual(await readHostUpdateHold(root, undefined, nodeId), { kind: "none" });
  await writeFile(journalPath, JSON.stringify(journal));
  assert.deepEqual(await read("c".repeat(40)), { kind: "none" });
  assert.ok("unreadableReason" in await read("unknown"));
  assert.ok("unreadableReason" in await readHostUpdateHold(root, undefined, nodeId));
  const decision = hostUpdateDecisionPath(journalPath);
  for (const bytes of [JSON.stringify({ word: "go back" }), "{"]) {
    await writeFile(decision, bytes);
    assert.equal((await read()).kind, "hold");
  }
  await writeFile(decision, JSON.stringify({ word: "open" }));
  assert.deepEqual(await read(), { kind: "none" });
  await assert.rejects(readFile(pointerPath), { code: "ENOENT" });
});

void test("a pending host failure keeps the hold without logging an invalid decision", async context => {
  const { HOST_UPDATE_HOLD_FILE_NAME, readHostUpdateHold, hostUpdateDecisionPath } = await import("../src/host-state-list.ts");
  const root = await mkdtemp(join(tmpdir(), "host-update-pending-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const digest = "a".repeat(64), targetSha = "b".repeat(40), nodeId = "host";
  const journalPath = join(root, "journal.json");
  await writeFile(join(root, HOST_UPDATE_HOLD_FILE_NAME), JSON.stringify({ digest, targetSha, nodeId, journalPath }));
  await writeFile(journalPath, JSON.stringify({ version: 1, run: "host-update", id: digest, startedAt: START,
    reason: null, direction: "forward", steps: [{ name: "start", state: "waiting", at: null, reason: null }], end: null }));
  const errors: unknown[] = [];
  for (const word of ["pending failure", "unknown"]) {
    await writeFile(hostUpdateDecisionPath(journalPath), JSON.stringify({ word }));
    assert.equal((await readHostUpdateHold(root, targetSha, nodeId, (error) => errors.push(error))).kind, "hold");
    assert.deepEqual(errors.map(String), word === "unknown" ? ["Error: Invalid host update decision"] : []);
  }
});

void test("polling releases repaired, removed, ended and open host update holds", async context => {
  const { HOST_UPDATE_HOLD_FILE_NAME, readHostUpdateHold, pollUpdateHoldOpen, hostUpdateDecisionPath } = await import("../src/host-state-list.ts");
  const root = await mkdtemp(join(tmpdir(), "host-update-poll-"));
  const controller = new AbortController();
  context.after(() => { controller.abort(); return rm(root, { recursive: true, force: true }); });
  const digest = "a".repeat(64), targetSha = "b".repeat(40), nodeId = "host";
  const journalPath = join(root, "journal.json"), pointerPath = join(root, HOST_UPDATE_HOLD_FILE_NAME);
  const pointer = JSON.stringify({ digest, journalPath, targetSha, nodeId });
  const journal = { version: 1, run: "host-update", id: digest, startedAt: START, reason: null, direction: "forward",
    steps: [{ name: "start", state: "waiting", at: null, reason: null }], end: null };
  const read = () => readHostUpdateHold(root, targetSha, nodeId, () => {});
  for (const initial of ["readable", "pointer", "journal"] as const) {
    for (const release of ["remove", "end", "open"] as const) {
      await writeFile(pointerPath, initial === "pointer" ? "{" : pointer);
      await writeFile(journalPath, initial === "journal" ? "{" : JSON.stringify(journal));
      await rm(hostUpdateDecisionPath(journalPath), { force: true });
      const hold = await read();
      assert.equal(hold.kind, "hold");
      if (hold.kind !== "hold") throw new Error("Expected a hold");
      let reads = 0;
      const observed = { ...hold, reread: async () => {
        reads += 1;
        if (reads === 1) {
          await writeFile(pointerPath, pointer);
          await writeFile(journalPath, JSON.stringify(journal));
          await writeFile(hostUpdateDecisionPath(journalPath), JSON.stringify({ word: "go back" }));
        } else if (reads === 2) {
          await writeFile(hostUpdateDecisionPath(journalPath), "{");
        } else if (release === "remove") await rm(pointerPath);
        else if (release === "end") await writeFile(journalPath, JSON.stringify({ ...journal, end: "stayed" }));
        else await writeFile(hostUpdateDecisionPath(journalPath), JSON.stringify({ word: "open" }));
        return hold.reread();
      } };
      await pollUpdateHoldOpen(observed, controller.signal, 1, () => {});
      assert.equal(reads, 3, `${initial} ${release}`);
      if (release === "open") await assert.rejects(readFile(pointerPath), { code: "ENOENT" });
    }
  }
});
