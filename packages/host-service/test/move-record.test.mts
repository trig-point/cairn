import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { openProgramRun, programRunProgress, readProgramRun } from "@cairn/contract/program-run";
import { continueRoleMove, localRecordCopy, MachineNotReached, roleMoveSteps, type MoveReference, type RecordCopy, type RoleMoveParts } from "../src/move-record.ts";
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

const outcomeOf = async (copy: RecordCopy, { role, number }: MoveReference) => (await copy.read()).find((entry) => entry.role === role && entry.number === number)?.outcome;

/** One move with made-up steps; `log` holds what happened, in order. */
async function move(home: Awaited<ReturnType<typeof machines>>, names: Machines, options: Readonly<{ offline?: string; failing?: string; newIsLostAt?: string; newIsLostAfter?: string; cutAt?: string; number?: number }> = {}) {
  const log: string[] = [];
  const entry = { ...ENTRY, number: options.number ?? ENTRY.number };
  const state = { offline: options.offline, failing: options.failing, isOldGivenUp: false, cutAt: options.cutAt, cut: () => undefined as void, beforeFailing: () => Promise.resolve() };
  const copy = (machine: string): RecordCopy => {
    const real = localRecordCopy(machine, home(machine));
    // A machine is lost only once the program is at work; before that the move would not begin.
    const reach = () => { if (state.offline === machine && log.length > 0) throw new MachineNotReached(`${machine} not reached`); };
    const logged = async (reference: MoveReference, outcome: string, write: () => Promise<void>) => {
      reach();
      if (state.cutAt === `${machine}: ${outcome}`) { state.cut(); await new Promise<never>(() => undefined); }
      const before = await outcomeOf(real, reference);
      await write();
      const after = await outcomeOf(real, reference);
      if (after !== before) log.push(`${machine}: ${String(after)}${reference.number === entry.number ? "" : ` (${String(reference.number)})`}`);
    };
    return { machine,
      open: async (opened) => { await logged(opened, "open", () => real.open(opened)); },
      settle: (reference, outcome) => logged(reference, outcome, () => real.settle(reference, outcome)),
      read: async () => { reach(); return real.read(); } };
  };
  const step = (name: string): ProgramStep => {
    let isDone = false;
    return { name, isDone: () => Promise.resolve(isDone), undo: () => { log.push(`undo ${name}`); if (options.newIsLostAt === name) state.offline = "new"; return Promise.resolve(); },
      run: async () => { if (state.cutAt === name) { state.cut(); await new Promise<never>(() => undefined); } log.push(name); if (state.failing === name) { await state.beforeFailing(); throw new Error(`${name} failed`); } isDone = true; if (options.newIsLostAfter === name) state.offline = "new"; } };
  };
  const say = (line: string) => async () => { if (state.cutAt === line) { state.cut(); await new Promise<never>(() => undefined); } log.push(line); };
  const parts: RoleMoveParts = { copies: { host: copy(names.host), old: copy(names.old), new: copy(names.new) }, reference: entry, entry: () => Promise.resolve(entry),
    prepare: [step("prepare")], startOldAgain: say("start old again"), move: [step("stop"), step("copy")], start: [step("start-new")],
    isOldGivenUp: () => Promise.resolve(state.isOldGivenUp), forgetPlan: say("forget plan"), report: (line) => log.push(line) };
  const environment = home("program");
  await openProgramRun({ run: "role-move", id: `gateways-${String(entry.number)}`, steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  const waitsFor = async () => { const reading = await readProgramRun("role-move", environment); return reading.kind === "run" ? programRunProgress(reading.run) : undefined; };
  /** Starts the program and stops it for good at `cutAt`, as a power cut does. */
  const cutAt = async (place: string) => {
    const cut = new Promise<void>((resolve) => { state.cut = resolve; });
    state.cutAt = place;
    void continueRoleMove(parts, { environment, clock: quietClock });
    await cut;
    state.cutAt = undefined;
  };
  return { log, state, environment, waitsFor, cutAt, start: () => continueRoleMove(parts, { environment, clock: quietClock }) };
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

void test("a machine that is away before open leaves nothing open and nothing stopped, and a host that can't be read keeps the move waiting", async (context) => {
  const rows = [
    { machines: { host: "host", old: "old", new: "new" }, offline: "new", first: "went-back",
      log: ["prepare", "start old again", "undo prepare"] },
    { machines: { host: "host", old: "old", new: "new" }, offline: "old", first: "went-back", log: ["prepare", "start old again", "undo prepare"] },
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
  const lost = await move(await machines(context), { host: "host", old: "old", new: "new" }, { newIsLostAfter: "copy" });
  assert.equal(await lost.start(), "again");
  assert.partialDeepStrictEqual(await lost.waitsFor(), { step: "started-new", reason: "Waiting for new: new not reached" });
  lost.state.offline = undefined;
  assert.equal(await lost.start(), "completed");
});

void test("a program cut between the host's open and the others asks the others at its next start, before anything stops", async (context) => {
  const { log, start, cutAt } = await move(await machines(context), { host: "host", old: "old", new: "new" });
  await cutAt("old: open");
  assert.deepEqual(log, ["prepare", "host: open"]);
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
  assert.equal(await outcomeOf(localRecordCopy("old", home("old")), ENTRY), "open");
  // Back again later: the host's record says done, so the old machine catches up and doesn't refuse the next move.
  const next = await move(home, { host: "host", old: "old", new: "new" }, { number: 8 });
  assert.equal(await next.start(), "completed");
  assert.deepEqual(next.log.slice(0, 4), ["prepare", "old: started (7)", "old: done (7)", "host: open"]);
  // In a move of the host the old machine keeps the record that decides, so it is still closed there.
  const ofHost = await move(await machines(context), { host: "old", old: "old", new: "new" });
  ofHost.state.isOldGivenUp = true;
  assert.equal(await ofHost.start(), "completed");
  assert.deepEqual(ofHost.log.slice(-3), ["old: done", "new: done", "forget plan"]);
});

void test("a machine left open by a move that went back takes part in a later one, but only if the host's record says it went back", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  for (const hostKnows of [true, false]) {
    const home = await machines(context);
    if (hostKnows) {
      const first = await move(home, names, { failing: "copy", newIsLostAt: "stop" });
      assert.equal(await first.start(), "went-back");
      assert.ok(first.log.includes("new not told that the move went back: Waiting for new: new not reached"));
    } else await localRecordCopy("new", home("new")).open(ENTRY);
    assert.equal(await outcomeOf(localRecordCopy("new", home("new")), ENTRY), "open");
    const second = await move(home, names, { number: 8 });
    assert.equal(await second.start(), hostKnows ? "completed" : "went-back");
    if (hostKnows) assert.deepEqual(second.log.slice(0, 6), ["prepare", "new: went-back (7)", "host: open", "old: open", "new: open", "stop"]);
    else assert.deepEqual(second.log, ["prepare", "start old again", "undo prepare"]);
  }
});

void test("a run that somebody closed in the host's record ends without a step, and one the program closed itself goes on after a break", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  const cutMove = async (place: string, failing?: string) => {
    const home = await machines(context);
    const made = await move(home, names, failing === undefined ? {} : { failing });
    await made.cutAt(place);
    made.state.failing = undefined;
    const before = made.log.length;
    return { ...made, record: localRecordCopy("host", home("host")), since: () => made.log.slice(before) };
  };
  const wentBack = await cutMove("new: open");
  await wentBack.record.settle(ENTRY, "went-back");
  assert.equal(await wentBack.start(), "went-back");
  assert.deepEqual(wentBack.since(), ["old: went-back", "gateways-7 ends here: The record says went back.", "forget plan"]);
  assert.equal(await wentBack.start(), "went-back");
  assert.equal(wentBack.since().length, 3);
  const away = await cutMove("copy");
  await away.record.settle(ENTRY, "went-back");
  away.state.offline = "old";
  assert.equal(await away.start(), "went-back");
  assert.deepEqual(away.since(), ["new: went-back", "old not told that the move is closed: Waiting for old: old not reached",
    "gateways-7 ends here: The record says went back. Not told: old.", "forget plan"]);
  assert.equal((await away.waitsFor())?.reason, "The record says went back. Not told: old.");
  const done = await cutMove("start-new");
  await done.record.settle(ENTRY, "done");
  assert.equal(await done.start(), "completed");
  assert.deepEqual(done.since(), ["new: done", "old: started", "old: done", "gateways-7 ends here: The record says done.", "forget plan"]);
  const newer = await cutMove("new: open");
  await newer.record.settle(ENTRY, "went-back");
  await newer.record.open({ ...ENTRY, number: 8 });
  assert.equal(await newer.start(), "went-back");
  assert.deepEqual(newer.since(), ["old: went-back", "gateways-7 ends here: The record has a newer gateways entry (number 8).", "forget plan"]);
  const goingBack = await cutMove("start old again", "copy");
  assert.equal(await outcomeOf(goingBack.record, ENTRY), "went-back");
  assert.equal(await goingBack.start(), "went-back");
  assert.deepEqual(goingBack.since(), ["start old again", "undo prepare"]);
  const finishing = await cutMove("forget plan");
  assert.equal(await outcomeOf(finishing.record, ENTRY), "done");
  assert.equal(await finishing.start(), "completed");
  assert.deepEqual(finishing.since(), ["forget plan"]);
});

void test("while the host's record can't be read, the program touches no step and says why, and goes on once it can", async (context) => {
  const home = await machines(context);
  const { log, start, waitsFor } = await move(home, { host: "host", old: "old", new: "new" });
  const { recordPath } = resolveHostRecordPaths(home("host"));
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeFile(recordPath, "{", { mode: 0o600 });
  assert.equal(await start(), "again");
  assert.match(log.join("\n"), /^gateways-7 waits: Waiting for host: Can't read .*host-record\.json: .+$/u);
  assert.match((await waitsFor())?.reason ?? "", /^Waiting for host: Can't read .*host-record\.json: /u);
  await rm(recordPath);
  assert.equal(await start(), "completed");
});

void test("a host whose disk was put back to the middle of a move neither copies nor goes back while the new machine or its own record is further", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  for (const [reached, failing] of [["start-new", undefined], ["forget plan", undefined], ["start-new", "copy"]] as const) {
    const home = await machines(context);
    const before = await move(home, names);
    await before.cutAt("copy");
    const folders = [home("host").HOME, home("program").HOME];
    for (const folder of folders) await cp(folder, `${folder}-copy`, { recursive: true });
    await before.cutAt(reached);
    const outcome = await outcomeOf(localRecordCopy("new", home("new")), ENTRY);
    assert.equal(outcome, reached === "start-new" ? "started" : "done");
    for (const folder of folders) { await rm(folder, { recursive: true }); await cp(`${folder}-copy`, folder, { recursive: true }); }
    before.state.failing = failing;
    const length = before.log.length;
    const reason = `Waiting for new: its record says gateways 7 to new is ${outcome}, which doesn't fit the host's.`;
    assert.equal(await before.start(), "again");
    assert.deepEqual(before.log.slice(length), [`gateways-7 waits: ${reason}`]);
    assert.equal((await before.waitsFor())?.reason, reason);
  }
  const home = await machines(context);
  const ahead = await move(home, names);
  await ahead.cutAt("copy");
  await localRecordCopy("host", home("host")).settle(ENTRY, "started");
  const length = ahead.log.length;
  assert.equal(await ahead.start(), "again");
  assert.deepEqual(ahead.log.slice(length), ["gateways-7 waits: The host's record says started, but this journal hasn't come that far."]);
});

void test("on the way back a new machine that says started, or whose record can't be read, keeps the old side stopped and is named", async (context) => {
  const damage = async (environment: { HOME: string }) => { await writeFile(resolveHostRecordPaths(environment).recordPath, "{"); };
  const start = (environment: { HOME: string }) => localRecordCopy("new", environment).settle(ENTRY, "started");
  for (const [change, reason] of [[start, /^Waiting for new: its record says gateways 7 to new is started, /u], [damage, /^Waiting for new: Can't read .*host-record\.json: /u]] as const) {
    const home = await machines(context);
    const { log, start: go, state, waitsFor } = await move(home, { host: "host", old: "old", new: "new" }, { failing: "copy" });
    // In the middle of the run, so that the way back meets it, and then once more at the next start.
    state.beforeFailing = () => change(home("new"));
    for (const when of ["way back", "next start"]) {
      assert.equal(await go(), "again", when);
      assert.match((await waitsFor())?.reason ?? "", reason);
    }
    assert.ok(!log.includes("start old again"));
    assert.equal(await outcomeOf(localRecordCopy("host", home("host")), ENTRY), "open");
  }
});

void test("an old machine that is away keeps the way back open with its name, and starts again only once it was told", async (context) => {
  const { log, start, state, cutAt, waitsFor } = await move(await machines(context), { host: "host", old: "old", new: "new" }, { failing: "copy" });
  await cutAt("old: went-back");
  state.offline = "old";
  assert.equal(await start(), "again");
  assert.partialDeepStrictEqual(await waitsFor(), { step: "open", reason: "Waiting for old: old not reached" });
  assert.ok(!log.includes("start old again"));
  state.offline = undefined;
  assert.equal(await start(), "went-back");
  assert.deepEqual(log.slice(-3), ["old: went-back", "start old again", "undo prepare"]);
});

void test("a program stopped between the two started entries goes on and tells the new machine before it starts", async (context) => {
  const { log, start, cutAt } = await move(await machines(context), { host: "host", old: "old", new: "new" });
  await cutAt("new: started");
  assert.equal(log.at(-1), "host: started");
  const length = log.length;
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(length, length + 3), ["new: started", "start-new", "host: done"]);
});

void test("a number that was given twice opens nothing, is never written over, and goes back with the machine's name", async (context) => {
  for (const [machine, other, outcomes] of [["new", { machine: "third" }, ["started", "done"]], ["old", { at: "2027-01-10T18:30:00.000Z" }, []], ["new", { previousMachine: "third" }, ["started"]],
    // The host's disk was put back to before "open", so this is the very same move.
    ["new", {}, ["started"]]] as const) {
    const home = await machines(context);
    const theirs = localRecordCopy(machine, home(machine));
    await theirs.open({ ...ENTRY, ...other });
    for (const outcome of outcomes) await theirs.settle(ENTRY, outcome);
    const before = await theirs.read();
    const { log, start, waitsFor } = await move(home, { host: "host", old: "old", new: "new" });
    assert.equal(await start(), "went-back");
    assert.deepEqual(log, ["prepare", "start old again", "undo prepare"]);
    assert.match((await waitsFor())?.reason ?? "", new RegExp(`^Waiting for ${machine}: its record says gateways 7 to `, "u"));
    assert.deepEqual(await theirs.read(), before);
  }
});
