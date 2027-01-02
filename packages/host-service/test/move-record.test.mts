import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { gatewayRoleSavedPath } from "@cairn/contract/gateway-move-state";
import { resolveHostRecordPaths, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { openProgramRun, programRunProgress, programRunSeenAt, readProgramRun, removeProgramRun, resolveProgramRunPath, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { continueRoleMove, localRecordCopy, MachineNotReached, recordReceiverKey, roleMoveSteps, withMoveRecordSave, type MoveReference, type RecordCopy, type RoleMoveParts } from "../src/move-record.ts";
import { resolveInstallLockPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { withMoveRestartLocks } from "../src/running-install.ts";
import { tryTakeRunLock } from "../src/run-lock.ts";
import type { ProgramStep } from "../src/program-run.ts";

const ENTRY = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button" } as const;
/** Holds no timer for a program that a test cuts. */
const quietClock: RetryClock = { now: () => 0, wait: (_, signal) => new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => { resolve(); }, { once: true }); }) };
type Machines = Readonly<{ host: string; old: string; new: string }>;
const THREE: Machines = { host: "host", old: "old", new: "new" };
const OF_HOST: Machines = { host: "old", old: "old", new: "new" };

/** Machines with their real record files, which a test keeps over several moves. */
async function machines(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-record-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return (name: string) => ({ HOME: join(root, name) });
}

const said = (outcome: HostRecordEntry["outcome"], rest: Partial<HostRecordEntry> = {}): HostRecordEntry => ({ ...ENTRY, outcome, ...rest });
/** Puts a record there as a restored disk or a person's hand leaves it. */
async function put(environment: { HOME: string }, entries: readonly HostRecordEntry[] | "damaged") {
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeFile(recordPath, entries === "damaged" ? "{" : JSON.stringify({ version: 1, entries }), { mode: 0o600 });
}

const outcomeOf = async (copy: RecordCopy, { role, number }: MoveReference) => (await copy.read()).find((entry) => entry.role === role && entry.number === number)?.outcome;

/** One move with made-up steps; `log` holds what happened, in order. */
async function move(home: Awaited<ReturnType<typeof machines>>, names: Machines, options: Readonly<{ offline?: string; failing?: string; newIsLostAt?: string; role?: "host"; number?: number; removeSource?: () => Promise<boolean>; holdSource?: true }> = {}) {
  const log: string[] = [];
  const saves: string[] = [];
  const entry = { ...ENTRY, role: options.role ?? ENTRY.role, number: options.number ?? ENTRY.number };
  const state = { offline: options.offline, failing: options.failing, lostAfterAnswer: undefined as string | undefined, isOldRunning: true, installing: undefined as string | undefined, installsAfterOpen: undefined as string | undefined, isOldGivenUp: false, cutAt: undefined as string | undefined, cut: () => undefined as void, during: {} as Record<string, () => Promise<void>> };
  const cutHere = async (place: string) => { if (state.cutAt === place) { state.cut(); await new Promise<never>(() => undefined); } };
  const copy = (machine: string): ReturnType<typeof localRecordCopy> => {
    const real = localRecordCopy(machine, home(machine));
    // A machine is lost only once the program is at work; before that the move would not begin.
    const reach = () => { if (state.offline === machine && log.length > 0) throw new MachineNotReached(`${machine} not reached`); };
    const installing = () => state.installing === `${machine}?` ? Promise.reject(new Error("no answer")) : Promise.resolve(state.installing === machine ? "cairn install" : undefined);
    return { ...real, read: async () => { reach(); if (state.lostAfterAnswer === machine) state.offline = machine; return real.read(); },
      save: async (target, reference) => {
        reach();
        const write = `${machine}: ${String(target.find((one) => one.role === entry.role && one.number === entry.number)?.outcome)}`;
        await cutHere(write);
        saves.push(write);
        const before = await real.read();
        await saveRecordCopy(target, reference, home(machine));
        for (const { role, number, outcome } of await real.read()) {
          if (before.find((one) => one.role === role && one.number === number)?.outcome === outcome) continue;
          log.push(`${machine}: ${outcome}${role !== entry.role ? ` (${role} ${String(number)})` : number === entry.number ? "" : ` (${String(number)})`}`);
        }
        if (machine === names.new) state.installing ??= state.installsAfterOpen;
        await state.during[write]?.();
        await cutHere(`after ${write}`);
      },
      installing,
      async withRestartLocks(start) {
        const running = await installing();
        if (running !== undefined) throw new Error(`${running} is running.`);
        await start();
      } };
  };
  const step = (name: string) => {
    let isDone = false;
    return { name, isDone: () => Promise.resolve(isDone), undo: async () => { await cutHere(`undo ${name}`); log.push(`undo ${name}`); if (options.newIsLostAt === name) state.offline = "new"; await state.during[`undo ${name}`]?.(); },
      run: async () => { await cutHere(name); log.push(name); if (name === "stop" || name === "hold-source") state.isOldRunning = false; await state.during[name]?.(); if (state.failing === name) throw new Error(`${name} failed`); isDone = true; } } satisfies ProgramStep;
  };
  const say = (line: string) => async () => { await cutHere(line); log.push(line); };
  const parts: { -readonly [Key in keyof RoleMoveParts]: RoleMoveParts[Key] } = { copies: { host: copy(names.host), old: copy(names.old), new: copy(names.new) }, reference: entry, entry: () => Promise.resolve(entry),
    prepare: [step("prepare")], isOldRunning: () => Promise.resolve(state.isOldRunning),
    startOldAgain: async () => { await say("start old again")(); state.isOldRunning = true; }, move: [step(options.holdSource ? "hold-source" : "stop"), step("copy")], start: [step("start-new")],
    ...(options.removeSource === undefined ? {} : { removeSource: options.removeSource }),
    isOldGivenUp: () => Promise.resolve(state.isOldGivenUp), forgetPlan: say("forget plan"), report: (line) => log.push(line) };
  const environment = home("program");
  await openProgramRun({ run: "role-move", id: `${entry.role}-${String(entry.number)}`, steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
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
  return { log, saves, state, parts, home, environment, waitsFor, ahead, cutAt, start: (operations?: ConfigWriteOperations) =>
    continueRoleMove(parts, { environment, clock: quietClock, ...(operations === undefined ? {} : { operations }) }) };
}

async function removalJournal(environment: { HOME: string }) {
  const reading = await readProgramRun("role-move", environment);
  assert.equal(reading.kind, "run");
  return { step: reading.run.steps.find(({ name }) => name === "remove-source")?.state, kept: reading.run.summary?.oldCopyKept };
}

void test("a returning old gateway receives started before removal and the host saves verified removal", async (context) => {
  const made = await move(await machines(context), THREE, { holdSource: true, removeSource: async () => {
    assert.equal(await outcomeOf(made.parts.copies.old, ENTRY), "started");
    made.log.push("removal verified");
    return true;
  } });
  made.state.during["new: started"] = () => { made.state.offline = THREE.old; return Promise.resolve(); };
  made.parts.report = (line) => { made.log.push(line); if (line.startsWith("Going on without old:")) made.state.offline = undefined; };
  assert.equal(await made.start(), "completed");
  assert.deepEqual(made.log.slice(-7), ["old: started", "removal verified", "start-new", "host: done", "new: done", "old: done", "forget plan"]);
  assert.deepEqual(await removalJournal(made.environment), { step: "finished", kept: false });
});

void test("only a silent old gateway with a finished hold is recorded as owed", async (context) => {
  for (const [condition, holdSource, step, kept, wasAsked] of [
    ["away", true, "finished", true, false],
    ["lost during removal", true, "finished", true, true],
    ["away without hold", undefined, "begun", undefined, false],
    ["refused", true, "begun", undefined, true],
    ["unverified", true, "begun", undefined, true],
    ["unreadable", true, "begun", undefined, false],
    ["ahead", true, "begun", undefined, false],
  ] as const) {
    let asked = 0;
    const made = await move(await machines(context), THREE, { ...(holdSource === undefined ? {} : { holdSource }), removeSource: () => {
      asked += 1;
      return condition === "refused" ? Promise.reject(new Error("Removal refused.")) : Promise.resolve(false);
    } });
    if (condition === "lost during removal") {
      const remove = made.parts.removeSource!;
      made.parts.removeSource = async (started) => {
        await remove(started);
        made.state.offline = THREE.old;
        throw new MachineNotReached("old not reached while removing");
      };
    } else if (condition.startsWith("away")) {
      made.state.during["new: started"] = () => { made.state.offline = THREE.old; return Promise.resolve(); };
    } else if (condition === "unreadable") {
      made.state.during["old: started"] = () => put(made.home(THREE.old), "damaged");
    } else if (condition === "ahead") {
      made.state.during["old: started"] = () => put(made.home(THREE.old), [said("started", { machine: "third" })]);
    }
    assert.equal(await made.start(), "again", condition);
    assert.deepEqual(await removalJournal(made.environment), { step, kept }, condition);
    assert.equal(made.log.includes("start-new"), kept === true, condition);
    assert.equal(made.log.includes("start old again"), false, condition);
    assert.equal(asked, wasAsked ? 1 : 0, condition);
    if (condition === "ahead") {
      assert.equal((await made.ahead())?.machine, THREE.old);
      made.state.offline = THREE.old;
      assert.equal(await made.start(), "again");
      assert.equal((await made.waitsFor())?.reason, "Waiting for old: old not reached");
      assert.deepEqual(await removalJournal(made.environment), { step, kept });
      assert.equal(made.log.includes("start-new"), false);
    }
    if (kept === true) assert.ok(made.log.some(line => /old.*removal.*owed/iu.test(line)), condition);
  }
});

void test("a retry preserves the removal decision on either side of the journal write", async (context) => {
  for (const [cut, offline, returning] of [
    ["before", false, false], ["after", false, false], ["before", true, false], ["after", true, true], ["before", true, true],
  ] as const) {
    let asks = 0;
    const made = await move(await machines(context), THREE, { holdSource: true, removeSource: () => { asks += 1; return Promise.resolve(true); } });
    if (offline) made.state.during["new: started"] = () => { made.state.offline = THREE.old; return Promise.resolve(); };
    const journalPath = resolveProgramRunPath("role-move", made.environment);
    const stopped = new Error("Stopped at removal journal write.");
    const operations = { ...nodeConfigWriteOperations, commitReplacing: async (from: string, to: string) => {
      if (to !== journalPath) return nodeConfigWriteOperations.commitReplacing(from, to);
      const staged = JSON.parse(await readFile(from, "utf8")) as ProgramRun;
      const finishing = staged.steps.some(({ name, state }) => name === "remove-source" && state === "finished");
      if (finishing && cut === "before") throw stopped;
      await nodeConfigWriteOperations.commitReplacing(from, to);
      if (finishing) throw stopped;
    } };
    await assert.rejects(made.start(operations), /Stopped at removal journal write/u);
    assert.deepEqual(await removalJournal(made.environment), { step: cut === "before" ? "begun" : "finished", kept: cut === "before" ? undefined : offline });
    assert.equal(made.log.includes("start-new"), false);
    if (returning) made.state.offline = undefined;
    assert.equal(await made.start(), offline && !returning ? "again" : "completed");
    assert.deepEqual(await removalJournal(made.environment), { step: "finished", kept: offline && (!returning || cut === "after") });
    assert.equal(asks, offline ? Number(returning && cut === "before") : cut === "before" ? 2 : 1);
    assert.equal(made.log.filter(line => line === "start-new").length, 1);
    assert.equal(made.log.includes("start old again"), false);
  }
});

void test("a failed removal answer survives silence and clears only after verified removal", async (context) => {
  for (const answer of ["refused", "unverified"] as const) {
    const made = await move(await machines(context), THREE, { holdSource: true, removeSource: () =>
      answer === "refused" ? Promise.reject(new Error("The source has run since the stop.")) : Promise.resolve(false) });
    assert.equal(await made.start(), "again", answer);
    made.state.offline = THREE.old;
    assert.equal(await made.start(), "again", answer);
    assert.deepEqual(await removalJournal(made.environment), { step: "begun", kept: undefined }, answer);
    assert.equal(made.log.includes("start-new"), false, answer);
    const readStep = async () => {
      const reading = await readProgramRun("role-move", made.environment);
      assert.equal(reading.kind, "run");
      return reading.run.steps.find(({ name }) => name === "remove-source");
    };
    assert.equal((await readStep())?.removalNeedsVerification, true, answer);
    made.state.offline = undefined;
    made.parts.removeSource = () => Promise.resolve(true);
    assert.equal(await made.start(), "completed", answer);
    assert.equal((await readStep())?.removalNeedsVerification, undefined, answer);
    assert.deepEqual(await removalJournal(made.environment), { step: "finished", kept: false }, answer);
    assert.equal(made.log.filter(line => line === "start-new").length, 1, answer);
  }
});

void test("a gateway source that is also the host must verify removal locally", async (context) => {
  const made = await move(await machines(context), OF_HOST, { holdSource: true, removeSource: () =>
    Promise.reject(new MachineNotReached("Local removal did not answer.")) });
  assert.equal(await made.start(), "again");
  assert.deepEqual(await removalJournal(made.environment), { step: "begun", kept: undefined });
  assert.equal(made.log.includes("start-new"), false);
  made.parts.removeSource = async (started) => {
    assert.equal(started.outcome, "started");
    assert.equal(await outcomeOf(made.parts.copies.host, ENTRY), "started");
    return true;
  };
  assert.equal(await made.start(), "completed");
  assert.deepEqual(await removalJournal(made.environment), { step: "finished", kept: false });
  assert.deepEqual(made.saves.filter(save => save.endsWith(": started")), ["old: started", "new: started"]);
});

void test("a host move ignores a gateway source removal callback", async (context) => {
  const made = await move(await machines(context), OF_HOST, { role: "host", removeSource: () => assert.fail("gateway removal ran for a host move") });
  assert.equal(await made.start(), "completed");
  assert.deepEqual(await removalJournal(made.environment), { step: undefined, kept: undefined });
  assert.deepEqual(made.log, ["prepare", "old: open", "new: open", "stop", "copy", "old: started", "new: started", "start-new", "new: done", "old: done", "forget plan"]);
});

void test("a move writes open on host, old and new before anything stops, and started on the host before the new machine", async (context) => {
  const three = await move(await machines(context), { host: "host", old: "old", new: "new" });
  assert.equal(await three.start(), "completed");
  assert.deepEqual(three.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "host: started", "new: started", "old: started", "start-new",
    "host: done", "new: done", "old: done", "forget plan"]);
  const own = await move(await machines(context), { host: "old", old: "old", new: "new" });
  assert.equal(await own.start(), "completed");
  assert.deepEqual(own.log, ["prepare", "old: open", "new: open", "stop", "copy", "old: started", "new: started", "start-new", "new: done", "old: done", "forget plan"]);
  assert.deepEqual(own.saves.filter((save) => save.endsWith(": started")), ["old: started", "new: started"]);
});

void test("a local open write waits for the gateway command lock", async (context) => {
  const environment = (await machines(context))("host");
  const copy = localRecordCopy("host", environment);
  const held = await tryTakeRunLock(resolveInstallLockPath(environment), "cairn model-gateway update");
  assert.equal(held.kind, "held");
  try {
    await assert.rejects(copy.save([said("open")], ENTRY), /cairn model-gateway update is running/u);
    assert.deepEqual(await copy.read(), []);
  } finally { held.lock.release(); }
  await copy.save([said("open")], ENTRY);
  assert.deepEqual(await copy.read(), [said("open")]);
});

void test("a saved gateway role plan blocks a new open on every participant", async (context) => {
  const home = await machines(context);
  const opening = said("open");
  for (const name of Object.values(THREE)) {
    const environment = home(name);
    const copy = localRecordCopy(name, environment);
    const config = resolveConfigFilePath(environment);
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify({ daemon: { nodeId: name } }));
    const save = name === THREE.host ? copy.save : (target: readonly HostRecordEntry[], reference: MoveReference) =>
      withMoveRecordSave(target, reference, environment, () => saveRecordCopy(target, reference, environment));
    const path = gatewayRoleSavedPath(environment);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, "{unreadable plan");
    await assert.rejects(save([opening], ENTRY), {
      message: `${name} has a saved gateway role plan; run cairn role-move end --cleanup-gateways there.`,
    });
    assert.deepEqual(await copy.read(), []);
    await rm(path);
    await save([opening], ENTRY);
    await writeFile(path, "{}");
    await save([opening], ENTRY);
    await save([said("went-back")], ENTRY);
    assert.deepEqual(await copy.read(), [said("went-back")]);
    assert.equal(await readFile(path, "utf8"), "{}");
  }
});

void test("visible started waits for durable confirmation before the destination starts", async (context) => {
  const made = await move(await machines(context), THREE);
  const environment = made.home(THREE.host);
  let failFlush = true;
  const operations = { ...nodeConfigWriteOperations, flushFolder: (folder: string) => failFlush
    ? Promise.reject(new Error("injected folder flush failure")) : nodeConfigWriteOperations.flushFolder!(folder) };
  const host = made.parts.copies.host;
  const local = localRecordCopy(THREE.host, environment, operations);
  made.parts.copies = { ...made.parts.copies, host: {
    ...host, confirmDurable: local.confirmDurable,
    save: (target, reference) => target.some(entry => entry.outcome === "started") ? saveRecordCopy(target, reference, environment, operations) : host.save(target, reference),
  } };
  assert.equal(await made.start(), "again");
  assert.equal(await outcomeOf(host, ENTRY), "started");
  assert.equal(await outcomeOf(made.parts.copies.new, ENTRY), "open");
  assert.equal(made.log.includes("start-new") || made.log.includes("start old again"), false);
  assert.equal((await made.waitsFor())?.step, "started");
  failFlush = false;
  assert.equal(await made.start(), "completed");
  assert.equal(made.log.includes("start-new"), true);
});

void test("a destination ahead at started keeps the move waiting without starting either side", async (context) => {
  const made = await move(await machines(context), THREE);
  made.state.during.copy = () => put(made.home(THREE.new), [said("started")]);
  assert.equal(await made.start(), "again");
  assert.equal((await made.waitsFor())?.step, "started");
  assert.equal((await made.ahead())?.machine, THREE.new);
  assert.equal(await outcomeOf(made.parts.copies.host, ENTRY), "open");
  assert.equal(made.log.includes("start-new") || made.log.includes("start old again"), false);
});

void test("a go-back during record checks prevents the next open or stop operation", async (context) => {
  for (const when of ["before-open", "before-stop"] as const) {
    const { environment, log, parts, state } = await move(await machines(context), THREE);
    let requested = false;
    const next = parts.copies.new;
    const copies = { ...parts.copies, new: {
      ...next,
      read: () => { if (when === "before-open") requested = true; return next.read(); },
      installing: () => { if (when === "before-stop") requested = true; return next.installing(); },
    } };
    const guardWrite = (write: () => Promise<void>) => requested ? Promise.reject(new Error("The operator asked to go back.")) : write();
    const control = { environment, decision: () => Promise.resolve(requested ? "go-back" as const : undefined), writeUnlessGoingBack: guardWrite };
    assert.equal(await continueRoleMove({ ...parts, copies }, { environment, clock: quietClock }, control), "went-back", when);
    assert.equal(log.includes("host: open"), when === "before-stop", when);
    assert.equal(log.includes("stop"), false, when);
    assert.equal(state.isOldRunning, true, when);
  }
});

void test("a resumed go-back before open checks the peers before restarting the old side", async (context) => {
  const { environment, log, parts, state, home } = await move(await machines(context), THREE);
  const reading = await readProgramRun("role-move", environment);
  assert.equal(reading.kind, "run");
  const finished = new Set(["check-host-installs", "prepare", "start-old-again"]);
  await saveProgramRun({ ...reading.run, steps: reading.run.steps.map((item) => finished.has(item.name)
    ? { ...item, state: "finished", at: reading.run.startedAt } : item) }, environment);
  await put(home("new"), [said("started")]);
  state.isOldRunning = false;
  const control = { environment, decision: () => Promise.resolve("go-back" as const), writeUnlessGoingBack: (write: () => Promise<void>) => write() };
  assert.equal(await continueRoleMove(parts, { environment, clock: quietClock }, control), "again");
  assert.equal(state.isOldRunning, false);
  assert.equal(log.includes("start old again"), false);
});

void test("a post-open legacy journal binds before resuming and refuses a reused move number", async (context) => {
  const home = await machines(context);
  const made = await move(home, THREE);
  const reading = await readProgramRun("role-move", made.environment);
  assert.equal(reading.kind, "run");
  const openIndex = reading.run.steps.findIndex(step => step.name === "open");
  const journal = { ...reading.run, steps: reading.run.steps.map((step, index) => index <= openIndex
    ? { ...step, state: "finished" as const, at: ENTRY.at } : step) };
  for (const machine of Object.values(THREE)) await put(home(machine), [said("open")]);
  await saveProgramRun(journal, made.environment);
  made.state.during.stop = async () => {
    const saved = await readProgramRun("role-move", made.environment);
    assert.equal(saved.kind === "run" && saved.run.recordAt, ENTRY.at);
  };
  assert.equal(await made.start(), "completed");
  const restored = { ...ENTRY, at: "2027-01-15T18:31:00.000Z" };
  made.parts.entry = () => Promise.resolve(restored);
  for (const machine of Object.values(THREE)) await put(home(machine), [said("open", restored)]);
  await saveProgramRun(journal, made.environment);
  assert.equal(await made.start(), "again");
  assert.match((await made.waitsFor())?.reason ?? "", /another recorded yes/u);
  made.parts.entry = () => Promise.resolve(ENTRY);
  await put(home(THREE.host), [said("open", { machine: "third" })]);
  await saveProgramRun(journal, made.environment);
  assert.equal(await made.start(), "again");
  assert.match((await made.waitsFor())?.reason ?? "", /another recorded yes/u);
});

void test("a gateway move that fails writes went back on new, host and old before the old side starts again", async (context) => {
  const failed = await move(await machines(context), { host: "host", old: "old", new: "new" }, { failing: "copy" });
  assert.equal(await failed.start(), "went-back");
  assert.deepEqual(failed.log, ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "undo copy", "undo stop",
    "new: went-back", "host: went-back", "old: went-back", "start old again", "undo prepare"]);
  for (const [names, options, written] of [
    [OF_HOST, {}, ["new: went-back", "old: went-back"]],
    [OF_HOST, { role: "host" }, ["old: went-back", "new: went-back"]],
    [THREE, { newIsLostAt: "copy" }, ["host: went-back", "old: went-back"]],
  ] as const) {
    const made = await move(await machines(context), names, { ...options, failing: "copy" });
    assert.equal(await made.start(), "went-back");
    assert.deepEqual(made.saves.filter((save) => save.endsWith(": went-back")), written);
    assert.deepEqual(made.log.slice(-written.length - 2), [...written, "start old again", "undo prepare"]);
    assert.equal(made.log.includes("start-new"), false);
    if ("newIsLostAt" in options) {
      assert.ok(made.log.some((line) => line.startsWith("Going on without new:")));
      assert.equal(await outcomeOf(localRecordCopy(names.new, made.home(names.new)), ENTRY), "open");
    }
  }
});

void test("a rollback checks the old record before writing went back on the destination", async (context) => {
  const made = await move(await machines(context), THREE, { failing: "copy" });
  made.state.during["undo stop"] = () => put(made.home(THREE.old), [said("started", { machine: "third" })]);
  assert.equal(await made.start(), "again");
  assert.equal((await made.ahead())?.machine, THREE.old);
  assert.equal(await outcomeOf(made.parts.copies.new, ENTRY), "open");
  assert.equal(made.log.includes("start-new") || made.log.includes("start old again"), false);
});

void test("a gateway move reports an unreachable old machine at started and waits for a record that does not fit", async (context) => {
  for (const condition of ["away", "misfit"] as const) {
    const made = await move(await machines(context), THREE);
    made.state.during["new: started"] = () => {
      delete made.state.during["new: started"];
      if (condition === "misfit") return put(made.home(THREE.old), [said("started", { machine: "third" })]);
      made.state.offline = THREE.old;
      return Promise.resolve();
    };
    assert.equal(await made.start(), "again", condition);
    assert.equal(made.log.includes("start old again"), false, condition);
    if (condition === "away") {
      const report = made.log.findIndex((line) => line.startsWith("Going on without old:"));
      assert.ok(report > made.log.indexOf("new: started") && report < made.log.indexOf("start-new"));
      assert.equal((await made.waitsFor())?.step, "done");
      assert.equal(await outcomeOf(localRecordCopy(THREE.old, made.home(THREE.old)), ENTRY), "open");
      made.state.offline = undefined;
    } else {
      assert.equal(made.log.includes("start-new"), false);
      assert.equal((await made.ahead())?.machine, THREE.old);
      await put(made.home(THREE.old), [said("open")]);
    }
    assert.equal(await made.start(), "completed");
    assert.equal(await outcomeOf(made.parts.copies.old, ENTRY), "done");
    assert.equal(made.log.filter((line) => line === "start-new").length, 1);
  }
});

void test("a machine that is away before open leaves nothing open and nothing stopped, and only a new machine that isn't the host may stay away", async (context) => {
  const back = ["undo prepare"];
  for (const { machines: names, offline, first } of [
    { machines: { host: "host", old: "old", new: "new" }, offline: "new", first: "went-back" }, { machines: { host: "host", old: "old", new: "new" }, offline: "old", first: "again" },
    { machines: { host: "new", old: "old", new: "new" }, offline: "new", first: "again" }] as const) {
    const { log, start, state, waitsFor } = await move(await machines(context), names, { offline });
    assert.equal(await start(), first, offline);
    assert.deepEqual(log, first === "again" ? ["prepare"] : ["prepare", "Going on without new: Waiting for new: new not reached", ...back]);
    if (first === "went-back") continue;
    assert.equal((await waitsFor())?.reason, `Waiting for ${offline}: ${offline} not reached`);
    state.offline = undefined;
    assert.equal(await start(), "went-back");
    assert.deepEqual(log, ["prepare", ...back]);
  }
});

void test("a machine that is lost on the way keeps the move waiting with its name, forward and back, and it goes on once the machine answers", async (context) => {
  for (const { lostAt, offline, failing, step, last, end = "completed" } of [
    { lostAt: "copy", offline: "old", step: "started", last: "copy" }, { lostAt: "copy", offline: "new", step: "started", last: "copy" },
    { lostAt: "start-new", offline: "old", step: "done", last: "new: done" }, { lostAt: "copy", offline: "old", failing: "copy", step: "open", last: "undo stop", end: "went-back" },
  ] as ReadonlyArray<{ lostAt: string; offline: string; failing?: string; step: string; last: string; end?: string }>) {
    const { log, start, state, waitsFor } = await move(await machines(context), { host: "host", old: "old", new: "new" }, failing === undefined ? {} : { failing });
    state.during[lostAt] = () => { state.offline = offline; return Promise.resolve(); };
    for (const when of ["in the run", "next start"]) {
      assert.equal(await start(), "again", when);
      assert.partialDeepStrictEqual(await waitsFor(), { step, reason: `Waiting for ${offline}: ${offline} not reached` });
      assert.equal(log.findLast((line) => !line.startsWith("gateways-7 waits: ")), last);
    }
    state.offline = undefined;
    assert.equal(await start(), end);
    assert.equal(log.some((line) => line.includes("went-back") || line.startsWith("undo") || line === "start old again"), end === "went-back");
  }
});

void test("a program that was stopped goes on with the machine it hasn't told or the step it hasn't done", async (context) => {
  const three = { host: "host", old: "old", new: "new" }, ofHost = { host: "old", old: "old", new: "new" };
  for (const { names = three, place, failing, last, rest, end = "completed" } of [
    { place: "old: open", last: "host: open", rest: ["old: open", "new: open", "stop"] },
    { place: "new: started", last: "host: started", rest: ["new: started", "old: started", "start-new"] },
    { place: "after new: started", last: "new: started", rest: ["old: started", "start-new", "host: done"] },
    // In a move of the host the new machine is told of the end first, while the old host still says started.
    { names: ofHost, place: "old: done", last: "new: done", rest: ["old: done", "forget plan"] },
    { place: "old: went-back", failing: "copy", last: "host: went-back", rest: ["old: went-back", "start old again", "undo prepare"], end: "went-back" },
    { place: "after new: went-back", failing: "copy", last: "new: went-back", rest: ["host: went-back", "old: went-back", "start old again"], end: "went-back" },
    // The record is closed by the program itself here, and the old side is still stopped.
    { place: "start old again", failing: "copy", last: "old: went-back", rest: ["start old again", "undo prepare"], end: "went-back" },
    { place: "forget plan", last: "old: done", rest: ["forget plan"] },
  ] as ReadonlyArray<{ names?: Machines; place: string; failing?: string; last: string; rest: string[]; end?: string }>) {
    const { log, start, cutAt } = await move(await machines(context), names, failing === undefined ? {} : { failing });
    await cutAt(place);
    assert.equal(log.at(-1), last);
    const length = log.length;
    assert.equal(await start(), end);
    assert.deepEqual(log.slice(length, length + 3), rest);
    assert.equal(log.includes("start old again"), end === "went-back");
    assert.equal(log.filter((line) => line === "start-new").length, end === "completed" ? 1 : 0);
  }
});

void test("the operator can end the wait for an old machine that never comes back, and that machine still can't start", async (context) => {
  const home = await machines(context);
  const { log, start, state } = await move(home, { host: "host", old: "old", new: "new" });
  state.during["start-new"] = () => { Object.assign(state, { offline: "old", isOldGivenUp: true }); return Promise.resolve(); };
  assert.equal(await start(), "completed");
  assert.deepEqual(log.slice(-3), ["host: done", "new: done", "forget plan"]);
  assert.equal(await outcomeOf(localRecordCopy("old", home("old")), ENTRY), "started");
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
      assert.ok(first.log.includes("Going on without new: Waiting for new: new not reached"));
    } else await put(home("new"), [said("open")]);
    const second = await move(home, names, { number: 8 });
    assert.equal(await second.start(), hostKnows ? "completed" : "again");
    assert.deepEqual(second.log.slice(0, 6), hostKnows ? ["prepare", "host: open", "old: open", "new: went-back (7)", "new: open", "stop"]
      : ["prepare"]);
    if (!hostKnows) assert.equal((await second.waitsFor())?.reason, "Waiting for new: its record says gateways 7 to new is open, which doesn't fit the host's.");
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

void test("a record that doesn't fit the journal or the host's record stops the run: it writes, copies and starts nothing, and says why", async (context) => {
  const later = (outcome: HostRecordEntry["outcome"]) => said(outcome, { number: 8, machine: "third", previousMachine: "new", at: "2027-01-16T18:30:00.000Z" });
  const newer = "The host's record has a newer gateways entry (number 8).";
  const notThatFar = (outcome: string) => `The host's record says ${outcome}, but this journal hasn't come that far.`;
  const ahead = (machine: string, outcome: string, to = "new", number = 7) => `Waiting for ${machine}: its record says gateways ${String(number)} to ${to} is ${outcome}, which doesn't fit the host's.`;
  await Promise.all(([
    { name: "somebody wrote went back", cutAt: "copy", machine: "host", entries: [said("went-back")], reason: notThatFar("went-back") },
    { name: "somebody wrote done", cutAt: "start-new", machine: "host", entries: [said("done")], reason: notThatFar("done") },
    { name: "the host is at started", cutAt: "copy", machine: "host", entries: [said("started")], reason: notThatFar("started"), runsOn: "new" },
    { name: "the host has no entry any more", cutAt: "copy", machine: "host", entries: [], reason: "The host's record has no entry for gateways 7." },
    { name: "a newer move on the host, forward", cutAt: "new: open", machine: "host", entries: [said("went-back"), later("started")], reason: newer },
    { name: "a newer move on the host, back", cutAt: "old: went-back", failing: "copy", machine: "host", entries: [said("went-back"), later("started")], reason: newer },
    { name: "a newer move on the host, at done", cutAt: "old: done", machine: "host", entries: [said("done"), later("open")], reason: newer },
    { name: "a newer move on the new machine, forward", cutAt: "copy", machine: "new", entries: [said("done"), later("started")], reason: ahead("new", "started", "third", 8), runsOn: "third" },
    { name: "a newer move on the new machine, back", cutAt: "host: went-back", failing: "copy", machine: "new", entries: [said("done"), later("started")], reason: ahead("new", "started", "third", 8), runsOn: "third" },
    { name: "a newer move on the old machine, forward", cutAt: "copy", machine: "old", entries: [said("done"), later("done")], reason: ahead("old", "done", "third", 8), runsOn: "third" },
    { name: "a newer move on the old machine, back", cutAt: "host: went-back", failing: "copy", machine: "old", entries: [said("done"), later("done")], reason: ahead("old", "done", "third", 8), runsOn: "third" },
    { name: "the new machine is at started, back", cutAt: "host: went-back", failing: "copy", machine: "new", entries: [said("started")], reason: ahead("new", "started"), runsOn: "new" },
    { name: "the new machine's record can't be read, back", cutAt: "host: went-back", failing: "copy", machine: "new", entries: "damaged", reason: /^Waiting for new: Can't read .*host-record\.json: /u },
    { name: "the host has no entry any more, back", cutAt: "start old again", failing: "copy", machine: "host", entries: [], reason: ahead("old", "went-back"), runsOn: null, ahead: "old" },
    { name: "the host's record can't be read", cutAt: "copy", machine: "host", entries: "damaged", reason: /^Waiting for host: Can't read .*host-record\.json: /u },
    { name: "the host itself has the number for another move", cutAt: "host: open", machine: "host", entries: [said("open", { machine: "third" })], reason: "The host's record has another move as gateways 7." },
    { name: "the number for a move to another machine", cutAt: "host: open", machine: "new", entries: [said("done", { machine: "third" })], reason: ahead("new", "done", "third"), runsOn: "third" },
    { name: "the number for a move at another time", cutAt: "host: open", machine: "old", entries: [said("open", { at: "2027-01-10T18:30:00.000Z" })], reason: ahead("old", "open"), runsOn: null },
    { name: "the host's disk was put back to before open", cutAt: "host: open", machine: "new", entries: [said("started")], reason: ahead("new", "started"), runsOn: "new" },
  ] as ReadonlyArray<{ name: string; cutAt: string; failing?: string; machine: string; entries: HostRecordEntry[] | "damaged"; reason: string | RegExp; runsOn?: string | null; ahead?: string }>).map(async ({ name, cutAt, failing, machine, entries, reason, runsOn, ahead: isAhead = machine }) => {
    const home = await machines(context);
    const made = await move(home, { host: "host", old: "old", new: "new" }, failing === undefined ? {} : { failing });
    await made.cutAt(cutAt);
    await put(home(machine), entries);
    const records = () => Promise.all(["host", "old", "new"].map((one) => readFile(resolveHostRecordPaths(home(one)).recordPath, "utf8").catch(() => "none")));
    const [before, length] = [await records(), made.log.length];
    for (const when of ["first", "again"]) assert.equal(await made.start(), "again", `${name}, ${when}`);
    assert.deepEqual(made.log.slice(length).filter((line) => !line.startsWith("gateways-7 waits: ")), [], name);
    assert.deepEqual(await records(), before, name);
    const why = (await made.waitsFor())?.reason ?? "";
    if (typeof reason === "string") assert.equal(why, reason, name);
    else assert.match(why, reason, name);
    assert.deepEqual(await made.ahead(), runsOn === undefined ? undefined : { machine: isAhead, role: "gateways", number: entries === "damaged" ? 0 : entries.at(-1)?.number ?? 7, runsOn }, name);
  }));
});

void test("a host whose disk was put back to the middle of a move neither copies nor goes back while the new machine is further or gives no answer", async (context) => {
  for (const [reached, machine, outcome, failing] of [["after new: started", "new", "started", undefined], ["forget plan", "old", "done", undefined], ["after new: started", "new", "started", "copy"]] as const) {
    const home = await machines(context);
    const before = await move(home, { host: "host", old: "old", new: "new" });
    await before.cutAt("copy");
    const folders = [home("host").HOME, home("program").HOME];
    for (const folder of folders) await cp(folder, `${folder}-copy`, { recursive: true });
    await before.cutAt(reached);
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
    assert.deepEqual(await before.ahead(), { machine, role: "gateways", number: 7, runsOn: "new" });
  }
  // Put back to before "open": the new machine is first asked there, and nothing starts beside it.
  const home = await machines(context);
  const early = await move(home, THREE);
  await early.cutAt("prepare");
  await put(home("new"), [said("started")]);
  early.state.isOldRunning = false;
  for (const when of ["first", "again"]) assert.equal(await early.start(), "again", when);
  assert.deepEqual(early.log.filter((line) => !line.startsWith("gateways-7 waits: ")), ["prepare"]);
  assert.deepEqual(await early.ahead(), { machine: "new", role: "gateways", number: 7, runsOn: "new" });
});

const FORWARD = ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "host: started", "new: started", "start-new", "host: done", "new: done", "old: done", "forget plan"];
const GATEWAY_FORWARD = ["prepare", "host: open", "old: open", "new: open", "stop", "copy", "host: started", "new: started", "old: started", "start-new", "host: done", "new: done", "old: done", "forget plan"];
const BACK = ["undo copy", "undo stop", "host: went-back", "old: went-back", "new: went-back", "start old again", "undo prepare"];
const GATEWAY_BACK = ["undo copy", "undo stop", "new: went-back", "host: went-back", "old: went-back", "start old again", "undo prepare"];
// In a move of the host the old machine is the host, so it stands only once in the list.
const places = (names: Machines, list: readonly string[]) => names === THREE ? list : list.filter((place) => !place.startsWith("host: "));

for (const [what, names, role] of [["the gateways", THREE, "gateways"], ["the host", OF_HOST, "host"]] as const) {
  void test(`a move of ${what} that stopped at any step starts no side while the old or the new machine has a newer entry, and names the machine`, async (context) => {
    const rows = ([["forward", role === "gateways" ? GATEWAY_FORWARD : places(names, FORWARD)], ["back", role === "gateways" ? GATEWAY_BACK : places(names, BACK)]] as const).flatMap(([direction, list]) =>
      list.flatMap((place) => (["old", "new"] as const).map((machine) => ({ direction, place, machine, isLast: place === list.at(-1) }))));
    // Side by side: each row has its own machines and mostly waits for the disk.
    await Promise.all(rows.map(async ({ direction, place, machine, isLast }) => {
      const home = await machines(context);
      const made = await move(home, names, { ...direction === "back" ? { failing: "copy" } : {}, ...role === "host" ? { role } : {} });
      await made.cutAt(place);
      if (role === "gateways" && place === "old: started") assert.equal(made.log.includes("start-new"), false, place);
      await put(home(machine), [said("started", { role, number: 8, machine: "third", previousMachine: "new", at: "2027-01-16T18:30:00.000Z" })]);
      const length = made.log.length;
      // Only the plan is left at these two, so nothing is asked and nothing can start.
      const isOver = isLast && machine !== names.host;
      const where = `${direction}, ${place}, newer on ${machine}`;
      assert.equal(await made.start(), isOver ? direction === "forward" ? "completed" : "went-back" : "again", where);
      assert.deepEqual(made.log.slice(length).filter((line) => line === "start-new" || line === "start old again"), [], where);
      if (isOver) return;
      assert.equal((await made.waitsFor())?.reason, machine === names.host ? `The host's record has a newer ${role} entry (number 8).`
        : `Waiting for ${machine}: its record says ${role} 8 to third is started, which doesn't fit the host's.`, where);
    }));
  });
}

void test("only the machine whose side stays off may give no answer: the new one on the way back, the old one after started", async (context) => {
  const passed = (machine: string) => `Going on without ${machine}: Waiting for ${machine}: ${machine} not reached`;
  const waits = (machine: string) => `gateways-7 waits: Waiting for ${machine}: ${machine} not reached`;
  for (const { place, failing, offline, first, rest } of [
    { place: "start-new", offline: "old", first: "again", rest: [passed("old"), "start-new", "host: done", "new: done"] },
    { place: "start-new", offline: "new", first: "again", rest: [waits("new")] },
    { place: "copy", offline: "old", first: "again", rest: [waits("old")] },
    { place: "start old again", failing: "copy", offline: "new", first: "went-back", rest: [passed("new"), "start old again", "undo prepare"] },
    { place: "start old again", failing: "copy", offline: "old", first: "again", rest: [waits("old")] },
    // Nothing was stopped, so no side starts and nobody is asked.
    { place: "undo prepare", failing: "prepare", offline: "old", first: "went-back", rest: ["undo prepare"] },
  ] as ReadonlyArray<{ place: string; failing?: string; offline: string; first: string; rest: string[] }>) {
    const { log, state, start, cutAt } = await move(await machines(context), THREE, failing === undefined ? {} : { failing });
    await cutAt(place);
    const length = log.length;
    state.offline = offline;
    assert.equal(await start(), first, `${place}, ${offline} away`);
    assert.deepEqual(log.slice(length), rest, `${place}, ${offline} away`);
  }
});

void test("a machine that was ahead stays so while it gives no answer, and only its own answer that fits forgets it", async (context) => {
  const home = await machines(context);
  const known = { machine: "new", role: "gateways", number: 7, runsOn: "new" };
  const { log, state, start, cutAt, ahead } = await move(home, THREE, { failing: "copy" });
  await cutAt("start old again");
  await put(home("new"), [said("started")]);
  assert.equal(await start(), "again");
  assert.deepEqual(await ahead(), known);
  const length = log.length;
  for (const offline of ["new", "old"]) {
    state.offline = offline;
    if (offline === "old") await put(home("new"), [said("went-back")]);
    assert.equal(await start(), "again", offline);
    assert.deepEqual(await ahead(), known, offline);
  }
  assert.deepEqual(log.slice(length).filter((line) => !line.startsWith("gateways-7 waits: ")), []);
  state.offline = undefined;
  await cutAt("start old again");
  assert.equal(await ahead(), undefined);
  assert.equal(await start(), "went-back");
  // At "done" nobody is asked before the step, so that start forgets nothing either.
  const atDone = await move(await machines(context), THREE);
  atDone.state.during["start-new"] = async () => { await put(atDone.home("old"), [said("done", { machine: "third" })]); };
  for (const offline of [undefined, "old"]) {
    atDone.state.offline = offline;
    assert.equal(await atDone.start(), "again");
    assert.deepEqual(await atDone.ahead(), { ...known, machine: "old", runsOn: "third" }, offline ?? "all there");
  }
});

void test("an old machine that was ahead and fits again is forgotten on the way back, although the new machine gives no answer", async (context) => {
  const home = await machines(context);
  const { state, start, cutAt, ahead } = await move(home, THREE, { failing: "copy" });
  await cutAt("start old again");
  await put(home("old"), [said("done", { machine: "third" })]);
  assert.equal(await start(), "again");
  assert.deepEqual(await ahead(), { machine: "old", role: "gateways", number: 7, runsOn: "third" });
  await put(home("old"), [said("went-back")]);
  state.offline = "new";
  await cutAt("start old again");
  assert.equal(await ahead(), undefined);
  assert.equal(await start(), "went-back");
});

void test("a machine that says it is ahead when the move opens, and then gives no answer, keeps the old side off", async (context) => {
  const home = await machines(context);
  const { log, state, start, ahead } = await move(home, THREE);
  state.during["prepare"] = async () => { await put(home("new"), [said("started")]); state.lostAfterAnswer = "new"; };
  for (const when of ["in the run", "next start"]) {
    assert.equal(await start(), "again", when);
    assert.deepEqual(await ahead(), { machine: "new", role: "gateways", number: 7, runsOn: "new" }, when);
  }
  assert.ok(!log.includes("start old again"));
});

void test("after a move of the host the new host has the gateways' entries too, so a later move of the gateways completes", async (context) => {
  const home = await machines(context);
  await put(home("old"), [said("done", { number: 3, machine: "old", previousMachine: null })]);
  const ofHost = await move(home, OF_HOST, { role: "host", number: 2 });
  assert.equal(await ofHost.start(), "completed");
  const later = await move(home, { host: "new", old: "old", new: "third" }, { number: 4 });
  assert.equal(await later.start(), "completed");
});

void test("a move goes back before anything stops while Cairn is being installed on one of its machines, or when nobody can tell", async (context) => {
  const opened = ["prepare", "host: open", "old: open", "new: open", "new: went-back", "host: went-back", "old: went-back", "undo prepare"];
  for (const [when, installing, reason, log] of [["installing", "host", "cairn install is running on host.", []], ["installsAfterOpen", "host", "cairn install is running on host.", opened],
    ["installsAfterOpen", "old", "cairn install is running on old.", opened], ["installsAfterOpen", "new", "cairn install is running on new.", opened],
    ["installsAfterOpen", "new?", "Can't tell whether Cairn is being installed on new: no answer", opened]] as const) {
    const beside = await move(await machines(context), THREE);
    beside.state[when] = installing;
    assert.equal(await beside.start(), "went-back", installing);
    assert.deepEqual(beside.log, log, installing);
    const reading = await readProgramRun("role-move", beside.environment);
    assert.equal(reading.kind === "run" ? reading.run.reason : undefined, reason);
  }
});

void test("the way back starts the old side only if it doesn't run and nothing installs there, and waits while nobody can tell", async (context) => {
  const lost = await move(await machines(context), THREE, { failing: "copy" });
  const { isOldRunning } = lost.parts;
  lost.parts.isOldRunning = () => Promise.reject(new MachineNotReached("old not reached"));
  assert.equal(await lost.start(), "again");
  assert.partialDeepStrictEqual(await lost.waitsFor(), { step: "start-old-again", reason: "Waiting for old: old not reached" });
  lost.parts.isOldRunning = isOldRunning;
  for (const [installing, reason] of [["old", "Waiting for old: cairn install is running."], ["old?", "Waiting for old: no answer"]] as const) {
    lost.state.installing = installing;
    assert.equal(await lost.start(), "again", installing);
    assert.partialDeepStrictEqual(await lost.waitsFor(), { step: "start-old-again", reason });
  }
  assert.equal(lost.log.includes("start old again"), false);
  lost.state.installing = "new";
  assert.equal(await lost.start(), "went-back");
  assert.deepEqual(lost.log.slice(-2), ["start old again", "undo prepare"]);
});

void test("the old side keeps both install locks until it is ready again", async (context) => {
  const home = await machines(context);
  const made = await move(home, OF_HOST, { role: "host", failing: "copy" });
  const environment = home("old");
  const old = localRecordCopy("old", environment);
  const parts = { ...made.parts, copies: { ...made.parts.copies, old, host: old } };
  const entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  const goingBack = continueRoleMove({ ...parts, startOldAgain: async () => {
    entered.resolve();
    await ready.promise;
  } }, { environment: made.environment, clock: quietClock });
  try {
    await Promise.race([entered.promise, goingBack.then(result => assert.fail(result))]);
    assert.equal(await outcomeOf(old, parts.reference), "went-back");
    for (const path of [resolveInstallLockPath(environment), resolveSetupLockPath(environment)]) {
      const attempt = await tryTakeRunLock(path);
      if (attempt.kind === "held") attempt.lock.release();
      assert.equal(attempt.kind, "busy");
    }
  } finally { ready.resolve(); }
  assert.equal(await goingBack, "went-back");
  assert.equal(await old.installing(), undefined);
});

void test("unreadable restart locks or update state leave the old side pending and name its machine", async (context) => {
  for (const failure of ["lock", "update"] as const) {
    const home = await machines(context);
    const made = await move(home, OF_HOST, { role: "host", failing: "copy" });
    const environment = home("old");
    const old = localRecordCopy("old", environment);
    const path = resolveInstallLockPath(environment);
    const parts = { ...made.parts, copies: { ...made.parts.copies, old: {
      ...made.parts.copies.old,
      withRestartLocks: failure === "lock" ? old.withRestartLocks! : (start: () => Promise<void>) =>
        withMoveRestartLocks(environment, start, "win32", () => Promise.reject(new Error("Cannot read the update task."))),
    } } };
    if (failure === "lock") {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await mkdir(path, { mode: 0o700 });
      if (process.platform !== "win32") assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
    }
    assert.equal(await continueRoleMove(parts, { environment: made.environment, clock: quietClock }), "again");
    const reason = (await made.waitsFor())?.reason ?? "";
    assert.match(reason, failure === "lock" ? /^Waiting for old: .*run-lock-failed/u : /^Waiting for old: Cannot read the update task/u);
    assert.ok(!made.log.includes("start old again"));
  }
});

void test("a move names handoff recovery or restore holding a lock after the records open", async (context) => {
  for (const [resolve, command] of [[resolveSetupLockPath, "connector handoff recovery"], [resolveInstallLockPath, "Windows host-state restore"]] as const) {
    const home = await machines(context);
    const made = await move(home, THREE);
    const copies = made.parts.copies;
    const next = localRecordCopy("new", home("new"));
    let release: (() => void) | undefined;
    const save: RecordCopy["save"] = async (target, reference) => {
      await next.save(target, reference);
      if (await outcomeOf(next, reference) !== "open") return;
      const attempt = await tryTakeRunLock(resolve(home("new")), command);
      assert.equal(attempt.kind, "held");
      release = attempt.lock.release;
    };
    try {
      assert.equal(await continueRoleMove({ ...made.parts, copies: { ...copies, new: { ...next, save } } },
        { environment: made.environment, clock: quietClock }), "went-back");
      const reading = await readProgramRun("role-move", made.environment);
      assert.equal(reading.kind === "run" && reading.run.reason, `${command} is running on new.`);
      assert.ok(!made.log.includes("stop"));
    } finally { release?.(); }
  }
});

void test("another move that still runs in the host's record opens nothing", async (context) => {
  const home = await machines(context);
  await put(home("host"), [said("started", { role: "host", number: 2 })]);
  const { log, start, waitsFor } = await move(home, { host: "host", old: "old", new: "new" });
  assert.equal(await start(), "went-back");
  assert.deepEqual(log, ["prepare", "undo prepare"]);
  assert.equal((await waitsFor())?.reason, "Moving host to new (number 2).");
});

void test("a move ended while a retry waits for a machine stays ended, and was shown alive before the first question", async (context) => {
  const made = await move(await machines(context), THREE);
  await made.cutAt("host: open");
  await utimes(resolveProgramRunPath("role-move", made.environment), new Date(0), new Date(0));
  let seen: number | undefined;
  const silent: RecordCopy = { ...made.parts.copies.new, read: async () => {
    seen = await programRunSeenAt("role-move", made.environment);
    await removeProgramRun("role-move", made.environment);
    throw new MachineNotReached("new not reached");
  } };
  assert.equal(await continueRoleMove({ ...made.parts, copies: { ...made.parts.copies, new: silent } }, { environment: made.environment, clock: quietClock }), "again");
  assert.ok(seen !== undefined && seen > 0);
  assert.equal((await readProgramRun("role-move", made.environment)).kind, "none");
});

void test("a receiver's key goes into the open entry on the host and both machines, and a newer attempt replaces it", async (context) => {
  const home = await machines(context);
  for (const machine of ["host", "old", "new"]) await put(home(machine), [said("open")]);
  const copies = { host: localRecordCopy("host", home("host")), old: localRecordCopy("old", home("old")), new: localRecordCopy("new", home("new")) };
  const parts = { copies, reference: ENTRY, entry: () => Promise.resolve(ENTRY) };
  const keysOf = async () => Promise.all([copies.host, copies.old, copies.new].map(async (copy) => (await copy.read())[0]?.receiverKey));
  await recordReceiverKey(parts, "c".repeat(64));
  assert.deepEqual(await keysOf(), ["c".repeat(64), "c".repeat(64), "c".repeat(64)]);
  await recordReceiverKey(parts, "d".repeat(64));
  assert.deepEqual(await keysOf(), ["d".repeat(64), "d".repeat(64), "d".repeat(64)]);
});

void test("no key goes into an entry that isn't open, nor into another move's entry with the same number", async (context) => {
  const cases = [["started", said("started"), /gateways 7 is started, so it takes no key/u], ["done", said("done"), /is done, so/u], ["went back", said("went-back"), /is went-back, so/u],
    ["another number", said("open", { number: 8 }), /no entry for gateways 7/u], ["another move", said("open", { machine: "other" }), /no entry for gateways 7/u]] as const;
  for (const [name, recorded, reason] of cases) {
    const home = await machines(context);
    await put(home(name), [recorded]);
    const host = localRecordCopy("host", home(name));
    await assert.rejects(recordReceiverKey({ copies: { host, old: host, new: host }, reference: ENTRY, entry: () => Promise.resolve(ENTRY) }, "c".repeat(64)), reason, name);
    assert.deepEqual(await host.read(), [recorded], name);
  }
});

void test("the key leaves every copy with the word open, forward and back, so a release that doesn't know it can read the record", async (context) => {
  for (const [end, options] of [["completed", {}], ["went-back", { failing: "stop" }]] as const) {
    const home = await machines(context);
    const one = await move(home, THREE, options);
    const key = "c".repeat(64);
    const keyOf = async (machine: string) => (await localRecordCopy(machine, home(machine)).read())[0]?.receiverKey;
    one.state.during.stop = async () => { await recordReceiverKey(one.parts, key); assert.deepEqual([await keyOf("host"), await keyOf("old")], [key, key]); };
    one.state.during["start-new"] = async () => { assert.equal(await keyOf("host"), undefined); };
    assert.equal(await one.start(), end);
    for (const machine of ["host", "old", "new"]) assert.deepEqual(await localRecordCopy(machine, home(machine)).read(), [said(end === "completed" ? "done" : end)], `${machine}, ${end}`);
  }
});
