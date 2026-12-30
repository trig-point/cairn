import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { readMoveAnswer, readMoveQuestion, saveMoveAnswer, type MoveAnswer, type MoveQuestion } from "@cairn/contract/host-move";
import { MOVE_END_REASON_MAX_LENGTH, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { openProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { MachineNotReached } from "../src/move-record.ts";
import { askReceiverKey, deliverHostMoveEnd, remoteRecordCopy } from "../src/move-record-remote.ts";

const ENTRY: HostRecordEntry = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "open" };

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
  assert.deepEqual(asked, []);
});
