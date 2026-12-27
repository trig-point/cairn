import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { recordMoveOutcome, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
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

const said = (outcome: HostRecordEntry["outcome"], rest: Partial<HostRecordEntry> = {}): HostRecordEntry => ({ ...ENTRY, outcome, ...rest });
/** Puts a record there as a restored disk or a person's hand leaves it. */
async function put(environment: { HOME: string }, entries: readonly HostRecordEntry[]) {
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeFile(recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
}

const outcomeOf = async (copy: RecordCopy, { role, number }: MoveReference) => (await copy.read()).find((entry) => entry.role === role && entry.number === number)?.outcome;

/** One move with made-up steps; `log` holds what happened, in order. */
async function move(home: Awaited<ReturnType<typeof machines>>, names: Machines, options: Readonly<{ offline?: string; failing?: string; newIsLostAt?: string; cutAt?: string; number?: number }> = {}) {
  const log: string[] = [];
  const entry = { ...ENTRY, number: options.number ?? ENTRY.number };
  const state = { offline: options.offline, failing: options.failing, isOldGivenUp: false, cutAt: options.cutAt, cut: () => undefined as void, during: {} as Record<string, () => Promise<void>> };
  const copy = (machine: string): RecordCopy => {
    const real = localRecordCopy(machine, home(machine));
    // A machine is lost only once the program is at work; before that the move would not begin.
    const reach = () => { if (state.offline === machine && log.length > 0) throw new MachineNotReached(`${machine} not reached`); };
    return { machine, read: async () => { reach(); return real.read(); },
      save: async (target, reference) => {
        reach();
        if (state.cutAt === `${machine}: ${String(target.find((one) => one.role === entry.role && one.number === entry.number)?.outcome)}`) { state.cut(); await new Promise<never>(() => undefined); }
        const before = await real.read();
        await real.save(target, reference);
        for (const { role, number, outcome } of await real.read()) {
          if (before.find((one) => one.role === role && one.number === number)?.outcome === outcome) continue;
          log.push(`${machine}: ${outcome}${role !== entry.role ? ` (${role} ${String(number)})` : number === entry.number ? "" : ` (${String(number)})`}`);
        }
      } };
  };
  const step = (name: string): ProgramStep => {
    let isDone = false;
    return { name, isDone: () => Promise.resolve(isDone), undo: () => { log.push(`undo ${name}`); if (options.newIsLostAt === name) state.offline = "new"; return Promise.resolve(); },
      run: async () => { if (state.cutAt === name) { state.cut(); await new Promise<never>(() => undefined); } log.push(name); await state.during[name]?.(); if (state.failing === name) throw new Error(`${name} failed`); isDone = true; } };
  };
  const say = (line: string) => async () => { if (state.cutAt === line) { state.cut(); await new Promise<never>(() => undefined); } log.push(line); };
  const parts: RoleMoveParts = { copies: { host: copy(names.host), old: copy(names.old), new: copy(names.new) }, reference: entry, entry: () => Promise.resolve(entry),
    prepare: [step("prepare")], startOldAgain: say("start old again"), move: [step("stop"), step("copy")], start: [step("start-new")],
    isOldGivenUp: () => Promise.resolve(state.isOldGivenUp), forgetPlan: say("forget plan"), report: (line) => log.push(line) };
  const environment = home("program");
  await openProgramRun({ run: "role-move", id: `gateways-${String(entry.number)}`, steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  const ahead = async () => { const reading = await readProgramRun("role-move", environment); return reading.kind === "run" ? reading.run.steps.find((one) => one.ahead !== undefined)?.ahead : undefined; };
  const waitsFor = async () => { const reading = await readProgramRun("role-move", environment); return reading.kind === "run" ? programRunProgress(reading.run) : undefined; };
  /** Starts the program and stops it for good at `cutAt`, as a power cut does. */
  const cutAt = async (place: string) => {
    const cut = new Promise<void>((resolve) => { state.cut = resolve; });
    state.cutAt = place;
    void continueRoleMove(parts, { environment, clock: quietClock });
    await cut;
    state.cutAt = undefined;
  };
  return { log, state, environment, waitsFor, ahead, cutAt, start: () => continueRoleMove(parts, { environment, clock: quietClock }) };
}

void test("a move writes open on host, old and new before anything stops, and started on the host before the new machine", async (context) => {
  const three = await move(await machines(context), { host: "host", old: "old", new: "new" });
  assert.equal(await three.start(), "completed");
  assert.deepEqual(three.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "host: started", "new: started", "start-new",
    "host: done", "new: done", "old: done", "forget plan"]);
  const own = await move(await machines(context), { host: "old", old: "old", new: "new" });
  assert.equal(await own.start(), "completed");
  assert.deepEqual(own.log, ["prepare", "old: open", "new: open", "stop", "copy", "old: started", "new: started", "start-new", "new: done", "old: done", "forget plan"]);
});

void test("a move that fails writes went back on host, old and new, and only then may the old side start again", async (context) => {
  const failed = await move(await machines(context), { host: "host", old: "old", new: "new" }, { failing: "copy" });
  assert.equal(await failed.start(), "went-back");
  assert.deepEqual(failed.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "undo copy", "undo stop",
    "host: went-back", "old: went-back", "new: went-back", "start old again", "undo prepare"]);
});

void test("a machine that is away before open leaves nothing open and nothing stopped, and only a new machine that isn't the host may stay away", async (context) => {
  const back = ["start old again", "undo prepare"];
  for (const { machines: names, offline, first } of [
    { machines: { host: "host", old: "old", new: "new" }, offline: "new", first: "went-back" }, { machines: { host: "host", old: "old", new: "new" }, offline: "old", first: "again" },
    { machines: { host: "new", old: "old", new: "new" }, offline: "new", first: "again" }] as const) {
    const { log, start, state, waitsFor } = await move(await machines(context), names, { offline });
    assert.equal(await start(), first, offline);
    assert.deepEqual(log, first === "again" ? ["prepare"] : ["prepare", "new not told that the move goes back: Waiting for new: new not reached", ...back]);
    if (first === "went-back") continue;
    assert.equal((await waitsFor())?.reason, `Waiting for ${offline}: ${offline} not reached`);
    state.offline = undefined;
    assert.equal(await start(), "went-back");
    assert.deepEqual(log, ["prepare", ...back]);
  }
});

void test("a machine that can't be reached before or after started keeps the move waiting, and it goes on once the machine answers", async (context) => {
  for (const offline of ["old", "new"]) {
    const lost = await move(await machines(context), { host: "host", old: "old", new: "new" });
    lost.state.during.copy = () => { lost.state.offline = offline; return Promise.resolve(); };
    for (const when of ["in the run", "next start"]) {
      assert.equal(await lost.start(), "again", when);
      assert.partialDeepStrictEqual(await lost.waitsFor(), { step: "started", reason: `Waiting for ${offline}: ${offline} not reached` });
    }
    assert.equal(lost.log.at(-1), "copy");
    lost.state.offline = undefined;
    assert.equal(await lost.start(), "completed");
  }
  const { log, start, state, waitsFor } = await move(await machines(context), { host: "host", old: "old", new: "new" }, { failing: "start-new" });
  assert.equal(await start(), "again");
  Object.assign(state, { failing: undefined, offline: "old" });
  assert.equal(await start(), "again");
  assert.deepEqual(log.slice(-2), ["host: done", "new: done"]);
  assert.partialDeepStrictEqual(await waitsFor(), { step: "done", next: "forget-plan", reason: "Waiting for old: old not reached" });
  state.offline = undefined;
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(-2), ["old: done", "forget plan"]);
  assert.ok(!log.some((line) => line.includes("went-back") || line.startsWith("undo") || line === "start old again"));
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
  assert.deepEqual(next.log.slice(0, 4), ["prepare", "host: open", "old: done (7)", "old: open"]);
  // In a move of the host the old machine keeps the record that decides, so it is still closed there.
  const ofHost = await move(await machines(context), { host: "old", old: "old", new: "new" });
  ofHost.state.isOldGivenUp = true;
  assert.equal(await ofHost.start(), "completed");
  assert.deepEqual(ofHost.log.slice(-3), ["new: done", "old: done", "forget plan"]);
});

void test("a machine left open by a move that went back takes part in a later one, but only if the host's record says it went back", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  for (const hostKnows of [true, false]) {
    const home = await machines(context);
    if (hostKnows) {
      const first = await move(home, names, { failing: "copy", newIsLostAt: "stop" });
      assert.equal(await first.start(), "went-back");
      assert.ok(first.log.includes("new not told that the move goes back: Waiting for new: new not reached"));
    } else await put(home("new"), [said("open")]);
    assert.equal(await outcomeOf(localRecordCopy("new", home("new")), ENTRY), "open");
    const second = await move(home, names, { number: 8 });
    assert.equal(await second.start(), hostKnows ? "completed" : "again");
    assert.deepEqual(second.log.slice(0, 6), hostKnows ? ["prepare", "host: open", "old: open", "new: went-back (7)", "new: open", "stop"] : ["prepare"]);
  }
  // A leftover of the other role would refuse this move too; the old machine never had that role, so it learns nothing of it.
  const home = await machines(context);
  const hostMove = said("went-back", { role: "host", number: 2, previousMachine: "host" });
  await put(home("host"), [{ ...hostMove, number: 1, machine: "host", outcome: "done" }, hostMove]);
  await put(home("new"), [{ ...hostMove, outcome: "open" }]);
  const { log, start } = await move(home, names);
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(0, 7), ["prepare", "host: open", "old: open", "new: done (host 1)", "new: went-back (host 2)", "new: open", "stop"]);
});

void test("a journal that doesn't fit the records stops the run: it writes, copies and starts nothing, and says why", async (context) => {
  const later = (outcome: HostRecordEntry["outcome"]) => said(outcome, { number: 8, machine: "third", previousMachine: "new", at: "2027-01-16T18:30:00.000Z" });
  const newer = "The host's record has a newer gateways entry (number 8).";
  const notThatFar = (outcome: string) => `The host's record says ${outcome}, but this journal hasn't come that far.`;
  const ahead = (machine: string, outcome: string) => `Waiting for ${machine}: its record says gateways 7 to new is ${outcome}, which doesn't fit the host's.`;
  for (const { name, cutAt, failing, machine, entries, reason, runsOn } of [
    { name: "somebody wrote went back", cutAt: "copy", machine: "host", entries: [said("went-back")], reason: notThatFar("went-back") },
    { name: "somebody wrote done", cutAt: "start-new", machine: "host", entries: [said("done")], reason: notThatFar("done") },
    { name: "the host is at started", cutAt: "copy", machine: "host", entries: [said("started")], reason: notThatFar("started"), runsOn: "new" },
    { name: "the host has no entry any more", cutAt: "copy", machine: "host", entries: [], reason: "The host's record has no entry for gateways 7." },
    { name: "a newer move on the host, forward", cutAt: "new: open", machine: "host", entries: [said("went-back"), later("started")], reason: newer },
    { name: "a newer move on the host, back", cutAt: "old: went-back", failing: "copy", machine: "host", entries: [said("went-back"), later("started")], reason: newer },
    { name: "a newer move on the host, at done", cutAt: "old: done", machine: "host", entries: [said("done"), later("open")], reason: newer },
    { name: "a newer move on the new machine, forward", cutAt: "copy", machine: "new", entries: [said("done"), later("started")], reason: ahead("new", "done"), runsOn: "third" },
    { name: "a newer move on the new machine, back", cutAt: "host: went-back", failing: "copy", machine: "new", entries: [said("done"), later("started")], reason: ahead("new", "done"), runsOn: "third" },
    { name: "a newer move on the old machine, forward", cutAt: "copy", machine: "old", entries: [said("done"), later("done")], reason: ahead("old", "done"), runsOn: "third" },
    { name: "a newer move on the old machine, back", cutAt: "host: went-back", failing: "copy", machine: "old", entries: [said("done"), later("done")], reason: ahead("old", "done"), runsOn: "third" },
  ] as ReadonlyArray<{ name: string; cutAt: string; failing?: string; machine: string; entries: HostRecordEntry[]; reason: string; runsOn?: string }>) {
    const home = await machines(context);
    const made = await move(home, { host: "host", old: "old", new: "new" }, failing === undefined ? {} : { failing });
    await made.cutAt(cutAt);
    await put(home(machine), entries);
    const records = () => Promise.all(["host", "old", "new"].map((one) => localRecordCopy(one, home(one)).read()));
    const [before, length] = [await records(), made.log.length];
    for (const when of ["first", "again"]) assert.equal(await made.start(), "again", `${name}, ${when}`);
    assert.deepEqual(made.log.slice(length).filter((line) => !line.startsWith("gateways-7 waits: ")), [], name);
    assert.deepEqual(await records(), before, name);
    assert.equal((await made.waitsFor())?.reason, reason, name);
    assert.deepEqual(await made.ahead(), runsOn === undefined ? undefined : { machine, role: "gateways", runsOn }, name);
  }
});

void test("a program that was stopped in its own way back or its own end goes on with it", async (context) => {
  for (const [place, failing, outcome, end, rest] of [["start old again", "copy", "went-back", "went-back", ["start old again", "undo prepare"]], ["forget plan", undefined, "done", "completed", ["forget plan"]]] as const) {
    const home = await machines(context);
    const { log, start, state, cutAt } = await move(home, { host: "host", old: "old", new: "new" }, failing === undefined ? {} : { failing });
    await cutAt(place);
    state.failing = undefined;
    const length = log.length;
    assert.equal(await outcomeOf(localRecordCopy("host", home("host")), ENTRY), outcome);
    assert.equal(await start(), end);
    assert.deepEqual(log.slice(length), rest);
  }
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

void test("a host whose disk was put back to the middle of a move neither copies nor goes back while the new machine is further or gives no answer", async (context) => {
  const names = { host: "host", old: "old", new: "new" };
  for (const [reached, machine, failing] of [["start-new", "new", undefined], ["forget plan", "old", undefined], ["start-new", "new", "copy"]] as const) {
    const home = await machines(context);
    const before = await move(home, names);
    await before.cutAt("copy");
    const folders = [home("host").HOME, home("program").HOME];
    for (const folder of folders) await cp(folder, `${folder}-copy`, { recursive: true });
    await before.cutAt(reached);
    const outcome = await outcomeOf(localRecordCopy(machine, home(machine)), ENTRY);
    assert.equal(outcome, reached === "start-new" ? "started" : "done");
    for (const folder of folders) { await rm(folder, { recursive: true }); await cp(`${folder}-copy`, folder, { recursive: true }); }
    Object.assign(before.state, { failing, offline: machine });
    const length = before.log.length;
    // Away now and back at the copy step, it would get old data over a running side.
    const reasons = [`Waiting for ${machine}: ${machine} not reached`, `Waiting for ${machine}: its record says gateways 7 to new is ${outcome}, which doesn't fit the host's.`];
    for (const reason of reasons) {
      assert.equal(await before.start(), "again");
      assert.equal((await before.waitsFor())?.reason, reason);
      before.state.offline = undefined;
    }
    assert.deepEqual(before.log.slice(length), reasons.map((reason) => `gateways-7 waits: ${reason}`));
    assert.deepEqual(await before.ahead(), { machine, role: "gateways", runsOn: "new" });
  }
});

void test("on the way back a new machine that says started, or whose record can't be read, keeps the old side stopped and is named", async (context) => {
  const damage = async (environment: { HOME: string }) => { await writeFile(resolveHostRecordPaths(environment).recordPath, "{"); };
  const start = (environment: { HOME: string }) => recordMoveOutcome(ENTRY, "started", environment);
  for (const [change, reason] of [[start, /^Waiting for new: its record says gateways 7 to new is started, /u], [damage, /^Waiting for new: Can't read .*host-record\.json: /u]] as const) {
    const home = await machines(context);
    const { log, start: go, state, waitsFor } = await move(home, { host: "host", old: "old", new: "new" }, { failing: "copy" });
    // In the middle of the run, so that the way back meets it, and then once more at the next start.
    state.during.copy = () => change(home("new"));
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
  assert.deepEqual(log.slice(-4), ["old: went-back", "new: went-back", "start old again", "undo prepare"]);
});

void test("a program stopped between two machines at started or at done goes on with the one it hasn't told", async (context) => {
  for (const [names, place, last, rest] of [
    [{ host: "host", old: "old", new: "new" }, "new: started", "host: started", ["new: started", "start-new", "host: done"]],
    // In a move of the host the new machine is told of the end first, while the old host still says started.
    [{ host: "old", old: "old", new: "new" }, "old: done", "new: done", ["old: done", "forget plan"]]] as const) {
    const { log, start, cutAt } = await move(await machines(context), names);
    await cutAt(place);
    assert.equal(log.at(-1), last);
    const length = log.length;
    assert.equal(await start(), "completed");
    assert.deepEqual(log.slice(length, length + 3), rest);
  }
});

void test("a machine that has another move under the number, or this one further, stops the move before anything opens and is never written over", async (context) => {
  for (const [machine, entry] of [["new", said("done", { machine: "third" })], ["old", said("open", { at: "2027-01-10T18:30:00.000Z" })], ["new", said("started", { previousMachine: "third" })],
    // The host's disk was put back to before "open", so this is the very same move.
    ["new", said("started")]] as const) {
    const home = await machines(context);
    await put(home(machine), [entry]);
    const { log, start, waitsFor } = await move(home, { host: "host", old: "old", new: "new" });
    for (const when of ["first", "again"]) assert.equal(await start(), "again", when);
    assert.deepEqual(log, ["prepare"]);
    assert.equal((await waitsFor())?.reason, `Waiting for ${machine}: its record says gateways 7 to ${entry.machine} is ${entry.outcome}, which doesn't fit the host's.`);
    assert.deepEqual(await localRecordCopy(machine, home(machine)).read(), [entry]);
  }
});

void test("another move that still runs in the host's record opens nothing", async (context) => {
  const home = await machines(context);
  await put(home("host"), [said("started", { role: "host", number: 2 })]);
  const { log, start, waitsFor } = await move(home, { host: "host", old: "old", new: "new" });
  assert.equal(await start(), "went-back");
  assert.deepEqual(log, ["prepare", "start old again", "undo prepare"]);
  assert.equal((await waitsFor())?.reason, "Moving host to new (number 2).");
});
