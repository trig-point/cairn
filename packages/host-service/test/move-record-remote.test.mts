import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { decodeSocketText, machineSubprotocols } from "@cairn/contract/fleet";
import { MOVE_RECORD_PATH, readMoveAnswer, readMoveQuestion, saveMoveAnswer, type MoveAnswer, type MoveQuestion } from "@cairn/contract/host-move";
import { MOVE_END_REASON_MAX_LENGTH, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { MOVE_PROGRAM_REPORT_PARAMETER, openProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { WebSocketServer } from "ws";
import { MachineNotReached, localRecordCopy, roleMoveSteps } from "../src/move-record.ts";
import { askReceiverKey, deliverHostMoveEnd, exchangeMoveRecord, remoteRecordCopy, sendMoveProgramReport } from "../src/move-record-remote.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const ENTRY = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "open" } as const satisfies HostRecordEntry;

/** The program's side, with a machine that does `turn` each time the program waits for it. */
async function program(context: TestContext, turn: (question: MoveQuestion) => MoveAnswer | undefined) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-remote-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const asked: MoveQuestion[] = [];
  const clock: RetryClock = { now: () => 0, wait: async () => {
    const question = await readMoveQuestion(environment);
    if (question === undefined) return;
    if (asked.at(-1)?.question !== question.question) asked.push(question);
    const answer = turn(question);
    if (answer !== undefined) await saveMoveAnswer(answer, environment);
  } };
  return { environment, asked, clock, copy: remoteRecordCopy("new", environment, clock) };
}

const answer = ({ question, machine }: MoveQuestion, entries: HostRecordEntry[]): MoveAnswer => ({ question, machine, entries });

void test("another machine's entries are the ones it answers after the question, and both files are then gone", async (context) => {
  const { copy, asked, environment } = await program(context, (question) => answer(question, [ENTRY]));
  assert.deepEqual(await copy.read(), [ENTRY]);
  assert.deepEqual(asked.map(({ machine, save }) => ({ machine, save })), [{ machine: "new", save: null }]);
  assert.equal(await readMoveQuestion(environment), undefined);
  assert.equal(await readMoveAnswer(environment), undefined);
});

void test("an answer to an earlier question leaves a machine that is now silent not reached", async (context) => {
  let first: MoveAnswer | undefined;
  const { copy } = await program(context, (question) => first ??= answer(question, [ENTRY]));
  await copy.read();
  await assert.rejects(copy.read(), MachineNotReached);
});

void test("another machine's answer doesn't count for the machine that was asked", async (context) => {
  const { copy } = await program(context, (question) => ({ ...answer(question, [ENTRY]), machine: "old" }));
  await assert.rejects(copy.read(), MachineNotReached);
});

void test("a save returns only once the machine confirms the host's entry", async (context) => {
  const confirmed = await program(context, (question) => answer(question, [ENTRY]));
  await confirmed.copy.save([ENTRY], ENTRY);
  assert.deepEqual(confirmed.asked.map(({ save }) => save), [{ role: "gateways", number: 7, entries: [ENTRY] }]);
  const unchanged = await program(context, (question) => answer(question, []));
  await assert.rejects(unchanged.copy.save([ENTRY], ENTRY), /didn't save the record/u);
});

void test("a machine that says why it can't answer is reached", async (context) => {
  const { copy } = await program(context, ({ question, machine }) => ({ question, machine, failed: "its record can't be read" }));
  await assert.rejects(copy.read(), (error) => !(error instanceof MachineNotReached) && (error as Error).message === "its record can't be read");
});

void test("a machine's answer names what installs there, and an answer that doesn't say so is no \"nothing\"", async (context) => {
  const says = async (installing: MoveAnswer["installing"]) => (await program(context, (question) => ({ ...answer(question, [ENTRY]), installing }))).copy.installing();
  assert.equal(await says({ running: "cairn install" }), "cairn install");
  assert.equal(await says({ running: null }), undefined);
  await assert.rejects(says({ failed: "its install lock can't be read" }), /^Error: its install lock can't be read$/u);
  await assert.rejects(says(undefined), /didn't say/u);
});

void test("the new machine is asked for a key and the program gets its fingerprint, and an answer without one is a fault", async (context) => {
  const receiverKey = "c".repeat(64);
  const made = await program(context, (question) => ({ ...answer(question, [ENTRY]), receiverKey }));
  assert.equal(await askReceiverKey("new", made.environment, made.clock), receiverKey);
  assert.deepEqual(made.asked.map(({ save, makeKey }) => ({ save, makeKey })), [{ save: null, makeKey: true }]);
  const none = await program(context, (question) => answer(question, [ENTRY]));
  await assert.rejects(askReceiverKey("new", none.environment, none.clock), /new made no key/u);
});

void test("the standby confirms the rollback reason before the old host finishes delivery", async (context) => {
  const entry = { ...ENTRY, role: "host", outcome: "went-back" } as const;
  const reason = "x".repeat(MOVE_END_REASON_MAX_LENGTH - 1);
  const accepted = await program(context, question => answer(question, [...(question.save?.entries ?? [])]));
  await saveRecordCopy([entry], entry, accepted.environment);
  const run = await openProgramRun({ run: "role-move", id: "host-7", steps: ["open"] }, accepted.environment);
  const ended: ProgramRun = { ...run, direction: "back", end: "went-back", reason: `${reason} after the limit`, recordAt: entry.at };
  await deliverHostMoveEnd(ended, accepted.environment, accepted.clock);
  assert.deepEqual(accepted.asked[0]?.save?.entries, [{ ...entry, reason }]);
  const legacy = { ...ended };
  delete legacy.recordAt;
  await deliverHostMoveEnd({ ...legacy, steps: [{ name: "open", at: entry.at, state: "undone", reason: null }] }, accepted.environment, accepted.clock);
  assert.deepEqual(accepted.asked[1]?.save?.entries, [{ ...entry, reason }]);
  const lostReason = await program(context, question => answer(question, [entry]));
  await saveRecordCopy([entry], entry, lostReason.environment);
  await assert.rejects(deliverHostMoveEnd(ended, lostReason.environment, lostReason.clock), /didn't save/u);
});

void test("an old runner cannot send a journal for a reused move number", async (context) => {
  const restored = { ...ENTRY, role: "host", outcome: "went-back", at: "2027-01-15T19:00:00Z" } as const;
  const { environment, asked, clock } = await program(context, question => answer(question, [...(question.save?.entries ?? [])]));
  await saveRecordCopy([restored], restored, environment);
  const run = await openProgramRun({ run: "role-move", id: "host-7", steps: ["open"] }, environment);
  const old = { ...run, recordAt: ENTRY.at, direction: "back", end: "went-back" } as const;
  await assert.rejects(deliverHostMoveEnd(old, environment, clock), /another recorded yes/u);
  const legacy: ProgramRun = { ...old };
  delete legacy.recordAt;
  await assert.rejects(deliverHostMoveEnd({ ...legacy, steps: [{ name: "open", at: ENTRY.at, state: "undone", reason: null }] }, environment, clock), /another recorded yes/u);
  assert.deepEqual(asked, []);
});

void test("move reports dial the configured connector uplink and keep socket errors", { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async (context) => {
  const { environment } = await program(context, () => undefined);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const uplink = `127.0.0.1:${String(address.port)}`;
  const config = buildMemberInstallConfig({ nodeId: "old", uplinkUrl: `ws://${uplink}/connector`, environment,
    repositoryRoot: environment.HOME, nodeProgram: process.execPath, connectorLabel: "fixture" });
  assert.ok(config.connector);
  const path = resolveConfigFilePath(environment);
  const credential = { nodeId: "old", secret: "test-move-report-credential" };
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dirname(config.connector.uplink.credentialPath), { recursive: true });
  await writeFile(config.connector.uplink.credentialPath, JSON.stringify(credential), { mode: 0o600 });
  await writeFile(path, JSON.stringify({ ...config, tunnel: { ...config.tunnel, uplinkHostname: uplink } }), { mode: 0o600 });
  const stop = new AbortController();
  await assert.rejects(exchangeMoveRecord(`wss://${uplink}${MOVE_RECORD_PATH}`, machineSubprotocols(credential.secret), 1_000, stop.signal,
    () => Promise.resolve(undefined)), (error: unknown) => error instanceof MachineNotReached && error.cause instanceof Error);
  const received = Promise.withResolvers<unknown>();
  server.once("connection", (socket, request) => {
    socket.once("message", data => {
      received.resolve({ path: request.url, report: JSON.parse(decodeSocketText(data)) as unknown, protocol: socket.protocol });
      socket.close(1000);
    });
    socket.send(JSON.stringify({ question: null }));
  });
  const report = { kind: "alive", entry: ENTRY } as const;
  await sendMoveProgramReport(report, environment, stop.signal);
  assert.deepEqual(await received.promise, { path: `${MOVE_RECORD_PATH}?${MOVE_PROGRAM_REPORT_PARAMETER}=1`, report, protocol: machineSubprotocols(credential.secret)[0] });
});

void test("rollback can restart a remote old side after its install check", async (context) => {
  const made = await program(context, question => ({ ...answer(question, []), installing: { running: null } }));
  let restarted = false;
  const step = roleMoveSteps({
    copies: { host: localRecordCopy("host", made.environment), old: made.copy, new: made.copy }, reference: ENTRY, entry: () => Promise.resolve(ENTRY),
    prepare: [], move: [], start: [], isOldRunning: () => Promise.resolve(false), isOldGivenUp: () => Promise.resolve(false),
    startOldAgain: () => { restarted = true; return Promise.resolve(); }, forgetPlan: () => Promise.resolve(), report: () => undefined,
  }).find(({ name }) => name === "start-old-again");
  assert.ok(step);
  await step.undo();
  assert.equal(restarted, true);
  assert.equal(made.asked.length, 1);
});
