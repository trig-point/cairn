import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { HostRecordEntry } from "@cairn/contract/host-record";
import { readRecordEntries, saveRecordCopy } from "@cairn/contract/host-record";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { resolveRoleMoveLockPath, tryTakeRunLock } from "@cairn/host-service";
import { createMoveRecordReporter, followMoveEnd } from "../src/move-record-reporter.ts";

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
  const before = (await member.answer(ask)).receiverKey;
  assert.match(before ?? "", /^[a-f0-9]{64}$/u);
  assert.ok(member.receiverKey(before!)?.privateKey);
  assert.equal((await member.answer(ask)).receiverKey, before);
  const restarted = createMoveRecordReporter(environment);
  assert.equal(restarted.receiverKey(before!), undefined);
  const after = (await restarted.answer(ask)).receiverKey;
  assert.notEqual(after, before);
  assert.notEqual((await restarted.answer({ ...ask, question: 2 })).receiverKey, after);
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
