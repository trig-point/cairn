import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { SessionBudget } from "../src/windows-atomic-budget.ts";
import { decodeStaged, directoryAbsent, verifyStaged } from "../src/windows-atomic-staged.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { acknowledge, authenticate, buildGuardian, feedSecret, sendBudget, sendLaunch, startGuardian, within, type BuiltGuardian, type Guardian } from "./support/atomic-session-harness.mts";

const onWindows = { skip: process.platform === "win32" ? false : "needs a Windows job object", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
const BUDGET: SessionBudget = { runMs: 20_000, callerRemainingMs: 20_000, graceMs: 10_000 };

let production: BuiltGuardian | undefined;
const live = new Set<ChildProcess>();
// The guardian names its staged folder by its long spelling; tmpdir() can be an 8.3 short spelling.
const scratch = join(realpathSync.native(tmpdir()), `cairn-staged-${randomUUID()}`);

before(async () => {
  mkdirSync(scratch, { recursive: true });
  if (process.platform === "win32") production = await buildGuardian();
});

after(async () => {
  const stopping: Promise<unknown>[] = [];
  for (const child of live) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    stopping.push(new Promise((resolve) => child.once("exit", resolve)));
    child.kill();
  }
  await Promise.all(stopping);
  await production?.dispose();
  rmSync(scratch, { recursive: true, force: true });
});

function launch(): Guardian {
  assert.ok(production, "the guardian was built");
  const guardian = startGuardian(production.executable);
  live.add(guardian.child);
  return guardian;
}

const field = (text: string): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.byteLength);
  return Buffer.concat([length, bytes]);
};

void test("a staged path that is a link, a different directory or not under its parent is refused", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = launch();
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  const { staged } = await sendBudget(run.link, BUDGET, origin, context.signal, { accept: false });
  assert.equal(staged, undefined);
  const frame = await run.link.receive(context.signal);
  const real = decodeStaged(frame.payload);
  await verifyStaged(real);
  const link = join(scratch, "link");
  symlinkSync(real.path, link, "junction");
  const other = join(scratch, "other");
  mkdirSync(other);
  await assert.rejects(verifyStaged({ path: link, parent: real.parent }), /plain directory|resolves elsewhere/u, "a junction to the real directory");
  await assert.rejects(verifyStaged({ path: other, parent: real.parent }), /under its parent/u, "a real directory somewhere else");
  await assert.rejects(verifyStaged({ path: real.path, parent: scratch }), /under its parent/u, "the right directory under the wrong parent");
  rmdirSync(link);
  const ack = Buffer.alloc(8);
  ack.writeBigUInt64LE(frame.sequence);
  run.link.send("staged-ack", ack);
  sendLaunch(run.link);
  const terminal = await run.link.receive(context.signal);
  await acknowledge(run.link, terminal);
  assert.equal(await within(context.signal, guardian.exit), 0);
});

void test("a staged frame outside its shape is refused, and only a missing path counts as absent", async () => {
  const good = Buffer.concat([field("C:\\run"), field("C:\\parent")]);
  assert.deepEqual(decodeStaged(good), { path: "C:\\run", parent: "C:\\parent" });
  const bad: readonly Buffer[] = [
    Buffer.alloc(0), good.subarray(0, 3), good.subarray(0, good.byteLength - 1), Buffer.concat([good, Buffer.from([0])]),
    Buffer.concat([field(""), field("C:\\parent")]), Buffer.concat([field("C:\\run"), Buffer.concat([Buffer.from([2, 0, 0, 0]), Buffer.from([0xc3, 0x28])])]),
  ];
  for (const payload of bad) assert.throws(() => decodeStaged(payload), Error, payload.toString("hex"));
  const file = join(scratch, "present.txt");
  writeFileSync(file, "x");
  assert.equal(await directoryAbsent(join(scratch, "never-made")), true);
  assert.equal(await directoryAbsent(file), false);
  await assert.rejects(directoryAbsent(`${scratch}\0nul`), "an unreadable path is not an absence");
});
