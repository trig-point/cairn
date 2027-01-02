import { GatewayPrepareRefusal } from "../src/gateway-prepare-child.ts";
import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { gatewayRestartPath, MOVE_SEAL_KEY_BYTES, type GatewayRestartState } from "@cairn/contract/host-move";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { gatewayRoleSavedPath } from "@cairn/contract/gateway-move-state";
import type { HostRecordEntry } from "@cairn/contract/host-record";
import { readRecordEntries, resolveHostRecordPaths, saveRecordCopy } from "@cairn/contract/host-record";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, resolveRoleMoveLockPath, tryTakeRunLock } from "@cairn/host-service";
import { createMoveRecordReporter, followMoveEnd, gatewayStepParticipant } from "../src/move-record-reporter.ts";

async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-move-member-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  return { environment, member: createMoveRecordReporter(environment) };
}

void test("a member confirms each question from its own saved copy", async (context) => {
  const { environment, member } = await machine(context);
  const save = { role: "host", number: 2 } as const;
  const open: HostRecordEntry = { ...save, machine: "new", previousMachine: "old", outcome: "open", how: "button", by: "operator", at: "2026-12-29T12:00:00Z" };
  const started = { ...open, outcome: "started" } as const;
  assert.deepEqual(await member.answer({ question: 1, save, entries: [open] }), { question: 1, entries: [open] });
  assert.deepEqual(await readRecordEntries(environment), [open]);
  assert.deepEqual(await member.answer({ question: 2, save, entries: [started] }), { question: 2, entries: [started] });
  assert.deepEqual(await readRecordEntries(environment), [started]);
  assert.match((await member.answer({ question: 3, save, entries: [open] })).failed ?? "", /record/u);
  assert.deepEqual(await readRecordEntries(environment), [started]);
  assert.match((await member.answer({ question: 4, save })).failed ?? "", /didn't send/u);
  const finishing = await tryTakeRunLock(resolveRoleMoveLockPath(environment));
  assert.equal(finishing.kind, "held");
  const done = { ...started, outcome: "done" } as const;
  try {
    assert.match((await member.answer({ question: 5, save, entries: [started] })).failed ?? "", /lock/u);
    await saveRecordCopy([done], save, environment);
  } finally { finishing.lock.release(); }
  assert.match((await member.answer({ question: 6, save, entries: [started] })).failed ?? "", /record/u);
  assert.deepEqual(await readRecordEntries(environment), [done]);
});

void test("a heartbeat cannot write while a rollback reason is being saved", async (context) => {
  const { environment, member } = await machine(context);
  const open = { role: "gateways", number: 2, machine: "new", previousMachine: "old", outcome: "open",
    how: "button", by: "operator", at: "2026-12-29T12:00:00Z" } as const;
  await member.answer({ question: 1, save: open, entries: [open] });
  const ended = { role: open.role, number: open.number, machine: open.machine, at: open.at, outcome: "went-back" } as const;
  const holding = await tryTakeRunLock(resolveRoleMoveLockPath(environment));
  assert.equal(holding.kind, "held");
  const backed = { ...open, outcome: "went-back", reason: "The copy failed." } as const;
  try {
    assert.equal(await followMoveEnd(ended, environment, "new"), false);
    assert.deepEqual(await readRecordEntries(environment), [open]);
    await saveRecordCopy([backed], open, environment);
  } finally { holding.lock.release(); }
  assert.equal(await followMoveEnd(ended, environment, "new"), false);
  assert.deepEqual(await readRecordEntries(environment), [backed]);
});

void test("a receiver makes a new memory-only key on a new request or restart", async (context) => {
  const { environment, member } = await machine(context);
  const ask = { question: 1, save: null, makeKey: true } as const;
  const [first, repeated] = await Promise.all([member.answer(ask), member.answer(ask)]);
  const before = first.receiverKey;
  assert.ok(before && /^[a-f0-9]{64}$/u.test(before));
  assert.equal(repeated.receiverKey, before);
  const key = await member.receiverKey(before);
  assert.ok(key);
  const stop = new AbortController();
  const stopped = new Error("Read the receiver's public key.");
  let publicKey: Buffer | undefined;
  await assert.rejects(key.receive({
    record: { role: "gateways", number: 1, outcome: "open", receiverKey: before }, signal: stop.signal,
    dial: () => Promise.resolve({ received: Readable.from([]), close: () => undefined, send: bytes => {
      publicKey = bytes;
      stop.abort(stopped);
      return Promise.resolve();
    } }),
  }, ["image"], environment.HOME, () => assert.fail("No payload was sent.")), stopped);
  assert.equal(publicKey?.length, MOVE_SEAL_KEY_BYTES);
  assert.equal(createHash("sha256").update(publicKey).digest("hex"), before);
  const restarted = createMoveRecordReporter(environment);
  assert.equal(await restarted.receiverKey(before), undefined);
  const after = (await restarted.answer(ask)).receiverKey;
  assert.notEqual(after, before);
  assert.notEqual((await restarted.answer({ ...ask, question: 2 })).receiverKey, after);
  const racing = createMoveRecordReporter(environment);
  const [replaced, current] = await Promise.all([racing.answer(ask), racing.answer({ ...ask, question: 2 })]);
  assert.match(replaced.failed ?? "", /attempt was replaced/u);
  assert.equal(replaced.receiverKey, undefined);
  assert.ok(current.receiverKey && await racing.receiverKey(current.receiverKey));
  assert.deepEqual(await readRecordEntries(environment), []);
});

void test("a member reports a named install, a clear machine, and an unreadable lock separately", async (context) => {
  const { environment, member } = await machine(context);
  const path = resolveInstallLockPath(environment);
  const held = await tryTakeRunLock(path, "cairn install --role member");
  assert.equal(held.kind, "held");
  try {
    assert.deepEqual((await member.answer({ question: 1, save: null })).installing, { running: "cairn install --role member" });
  } finally { held.lock.release(); }
  assert.deepEqual((await member.answer({ question: 2, save: null })).installing, { running: null });
  await rm(path);
  await mkdir(path);
  assert.match(((await member.answer({ question: 3, save: null })).installing as { failed: string }).failed, /lock/u);
});

void test("a remote open respects the install lock and cannot reopen a local rollback", async (context) => {
  const { environment, member } = await machine(context);
  const open = { role: "gateways", number: 2, machine: "new", previousMachine: "old", outcome: "open",
    how: "button", by: "operator", at: "2026-12-29T12:00:00Z" } as const;
  const backed = { ...open, outcome: "went-back" } as const;
  const held = await tryTakeRunLock(resolveInstallLockPath(environment), "cairn model-gateway update");
  assert.equal(held.kind, "held");
  try {
    assert.match((await member.answer({ question: 1, save: open, entries: [open] })).failed ?? "", /update is running/u);
    assert.deepEqual(await readRecordEntries(environment), []);
    assert.deepEqual(await member.answer({ question: 2, save: open, entries: [backed] }), { question: 2, entries: [backed] });
    assert.match((await member.answer({ question: 3, save: open, entries: [open] })).failed ?? "", /update is running/u);
  } finally { held.lock.release(); }
  assert.match((await member.answer({ question: 4, save: open, entries: [open] })).failed ?? "", /went-back/u);
  assert.deepEqual(await readRecordEntries(environment), [backed]);
});

void test("the connector refuses to open a gateway move with a saved role plan", async context => {
  const { environment, member } = await machine(context);
  const open = { role: "gateways", number: 2, machine: "new", previousMachine: "old", outcome: "open",
    how: "button", by: "operator", at: "2026-12-29T12:00:00Z" } as const;
  const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  await writeConfigFileAtomically(resolveConfigFilePath(environment), JSON.stringify({ daemon: { nodeId: "new" } }), { replaceExisting: false }, writes);
  const path = gatewayRoleSavedPath(environment);
  await writeConfigFileAtomically(path, "{}", { replaceExisting: false }, writes);
  const ask = { question: 1, save: open, entries: [open] };
  assert.match((await member.answer(ask)).failed ?? "", /new has a saved gateway role plan.*--cleanup-gateways/u);
  assert.deepEqual(await readRecordEntries(environment), []);
  await rm(path);
  assert.deepEqual(await member.answer(ask), { question: 1, entries: [open] });
});

void test("gateway restart needs the exact durable result and an admitted replacement connector", async (context) => {
  const { environment } = await machine(context);
  const entry = { role: "gateways", number: 2, machine: "new", previousMachine: "old", outcome: "open",
    how: "button", by: "operator", at: "2026-12-29T12:00:00Z" } as const;
  await saveRecordCopy([entry], entry, environment);
  const request = { step: "restart", phase: "open", attempt: 2, number: entry.number, recordAt: entry.at,
    runStartedAt: entry.at, old: "old", destination: "new" } as const;
  const original = "7c812a83-3f63-4a7a-8345-1b91fe430e67";
  const replacement = "3e7e56a0-af2c-4357-9ebf-7443d372853d";
  let admitted = false;
  const participant = (connector: string) => gatewayStepParticipant(environment, "new", new AbortController().signal,
    () => Promise.reject(new Error("Polling cannot start a restart.")), connector, () => admitted);
  const ask = { question: 1, save: null, stepCall: { action: "poll", request } } as const;
  const path = gatewayRestartPath(environment);
  const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  const persist = (state: GatewayRestartState) =>
    writeConfigFileAtomically(path, JSON.stringify(state), { replaceExisting: true, flushFolder: true }, writes);
  const attempt = { request, connector: original, expiresAt: Date.parse("2099-01-01T00:00:00Z") };
  const next = participant(replacement);
  assert.equal((await next.answer(ask)).stepResult?.status, "failed");
  await persist({ version: 1, attempt: { ...attempt, request: { ...request, attempt: 1 } }, result: { status: "done" } });
  assert.equal((await next.answer(ask)).stepResult?.status, "failed");
  await persist({ version: 1, attempt, result: { status: "done" } });
  assert.equal((await next.answer(ask)).stepResult?.status, "running");
  admitted = true;
  assert.equal((await participant(original).answer(ask)).stepResult?.status, "running");
  assert.equal((await next.answer(ask)).stepResult?.status, "done");
  const registration = Promise.withResolvers<"detached">();
  const pending = { ...attempt, request: { ...request, attempt: 3 } };
  const nextCall = { action: "dispatch", request: { ...request, step: "check", attempt: 4 } } as const;
  let actionSeen: "inspect" | "cancel" | undefined;
  const dispatcher = gatewayStepParticipant(environment, "new", new AbortController().signal,
    () => registration.promise, replacement, () => admitted,
    async (observed, action) => {
      assert.deepEqual(observed, pending);
      actionSeen = action;
      if (action === "inspect") return "queued";
      await persist({ version: 1, attempt: pending, result: { status: "failed", reason: "Cancelled." } });
      return "settled";
    });
  await dispatcher.start({ action: "dispatch", request: pending.request });
  await persist({ version: 1, attempt: pending, result: { status: "running" } });
  registration.resolve("detached");
  const cancel = { action: "cancel", request: pending.request } as const;
  assert.deepEqual((await dispatcher.answer({ ...ask, stepCall: nextCall })).stepResult,
    { status: "failed", reason: "A gateway restart is still running." });
  assert.equal((await dispatcher.answer({ ...ask, stepCall: cancel })).stepResult?.status, "ready");
  await dispatcher.start(cancel);
  assert.equal(actionSeen, "cancel");
  assert.equal((await dispatcher.answer({ ...ask, stepCall: cancel })).stepResult?.status, "failed");
  assert.equal((await dispatcher.answer({ ...ask, stepCall: nextCall })).stepResult?.status, "ready");
  await persist({ version: 1, attempt: pending, result: { status: "running" } });
  const tick = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<number>();
  const inspected = Promise.withResolvers<"inspected">();
  let inspections = 0;
  const hung = Promise.withResolvers<"busy">();
  const slow = gatewayStepParticipant(environment, "new", new AbortController().signal, () => Promise.resolve(),
    replacement, () => admitted, () => { inspections++; inspected.resolve("inspected"); return hung.promise; }, {
      now: () => 0, wait: milliseconds => { waiting.resolve(milliseconds); return tick.promise; },
    });
  const cancelling = slow.answer({ ...ask, stepCall: cancel });
  const cancelResult = await Promise.race([cancelling.then(answer => answer.stepResult?.status), inspected.promise]);
  assert.equal(cancelResult, "ready");
  assert.equal(inspections, 0);
  const polling = slow.answer({ ...ask, stepCall: { ...cancel, action: "poll" } }, CONNECT_RETRY_BUDGET_MILLISECONDS / 2);
  assert.equal(await Promise.race([waiting.promise, polling]), CONNECT_RETRY_BUDGET_MILLISECONDS / 2 - 1_000);
  tick.resolve();
  assert.equal((await polling).stepResult?.status, "running");
  hung.resolve("busy");
  await writeFile(path, "{");
  assert.match((await next.answer(ask)).failed ?? "", /gateway-restart\.json/u);
});

void test("a busy restart can receive another cancel for the same attempt", async context => {
  const { environment } = await machine(context);
  const entry = { role: "gateways", number: 2, machine: "new", previousMachine: "old", outcome: "open",
    how: "button", by: "operator", at: "2026-12-29T12:00:00Z" } as const;
  await saveRecordCopy([entry], entry, environment);
  const request = { step: "restart", phase: "open", attempt: 1, number: entry.number, recordAt: entry.at,
    runStartedAt: entry.at, old: "old", destination: "new" } as const;
  const connector = "7c812a83-3f63-4a7a-8345-1b91fe430e67";
  const attempt = { request, connector, expiresAt: Date.parse("2099-01-01T00:00:00Z") };
  const writes = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  const persist = (result: GatewayRestartState["result"]) => writeConfigFileAtomically(gatewayRestartPath(environment),
    JSON.stringify({ version: 1, attempt, result }), { replaceExisting: true, flushFolder: true }, writes);
  const failed = { status: "failed", reason: "Cancelled." } as const;
  let busy = true;
  const participant = gatewayStepParticipant(environment, "new", new AbortController().signal, () => Promise.resolve(), connector, () => true,
    async (observed, action) => {
      assert.deepEqual(observed, attempt);
      assert.equal(action, "cancel");
      if (busy) return "busy";
      await persist(failed);
      return "settled";
    });
  const stepCall = { action: "cancel", request } as const;
  const ask = { question: 1, save: null, stepCall } as const;
  await persist({ status: "running" });
  assert.equal((await participant.answer(ask)).stepResult?.status, "ready");
  await participant.start(stepCall);
  assert.equal((await participant.answer({ ...ask, question: 2 })).stepResult?.status, "ready");
  busy = false;
  await participant.start(stepCall);
  assert.deepEqual((await participant.answer({ ...ask, question: 3 })).stepResult, failed);
});

void test("a completed prepare answers with facts only for its own attempt", async context => {
  const { environment } = await machine(context);
  const at = "2026-12-29T12:00:00Z";
  const request = { step: "prepare-destination", phase: "pre-open", attempt: 2, number: 1, recordAt: at,
    runStartedAt: at, old: "old", destination: "new" } as const;
  const facts = { step: request.step, engineFreeBytes: 1024, leftovers: [] } as const;
  const participant = gatewayStepParticipant(environment, "new", new AbortController().signal,
    () => Promise.resolve({ ...facts, leftovers: [] }), undefined, () => true);
  await participant.start({ action: "dispatch", request });
  const answer = (attempt: number) => participant.answer({ question: 1, save: null,
    stepCall: { action: "poll", request: { ...request, attempt } } });
  assert.deepEqual(await answer(2), { question: 1, entries: [], stepResult: { status: "done" }, prepareFacts: { attempt: 2, facts } });
  assert.equal((await answer(3)).prepareFacts, undefined);
});
void test("prepare errors keep local paths off the wire and preserve child refusals", async context => {
  const { environment } = await machine(context);
  const path = resolveHostRecordPaths(environment).recordPath;
  const at = "2026-12-29T12:00:00Z";
  const request = { step: "prepare-source", phase: "pre-open", attempt: 1, number: 1, recordAt: at,
    runStartedAt: at, old: "old", destination: "new" } as const;
  const ask = { question: 1, save: null, stepCall: { action: "poll", request } } as const;
  const fixed = "The gateway prepare failed. Check the connector log on that machine.";
  for (const error of [new Error(`spawn ${process.execPath} ENOENT`), new Error("The gateway prepare process did not finish.", { cause: new Error(path) }), new GatewayPrepareRefusal("The source gateway is unavailable.")]) {
    const logged: string[] = [];
    const participant = gatewayStepParticipant(environment, "old", new AbortController().signal, () => Promise.reject(error), undefined, () => true, undefined, undefined, line => { logged.push(line); });
    await participant.start({ action: "dispatch", request });
    assert.deepEqual((await participant.answer(ask)).stepResult, { status: "failed", reason: error instanceof GatewayPrepareRefusal ? error.message : fixed });
    await participant.answer(ask);
    assert.deepEqual(logged, [error.cause === undefined ? error.message : `${error.message} Cause: ${path}`]);
  }
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, "{", { mode: 0o600 });
  const participant = gatewayStepParticipant(environment, "old", new AbortController().signal, undefined, undefined, () => true);
  assert.deepEqual(await participant.answer(ask), { question: 1, failed: fixed });
});

void test("gateway transfer failures keep private values out of answers and diagnostics", async context => {
  const { environment, member } = await machine(context);
  const at = "2026-12-31T10:00:00.000Z", receiverKey = "a".repeat(64);
  const entry: HostRecordEntry = { role: "gateways", number: 1, machine: "new", previousMachine: "old", outcome: "open", how: "button", by: "operator", at, receiverKey };
  await member.answer({ question: 1, save: { role: "gateways", number: 1 }, entries: [entry] });
  const request = { step: "pack", phase: "open", attempt: 1, number: 1, old: "old", destination: "new", runStartedAt: at, recordAt: at, receiverKey } as const;
  const diagnostics: string[] = [];
  const secret = "OWNER_KEY=transfer-fixture-only";
  const stop = new AbortController();
  context.after(() => stop.abort());
  const { MovePipeCut, MovePipeRefused } = await import("@cairn/host-service/move-pipe-client");
  const coded = (code: string) => Object.assign(new Error(secret), { code });
  const cases = [
    ["busy lock", coded("GATEWAY_BUSY"), "Another command holds the gateway install lock."],
    ["Docker unreachable", coded("GATEWAY_DOCKER"), "Docker does not answer"],
    ["full disk", new Error(secret, { cause: coded("ENOSPC") }), "There is not enough space"],
    ["cut pipe", new MovePipeCut(secret), "The move connection was cut"],
    ["refused pipe", new MovePipeRefused(secret), "The host refused the move connection"],
    ["incomplete stop", coded("GATEWAY_HOLD"), "The saved source stop is missing"],
    ["leftover helper", coded("GATEWAY_LEFTOVER"), "A gateway helper may remain"],
    ["missing receiver", coded("MOVE_RECEIVER"), "The current move receiver is unavailable"],
    ["damaged data", coded("MOVE_DAMAGED"), "The gateway transfer data is damaged"],
    ["unknown error", new TypeError(secret), "Gateway transfer failed. Start a new move after going back."],
  ] as const;
  let failure: Error = new Error(secret);
  const steps = gatewayStepParticipant(environment, "old", stop.signal, () => Promise.reject(failure),
    undefined, () => true, undefined, undefined, line => diagnostics.push(line));
  for (const [index, [label, error, prefix]] of cases.entries()) await context.test(label, async () => {
    failure = error;
    const attempt = { ...request, attempt: index + 1 };
    await steps.start({ action: "dispatch", request: attempt });
    const poll = { question: 2, save: null, stepCall: { action: "poll", request: attempt } } as const;
    const answer = await steps.answer(poll);
    assert.ok(answer.stepResult?.status === "failed" && answer.stepResult.reason.startsWith(prefix), answer.stepResult?.status);
    await steps.answer(poll);
    assert.equal(diagnostics.length, index + 1);
    assert.equal(diagnostics.at(-1), `pack: ${answer.stepResult.reason}${error instanceof TypeError ? " (TypeError)" : ""}`);
    assert.equal(JSON.stringify({ answer, diagnostics }).includes(secret), false);
  });
});
