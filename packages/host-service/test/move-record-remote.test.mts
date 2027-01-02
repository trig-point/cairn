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
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { decodeSocketText, machineSubprotocols, MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import { MOVE_ANSWER_WITHIN_MILLISECONDS, MOVE_RECORD_PATH, hostGatewayStepsPath, readHostGatewaySteps, readMoveAnswer, readMoveQuestion, saveHostGatewaySteps, saveMoveAnswer, type GatewayStepCall, type MoveAnswer, type MoveQuestion } from "@cairn/contract/host-move";
import { MOVE_END_REASON_MAX_LENGTH, saveRecordCopy, type HostRecordEntry } from "@cairn/contract/host-record";
import { buildMemberInstallConfig, resolveInstallLockPath } from "@cairn/contract/install-config";
import { MOVE_PROGRAM_REPORT_PARAMETER, openProgramRun, readProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { WebSocketServer } from "ws";
import { MachineNotReached, localRecordCopy, roleMoveSteps } from "../src/move-record.ts";
import { askGatewayStep, askGatewayStepPair, askReceiverKey, deliverHostMoveEnd, exchangeMoveRecord, gatewayStepPairDone, remoteRecordCopy, sendMoveProgramReport } from "../src/move-record-remote.ts";
import { continueProgramRun } from "../src/program-run.ts";
import { tryTakeRunLock } from "../src/run-lock.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const ENTRY = { role: "gateways", number: 7, machine: "new", previousMachine: "old", at: "2027-01-15T18:30:00.000Z", by: "operator", how: "button", outcome: "open" } as const satisfies HostRecordEntry;

/** The program's side, with a machine that does `turn` each time the program waits for it. */
async function program(context: TestContext, turn: (question: MoveQuestion, elapsed: number) => MoveAnswer | undefined | Promise<MoveAnswer | undefined>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-remote-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const asked: MoveQuestion[] = [];
  let elapsed = 0;
  const clock: RetryClock = { now: () => elapsed, wait: async (milliseconds) => {
    elapsed += milliseconds;
    const question = await readMoveQuestion(environment);
    if (question === undefined) return;
    if (asked.at(-1)?.question !== question.question) asked.push(question);
    const answer = await turn(question, elapsed);
    if (answer !== undefined) await saveMoveAnswer(answer, environment);
  } };
  return { environment, asked, clock, copy: remoteRecordCopy("new", environment, clock) };
}

const answer = ({ question, machine }: MoveQuestion, entries: HostRecordEntry[]): MoveAnswer => ({ question, machine, entries });

const RESTART = { step: "restart", phase: "open", number: ENTRY.number, recordAt: ENTRY.at,
  runStartedAt: ENTRY.at, old: "old", destination: "new" } as const;
const DONE = { status: "done" } as const;
const FAILED = { status: "failed", reason: "The restart failed." } as const;

async function gateway(context: TestContext, reply: (call: GatewayStepCall, turn: number) => Pick<MoveAnswer, "stepResult" | "prepareFacts"> | undefined) {
  const seen = new Set<number>();
  const calls: GatewayStepCall[] = [];
  const { environment, clock } = await program(context, question => {
    if (seen.has(question.question)) return undefined;
    seen.add(question.question);
    assert.ok(question.stepCall);
    calls.push(question.stepCall);
    assert.ok(calls.length <= 5, "The gateway step did not settle.");
    const response = reply(question.stepCall, calls.length);
    return response === undefined ? undefined : { ...answer(question, [ENTRY]), ...response };
  });
  return { calls, environment, ask: (action: "dispatch" | "cancel", options?: Parameters<typeof askGatewayStep>[3], request: Omit<GatewayStepCall["request"], "attempt"> = RESTART) =>
    askGatewayStep(request.step === "prepare-source" ? request.old : request.destination, { action, request }, environment, { clock, ...options }) };
}

void test("a lost grant gets another dispatch for the same attempt", async context => {
  const remote = await gateway(context, (_call, turn) => ({ stepResult: { status: turn <= 2 ? "ready" : turn === 3 ? "running" : "done" } }));
  assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 });
  assert.deepEqual(remote.calls, Array.from({ length: 4 }, () => ({ action: "dispatch", request: { ...RESTART, attempt: 1 } })));
});

void test("a lost answer after completion is recovered with the original attempt", async context => {
  const remote = await gateway(context, (_call, turn) => turn === 1 ? undefined : { stepResult: DONE });
  await assert.doesNotReject(async () => assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 }));
  assert.deepEqual(remote.calls.map(call => call.request.attempt), [1, 1]);
});

void test("a program interrupted before its first question resumes the saved attempt", async context => {
  const remote = await gateway(context, () => ({ stepResult: DONE }));
  await assert.rejects(remote.ask("dispatch", { report: () => { throw new Error("Program interrupted"); } }), /restart on new.*Program interrupted/u);
  const saved = await readHostGatewaySteps(remote.environment);
  assert.deepEqual(saved?.steps, [{ machine: "new", action: "dispatch", request: { ...RESTART, attempt: 1 } }]);
  assert.equal(await readMoveQuestion(remote.environment), undefined);
  await assert.rejects(remote.ask("dispatch", undefined, { ...RESTART, step: "check" }), /attempt is still waiting/u);
  assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 });
  assert.deepEqual(remote.calls.map(call => call.request), [saved?.steps[0]?.request]);
});

void test("rollback repeats a dropped cancel while the restart holds the lock", async context => {
  const remote = await gateway(context, (_call, turn) => ({ stepResult: turn === 1 ? { status: "ready" }
    : turn === 2 ? { status: "running" } : FAILED }));
  await assert.rejects(remote.ask("dispatch", { report: () => { throw new Error("Go back"); } }), /Go back/u);
  assert.deepEqual(await remote.ask("cancel"), { ...FAILED, attempt: 1 });
  assert.deepEqual(remote.calls.map(({ action, request }) => [action, request.attempt]), [["cancel", 1], ["cancel", 1], ["cancel", 1]]);
});

void test("rollback accepts done when the restart finishes after a cancel", async context => {
  const remote = await gateway(context, (_call, turn) => ({ stepResult: turn === 1 ? { status: "ready" } : DONE }));
  await assert.rejects(remote.ask("dispatch", { report: () => { throw new Error("Go back"); } }), /Go back/u);
  assert.deepEqual(await remote.ask("cancel"), { ...DONE, attempt: 1 });
  assert.deepEqual(remote.calls.map(({ action, request }) => [action, request.attempt]), [["cancel", 1], ["cancel", 1]]);
});

void test("a retry uses a new number only after the earlier attempt fails", async context => {
  const remote = await gateway(context, (_call, turn) => ({ stepResult: turn === 1 ? FAILED : DONE }));
  await assert.rejects(remote.ask("dispatch", { retryAfter: 1 }), /retry does not follow a failed attempt/u);
  assert.deepEqual(await remote.ask("dispatch"), { ...FAILED, attempt: 1 });
  assert.deepEqual(await remote.ask("dispatch"), { ...FAILED, attempt: 1 });
  assert.deepEqual(await remote.ask("dispatch", { retryAfter: 1 }), { ...DONE, attempt: 2 });
  assert.deepEqual(await remote.ask("dispatch", { retryAfter: 1 }), { ...DONE, attempt: 2 });
  assert.deepEqual(remote.calls.map(call => call.request.attempt), [1, 2]);
});

void test("a completed attempt cannot be retried", async context => {
  const remote = await gateway(context, () => ({ stepResult: DONE }));
  assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 });
  assert.deepEqual(await remote.ask("dispatch", undefined, { ...RESTART, approvedImageId: undefined }), { ...DONE, attempt: 1 });
  await assert.rejects(remote.ask("dispatch", { retryAfter: 1 }), /retry does not follow a failed attempt/u);
  assert.deepEqual(remote.calls.map(call => call.request.attempt), [1]);
});

void test("dispatch cannot replace an interrupted cancel", async context => {
  const remote = await gateway(context, () => ({ stepResult: DONE }));
  const interrupt = () => { throw new Error("Program interrupted"); };
  await assert.rejects(remote.ask("dispatch", { report: interrupt }), /Program interrupted/u);
  await assert.rejects(remote.ask("cancel", { report: interrupt }), /Program interrupted/u);
  await assert.rejects(remote.ask("dispatch"), /attempt is still waiting/u);
  assert.equal((await readHostGatewaySteps(remote.environment))?.steps[0]?.action, "cancel");
  assert.deepEqual(remote.calls, []);
});

void test("an abort during a gateway step keeps its original reason", async context => {
  const remote = await gateway(context, () => undefined);
  const stop = new AbortController();
  const reason = new Error("Go back");
  await assert.rejects(remote.ask("dispatch", { signal: stop.signal, report: () => stop.abort(reason) }), error => error === reason);
  assert.deepEqual(remote.calls, []);
});

void test("gateway wait progress uses elapsed time from the injected clock", async context => {
  const remote = await gateway(context, (_call, turn) => ({ stepResult: turn === 1 ? { status: "running" } : DONE }));
  const lines: string[] = [];
  await remote.ask("dispatch", { report: line => { lines.push(line); } });
  assert.deepEqual(lines, ["Waiting for restart on new (0s).", "Waiting for restart on new (2s)."]);
});

void test("rollback can read a completed restart after a later step", async context => {
  const remote = await gateway(context, () => ({ stepResult: DONE }));
  assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 });
  assert.deepEqual(await remote.ask("dispatch", undefined, { ...RESTART, step: "check" }), { ...DONE, attempt: 2 });
  assert.deepEqual(await remote.ask("cancel"), { ...DONE, attempt: 1 });
  assert.deepEqual(remote.calls.map(({ request }) => [request.step, request.attempt]), [["restart", 1], ["check", 2]]);
});

void test("a new move starts its own attempt sequence", async context => {
  const remote = await gateway(context, () => ({ stepResult: DONE }));
  assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 });
  const runStartedAt = "2027-01-15T19:00:00.000Z";
  assert.deepEqual(await remote.ask("dispatch", undefined, { ...RESTART, runStartedAt }), { ...DONE, attempt: 1 });
  const saved = await readHostGatewaySteps(remote.environment);
  assert.deepEqual(saved?.steps.map(step => step.request.runStartedAt), [runStartedAt]);
  assert.equal(remote.calls.length, 2);
});

void test("an absent machine is named and its step keeps the attempt when it returns", async context => {
  let present = false;
  const remote = await gateway(context, () => present ? { stepResult: DONE } : undefined);
  await assert.rejects(remote.ask("dispatch"), (error: unknown) => {
    assert.ok(error instanceof MachineNotReached);
    assert.match(error.message, /Waiting for restart on new/u);
    assert.ok(error.cause instanceof MachineNotReached);
    assert.ok(error.cause.cause instanceof MachineNotReached);
    assert.match(error.cause.cause.message, /no answer/u);
    return true;
  });
  present = true;
  assert.deepEqual(await remote.ask("dispatch"), { ...DONE, attempt: 1 });
  assert.deepEqual(remote.calls.map(call => call.request.attempt), [1, 1, 1]);
});

void test("prepare facts must belong to the saved attempt and are available after resume", async context => {
  const request = { ...RESTART, step: "prepare-source", phase: "pre-open" } as const;
  const facts = { step: request.step, engineId: "engine", engineFreeBytes: 100, containers: [{ kind: "codex" as const, name: "codex-lb",
    volume: MODEL_GATEWAY_VOLUME_NAMES.codex, id: "1".repeat(64), imageBytes: 20, volumeBytes: 10, ports: [],
    digest: `codex-lb@sha256:${"2".repeat(64)}`, architecture: "arm64", createdByCairn: true }] };
  const remote = await gateway(context, (_call, turn) => ({ stepResult: DONE,
    prepareFacts: { attempt: turn === 1 ? 2 : 1, facts } }));
  await assert.rejects(remote.ask("dispatch", undefined, request), /facts do not fit the saved attempt/u);
  const expected = { ...DONE, attempt: 1, prepareFacts: { attempt: 1, facts } };
  assert.deepEqual(await remote.ask("dispatch", undefined, request), expected);
  assert.deepEqual(await remote.ask("dispatch", undefined, request), expected);
  assert.equal(remote.calls.length, 2);
});

void test("an unreadable attempt record blocks dispatch", async context => {
  const remote = await gateway(context, () => ({ stepResult: DONE }));
  const path = hostGatewayStepsPath(remote.environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "{");
  await assert.rejects(remote.ask("dispatch"), /Waiting for restart on new.*gateway-step-attempts\.json/u);
  assert.deepEqual(remote.calls, []);
});

const PAIR = { phase: RESTART.phase, number: ENTRY.number, recordAt: ENTRY.at, runStartedAt: ENTRY.at,
  old: RESTART.old, destination: RESTART.destination, receiverKey: "c".repeat(64) };
const IMAGE_PAIR = { phase: "pre-open", number: PAIR.number, recordAt: PAIR.recordAt, runStartedAt: PAIR.runStartedAt,
  old: PAIR.old, destination: PAIR.destination,
  image: { imageId: `sha256:${"a".repeat(64)}`, planDigest: "b".repeat(64), receiverKey: "d".repeat(64) } } as const;
const UNKNOWN = { status: "failed", reason: "This gateway step attempt is unknown." } as const;

void test("gateway pair saves both numbered requests and resumes the saved key receiver first", async context => {
  const fixture = await program(context, async question => {
    if (question.stepCall?.request.step !== "restart") {
      const saved = (await readHostGatewaySteps(fixture.environment))?.steps.filter(step => step.request.step !== "restart");
      assert.deepEqual(saved?.map(({ request }) => [request.step, request.attempt, request.receiverKey]),
        [["unpack", 2, PAIR.receiverKey], ["pack", 1, PAIR.receiverKey]]);
      assert.equal(await gatewayStepPairDone(PAIR, fixture.environment), false);
      await assert.rejects(askGatewayStep("new", { action: "dispatch", request: RESTART }, fixture.environment, { clock: fixture.clock }),
        /another question is active/u);
    }
    return { ...answer(question, [ENTRY]), stepResult: DONE };
  });
  const { environment, clock, asked } = fixture;
  await askGatewayStep("new", { action: "dispatch", request: RESTART }, environment, { clock });
  for (const invalid of [{ phase: PAIR.phase, number: PAIR.number, recordAt: PAIR.recordAt, runStartedAt: PAIR.runStartedAt, old: PAIR.old, destination: PAIR.destination }, { ...PAIR, old: PAIR.destination }]) {
    await assert.rejects(askGatewayStepPair(invalid, "dispatch", environment, { clock }), /pair cannot start/u);
  }
  const stop = new AbortController();
  const reason = new Error("Go back");
  let writes = 0;
  const operations = { ...nodeConfigWriteOperations, commitReplacing: async (...args: Parameters<typeof nodeConfigWriteOperations.commitReplacing>) => {
    writes += 1;
    await nodeConfigWriteOperations.commitReplacing(...args);
  } };
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock, operations, signal: stop.signal, report: () => stop.abort(reason) }),
    error => error === reason);
  assert.equal(writes, 1);
  assert.equal(asked.length, 1);
  await askGatewayStepPair({ ...PAIR, receiverKey: "d".repeat(64) }, "dispatch", environment, { clock });
  assert.deepEqual(asked.slice(1).map(({ machine }) => machine), ["new", "old"]);
  assert.equal(await gatewayStepPairDone(PAIR, environment), true);
  assert.equal(await gatewayStepPairDone({ ...PAIR, runStartedAt: "2027-01-16T00:00:00Z" }, environment), false);
  const saved = (await readHostGatewaySteps(environment))!.steps;
  await saveHostGatewaySteps(saved.map(step => step.request.step === "unpack" ? { ...step, action: "cancel" } : step), environment);
  assert.equal(await gatewayStepPairDone(PAIR, environment), false);
});

void test("a pre-open pair saves both ends when image is explicitly undefined", async context => {
  const { environment, clock } = await program(context, question => ({ ...answer(question, []), stepResult: DONE }));
  const pair = { ...IMAGE_PAIR, image: undefined };
  await askGatewayStepPair(pair, "dispatch", environment, { clock });
  assert.equal(await gatewayStepPairDone(pair, environment), true);
});

void test("a gateway pair cannot save an end for a missing attempt", async context => {
  const fixture = await program(context, async question => {
    const { steps } = (await readHostGatewaySteps(fixture.environment))!;
    await saveHostGatewaySteps(steps.filter(step => step.machine !== question.machine), fixture.environment);
    return { ...answer(question, []), stepResult: DONE };
  });
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", fixture.environment, { clock: fixture.clock }), /saved gateway attempt is missing/u);
});

void test("gateway pair counts misses separately and leaves an unreachable attempt open for undo", async context => {
  const { environment, clock, asked } = await program(context, question => question.stepCall?.action === "cancel"
    ? { ...answer(question, [ENTRY]), stepResult: DONE } : undefined);
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock }), error =>
    error instanceof MachineNotReached && /unpack on new.*pack on old.*no answer/u.test(error.message));
  assert.deepEqual(asked.map(({ machine }) => machine), ["new", "old", "new"]);
  const saved = (await readHostGatewaySteps(environment))?.steps;
  assert.deepEqual(saved?.map(step => step.finished), [undefined, undefined]);
  const dispatches = asked.map(({ stepCall }) => stepCall);
  await askGatewayStepPair(PAIR, "cancel", environment, { clock });
  assert.deepEqual(asked.slice(3).map(({ stepCall }) => stepCall), [dispatches[1], dispatches[0]].map(call => ({ ...call, action: "cancel" })));
});

void test("a saved gateway failure keeps its reason and never starts its partner on resume", async context => {
  const { environment, clock, asked } = await program(context, question => ({ ...answer(question, [ENTRY]), stepResult: FAILED }));
  for (const resume of [false, true]) {
    await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock }), /unpack on new.*The restart failed/u);
    assert.equal(asked.length, 1, resume ? "resume made no question" : "first failure ended the pair");
  }
});

void test("a saved pack failure prevents dispatch of the unfinished unpack on resume", async context => {
  let resumed = false;
  const { environment, clock, asked } = await program(context, question => {
    assert.equal(resumed, false, "resume asked a machine despite the saved pack failure");
    return { ...answer(question, [ENTRY]), stepResult: question.machine === "old" ? FAILED : { status: "running" } };
  });
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock }), /pack on old.*unpack on new did not finish.*The restart failed/u);
  const saved = await readHostGatewaySteps(environment);
  assert.deepEqual(saved?.steps.map(step => step.finished?.result), [undefined, FAILED]);
  resumed = true;
  asked.length = 0;
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock }), /pack on old.*unpack on new did not finish.*The restart failed/u);
  assert.equal(asked.length, 0);
});

void test("gateway pair undo reports errors from both machines", async context => {
  const { environment, clock } = await program(context, ({ question, machine }) => ({ question, machine, failed: `Cannot cancel on ${machine}.` }));
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock }), /Cannot cancel on new/u);
  await assert.rejects(askGatewayStepPair(PAIR, "cancel", environment, { clock }),
    /Cancelling pack on old: Cannot cancel on old\.[\s\S]*Cancelling unpack on new: Cannot cancel on new\./u);
});

for (const destination of ["silent", "still cleaning"] as const) void test(`gateway pair undo bounds a ${destination} destination and still requires the old side`, async context => {
  let reachable = false;
  let destinationStarted: number | undefined;
  const { environment, clock, asked } = await program(context, (question, elapsed) => {
    if (question.machine === "old") return reachable ? { ...answer(question, [ENTRY]), stepResult: UNKNOWN } : undefined;
    if (question.stepCall?.action === "cancel") destinationStarted ??= elapsed;
    if (destinationStarted !== undefined && elapsed > destinationStarted + 2 * MOVE_ANSWER_WITHIN_MILLISECONDS) {
      return { ...answer(question, [ENTRY]), stepResult: DONE };
    }
    return destination === "silent" ? undefined : { ...answer(question, [ENTRY]), stepResult: { status: "running" } };
  });
  await askGatewayStepPair(PAIR, "cancel", environment, { clock });
  assert.equal(await readHostGatewaySteps(environment), undefined);
  assert.equal(asked.length, 0);
  await assert.rejects(askGatewayStepPair(PAIR, "dispatch", environment, { clock }), MachineNotReached);
  asked.length = 0;
  const lines: string[] = [];
  await assert.rejects(askGatewayStepPair(PAIR, "cancel", environment, { clock, report: line => lines.push(line) }), /Cancelling pack on old/u);
  assert.equal(asked[0]?.machine, "old");
  assert.ok(asked.some(question => question.machine === "new"));
  const timeoutReason = `new: cancellation did not finish within ${String(2 * MOVE_ANSWER_WITHIN_MILLISECONDS / 1_000)} seconds`;
  assert.ok(lines.includes(timeoutReason));
  assert.equal(clock.now(), destinationStarted! - 1_000 + 2 * MOVE_ANSWER_WITHIN_MILLISECONDS);
  const saved = (await readHostGatewaySteps(environment))?.steps;
  assert.equal(saved?.find(step => step.machine === "old")?.finished, undefined);
  assert.deepEqual(saved?.find(step => step.machine === "new")?.finished?.result, { status: "failed", reason: timeoutReason });
  reachable = true;
  await askGatewayStepPair(PAIR, "cancel", environment, { clock });
  assert.deepEqual((await readHostGatewaySteps(environment))?.steps.find(step => step.machine === "old")?.finished?.result, UNKNOWN);
});

void test("rollback after open uses the saved image trial and waits for the old install lock after an unknown cancel", async context => {
  let unpackTurns = 0;
  let release: (() => void) | undefined;
  const fixture = await program(context, async question => {
    const call = question.stepCall!;
    if (call.request.phase === "pre-open") {
      assert.equal(call.action, "dispatch");
      return { ...answer(question, []), stepResult: DONE };
    }
    if (call.action === "cancel") return { ...answer(question, [ENTRY]), stepResult: UNKNOWN };
    if (call.request.step === "unpack") return { ...answer(question, [ENTRY]), stepResult: unpackTurns++ === 0 ? { status: "running" } : FAILED };
    const lock = await tryTakeRunLock(resolveInstallLockPath({ HOME: join(fixture.environment.HOME, "old") }), "cairn pack");
    assert.equal(lock.kind, "held");
    release = () => lock.lock.release();
    return { ...answer(question, [ENTRY]), stepResult: { status: "running" } };
  });
  context.after(() => release?.());
  const { environment, clock } = fixture;
  const host = localRecordCopy("host", environment);
  const old = localRecordCopy("old", { HOME: join(environment.HOME, "old") });
  const destination = localRecordCopy("new", { HOME: join(environment.HOME, "new") });
  let running = false;
  const pairStep = (pair: typeof PAIR | typeof IMAGE_PAIR) => ({
    name: pair.phase === "pre-open" ? "image-pair" : "gateway-pair",
    isDone: () => gatewayStepPairDone(pair, environment),
    run: () => askGatewayStepPair(pair, "dispatch", environment, { clock }),
    undo: () => askGatewayStepPair(pair, "cancel", environment, { clock }),
  });
  const steps = roleMoveSteps({
    copies: { host, old, new: destination }, reference: ENTRY, entry: () => Promise.resolve(ENTRY),
    prepare: [pairStep(IMAGE_PAIR)], move: [pairStep(PAIR)], start: [],
    isOldRunning: () => Promise.resolve(running), isOldGivenUp: () => Promise.resolve(false),
    startOldAgain: () => { running = true; return Promise.resolve(); }, forgetPlan: () => Promise.resolve(), report: () => undefined,
  });
  const run = "role-move";
  await openProgramRun({ run, id: "gateways-7", steps: steps.map(({ name }) => name) }, environment);
  const resume = () => continueProgramRun({ run, environment, steps });
  assert.equal(await resume(), "again");
  assert.equal(running, false);
  release?.();
  release = undefined;
  assert.equal(await resume(), "went-back");
  assert.equal(running, true);
  const journal = await readProgramRun(run, environment);
  assert.equal(journal.kind, "run");
  assert.match(journal.run.reason ?? "", /unpack on new.*The restart failed/u);
  assert.equal((await host.read()).at(-1)?.outcome, "went-back");
});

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

void test("an answer written during the last wait still counts", async context => {
  const { copy, clock, asked } = await program(context, (question, elapsed) =>
    elapsed === MOVE_ANSWER_WITHIN_MILLISECONDS ? answer(question, [ENTRY]) : undefined);
  await assert.doesNotReject(async () => assert.deepEqual(await copy.read(), [ENTRY]));
  assert.equal(clock.now(), MOVE_ANSWER_WITHIN_MILLISECONDS);
  assert.equal(asked.length, 1);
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
