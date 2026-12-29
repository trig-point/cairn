import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { machineUpdateOutcome, serverMessageSchema, UPDATE_RUNNING_CLOSE, type MachineUpdateCheck, type UpdateHold } from "@cairn/contract";
import { LANE_MESSAGE_TYPES } from "@cairn/contract/fleet";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { createMachineUpdates, updateHoldReader } from "../src/machine-update.ts";
import type { MachineCheck } from "../src/machine-check.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { createTerminalOperator } from "../src/terminal-operator.ts";
import { TerminalProtection, TerminalRecord } from "../src/terminal-record.ts";

const NODE = "member-a";
type Reply = Record<string, unknown>;
type Run = Reply & { id: string; terminalId: string };
type Frame = Reply & { message?: string; runs?: Run[]; result?: Reply & { run?: Run } };

const ok = (result: object) => ({ outcome: "ok", cause: "reply", result });
const lost = { outcome: "unknown", cause: "deadline" };
const refused = (code: string) => ({ outcome: "refused", cause: "reply", reason: { code } });
const sentLine = ok({ sent: true });
const quiet = ok({ ended: false });
const started = ok({ ended: false, startSeen: true });
const exitedWith = (exitCode: number) => ok({ ended: true, exitCode, output: "SECRET-OUTPUT" });
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** One admitted machine that is behind, and the state files, which outlive every restarted sidecar. */
function world(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "machine-update-"));
  const cleanups: (() => void)[] = [];
  context.after(() => {
    for (const cleanup of cleanups.toReversed()) cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const sent: { action: string; payload: Reply }[] = [];
  const logs: string[] = [];
  const replies = new Map<string, (Reply | Promise<Reply>)[]>();
  const answer = (action: string, ...queued: (Reply | Promise<Reply>)[]) => { replies.set(action, [...replies.get(action) ?? [], ...queued]); };
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_node, action, payload, options) => {
      sent.push({ action, payload });
      const reply = replies.get(action)?.shift() ?? lost;
      options.onSent?.("r");
      return Promise.resolve(reply).then((settled) => ({ requestId: "r", action, ...settled }) as never);
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const machine = { admitted: true, terminals: true, signedIn: true, moving: undefined as UpdateHold | undefined, update: { command: "SECRET-COMMAND", build: "new" } as { command: string; build: string; needsPassword?: true } | undefined };

  const kinds = ["claude", "gemini"];
  /** Every check the host started; `answer` settles the oldest one still open. */
  const checks: { target: Reply; verdict: PromiseWithResolvers<MachineUpdateCheck>; signal: AbortSignal }[] = [];
  const held = { checks: false };
  const host = { build: "new" };
  const check: MachineCheck = (target, signal) => {
    const verdict = Promise.withResolvers<MachineUpdateCheck>();
    checks.push({ target, verdict, signal });
    if (!held.checks) verdict.resolve({ state: "passed" });
    return verdict.promise;
  };

  function start() {
    const record = new TerminalRecord({ path: join(root, "terminals.sqlite"), diagnostics: () => undefined, nowMs: () => 0 });
    const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
    const feed = { subscribe: () => () => undefined, getRoster: () => [], locateSession: () => undefined, locateOccurrence: () => undefined } as never;
    const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000, nowMs: () => 0,
      holdsLiveOperator: (ownerId) => ownerId === "operator" && machine.signedIn, diagnostics: () => undefined, timer: () => () => undefined });
    authority.usePaneWriteCheck((nodeId, paneId, ownerId, action) => protection.writeAllowed(nodeId, paneId, ownerId, action));
    const leg = {};
    const connect = () => {
      authority.controlAdmitted(NODE, leg);
      authority.fenceAcknowledged(NODE, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE).fence, legId: "leg", daemonGeneration: 1 });
    };
    connect();
    const terminal = createTerminalOperator({ record, protection, authority, openDeadlineMs: 50, inputDeadlineMs: () => 20,
      fenceTimer: () => () => undefined, nowMs: () => 0, monotonicNow: () => 0,
      closeRefusal: (id) => updates.isGoing(id) ? { code: "validation-failed", message: UPDATE_RUNNING_CLOSE } : undefined,
      stopUpdate: (id) => updates.stop(id),
      resolveFolder: (_node, path) => Promise.resolve(path === "." ? { absolutePath: "/machine-root" } : { reason: "invalid" }) });
    const asks = operatorAskDisposition(join(root, "asks.sqlite"), "https://127.0.0.1", true, undefined, undefined, () => true);
    const timers = new Set<() => void>();
    const told: (boolean | UpdateHold | undefined)[] = [];
    const updates = createMachineUpdates({ onFailedChange: () => { told.push(updates.lastUpdateFailed(NODE)); }, database: asks.openDatabase, outputs: asks.openOutputs, record, protection, authority, terminal,
      deadlineMs: 50, monotonicNow: () => 0, diagnostics: (message) => logs.push(message),
      installedKinds: () => kinds, check, hostBuild: host.build,
      updateFor: () => machine.update, admitted: () => new Set(machine.admitted ? [NODE] : []), moving: () => machine.moving, onMoveChange: () => { told.push(machine.moving); }, opensTerminals: () => machine.terminals, runsCommands: () => machine.terminals,
      timer: (expire) => {
        const fire = () => { timers.delete(fire); expire(); };
        timers.add(fire);
        return () => timers.delete(fire);
      } });
    protection.useRunHolds(updates);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      updates.close();
      asks.close();
      record.close();
    };
    cleanups.push(stop);
    const operator = () => {
      const frames: Frame[] = [];
      const caller = { nodeIdDefault: "host", version: 99, ownerId: "operator", get operatorAccess() { return machine.signedIn ? TEST_OPERATOR_ACCESS : undefined; },
        socketOpen: () => machine.signedIn, send: (frame: unknown) => { frames.push(serverMessageSchema.parse(frame)); } };
      return { frames, caller };
    };
    const call = async (message: Reply & { type: keyof typeof updates.dispositions | "terminal.keys" | "terminal.close" }, page = operator()) => {
      const handler = { ...terminal.dispositions, ...updates.dispositions }[message.type] as unknown as { handle(message: unknown, caller: unknown): unknown };
      await handler.handle({ requestId: "r", ...message }, page.caller);
      return page.frames.at(-1) ?? assert.fail("no reply");
    };
    const click = (runId: string, endedRunId?: string, build = "new") =>
      call({ type: "machine.update.run", nodeId: NODE, runId, build, ...(endedRunId === undefined ? {} : { endedRunId }) });
    const state = async () => (await call({ type: "machine.update.subscribe" })).runs?.[0];
    const output = () => call({ type: "machine.update.output", nodeId: NODE });
    const type = async () => (await call({ type: "terminal.keys", id: (await state())!.terminalId, data: "y" }));
    /** Fires every armed timer once and lets the work it starts finish. */
    const tick = async () => {
      for (const fire of [...timers]) fire();
      await settle();
    };
    return { updates, told, asks, operator, call, click, state, output, type, tick, stop, connect, away: () => authority.legGone(NODE, leg) };
  }

  const count = (action: string) => sent.filter((entry) => entry.action === action).length;
  const filesHolding = (text: string) => readdirSync(root).filter((name) => readFileSync(join(root, name)).includes(text));
  const opens = (line: Reply = sentLine) => {
    answer("terminal.open", ok({ workspaceId: "w1", paneId: "p1", terminalId: "t1" }));
    answer("terminal.run", line);
  };
  const ends = (exitCode: number) => {
    answer("terminal.run.read", exitedWith(exitCode));
    answer("terminal.close", ok({ alreadyGone: false }));
    answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] }));
  };
  return { start, machine, answer, opens, ends, sent, count, logs, filesHolding, kinds, checks, held, host };
}

async function clicked(context: TestContext, line: Reply = sentLine) {
  const state = world(context);
  const sidecar = state.start();
  state.opens(line);
  const runId = randomUUID();
  const reply = await sidecar.click(runId);
  await settle();
  return { ...state, sidecar, runId, reply };
}

void test("CAI-7075: one click runs the host's command in the machine's root folder, and two clicks start one update", async (context) => {
  const state = await clicked(context);
  const { sidecar, runId } = state;
  assert.equal(state.reply.result!.run!.id, runId);
  assert.equal((await sidecar.click(randomUUID())).result!.run!.id, runId, "a second page's click answers the same run");
  assert.equal((await sidecar.click(runId)).result!.run!.id, runId);
  assert.deepEqual([state.count("terminal.open"), state.count("terminal.run")], [1, 1]);
  const typed = state.sent.find(({ action }) => action === "terminal.run")!.payload;
  assert.deepEqual([typed.folder, typed.command], ["/machine-root", "SECRET-COMMAND"]);
  const run = (await sidecar.state())!;
  assert.deepEqual(run, { id: runId, nodeId: NODE, state: "running", terminalId: run.terminalId, wantedBuild: "new" });
  assert.deepEqual(state.filesHolding("SECRET-COMMAND"), []);
});

void test("CAI-7075: a click is checked again on the host", async (context) => {
  const state = world(context);
  const sidecar = state.start();
  for (const [name, change, expected] of [
    ["signed out", { signedIn: false }, "Operator sign-in required"],
    ["not admitted", { admitted: false }, "No update for this machine"],
    ["nothing to update to", { update: undefined }, "No update for this machine"],
    ["no terminal", { terminals: false }, "Machine cannot open a terminal"],
  ] as const) {
    const before = { ...state.machine };
    Object.assign(state.machine, change);
    assert.equal((await sidecar.click(randomUUID())).message, expected, name);
    Object.assign(state.machine, before);
  }
  assert.equal((await sidecar.click(randomUUID(), undefined, "old")).message, "New build. Click Update again", "the page showed another build");
  assert.deepEqual([state.sent, (await sidecar.state())], [[], undefined]);
  for (const type of Object.keys(sidecar.updates.dispositions)) assert.equal(LANE_MESSAGE_TYPES.has(type as never), false, type);
});

void test("CAI-7075: the machine's report and the exit code settle an update in either order, also across a restart", async (context) => {
  for (const [name, reports] of [["report first", [true, false]], ["exit code first", [false, true]]] as const) {
    const state = await clicked(context);
    const { sidecar } = state;
    // The runner holds its copy of the run while this read is out, and the hello comes meanwhile.
    const read = Promise.withResolvers<Reply>();
    state.answer("terminal.run.read", read.promise);
    await sidecar.tick();
    if (reports[0]) {
      sidecar.updates.reported(NODE, "old");
      sidecar.updates.reported(NODE, "new");
    }
    state.ends(0);
    read.resolve(exitedWith(0));
    await settle();
    const run = (await sidecar.state())!;
    assert.deepEqual([run.state, run.exitCode, run.reportedBuild], ["exited", 0, reports[0] ? "new" : undefined], name);
    assert.equal(sidecar.updates.lastUpdateFailed(NODE), false, `${name}: no report yet is no failure`);
    assert.equal((await sidecar.output()).type, reports[0] ? "error" : "machine.update.result", `${name}: output stays until the update succeeded`);
    sidecar.stop();
    const next = state.start();
    next.updates.resume();
    if (reports[1]) next.updates.reported(NODE, "new");
    next.updates.reported(NODE, "newer");
    assert.equal((await next.state())!.reportedBuild, "new", `${name}: a later build changes nothing`);
    assert.deepEqual([(await next.output()).message, next.updates.lastUpdateFailed(NODE)], ["Output not kept", false], name);
    assert.deepEqual(state.filesHolding("SECRET-OUTPUT"), [], name);
  }
});

void test("CAI-7075: a connector that leaves and returns during the update loses nothing", async (context) => {
  const state = await clicked(context);
  const { sidecar } = state;
  sidecar.away();
  await sidecar.tick();
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state())!.state, state.count("terminal.run.read")], ["running", 0]);
  sidecar.connect();
  sidecar.updates.reported(NODE, "new");
  state.ends(0);
  await sidecar.tick();
  const run = (await sidecar.state())!;
  assert.deepEqual([run.state, run.exitCode, run.reportedBuild, state.count("terminal.run")], ["exited", 0, "new", 1]);
});

void test("CAI-7075: after a lost reply the start marker lets the operator answer the installer", async (context) => {
  const state = await clicked(context, lost);
  const { sidecar } = state;
  state.answer("terminal.run.read", quiet, started);
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state())!.state, (await sidecar.type()).message], ["sending", "Terminal input not sent"]);
  await sidecar.tick();
  state.answer("pane.input", ok({ accepted: true }));
  assert.deepEqual([(await sidecar.state())!.state, (await sidecar.type()).type], ["running", "terminal.keys.accepted"]);
});

void test("CAI-7075: a failure stays until the machine reports the new build, and a click that saw it starts again", async (context) => {
  const state = await clicked(context);
  const { sidecar, runId } = state;
  state.ends(4);
  await sidecar.tick();
  const run = (await sidecar.state())!;
  assert.deepEqual([run.state, run.exitCode, sidecar.updates.lastUpdateFailed(NODE)], ["exited", 4, true]);
  assert.deepEqual((await sidecar.output()).result, { kind: "output", nodeId: NODE, runId, output: "SECRET-OUTPUT" });
  assert.equal((await sidecar.click(randomUUID())).result!.run!.id, runId, "a click that did not see the end");
  state.opens(refused("busy"));
  const second = randomUUID();
  assert.equal((await sidecar.click(second, runId)).result!.run!.id, second);
  assert.equal((await sidecar.output()).message, "Output not kept", "the earlier output goes at the click");
  await settle();
  const again = (await sidecar.state())!;
  assert.deepEqual([again.id, again.state, again.note, again.reportedBuild], [second, "not-started", "The shell was busy", undefined]);
  assert.equal(sidecar.updates.lastUpdateFailed(NODE), true);
  sidecar.updates.reported(NODE, "new");
  assert.equal(sidecar.updates.lastUpdateFailed(NODE), false, "installed all the same");
});

void test("CAI-7312: no close ends a going update, and the machine stays held until its report", async (context) => {
  const state = await clicked(context);
  const { sidecar, runId } = state;
  const { terminalId } = (await sidecar.state())!;
  assert.equal((await sidecar.call({ type: "terminal.close", id: terminalId })).message, UPDATE_RUNNING_CLOSE);
  assert.deepEqual([state.count("terminal.close"), sidecar.updates.updateBlocked(NODE)], [0, "updating"]);
  state.ends(0);
  await sidecar.tick();
  assert.equal(sidecar.updates.updateBlocked(NODE), "updating", "waiting for the report");
  assert.equal((await sidecar.click(randomUUID(), runId)).result!.run!.id, runId, "a second click starts nothing");
  assert.equal(state.count("terminal.open"), 1);
  sidecar.updates.reported(NODE, "new");
  await settle();
  assert.equal(sidecar.updates.updateBlocked(NODE), undefined);
});

void test("CAI-7312: the operator can always stop a stuck update, and only with the word to stop it", async (context) => {
  for (const [name, line, then] of [["Ctrl-C ended the whole line", sentLine, "stays"], ["the send got no answer", lost, "stays"],
    ["the host restarted", lost, "restarts"], ["the machine is away", sentLine, "leaves"]] as const) {
    const state = await clicked(context, line);
    let { sidecar } = state;
    if (then === "restarts") {
      sidecar.stop();
      sidecar = state.start();
      sidecar.updates.resume();
    }
    const { terminalId } = (await sidecar.state())!;
    assert.equal((await sidecar.call({ type: "terminal.close", id: terminalId })).message, UPDATE_RUNNING_CLOSE, name);
    if (then === "leaves") sidecar.away();
    state.answer("terminal.close", ok({ alreadyGone: false }));
    state.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] }));
    const reply = await sidecar.call({ type: "terminal.close", id: terminalId, stopUpdate: true });
    assert.equal(reply.type, then === "leaves" ? "error" : "terminal.closed", name);
    assert.deepEqual([(await sidecar.state())!.state, sidecar.updates.updateBlocked(NODE)], ["ended", undefined], name);
  }
});

void test("CAI-7312: a Mac with system services has no Update, and a click sent anyway is refused", async (context) => {
  const state = world(context);
  const sidecar = state.start();
  state.machine.update = { command: "SECRET-COMMAND", build: "new", needsPassword: true };
  assert.equal(sidecar.updates.updateBlocked(NODE), "mac-password");
  assert.equal((await sidecar.click(randomUUID())).message, "Needs the Mac password");
  assert.deepEqual(state.sent, []);
  state.machine.terminals = false;
  assert.equal(sidecar.updates.updateBlocked(NODE), "mac-password", "a refused machine opens no terminal");
  state.machine.update = { command: "SECRET-COMMAND", build: "new" };
  assert.equal(sidecar.updates.updateBlocked(NODE), "no-terminal");
});

void test("while a move is open no machine has an Update, a click sent anyway is refused, and the page hears of its begin and end once", async (context) => {
  const state = world(context);
  const sidecar = state.start();
  for (const [held, reason] of [["moving", "A move is running"], ["move-unknown", "Can't tell whether a move is running"]] as const) {
    state.machine.moving = held;
    assert.equal(sidecar.updates.updateBlocked(NODE), held);
    assert.equal((await sidecar.click(randomUUID())).message, reason);
    sidecar.updates.checkMove();
    sidecar.updates.checkMove();
  }
  assert.deepEqual(state.sent, []);
  state.machine.moving = undefined;
  sidecar.updates.checkMove();
  assert.deepEqual(sidecar.told, ["moving", "move-unknown", undefined]);
  assert.equal(sidecar.updates.updateBlocked(NODE), undefined);
});

void test("a move record that can't be read holds updates back, and the log names the file once until it can be read again", (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-update-hold-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const { recordPath } = resolveHostRecordPaths(environment);
  mkdirSync(dirname(recordPath), { recursive: true });
  const logged: string[] = [];
  const held = updateHoldReader(environment, (error) => logged.push(error.message));
  assert.equal(held(), undefined);
  for (const times of [1, 2]) {
    writeFileSync(recordPath, "{");
    assert.deepEqual([held(), held()], ["move-unknown", "move-unknown"]);
    assert.equal(logged.length, times);
    assert.ok(logged.at(-1)!.startsWith(`Can't read ${recordPath}: `));
    rmSync(recordPath);
    assert.equal(held(), undefined);
  }
});

void test("CAI-7075: a terminal closed before the exit code was read fails nothing on a machine that reported the new build", async (context) => {
  const state = await clicked(context);
  const { sidecar } = state;
  // As when it is closed in Herdr, which the host cannot refuse.
  state.answer("terminal.run.read", refused("not-found"));
  state.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] }));
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state())!.state, sidecar.updates.lastUpdateFailed(NODE)], ["ended", true]);
  sidecar.updates.reported(NODE, "new");
  assert.equal(sidecar.updates.lastUpdateFailed(NODE), false);
});

void test("CAI-7075: the host hears once each time a failed update begins or ends, also after a restart", async (context) => {
  const state = await clicked(context);
  const { sidecar, runId } = state;
  state.ends(1);
  await sidecar.tick();
  sidecar.updates.reported(NODE, "old");
  assert.deepEqual(sidecar.told, [true]);
  sidecar.stop();
  const next = state.start();
  next.updates.resume();
  state.opens(refused("busy"));
  await next.click(randomUUID(), runId);
  assert.deepEqual(next.told, [false], "a new run is no failure yet");
  await settle();
  next.updates.reported(NODE, "new");
  assert.deepEqual(next.told, [false, true, false]);
});

void test("CAI-7075: every open page of a live operator hears each change, until it closes", async (context) => {
  const state = await clicked(context);
  const { sidecar } = state;
  const open = sidecar.operator();
  const closed = sidecar.operator();
  await sidecar.call({ type: "machine.update.subscribe" }, open);
  await sidecar.call({ type: "machine.update.subscribe" }, closed);
  sidecar.updates.disconnect(closed.caller as never);
  sidecar.updates.reported(NODE, "old");
  state.machine.signedIn = false;
  sidecar.updates.reported(NODE, "new");
  assert.deepEqual([open, closed].map(({ frames }) => frames.map(({ runs }) => runs![0]!.reportedBuild)), [[undefined, "old"], [undefined]]);
});

void test("CAI-7075: a removed machine takes its update and output with it", async (context) => {
  const state = await clicked(context);
  const { sidecar } = state;
  state.ends(1);
  await sidecar.tick();
  sidecar.updates.keepAdmitted();
  assert.equal((await sidecar.output()).type, "machine.update.result", "an admitted machine keeps them");
  state.machine.admitted = false;
  sidecar.updates.keepAdmitted();
  assert.deepEqual([await sidecar.state(), state.filesHolding("SECRET-OUTPUT")], [undefined, []]);
});

void test("CAI-7075: a start removes output that a crash left, and a broken database stops no hello", async (context) => {
  const state = await clicked(context);
  state.ends(1);
  await state.sidecar.tick();
  state.sidecar.stop();
  const kept = state.start();
  kept.updates.resume();
  assert.equal((await kept.output()).type, "machine.update.result", "a failed run keeps its output over a restart");
  kept.asks.openDatabase()!.exec("DELETE FROM update_runs");
  kept.stop();
  const next = state.start();
  next.updates.resume();
  assert.deepEqual(state.filesHolding("SECRET-OUTPUT"), []);
  next.asks.openDatabase()!.exec("DROP TABLE update_runs");
  next.updates.reported(NODE, "new");
  next.updates.keepAdmitted();
  assert.equal(next.updates.lastUpdateFailed(NODE), false);
  for (const reply of [await next.output(), await next.click(randomUUID())]) assert.equal(reply.message, "Machine updates unavailable");
  assert.equal(state.logs.filter((line) => line.startsWith("Machine update failed: no such table")).length, 5);
});

/** An update whose installer ended and whose machine is back, with the check still open. */
async function checking(context: TestContext, ends: "exit 0" | "no exit code" = "exit 0") {
  const state = await clicked(context);
  state.held.checks = true;
  // Read at the click: what the machine loses afterwards is still expected.
  state.kinds.length = 0;
  if (ends === "exit 0") {
    state.ends(0);
    await state.sidecar.tick();
  } else {
    state.answer("terminal.run.read", refused("not-found"));
    state.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] }));
    await state.sidecar.tick();
  }
  state.sidecar.updates.reported(NODE, "new");
  return state;
}

void test("CAI-7329: an ended installer and the wanted build start the check, and only its pass reads Updated", async (context) => {
  for (const ends of ["exit 0", "no exit code"] as const) {
    const state = await checking(context, ends);
    const { sidecar, runId } = state;
    assert.deepEqual((await sidecar.state())!.check, { state: "checking" }, ends);
    assert.deepEqual(state.checks.map(({ target }) => target), [{ nodeId: NODE, build: "new", kinds: ["claude", "gemini"] }], ends);
    assert.equal((await sidecar.click(randomUUID(), runId)).result!.run!.id, runId, `${ends}: no other update while it checks`);
    sidecar.updates.reported(NODE, "new");
    assert.deepEqual([state.count("terminal.open"), state.checks.length, sidecar.updates.updateBlocked(NODE)], [1, 1, "updating"], ends);
    state.checks[0]!.verdict.resolve({ state: "passed" });
    await settle();
    assert.deepEqual([(await sidecar.state())!.check, sidecar.updates.lastUpdateFailed(NODE)], [{ state: "passed" }, false], ends);
  }
});

void test("CAI-7329: after any fault, Check again runs the check alone", async (context) => {
  for (const fault of ["outside", "uncertain", "build"] as const) {
    const state = await checking(context);
    const { sidecar, runId } = state;
    const verdict = { state: "failed", fault, code: "some-code", reason: "Claude is signed out" } as const;
    state.checks[0]!.verdict.resolve(verdict);
    await settle();
    assert.deepEqual([(await sidecar.state())!.check, sidecar.updates.lastUpdateFailed(NODE)], [verdict, true], fault);
    const reply = await sidecar.call({ type: "machine.update.check", nodeId: NODE, runId });
    await sidecar.call({ type: "machine.update.check", nodeId: NODE, runId });
    assert.deepEqual([(reply.result!.run!.check as MachineUpdateCheck).state, state.checks.length, state.count("terminal.open")],
      ["checking", 2, 1], fault);
  }
});

void test("CAI-7329: a host restart starts a going check again, and a run saved before there was a check stays updated", async (context) => {
  const state = await checking(context);
  state.sidecar.stop();
  assert.equal(state.checks[0]!.signal.aborted, true);
  const next = state.start();
  next.updates.resume();
  assert.deepEqual(state.checks.map(({ target }) => target.kinds), [["claude", "gemini"], ["claude", "gemini"]]);
  next.asks.openDatabase()!.exec("UPDATE update_runs SET record = json_remove(record, '$.check', '$.expectKinds')");
  next.stop();
  const old = state.start();
  old.updates.resume();
  const run = (await old.state())!;
  assert.deepEqual([run.reportedBuild, run.check, machineUpdateOutcome(run as never), state.checks.length], ["new", undefined, "updated", 2]);
});

void test("CAI-7329: another build ends a check that has not passed, and the wanted build is then checked again", async (context) => {
  for (const before of ["going", "failed"] as const) {
    const state = await checking(context);
    const { sidecar } = state;
    if (before === "failed") {
      state.checks[0]!.verdict.resolve({ state: "failed", fault: "outside", code: "c", reason: "r" });
      await settle();
    }
    const other = "b".repeat(40);
    sidecar.updates.reported(NODE, other);
    const run = (await sidecar.state())!;
    assert.deepEqual([run.check, run.reportedBuild, state.checks[0]!.signal.aborted, sidecar.updates.updateBlocked(NODE)],
      [undefined, other, before === "going", undefined], before);
    sidecar.updates.reported(NODE, "new");
    assert.deepEqual([(await sidecar.state())!.check, state.checks.length], [{ state: "checking" }, 2], before);
  }
});

void test("CAI-7329: a stopping host waits for the check's helper to end, at most a short while, and saves no result", async (context) => {
  for (const ends of ["helper ends", "helper hangs"] as const) {
    const state = await checking(context);
    const { sidecar } = state;
    let stopped = false;
    void sidecar.updates.stopChecks()!.then(() => { stopped = true; });
    await settle();
    assert.deepEqual([state.checks[0]!.signal.aborted, stopped], [true, false], ends);
    if (ends === "helper ends") {
      state.checks[0]!.verdict.resolve({ state: "failed", fault: "uncertain", code: "connection-lost", reason: "r" });
      await settle();
    } else await sidecar.tick();
    assert.equal(stopped, true, ends);
    sidecar.updates.reported(NODE, "new");
    assert.deepEqual([(await sidecar.state())!.check, state.checks.length], [{ state: "checking" }, 1], ends);
  }
});

void test("CAI-7329: an updated host removes a run of the older build that has no pass, never reading it Updated", async (context) => {
  for (const before of ["going", "failed"] as const) {
    const state = await checking(context);
    if (before === "failed") {
      state.checks[0]!.verdict.resolve({ state: "failed", fault: "outside", code: "c", reason: "r" });
      await settle();
    }
    state.sidecar.stop();
    state.host.build = "newer";
    const next = state.start();
    next.updates.resume();
    assert.deepEqual([await next.state(), state.checks.length, next.updates.updateBlocked(NODE)], [undefined, 1, undefined], before);
    const reply = await next.call({ type: "machine.update.check", nodeId: NODE, runId: state.runId });
    assert.equal(reply.message, "No check for this machine", before);
  }
});

void test("CAI-7329: a run still in its terminal when the host was updated is removed once it reaches the old build", async (context) => {
  const state = await clicked(context);
  state.sidecar.stop();
  state.host.build = "newer";
  const next = state.start();
  next.updates.resume();
  next.updates.reported(NODE, "new");
  assert.equal((await next.state())!.state, "running");
  state.ends(0);
  await next.tick();
  assert.deepEqual([await next.state(), state.checks.length, state.count("terminal.close")], [undefined, 0, 1]);
});

void test("CAI-7329: a result that cannot be saved is saved again later", async (context) => {
  const state = await checking(context);
  const { sidecar } = state;
  sidecar.asks.openDatabase()!.exec("ALTER TABLE update_runs RENAME TO away");
  state.checks[0]!.verdict.resolve({ state: "passed" });
  await settle();
  sidecar.asks.openDatabase()!.exec("ALTER TABLE away RENAME TO update_runs");
  assert.deepEqual((await sidecar.state())!.check, { state: "checking" });
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state())!.check, state.checks.length], [{ state: "passed" }, 1]);
});
