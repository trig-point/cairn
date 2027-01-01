import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath, resolveFleetStatePath, resolveMachineReportsPath } from "@cairn/contract/config";
import { nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { gatewayRestartPath, readGatewayRestart, readGatewayRestartFile, type GatewayRestartState, HOST_MOVE_FILE_NAME, HOST_MOVE_VIEW_FILE_NAME, HOST_MOVE_YES_FILE_NAME, MOVE_ANSWER_FILE_NAME, MOVE_QUESTION_FILE_NAME, movePlanDigest, readHostMove, readMoveYes, removeHostMove, removeMoveYes, saveMoveYes, writeHostMove } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { readGatewayMoveRefusal, readHostStanding, readRecordEntries, recordFirstHost, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths, type HostRecordEntry, type MoveReference } from "@cairn/contract/host-record";
import { endMoveByHand, openProgramRun, readProgramRun, readRoleMoveDecision, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import {
  GATEWAY_RESTART_BUSY_EXIT, GATEWAY_RESTART_CANCEL, GATEWAY_RESTART_INSPECT, GATEWAY_RESTART_QUEUED_EXIT,
  GATEWAY_RESTART_REGISTER, GATEWAY_RESTART_SERVICE_NAME, GATEWAY_RESTART_WORKER,
  continueRoleMove, createLaunchdServiceManager, localRecordCopy, MachineNotReached, resolveRoleMoveLockPath,
  ROLE_MOVE_RUN_COMMAND, ROLE_MOVE_SERVICE_NAME, roleMoveServiceSpec, roleMoveServiceTarget, roleMoveSteps,
  runRoleMove, tryTakeRunLock, waitForYesStep, type MoveEntry, type RoleMoveParts, type RoleMoveRequest, type RoleMoveStepRegistry,
  type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceResult,
  type ServiceTarget,
} from "@cairn/host-service";
import { runRoleMoveCommand } from "../src/role-move-command.ts";

const NOW = Date.parse("2027-01-15T18:30:00.000Z");
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1_000).toISOString();
const hostRecovery = `host-7@${at(20)}`;
const PLAN: MovePlan = { role: "gateways", from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The gateways"], away: { minutes: 5, measuredAt: at(60) }, copyCheckedAt: at(60),
  modelCalls: "stop", agents: [], leftovers: [], notReported: [], wayBack: "The old machine starts again.", waitsForWindowsSignIn: false, madeAt: at(60) };
const MOVE = { role: "gateways", number: 7, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;
const leftBack = (old: string, next: string) => [`If host-record.json on ${old} still says open, change it to went-back and remove receiverKey from that entry. Check that ${next} doesn't run, then start ${old} if it isn't running.`,
  `The record on ${next} may still say open. It can't start then. The next move corrects that.`];
const LEFT_BACK = leftBack("old", "new");
const LEFT_DONE = ["The record on new may still say started. It runs with that. The next move corrects that.",
  "The record on old may still say open or started. It can't start then. The next move corrects that."];
const step = (name: string, state: ProgramRun["steps"][number]["state"], rest: Partial<ProgramRun["steps"][number]> = {}) => ({ name, state, at: at(60), reason: null, ...rest });

/** A machine with an open run and its files. */
async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-move-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-7", steps: ["prepare", "wait-for-yes"] }, environment);
  await writeHostMove({ plan: PLAN, seenAt: at(0) }, environment);
  await saveMoveYes({ digest: movePlanDigest(PLAN), by: "operator", how: "button", at: at(50) }, environment);
  const lines: string[] = [];
  const warnings: string[] = [];
  const command = (...args: string[]) => runRoleMoveCommand(args, { environment, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); }, now: () => NOW });
  const journal = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  const folder = dirname(resolveHostRecordPaths(environment).recordPath);
  const plan = join(folder, HOST_MOVE_FILE_NAME);
  const yes = join(folder, HOST_MOVE_YES_FILE_NAME);
  const exchange = [MOVE_QUESTION_FILE_NAME, MOVE_ANSWER_FILE_NAME].map((name) => join(folder, name));
  const left = () => [journal, plan, yes].map((path) => existsSync(path));
  const programSeen = (secondsAgo: number) => utimes(journal, new Date(at(secondsAgo)), new Date(at(secondsAgo)));
  return { environment, run, lines, warnings, command, journal, plan, yes, exchange, left, programSeen };
}

void test("go-back accepts a request while the move program owns the run lock", async (context) => {
  const { command, environment, lines, warnings, left, run } = await machine(context);
  const { promise: waiting, resolve: checked } = Promise.withResolvers<void>();
  const { promise: goOn, resolve: resume } = Promise.withResolvers<void>();
  let waited = false;
  await removeMoveYes(environment);
  const copy = localRecordCopy("host", environment);
  const parts: RoleMoveParts = {
    copies: { host: copy, old: copy, new: copy }, reference: MOVE,
    entry: () => Promise.reject(new assert.AssertionError({ message: "approval never arrived" })),
    prepare: [waitForYesStep({
      draft: () => Promise.resolve(PLAN), keep: () => PLAN, digest: movePlanDigest, readShown: () => readHostMove(environment),
      saveShown: (shown) => writeHostMove(shown, environment), readYes: () => readMoveYes(environment),
      removeYes: () => removeMoveYes(environment), removeShown: () => removeHostMove(environment),
    }, () => undefined, { now: () => NOW, wait: () => {
      if (waited) return Promise.reject(new Error("The worker waited again after go-back."));
      waited = true;
      checked();
      return goOn;
    } })],
    isOldRunning: () => Promise.resolve(true), startOldAgain: () => Promise.reject(new assert.AssertionError({ message: "old is already running" })), move: [], start: [],
    isOldGivenUp: () => Promise.resolve(false), forgetPlan: () => Promise.resolve(), report: (line) => { lines.push(line); },
  };
  await saveProgramRun({ ...run, steps: roleMoveSteps(parts).map(({ name }) => step(name, "waiting")) }, environment);
  const worker = runRoleMove({ request: { role: MOVE.role, number: MOVE.number, targetMachine: MOVE.machine }, target: roleMoveServiceTarget("darwin"),
    manager: { removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "unused" }) }, steps: { gateways: () => parts }, environment });
  try {
    await Promise.race([waiting, worker.then((result) => assert.fail(`Worker exited before waiting: ${result.outcome}`))]);
    const exit = await command("go-back");
    assert.equal(exit, 0, warnings.join("\n"));
    assert.match(lines.at(-1)!, /gateways-7.*cairn role-move status/u);
    assert.deepEqual(left(), [true, true, false]);
  } finally {
    resume();
    await worker;
  }
  assert.deepEqual(await worker, { outcome: "went-back", removed: true });
  assert.deepEqual(left(), [true, false, false]);
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(reading.kind, "run");
  assert.equal(reading.run.reason, "The operator asked to go back.");
});

void test("go-back refuses once the host record says started and tells the operator to continue", async (context) => {
  const { command, environment, run, warnings } = await machine(context);
  await recordOpenMove(MOVE, environment);
  await recordMoveOutcome(MOVE, "started", environment);
  assert.equal(await command("go-back"), 1);
  assert.match(warnings.at(-1)!, /started.*continue.*cairn role-move status/iu);
  assert.deepEqual(await readProgramRun(ROLE_MOVE_RUN, environment), { kind: "run", run });
});

void test("go-back refuses when the journal finished started and the restored host record says open", async (context) => {
  const { command, environment, run, warnings } = await machine(context);
  await recordOpenMove(MOVE, environment);
  const switched = { ...run, steps: [step("open", "finished"), step("started", "finished"), step("started-new", "begun")] };
  await saveProgramRun(switched, environment);
  assert.equal(await command("go-back"), 1);
  assert.match(warnings.at(-1)!, /journal.*started.*cairn role-move status/u);
  assert.equal(await readRoleMoveDecision(switched, environment), undefined);
});

void test("end-wait refuses a command for a previous journal with the same move number", async (context) => {
  const { command, environment, run, lines, warnings } = await machine(context);
  const previous = { ...run, startedAt: at(60), steps: [step("started", "finished"), step("done", "begun", { reason: "Waiting for old: no answer" })] };
  const current = { ...previous, startedAt: at(30) };
  await recordOpenMove({ ...MOVE, at: at(50) }, environment);
  await recordMoveOutcome(MOVE, "started", environment);
  await saveProgramRun(previous, environment);
  assert.equal(await command("status"), 0);
  const stale = lines.join("\n").match(/role-move end-wait (\S+)\./u)?.[1];
  assert.ok(stale);
  await saveProgramRun(current, environment);
  assert.equal(await command("end-wait", stale), 1);
  assert.match(warnings.at(-1)!, /started at a different time.*cairn role-move status/u);
  assert.equal(await readRoleMoveDecision(current, environment), undefined);
  assert.equal(await command("end-wait", `${current.id}@${current.startedAt}@${at(50)}`), 0);
  assert.equal(await readRoleMoveDecision(current, environment, at(50)), "end-wait");
});

void test("end-wait refuses a status command after the same-number host entry is replaced", async (context) => {
  const { command, environment, run, lines, warnings } = await machine(context);
  const journal = { ...run, steps: [step("started", "finished"), step("done", "begun", { reason: "Waiting for old: no answer" })] };
  await saveProgramRun(journal, environment);
  await recordOpenMove({ ...MOVE, at: at(50) }, environment);
  await recordMoveOutcome(MOVE, "started", environment);
  assert.equal(await command("status"), 0);
  const stale = lines.join("\n").match(/role-move end-wait (\S+)\./u)?.[1];
  assert.ok(stale);
  const { recordPath } = resolveHostRecordPaths(environment);
  await writeFile(recordPath, JSON.stringify({ version: 1, entries: [{ ...MOVE, at: at(20), outcome: "started" }] }));
  assert.equal(await command("end-wait", stale), 1);
  assert.match(warnings.at(-1)!, /host record.*changed.*cairn role-move status/u);
});

void test("end-wait requires the current move number and the final record step", async (context) => {
  const { command, environment, run, warnings } = await machine(context);
  assert.equal(await command("end-wait"), 64);
  assert.match(warnings.at(-1)!, /cairn role-move end-wait <move>.*cairn role-move status/u);
  assert.equal(await command("end-wait", "gateways-0"), 64);
  assert.equal(await command("end-wait", "gateways-7"), 64);
  assert.equal(await command("end-wait", `gateways-6@${run.startedAt}@${at(50)}`), 1);
  assert.match(warnings.at(-1)!, /gateways-6.*gateways-7.*cairn role-move status/u);
  assert.equal(await command("end-wait", `gateways-7@${run.startedAt}@${at(50)}`), 1);
  assert.match(warnings.at(-1)!, /final records.*cairn role-move status/u);
  assert.deepEqual(await readProgramRun(ROLE_MOVE_RUN, environment), { kind: "run", run });
});

async function operatorMove(context: TestContext, role: MoveReference["role"], beforeNewRead?: (environment: { HOME: string }) => Promise<void>) {
  const { environment, command, warnings, lines, run, programSeen } = await machine(context);
  const oldHome = role === "host" ? environment : { HOME: join(environment.HOME, "old") };
  const newHome = { HOME: join(environment.HOME, "new") };
  const entry: MoveEntry = { ...MOVE, role, at: at(50) };
  const id = `${role}-${String(entry.number)}`;
  const writes: string[] = [];
  const running = new Set<string>();
  const state = { offline: "", failHostBack: false };
  const start = (side: string) => {
    assert.equal(running.size, 0);
    running.add(side);
    writes.push(`start ${side}`);
  };
  const copy = (name: string, home: { HOME: string }) => {
    const record = localRecordCopy(name, home);
    return {
      ...record,
      read: async () => {
        if (name === "new") await beforeNewRead?.(environment);
        if (state.offline === name) throw new MachineNotReached("no answer");
        return record.read();
      },
      async save(entries: readonly HostRecordEntry[], reference: MoveReference) {
        const outcome = entries.find((one) => one.number === entry.number && one.role === role)?.outcome;
        if (state.failHostBack && name === "host" && outcome === "went-back") throw new Error("host write failed");
        const before = (await record.read()).at(-1)?.outcome;
        await record.save(entries, reference);
        if (before !== outcome) writes.push(`${name} ${outcome}`);
      },
    };
  };
  const host = copy(role === "host" ? "old" : "host", environment);
  const old = role === "host" ? host : copy("old", oldHome);
  const next = copy("new", newHome);
  for (const home of new Set([environment, oldHome, newHome])) await recordOpenMove(entry, home);
  const parts: RoleMoveParts = {
    copies: { host, old, new: next }, reference: entry, entry: () => Promise.resolve(entry), prepare: [], move: [],
    isOldRunning: () => Promise.resolve(running.has("old")), startOldAgain: () => Promise.resolve().then(() => { start("old"); }),
    start: [{ name: "start-new", isDone: () => Promise.resolve(running.has("new")), run: () => Promise.resolve().then(() => { start("new"); }), undo: () => Promise.reject(new assert.AssertionError({ message: "new start must not be undone" })) }],
    isOldGivenUp: () => Promise.resolve(false), forgetPlan: () => Promise.resolve(), report: (line) => { lines.push(line); },
  };
  const finished = new Set(["check-host-installs", "start-old-again", "open", "check-installs"]);
  await saveProgramRun({ ...run, id, startedAt: at(60), steps: roleMoveSteps(parts).map(({ name }) =>
    step(name, finished.has(name) ? "finished" : "waiting", { at: finished.has(name) ? at(45) : null })) }, environment);
  const tick = () => runRoleMove({ request: { role, number: entry.number, targetMachine: entry.machine }, target: roleMoveServiceTarget("darwin"),
    manager: { removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "unused" }) }, steps: { [role]: () => parts }, environment });
  return { command, warnings, lines, tick, state, writes, running, environment, oldHome, newHome, programSeen };
}

void test("go-back confirms new, host and old in order before restarting old, even after an interrupted write", async (context) => {
  const { command, warnings, tick, state, writes, running, environment, oldHome, newHome } = await operatorMove(context, "gateways");
  assert.equal(await command("go-back"), 0, warnings.join("\n"));
  state.offline = "new";
  assert.equal((await tick()).outcome, "again");
  assert.deepEqual(writes, []);
  const waiting = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(waiting.kind, "run");
  assert.equal(waiting.run.direction, "forward");
  state.offline = "";
  state.failHostBack = true;
  assert.equal((await tick()).outcome, "again");
  assert.deepEqual(writes, ["new went-back"]);
  const backing = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(backing.kind, "run");
  assert.equal(backing.run.recordAt, at(50));
  assert.deepEqual([...running], []);
  state.failHostBack = false;
  assert.equal((await tick()).outcome, "went-back");
  assert.deepEqual(writes, ["new went-back", "host went-back", "old went-back", "start old"]);
  assert.equal(await readGatewayMoveRefusal(oldHome, "old"), undefined);
  assert.match((await readGatewayMoveRefusal(newHome, "new"))!, /old runs/u);
});

void test("end with the current move number clears a pending go-back waiting for the new machine", async (context) => {
  const { command, warnings, lines, tick, state, running, environment, newHome, programSeen } = await operatorMove(context, "gateways");
  assert.equal(await command("go-back"), 0, warnings.join("\n"));
  state.failHostBack = true;
  assert.equal((await tick()).outcome, "again");
  state.offline = "new";
  assert.equal((await tick()).outcome, "again");
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(reading.kind, "run");
  assert.equal(reading.run.direction, "back");
  assert.equal(await command("status"), 0);
  await programSeen(31);
  assert.equal(await command("end", "--give-up", "gateways-6"), 1);
  assert.equal(await readRoleMoveDecision(reading.run, environment), "go-back");
  assert.equal(await command("end", "--give-up", "gateways-7"), 0, warnings.join("\n"));
  assert.ok(lines.includes("Pending request: go-back."), lines.join("\n"));
  assert.equal(await readRoleMoveDecision(reading.run, environment), undefined);
  assert.deepEqual(await readProgramRun(ROLE_MOVE_RUN, environment), { kind: "none" });
  assert.deepEqual([...running], []);
  assert.equal((await readRecordEntries(newHome)).at(-1)?.outcome, "went-back");
});

void test("a go-back accepted during the switch checks prevents the host from writing started", async (context) => {
  const { promise: checking, resolve: checked } = Promise.withResolvers<void>();
  const { promise: proceed, resolve: resume } = Promise.withResolvers<void>();
  const { command, warnings, tick, writes, state, environment } = await operatorMove(context, "gateways", async (environment) => {
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "run" && reading.run.direction === "forward" && reading.run.steps.some(({ name, state }) => name === "started" && state === "begun")) {
      checked();
      await proceed;
    }
  });
  const worker = tick();
  try {
    await Promise.race([checking, worker.then((result) => assert.fail(`Worker exited before checking the switch: ${result.outcome}`))]);
    assert.equal(await command("go-back"), 0, warnings.join("\n"));
    state.offline = "new";
  } finally {
    resume();
    await worker;
  }
  assert.equal((await worker).outcome, "again");
  const waiting = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(waiting.kind, "run");
  assert.equal(waiting.run.direction, "forward");
  assert.deepEqual(writes, []);
  state.offline = "";
  assert.equal((await tick()).outcome, "went-back");
  assert.deepEqual(writes, ["new went-back", "host went-back", "old went-back", "start old"]);
});

void test("end-wait completes the move and keeps an unreachable gateway machine at open", async (context) => {
  const { command, warnings, lines, tick, state, writes, running, environment, oldHome, newHome } = await operatorMove(context, "gateways");
  const worker = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(worker.kind, "run");
  await recordMoveOutcome(MOVE, "started", environment);
  await saveProgramRun({ ...worker.run, steps: worker.run.steps.map((item) => item.name === "started" ? { ...item, state: "finished" } : item) }, environment);
  state.offline = "old";
  assert.equal((await tick()).outcome, "again");
  assert.equal(await command("status"), 0);
  assert.ok(lines.includes(`If old is gone, run cairn role-move end-wait gateways-7@${worker.run.startedAt}@${at(50)}.`), lines.join("\n"));
  assert.equal(await command("end-wait", `gateways-6@${worker.run.startedAt}@${at(50)}`), 1);
  assert.match(warnings.at(-1)!, /gateways-6.*gateways-7.*cairn role-move status/u);
  assert.equal((await tick()).outcome, "again");
  assert.equal(await command("end-wait", `gateways-7@${worker.run.startedAt}@${at(50)}`), 0, warnings.join("\n"));
  assert.equal((await tick()).outcome, "completed");
  assert.deepEqual([...running], ["new"]);
  assert.equal((await readRecordEntries(oldHome)).at(-1)?.outcome, "open");
  assert.match((await readGatewayMoveRefusal(oldHome, "old"))!, /moving/u);
  assert.equal(await readGatewayMoveRefusal(newHome, "new"), undefined);
  assert.deepEqual(writes, ["new started", "start new", "host done", "new done"]);
});

void test("end-wait closes the old host's own record and still finishes the new host's record first", async (context) => {
  const { command, warnings, tick, writes, running, environment, oldHome, newHome, state } = await operatorMove(context, "host");
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(reading.kind, "run");
  await recordMoveOutcome({ ...MOVE, role: "host" }, "started", oldHome);
  await recordMoveOutcome({ ...MOVE, role: "host" }, "started", newHome);
  running.add("new");
  await saveProgramRun({ ...reading.run, steps: reading.run.steps.map((item) => ({ ...item, state: item.name === "forget-plan" ? "waiting" : item.name === "done" ? "begun" : "finished" })) }, environment);
  assert.equal(await command("end-wait", `host-7@${reading.run.startedAt}@${at(50)}`), 0, warnings.join("\n"));
  state.offline = "new";
  assert.equal((await tick()).outcome, "again");
  assert.equal((await readRecordEntries(oldHome)).at(-1)?.outcome, "started");
  state.offline = "";
  assert.equal((await tick()).outcome, "completed");
  assert.deepEqual(writes, ["new done", "old done"]);
  assert.equal((await readHostStanding(oldHome, "old")).kind, "other-machine");
  assert.equal((await readHostStanding(newHome, "new")).kind, "host");
});

void test("role-move status names the step, what comes next and the reason, and an unreadable journal is no \"none\"", async (context) => {
  const { environment, run, lines, warnings, command, journal, programSeen } = await machine(context);
  const [prepare, wait] = run.steps;
  await saveProgramRun({ ...run, steps: [{ ...prepare!, state: "begun", at: at(30), reason: "disk full" }, wait!] }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 is open, no program behind it\.\ngateways-7 goes on: prepare since Jan 15, 2027, .+\.\nNext: wait-for-yes\.\nReason: disk full\nTo end it: cairn role-move end$/u);
  lines.length = 0;
  await saveProgramRun({ ...run, direction: "back", reason: "New has not reported.", end: "went-back" }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /^gateways-7 went back since .+\nReason: New has not reported\.$/u);
  lines.length = 0;
  // The reason of a step's last try is no longer the reason of the move.
  await saveProgramRun({ ...run, steps: [{ ...prepare!, state: "begun", at: at(30), reason: "disk full" }, wait!], reason: "The record says went back.", end: "went-back" }, environment);
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), /\nReason: The record says went back\.$/u);
  await writeFile(journal, "{");
  await programSeen(31);
  assert.equal(await command("status"), 1);
  assert.match(warnings[0]!, /^Can't read .*role-move\.json since Jan 15, 2027, /u);
  assert.equal(warnings[1], "To keep it under another name: cairn role-move end");
  await recordOpenMove(MOVE, environment);
  assert.equal(await command("status"), 1);
  assert.match(warnings[3]!, /cairn role-move end --recover-open gateways-7@/u);
  lines.length = 0;
  await rm(journal);
  assert.equal(await command("status"), 0);
  const alone = ["Moving gateways to new (number 7) is open. No move program journal here.", endMoveByHand(environment)];
  assert.deepEqual(lines, alone);
  // The journal of an earlier move that is over says nothing about this one.
  await saveProgramRun({ ...run, id: "gateways-6", end: "completed" }, environment);
  assert.equal(await command("status"), 0);
  assert.deepEqual(lines.slice(-2), alone);
  assert.equal(await command("end"), 1);
  assert.equal((await readRecordEntries(environment)).at(-1)!.outcome, "open", "never cleared blindly");
  await writeFile(resolveHostRecordPaths(environment).recordPath, "{");
  warnings.length = 0;
  assert.equal(await command("status"), 1);
  assert.match(warnings[1], /^See https:.*troubleshooting\.md#no-move-can-start$/u);
});

async function damagedMove(context: TestContext, nodeId = "old") {
  const made = await machine(context);
  const { environment, journal } = made;
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ daemon: { nodeId } }), { mode: 0o600 });
  const move = { ...MOVE, role: "host" as const, at: at(20) };
  await recordFirstHost("old", environment);
  await recordOpenMove(move, environment);
  await writeFile(journal, "{");
  await made.programSeen(60);
  return { ...made, move };
}

void test("end recovers a damaged open move on the record holder after a named confirmation", async (context) => {
  const { command, environment, lines } = await damagedMove(context);
  assert.equal(await command("end", "--recover-open", hostRecovery), 0);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "went-back");
  assert.equal((await readHostStanding(environment)).kind, "host");
  assert.match(lines.join("\n"), /Check that old is running.*Check new for an incomplete copy/us);
});

void test("end refuses a damaged open move on a machine that only has a copy", async (context) => {
  const { command, environment, warnings } = await damagedMove(context, "new");
  assert.equal(await command("end", "--recover-open", hostRecovery), 1);
  assert.match(warnings.join("\n"), /Run .* on old/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "open");
});

void test("end refuses a damaged started move because the destination may already run", async (context) => {
  const { command, environment, move, warnings, journal } = await damagedMove(context);
  await recordMoveOutcome(move, "started", environment);
  assert.equal(await command("end", "--recover-open", hostRecovery), 1);
  assert.match(warnings.join("\n"), /started.*new may already run/u);
  assert.equal(await readFile(journal, "utf8"), "{");
});

for (const outcome of ["done", "went-back"] as const) {
  void test(`end keeps a damaged journal for a move recorded as ${outcome}`, async (context) => {
    const { command, environment, journal, move } = await damagedMove(context);
    if (outcome === "done") await recordMoveOutcome(move, "started", environment);
    await recordMoveOutcome(move, outcome, environment);
    assert.equal(await command("end"), 0);
    assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, outcome);
    assert.equal(existsSync(journal), false);
    const [archive] = (await readdir(dirname(journal))).filter(name => name.startsWith(`${basename(journal)}.damaged-`));
    assert.ok(archive);
    assert.equal(await readFile(join(dirname(journal), archive, basename(journal)), "utf8"), "{");
  });
}

void test("end refuses if the move changes during the single confirmation", async (context) => {
  const { environment, move, warnings, journal } = await damagedMove(context);
  const prompts: string[] = [];
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, now: () => NOW, print: () => undefined, warn: line => { warnings.push(line); },
    ask: async question => {
      prompts.push(question);
      await recordMoveOutcome(move, "went-back", environment);
      await recordOpenMove({ ...move, number: 8 }, environment);
      return true;
    },
  }), 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /old.*host-7/u);
  assert.match(warnings.join("\n"), /record changed/u);
  assert.equal(existsSync(journal), true);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "open");
});

void test("end refuses damaged open recovery without a number off a terminal", async (context) => {
  const { command, environment, warnings } = await damagedMove(context);
  assert.equal(await command("end"), 1);
  assert.match(warnings.join("\n"), /--recover-open host-7@/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "open");
});

void test("end refuses damaged open recovery when the journal was recently touched", async (context) => {
  const { command, environment, warnings, programSeen } = await damagedMove(context);
  await programSeen(1);
  assert.equal(await command("end", "--recover-open", hostRecovery), 1);
  assert.match(warnings.join("\n"), /move program was at work/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "open");
  await programSeen(-60);
  assert.equal(await command("end", "--recover-open", hostRecovery), 0);
});

void test("status checks the recent damaged journal even when there is a service manager and no running record", async (context) => {
  const { environment, journal, programSeen, warnings } = await machine(context);
  const { manager } = await serviceSetup(context);
  await writeFile(journal, "{");
  await programSeen(1);
  assert.equal(await runRoleMoveCommand(["status"], { environment, now: () => NOW, manager, print: () => undefined,
    warn: line => { warnings.push(line); } }), 1);
  assert.match(warnings.join("\n"), /the move program was at work/u);
});

void test("end refuses a lost destination when a machine reported a newer role and the journal is damaged", async (context) => {
  const { command, environment, move, warnings, journal } = await damagedMove(context);
  await recordMoveOutcome(move, "started", environment);
  const statePath = join(dirname(resolveFleetStatePath(undefined, environment)), "configured-fleet.json");
  await writeFile(resolveConfigFilePath(environment), JSON.stringify({ daemon: { nodeId: "old" }, sidecar: { fleet: { statePath } } }), { mode: 0o600 });
  const reportsPath = resolveMachineReportsPath(statePath);
  await writeFile(reportsPath, JSON.stringify({ machines: [{ nodeId: "peer", credentialGeneration: 1, build: "test",
    roles: [{ role: "host", number: 8, machine: "third" }] }] }), { mode: 0o600 });
  assert.equal(await command("end", "--new-lost", hostRecovery), 1);
  assert.match(warnings.join("\n"), /peer knows third.*number 8/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
  assert.equal(await readFile(journal, "utf8"), "{");
});

async function reportNewerHost(environment: { HOME: string }) {
  const reports = resolveMachineReportsPath(resolveFleetStatePath(undefined, environment));
  await writeFile(reports, JSON.stringify({ machines: [{ nodeId: "peer", credentialGeneration: 1, build: "test",
    roles: [{ role: "host", number: 8, machine: "third" }] }] }), { mode: 0o600 });
}

void test("gateway recovery refuses when peers know a newer host", async (context) => {
  for (const lost of [false, true]) {
    const { environment, journal, programSeen, warnings } = await machine(context);
    const config = resolveConfigFilePath(environment);
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify({ daemon: { nodeId: "host" } }), { mode: 0o600 });
    await recordFirstHost("host", environment);
    const entry = await recordOpenMove(MOVE, environment);
    if (lost) await recordMoveOutcome(entry, "started", environment);
    const before = await readRecordEntries(environment);
    await writeFile(journal, "{");
    await programSeen(60);
    await reportNewerHost(environment);
    assert.equal(await runRoleMoveCommand(lost ? ["end", "--new-lost"] : ["end"], {
      environment, now: () => NOW, print: () => undefined, warn: line => { warnings.push(line); },
      ask: () => Promise.resolve(true),
    }), 1);
    assert.match(warnings.join("\n"), /peer knows third for host \(number 8\)/u);
    assert.deepEqual(await readRecordEntries(environment), before);
    assert.equal(await readFile(journal, "utf8"), "{");
  }
});

void test("status shows both recovery routes for a started record without a journal", async (context) => {
  const { environment, journal, lines, command } = await machine(context);
  const entry = await recordOpenMove(MOVE, environment);
  await recordMoveOutcome(entry, "started", environment);
  await rm(journal);
  assert.equal(await command("status"), 0);
  assert.ok(lines.some(line => line.includes(`--new-lost gateways-7@${entry.at}`)));
  assert.ok(lines.includes(endMoveByHand(environment)));
});

void test("end checks saved fleet reports before confirming damaged open recovery", async (context) => {
  const { environment, warnings, journal } = await damagedMove(context);
  await reportNewerHost(environment);
  assert.equal(await runRoleMoveCommand(["end"], { environment, now: () => NOW, print: () => undefined, warn: line => { warnings.push(line); },
    ask: () => Promise.resolve(true) }), 1);
  assert.match(warnings.join("\n"), /peer knows third.*number 8/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "open");
  assert.equal(await readFile(journal, "utf8"), "{");
});

void test("end rechecks fleet reports after removing the job for either recovery", async (context) => {
  for (const lost of [false, true]) {
    const { environment, move, warnings, journal } = await damagedMove(context);
    if (lost) await recordMoveOutcome(move, "started", environment);
    const before = await readRecordEntries(environment);
    const { manager, setServicePresent, setOnRemove } = await serviceSetup(context);
    setServicePresent(true);
    setOnRemove(async () => {
      await reportNewerHost(environment);
      setServicePresent(false);
      return { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "test" };
    });
    assert.equal(await runRoleMoveCommand(lost ? ["end", "--new-lost"] : ["end"], {
      environment, now: () => NOW, platform: "darwin", manager, print: () => undefined, warn: line => { warnings.push(line); },
      ask: () => Promise.resolve(true),
    }), 1);
    assert.match(warnings.join("\n"), /peer knows third.*number 8/u);
    assert.deepEqual(await readRecordEntries(environment), before);
    assert.equal(await readFile(journal, "utf8"), "{");
  }
});

void test("bare and stale recovery references cannot confirm a replacement move", async (context) => {
  for (const flag of ["--recover-open", "--new-lost"]) {
    const { command, environment, move, warnings, journal } = await damagedMove(context);
    if (flag === "--new-lost") await recordMoveOutcome(move, "started", environment);
    const before = await readRecordEntries(environment);
    for (const reference of ["host-7", `host-7@${at(60)}`]) {
      assert.equal(await command("end", flag, reference), 1, reference);
      assert.match(warnings.at(-1)!, /Copy the current move reference/u);
      assert.deepEqual(await readRecordEntries(environment), before);
      assert.equal(await readFile(journal, "utf8"), "{");
    }
  }
});

void test("plain end names lost-machine recovery when a damaged journal has a started move", async (context) => {
  const { command, environment, move, warnings } = await damagedMove(context);
  await recordMoveOutcome(move, "started", environment);
  assert.equal(await command("end"), 1);
  assert.match(warnings.join("\n"), /says started.*--new-lost host-7@/u);
});

void test("end reports success when the journal disappears after open recovery writes", async (context) => {
  const { environment, journal, lines, plan, yes } = await damagedMove(context);
  await rm(plan);
  await rm(yes);
  const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (...args: Parameters<typeof nodeConfigWriteOperations.commitReplacing>) => {
    await nodeConfigWriteOperations.commitReplacing(...args);
    await rm(journal);
  } };
  assert.equal(await runRoleMoveCommand(["end"], { environment, now: () => NOW, print: line => { lines.push(line); }, warn: assert.fail,
    ask: () => Promise.resolve(true), writeOperations }), 0);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "went-back");
  assert.equal(lines.at(-1), "Ended.");
});

void test("end explains how to update the old gateway machine after a lost destination", async (context) => {
  for (const flag of ["--recover-open", "--new-lost", "--give-up"]) {
    const { command, environment, lines, journal, programSeen } = await machine(context);
    const config = resolveConfigFilePath(environment);
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify({ daemon: { nodeId: "host" } }), { mode: 0o600 });
    await recordFirstHost("host", environment);
    const opened = await recordOpenMove(MOVE, environment);
    if (flag === "--new-lost") await recordMoveOutcome(MOVE, "started", environment);
    if (flag === "--give-up") {
      await recordMoveOutcome(MOVE, "went-back", environment);
      const newer = await recordOpenMove({ ...MOVE, number: 8, machine: "later" }, environment);
      await recordMoveOutcome(newer, "went-back", environment);
    }
    await writeFile(journal, "{");
    await programSeen(60);
    assert.equal(await command("end", flag, flag === "--give-up" ? "gateways-7" : `gateways-7@${opened.at}`), 0);
    assert.match(lines.join("\n"), /--cleanup-gateways on host, old, new/u);
    if (flag === "--new-lost") assert.match(lines.join("\n"), /Copy gateway entries 7 and 8 to old/u);
  }
});

void test("end checks the confirmed move again after removing its job", async (context) => {
  const { environment, move, journal, warnings } = await damagedMove(context);
  const { manager, setServicePresent, setOnRemove } = await serviceSetup(context);
  setServicePresent(true);
  setOnRemove(async () => {
    await recordMoveOutcome(move, "started", environment);
    setServicePresent(false);
    return { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "test" };
  });
  assert.equal(await runRoleMoveCommand(["end", "--recover-open", hostRecovery], {
    environment, now: () => NOW, platform: "darwin", manager, print: () => undefined, warn: line => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /record changed/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
  assert.equal(await readFile(journal, "utf8"), "{");
});

void test("end replaces a started move to a lost machine with a newer entry for the old host", async (context) => {
  for (const damaged of [false, true]) {
    const { command, environment, move, warnings, lines, run, programSeen } = await damagedMove(context);
    await recordMoveOutcome(move, "started", environment);
    const before = await readRecordEntries(environment);
    if (!damaged) {
      await saveProgramRun({ ...run, id: "host-7", recordAt: before[1]!.at,
        steps: [step("started", "finished"), step("started-new", "finished"), step("done", "waiting")] }, environment);
      await programSeen(60);
    }
    assert.equal(await command("end", "--new-lost"), 1);
    assert.match(warnings.join("\n"), /--new-lost host-7@/u);
    lines.length = 0;
    assert.equal(await command("end", "--new-lost", "host-6"), 1);
    assert.doesNotMatch(lines.join("\n"), /lost for good|blocked from the role/u);
    assert.deepEqual(await readRecordEntries(environment), before);
    assert.equal(await command("end", "--new-lost", hostRecovery), 0, warnings.join("\n"));
    const entries = await readRecordEntries(environment);
    assert.deepEqual(entries.slice(0, -1), [before[0], { ...before[1], outcome: "done" }]);
    assert.partialDeepStrictEqual(entries.at(-1), { role: "host", number: 8, machine: "old", previousMachine: "new", how: "terminal", outcome: "done" });
    assert.partialDeepStrictEqual(await readHostStanding(environment), { kind: "host", number: 8 });
    assert.match(lines.join("\n"), /blocks new.*starts or restarts.*before reconnecting/us);
  }
});

void test("role-move end removes the journal, the plan, the yes and a question left behind, also when one is damaged, and can be repeated", async (context) => {
  for (const damaged of ["nothing", "journal", "plan"] as const) {
    const made = await machine(context);
    const { lines, command, left, exchange } = made;
    // As a program leaves them that died while it asked.
    for (const path of exchange) await writeFile(path, "{}");
    if (damaged !== "nothing") await writeFile(made[damaged], "{");
    await made.programSeen(31);
    if (damaged === "nothing") {
      assert.equal(await command("status"), 0);
      assert.equal(lines.at(-1), "To end it: cairn role-move end");
      await rm(made.journal);
      assert.equal(await command("status"), 0);
      assert.deepEqual(lines.slice(-2), ["No move is running.", "To clear leftover move files: cairn role-move end"]);
    }
    assert.equal(await command("end"), 0, damaged);
    assert.deepEqual(left(), [false, false, false], damaged);
    assert.deepEqual(exchange.map((path) => existsSync(path)), [false, false], damaged);
    assert.equal(lines.at(-1), "Ended.");
    assert.equal(await command("end"), 0);
    assert.equal(lines.at(-1), "No move is running.");
  }
});

void test("role-move end removes what is left of an ended or half removed move, and the journal goes last", async (context) => {
  const ended = await machine(context);
  await saveProgramRun({ ...ended.run, end: "completed" }, ended.environment);
  await ended.programSeen(31);
  assert.equal(await ended.command("end"), 0);
  assert.deepEqual(ended.left(), [false, false, false]);
  assert.equal(ended.lines.at(-1), "Ended.");
  const withoutJournal = await machine(context);
  await rm(withoutJournal.journal);
  assert.equal(await withoutJournal.command("end"), 0);
  assert.deepEqual(withoutJournal.left(), [false, false, false]);
  assert.equal(withoutJournal.lines.at(-1), "Ended.");
  for (const [stuck, left] of [["yes", [true, true, true]], ["plan", [true, true, false]]] as const) {
    const made = await machine(context);
    // A folder in the file's place stops the command there.
    await rm(made[stuck]);
    await mkdir(made[stuck]);
    await made.programSeen(31);
    assert.equal(await made.command("end"), 1, stuck);
    assert.deepEqual(made.left(), left, stuck);
    await rm(made[stuck], { recursive: true });
    assert.equal(await made.command("end"), 0, stuck);
    assert.deepEqual(made.left(), [false, false, false], stuck);
  }
});

void test("role-move end removes the retained move view", async context => {
  const made = await machine(context);
  const view = join(dirname(made.plan), HOST_MOVE_VIEW_FILE_NAME);
  await writeFile(view, "{}");
  await made.programSeen(31);
  assert.equal(await made.command("end"), 0);
  assert.equal(existsSync(view), false);
});

void test("role-move end changes nothing while the record has a running move, can't be read, or the program still runs", async (context) => {
  for (const [name, warning, prepare, secondsAgo] of [
    ["open", /^Can't end it: gateways-7 still waits\.$/mu, (environment: { HOME: string }) => recordOpenMove(MOVE, environment), 31],
    ["started", /^Can't end it: moving gateways to new \(number 7\) is started\.\nOnly if new is lost for good, run cairn role-move end --new-lost gateways-7@/u, async (environment: { HOME: string }) => { await recordOpenMove(MOVE, environment); await recordMoveOutcome(MOVE, "started", environment); }, 31],
    ["damaged record", /^Can't read .*host-record\.json: /u, (environment: { HOME: string }) => writeFile(resolveHostRecordPaths(environment).recordPath, "{"), 31],
    ["running", /^Can't end it: the move program was at work in the last 30 seconds\.$/u, () => Promise.resolve(), 29],
    ["running, journal damaged", /^Can't end it: the move program was at work in the last 30 seconds\.$/u, (environment: { HOME: string }) => writeFile(resolveProgramRunPath(ROLE_MOVE_RUN, environment), "{"), 29],
  ] as const) {
    const { environment, warnings, command, journal, left, programSeen } = await machine(context);
    await prepare(environment);
    await programSeen(secondsAgo);
    const { recordPath } = resolveHostRecordPaths(environment);
    const record = existsSync(recordPath) ? await readFile(recordPath, "utf8") : undefined;
    assert.equal(await command("end"), 1, name);
    assert.match(warnings.join("\n"), warning, name);
    assert.deepEqual(left(), [true, true, true], name);
    assert.equal(existsSync(recordPath) ? await readFile(recordPath, "utf8") : undefined, record, name);
    if (record === undefined) continue;
    // The other machine of a move has no journal.
    await rm(journal);
    assert.equal(await command("end"), 1, name);
    const lastWarnings = name === "started" ? warnings.slice(-2).join("\n") : warnings.at(-1)!;
    assert.match(lastWarnings, name === "open" ? /^Can't end it: moving gateways to new \(number 7\) is open\.$/u : warning, name);
    assert.deepEqual(left(), [false, true, true], name);
  }
});

void test("role-move end refuses while a move still goes back or finishes, names who it waits for, and gives it up only by its name", async (context) => {
  const waits = "Waiting for old: old not reached";
  for (const { name, does, outcomes, direction, steps, after, says } of [
    { name: "went back on the host, old is away", does: "goes back", outcomes: ["went-back"], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", { reason: waits })], after: "went-back", says: LEFT_BACK },
    { name: "still open, a record can't be read", does: "goes back", outcomes: [], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", { reason: waits })], after: "went-back", says: LEFT_BACK },
    { name: "stuck before started, a record can't be read", does: "waits", outcomes: [], direction: "forward", steps: [step("open", "finished"), step("copy", "begun", { reason: waits }), step("started", "waiting")], after: "went-back", says: LEFT_BACK },
    { name: "stopped before started, nothing failed", does: "waits", outcomes: [], direction: "forward", steps: [step("open", "finished"), step("copy", "begun"), step("started", "waiting")], after: "went-back", says: LEFT_BACK },
    { name: "done on the host, old is away", does: "finishes", outcomes: ["started", "done"], direction: "forward", steps: [step("open", "finished"), step("started", "finished"), step("done", "begun", { reason: waits })], after: "done", says: LEFT_DONE },
  ] as const) {
    const { environment, run, lines, warnings, command, left, programSeen } = await machine(context);
    await recordOpenMove(MOVE, environment);
    for (const outcome of outcomes) await recordMoveOutcome(MOVE, outcome, environment);
    await saveProgramRun({ ...run, direction, steps: [...steps] }, environment);
    await programSeen(31);
    const hasFailed = steps.some(({ reason }) => reason !== null);
    for (const args of [["end"], ["end", "--give-up", "gateways-6"]]) {
      warnings.length = 0;
      assert.equal(await command(...args), 1, name);
      assert.equal(warnings[0], `Can't end it: gateways-7 still ${does}.`);
      assert.deepEqual(warnings.slice(-2), [hasFailed ? `Reason: ${waits}` : "Next: started.", "To give it up: cairn role-move end --give-up gateways-7"], name);
    }
    assert.equal(await command("status"), 0, name);
    assert.equal(lines.at(-1), "To give it up: cairn role-move end --give-up gateways-7", name);
    await programSeen(29);
    assert.equal(await command("end", "--give-up", "gateways-7"), 1, name);
    assert.equal(warnings.at(-1), "Can't end it: the move program was at work in the last 30 seconds.");
    assert.deepEqual(left(), [true, true, true], name);
    await programSeen(31);
    lines.length = 0;
    assert.equal(await command("end", "--give-up", "gateways-7"), 0, name);
    assert.deepEqual(left(), [false, false, false], name);
    assert.deepEqual(lines.slice(lines.indexOf("Ended.") + 1), says, name);
    assert.equal((await readRecordEntries(environment))[0]?.outcome, after, name);
  }
});

void test("role-move end clears away a move that a person or a newer move closed in the record, and says what is left", async (context) => {
  const waits = step("copy", "begun", { reason: "The host's record has a newer gateways entry (number 8).", ahead: { machine: "new", role: "gateways", number: 7, runsOn: "new" } });
  const newer = { ...MOVE, number: 8, machine: "third", at: at(0), outcome: "done" } as const;
  const own = { ...MOVE, at: at(60) };
  const isHost = (name: string) => ({ ...own, role: "host", number: 1, machine: name, previousMachine: null, how: "setup", outcome: "done" }) as const;
  const startOld = "Check that new doesn't run, then start old if it isn't running.";
  for (const { name, entries, direction = "forward", steps, says } of [
    { name: "closed before it opened anything", entries: [{ ...own, outcome: "went-back" }], steps: [step("open", "waiting")], says: [] },
    { name: "went back by hand", entries: [{ ...own, outcome: "went-back" }], steps: [step("open", "finished"), { ...waits, ahead: undefined }], says: LEFT_BACK },
    { name: "done by hand", entries: [{ ...own, outcome: "done" }], steps: [step("open", "finished"), step("started", "finished"), step("done", "waiting")], says: LEFT_DONE },
    // This machine's own record is right already, so nothing is said about it.
    { name: "the old machine is this host, went back", entries: [{ ...own, outcome: "went-back" }, isHost("old")], steps: [step("open", "finished"), step("copy", "begun")], says: [startOld, LEFT_BACK[1]!] },
    { name: "the new machine is this host, went back", entries: [{ ...own, outcome: "went-back" }, isHost("new")], steps: [step("open", "finished"), step("copy", "begun")], says: [LEFT_BACK[0]!] },
    { name: "the old machine is this host, done", entries: [{ ...own, outcome: "done" }, isHost("old")], steps: [step("open", "finished"), step("done", "waiting")], says: [LEFT_DONE[0]!] },
    { name: "a move of the host, went back", entries: [{ ...own, role: "host", outcome: "went-back" }], steps: [step("open", "finished"), step("copy", "begun")], says: [startOld, LEFT_BACK[1]!] },
    { name: "no entry, and the old side may be stopped", entries: [], steps: [step("open", "finished"), step("copy", "begun")], says: leftBack("the old machine", "the new machine") },
    { name: "a machine was away before anything opened", entries: [], direction: "back", steps: [step("start-old-again", "finished"), step("open", "undoing", { reason: "Waiting for old: old not reached" })], says: [] },
    { name: "a newer entry", entries: [{ ...own, outcome: "went-back" }, newer], steps: [step("open", "finished"), waits], says: [] },
  ] as ReadonlyArray<{ name: string; entries: HostRecordEntry[]; direction?: "back"; steps: ProgramRun["steps"]; says: readonly string[] }>) {
    const { environment, run, lines, command, left, programSeen } = await machine(context);
    const { recordPath } = resolveHostRecordPaths(environment);
    const record = JSON.stringify({ version: 1, entries });
    await writeFile(recordPath, record, { mode: 0o600 });
    await saveProgramRun({ ...run, id: `${entries[0]?.role ?? "gateways"}-7`, direction, steps }, environment);
    await programSeen(31);
    assert.equal(await command("status"), 0, name);
    if (steps.some(({ reason }) => reason !== null)) assert.equal(lines.at(-1), "To end it: cairn role-move end", name);
    assert.equal(await command("end"), 0, name);
    assert.deepEqual(lines.slice(lines.indexOf("Ended.") + 1), says, name);
    assert.deepEqual(left(), [false, false, false], name);
    assert.equal(await readFile(recordPath, "utf8"), record, name);
  }
});

void test("a machine that is ahead for the other role stops the end until the host's record has a higher done entry of that role", async (context) => {
  const { environment, run, warnings, command, programSeen } = await machine(context);
  await programSeen(31);
  const aheadForHost = step("copy", "begun", { reason: "Waiting for new.", ahead: { machine: "new", role: "host", number: 4, runsOn: "new" } });
  const ofHost = (number: number, outcome: HostRecordEntry["outcome"]) => ({ ...MOVE, role: "host", number, at: at(60), outcome }) as const;
  const own = { ...MOVE, at: at(60), outcome: "open" } as const;
  await saveProgramRun({ ...run, steps: [step("open", "finished"), aheadForHost] }, environment);
  await programSeen(31);
  for (const [entries, says] of [
    [[own], "a machine is ahead"], [[own, ofHost(4, "done")], "a machine is ahead"], [[own, ofHost(5, "went-back")], "a machine is ahead"],
    [[{ ...own, outcome: "went-back" }, { ...own, number: 8, outcome: "done" }], "a machine is ahead"], [[own, ofHost(5, "done")], "gateways-7 still waits"],
  ] as const) {
    warnings.length = 0;
    await writeFile(resolveHostRecordPaths(environment).recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    assert.equal(await command("end"), 1);
    assert.equal(warnings[0], `Can't end it: ${says}.`);
  }
});

void test("a move that stopped because the new machine is ahead is neither ended nor given up, and the guide's steps clear the way for the next one", async (context) => {
  const { environment: { HOME: root }, warnings, lines, command, left, programSeen, environment } = await machine(context);
  const home = (name: string) => name === "host" ? environment : { HOME: join(root, "others", name) };
  const save = async (name: string, entries: readonly HostRecordEntry[]) => {
    const { recordPath } = resolveHostRecordPaths(home(name));
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    await writeFile(recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
  };
  const copies = { host: localRecordCopy("host", environment), old: localRecordCopy("old", home("old")), new: localRecordCopy("new", home("new")) };
  const parts = (entry: MoveEntry): RoleMoveParts => ({ copies, reference: entry, entry: () => Promise.resolve(entry), prepare: [], isOldRunning: () => Promise.resolve(false), startOldAgain: () => { throw new Error("The old side must not start."); }, move: [], start: [],
    isOldGivenUp: () => Promise.resolve(false), forgetPlan: () => Promise.resolve(), report: () => undefined });
  const first = { ...MOVE, at: at(600) }, done = { ...first, number: 3, machine: "old", previousMachine: "new", outcome: "done" } as const;
  // The host's disk was put back to before number 7, which is done on the other machines.
  await save("host", [done]);
  for (const name of ["old", "new"]) await save(name, [done, { ...first, outcome: "done" }]);
  const steps = (entry: MoveEntry) => roleMoveSteps(parts(entry)).map(({ name }) => name);
  await rm(resolveProgramRunPath(ROLE_MOVE_RUN, environment));
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-7", steps: steps(first) }, environment);
  assert.equal(await continueRoleMove(parts(first), { environment }), "again");
  await programSeen(31);
  const wayOut = /\nReason: Waiting for old: its record says gateways 7 to new is done, which doesn't fit the host's\.\nold says new runs the gateways\.\nTo correct the record: https:\S+\/docs\/wiki\/install\/troubleshooting\.md#no-move-can-start$/u;
  for (const args of [["end"], ["end", "--give-up", "gateways-7"]]) {
    assert.equal(await command(...args), 1);
    assert.equal(warnings.at(-5), "Can't end it: a machine is ahead.");
    assert.match(warnings.join("\n"), wayOut);
  }
  assert.equal(await command("status"), 0);
  assert.match(lines.join("\n"), wayOut);
  assert.deepEqual(left(), [true, true, true]);
  // The guide, steps 4 and 5: one higher than the number in the message, for the machine that runs the gateways.
  await save("host", [done, { ...first, number: 8, previousMachine: "old", how: "terminal", outcome: "done" }]);
  assert.equal(await continueRoleMove(parts(first), { environment }), "again");
  await programSeen(31);
  assert.equal(await command("end"), 0);
  assert.equal(lines.at(-1), "Ended.");
  const next = { ...first, number: 9, machine: "old", previousMachine: "new", at: at(0) };
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-9", steps: steps(next) }, environment);
  assert.equal(await continueRoleMove(parts(next), { environment }), "completed");
  for (const name of ["host", "old", "new"]) assert.deepEqual((await readRecordEntries(home(name))).map(({ number, outcome }) => [number, outcome]), [[3, "done"], [8, "done"], [9, "done"]], name);
});

const SERVICE_AT = new Date(Date.now() + 60_000).toISOString();

function commandDummySteps(environment: { HOME: string }): RoleMoveStepRegistry {
  const build = (request: RoleMoveRequest): RoleMoveParts => {
    const copy = localRecordCopy("old", environment);
    return {
      copies: { host: copy, old: copy, new: copy },
      reference: { role: request.role, number: request.number },
      entry: () => Promise.resolve({
        role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
        at: SERVICE_AT, by: "operator", how: "button",
      }),
      prepare: [{ name: "wait-for-yes", isDone: () => Promise.resolve(false), run: () => Promise.resolve(), undo: () => Promise.resolve() }],
      isOldRunning: () => Promise.resolve(true),
      startOldAgain: () => Promise.resolve(),
      move: [], start: [],
      isOldGivenUp: () => Promise.resolve(false),
      forgetPlan: () => Promise.resolve(),
      report: () => undefined,
    };
  };
  return { host: build, gateways: build };
}

async function serviceSetup(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-role-move-cmd-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const lines: string[] = [];
  const warnings: string[] = [];
  const launchd = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: "/tmp/agents" });
  const rendered = await launchd.render(roleMoveServiceSpec({
    target: roleMoveServiceTarget("darwin"),
    nodeProgram: "/opt/node/bin/node",
    cliPath: "/opt/cairn/packages/cli/dist/bin.js",
    role: "gateways", targetMachine: "gw-2", number: 1, homeDirectory: "/opt/home",
  }));
  assert.equal(rendered.status, "rendered");
  const defaultOwned = rendered.definitions;
  let servicePresent = false;
  let currentDefinitions: readonly ServiceDefinition[] = defaultOwned;
  let onRemove: (target: ServiceTarget, expected?: readonly ServiceDefinition[]) => Promise<ServiceResult> = () => {
    servicePresent = false;
    return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist" });
  };
  let onInspect: (target: ServiceTarget) => Promise<ServiceInspection> = (target) => Promise.resolve(servicePresent
    ? { status: "present", name: ROLE_MOVE_SERVICE_NAME, definitions: currentDefinitions, loaded: true, running: false }
    : { status: "absent", name: target.kind === "launchd" ? target.label : ROLE_MOVE_SERVICE_NAME });
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "refused", name: ROLE_MOVE_SERVICE_NAME, message: "unused" }),
    inspect: (target) => onInspect(target),
    register: () => Promise.resolve({ outcome: "registered", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/cairn.role-move.plist", path: "/usr/bin" }),
    replace: () => Promise.resolve({ outcome: "refused", name: ROLE_MOVE_SERVICE_NAME, reason: "not-registered", message: "unused" }),
    remove: (target, expected) => onRemove(target, expected),
    start: () => Promise.resolve({ outcome: "started", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/x" }),
  };
  return {
    root, environment, lines, warnings, manager,
    setOnRemove: (fn: typeof onRemove) => { onRemove = fn; },
    setOnInspect: (fn: typeof onInspect) => { onInspect = fn; },
    setServicePresent: (present: boolean, definitions: readonly ServiceDefinition[] = defaultOwned) => {
      servicePresent = present;
      currentDefinitions = definitions;
    },
    isServicePresent: () => servicePresent,
  };
}

void test("end clears a pending go-back when no move service is registered", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await serviceSetup(context);
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["wait-for-yes"] }, environment);
  const command = (...args: string[]) => runRoleMoveCommand(args, { environment, manager, platform: "darwin",
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); } });
  assert.equal(await command("go-back"), 0);
  setServicePresent(true);
  assert.equal(await command("end"), 1);
  const refused = warnings.at(-1)!;
  assert.equal(await readRoleMoveDecision(run, environment), "go-back");
  setServicePresent(false);
  assert.equal(await command("end"), 0, warnings.join("\n"));
  assert.match(refused, /end --give-up gateways-1/u);
  assert.equal(await readRoleMoveDecision(run, environment), undefined);
  assert.deepEqual(await readProgramRun(ROLE_MOVE_RUN, environment), { kind: "none" });
});

void test("end clears a pending go-back when the registered move service is unloaded", async (context) => {
  const { environment, manager, setOnInspect, setServicePresent, warnings } = await serviceSetup(context);
  setServicePresent(true);
  const owned = await manager.inspect(roleMoveServiceTarget("darwin"));
  assert.equal(owned.status, "present");
  setOnInspect(() => Promise.resolve({ ...owned, loaded: false }));
  const unloaded = { ...manager, remove: async (target: ServiceTarget, expected?: readonly ServiceDefinition[]) => {
    const result = await manager.remove(target, expected);
    setOnInspect(() => Promise.resolve({ status: "absent", name: ROLE_MOVE_SERVICE_NAME }));
    return result;
  } };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["wait-for-yes"] }, environment);
  const command = (...args: string[]) => runRoleMoveCommand(args, { environment, manager: unloaded, platform: "darwin",
    print: () => undefined, warn: (line) => { warnings.push(line); } });
  assert.equal(await command("go-back"), 0);
  assert.equal(await command("end"), 0, warnings.join("\n"));
  assert.equal(await readRoleMoveDecision(run, environment), undefined);
  assert.equal((await readProgramRun(ROLE_MOVE_RUN, environment)).kind, "none");
});

void test("status shows the move when its decision file is damaged", async (context) => {
  const { command, lines, warnings, journal } = await machine(context);
  await writeFile(join(dirname(journal), "role-move-decision.json"), "{", { mode: 0o600 });
  assert.equal(await command("status"), 0);
  assert.match(warnings.join("\n"), /Can't read .*role-move-decision\.json/u);
  assert.match(lines.join("\n"), /gateways-7 goes on: prepare/u);
});

void test("end names the command holding the move decision lock", async (context) => {
  const { environment, command, warnings, left } = await machine(context);
  const holder = "cairn role-move go-back";
  const attempt = await tryTakeRunLock(resolveRoleMoveLockPath(environment, "decision"), holder);
  assert.equal(attempt.kind, "held");
  try {
    assert.equal(await command("end"), 1);
    assert.match(warnings.at(-1)!, /cairn role-move go-back is running.*Try again/u);
    assert.deepEqual(left(), [true, true, true]);
  } finally {
    attempt.lock.release();
  }
});

function isSqliteLockBusy(lockPath: string): boolean {
  const probe = new DatabaseSync(lockPath);
  try {
    probe.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    probe.exec("ROLLBACK");
    return false;
  } catch (error) {
    return /locked|busy/iu.test(error instanceof Error ? error.message : String(error));
  } finally {
    probe.close();
  }
}

void test("kill between journal and registration: status says open with no program behind it, next start names role-move end, and end clears it", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await serviceSetup(context);
  setServicePresent(false);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["check-host-installs", "wait-for-yes"] }, environment);

  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0);
  assert.ok(lines.includes("gateways-1 is open, no program behind it."), lines.join("\n"));
  assert.equal(lines.at(-1), "To end it: cairn role-move end");

  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
    environment, platform: "darwin", nodeProgram: "/opt/node/bin/node", cliPath: "/opt/cairn/bin.js",
    manager, steps: commandDummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /cairn role-move end/u);

  lines.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0);
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
});

void test("role-move run leaves SIGTERM at default during a step so a mid-step stop ends and the next run goes on", async (context) => {
  const { environment, manager } = await serviceSetup(context);
  await recordFirstHost("old", environment);
  const before = process.listenerCount("SIGTERM");
  let stepDone = false;
  let stepRuns = 0;
  let sigtermCountInStep = -1;
  let sigtermCountInRemoveSelf = -1;
  let selfRemoved = 0;
  const telemetryEvents: string[] = [];
  const steps: RoleMoveStepRegistry = {
    gateways: (request) => {
      const copy = localRecordCopy("old", environment);
      return {
        copies: { host: copy, old: copy, new: copy },
        reference: { role: request.role, number: request.number },
        entry: () => Promise.resolve({
          role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
          at: SERVICE_AT, by: "operator", how: "button",
        }),
        prepare: [],
        isOldRunning: () => Promise.resolve(false),
        startOldAgain: () => Promise.resolve(),
        move: [],
        start: [{
          name: "transfer",
          isDone: () => Promise.resolve(stepDone),
          run: () => {
            stepRuns += 1;
            sigtermCountInStep = process.listenerCount("SIGTERM");
            if (stepRuns === 1) return Promise.reject(new Error("interrupted mid-step"));
            stepDone = true;
            return Promise.resolve();
          },
          undo: () => Promise.resolve(),
        }],
        isOldGivenUp: () => Promise.resolve(true),
        forgetPlan: () => Promise.resolve(),
        report: () => undefined,
      };
    },
  };
  const stepNames = roleMoveSteps(await steps.gateways!({ role: "gateways", targetMachine: "gw-2", number: 1 }, { environment, report: () => undefined })).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: stepNames }, environment);
  const withRemoveSelf: ServiceManager = {
    ...manager,
    removeSelf: () => {
      selfRemoved += 1;
      sigtermCountInRemoveSelf = process.listenerCount("SIGTERM");
      telemetryEvents.push("removeSelf");
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    },
  };
  const runOnce = () => runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], {
    environment, platform: "darwin", manager: withRemoveSelf, steps, print: () => undefined, warn: () => undefined,
    emitTelemetry: (_command, _started, exitCode) => {
      telemetryEvents.push(`telemetry:${String(exitCode)}`);
      return Promise.resolve();
    },
  });

  // First run enters the transfer step past noWayBack: SIGTERM stays at default (no handler added).
  assert.equal(await runOnce(), 0);
  assert.equal(sigtermCountInStep, before, "no SIGTERM handler may be installed while a step runs");
  assert.equal(selfRemoved, 0, "still open after mid-step stop");
  assert.equal(process.listenerCount("SIGTERM"), before);
  assert.deepEqual(telemetryEvents, ["telemetry:0"]);
  const mid = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(mid.kind === "run" && mid.run.end, null);

  // Second run resumes from the journal, installs SIGTERM only during self-removal, and emits telemetry once with real exit code 0 on normal return.
  telemetryEvents.length = 0;
  assert.equal(await runOnce(), 0);
  assert.equal(sigtermCountInStep, before);
  assert.equal(selfRemoved, 1);
  assert.equal(sigtermCountInRemoveSelf, before + 1);
  assert.equal(process.listenerCount("SIGTERM"), before, "SIGTERM handler cleaned up after self-removal");
  assert.deepEqual(telemetryEvents, ["removeSelf", "telemetry:0"], "normal return emits real exit code once after removeSelf");
  const ended = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(ended.kind === "run" && ended.run.end, "completed");

  // When macOS bootout sends SIGTERM during removeSelf, telemetry is written early once before exit(0) and not duplicated in finally.
  const sigtermEvents: string[] = [];
  const sigtermManager: ServiceManager = {
    ...manager,
    removeSelf: async () => {
      sigtermEvents.push("removeSelf");
      process.emit("SIGTERM", "SIGTERM");
      await Promise.resolve();
      return { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" };
    },
  };
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], {
    environment, platform: "darwin", manager: sigtermManager, steps, print: () => undefined, warn: () => undefined,
    emitTelemetry: (_command, _started, exitCode) => {
      sigtermEvents.push(`telemetry:${String(exitCode)}`);
      return Promise.resolve();
    },
    exit: (code) => { sigtermEvents.push(`exit:${String(code)}`); },
  }), 0);
  assert.deepEqual(sigtermEvents, ["removeSelf", "telemetry:0", "exit:0"], "SIGTERM handler writes telemetry once before exiting 0");
});

void test("an unreadable move lock is never free: end refuses naming the lock file and status says it can't tell", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await serviceSetup(context);
  setServicePresent(false);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  const lockPath = resolveRoleMoveLockPath(environment);
  const holderPath = `${lockPath}.holder.json`;
  await writeFile(holderPath, "{", "utf8");

  // status reads .holder.json and refuses to guess when it is half-written.
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.ok(warnings.some((line) => line.includes("Can't tell whether the move program is running") && line.includes(lockPath)), warnings.join("\n"));
  assert.equal(lines.some((line) => line.includes("no program behind it") || line.includes("cairn role-move end")), false, lines.join("\n"));

  // end tries the SQLite lock first, so a half-written .holder.json with no live holder does not block end.
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);

  // When the lock file itself cannot be opened, end refuses naming the lock file and keeps the journal.
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-2", steps: ["prepare", "wait-for-yes"] }, environment);
  await rm(lockPath, { force: true });
  await mkdir(lockPath);
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.ok(warnings.some((line) => line.includes("Can't end it:") && line.includes(lockPath)), warnings.join("\n"));
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true, "journal stays when lock cannot be opened");
});

void test("end holds the move lock against a tick that wants it, and refuses naming the holder when busy", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent, setOnRemove } = await serviceSetup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  setServicePresent(true);
  const lockPath = resolveRoleMoveLockPath(environment);
  const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, environment);

  // While a tick holds the lock, end refuses naming the holder and touches nothing.
  const held = await tryTakeRunLock(lockPath, ROLE_MOVE_RUN_COMMAND);
  assert.equal(held.kind, "held");
  try {
    assert.equal(await runRoleMoveCommand(["end"], {
      environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /Can't end it: cairn role-move run is running\./u);
    assert.equal(existsSync(journalPath), true);
  } finally {
    held.lock.release();
  }

  // While end removes the job and until after the journal is deleted, the lock stays held.
  let tickOutcome: string | undefined;
  let busyBeforeJournalDelete = false;
  let busyAfterJournalDelete = false;
  setOnRemove(async () => {
    const tick = await runRoleMove({
      request: { role: "gateways", targetMachine: "gw-2", number: 1 },
      target: roleMoveServiceTarget("darwin"),
      manager: { removeSelf: () => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }) },
      steps: commandDummySteps(environment), environment,
    });
    tickOutcome = tick.outcome;
    setServicePresent(false);
    return { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" };
  });
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager,
    print: (line) => {
      lines.push(line);
      if (line.startsWith("gateways-1 ") && existsSync(journalPath)) busyBeforeJournalDelete = isSqliteLockBusy(lockPath);
      if (line === "Ended." && !existsSync(journalPath)) busyAfterJournalDelete = isSqliteLockBusy(lockPath);
    },
    warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(tickOutcome, "busy");
  assert.equal(busyBeforeJournalDelete, true, "lock must stay held before journal removal");
  assert.equal(busyAfterJournalDelete, true, "lock must stay held until after journal is deleted");
  assert.equal(isSqliteLockBusy(lockPath), false, "lock is released once end returns");
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(journalPath), false);
});

void test("end removes the move job before deleting files, and deletes nothing when removal fails or cannot be confirmed", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent, setOnRemove, isServicePresent } = await serviceSetup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  await writeHostMove({ plan: PLAN, seenAt: SERVICE_AT }, environment);
  setServicePresent(true);
  const planPath = join(resolveHostRecordPaths(environment).recordPath, "..", HOST_MOVE_FILE_NAME);

  // Removal failure -> warns and deletes nothing.
  setOnRemove(() => Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootout", message: "bootout refused" }));
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /bootout refused/u);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true);
  assert.equal(existsSync(planPath), true);

  // Removal says removed, but inspect still sees the service -> refuses and deletes nothing.
  warnings.length = 0;
  setOnRemove(() => Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }));
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /still present after removal/u);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true);
  assert.equal(existsSync(planPath), true);

  // Clean removal: shows installWait progress and confirms job is gone before journal is deleted.
  let journalPresentDuringRemove = false;
  const progressWrites: string[] = [];
  setOnRemove(() => {
    journalPresentDuringRemove = existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment));
    setServicePresent(false);
    return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
  });
  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager,
    progress: { write: (text) => { progressWrites.push(text); }, isTerminal: false },
    progressClock: { now: () => 0, schedule: () => () => undefined },
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(journalPresentDuringRemove, true);
  assert.equal(isServicePresent(), false);
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
  assert.equal(existsSync(planPath), false);
  assert.ok(progressWrites.some((text) => text.includes("removing the move service")), progressWrites.join(""));
});

void test("status between two ticks sees the program as present and reports an unreadable service", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent, setOnInspect } = await serviceSetup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  const now = Date.now();
  // 45 seconds after last tick (past 30s silent mark, still within 60s interval): service is present, so program is there.
  const earlier = new Date(now - 45_000);
  await utimes(journalPath, earlier, earlier);
  setServicePresent(true);

  const progressWrites: string[] = [];
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, now: () => now,
    progress: { write: (text) => { progressWrites.push(text); }, isTerminal: false },
    progressClock: { now: () => 0, schedule: () => () => undefined },
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(lines.some((line) => line.includes("no program behind it")), false, lines.join("\n"));
  assert.equal(lines.some((line) => line.includes("cairn role-move end")), false, lines.join("\n"));
  assert.ok(progressWrites.some((text) => text.includes("checking the move service")), progressWrites.join(""));

  // Unreadable service -> status says it can't tell and exits 1.
  lines.length = 0;
  warnings.length = 0;
  setOnInspect(() => Promise.resolve({ status: "unreadable", name: ROLE_MOVE_SERVICE_NAME, message: "launchctl permission denied" }));
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, now: () => now,
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /Can't tell whether the move program is running: can't read the move service: launchctl permission denied/u);
  assert.equal(lines.some((line) => line.includes("no program behind it") || line.includes("cairn role-move end")), false);
});

void test("bootout failure exits non-zero in role-move run and the next tick finishes removal", async (context) => {
  const { environment, manager } = await serviceSetup(context);
  await recordFirstHost("old", environment);
  const steps: RoleMoveStepRegistry = {
    gateways: (request) => {
      const copy = localRecordCopy("old", environment);
      return {
        copies: { host: copy, old: copy, new: copy },
        reference: { role: request.role, number: request.number },
        entry: () => Promise.resolve({
          role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
          at: SERVICE_AT, by: "operator", how: "button",
        }),
        prepare: [], isOldRunning: () => Promise.resolve(false), startOldAgain: () => Promise.resolve(),
        move: [], start: [], isOldGivenUp: () => Promise.resolve(true), forgetPlan: () => Promise.resolve(),
        report: () => undefined,
      };
    },
  };
  const stepNames = roleMoveSteps(await steps.gateways!({ role: "gateways", targetMachine: "gw-2", number: 1 }, { environment, report: () => undefined })).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: stepNames }, environment);
  let failBootout = true;
  const withRemoveSelf: ServiceManager = {
    ...manager,
    removeSelf: () => Promise.resolve(failBootout
      ? { outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootout", message: "bootout failed" }
      : { outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" }),
  };
  const telemetryCodes: number[] = [];
  const runOpts = {
    environment, platform: "darwin" as const, manager: withRemoveSelf, steps, print: () => undefined, warn: () => undefined,
    emitTelemetry: (_command: string, _started: bigint, exitCode: number) => {
      telemetryCodes.push(exitCode);
      return Promise.resolve();
    },
  };
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], runOpts), 1, "failed bootout must not exit 0");
  assert.deepEqual(telemetryCodes, [1], "failed bootout must emit its real exit code 1");
  telemetryCodes.length = 0;
  failBootout = false;
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], runOpts), 0, "next tick finishes self-removal cleanly");
  assert.deepEqual(telemetryCodes, [0], "successful self-removal emits exactly one exit code 0");
});

void test("status and end treat a dead lock holder left by a crashed process as free", async (context) => {
  const { environment, lines, warnings, manager, setServicePresent } = await serviceSetup(context);
  setServicePresent(false);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  const lockPath = resolveRoleMoveLockPath(environment);
  const holderPath = `${lockPath}.holder.json`;
  const witnessPath = `${lockPath}.holder.db`;

  // Take a real lock, copy its diagnostic files, then release it and restore the copies to simulate a dead holder.
  const held = await tryTakeRunLock(lockPath, ROLE_MOVE_RUN_COMMAND);
  assert.equal(held.kind, "held");
  await copyFile(holderPath, `${holderPath}.stale`);
  await copyFile(witnessPath, `${witnessPath}.stale`);
  held.lock.release();
  await copyFile(`${holderPath}.stale`, holderPath);
  await copyFile(`${witnessPath}.stale`, witnessPath);
  await rm(`${holderPath}.stale`);
  await rm(`${witnessPath}.stale`);

  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.ok(lines.includes("gateways-1 is open, no program behind it."), lines.join("\n"));
  assert.equal(lines.at(-1), "To end it: cairn role-move end");

  lines.length = 0;
  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["end"], {
    environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.equal(lines.at(-1), "Ended.");
  assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), false);
});

void test("after a runner failure, a second good tick leaves no reason in the journal or status while open and once ended", async (context) => {
  const { environment, manager, setServicePresent } = await serviceSetup(context);
  await recordFirstHost("old", environment);
  setServicePresent(true);
  let openJournalReason: string | null | undefined = "not-checked";
  let openStepReasons: readonly (string | null)[] = [];
  const openStatusLines: string[] = [];
  let copied = false;
  const goodSteps: RoleMoveStepRegistry = {
    gateways: (request) => {
      const copy = localRecordCopy("old", environment);
      return {
        copies: { host: copy, old: copy, new: copy },
        reference: { role: request.role, number: request.number },
        entry: () => Promise.resolve({
          role: request.role, number: request.number, machine: request.targetMachine, previousMachine: "old",
          at: SERVICE_AT, by: "operator", how: "button",
        }),
        prepare: [],
        isOldRunning: () => Promise.resolve(false),
        startOldAgain: () => Promise.resolve(),
        move: [{
          name: "copy-state",
          isDone: () => Promise.resolve(copied),
          run: async () => {
            // While the move is still open on the second tick, neither journal nor status carries the old error.
            const mid = await readProgramRun(ROLE_MOVE_RUN, environment);
            assert.equal(mid.kind, "run");
            openJournalReason = mid.run.reason;
            openStepReasons = mid.run.steps.map(({ reason }) => reason);
            const code = await runRoleMoveCommand(["status"], {
              environment, platform: "darwin", manager,
              print: (line) => { openStatusLines.push(line); }, warn: () => undefined,
            });
            assert.equal(code, 0);
            copied = true;
          },
          undo: () => Promise.resolve(),
        }],
        start: [],
        isOldGivenUp: () => Promise.resolve(true),
        forgetPlan: () => Promise.resolve(),
        report: () => undefined,
      };
    },
  };
  const stepNames = roleMoveSteps(await goodSteps.gateways!({ role: "gateways", targetMachine: "gw-2", number: 1 }, { environment, report: () => undefined })).map(({ name }) => name);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: stepNames }, environment);
  const withRemoveSelf: ServiceManager = {
    ...manager,
    removeSelf: () => {
      setServicePresent(false);
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    },
  };

  // First tick throws in the step builder -> reason sits on the step (not journal.reason), and status shows it.
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], {
    environment, platform: "darwin", manager: withRemoveSelf,
    steps: { gateways: () => { throw new Error("fleet config unreadable"); } },
    print: () => undefined, warn: () => undefined,
  }), 1);
  const failedStatus: string[] = [];
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager: withRemoveSelf,
    print: (line) => { failedStatus.push(line); }, warn: () => undefined,
  }), 0);
  assert.ok(failedStatus.includes("Reason: fleet config unreadable"), failedStatus.join("\n"));

  // Second tick succeeds -> no reason remains in journal or status while open or once ended.
  assert.equal(await runRoleMoveCommand(["run", "--role", "gateways", "--to", "gw-2", "--number", "1"], {
    environment, platform: "darwin", manager: withRemoveSelf, steps: goodSteps,
    print: () => undefined, warn: () => undefined,
  }), 0);
  assert.equal(openJournalReason, null);
  assert.equal(openStepReasons.every((reason) => reason === null), true, JSON.stringify(openStepReasons));
  assert.equal(openStatusLines.some((line) => line.startsWith("Reason:")), false, openStatusLines.join("\n"));

  const ended = await readProgramRun(ROLE_MOVE_RUN, environment);
  assert.equal(ended.kind, "run");
  assert.equal(ended.run.end, "completed");
  assert.equal(ended.run.reason, null);
  assert.equal(ended.run.steps.every(({ reason }) => reason === null), true);
  const endedStatus: string[] = [];
  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "darwin", manager: withRemoveSelf,
    print: (line) => { endedStatus.push(line); }, warn: () => undefined,
  }), 0);
  assert.equal(endedStatus.some((line) => line.startsWith("Reason:")), false, endedStatus.join("\n"));
});

void test("end refuses when the move job cannot be read and clears an unreadable journal only after removing an owned job", async (context) => {
  // Unreadable move service -> end refuses and deletes neither journal nor plan.
  {
    const { environment, warnings, manager, setOnInspect } = await serviceSetup(context);
    await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
    await writeHostMove({ plan: PLAN, seenAt: SERVICE_AT }, environment);
    const planPath = join(resolveHostRecordPaths(environment).recordPath, "..", HOST_MOVE_FILE_NAME);
    setOnInspect(() => Promise.resolve({ status: "unreadable", name: ROLE_MOVE_SERVICE_NAME, message: "launchctl permission denied" }));
    assert.equal(await runRoleMoveCommand(["end"], {
      environment, platform: "darwin", manager, print: () => undefined, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /Can't end it: can't check the move service: launchctl permission denied/u);
    assert.equal(existsSync(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), true);
    assert.equal(existsSync(planPath), true);
  }

  // Unreadable journal with an owned job: fails when job removal fails, and clears both once job removal succeeds.
  {
    const { environment, lines, warnings, manager, setServicePresent, setOnRemove, isServicePresent } = await serviceSetup(context);
    const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
    await mkdir(dirname(journalPath), { recursive: true });
    await writeFile(journalPath, "{", "utf8");
    setServicePresent(true);

    setOnRemove(() => Promise.resolve({ outcome: "failed", name: ROLE_MOVE_SERVICE_NAME, step: "bootout", message: "bootout busy" }));
    assert.equal(await runRoleMoveCommand(["end"], {
      environment, platform: "darwin", manager, print: () => undefined, warn: (line) => { warnings.push(line); },
    }), 1);
    assert.match(warnings.join("\n"), /bootout busy/u);
    assert.equal(existsSync(journalPath), true, "corrupt journal stays when job removal fails");

    lines.length = 0;
    warnings.length = 0;
    setOnRemove(() => {
      setServicePresent(false);
      return Promise.resolve({ outcome: "removed", name: ROLE_MOVE_SERVICE_NAME, definitionPath: "/tmp/p" });
    });
    assert.equal(await runRoleMoveCommand(["end"], {
      environment, platform: "darwin", manager, print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
    }), 0, warnings.join("\n"));
    assert.equal(isServicePresent(), false);
    assert.equal(existsSync(journalPath), false);
    assert.equal(lines.at(-1), "Ended.");
  }
});

void test("status treats a present but disabled or unloaded move job as absent when the lock is free", async (context) => {
  const { environment, lines, warnings, manager, setOnInspect } = await serviceSetup(context);
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-1", steps: ["prepare", "wait-for-yes"] }, environment);
  // A Windows task left disabled after a failed end (or an unloaded plist) is present with loaded: false.
  setOnInspect(() => Promise.resolve({ status: "present", name: ROLE_MOVE_SERVICE_NAME, definitions: [], loaded: false, running: false }));

  assert.equal(await runRoleMoveCommand(["status"], {
    environment, platform: "win32", manager,
    print: (line) => { lines.push(line); }, warn: (line) => { warnings.push(line); },
  }), 0, warnings.join("\n"));
  assert.ok(lines.includes("gateways-1 is open, no program behind it."), lines.join("\n"));
  assert.equal(lines.at(-1), "To end it: cairn role-move end");

  warnings.length = 0;
  assert.equal(await runRoleMoveCommand(["start", "--role", "gateways", "--to", "gw-2"], {
    environment, platform: "win32", nodeProgram: "C:\\Cairn\\node.exe", cliPath: "C:\\Cairn\\cli.js",
    manager, steps: commandDummySteps(environment), print: () => undefined, warn: (line) => { warnings.push(line); },
  }), 1);
  assert.match(warnings.join("\n"), /no program behind it.*cairn role-move end/u);
});

void test("the gateway restart job confirms services before self-removal and end removes an interrupted job", async (context) => {
  const { environment, root, manager, warnings, lines } = await serviceSetup(context);
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true, mode: 0o700 });
  await writeFile(config, JSON.stringify({ daemon: { nodeId: "new" } }), { mode: 0o600 });
  const opened = await recordOpenMove({ ...MOVE, at: at(60) }, environment);
  const launchd = createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: join(root, "agents") });
  let definitions: readonly ServiceDefinition[] | undefined;
  let restarted = 0;
  const sigtermEvents: string[] = [], progressLines: string[] = [];
  let signalOnRemoval = true;
  let beforeRegister: () => Promise<void> = () => Promise.resolve();
  let afterBegin: () => Promise<void> = () => Promise.resolve();
  const supervised: ServiceManager = { ...manager,
    async register(spec) {
      assert.deepEqual(spec.target, roleMoveServiceTarget("darwin", GATEWAY_RESTART_SERVICE_NAME));
      assert.equal((await readGatewayRestart(environment))?.result.status, "running");
      await beforeRegister();
      const rendered = await launchd.render({ ...spec, program: "/opt/node/bin/node",
        arguments: ["/opt/cairn/cli.js", ...spec.arguments.slice(1)], workingDirectory: "/opt/cairn",
        environment: { HOME: "/opt/cairn" }, logPath: "/opt/cairn/logs/restart.log", logNode: "/opt/node/bin/node",
      });
      assert.equal(rendered.status, "rendered");
      definitions = rendered.definitions;
      return manager.register(spec);
    },
    inspect: target => Promise.resolve(target.kind === "launchd" && target.label === GATEWAY_RESTART_SERVICE_NAME && definitions !== undefined
      ? { status: "present", name: target.label, definitions, loaded: true, running: false } : { status: "absent", name: "absent" }),
    async removeSelf(target) {
      assert.equal((await readGatewayRestart(environment))?.result.status, "done");
      if (signalOnRemoval) {
        process.emit("SIGTERM", "SIGTERM");
        signalOnRemoval = false;
      }
      return supervised.remove(target, definitions);
    },
    remove(target, expected) {
      assert.deepEqual(target, roleMoveServiceTarget("darwin", GATEWAY_RESTART_SERVICE_NAME));
      assert.deepEqual(expected, definitions);
      definitions = undefined;
      return manager.remove(target, expected);
    },
  };
  const command = (...args: string[]) => runRoleMoveCommand(args, { environment, platform: "darwin", manager: supervised,
    cliPath: join(root, "cli.js"), print: line => { lines.push(line); }, warn: line => { warnings.push(line); },
    progress: { write: line => { progressLines.push(line); }, isTerminal: false },
    emitTelemetry: (_command, _started, code) => {
      if (args[0] === GATEWAY_RESTART_WORKER) sigtermEvents.push(`telemetry:${String(code)}`);
      return Promise.resolve();
    },
    exit: code => { sigtermEvents.push(`exit:${String(code)}`); },
    restartGateways: async () => { restarted++; await afterBegin(); return { status: "running", services: ["connector"] }; },
  });
  const attemptFor = (attempt: number, phase: "open" | "went-back" = "open"): GatewayRestartState["attempt"] => ({
    connector: "7c812a83-3f63-4a7a-8345-1b91fe430e67", expiresAt: Date.parse("2099-01-01T00:00:00Z"),
    request: { step: "restart", phase, attempt, number: opened.number, runStartedAt: opened.at, recordAt: opened.at, old: "old", destination: "new" },
  });
  const encode = (attempt: GatewayRestartState["attempt"]) => Buffer.from(JSON.stringify(attempt)).toString("base64url");
  const payload = (attempt: number, phase?: "open" | "went-back") => encode(attemptFor(attempt, phase));
  assert.equal(await command(GATEWAY_RESTART_REGISTER, payload(1)), 0, warnings.join("\n"));
  assert.equal(restarted, 0);
  assert.equal(await command(GATEWAY_RESTART_WORKER, payload(1)), 0, warnings.join("\n"));
  assert.equal(restarted, 1);
  assert.deepEqual(sigtermEvents, ["telemetry:0", "exit:0"]);
  assert.equal(definitions, undefined);
  for (const [number, scenario] of [[2, "expired without a job"], [3, "register throws"], [4, "cancel queued"], [5, "cancel begun"]] as const) {
    const attempt = scenario === "expired without a job" ? { ...attemptFor(number), expiresAt: 1 } : attemptFor(number);
    const encoded = encode(attempt);
    if (scenario === "expired without a job") {
      const state: GatewayRestartState = { version: 1, attempt, result: { status: "running" } };
      await writeConfigFileAtomically(gatewayRestartPath(environment), JSON.stringify(state), { replaceExisting: true, flushFolder: true });
      assert.equal(await command(GATEWAY_RESTART_INSPECT, encoded), 0, scenario);
    } else if (scenario === "register throws") {
      beforeRegister = () => Promise.reject(new Error("Scheduler refused the job."));
      assert.equal(await command(GATEWAY_RESTART_REGISTER, encoded), 1, scenario);
      assert.equal(warnings.at(-1), "Scheduler refused the job.");
      assert.deepEqual(progressLines, [], "restart diagnostics must start with the error");
      beforeRegister = () => Promise.resolve();
    } else {
      assert.equal(await command(GATEWAY_RESTART_REGISTER, encoded), 0, warnings.join("\n"));
      assert.equal(await command(GATEWAY_RESTART_INSPECT, encoded), GATEWAY_RESTART_QUEUED_EXIT, scenario);
      if (scenario === "cancel begun") {
        const begun = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        afterBegin = () => { begun.resolve(); return finish.promise; };
        const running = command(GATEWAY_RESTART_WORKER, encoded);
        try {
          await Promise.race([begun.promise, running.then(exit => assert.fail(`Worker exited ${String(exit)} before beginning.`))]);
          assert.equal(await command(GATEWAY_RESTART_CANCEL, encoded), GATEWAY_RESTART_BUSY_EXIT);
          assert.equal((await readGatewayRestart(environment))?.result.status, "running");
        } finally { finish.resolve(); await running; }
        assert.equal((await readGatewayRestart(environment))?.result.status, "done");
        continue;
      }
      assert.equal(await command(GATEWAY_RESTART_CANCEL, encoded), 0, scenario);
      assert.equal(await command(GATEWAY_RESTART_WORKER, encoded), 1, scenario);
    }
    assert.equal((await readGatewayRestart(environment))?.result.status, "failed", scenario);
    assert.equal(definitions, undefined, scenario);
  }
  await recordMoveOutcome(opened, "went-back", environment);
  const registering = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  beforeRegister = () => { registering.resolve(); return publish.promise; };
  const registration = command(GATEWAY_RESTART_REGISTER, payload(6, "went-back"));
  try {
    await Promise.race([registering.promise, registration.then(exit => assert.fail(`Register exited ${String(exit)} before reaching the scheduler.`))]);
    assert.equal(await command("end"), 1, "end must refuse before registration finishes");
  } finally { publish.resolve(); await registration; }
  assert.equal(await command("end"), 0, warnings.join("\n"));
  assert.equal(definitions, undefined);
  assert.equal(restarted, 2);
  assert.deepEqual(await readGatewayRestartFile(environment), { version: 1, endedThrough: opened.number });
  for (const receipt of ["missing", "damaged"]) {
    if (receipt === "missing") await rm(gatewayRestartPath(environment));
    else await writeFile(gatewayRestartPath(environment), "{");
    assert.equal(await command("end"), 0, receipt);
    assert.equal(lines.at(-1), "No move is running.", receipt);
    assert.equal(await command(GATEWAY_RESTART_REGISTER, payload(7, "went-back")), 1);
  }
  assert.equal(definitions, undefined);
  const newer = await recordOpenMove({ ...MOVE, number: opened.number + 1 }, environment);
  beforeRegister = () => Promise.resolve();
  const nextAttempt = attemptFor(1);
  assert.equal(await command(GATEWAY_RESTART_REGISTER, encode({ ...nextAttempt,
    request: { ...nextAttempt.request, number: newer.number, recordAt: newer.at, runStartedAt: newer.at } })), 0, warnings.join("\n"));
});
