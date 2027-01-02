import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { CONNECTOR_PROTOCOL_VERSION, machineSubprotocols, parseSidecarFrame, serializeFrame } from "@cairn/contract/fleet";
import { GATEWAY_NO_CUSTOM_IMAGE, MOVE_QUESTION_FILE_NAME, MOVE_RECORD_PATH, movePlanDigest, readHostMove, readMoveAnswer, removeHostMove, removeMoveAnswer, removeMoveQuestion, saveMoveQuestion, saveHostGatewaySteps, saveMoveView, saveMoveYes, writeHostMove, type GatewayStepCall, type GatewayStepRequest } from "@cairn/contract/host-move";
import { readRecordEntries, resolveHostRecordPaths, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { MOVE_PROGRAM_REPORT_PARAMETER, openProgramRun, PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS,
  readProgramRun, readUpdatesHeldSync, removeProgramRun, resolveProgramRunPath, saveProgramRun, saveRoleMoveDecision } from "@cairn/contract/program-run";
import { continueRoleMove, exchangeMoveRecord, localRecordCopy, remoteRecordCopy, resolveRoleMoveLockPath, roleMoveSteps, tryTakeRunLock, type RoleMoveParts } from "@cairn/host-service";
import { followMoveRecords } from "@cairn/connector";
import WebSocket from "ws";
import { machineSecretHash, RevocableMachineRegistry, StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { DurableRevocationStore } from "../src/connector-uplink/revocation-store.ts";
import { createMoveRecordRoute, hostMoveRecovery, moveQuestionPending, startHostMoveRecovery, waitForHostMoveRecovery } from "../src/move-record-route.ts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";
import { startUplink } from "./connector-uplink-harness.mts";
import { waitForUplinkCondition, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const ENTRY: HostRecordEntry = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "open" };
const PLAN = { role: "gateways" as const, from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The model gateways"],
  away: { minutes: 3, measuredAt: ENTRY.at }, copyCheckedAt: ENTRY.at, modelCalls: "stop" as const, agents: [], leftovers: [], notReported: [], wayBack: "Move them back.", waitsForWindowsSignIn: false, madeAt: ENTRY.at };

const credential = (nodeId: string) => ({ nodeId, secret: `test-move-credential-${nodeId}` });

void test("a recovering sidecar refuses a standby credential changed since the registry committed", async (context) => {
  const { environment, record } = await host(context);
  await record([{ ...ENTRY, role: "host", outcome: "started" }]);
  await removeProgramRun("role-move", environment);
  const run = await openProgramRun({ run: "role-move", id: "host-7", steps: ["open", "started"] }, environment);
  await saveProgramRun({ ...run, steps: run.steps.map(step => ({ ...step, state: "finished", at: ENTRY.at })) }, environment);
  const statePath = join(environment.HOME, "registry", "fleet.json");
  const credentialPath = join(environment.HOME, "standby.json");
  const standby = credential("new");
  await writeFile(credentialPath, JSON.stringify(standby), { mode: 0o600 });
  const store = new DurableRevocationStore({ statePath });
  await store.open();
  try {
    await store.commit({ generation: 1, admitted: [standby, credential("third")].map(machine => ({
      nodeId: machine.nodeId, secretHash: machineSecretHash(machine.secret), credentialGeneration: 1,
    })), revokedHashes: [] });
  }
  finally { await store.close(); }
  const config = { daemon: { nodeId: "old" }, sidecar: { helloTimeoutMilliseconds: 2_000,
    fleet: { machines: [{ nodeId: "new", credentialPath }], statePath, uplink: { bindHost: "127.0.0.1", port: 0 } } } };
  const recovered = await startHostMoveRecovery(config, environment, () => undefined, () => Promise.resolve(config));
  assert.ok(recovered);
  context.after(() => recovered.close());
  const ask = (nodeId: string) => exchangeMoveRecord(`ws://127.0.0.1:${String(recovered.address().port)}${MOVE_RECORD_PATH}`,
    machineSubprotocols(credential(nodeId).secret), 1_000_000, new AbortController().signal,
    () => Promise.resolve({ question: 9, entries: [] }));
  await saveMoveQuestion({ question: 9, machine: "new", save: null }, environment);
  assert.equal(await ask("third"), false);
  assert.equal(await ask("new"), true);
  await writeFile(credentialPath, JSON.stringify({ ...standby, secret: credential("rotated").secret }));
  await saveMoveQuestion({ question: 10, machine: "new", save: null }, environment);
  await assert.rejects(exchangeMoveRecord(`ws://127.0.0.1:${String(recovered.address().port)}${MOVE_RECORD_PATH}`,
    machineSubprotocols(standby.secret), 1_000_000, new AbortController().signal,
    () => assert.fail("a rotated standby got a question")), /answered with HTTP 503/u);
  assert.equal((await readMoveAnswer(environment))?.question, 9);
  await recovered.close();
  await assert.rejects(async () => {
    const unexpected = await startHostMoveRecovery(config, environment, () => undefined);
    await unexpected?.close();
  }, /differs from the committed registry/u);
  const { recordPath } = resolveHostRecordPaths(environment);
  await writeFile(recordPath, "{");
  const reported: string[] = [];
  let waits = 0;
  await waitForHostMoveRecovery("old", environment, new AbortController().signal, line => reported.push(line), {
    now: () => 0,
    async wait() { waits += 1; await record([{ ...ENTRY, role: "host", outcome: "done" }]); },
  });
  assert.equal(waits, 1);
  assert.match(reported[0] ?? "", /host-record\.json/u);
});

void test("only the asked machine gets a move hint on its existing control connection", async (context) => {
  const { environment } = await host(context);
  await saveMoveQuestion({ question: 41, machine: "new", save: null }, environment);
  const machines = [credential("new"), credential("third")];
  await withBoundedUplinkFixture(async (register) => {
    const memory = memoryUplink(secret => machines.find(machine => machine.secret === secret)?.nodeId);
    await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry(machines), helloTimeoutMs: 2_000,
      transportFactory: memory.transportFactory, moveQuestionPending: nodeId => moveQuestionPending(nodeId, environment) });
    return memory;
  }, async memory => {
    for (const machine of machines) {
      const socket = memory.dialRawLeg(machine.secret);
      assert.ok(socket);
      const hinted = Promise.withResolvers<true | undefined>();
      socket.onMessage(text => {
        const frame = parseSidecarFrame(text);
        if (frame.type === "connector.heartbeat.ack") hinted.resolve(frame.moveQuestion);
      });
      socket.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 }));
      socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      socket.send(serializeFrame({ type: "connector.heartbeat", nonce: "ready", sentAtMilliseconds: 1 }));
      assert.equal(await hinted.promise, machine.nodeId === "new" ? true : undefined);
    }
  });
});

void test("a member reconnects for fresh confirmations across each cut and the old host's switch gap", async (context) => {
  const { environment, record } = await host(context);
  const newFolder = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-target-")));
  context.after(() => rm(newFolder, { recursive: true, force: true }));
  const member = { HOME: newFolder };
  const entry = { ...ENTRY, role: "host" } as const;
  const verifier = new StaticMachineRegistry([credential("new"), credential("third")]);
  await removeProgramRun("role-move", environment);
  const run = await openProgramRun({ run: "role-move", id: "host-7", steps: ["open", "started"] }, environment);
  await saveProgramRun({ ...run, recordAt: entry.at }, environment);
  const stop = new AbortController();
  context.after(() => stop.abort());
  let follower: ReturnType<typeof followMoveRecords> | undefined;
  let controlConnected = true;
  let port = 0;
  let disconnected = Promise.withResolvers<() => void>();
  const clock: RetryClock = { now: () => 0, wait: () => new Promise(resolve => {
    disconnected.resolve(resolve);
    stop.signal.addEventListener("abort", () => resolve(), { once: true });
  }) };
  for (const [index, outcome] of (["open", "started"] as const).entries()) {
    const target = { ...entry, outcome };
    await record([target]);
    assert.equal((await hostMoveRecovery("old", environment))?.machine, "new");
    const saved = Promise.withResolvers<void>();
    const route = createMoveRecordRoute(environment, "old");
    const ask = () => saveMoveQuestion({ question: index + 1, machine: "new", save: { role: "host", number: 7, entries: [target] } }, environment);
    await withBoundedUplinkFixture(async register => {
      if (index > 0) {
        await ask();
        const retry = await disconnected.promise;
        disconnected = Promise.withResolvers();
        retry();
        await disconnected.promise;
      }
      return startUplink(register, { bindHost: "127.0.0.1", port, helloTimeoutMs: 2_000,
        verifier, moveRecordOnly: true, moveRecord: async (peer, program) => {
          const turn = await route(peer, program);
          return turn === undefined ? undefined : { ...turn, async take(answer, stillAdmitted) { await turn.take(answer, stillAdmitted); saved.resolve(); } };
        } });
    }, async server => {
      port = server.address().port;
      const url = `ws://127.0.0.1:${String(port)}`;
      if (follower === undefined) {
        follower = followMoveRecords({ environment: member, uplinkUrl: url, credential: credential("new"), signal: stop.signal,
          log: () => undefined, clock, controlConnected: () => controlConnected });
        await follower.resume();
        assert.equal(await readMoveAnswer(environment), undefined);
        controlConnected = false;
        const { recordPath } = resolveHostRecordPaths(member);
        await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
        await writeFile(recordPath, "{", { mode: 0o600 });
        const following = follower.resume();
        const first = await Promise.race([disconnected.promise, following.then(() => undefined)]);
        assert.ok(first, "a transient unreadable record does not stop discovery");
        await rm(recordPath);
        assert.deepEqual(await readRecordEntries(member), []);
        await ask();
        disconnected = Promise.withResolvers();
        first();
      }
      else {
        const retry = await disconnected.promise;
        disconnected = Promise.withResolvers();
        retry();
      }
      await saved.promise;
      assert.deepEqual(await readRecordEntries(member), [target]);
      assert.equal((await readMoveAnswer(environment))?.question, index + 1);
      assert.equal(await exchangeMoveRecord(`${url}/connector`, machineSubprotocols(credential("new").secret), 1_000_000,
        new AbortController().signal, () => Promise.reject(new Error("A recovery server served a full uplink."))), false);
    });
    assert.deepEqual(await readRecordEntries(member), [target]);
  }
  stop.abort();
  await follower?.resume();
});

void test("the new host takes the end only from the old host for its own move and detects a silent program", async (context) => {
  const { environment, record } = await host(context);
  await removeProgramRun("role-move", environment);
  const entry = { ...ENTRY, role: "host", outcome: "started" } as const;
  await record([entry]);
  const route = createMoveRecordRoute(environment, "new");
  const old = await route("old", true);
  assert.equal(await route("third", true), undefined);
  assert.ok(old);
  const journal = { run: "role-move", version: 1, id: "host-7", startedAt: ENTRY.at, recordAt: entry.at, steps: [{ name: "done", state: "finished", at: ENTRY.at, reason: null }],
    direction: "forward", end: "completed", reason: null };
  const plan = { ...PLAN, role: "host", accepted: true } as const;
  const ended = { kind: "end", entry: { ...entry, outcome: "done" as const }, journal, plan };
  await assert.rejects(old.take(JSON.stringify({ ...ended, entry: { ...ended.entry, number: 8 } })), /does not own/u);
  await assert.rejects(old.take(JSON.stringify({ ...ended, entry: { ...ended.entry, at: "2027-01-15T18:31:00Z" } })), /does not own/u);
  const starting = await tryTakeRunLock(resolveRoleMoveLockPath(environment));
  assert.equal(starting.kind, "held");
  try { await assert.rejects(old.take(JSON.stringify(ended)), /lock/u); }
  finally { starting.lock.release(); }
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
  await assert.rejects(old.take(JSON.stringify(ended), () => false), /admitted/u);
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
  await assert.rejects(old.take(JSON.stringify({ ...ended, journal: { ...journal, direction: "back" } })), /completed|journal/u);
  await assert.rejects(old.take(JSON.stringify({ ...ended, journal: { ...journal, steps: [{ ...journal.steps[0], state: "waiting" }] } })), /completed|journal/u);
  const { recordPath } = resolveHostRecordPaths(environment);
  const oldEnough = new Date(Date.now() - 2 * PROGRAM_RUN_SILENT_AFTER_MILLISECONDS);
  await utimes(recordPath, oldEnough, oldEnough);
  const recordedAt = (await stat(recordPath)).mtimeMs;
  assert.equal(readUpdatesHeldSync(environment, undefined, recordedAt + PROGRAM_RUN_SILENT_AFTER_MILLISECONDS), "moving");
  await old.take(JSON.stringify({ kind: "alive", entry }));
  assert.equal(readUpdatesHeldSync(environment), "moving");
  assert.equal(readUpdatesHeldSync(environment, undefined, Date.now() + PROGRAM_RUN_SILENT_AFTER_MILLISECONDS), "move-stuck");
  const admitted = ["old", "third"].map(nodeId => ({ nodeId, secretHash: machineSecretHash(credential(nodeId).secret), credentialGeneration: 1 }));
  const registry = new RevocableMachineRegistry({ generation: 1, admitted, revokedHashes: [] });
  let revokeAtWrite = true;
  await withBoundedUplinkFixture(async register => startUplink(register, { bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000, verifier: registry,
    moveRecord: async (nodeId, program) => {
      const turn = await route(nodeId, program);
      if (turn === undefined) return undefined;
      return { ...turn, take(answer, stillAdmitted) {
        if (revokeAtWrite) registry.applySnapshot({ generation: 2, admitted: admitted.slice(1), revokedHashes: [admitted[0]!.secretHash] });
        return turn.take(answer, stillAdmitted);
      } };
    } }), async server => {
    const url = `ws://127.0.0.1:${String(server.address().port)}${MOVE_RECORD_PATH}?${MOVE_PROGRAM_REPORT_PARAMETER}=1`;
    const send = (nodeId: string) => exchangeMoveRecord(url, machineSubprotocols(credential(nodeId).secret), 1_000_000, new AbortController().signal, () => Promise.resolve(ended));
    assert.equal(await send("third"), false);
    await assert.rejects(send("old"), /closed without confirmation/u);
    assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "started");
    revokeAtWrite = false;
    registry.applySnapshot({ generation: 3, admitted, revokedHashes: [] });
    assert.equal(await send("old"), true);
    assert.equal(await send("old"), true);
  });
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "done");
  const { accepted, ...withoutAcceptance } = plan;
  assert.equal(accepted, true);
  await old.take(JSON.stringify({ ...ended, plan: { ...withoutAcceptance, wayBack: "Changed after confirmation." } }));
  assert.deepEqual((await readHostMove(environment))?.plan, plan);
  await assert.rejects(old.take(JSON.stringify({ kind: "read", entry })), /over/u);
  assert.deepEqual(await readProgramRun("role-move", environment), { kind: "run", run: { ...journal, recordAt: entry.at } });
  assert.equal(readUpdatesHeldSync(environment), undefined);
  const later = await openProgramRun({ run: "role-move", id: "gateways-8", steps: ["open"] }, environment);
  const laterJournal = { ...later, recordAt: "2027-01-15T19:00:00Z" };
  await saveProgramRun(laterJournal, environment);
  await old.take(JSON.stringify(ended));
  assert.deepEqual(await readProgramRun("role-move", environment), { kind: "run", run: laterJournal });
  const next = { ...entry, number: entry.number + 1, previousMachine: entry.machine, machine: "third", outcome: "open", at: "2027-01-15T19:00:00Z" } as const;
  await record([ended.entry, next]);
  const retry = await route("old", true);
  assert.ok(retry);
  await retry.take(JSON.stringify(ended));
  assert.equal((await readRecordEntries(environment)).at(-1)?.outcome, "open");
});

/** A host's state folder with a plan and an open journal, and no entry yet. */
async function host(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-route-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeHostMove({ plan: PLAN, seenAt: ENTRY.at }, environment);
  await openProgramRun({ run: "role-move", id: "gateways-7", steps: ["open"] }, environment);
  const record = (entries: readonly HostRecordEntry[]) => writeFile(recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
  const close = async () => {
    const reading = await readProgramRun("role-move", environment);
    if (reading.kind === "run") await saveProgramRun({ ...reading.run, end: "completed" }, environment);
  };
  const admitted = async () => {
    const route = createMoveRecordRoute(environment);
    const turns = await Promise.all(["old", "new", "third"].map(async (nodeId) => [nodeId, await route(nodeId) !== undefined] as const));
    return turns.filter(([, isIn]) => isIn).map(([nodeId]) => nodeId);
  };
  return { environment, record, close, admitted };
}

void test("before the first entry the two machines of the plan are admitted, and a third is not", async (context) => {
  const { admitted } = await host(context);
  assert.deepEqual(await admitted(), ["old", "new"]);
});

void test("a running entry names the two machines", async (context) => {
  const { admitted, record } = await host(context);
  await record([{ ...ENTRY, machine: "third" }]);
  assert.deepEqual(await admitted(), ["old", "third"]);
});

void test("after done the two machines still confirm until the journal ends, and then nobody is admitted", async (context) => {
  const { admitted, record, close } = await host(context);
  await record([{ ...ENTRY, outcome: "done" }]);
  assert.deepEqual(await admitted(), ["old", "new"]);
  await close();
  assert.deepEqual(await admitted(), []);
});

void test("only the asked machine gets the question, with the program's entries for a save, and only until it answered", async (context) => {
  const { environment, record } = await host(context);
  await record([ENTRY]);
  const wanted: HostRecordEntry = { ...ENTRY, outcome: "done" };
  await saveMoveQuestion({ question: 41, machine: "new", save: { role: "gateways", number: 7, entries: [wanted] } }, environment);
  const route = createMoveRecordRoute(environment);
  assert.deepEqual((await route("old"))?.message, { question: null });
  const turn = await route("new");
  assert.deepEqual(turn?.message, { question: 41, save: { role: "gateways", number: 7 }, entries: [wanted] });
  await assert.rejects(turn.take(JSON.stringify({ question: 40, entries: [ENTRY] })), /another question/u);
  assert.equal(await readMoveAnswer(environment), undefined);
  await turn.take(JSON.stringify({ question: 41, entries: [ENTRY], installing: { running: "cairn install" } }));
  assert.partialDeepStrictEqual(await readMoveAnswer(environment), { machine: "new", installing: { running: "cairn install" } });
  // A host that restarted reads the same files.
  assert.deepEqual((await createMoveRecordRoute(environment)("new"))?.message, { question: null });
});

void test("the new machine is asked for a key, and the fingerprint it answers reaches the program", async (context) => {
  const { environment, record } = await host(context);
  await record([ENTRY]);
  await saveMoveQuestion({ question: 41, machine: "new", save: null, makeKey: true }, environment);
  const turn = await createMoveRecordRoute(environment)("new");
  assert.deepEqual(turn?.message, { question: 41, save: null, makeKey: true });
  await turn.take(JSON.stringify({ question: 41, entries: [ENTRY], receiverKey: "c".repeat(64) }));
  assert.equal((await readMoveAnswer(environment))?.receiverKey, "c".repeat(64));
});

void test("a move that a higher entry replaced hands out none of its questions", async (context) => {
  const { environment, record } = await host(context);
  await record([{ ...ENTRY, outcome: "went-back" }, { ...ENTRY, number: 8, outcome: "done" }]);
  await saveMoveQuestion({ question: 41, machine: "new", save: { role: "gateways", number: 7, entries: [{ ...ENTRY, outcome: "started" }] } }, environment);
  assert.deepEqual((await createMoveRecordRoute(environment)("new"))?.message, { question: null });
});

void test("a late answer to an ended question leaves the newer answer where it is", async (context) => {
  const { environment, record } = await host(context);
  await record([ENTRY]);
  const route = createMoveRecordRoute(environment);
  await saveMoveQuestion({ question: 41, machine: "old", save: null }, environment);
  const late = await route("old");
  await saveMoveQuestion({ question: 42, machine: "new", save: null }, environment);
  await (await route("new"))?.take(JSON.stringify({ question: 42, entries: [ENTRY] }));
  await late?.take(JSON.stringify({ question: 41, entries: [] }));
  assert.equal((await readMoveAnswer(environment))?.question, 42);
});

void test("a journal that can't be read is a fault and not a closed move", async (context) => {
  const { environment, record } = await host(context);
  await record([ENTRY]);
  await writeFile(resolveProgramRunPath("role-move", environment), "{");
  await assert.rejects(createMoveRecordRoute(environment)("new"), /Can't read/u);
});

void test("the move binds its journal before publishing open and the receiving host awaits the closed journal", async (context) => {
  for (const role of ["host", "gateways"] as const) await reachesDone(context, role);
});

async function reachesDone(context: TestContext, role: "host" | "gateways") {
  const { environment } = await host(context);
  // The program itself writes the plan, and only then may the new machine answer.
  await removeHostMove(environment);
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-new-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const newMachine = { HOME: root };
  const entry: HostRecordEntry = { ...ENTRY, role };
  const move = { role: entry.role, number: entry.number };
  const route = createMoveRecordRoute(environment);
  /** The new machine's side, each time the program waits for it. */
  const clock: RetryClock = { now: () => 0, wait: async (milliseconds, signal) => {
    // The runner's own sign of life waits on this clock too, until the run ends.
    if (milliseconds === PROGRAM_RUN_SEEN_EVERY_MILLISECONDS) {
      if (!signal.aborted) await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
      return;
    }
    const turn = await route("new");
    if (turn === undefined || turn.message.question === null) return;
    const { question, save, entries } = turn.message;
    if (save !== null) await saveRecordCopy(entries ?? [], save, newMachine);
    await turn.take(JSON.stringify({ question, entries: await readRecordEntries(newMachine), installing: { running: null } }));
  } };
  const local = localRecordCopy("old", environment);
  const own = { ...local, installing: () => Promise.resolve(undefined), async save(entries: readonly HostRecordEntry[]) {
    if (entries.some(candidate => candidate.outcome === "open")) {
      const reading = await readProgramRun("role-move", environment);
      assert.equal(reading.kind === "run" ? reading.run.recordAt : undefined, entry.at);
    }
    await local.save(entries, move);
  } };
  const ran = () => Promise.resolve();
  const parts: RoleMoveParts = { copies: { host: own, old: own, new: remoteRecordCopy("new", environment, clock) }, reference: move,
    entry: () => Promise.resolve(entry), prepare: [{ name: "plan", isDone: async () => await readHostMove(environment) !== undefined, run: () => writeHostMove({ plan: { ...PLAN, role }, seenAt: ENTRY.at }, environment), undo: ran }],
    isOldRunning: () => Promise.resolve(true), startOldAgain: ran, move: [], start: [], isOldGivenUp: () => Promise.resolve(false), forgetPlan: ran,
    report: () => undefined };
  await removeProgramRun("role-move", environment);
  await openProgramRun({ run: "role-move", id: `${role}-7`, steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  assert.equal(await continueRoleMove(parts, { environment, clock }), "completed");
  assert.deepEqual((await readRecordEntries(environment)).map(({ outcome }) => outcome), ["done"], role);
  assert.deepEqual((await readRecordEntries(newMachine)).map(({ outcome }) => outcome), [role === "host" ? "started" : "done"], role);
  if (role === "host") {
    const finished = await readProgramRun("role-move", environment);
    assert.equal(finished.kind, "run");
    await withBoundedUplinkFixture(register => startUplink(register, {
      bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000, verifier: new StaticMachineRegistry([credential("old")]),
      moveRecord: createMoveRecordRoute(newMachine, "new"),
    }), async server => {
      const url = `ws://127.0.0.1:${String(server.address().port)}${MOVE_RECORD_PATH}?${MOVE_PROGRAM_REPORT_PARAMETER}=1`;
      const confirmed = await exchangeMoveRecord(url, machineSubprotocols(credential("old").secret), 1_000_000, new AbortController().signal,
        () => Promise.resolve({ kind: "end", entry: { ...entry, outcome: "done" }, journal: finished.run }));
      assert.equal(confirmed, true);
    });
    assert.equal((await readRecordEntries(newMachine)).at(-1)?.outcome, "done");
  }
}

void test("the uplink serves a move only to its machines by their credential, and takes the answer on the same socket", async (context) => {
  const { environment, record, close } = await host(context);
  await record([ENTRY]);
  await saveMoveQuestion({ question: 41, machine: "new", save: null }, environment);
  await withBoundedUplinkFixture(
    async (register) => await startUplink(register, { bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000, moveRecord: createMoveRecordRoute(environment),
      verifier: new StaticMachineRegistry([{ nodeId: "new", secret: "new-machine-secret-value" }, { nodeId: "third", secret: "third-machine-secret-value" }]) }),
    async (server) => {
      const dial = (secret: string) => new Promise<string>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${String(server.address().port)}${MOVE_RECORD_PATH}`, [...machineSubprotocols(secret)]);
        const heard: string[] = [];
        socket.on("error", () => undefined);
        socket.once("unexpected-response", (_request, { statusCode }) => { socket.terminate(); resolve(`HTTP ${String(statusCode)}`); });
        socket.once("message", (data: Buffer) => { heard.push(data.toString()); socket.send(JSON.stringify({ question: 41, entries: [ENTRY] })); });
        socket.once("close", () => { resolve(heard[0] ?? "closed"); });
      });
      assert.equal(await dial("third-machine-secret-value"), "HTTP 403");
      assert.equal(await dial("not-a-known-machine-secret"), "HTTP 403");
      assert.deepEqual(JSON.parse(await dial("new-machine-secret-value")), { question: 41, save: null });
      assert.deepEqual((await readMoveAnswer(environment))?.entries, [ENTRY]);
      await close();
      assert.equal(await dial("new-machine-secret-value"), "HTTP 403");
    },
  );
});

void test("before the yes only the saved gateway pair can prepare and return current facts", async context => {
  const { environment, record } = await host(context);
  const config = resolveConfigFilePath(environment);
  await mkdir(dirname(config), { recursive: true, mode: 0o700 });
  await writeFile(config, JSON.stringify({ modelRelay: { gatewayNodeId: "old" } }), { mode: 0o600 });
  await record([{ ...ENTRY, role: "host", machine: "host", outcome: "done" }]);
  await removeProgramRun("role-move", environment);
  await openProgramRun({ run: "role-move", id: "gateways-1", steps: ["prepare"] }, environment);
  const journal = await readProgramRun("role-move", environment);
  assert.equal(journal.kind, "run");
  const at = journal.run.startedAt;
  const request = { step: "prepare-source", phase: "pre-open", attempt: 1, number: 1,
    recordAt: at, runStartedAt: at, old: "old", destination: "new" } as const;
  const route = createMoveRecordRoute(environment);
  let question = 41;
  const ask = async (wanted: GatewayStepRequest, machine = "old") => {
    await saveMoveQuestion({ question: ++question, machine, save: null, stepCall: { action: "poll", request: wanted } }, environment);
    return route(machine);
  };
  assert.equal(await ask(request), undefined);
  const run = { ...journal.run, gatewayPair: { old: "old", destination: "new" } };
  await saveProgramRun(run, environment);
  for (const bad of [{ ...request, destination: "third" },
    { ...request, step: "check" } as const]) assert.equal(await ask(bad), undefined);
  assert.equal(await ask(request, "new"), undefined);
  const sourceProbe = { engineId: "engine", containers: [{ kind: "codex" as const, name: "codex-lb", volume: "codex-lb-data",
    id: "b".repeat(64), imageBytes: 1, volumeBytes: 1, ports: [{ hostPort: 2455 }] }] };
  assert.ok(await ask({ ...request, step: "prepare-destination", sourceProbe }, "new"));
  const turn = await ask(request);
  assert.ok(turn);
  const facts = { ...sourceProbe, step: request.step, engineFreeBytes: 100,
    containers: sourceProbe.containers.map(container => ({ ...container, ports: [{ hostPort: 2455, containerPort: 2455 }],
      architecture: "arm64", createdByCairn: false,
      customImageId: `sha256:${"a".repeat(64)}` })) };
  const reply = { question, entries: [], stepResult: { status: "done" } };
  await assert.rejects(turn.take(JSON.stringify({ ...reply, prepareFacts: { attempt: 2, facts } })), /attempt/u);
  await turn.take(JSON.stringify({ ...reply, prepareFacts: { attempt: 1, facts } }));
  assert.deepEqual((await readMoveAnswer(environment))?.prepareFacts, { attempt: 1, facts });
  await saveProgramRun({ ...run, id: "gateways-2" }, environment);
  await record([{ ...ENTRY, number: 1, machine: "third", outcome: "done" }]);
  await removeMoveQuestion(environment);
  assert.equal(await ask({ ...request, number: 2 }), undefined);
  await saveProgramRun(run, environment);
  await record([]);
  await saveRoleMoveDecision(run, "go-back", environment);
  assert.equal(await ask(request), undefined);
});

void test("gateway steps require a current authenticated grant and outlive their record turns", async (context) => {
  const { environment, record } = await host(context);
  const entry = { ...ENTRY, receiverKey: "a".repeat(64) };
  await record([entry]);
  const journal = await readProgramRun("role-move", environment);
  assert.equal(journal.kind, "run");
  const held = { ...journal.run, recordAt: entry.at,
    steps: [{ name: "hold-source", state: "finished" as const, at: entry.at, reason: null }] };
  await saveProgramRun(held, environment);
  const request = { phase: "open", attempt: 1, number: entry.number, recordAt: entry.at, runStartedAt: journal.run.startedAt,
    old: "old", destination: "new", receiverKey: entry.receiverKey, step: "pack" } as const satisfies GatewayStepRequest;
  const route = createMoveRecordRoute(environment);
  await context.test("pack and unpack require a finished source hold", async () => {
    for (const [step, machine] of [["pack", "old"], ["unpack", "new"]] as const) {
      await saveMoveQuestion({ question: 29, machine, save: null, stepCall: { action: "dispatch", request: { ...request, step } } }, environment);
      await saveProgramRun({ ...held, steps: [{ name: "hold-source", state: "begun", at: entry.at, reason: null }] }, environment);
      assert.equal(await route(machine), undefined, step);
      await saveProgramRun(held, environment);
      assert.equal((await route(machine))?.message.question, 29, step);
    }
    await removeMoveQuestion(environment);
  });
  await context.test("only a finished image dispatch admits the custom hold and transfer", async () => {
    const imageId = `sha256:${"c".repeat(64)}`, receiverKey = "b".repeat(64);
    const plan = { ...PLAN, customCodexImage: imageId };
    await saveMoveView({ plan, at: entry.at, runId: journal.run.id, accepted: true, imageReceiverKey: receiverKey }, environment);
    const trial = { ...request, step: "try-image", phase: "pre-open", receiverKey: undefined,
      image: { imageId, receiverKey, planDigest: movePlanDigest(plan) } } as const;
    for (const [step, machine] of [["hold-source", "old"], ["pack", "old"], ["unpack", "new"]] as const) {
      const dispatch = (approvedImageId?: string) => saveMoveQuestion({ question: 29, machine, save: null,
        stepCall: { action: "dispatch", request: { ...request, step, approvedImageId } } }, environment);
      await dispatch(imageId);
      await saveHostGatewaySteps([], environment);
      assert.equal(await route(machine), undefined, step);
      for (const [action, note, runStartedAt, granted] of [
        ["cancel", undefined, trial.runStartedAt, false], ["dispatch", GATEWAY_NO_CUSTOM_IMAGE, trial.runStartedAt, false],
        ["dispatch", undefined, "2026-12-31T00:00:00Z", false], ["dispatch", undefined, trial.runStartedAt, true],
      ] as const) {
        await saveHostGatewaySteps([{ machine: "new", action, request: { ...trial, runStartedAt },
          finished: { result: { status: "done", ...(note === undefined ? {} : { note }) } } }], environment);
        assert.equal((await route(machine))?.message.question, granted ? 29 : undefined, step);
      }
      await dispatch();
      assert.equal(await route(machine), undefined, step);
    }
    await removeMoveQuestion(environment);
    await saveMoveView({ plan: PLAN, at: entry.at, runId: journal.run.id, accepted: true }, environment);
  });
  const stop = new AbortController();
  context.after(() => stop.abort());
  const finish = Promise.withResolvers<void>();
  const hung = Promise.withResolvers<void>();
  const cancelWork = Promise.withResolvers<void>();
  let deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds === 30 * 60_000 ? deadline.signal : timeout(milliseconds));
  const started: GatewayStepRequest[] = [];
  let cut = false;
  const waiters = new Map<string, () => void>();
  const local = async (machine: string) => {
    const home = join(environment.HOME, machine);
    const member = { HOME: home };
    const { recordPath } = resolveHostRecordPaths(member);
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    await writeFile(recordPath, JSON.stringify({ version: 1, entries: [entry] }), { mode: 0o600 });
    return member;
  };
  await withBoundedUplinkFixture(register => startUplink(register, {
    bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000, onDiagnostic: (message, error) => context.diagnostic(`${message}: ${String(error)}`),
    verifier: new StaticMachineRegistry(["old", "new", "third"].map(credential)),
    moveRecord: async (nodeId, program) => {
      const turn = await route(nodeId, program);
      return !cut || turn === undefined ? turn : { ...turn, take: () => Promise.reject(new Error("test link cut before grant")) };
    },
  }), async server => {
    const url = `ws://127.0.0.1:${server.address().port}`;
    const tick = async (machine: string) => {
      await waitForUplinkCondition(() => waiters.has(machine), `${machine} to finish its turn`);
      const resume = waiters.get(machine)!;
      waiters.delete(machine);
      resume();
    };
    let lastQuestion = 39;
    const ask = async (machine: string, stepCall: GatewayStepCall) => {
      const question = ++lastQuestion;
      await saveMoveQuestion({ question, machine, save: null, stepCall }, environment);
      try {
        await tick(machine);
        await waitForUplinkCondition(() => waiters.has(machine), "the participant's next turn");
        const answer = await readMoveAnswer(environment);
        assert.equal(answer?.question, question);
        assert.equal(answer.machine, machine);
        assert.ok(answer.stepResult, answer.failed);
        return answer.stepResult;
      } finally {
        await removeMoveQuestion(environment);
        await removeMoveAnswer(environment);
      }
    };
    const dispatch = { action: "dispatch", request } as const;
    await saveMoveQuestion({ question: 30, machine: "old", save: null, stepCall: dispatch }, environment);
    const dial = (machine: string) => exchangeMoveRecord(url + MOVE_RECORD_PATH, machineSubprotocols(credential(machine).secret),
      1_000_000, stop.signal, () => assert.fail("a nonparticipant saw the gateway step"));
    assert.equal(await dial("third"), false);
    assert.equal(await dial("unknown"), false);
    const delayed = await route("old");
    assert.equal(delayed?.message.question, 30);
    await saveMoveQuestion({ question: 31, machine: "old", save: null, stepCall: dispatch }, environment);
    const ready = { entries: [entry], stepResult: { status: "ready" } };
    await assert.rejects(delayed.take(JSON.stringify({ question: 30, ...ready })), /no longer current/u);
    const current = await route("old");
    assert.equal(current?.message.question, 31);
    await assert.rejects(current.take(JSON.stringify({ question: 31, ...ready }), () => false), /no longer current/u);
    const duplicate = await route("old");
    assert.equal(duplicate?.message.question, 31);
    const answers = await Promise.allSettled([current, duplicate].map(turn => turn.take(JSON.stringify({ question: 31, ...ready }))));
    assert.equal(answers.filter(answer => answer.status === "fulfilled").length, 1);
    assert.equal(answers.filter(answer => answer.status === "rejected").length, 1);
    const nextQuestion = { question: 37, machine: "old", save: null, stepCall: dispatch };
    await saveMoveQuestion(nextQuestion, environment);
    const superseded = await route("old");
    assert.equal(superseded?.message.question, 37);
    const questionPath = join(dirname(resolveHostRecordPaths(environment).recordPath), MOVE_QUESTION_FILE_NAME);
    assert.equal(await superseded.take(JSON.stringify({ question: 37, ...ready }), () => {
      writeFileSync(questionPath, JSON.stringify({ version: 1, ...nextQuestion, question: 38 }));
      return true;
    }), undefined);
    for (const bad of [{ ...request, phase: "started" }, { ...request, receiverKey: "b".repeat(64) }, { ...request, recordAt: journal.run.startedAt }] as const) {
      await saveMoveQuestion({ question: 32, machine: "old", save: null, stepCall: { ...dispatch, request: bad } }, environment);
      assert.equal(await route("old"), undefined);
    }
    await saveMoveQuestion({ question: 33, machine: "new", save: null, stepCall: dispatch }, environment);
    assert.equal(await route("new"), undefined);

    await record([{ ...entry, number: entry.number - 1, outcome: "done", receiverKey: undefined }]);
    const at = journal.run.startedAt;
    const plan = { ...PLAN, madeAt: at };
    const preOpen = { ...request, step: "check", phase: "pre-open", recordAt: at } as const;
    await writeHostMove({ plan, seenAt: at }, environment);
    await saveMoveQuestion({ question: 36, machine: "old", save: null, stepCall: { ...dispatch, request: preOpen } }, environment);
    assert.equal(await route("old"), undefined);
    await saveMoveYes({ at, by: entry.by, how: "button", digest: movePlanDigest(plan) }, environment);
    await saveMoveView({ plan, at, runId: journal.run.id, accepted: true }, environment);
    assert.equal((await route("old"))?.message.question, 36);
    await context.test("image transfer grants match the accepted image and receiver", async () => {
      const imagePlan = { ...plan, customCodexImage: `sha256:${"a".repeat(64)}` };
      const image = { imageId: imagePlan.customCodexImage, receiverKey: "b".repeat(64), planDigest: movePlanDigest(imagePlan) };
      const beforeOpen = { ...preOpen, receiverKey: undefined };
      const askImage = async (step: "send-image" | "try-image", machine: string, fields = image) => {
        await saveMoveQuestion({ question: 38, machine, save: null, stepCall: { action: "dispatch", request: { ...beforeOpen, step, image: fields } } }, environment);
        return route(machine);
      };
      await writeHostMove({ plan: imagePlan, seenAt: at }, environment);
      await saveMoveView({ plan: imagePlan, at, runId: journal.run.id, accepted: true, imageReceiverKey: image.receiverKey }, environment);
      assert.equal(await askImage("send-image", "old"), undefined);
      await saveMoveYes({ at, by: entry.by, how: "button", digest: image.planDigest }, environment);
      assert.equal(await askImage("send-image", "new"), undefined);
      assert.equal(await askImage("try-image", "new", { ...image, receiverKey: "c".repeat(64) }), undefined);
      assert.equal(await askImage("try-image", "new", { ...image, planDigest: "c".repeat(64) }), undefined);
      assert.equal(await askImage("try-image", "new", { ...image, imageId: `sha256:${"c".repeat(64)}` }), undefined);
      assert.ok(await askImage("send-image", "old"));
      assert.ok(await askImage("try-image", "new"));
      await saveMoveQuestion({ question: 36, machine: "old", save: null, stepCall: { ...dispatch, request: preOpen } }, environment);
    });
    await record([entry]);
    assert.equal(await route("old"), undefined);

    await removeMoveQuestion(environment);
    for (const machine of ["old", "new"]) {
      const follower = followMoveRecords({ environment: await local(machine), uplinkUrl: url, credential: credential(machine),
        signal: stop.signal, controlConnected: () => true, log: line => context.diagnostic(line),
        clock: { now: () => 0, wait: (_milliseconds, signal) => new Promise(resolve => {
          const resume = () => { signal.removeEventListener("abort", resume); resolve(); };
          if (signal.aborted) resume();
          else { waiters.set(machine, resume); signal.addEventListener("abort", resume, { once: true }); }
        }) },
        runGatewayStep: (step, signal) => {
          assert.equal(signal.aborted, false);
          started.push(step);
          if (step.attempt === 2) throw new Error("Image metadata was missing.");
          if (step.attempt === 3) return hung.promise;
          if (step.attempt === 4) return cancelWork.promise;
          return finish.promise;
        },
      });
      void follower.asked();
    }
    cut = true;
    await saveMoveQuestion({ question: 34, machine: "old", save: null, stepCall: dispatch }, environment);
    await tick("old");
    await waitForUplinkCondition(() => waiters.has("old"), "the cut dispatch to finish");
    assert.deepEqual(started, []);
    cut = false;
    assert.equal((await ask("old", dispatch)).status, "ready");
    const unpack = { ...request, step: "unpack" } as const;
    assert.equal((await ask("new", { ...dispatch, request: unpack })).status, "ready");
    assert.deepEqual(started, [request, unpack]);
    cut = true;
    await saveMoveQuestion({ question: 35, machine: "old", save: null, stepCall: { action: "poll", request } }, environment);
    await tick("old");
    await waitForUplinkCondition(() => waiters.has("old"), "the cut poll to finish");
    cut = false;
    assert.equal((await ask("old", { action: "poll", request })).status, "running");
    const changed = { ...request, step: "hold-source" } as const;
    assert.equal((await ask("old", { ...dispatch, request: changed })).status, "failed");
    finish.resolve();
    assert.equal((await ask("old", { action: "poll", request })).status, "done");
    assert.equal((await ask("new", { action: "poll", request: unpack })).status, "done");
    assert.equal((await ask("old", dispatch)).status, "done");
    assert.deepEqual(started, [request, unpack]);
    const later = { ...request, attempt: 2 };
    assert.equal((await ask("old", { ...dispatch, request: later })).status, "ready");
    assert.equal((await ask("old", dispatch)).status, "failed");
    assert.deepEqual(await ask("old", { action: "poll", request: later }), { status: "failed", reason: "Gateway transfer failed. Start a new move after going back." });
    const stuck = { ...request, attempt: 3 };
    assert.equal((await ask("old", { ...dispatch, request: stuck })).status, "ready");
    deadline.abort();
    const poll = { action: "poll", request: stuck } as const;
    const toCancel = { ...stuck, attempt: 4 } as const;
    const next = { ...dispatch, request: toCancel };
    assert.deepEqual(await ask("old", next), { status: "failed", reason: "Another gateway step is still running." });
    assert.deepEqual(await ask("old", poll), { status: "running" });
    assert.deepEqual(started, [request, unpack, later, stuck]);
    hung.resolve();
    assert.deepEqual(await ask("old", poll), { status: "failed", reason: "The gateway step was stopped." });
    deadline = new AbortController();
    assert.equal((await ask("old", next)).status, "ready");
    const cancel = { action: "cancel", request: toCancel } as const;
    await saveMoveQuestion({ question: 39, machine: "old", save: null, stepCall: cancel }, environment);
    assert.equal(await route("old"), undefined);
    await saveRoleMoveDecision(journal.run, "go-back", environment);
    assert.equal((await ask("old", cancel)).status, "ready");
    assert.deepEqual(await ask("old", cancel), { status: "running" });
    cancelWork.resolve();
    assert.deepEqual(await ask("old", cancel), { status: "failed", reason: "The gateway step was stopped." });
    assert.deepEqual(started, [request, unpack, later, stuck, toCancel]);
    stop.abort();
  });
});
