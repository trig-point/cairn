import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkOffered, machineUpdateLine, machineUpdateOutcome, serverMessageSchema, UPDATE_RUNNING_CLOSE, type UpdateHold } from "@cairn/contract";
import { LANE_MESSAGE_TYPES } from "@cairn/contract/fleet";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { resolveHostRecordPaths } from "@cairn/contract/host-record";
import { createMachineUpdates, updateHoldReader } from "../src/machine-update.ts";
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
  const reading: { status: string; rosterComplete: boolean; build?: string; agentCliPresence?: { claude?: string; codex?: string; gemini?: string; muse?: string } } =
    { status: "feed-available", rosterComplete: true, build: "old", agentCliPresence: { claude: "present", codex: "present" } };
  const host = { build: "new" };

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
      installedKinds: () => kinds, hostBuild: host.build, machineStatus: () => reading as never,
      updateFor: () => machine.update, admitted: () => new Set(machine.admitted ? [NODE] : []), moving: () => machine.moving, onMoveChange: () => { told.push(machine.moving); }, opensTerminals: () => machine.terminals, runsCommands: () => machine.terminals,
      timer: (expire) => {
        const fire = () => { timers.delete(fire); expire(); };
        timers.add(fire);
        return () => timers.delete(fire);
      } });
    const reported = updates.reported;
    updates.reported = (nodeId, build) => { reading.build = build; reported(nodeId, build); };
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
  return { start, machine, answer, opens, ends, sent, count, logs, filesHolding, kinds, host, reading };
}

async function clicked(context: TestContext, line: Reply = sentLine, installedKinds?: readonly string[]) {
  const state = world(context);
  if (installedKinds !== undefined) state.kinds.splice(0, state.kinds.length, ...installedKinds);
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

for (const [name, hide, restore] of [
  ["connection", (reading: ReturnType<typeof world>["reading"]) => { reading.status = "feed-unavailable"; },
    (reading: ReturnType<typeof world>["reading"]) => { reading.status = "feed-available"; }],
  ["agent list", (reading: ReturnType<typeof world>["reading"]) => { reading.rosterComplete = false; },
    (reading: ReturnType<typeof world>["reading"]) => { reading.rosterComplete = true; }],
  ["wanted build", (reading: ReturnType<typeof world>["reading"]) => { reading.build = "old"; },
    (reading: ReturnType<typeof world>["reading"]) => { reading.build = "new"; }],
] as const) {
  void test(`CAI-8288: ${name} arriving updates the row`, async (context) => {
    const state = await clicked(context);
    hide(state.reading);
    state.ends(0);
    await state.sidecar.tick();
    if (name !== "wanted build") state.sidecar.updates.reported(NODE, "new");
    hide(state.reading);
    assert.equal(machineUpdateOutcome((await state.sidecar.state())! as never), "checking");
    restore(state.reading);
    state.sidecar.updates.statusChanged(NODE);
    assert.equal(machineUpdateOutcome((await state.sidecar.state())! as never), "updated");
  });
}

void test("CAI-8288: an old failed agent check is read again from the live machine", async (context) => {
  const state = await clicked(context);
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  state.sidecar.asks.openDatabase()!.exec(`UPDATE update_runs SET record = json_set(record, '$.check', json('{"state":"failed","fault":"outside","code":"limit","reason":"limit"}'))`);
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateOutcome((await state.sidecar.state())! as never), "updated");
  state.sidecar.asks.openDatabase()!.exec("UPDATE update_runs SET record = json_remove(record, '$.check', '$.expectKinds')");
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateOutcome((await state.sidecar.state())! as never), "updated");
  state.sidecar.updates.reported(NODE, "old");
  assert.equal(machineUpdateOutcome((await state.sidecar.state())! as never), "updated");
});

for (const scenario of [
  { name: "confirmed, then offline", saved: undefined, offline: true, oldBuild: false, exitCode: 0, expected: "updated" },
  { name: "confirmed, then another build", saved: undefined, offline: false, oldBuild: true, exitCode: 0, expected: "updated" },
  { name: "failed exit code while offline", saved: undefined, offline: true, oldBuild: false, exitCode: 1, expected: "failed" },
  { name: "not started while offline", saved: undefined, offline: true, oldBuild: false, exitCode: 0, expected: "failed" },
  { name: "old saved passed", saved: "passed", offline: true, oldBuild: false, exitCode: 0, expected: "updated" },
  { name: "old saved failed", saved: "failed", offline: false, oldBuild: false, exitCode: 0, expected: "updated" },
  { name: "cannot save a pass", saved: undefined, offline: false, oldBuild: false, exitCode: 0, expected: "checking" },
  { name: "failed exit then ready", saved: undefined, offline: false, oldBuild: false, exitCode: 1, expected: "updated" },
  { name: "not started then ready", saved: undefined, offline: false, oldBuild: false, exitCode: 0, expected: "updated" },
  { name: "saved pass with failed exit", saved: "passed", offline: true, oldBuild: false, exitCode: 1, expected: "updated" },
  { name: "old build while offline", saved: undefined, offline: true, oldBuild: true, exitCode: 0, expected: "failed" },
  { name: "old build while online", saved: undefined, offline: false, oldBuild: true, exitCode: 0, expected: "failed" },
  { name: "old build without agent list", saved: undefined, offline: false, oldBuild: true, exitCode: 0, expected: "failed" },
  { name: "old build after restart", saved: undefined, offline: false, oldBuild: true, exitCode: 0, expected: "failed" },
  { name: "superseded saved failure", saved: "failed", offline: true, oldBuild: false, exitCode: 0, expected: "removed" },
  { name: "superseded saved checking", saved: "checking", offline: true, oldBuild: false, exitCode: 0, expected: "removed" },
  { name: "ended without exit on old build", saved: undefined, offline: false, oldBuild: true, exitCode: 0, expected: "failed" },
  { name: "ended without exit then ready", saved: undefined, offline: false, oldBuild: false, exitCode: 0, expected: "updated" },
] as const) {
  void test(scenario.name, async (context) => {
    const state = await clicked(context);
    const endedWithoutExit = scenario.name.startsWith("ended without exit ");
    const prepareRun = async () => {
      if (scenario.name === "cannot save a pass") {
        state.sidecar.asks.openDatabase()!.exec("CREATE TRIGGER refuse_pass BEFORE UPDATE ON update_runs WHEN json_extract(NEW.record, '$.check.state') = 'passed' BEGIN SELECT RAISE(FAIL, 'write refused'); END");
      }
      if (scenario.exitCode !== 0 || scenario.name === "not started then ready" || scenario.name.startsWith("old build ")) state.reading.status = "feed-unavailable";
      if (endedWithoutExit) {
        state.answer("terminal.run.read", refused("not-found"));
        state.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] }));
      } else state.ends(scenario.exitCode);
      await state.sidecar.tick();
      if ((scenario.exitCode === 0 && !endedWithoutExit) || scenario.name === "failed exit code while offline") state.sidecar.updates.reported(NODE, "new");
      if (scenario.exitCode !== 0) {
        const record = state.sidecar.asks.openDatabase()!.prepare("SELECT record FROM update_runs WHERE node_id = ?").get(NODE);
        assert.equal((JSON.parse(String(record?.record)) as { check?: unknown }).check, undefined);
      }
      if (scenario.name.startsWith("confirmed, then ")) {
        const record = state.sidecar.asks.openDatabase()!.prepare("SELECT record FROM update_runs WHERE node_id = ?").get(NODE);
        assert.equal((JSON.parse(String(record?.record)) as { check?: { state: string } }).check?.state, "passed");
      }
      if (scenario.name.startsWith("not started ")) {
        state.sidecar.asks.openDatabase()!.exec("UPDATE update_runs SET record = json_remove(json_set(record, '$.state', 'not-started'), '$.exitCode', '$.check')");
      }
      if (scenario.name === "old build without agent list") state.reading.rosterComplete = false;
      if (scenario.oldBuild) state.sidecar.updates.reported(NODE, "old");
      if (scenario.name.endsWith("then ready") && !endedWithoutExit) state.sidecar.updates.reported(NODE, "new");
      if (scenario.name === "ended without exit then ready") state.reading.build = "new";
    };
    await prepareRun();
    let sidecar = state.sidecar;
    state.reading.status = scenario.offline ? "feed-unavailable" : "feed-available";
    if (scenario.saved !== undefined) {
      const check = scenario.saved === "passed" ? { state: "passed" } : scenario.saved === "checking" ? { state: "checking" } : { state: "failed", fault: "outside", code: "limit", reason: "limit" };
      sidecar.asks.openDatabase()!.prepare("UPDATE update_runs SET record = json_set(record, '$.check', json(?))").run(JSON.stringify(check));
      state.host.build = "newer";
    } else {
      sidecar.updates.statusChanged(NODE);
    }
    if (scenario.saved !== undefined || scenario.name === "old build after restart") {
      sidecar.stop();
      sidecar = state.start();
      sidecar.updates.resume();
    }
    const run = await sidecar.state();
    assert.equal(run === undefined ? "removed" : machineUpdateOutcome(run as never), scenario.expected, scenario.name);
    if (run === undefined) return;
    if (scenario.name.endsWith("then ready")) {
      const record = sidecar.asks.openDatabase()!.prepare("SELECT record FROM update_runs WHERE node_id = ?").get(NODE);
      assert.equal((JSON.parse(String(record?.record)) as { check?: { state: string } }).check?.state, "passed");
    }
    if (scenario.oldBuild) assert.deepEqual([sidecar.updates.updateBlocked(NODE), checkOffered(run as never)], [undefined, false]);
    if (scenario.name === "cannot save a pass") {
      sidecar.asks.openDatabase()!.exec("DROP TRIGGER refuse_pass");
      sidecar.updates.statusChanged(NODE);
      assert.equal(machineUpdateOutcome((await sidecar.state())! as never), "updated");
    }
  });
}

for (const scenario of [
  { name: "one missing program", presence: { claude: "missing", codex: "present" }, expected: "Updated. Claude is missing" },
  { name: "two missing programs", presence: { claude: "missing", codex: "missing" }, expected: "Updated. Claude, Codex are missing" },
] as const) {
  void test(`CAI-8300: ${scenario.name}`, async (context) => {
    const state = await clicked(context, sentLine, ["claude", "codex"]);
    state.reading.agentCliPresence = scenario.presence;
    state.ends(0);
    await state.sidecar.tick();
    state.sidecar.updates.reported(NODE, "new");
    const run = (await state.sidecar.state())!;
    assert.equal(machineUpdateLine({}, run as never), scenario.expected);
    assert.equal(machineUpdateOutcome(run as never), "updated");
  });
}

void test("CAI-8300: a later missing report updates a subscribed page", async (context) => {
  const state = await clicked(context, sentLine, ["claude"]);
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  const page = state.sidecar.operator();
  await state.sidecar.call({ type: "machine.update.subscribe" }, page);
  state.reading.agentCliPresence = { claude: "missing" };
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateLine({}, page.frames.at(-1)!.runs![0]! as never), "Updated. Claude is missing");
  assert.equal(page.frames.length, 2);
});

void test("CAI-8300: an unreported program has no finding", async (context) => {
  const state = await clicked(context, sentLine, ["claude", "codex"]);
  state.reading.agentCliPresence = { claude: "missing", codex: "present" };
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated. Claude is missing");
  state.reading.agentCliPresence = { codex: "present" };
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated");
});

void test("CAI-8300: unreported Gemini and Muse are not missing", async (context) => {
  const state = await clicked(context, sentLine, ["claude", "gemini", "muse"]);
  state.reading.agentCliPresence = { claude: "present" };
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated");
});

void test("CAI-8300: a missing program when the machine goes offline", async (context) => {
  const state = await clicked(context, sentLine, ["claude"]);
  state.reading.agentCliPresence = { claude: "missing" };
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated. Claude is missing");
  state.reading.status = "feed-unavailable";
  delete state.reading.agentCliPresence;
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated");
});

void test("CAI-8288: restarting while checking keeps the wait", async (context) => {
  const state = await clicked(context);
  state.reading.rosterComplete = false;
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  state.sidecar.stop();
  const next = state.start();
  next.updates.resume();
  assert.equal(machineUpdateOutcome((await next.state())! as never), "checking");
});

void test("CAI-8288: a late agent list names the wait and then clears it", async (context) => {
  const state = await clicked(context);
  state.reading.rosterComplete = false;
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  await state.sidecar.tick();
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Waiting for agent list");
  const record = state.sidecar.asks.openDatabase()!.prepare("SELECT record FROM update_runs WHERE node_id = ?").get(NODE);
  assert.equal((JSON.parse(String(record?.record)) as { check?: unknown }).check, undefined);
  state.reading.rosterComplete = true;
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated");
});

void test("CAI-8288: an arriving list updates a subscribed page", async (context) => {
  const state = await clicked(context);
  state.reading.rosterComplete = false;
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  const page = state.sidecar.operator();
  await state.sidecar.call({ type: "machine.update.subscribe" }, page);
  assert.equal(machineUpdateOutcome(page.frames.at(-1)!.runs![0]! as never), "checking");
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(page.frames.length, 1, "an unchanged status sends no list");
  state.reading.rosterComplete = true;
  state.sidecar.updates.statusChanged(NODE);
  assert.equal(machineUpdateOutcome(page.frames.at(-1)!.runs![0]! as never), "updated");
});

void test("CAI-8288: a missing build names the wait and recovers", async (context) => {
  const state = await clicked(context);
  delete state.reading.build;
  state.ends(0);
  await state.sidecar.tick();
  await state.sidecar.tick();
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Waiting for build");
  state.sidecar.updates.reported(NODE, "new");
  assert.equal(machineUpdateLine({}, (await state.sidecar.state())! as never), "Updated");
});

void test("CAI-8288: an old page can request a check without changing the run", async (context) => {
  const state = await clicked(context);
  state.ends(0);
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "new");
  state.sidecar.asks.openDatabase()!.exec(`UPDATE update_runs SET record = json_set(record, '$.check', json('{"state":"failed","fault":"outside","code":"limit","reason":"limit"}'))`);
  const reply = await state.sidecar.call({ type: "machine.update.check", nodeId: NODE, runId: state.runId });
  assert.equal(machineUpdateOutcome(reply.result!.run! as never), "updated");
});

void test("CAI-8288: a stopped update on the old build stays failed", async (context) => {
  const state = await clicked(context);
  state.answer("terminal.run.read", refused("not-found"));
  state.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] }));
  await state.sidecar.tick();
  state.sidecar.updates.reported(NODE, "old");
  assert.equal(state.sidecar.updates.lastUpdateFailed(NODE), true);
  assert.equal(state.sidecar.updates.updateBlocked(NODE), undefined);
});

void test("a run finishing after a host update stays updated on its wanted build", async (context) => {
  const state = await clicked(context);
  state.sidecar.stop();
  state.host.build = "newer";
  const next = state.start();
  next.updates.resume();
  next.updates.reported(NODE, "new");
  assert.equal((await next.state())!.state, "running");
  state.ends(0);
  await next.tick();
  assert.deepEqual([machineUpdateOutcome((await next.state())! as never), state.count("terminal.close")], ["updated", 1]);
});
