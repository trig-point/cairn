import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openProgramRun } from "@cairn/contract/program-run";
import { roleMoveSteps, type RecordCopy } from "../src/move-record.ts";
import { continueProgramRun, type ProgramStep } from "../src/program-run.ts";

const BEFORE = { open: undefined, started: "open", done: "started", "went-back": "open" } as const;
type Outcome = keyof typeof BEFORE;
const ENTRY = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button" } as const;

/** A move between made-up machines whose records keep the order of outcomes; `log` holds what happened, in order. */
async function move(context: TestContext, machines: Readonly<{ host: string; old: string; new: string }>, options: Readonly<{ offline?: string; failing?: string }> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-record-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const log: string[] = [];
  const outcomes = new Map<string, Outcome>();
  const state = { offline: options.offline, failing: options.failing, cutAt: undefined as string | undefined, cut: () => undefined as void };
  const reach = (machine: string) => { if (state.offline === machine) throw new Error(`${machine} not reached`); };
  const change = (machine: string, to: Outcome) => {
    if (outcomes.get(machine) === to) return;
    assert.equal(outcomes.get(machine), BEFORE[to], `${machine} to ${to}`);
    outcomes.set(machine, to);
    log.push(`${machine}: ${to}`);
  };
  const copy = (machine: string): RecordCopy => ({ machine,
    open: async (entry) => { if (state.cutAt === machine) { state.cut(); await new Promise<never>(() => undefined); } reach(machine); assert.deepEqual(entry, ENTRY); change(machine, "open"); },
    settle: async (outcome) => { await Promise.resolve(); reach(machine); change(machine, outcome); },
    outcome: async () => { await Promise.resolve(); reach(machine); return outcomes.get(machine); } });
  const step = (name: string): ProgramStep => {
    let isDone = false;
    return { name, isDone: () => Promise.resolve(isDone), undo: () => { log.push(`undo ${name}`); return Promise.resolve(); },
      run: () => { log.push(name); if (state.failing === name) return Promise.reject(new Error(`${name} failed`)); isDone = true; return Promise.resolve(); } };
  };
  const say = (line: string) => () => { log.push(line); return Promise.resolve(); };
  const steps = roleMoveSteps({ copies: { host: copy(machines.host), old: copy(machines.old), new: copy(machines.new) }, entry: () => Promise.resolve(ENTRY),
    prepare: [step("prepare")], startOldAgain: say("start old again"), move: [step("stop"), step("copy")], start: [step("start-new")], forgetPlan: say("forget plan"), report: (line) => log.push(line) });
  await openProgramRun({ run: "role-move", id: "gateways-7", steps: steps.map(({ name }) => name) }, environment);
  return { log, state, start: () => continueProgramRun({ run: "role-move", steps, environment }) };
}

void test("a move writes open on host, old and new before anything stops, and started on the host before the new machine", async (context) => {
  const three = await move(context, { host: "host", old: "old", new: "new" });
  assert.equal(await three.start(), "completed");
  assert.deepEqual(three.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "host: started", "new: started", "start-new",
    "host: done", "new: done", "old: started", "old: done", "forget plan"]);
  const own = await move(context, { host: "old", old: "old", new: "new" });
  assert.equal(await own.start(), "completed");
  assert.deepEqual(own.log, ["prepare", "old: open", "new: open", "stop", "copy", "old: started", "new: started", "start-new", "old: done", "new: done", "forget plan"]);
});

void test("a move that fails writes went back on new, host and old, and only then may the old side start again", async (context) => {
  const failed = await move(context, { host: "host", old: "old", new: "new" }, { failing: "copy" });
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
    const { log, start, state } = await move(context, row.machines, { offline: row.offline });
    assert.equal(await start(), row.first, row.offline);
    assert.deepEqual(log, row.log);
    if (row.first === "went-back") continue;
    state.offline = undefined;
    assert.equal(await start(), "went-back");
    assert.deepEqual(log, [...row.log, "start old again", "undo prepare"]);
  }
});

void test("after started a machine that can't be reached keeps the move open, and it goes on once the machine answers", async (context) => {
  const { log, start, state } = await move(context, { host: "host", old: "old", new: "new" }, { failing: "start-new" });
  assert.equal(await start(), "again");
  assert.equal(log.at(-1), "start-new");
  Object.assign(state, { failing: undefined, offline: "old" });
  assert.equal(await start(), "again");
  assert.deepEqual(log.slice(-2), ["host: done", "new: done"]);
  state.offline = undefined;
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(-3), ["old: started", "old: done", "forget plan"]);
  assert.ok(!log.some((line) => line.includes("went-back") || line.startsWith("undo") || line === "start old again"));
});

void test("a program cut between the host's open and the others asks the others at its next start, before anything stops", async (context) => {
  const { log, start, state } = await move(context, { host: "host", old: "old", new: "new" });
  const cut = new Promise<void>((resolve) => { state.cut = resolve; });
  state.cutAt = "old";
  void start();
  await cut;
  assert.deepEqual(log, ["prepare", "host: open"]);
  state.cutAt = undefined;
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(0, 5), ["prepare", "host: open", "old: open", "new: open", "stop"]);
});
