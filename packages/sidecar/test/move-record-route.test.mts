import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { MOVE_RECORD_PATH, readHostMove, readMoveAnswer, removeHostMove, saveMoveQuestion, writeHostMove } from "@cairn/contract/host-move";
import { readRecordEntries, resolveHostRecordPaths, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { openProgramRun, PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, readProgramRun, removeProgramRun, resolveProgramRunPath, saveProgramRun } from "@cairn/contract/program-run";
import { continueRoleMove, localRecordCopy, remoteRecordCopy, roleMoveSteps, type RoleMoveParts } from "@cairn/host-service";
import WebSocket from "ws";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { createMoveRecordRoute } from "../src/move-record-route.ts";
import { startUplink } from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const ENTRY: HostRecordEntry = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "open" };
const PLAN = { role: "gateways" as const, from: { nodeId: "old", name: "Old" }, to: { nodeId: "new", name: "New" }, moves: ["The model gateways"],
  away: { minutes: 3, measuredAt: ENTRY.at }, copyCheckedAt: ENTRY.at, modelCalls: "stop" as const, agents: [], leftovers: [], notReported: [], wayBack: "Move them back.", waitsForWindowsSignIn: false, madeAt: ENTRY.at };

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

void test("a move whose old machine is the host reaches done for both roles, with the new machine told before the host", async (context) => {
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
  const own = { ...localRecordCopy("old", environment), installing: () => Promise.resolve(undefined) };
  const ran = () => Promise.resolve();
  const parts: RoleMoveParts = { copies: { host: own, old: own, new: remoteRecordCopy("new", environment, clock) }, reference: move,
    entry: () => Promise.resolve(entry), prepare: [{ name: "plan", isDone: async () => await readHostMove(environment) !== undefined, run: () => writeHostMove({ plan: { ...PLAN, role }, seenAt: ENTRY.at }, environment), undo: ran }],
    isOldRunning: () => Promise.resolve(true), startOldAgain: ran, move: [], start: [], isOldGivenUp: () => Promise.resolve(false), forgetPlan: ran,
    report: () => undefined };
  await removeProgramRun("role-move", environment);
  await openProgramRun({ run: "role-move", id: `${role}-7`, steps: roleMoveSteps(parts).map(({ name }) => name) }, environment);
  assert.equal(await continueRoleMove(parts, { environment, clock }), "completed");
  for (const machine of [environment, newMachine]) assert.deepEqual((await readRecordEntries(machine)).map(({ outcome }) => outcome), ["done"], role);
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
