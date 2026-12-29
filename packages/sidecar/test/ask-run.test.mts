import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { serverMessageSchema, } from "@cairn/contract";
import { LANE_MESSAGE_TYPES } from "@cairn/contract/fleet";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { TerminalProtection, TerminalRecord } from "../src/terminal-record.ts";
import { createTerminalOperator } from "../src/terminal-operator.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { createAskRuns } from "../src/ask-run.ts";

const NODE = "member-a";
const pane = { workspaceId: "w1", paneId: "p1", terminalId: "t1" };
const command = { nodeId: NODE, folder: "/work/repo", text: "git push origin SECRET-COMMAND" };
type Reply = Record<string, unknown>;
type Frame = Reply & { result?: Reply & { run?: Reply; ask?: Reply }; message?: string };
type Sent = Readonly<{ action: string; payload: Record<string, unknown> }>;

const ok = (result: object) => ({ outcome: "ok", cause: "reply", result });
const lost = { outcome: "unknown", cause: "deadline" };
const refused = (code: string) => ({ outcome: "refused", cause: "reply", reason: { code } });
const sentLine = ok({ sent: true });
const quiet = ok({ ended: false });
const started = ok({ ended: false, startSeen: true });
const exitedWith = (exitCode: number) => ok({ ended: true, exitCode, output: "SECRET-OUTPUT" });
const closedOk = ok({ alreadyGone: false });
const gone = ok({ terminals: [], panes: [{ paneId: "p1", state: "gone" }] });
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** One machine, one terminal record and one ask database, which outlive every restarted sidecar. */
function world(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ask-run-"));
  const cleanups: (() => void)[] = [];
  context.after(() => {
    for (const cleanup of cleanups.toReversed()) cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const sent: Sent[] = [];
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
  const clock = { now: 0 };

  function start() {
    const record = new TerminalRecord({ path: join(root, "terminals.sqlite"), diagnostics: () => undefined, nowMs: () => clock.now });
    const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
    const feed = { subscribe: () => () => undefined, getRoster: () => [], locateSession: () => undefined, locateOccurrence: () => undefined } as never;
    const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000, nowMs: () => clock.now,
      holdsLiveOperator: (ownerId) => ownerId === "operator" && signedIn.value, diagnostics: () => undefined, timer: () => () => undefined });
    authority.usePaneWriteCheck((nodeId, paneId, ownerId, action) => protection.writeAllowed(nodeId, paneId, ownerId, action));
    const leg = {};
    const connect = () => {
      authority.controlAdmitted(NODE, leg);
      authority.fenceAcknowledged(NODE, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE).fence, legId: "leg", daemonGeneration: 1 });
    };
    connect();
    const terminal = createTerminalOperator({ record, protection, authority, openDeadlineMs: 50, inputDeadlineMs: () => 20,
      fenceTimer: () => () => undefined, nowMs: () => clock.now, monotonicNow: () => clock.now,
      resolveFolder: (_node, path) => path === "/broken" ? Promise.reject(new Error("resolver broke")) : Promise.resolve({ absolutePath: path }) });
    const asks = operatorAskDisposition(join(root, "asks.sqlite"), "https://127.0.0.1", true, undefined, undefined, () => true);
    const timers = new Map<() => void, number>();
    const runs = createAskRuns({ database: asks.openDatabase, outputs: asks.openOutputs, record, protection, authority, terminal, deadlineMs: 50,
      monotonicNow: () => clock.now, diagnostics: (message) => logs.push(message),
      timer: (expire, delayMs) => {
        const fire = () => { timers.delete(fire); expire(); };
        timers.set(fire, delayMs);
        return () => timers.delete(fire);
      } });
    protection.useRunHolds(runs);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      runs.close();
      asks.close();
      record.close();
    };
    cleanups.push(stop);

    const call = async (handler: unknown, message: object, caller: object) => {
      const frames: Frame[] = [];
      await (handler as { handle(message: unknown, context: unknown, at: number): unknown }).handle({ requestId: "r", ...message },
        { nodeIdDefault: "host", version: 99, ownerId: "operator", ...caller,
          send: (frame: unknown) => { frames.push(serverMessageSchema.parse(frame)); } }, 0);
      return frames.at(-1) ?? assert.fail("no reply");
    };
    const operatorCaller = { get operatorAccess() { return signedIn.value ? TEST_OPERATOR_ACCESS : undefined; }, socketOpen: () => signedIn.value };
    const lane = { laneNodeId: NODE, laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true };
    const ask = (operation: object, caller: object = operatorCaller) => call(asks, { type: "operator.ask.request", operation }, caller);
    const post = async (extra: object = { command }) => {
      const id = randomUUID();
      const reply = await ask({ action: "post", id, crew: "build", title: "Push?", body: "Run it.", options: [], ...extra }, lane);
      return { id, updatedAt: String(reply.result!.ask!.updatedAt) };
    };
    const run = (posted: { id: string; updatedAt: string }, runId: string, caller: object = operatorCaller, endedRunId?: string) =>
      call(runs.dispositions["operator.ask.run"], { type: "operator.ask.run", askId: posted.id, runId, updatedAt: posted.updatedAt,
        ...(endedRunId === undefined ? {} : { endedRunId }) }, caller);
    const state = async (id: string, caller: object = lane) => (await ask({ action: "get", id }, caller)).result!.ask!.run as Reply | undefined;
    const type = async (recordId: string) => call(terminal.dispositions["terminal.keys"], { type: "terminal.keys", id: recordId, data: "ls" }, operatorCaller);
    const output = (askId: string, caller: object = operatorCaller) =>
      call(runs.dispositions["operator.ask.output"], { type: "operator.ask.output", askId }, caller);
    /** Fires every armed timer once and lets the work it starts finish. */
    const tick = async () => {
      for (const fire of [...timers.keys()]) fire();
      await settle();
    };
    const delays = () => [...timers.values()];
    const away = () => authority.legGone(NODE, leg);
    const open = async (recordId: string) =>
      call(terminal.dispositions["terminal.open"], { type: "terminal.open", id: recordId, nodeId: NODE, workingDirectory: "/work/repo" }, operatorCaller);
    const close = async (recordId: string) => call(terminal.dispositions["terminal.close"], { type: "terminal.close", id: recordId }, operatorCaller);
    return { record, protection, authority, asks, runs, ask, post, run, state, type, close, output, tick, delays, away, connect, stop, operatorCaller, open };
  }

  const signedIn = { value: true };
  const actions = () => sent.map(({ action }) => action);
  const count = (action: string) => actions().filter((name) => name === action).length;
  const filesHolding = (text: string) => readdirSync(root).filter((name) => readFileSync(join(root, name)).includes(text));
  const mode = (name: string) => statSync(join(root, name)).mode & 0o777;
  const breakOutput = () => writeFileSync(join(root, "asks.sqlite.output"), "not a database ".repeat(100));
  const breakDatabase = () => writeFileSync(join(root, "asks.sqlite"), "not a database ".repeat(100));
  const repairDatabase = () => rmSync(join(root, "asks.sqlite"));
  return { start, sent, actions, count, answer, clock, logs, signedIn, filesHolding, mode, breakOutput, breakDatabase, repairDatabase };
}

/** A clicked run whose terminal opened and whose line was answered by `line`. */
async function clicked(context: TestContext, line: Reply | Promise<Reply> = sentLine) {
  const state = world(context);
  const sidecar = state.start();
  state.answer("terminal.open", ok(pane));
  state.answer("terminal.run", line);
  const posted = await sidecar.post();
  const runId = randomUUID();
  await sidecar.run(posted, runId);
  await settle();
  const recordId = () => sidecar.record.rows()?.[0]?.id ?? "no terminal";
  return { ...state, sidecar, posted, runId, recordId };
}

void test("CAI-6526: a clicked command is typed once, its exit code is stored and its terminal closed", async (context) => {
  const state = await clicked(context);
  const { sidecar, posted, runId } = state;
  assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "running" });
  const typed = state.sent.find((entry) => entry.action === "terminal.run")!.payload;
  assert.deepEqual([typed.folder, typed.command, typed.paneId, typed.expectedTerminalId], [command.folder, command.text, "p1", "t1"]);
  assert.match(String(typed.nonce), /^[A-Za-z0-9]{32}$/u);
  state.answer("terminal.run.read", quiet, exitedWith(3));
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  await sidecar.tick();
  await sidecar.tick();
  assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "exited", exitCode: 3 });
  assert.deepEqual(state.actions(), ["terminal.open", "terminal.run", "terminal.run.read", "terminal.run.read", "terminal.close", "terminal.list"]);
  assert.deepEqual([sidecar.record.rows(), sidecar.delays()], [[], []]);
  const ask = (await sidecar.ask({ action: "get", id: posted.id })).result!.ask!;
  assert.deepEqual([ask.status, ask.updatedAt], ["open", posted.updatedAt], "a run changes nothing on the ask");
  const stored = JSON.stringify(sidecar.asks.openDatabase()!.prepare("SELECT * FROM ask_runs").all());
  assert.doesNotMatch(stored, /SECRET/u);
  assert.doesNotMatch(state.logs.join("\n"), /SECRET/u);
  assert.match(state.logs.at(-1)!, new RegExp(`${posted.id}.*${NODE}.*exited.*3`, "u"));
});

void test("CAI-6526: only a live operator runs a command, and only an open unchanged ask that holds one", async (context) => {
  const state = world(context);
  const sidecar = state.start();
  const posted = await sidecar.post();
  assert.equal(LANE_MESSAGE_TYPES.has("operator.ask.run"), false);
  const callers: [string, object][] = [
    ["a lane", { laneNodeId: NODE, operatorAccess: TEST_OPERATOR_ACCESS }],
    ["automation", { inputOrigin: "automation", operatorAccess: TEST_OPERATOR_ACCESS }],
    ["the setup host", { setupHostCurrent: () => true, operatorAccess: TEST_OPERATOR_ACCESS }],
    ["an ended sign-in", { accessRequired: true, operatorAccess: { email: "operator@example.invalid", assertion: "old", expiresAt: 0 } }],
  ];
  for (const [name, caller] of callers) assert.equal((await sidecar.run(posted, randomUUID(), caller)).message, "Operator sign-in required", name);
  const plain = await sidecar.post({});
  const changed = await sidecar.post();
  await sidecar.ask({ action: "update", id: changed.id, body: "Run it now." }, { laneNodeId: NODE, laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true });
  const answered = await sidecar.post();
  const answer = await sidecar.ask({ action: "answer", id: answered.id, updatedAt: answered.updatedAt, answer: "Yes" });
  const withdrawn = await sidecar.post();
  await sidecar.ask({ action: "withdraw", id: withdrawn.id }, { laneNodeId: NODE, laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true });
  assert.ok(answer.result);
  const refusals: [string, { id: string; updatedAt: string }, string][] = [
    ["no command", plain, "Ask has no command"],
    ["changed", changed, "Ask changed. Review it again."],
    ["answered", answered, "Ask is closed"],
    ["withdrawn", withdrawn, "Ask is closed"],
    ["unknown", { ...posted, id: randomUUID() }, "Ask not found"],
  ];
  for (const [name, target, message] of refusals) assert.equal((await sidecar.run(target, randomUUID())).message, message, name);
  await settle();
  assert.deepEqual(state.actions(), []);
});

void test("CAI-6526: a line proven unsent ends the run as not started and closes its terminal", async (context) => {
  const fish = ok({ sent: false, shell: "fish" });
  const cases: [name: string, line: Reply, note: string, signOut?: boolean][] = [
    ["a shell without a line", fish, "No command line for fish"],
    ["busy", refused("busy"), "The shell was busy"],
    ["an old Cairn", { outcome: "unsupported", cause: "reply", reason: {}, message: "Update Cairn on member-a" }, "Update Cairn on member-a"],
    ["an old Cairn, signed out", { outcome: "unsupported", cause: "reply", reason: {}, message: "Update Cairn on member-a" }, "Update Cairn on member-a", true],
    ["a shell without a line, signed out", fish, "No command line for fish", true],
    ["busy, signed out", refused("busy"), "The shell was busy", true],
    ["not sent because the sign-in ended", { outcome: "refused", cause: "operator-session-required", reason: "operator-session-required" }, "Page closed or signed out", true],
    ["not sent for another reason", { outcome: "refused", cause: "not-connected", reason: "not-connected" }, "Machine unavailable"],
    ["not sent for another reason, signed out", { outcome: "refused", cause: "not-connected", reason: "not-connected" }, "Machine unavailable", true],
  ];
  for (const [name, line, note, signOut] of cases) {
    const answered = Promise.withResolvers<Reply>();
    const state = await clicked(context, answered.promise);
    const { sidecar, posted, runId } = state;
    state.signedIn.value = signOut !== true;
    answered.resolve(line);
    await settle();
    state.signedIn.value = true;
    const { terminalId, ...seen } = (await sidecar.state(posted.id, sidecar.operatorCaller))!;
    assert.deepEqual([seen, typeof terminalId], [{ id: runId, state: "not-started", note }, "string"], name);
    assert.equal(state.count("terminal.close"), 1, name);
    assert.equal((await sidecar.state(posted.id))!.note, undefined, "a lane gets the state only");
  }
});

void test("CAI-6597: a run refused while its shell starts is called closed only when its terminal is gone", async (context) => {
  const stillOpen = "Still open: close this terminal in Herdr";
  const moved = ok({ terminals: [], panes: [{ paneId: "p1", state: "gone", movedTo: { paneId: "p9", workspaceId: "w9" } }] });
  const cases: [name: string, lists: Reply[], closing: Reply, note: string][] = [
    ["gone", [gone], closedOk, "Terminal closed"],
    ["moved to another workspace", [moved], refused("not-found"), stillOpen],
    ["moved, and its close is not answered", [moved], lost, stillOpen],
    ["gone, but the list failed", [lost], ok({ alreadyGone: true }), "Terminal closed"],
  ];
  for (const [name, lists, closing, note] of cases) {
    const answered = Promise.withResolvers<Reply>();
    const state = await clicked(context, answered.promise);
    const { sidecar, posted, runId } = state;
    state.answer("terminal.list", ...lists);
    state.answer("terminal.close", closing);
    answered.resolve(refused("not-found"));
    await settle();
    assert.deepEqual(await sidecar.state(posted.id, sidecar.operatorCaller),
      { id: runId, state: "not-started", note, terminalId: sidecar.asks.openDatabase()!.prepare("SELECT terminal_id AS id FROM ask_runs").get()!.id }, name);
  }
});

void test("CAI-6597: a refused line is saved as not started before anything waits", async (context) => {
  const answered = Promise.withResolvers<Reply>();
  const state = await clicked(context, answered.promise);
  const unanswered = new Promise<Reply>(() => undefined);
  state.answer("terminal.list", unanswered);
  state.answer("terminal.close", unanswered);
  answered.resolve(refused("not-found"));
  await settle();
  state.sidecar.stop();
  const sidecar = state.start();
  sidecar.runs.resume();
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state(state.posted.id))!.state, state.count("terminal.run.read"), state.count("terminal.run")], ["not-started", 0, 1]);
});

void test("CAI-6597: a run names its terminal record to an operator only", async (context) => {
  const state = await clicked(context);
  const { sidecar, posted, runId, recordId } = state;
  assert.deepEqual(await sidecar.state(posted.id, sidecar.operatorCaller), { id: runId, state: "running", terminalId: recordId() });
  assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "running" });
});

void test("CAI-6526: a line that may have been typed is watched, never typed again, and typing stays refused", async (context) => {
  const state = await clicked(context, lost);
  const { sidecar, posted, runId, recordId } = state;
  assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "sending" });
  state.answer("terminal.run.read", quiet);
  await sidecar.tick();
  assert.equal((await sidecar.type(recordId())).message, "Terminal input not sent");
  assert.equal(state.count("pane.input"), 0);
  state.answer("terminal.run.read", exitedWith(0));
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state(posted.id))!.state, state.count("terminal.run")], ["exited", 1]);
});

void test("CAI-7072: a run whose reply was lost is running once its start marker is seen, and stays running when the marker scrolls away", async (context) => {
  for (const restarted of [false, true]) {
    const state = await clicked(context, lost);
    const { posted, runId, recordId } = state;
    let { sidecar } = state;
    if (restarted) {
      sidecar.stop();
      sidecar = state.start();
      sidecar.runs.resume();
    }
    const terminal = restarted ? sidecar.record.rows()![0]!.id : recordId();
    state.answer("terminal.run.read", quiet, started, quiet);
    await sidecar.tick();
    assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "sending" }, "no marker proves nothing");
    assert.equal((await sidecar.type(terminal)).message, "Terminal input not sent");
    await sidecar.tick();
    assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "running" });
    await sidecar.tick();
    assert.deepEqual(await sidecar.state(posted.id), { id: runId, state: "running" });
    state.answer("pane.input", ok({ accepted: true }));
    assert.equal((await sidecar.type(terminal)).type, "terminal.keys.accepted", "a question in the terminal can be answered");
    state.answer("terminal.run.read", exitedWith(0));
    state.answer("terminal.close", closedOk);
    state.answer("terminal.list", gone);
    await sidecar.tick();
    assert.deepEqual([(await sidecar.state(posted.id))!.state, state.count("terminal.run")], ["exited", 1]);
  }
});

void test("CAI-7072: the operator can close the terminal of a run whose reply was lost", async (context) => {
  const state = await clicked(context, lost);
  const { sidecar, posted, recordId } = state;
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  assert.equal((await sidecar.close(recordId())).type, "terminal.closed");
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state(posted.id))!.state, sidecar.delays()], ["ended", []]);
});

void test("CAI-7072: a terminal closed while a read is out never shows as running", async (context) => {
  const state = await clicked(context, lost);
  const { sidecar, posted, recordId } = state;
  const read = Promise.withResolvers<Reply>();
  state.answer("terminal.run.read", read.promise);
  await sidecar.tick();
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  assert.equal((await sidecar.close(recordId())).type, "terminal.closed");
  read.resolve(started);
  await settle();
  assert.equal((await sidecar.state(posted.id))!.state, "sending");
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state(posted.id))!.state, sidecar.delays()], ["ended", []]);
  assert.doesNotMatch(state.logs.join("\n"), /is running/u);
});

void test("CAI-6526: nothing types into a run's terminal before its line is out", async (context) => {
  const line = Promise.withResolvers<Reply>();
  const state = await clicked(context, line.promise);
  const { sidecar, recordId } = state;
  assert.equal((await sidecar.type(recordId())).message, "Terminal input not sent");
  assert.equal(sidecar.protection.writeAllowed(NODE, "p1", "operator", "pane.resize"), false);
  assert.equal(state.count("pane.input"), 0);
  line.resolve(sentLine);
  await settle();
  state.answer("pane.input", ok({ accepted: true }));
  assert.equal((await sidecar.type(recordId())).type, "terminal.keys.accepted", "a running command takes input");
});

void test("CAI-6526: the run closes its terminal after the page and the sign-in are gone, and does nothing else", async (context) => {
  const state = await clicked(context);
  const { sidecar, posted } = state;
  state.signedIn.value = false;
  for (const action of ["pane.input", "terminal.run", "terminal.close"] as const) {
    assert.equal(sidecar.protection.writeAllowed(NODE, "p1", "ask-run", action), false, `${action} while the command runs`);
  }
  state.answer("terminal.run.read", exitedWith(0));
  state.answer("terminal.close", lost);
  await sidecar.tick();
  assert.equal(sidecar.protection.writeAllowed(NODE, "p1", "ask-run", "terminal.close"), true);
  for (const action of ["pane.input", "terminal.run"] as const) {
    assert.equal(sidecar.protection.writeAllowed(NODE, "p1", "ask-run", action), false, `${action} after the exit`);
  }
  assert.deepEqual(sidecar.delays(), [5_000], "a failed close is tried again on the slow tick");
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  await sidecar.tick();
  assert.deepEqual([sidecar.record.rows(), sidecar.delays(), (await sidecar.state(posted.id))!.state], [[], [], "exited"]);
});

void test("CAI-6526: a restart never types again, whatever the state it finds", async (context) => {
  for (const [name, line, found, after] of [
    ["sending", lost, "sending", "exited"],
    ["running", sentLine, "running", "exited"],
  ] as const) {
    const state = await clicked(context, line);
    state.sidecar.stop();
    state.signedIn.value = false;
    const sidecar = state.start();
    sidecar.runs.resume();
    assert.equal((await sidecar.state(state.posted.id))!.state, found, name);
    state.answer("terminal.run.read", exitedWith(0));
    state.answer("terminal.close", closedOk);
    state.answer("terminal.list", gone);
    await sidecar.tick();
    assert.deepEqual([(await sidecar.state(state.posted.id))!.state, state.count("terminal.run"), state.count("terminal.open")], [after, 1, 1], name);
  }
});

void test("CAI-6526: a terminal that opens after its run was given up is closed and never typed into", async (context) => {
  for (const restart of [false, true]) {
    const state = world(context);
    let sidecar = state.start();
    const open = Promise.withResolvers<Reply>();
    state.answer("terminal.open", restart ? open.promise : lost);
    state.answer("terminal.list", ok({ terminals: [], panes: [] }));
    const posted = await sidecar.post();
    await sidecar.run(posted, randomUUID());
    await settle();
    if (restart) {
      assert.equal((await sidecar.state(posted.id))!.state, "opening");
      sidecar.stop();
      sidecar = state.start();
      sidecar.runs.resume();
      await sidecar.tick();
    }
    assert.equal((await sidecar.state(posted.id))!.state, "not-started", `restart ${String(restart)}`);
    const recordId = sidecar.record.rows()![0]!.id;
    state.answer("terminal.list", ok({ terminals: [{ id: recordId, ...pane }], panes: [] }), gone);
    state.answer("terminal.close", closedOk);
    await sidecar.tick();
    await sidecar.tick();
    assert.deepEqual([sidecar.record.rows(), state.count("terminal.close"), state.count("terminal.run")], [[], 1, 0], `restart ${String(restart)}`);
  }
});

void test("CAI-7451: a run asks for a shell of its own, and types nothing when that shell did not start", async (context) => {
  for (const [name, opened, note] of [["refused", refused("daemon-refused"), "The shell did not start"], ["unknown", lost, "Terminal open not confirmed"]] as const) {
    const state = world(context);
    const sidecar = state.start();
    const open = Promise.withResolvers<Reply>();
    state.answer("terminal.open", open.promise);
    const posted = await sidecar.post();
    await sidecar.run(posted, randomUUID());
    const { payload } = state.sent.find(({ action }) => action === "terminal.open")!;
    assert.equal(payload.forCommand, true, name);
    // Herdr still lists the workspace, with the person's own shell in it.
    state.answer("terminal.list", ok({ terminals: [{ id: payload.id, ...pane }], panes: [] }), gone);
    state.answer("terminal.close", closedOk);
    open.resolve(opened);
    await settle();
    await sidecar.tick();
    const { state: ended, note: said } = (await sidecar.state(posted.id, sidecar.operatorCaller))!;
    assert.deepEqual([ended, said, state.count("terminal.run"), state.count("terminal.close"), sidecar.record.rows()], ["not-started", note, 0, 1, []], name);
  }
  const state = world(context);
  const sidecar = state.start();
  await sidecar.open(randomUUID());
  assert.equal("forCommand" in state.sent[0]!.payload, false, "the operator's own terminal");
});

void test("CAI-6526: a run that never started leaves typing to the operator", async (context) => {
  const state = await clicked(context, refused("busy"));
  state.answer("pane.input", ok({ accepted: true }));
  assert.equal((await state.sidecar.type(state.recordId())).type, "terminal.keys.accepted");
});

void test("CAI-6526: a machine that is away keeps the run, and a terminal that is gone ends it", async (context) => {
  const state = await clicked(context);
  const { sidecar, posted } = state;
  sidecar.away();
  await sidecar.tick();
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state(posted.id))!.state, state.count("terminal.run.read"), sidecar.delays()], ["running", 0, [1_000]]);
  sidecar.connect();
  state.answer("terminal.run.read", lost, refused("busy"));
  await sidecar.tick();
  await sidecar.tick();
  assert.equal((await sidecar.state(posted.id))!.state, "running");
  state.clock.now = 60_000;
  await sidecar.tick();
  assert.deepEqual(sidecar.delays(), [5_000], "slower after the first minute");
  state.answer("terminal.run.read", refused("not-found"));
  state.answer("terminal.list", lost);
  await sidecar.tick();
  assert.equal((await sidecar.state(posted.id))!.state, "running", "a failed list proves nothing");
  state.answer("terminal.run.read", refused("not-found"));
  state.answer("terminal.list", gone);
  await sidecar.tick();
  assert.deepEqual([(await sidecar.state(posted.id))!.state, sidecar.delays(), state.count("terminal.close")], ["ended", [], 0]);

  const own = await clicked(context);
  own.answer("terminal.close", closedOk);
  own.answer("terminal.list", gone);
  await own.sidecar.close(own.recordId());
  await own.sidecar.tick();
  assert.deepEqual([(await own.sidecar.state(own.posted.id))!.state, own.sidecar.delays(), own.count("terminal.run.read")], ["ended", [], 0], "the operator closed it");
});

void test("CAI-6526: a replaced pane and a refused close say to close the terminal in Herdr", async (context) => {
  const replaced = await clicked(context);
  replaced.answer("terminal.run.read", refused("not-found"));
  replaced.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "replaced" }] }));
  await replaced.sidecar.tick();
  const stuck = await clicked(context);
  stuck.answer("terminal.run.read", exitedWith(0));
  stuck.answer("terminal.close", refused("not-found"));
  stuck.answer("terminal.list", ok({ terminals: [], panes: [{ paneId: "p1", state: "replaced" }] }));
  await stuck.sidecar.tick();
  const note = "Still open: close this terminal in Herdr";
  for (const [name, state, expected] of [["replaced", replaced, "ended"], ["refused close", stuck, "exited"]] as const) {
    const run = (await state.sidecar.state(state.posted.id, state.sidecar.operatorCaller))!;
    assert.deepEqual([run.state, run.note, state.sidecar.delays()], [expected, note, []], name);
  }
});

void test("CAI-6526: an answer or a withdrawal during a run leaves it to end and close", async (context) => {
  const lane = { laneNodeId: NODE, laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true };
  for (const [name, stage] of [["answer", "opening"], ["answer", "sending"], ["withdraw", "opening"], ["withdraw", "sending"]] as const) {
    const open = Promise.withResolvers<Reply>();
    const line = Promise.withResolvers<Reply>();
    const state = world(context);
    const sidecar = state.start();
    state.answer("terminal.open", open.promise);
    state.answer("terminal.run", line.promise);
    const posted = await sidecar.post();
    await sidecar.run(posted, randomUUID());
    await settle();
    if (stage === "sending") {
      open.resolve(ok(pane));
      await settle();
    }
    const reply = name === "answer"
      ? await sidecar.ask({ action: "answer", id: posted.id, updatedAt: posted.updatedAt, answer: "Yes" })
      : await sidecar.ask({ action: "withdraw", id: posted.id }, lane);
    assert.equal(reply.result?.ask?.status, name === "answer" ? "answered" : "withdrawn");
    open.resolve(ok(pane));
    line.resolve(sentLine);
    await settle();
    state.answer("terminal.run.read", exitedWith(0));
    state.answer("terminal.close", closedOk);
    state.answer("terminal.list", gone);
    await sidecar.tick();
    assert.deepEqual([(await sidecar.state(posted.id))!.state, state.count("terminal.run"), state.count("terminal.close")], ["exited", 1, 1], `${name} while ${stage}`);
  }
});

void test("CAI-6526: a sign-in that ends while the terminal opens types nothing", async (context) => {
  const state = world(context);
  const sidecar = state.start();
  const open = Promise.withResolvers<Reply>();
  state.answer("terminal.open", open.promise);
  const posted = await sidecar.post();
  await sidecar.run(posted, randomUUID());
  await settle();
  state.signedIn.value = false;
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  open.resolve(ok(pane));
  await settle();
  assert.deepEqual([(await sidecar.state(posted.id))!.state, state.count("terminal.run"), state.count("terminal.close")], ["not-started", 0, 1]);
  state.signedIn.value = true;
  assert.equal((await sidecar.state(posted.id, sidecar.operatorCaller))!.note, "Page closed or signed out");
});

void test("CAI-6526: a launch that fails unexpectedly still ends the run", async (context) => {
  const state = world(context);
  const sidecar = state.start();
  const posted = await sidecar.post({ command: { ...command, folder: "/broken" } });
  await sidecar.run(posted, randomUUID());
  await settle();
  assert.equal((await sidecar.state(posted.id))!.state, "not-started");
  assert.equal(state.count("terminal.run"), 0);
  assert.deepEqual(sidecar.delays(), []);
});

/** Ends the run of a clicked state with exit code 0 and closes its terminal. */
async function finishRun(state: Awaited<ReturnType<typeof clicked>>) {
  state.answer("terminal.run.read", exitedWith(0));
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  await state.sidecar.tick();
}

const otherMember = { laneNodeId: "other", laneAskOwner: "other-owner", revoked: { aborted: false }, laneCredentialCurrent: () => true };
const endedSignIn = { accessRequired: true, operatorAccess: { email: "operator@example.invalid", assertion: "old", expiresAt: 0 } };

/** A run whose command has exited with SECRET-OUTPUT. */
async function exited(context: TestContext, before: (state: Awaited<ReturnType<typeof clicked>>) => Promise<unknown> = () => Promise.resolve()) {
  const state = await clicked(context);
  await before(state);
  await finishRun(state);
  return state;
}

void test("CAI-6546: the output of a run goes to a live operator only, in a reply of its own", async (context) => {
  const state = await exited(context);
  const { sidecar, posted, runId } = state;
  assert.deepEqual((await sidecar.output(posted.id)).result, { kind: "output", askId: posted.id, runId, exitCode: 0, output: "SECRET-OUTPUT" });
  assert.equal(LANE_MESSAGE_TYPES.has("operator.ask.output"), false);
  const lane = { ...otherMember, laneNodeId: NODE, laneAskOwner: "owner" };
  for (const [name, caller] of [["the posting machine", lane], ["another member", otherMember], ["an ended sign-in", endedSignIn]] as const) {
    const replies = [await sidecar.output(posted.id, caller), await sidecar.ask({ action: "get", id: posted.id }, caller),
      await sidecar.run(posted, runId, caller)];
    assert.equal(replies[0]!.message, "Operator sign-in required", name);
    assert.doesNotMatch(JSON.stringify(replies), /SECRET-OUTPUT/u, name);
  }
  assert.doesNotMatch(JSON.stringify(await sidecar.ask({ action: "get", id: posted.id })), /SECRET-OUTPUT/u, "the operator's detail");
  // The tracked-work backup copies the whole ask database.
  assert.equal(state.filesHolding("SECRET-OUTPUT").join(), "asks.sqlite.output");
  if (process.platform !== "win32") assert.equal(state.mode("asks.sqlite.output"), 0o600);
  assert.equal((await sidecar.output(randomUUID())).message, "Output not kept");
});

void test("CAI-6546: a broken output file stops nothing but the output", async (context) => {
  const state = world(context);
  state.breakOutput();
  const sidecar = state.start();
  sidecar.runs.resume();
  state.answer("terminal.open", ok(pane));
  state.answer("terminal.run", sentLine);
  const posted = await sidecar.post();
  await sidecar.run(posted, randomUUID());
  await settle();
  state.answer("terminal.run.read", exitedWith(0));
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  await sidecar.tick();
  const run = (await sidecar.state(posted.id))!;
  assert.deepEqual([run.state, run.exitCode, state.count("terminal.close"), sidecar.record.rows(), sidecar.delays()], ["exited", 0, 1, [], []]);
  // The router turns what a handler throws into an `internal` error.
  await assert.rejects(sidecar.output(posted.id), /not a database/u);
  const answer = await sidecar.ask({ action: "answer", id: posted.id, updatedAt: posted.updatedAt, answer: "Yes" });
  assert.equal(answer.result?.ask?.status, "answered");
});

void test("CAI-6546: output is kept only while its ask is open", async (context) => {
  const lane = { ...otherMember, laneNodeId: NODE, laneAskOwner: "owner" };
  const settlers: [string, (state: Awaited<ReturnType<typeof clicked>>) => Promise<unknown>][] = [
    ["answered", ({ sidecar, posted }) => sidecar.ask({ action: "answer", id: posted.id, updatedAt: posted.updatedAt, answer: "Yes" })],
    ["withdrawn", ({ sidecar, posted }) => sidecar.ask({ action: "withdraw", id: posted.id }, lane)],
  ];
  for (const [name, settleAsk] of settlers) {
    const kept = await exited(context);
    await settleAsk(kept);
    assert.equal((await kept.sidecar.output(kept.posted.id)).message, "Output not kept", `${name}: removed`);
    assert.deepEqual(kept.filesHolding("SECRET-OUTPUT"), [], `${name}: removed from the file`);

    const late = await exited(context, settleAsk);
    assert.deepEqual(late.filesHolding("SECRET-OUTPUT"), [], `${name}: not stored`);
    assert.equal((await late.sidecar.state(late.posted.id))!.state, "exited", name);
  }
});

void test("CAI-6597: a restart keeps the output of an ask that is still open", async (context) => {
  const state = await exited(context);
  state.sidecar.stop();
  const sidecar = state.start();
  sidecar.runs.resume();
  assert.equal((await sidecar.output(state.posted.id)).result?.output, "SECRET-OUTPUT");
});

void test("CAI-6546: a start removes output that a crash left behind a settled ask", async (context) => {
  const state = await exited(context);
  const { posted } = state;
  // As a stop between the two files leaves it: the ask is settled, its output is not yet removed.
  state.sidecar.asks.openDatabase()!.prepare("UPDATE asks SET record = json_set(record, '$.status', 'answered') WHERE id = ?").run(posted.id);
  assert.equal((await state.sidecar.output(posted.id)).message, "Output not kept", "never served");
  state.sidecar.stop();
  state.start().runs.resume();
  assert.deepEqual(state.filesHolding("SECRET-OUTPUT"), []);
});

void test("CAI-6526: a command runs again only for a click that names the run it saw end", async (context) => {
  const state = await clicked(context);
  const { sidecar, posted, runId } = state;
  const joined = randomUUID();
  assert.equal((await sidecar.run(posted, joined)).result!.run!.id, runId, "another click while it runs");
  assert.equal((await sidecar.run(posted, runId)).result!.run!.id, runId, "the same click again");
  await finishRun(state);
  for (const [name, click] of [["a second page's late click", randomUUID()], ["a late retry of a joined click", joined], ["the same click after the end", runId]] as const) {
    const { terminalId, ...seen } = (await sidecar.run(posted, click)).result!.run!;
    assert.deepEqual([seen, typeof terminalId], [{ id: runId, state: "exited", exitCode: 0 }, "string"], name);
  }
  assert.equal(state.count("terminal.open"), 1);
  state.answer("terminal.open", ok({ ...pane, paneId: "p2", terminalId: "t2" }));
  state.answer("terminal.run", sentLine);
  const next = randomUUID();
  assert.equal((await sidecar.run(posted, next, sidecar.operatorCaller, runId)).result!.run!.state, "opening");
  await settle();
  assert.deepEqual([state.count("terminal.open"), (await sidecar.state(posted.id))!.id], [2, next]);
  await finishRun(state);
  assert.equal((await sidecar.run(posted, randomUUID(), sidecar.operatorCaller, runId)).result!.run!.id, next, "a click that saw an older run");
  assert.equal(state.count("terminal.run"), 2);
});

/** Writes to the ask database fail, as with a full disk, until it is turned off again. */
const readOnly = (sidecar: Awaited<ReturnType<typeof clicked>>["sidecar"], on: boolean) =>
  sidecar.asks.openDatabase()!.exec(`PRAGMA query_only = ${on ? "ON" : "OFF"}`);

void test("CAI-6526: a run whose state cannot be saved is tried again and never typed again", async (context) => {
  for (const [name, stuck, typed] of [["before the line", "opening", 0], ["after a refused line", "sending", 1]] as const) {
    const state = world(context);
    const sidecar = state.start();
    const open = Promise.withResolvers<Reply>();
    const line = Promise.withResolvers<Reply>();
    state.answer("terminal.open", open.promise);
    state.answer("terminal.run", line.promise);
    const posted = await sidecar.post();
    await sidecar.run(posted, randomUUID());
    await settle();
    if (typed === 1) {
      open.resolve(ok(pane));
      await settle();
    }
    readOnly(sidecar, true);
    if (typed === 1) line.resolve(refused("busy"));
    else open.resolve(ok(pane));
    await settle();
    await sidecar.tick();
    // Read from the row: reading an ask takes a write transaction, which the read-only database refuses.
    const saved = sidecar.asks.openDatabase()!.prepare("SELECT json_extract(record, '$.state') AS state FROM ask_runs").get();
    assert.equal(saved?.state, stuck, name);
    assert.deepEqual(sidecar.delays(), [5_000], name);
    readOnly(sidecar, false);
    state.answer("terminal.close", closedOk);
    state.answer("terminal.list", gone);
    await sidecar.tick();
    assert.deepEqual([(await sidecar.state(posted.id))!.state, state.count("terminal.run"), state.count("terminal.close")], ["not-started", typed, 1], name);
  }
});

void test("CAI-6526: a start with an ask database that cannot be opened reports it and goes on", (context) => {
  const state = world(context);
  state.breakDatabase();
  const sidecar = state.start();
  assert.doesNotThrow(() => sidecar.runs.resume());
  assert.match(state.logs.join("\n"), /Ask run failed/u);
});

void test("CAI-6526: an ask database that cannot be read leaves an ordinary terminal working, and is reported once", async (context) => {
  const state = world(context);
  state.breakDatabase();
  const sidecar = state.start();
  state.answer("terminal.open", ok(pane));
  await sidecar.open("plain");
  const reports = () => state.logs.filter((line) => line.startsWith("Ask run failed")).length;
  const typed = async () => {
    state.answer("pane.input", ok({ accepted: true }));
    return (await sidecar.type("plain")).type;
  };
  assert.deepEqual([await typed(), await typed(), reports()], ["terminal.keys.accepted", "terminal.keys.accepted", 1]);
  state.repairDatabase();
  assert.deepEqual([await typed(), reports()], ["terminal.keys.accepted", 1]);
  sidecar.asks.openDatabase()!.exec("DROP TABLE ask_runs");
  assert.deepEqual([await typed(), await typed(), reports()], ["terminal.keys.accepted", "terminal.keys.accepted", 2], "a new failure is reported");
  state.answer("terminal.close", closedOk);
  state.answer("terminal.list", gone);
  await sidecar.close("plain");
  assert.deepEqual([state.count("terminal.close"), sidecar.record.rows()], [1, []]);
});
