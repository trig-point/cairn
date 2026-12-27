import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { openProgramRun, programRunProgress, readProgramRun } from "@cairn/contract/program-run";
import { localRecordCopy, roleMoveSteps, type MoveReference, type RecordCopy } from "../src/move-record.ts";
import { continueProgramRun, type ProgramStep } from "../src/program-run.ts";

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
async function move(home: Awaited<ReturnType<typeof machines>>, names: Machines, options: Readonly<{ offline?: string; failing?: string; newIsLostAt?: string; number?: number }> = {}) {
  const log: string[] = [];
  const entry = { ...ENTRY, number: options.number ?? ENTRY.number };
  const state = { offline: options.offline, failing: options.failing, isOldGivenUp: false, cutAt: undefined as string | undefined, cut: () => undefined as void };
  const copy = (machine: string): RecordCopy => {
    const real = localRecordCopy(machine, home(machine));
    const reach = () => { if (state.offline === machine) throw new Error(`${machine} not reached`); };
    const logged = async (reference: MoveReference, outcome: string, write: () => Promise<void>) => {
      reach();
      const before = await real.outcome(reference);
      await write();
      if (before !== outcome) log.push(`${machine}: ${outcome}${reference.number === entry.number ? "" : ` (${String(reference.number)})`}`);
    };
    return { machine,
      open: async (opened) => { if (state.cutAt === machine) { state.cut(); await new Promise<never>(() => undefined); } await logged(opened, "open", () => real.open(opened)); },
      settle: (reference, outcome) => logged(reference, outcome, () => real.settle(reference, outcome)),
      outcome: async (reference) => { reach(); return real.outcome(reference); },
      running: async () => { reach(); return real.running(); } };
  };
  const step = (name: string): ProgramStep => {
    let isDone = false;
    return { name, isDone: () => Promise.resolve(isDone), undo: () => { log.push(`undo ${name}`); if (options.newIsLostAt === name) state.offline = "new"; return Promise.resolve(); },
      run: () => { log.push(name); if (state.failing === name) return Promise.reject(new Error(`${name} failed`)); isDone = true; return Promise.resolve(); } };
  };
  const say = (line: string) => () => { log.push(line); return Promise.resolve(); };
  const steps = roleMoveSteps({ copies: { host: copy(names.host), old: copy(names.old), new: copy(names.new) }, reference: entry, entry: () => Promise.resolve(entry),
    prepare: [step("prepare")], startOldAgain: say("start old again"), move: [step("stop"), step("copy")], start: [step("start-new")],
    isOldGivenUp: () => Promise.resolve(state.isOldGivenUp), forgetPlan: say("forget plan"), report: (line) => log.push(line) });
  const environment = home("program");
  await openProgramRun({ run: "role-move", id: `gateways-${String(entry.number)}`, steps: steps.map(({ name }) => name) }, environment);
  const waitsFor = async () => { const reading = await readProgramRun("role-move", environment); return reading.kind === "run" ? programRunProgress(reading.run) : undefined; };
  return { log, state, waitsFor, start: () => continueProgramRun({ run: "role-move", steps, environment, clock: quietClock }) };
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
