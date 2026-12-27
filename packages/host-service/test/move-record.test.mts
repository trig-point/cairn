import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, programRunProgress, readProgramRun } from "@cairn/contract/program-run";
import { continueRoleMove, localRecordCopy, roleMoveSteps, type MoveReference, type RecordCopy, type RoleMoveParts } from "../src/move-record.ts";
import type { ProgramStep } from "../src/program-run.ts";

const ENTRY = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button" } as const;
/** Holds no timer for a program that a test cuts. */
const quietClock: RetryClock = { now: () => 0, wait: (_, signal) => new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => { resolve(); }, { once: true }); }) };
type Machines = Readonly<{ host: string; old: string; new: string }>;

/** Machines with their real record files, which a test keeps over several moves. */
async function machines(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-record-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return (name: string) => ({ HOME: join(root, name) });
}

/** One move with made-up steps; `log` holds what happened, in order. */
async function move(home: Awaited<ReturnType<typeof machines>>, names: Machines, options: Readonly<{ offline?: string; failing?: string; newIsLostAt?: string; cutAt?: string; installsAfterOpen?: string; number?: number }> = {}) {
  const log: string[] = [];
  const entry = { ...ENTRY, number: options.number ?? ENTRY.number };
  const state = { installing: undefined as string | undefined, offline: options.offline, failing: options.failing, isOldGivenUp: false, cutAt: options.cutAt, cut: () => undefined as void };
  const copy = (machine: string): RecordCopy => {
    const real = localRecordCopy(machine, home(machine));
    // A machine is lost only once the program is at work; before that the move would not begin.
    const reach = () => { if (state.offline === machine && log.length > 0) throw new Error(`${machine} not reached`); };
    const logged = async (reference: MoveReference, outcome: string, write: () => Promise<void>) => {
      reach();
      const before = await real.outcome(reference);
      await write();
      if (before !== outcome) log.push(`${machine}: ${outcome}${reference.number === entry.number ? "" : ` (${String(reference.number)})`}`);
    };
    return { machine,
      open: async (opened) => { if (state.cutAt === machine) { state.cut(); await new Promise<never>(() => undefined); } await logged(opened, "open", () => real.open(opened)); if (machine === names.new) state.installing ??= options.installsAfterOpen; },
      settle: (reference, outcome) => logged(reference, outcome, () => real.settle(reference, outcome)),
      outcome: async (reference) => { reach(); return real.outcome(reference); },
      newest: async (role) => { reach(); return real.newest(role); },
      running: async () => { reach(); return real.running(); },
      installing: async () => { await Promise.resolve(); if (state.installing === `${machine}?`) throw new Error("no answer"); return state.installing === machine ? "cairn install" : undefined; } };
  };
  const step = (name: string): ProgramStep => {
    let isDone = false;
    return { name, isDone: () => Promise.resolve(isDone), undo: () => { log.push(`undo ${name}`); if (options.newIsLostAt === name) state.offline = "new"; return Promise.resolve(); },
      run: async () => { if (state.cutAt === name) { state.cut(); await new Promise<never>(() => undefined); } log.push(name); if (state.failing === name) throw new Error(`${name} failed`); isDone = true; } };
  };
  const say = (line: string) => async () => { if (state.cutAt === line) { state.cut(); await new Promise<never>(() => undefined); } log.push(line); };
  const parts: RoleMoveParts = { copies: { host: copy(names.host), old: copy(names.old), new: copy(names.new) }, reference: entry, entry: () => Promise.resolve(entry),
    prepare: [step("prepare")], startOldAgain: say("start old again"), move: [step("stop"), step("copy")], start: [step("start-new")],
    isOldGivenUp: () => Promise.resolve(state.isOldGivenUp), forgetPlan: say("forget plan"), report: (line) => log.push(line) };
  const environment = home("program");
  await openProgramRun({ run: "role-move", id: `gateways-${String(entry.number)}`, steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  const waitsFor = async () => { const reading = await readProgramRun("role-move", environment); return reading.kind === "run" ? programRunProgress(reading.run) : undefined; };
  return { log, state, environment, waitsFor, start: () => continueRoleMove(parts, { environment, clock: quietClock }) };
}

void test("a move writes open on host, old and new before anything stops, and started on the host before the new machine", async (context) => {
  const three = await move(await machines(context), { host: "host", old: "old", new: "new" });
  assert.equal(await three.start(), "completed");
  assert.deepEqual(three.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "host: started", "new: started", "start-new",
    "host: done", "new: done", "old: started", "old: done", "forget plan"]);
  const own = await move(await machines(context), { host: "old", old: "old", new: "new" });
  assert.equal(await own.start(), "completed");
  assert.deepEqual(own.log, ["prepare", "old: open", "new: open", "stop", "copy", "old: started", "new: started", "start-new", "old: done", "new: done", "forget plan"]);
});

void test("a move that fails writes went back on new, host and old, and only then may the old side start again", async (context) => {
  const failed = await move(await machines(context), { host: "host", old: "old", new: "new" }, { failing: "copy" });
  assert.equal(await failed.start(), "went-back");
  assert.deepEqual(failed.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "undo copy", "undo stop",
    "new: went-back", "host: went-back", "old: went-back", "start old again", "undo prepare"]);
});

void test("nothing stops before every machine confirmed open; a machine without an entry is not told, and only a new machine that is not the host may be missing", async (context) => {
  const rows = [
    { machines: { host: "host", old: "old", new: "new" }, offline: "new", first: "went-back",
      log: ["prepare", "host: open", "old: open", "new not told that the move went back: new not reached", "host: went-back", "old: went-back", "start old again", "undo prepare"] },
    { machines: { host: "host", old: "old", new: "new" }, offline: "old", first: "again", log: ["prepare", "host: open", "host: went-back"] },
    { machines: { host: "new", old: "old", new: "new" }, offline: "new", first: "again", log: ["prepare"] },
  ] as const;
  for (const row of rows) {
    const { log, start, state } = await move(await machines(context), row.machines, { offline: row.offline });
    assert.equal(await start(), row.first, row.offline);
    assert.deepEqual(log, row.log);
    if (row.first === "went-back") continue;
    state.offline = undefined;
    assert.equal(await start(), "went-back");
    assert.deepEqual(log, [...row.log, "start old again", "undo prepare"]);
  }
});

void test("after started a machine that can't be reached keeps the move open, and it goes on once the machine answers", async (context) => {
  const { log, start, state, waitsFor } = await move(await machines(context), { host: "host", old: "old", new: "new" }, { failing: "start-new" });
  assert.equal(await start(), "again");
  assert.equal(log.at(-1), "start-new");
  Object.assign(state, { failing: undefined, offline: "old" });
  assert.equal(await start(), "again");
  assert.deepEqual(log.slice(-2), ["host: done", "new: done"]);
  assert.partialDeepStrictEqual(await waitsFor(), { step: "done", next: "forget-plan", reason: "Waiting for old: old not reached" });
  state.offline = undefined;
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(-3), ["old: started", "old: done", "forget plan"]);
  assert.ok(!log.some((line) => line.includes("went-back") || line.startsWith("undo") || line === "start old again"));
});

void test("a program cut between the host's open and the others asks the others at its next start, before anything stops", async (context) => {
  const { log, start, state } = await move(await machines(context), { host: "host", old: "old", new: "new" });
  const cut = new Promise<void>((resolve) => { state.cut = resolve; });
  state.cutAt = "old";
  void start();
  await cut;
  assert.deepEqual(log, ["prepare", "host: open"]);
  state.cutAt = undefined;
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(0, 5), ["prepare", "host: open", "old: open", "new: open", "stop"]);
});

void test("the operator can end the wait for an old machine that never comes back, and that machine still can't start", async (context) => {
  const home = await machines(context);
  const { log, start, state } = await move(home, { host: "host", old: "old", new: "new" }, { failing: "start-new" });
  assert.equal(await start(), "again");
  Object.assign(state, { failing: undefined, offline: "old", isOldGivenUp: true });
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(-3), ["host: done", "new: done", "forget plan"]);
  assert.equal(await localRecordCopy("old", home("old")).outcome(ENTRY), "open");
  // The two roles count separately, so the same number of the other role is another move.
  assert.equal(await localRecordCopy("old", home("old")).outcome({ ...ENTRY, role: "host" }), undefined);
});

void test("a machine left open by a move that went back takes part in a later one, but only if the host's record says it went back", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  for (const hostKnows of [true, false]) {
    const home = await machines(context);
    if (hostKnows) {
      const first = await move(home, names, { failing: "copy", newIsLostAt: "stop" });
      assert.equal(await first.start(), "went-back");
      assert.ok(first.log.includes("new not told that the move went back: new not reached"));
    } else await localRecordCopy("new", home("new")).open(ENTRY);
    assert.equal(await localRecordCopy("new", home("new")).outcome(ENTRY), "open");
    const second = await move(home, names, { number: 8 });
    assert.equal(await second.start(), hostKnows ? "completed" : "went-back");
    if (hostKnows) assert.deepEqual(second.log.slice(0, 6), ["prepare", "host: open", "old: open", "new: went-back (7)", "new: open", "stop"]);
    else assert.ok(!second.log.includes("stop"));
  }
});

void test("a run that somebody closed in the host's record ends without a step, and one the program closed itself goes on after a break", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  /** The program stops for good at `cutAt`, as when a host copy is taken there. */
  const cutMove = async (cutAt: string, failing?: string) => {
    const home = await machines(context);
    const made = await move(home, names, { cutAt, ...(failing === undefined ? {} : { failing }) });
    const cut = new Promise<void>((resolve) => { made.state.cut = resolve; });
    void made.start();
    await cut;
    Object.assign(made.state, { cutAt: undefined, failing: undefined });
    const before = made.log.length;
    return { ...made, record: localRecordCopy("host", home("host")), since: () => made.log.slice(before) };
  };
  const wentBack = await cutMove("old");
  await wentBack.record.settle(ENTRY, "went-back");
  assert.equal(await wentBack.start(), "went-back");
  assert.deepEqual(wentBack.since(), ["gateways-7 ends here: The record says went back.", "forget plan"]);
  assert.equal(await wentBack.start(), "went-back");
  assert.equal(wentBack.since().length, 2);
  const done = await cutMove("start-new");
  await done.record.settle(ENTRY, "done");
  assert.equal(await done.start(), "completed");
  assert.deepEqual(done.since(), ["gateways-7 ends here: The record says done.", "forget plan"]);
  const newer = await cutMove("old");
  await newer.record.settle(ENTRY, "went-back");
  await newer.record.open({ ...ENTRY, number: 8 });
  assert.equal(await newer.start(), "went-back");
  assert.deepEqual(newer.since(), ["gateways-7 ends here: The record has a newer gateways entry (number 8).", "forget plan"]);
  const goingBack = await cutMove("start old again", "copy");
  assert.equal(await goingBack.record.outcome(ENTRY), "went-back");
  assert.equal(await goingBack.start(), "went-back");
  assert.deepEqual(goingBack.since(), ["start old again", "undo prepare"]);
  const finishing = await cutMove("forget plan");
  assert.equal(await finishing.record.outcome(ENTRY), "done");
  assert.equal(await finishing.start(), "completed");
  assert.deepEqual(finishing.since(), ["forget plan"]);
});

void test("a move goes back before anything stops while Cairn is being installed on one of its machines, or when nobody can tell", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  for (const [installing, reason] of [["host", "cairn install is running on host."], ["old", "cairn install is running on old."], ["new", "cairn install is running on new."],
    ["new?", "Can't tell whether Cairn is being installed on new: no answer"]] as const) {
    const reasonOf = async (environment: { HOME: string }) => { const reading = await readProgramRun("role-move", environment); return reading.kind === "run" ? reading.run.reason : undefined; };
    const before = await move(await machines(context), names);
    before.state.installing = installing;
    assert.equal(await before.start(), "went-back", installing);
    assert.deepEqual(before.log, [], installing);
    assert.equal(await reasonOf(before.environment), reason);
    const after = await move(await machines(context), names, { installsAfterOpen: installing });
    assert.equal(await after.start(), "went-back", installing);
    assert.deepEqual(after.log, ["prepare", "host: open", "old: open", "new: open", "new: went-back", "host: went-back", "old: went-back", "start old again", "undo prepare"], installing);
    assert.equal(await reasonOf(after.environment), reason);
  }
});

void test("while the host's record can't be read, the program touches no step and says why, and goes on once it can", async (context) => {
  const home = await machines(context);
  const { log, start, waitsFor } = await move(home, { host: "host", old: "old", new: "new" });
  const { recordPath } = resolveHostRecordPaths(home("host"));
  await mkdir(dirname(recordPath), { recursive: true });
  await writeFile(recordPath, "{");
  assert.equal(await start(), "again");
  assert.match(log.join("\n"), /^gateways-7 waits: Can't read .*host-record\.json: .+$/u);
  assert.match((await waitsFor())?.reason ?? "", /^Can't read .*host-record\.json: /u);
  await rm(recordPath);
  assert.equal(await start(), "completed");
});
