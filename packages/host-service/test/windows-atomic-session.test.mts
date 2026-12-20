import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { connect, createServer } from "node:net";
import test, { after, before, type TestContext } from "node:test";
import { nativeBounds, type SessionBudget } from "../src/windows-atomic-budget.ts";
import { encodeBudgetPayload, FRAME_KINDS } from "../src/windows-atomic-frame.ts";
import { ownerProof, verifyOwnerProof } from "../src/windows-atomic-proof.ts";
import { ATOMIC_SESSION_SOURCE } from "../src/windows-atomic-session.ts";
import { terminalAck } from "../src/windows-atomic-terminal.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import {
  acknowledge, authenticate, buildGuardian, feedSecret, openLink, pipePath, PROTOCOL, sendBudget, startGuardian, within,
  holdEvent, type BuiltGuardian, type Guardian, type Hello,
} from "./support/atomic-session-harness.mts";

const onWindows = { skip: process.platform === "win32" ? false : "needs a Windows process and named pipe", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
const BUDGET: SessionBudget = { runMs: 20_000, callerRemainingMs: 20_000, graceMs: 10_000 };

let production: BuiltGuardian | undefined;
let shortBootstrap: BuiltGuardian | undefined;
let late: BuiltGuardian | undefined;
let longBootstrap: BuiltGuardian | undefined;
const live = new Set<ChildProcess>();

before(async () => {
  if (process.platform !== "win32") return;
  production = await buildGuardian();
  shortBootstrap = await buildGuardian([["BootstrapMilliseconds = 30000", "BootstrapMilliseconds = 1500"]]);
  late = await buildGuardian([["if (CairnAtomicGuardian.Now >= bootstrapUntil) return 1;\n          byte[] bound", "if (CairnAtomicGuardian.Now + 3600000 >= bootstrapUntil) return 1;\n          byte[] bound"]]);
  // Report the deadline only when the wait expires, and drain both frames before closing the pipe.
  longBootstrap = await buildGuardian([
    ["BootstrapMilliseconds = 30000", "BootstrapMilliseconds = 3600000"],
    ['if (!acknowledged.WaitOne((int)CairnAtomicGuardian.RemainingAt(until, CairnAtomicGuardian.Now)) || acknowledgement == null) throw new Exception("terminal acknowledgement is missing");',
      `if (!acknowledged.WaitOne((int)CairnAtomicGuardian.RemainingAt(until, until)) || acknowledgement == null) {
        CairnFrame.Write(owner, CairnFrame.Fault, run, Sent++, System.Text.Encoding.UTF8.GetBytes(until.ToString(System.Globalization.CultureInfo.InvariantCulture)));
        ((System.IO.Pipes.NamedPipeServerStream)owner).WaitForPipeDrain();
        throw new Exception("terminal acknowledgement is missing");
      }`],
  ]);
});

after(async () => {
  await Promise.all(Array.from(live, async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  }));
  await Promise.all([production, shortBootstrap, late, longBootstrap].map(async (built) => built?.dispose()));
});

function launch(built: BuiltGuardian | undefined, options: Parameters<typeof startGuardian>[1] = {}): Guardian {
  assert.ok(built, "the guardian was built");
  const guardian = startGuardian(built.executable, options);
  live.add(guardian.child);
  return guardian;
}

const absent = (run: string): Promise<boolean> => new Promise((resolve) => {
  const attempt = connect(pipePath(run));
  attempt.once("connect", () => { attempt.destroy(); resolve(false); });
  attempt.once("error", () => resolve(true));
});

async function reachTerminal(context: TestContext, built = production) {
  const origin = Math.floor(performance.now());
  const guardian = launch(built);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  const sent = await sendBudget(run.link, BUDGET, origin, context.signal);
  const terminal = await run.link.receive(context.signal);
  assert.equal(terminal.kind, "terminal");
  return { guardian, secret, run, sent, terminal };
}

// Written out by hand: a swapped pair round-trips inside each language and only breaks on the wire.
const KIND_TABLE: readonly (readonly [name: string, code: number])[] = [
  ["server-hello", 1], ["client-proof", 2], ["server-proof", 3], ["budget", 4], ["budget-bound", 5],
  ["staged", 6], ["staged-ack", 7], ["terminal", 8], ["terminal-ack", 9], ["fault", 10],
  ["launch", 11], ["ready", 12], ["request", 13], ["armed", 14], ["complete", 15], ["next", 16], ["end-input", 17], ["cancel", 18], ["permit", 19], ["resumed", 20],
];

void test("the native and TypeScript frame codes match the hand-written table", () => {
  const frameClass = ATOMIC_SESSION_SOURCE.slice(ATOMIC_SESSION_SOURCE.indexOf("public static class CairnFrame"));
  const declared = /public const byte ([^;]+);/u.exec(frameClass)?.[1];
  assert.ok(declared, "the C# kind constants");
  const csharp = declared.split(",").map((pair) => {
    const [name, code] = pair.split("=").map((part) => part.trim());
    return [(name ?? "").replace(/(?<!^)([A-Z])/gu, "-$1").toLowerCase(), Number(code)] as const;
  });
  assert.deepEqual([...csharp].sort((left, right) => left[1] - right[1]), KIND_TABLE);
  assert.deepEqual(Object.entries(FRAME_KINDS).sort((left, right) => left[1] - right[1]), KIND_TABLE);
  assert.ok(frameClass.includes("body[1] < 1 || body[1] > Resumed"), "the C# range check covers exactly the table");
});

void test("a healthy exchange binds the owner, derives the bounds from the transfer, delivers the terminal frame and exits 0 on the exact acknowledgement", onWindows, async (context) => {
  const { guardian, secret, run, sent, terminal } = await reachTerminal(context);
  assert.deepEqual([run.hello.guardianPid, run.hello.ownerPid], [guardian.child.pid, process.pid]);
  assert.equal(run.serverProof.kind, "server-proof");
  assert.equal(verifyOwnerProof("server", secret, run.transcript, run.serverProof.payload), true);
  assert.equal(sent.bound.nativeOrigin, run.hello.nativeOrigin);
  const { nativeOrigin, ...derived } = sent.bound;
  assert.deepEqual(derived, nativeBounds(nativeOrigin, sent.transfer));
  assert.equal(terminal.payload.byteLength, 14);
  assert.equal(terminal.payload[13], 1, "the run directory was removed");
  assert.equal(terminal.payload[0], 0, "the supervisor drained its job and exited by itself");
  assert.equal(terminal.payload.readUInt32LE(9), 0, "the worker exit status");
  const cleanupUntil = Number(terminal.payload.readBigUInt64LE(1));
  assert.ok(cleanupUntil > sent.bound.nativeOrigin && cleanupUntil <= sent.bound.maxCleanupUntil, "latched inside the run window");
  await acknowledge(run.link, terminal);
  assert.equal(await within(context.signal, guardian.exit), 0);
  assert.equal(await absent(guardian.run), true, "the pipe is gone with the guardian");
});

void test("a terminal frame never acknowledged ends the guardian at its shortened cutoff, with the bootstrap deadline an hour away", onWindows, async (context) => {
  const { guardian, run, terminal } = await reachTerminal(context, longBootstrap);
  const expiry = await run.link.receive(context.signal);
  assert.deepEqual([expiry.kind, expiry.payload.toString()], ["fault", String(terminal.payload.readBigUInt64LE(1) - 500n)]);
  assert.equal(await within(context.signal, guardian.exit), 1);
});

void test("a budget that reaches the guardian after its bootstrap deadline never gets a bound or a terminal frame", onWindows, async (context) => {
  const guardian = launch(late);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const { link } = await authenticate(guardian, secret, context.signal);
  link.send("budget", encodeBudgetPayload({ runRemaining: 20_000, callerRemaining: 20_000, bootstrapRemaining: 10_000, graceMs: 1_000 }));
  await assert.rejects(link.receive(context.signal), /closed/u, "no frame, so no success path");
  assert.equal(await within(context.signal, guardian.exit), 1);
});

void test("an acknowledgement with the wrong digest, sequence or size is refused with a failure exit", onWindows, async (context) => {
  const tamper: readonly (readonly [string, (payload: Buffer) => Buffer])[] = [
    ["digest", (payload) => Buffer.concat([payload.subarray(0, 8), Buffer.alloc(32, 7)])],
    ["sequence", (payload) => { const copy = Buffer.from(payload); copy.writeBigUInt64LE(99n, 0); return copy; }],
    ["size", (payload) => payload.subarray(0, 39)],
  ];
  for (const [name, change] of tamper) {
    const { guardian, run, terminal } = await reachTerminal(context);
    run.link.send("terminal-ack", change(terminalAck(terminal, run.link.nextSequence).payload));
    assert.equal(await within(context.signal, guardian.exit), 1, name);
  }
});

void test("a proof from the wrong role or the wrong secret is refused before the guardian answers", onWindows, async (context) => {
  for (const deviation of [{ role: "server" as const }, { proofSecret: randomBytes(32) }]) {
    const guardian = launch(production);
    const secret = randomBytes(32);
    feedSecret(guardian, secret);
    await assert.rejects(authenticate(guardian, secret, context.signal, deviation), /closed/u, JSON.stringify(Object.keys(deviation)));
    assert.equal(await within(context.signal, guardian.exit), 1);
  }
});

void test("a proof recorded from one session does not open another", onWindows, async (context) => {
  const first = launch(production);
  const firstSecret = randomBytes(32);
  feedSecret(first, firstSecret);
  const recorded = await authenticate(first, firstSecret, context.signal);
  const replay = launch(production);
  feedSecret(replay, firstSecret);
  const link = await openLink(replay.run, context.signal);
  await link.receive(context.signal);
  link.send("client-proof", Buffer.concat([recorded.transcript.clientChallenge, ownerProof("client", firstSecret, recorded.transcript)]));
  await assert.rejects(link.receive(context.signal), /closed/u);
  assert.equal(await within(context.signal, replay.exit), 1);
  recorded.link.socket.destroy();
});

void test("a pipe client that is not the named owner is refused before any frame is sent", onWindows, async (context) => {
  const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  live.add(owner);
  assert.ok(owner.pid !== undefined, "the owner started");
  const guardian = launch(production, { ownerPid: owner.pid });
  feedSecret(guardian, randomBytes(32));
  const link = await openLink(guardian.run, context.signal);
  await assert.rejects(link.receive(context.signal), /closed/u);
  assert.equal(await within(context.signal, guardian.exit), 1);
  owner.kill();
});

/** Waits until the guardian has created its pipe, without connecting, so no client can end it by breaking the pipe. */
async function pipeListed(run: string, signal: AbortSignal): Promise<void> {
  const ceiling = AbortSignal.any([signal, AbortSignal.timeout(HOST_SERVICE_TEST_HANG_CEILING_MS)]);
  const name = `cairn-atomic-${run}-owner`;
  while (!readdirSync("\\\\.\\pipe\\").includes(name)) {
    ceiling.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

void test("the guardian ends with a failure exit when its owner dies while it waits for the pipe client, and leaves no pipe", onWindows, async (context) => {
  const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  live.add(owner);
  assert.ok(owner.pid !== undefined, "the owner started");
  const guardian = launch(longBootstrap, { ownerPid: owner.pid });
  feedSecret(guardian, randomBytes(32));
  await pipeListed(guardian.run, context.signal);
  owner.kill();
  assert.equal(await within(context.signal, guardian.exit), 1);
  assert.equal(await absent(guardian.run), true);
});

void test("bootstrap input that is empty, truncated or held open ends the guardian with a failure exit and no pipe", onWindows, async (context) => {
  for (const bytes of [Buffer.alloc(0), randomBytes(31)]) {
    const guardian = launch(production);
    guardian.child.stdin.end(bytes);
    assert.equal(await within(context.signal, guardian.exit), 1, `${String(bytes.byteLength)} bytes`);
    assert.equal(await absent(guardian.run), true);
  }
  const held = launch(shortBootstrap);
  held.child.stdin.on("error", () => undefined);
  assert.equal(await within(context.signal, held.exit), 1, "held open past the bootstrap ceiling");
  assert.equal(await absent(held.run), true);
});

void test("a budget outside its limits is refused with a failure exit and no bound frame", onWindows, async (context) => {
  const refused: readonly (readonly [string, [run: number, caller: number, bootstrap: number, grace: number]])[] = [
    ["grace 3", [10_000, 10_000, 10_000, 3]], ["grace 10001", [10_000, 10_000, 10_000, 10_001]], ["run over 7200000", [7_200_001, 10_000, 10_000, 1_000]],
    ["run zero", [0, 10_000, 10_000, 1_000]], ["caller zero", [10_000, 0, 10_000, 1_000]], ["bootstrap zero", [10_000, 10_000, 0, 1_000]],
    ["bootstrap over 30000", [100_000, 100_000, 30_001, 1_000]], ["bootstrap over run", [5_000, 10_000, 6_000, 1_000]], ["bootstrap over caller", [10_000, 5_000, 6_000, 1_000]],
  ];
  for (const [name, [runRemaining, callerRemaining, bootstrapRemaining, graceMs]] of refused) {
    const guardian = launch(production);
    const secret = randomBytes(32);
    feedSecret(guardian, secret);
    const { link } = await authenticate(guardian, secret, context.signal);
    link.send("budget", encodeBudgetPayload({ runRemaining, callerRemaining, bootstrapRemaining, graceMs }));
    await assert.rejects(link.receive(context.signal), /closed/u, name);
    assert.equal(await within(context.signal, guardian.exit), 1, name);
  }
});

void test("a named event that already exists ends the guardian before it opens its pipe", onWindows, async (context) => {
  for (const kind of ["shutdown", "cancel"]) {
    const run = randomUUID();
    const holder = await holdEvent(`Local\\${run}-${kind}`, context.signal);
    live.add(holder);
    const guardian = launch(production, { run });
    feedSecret(guardian, randomBytes(32));
    assert.equal(await within(context.signal, guardian.exit), 1, kind);
    assert.equal(await absent(run), true, kind);
    holder.stdin.end("\n");
  }
});

void test("a pipe name already taken by another process ends the guardian, and the squatter is never connected to", onWindows, async (context) => {
  const run = randomUUID();
  let connections = 0;
  const squatter = createServer(() => { connections += 1; });
  await within(context.signal, new Promise<void>((resolve) => squatter.listen(pipePath(run), resolve)));
  try {
    const guardian = launch(production, { run });
    feedSecret(guardian, randomBytes(32));
    assert.equal(await within(context.signal, guardian.exit), 3, "the guardian's own refusal to create the pipe, not the watchdog");
    assert.equal(connections, 0);
  } finally {
    squatter.close();
  }
});

/** Built byte by byte from the written design, without using the code under test. */
function independentServerProof(secret: Buffer, run: string, hello: Hello, clientChallenge: Buffer): Buffer {
  const field = (value: Buffer): Buffer => Buffer.concat([u32(value.byteLength), value]);
  const u32 = (value: number): Buffer => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
  const u64 = (value: bigint): Buffer => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
  const identity = (pid: number, birth: bigint): Buffer => Buffer.concat([u32(pid), u64(birth)]);
  const transcript = Buffer.concat([
    field(Buffer.from("cairn-atomic-owner-server-v1", "ascii")), field(Buffer.from(PROTOCOL, "utf8")), field(Buffer.from(run, "ascii")),
    field(identity(hello.ownerPid, hello.ownerBirth)), field(identity(hello.guardianPid, hello.guardianBirth)),
    field(u64(BigInt(hello.nativeOrigin))), field(hello.serverChallenge), field(clientChallenge),
  ]);
  return createHmac("sha256", secret).update(transcript).digest();
}

void test("the transcript the guardian proves over is the one Node builds from its hello", onWindows, async (context) => {
  const guardian = launch(production);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const { hello, transcript, serverProof } = await authenticate(guardian, secret, context.signal);
  assert.deepEqual(serverProof.payload, independentServerProof(secret, guardian.run, hello, transcript.clientChallenge));
  assert.equal(hello.ownerBirth > 0n && hello.guardianBirth > 0n, true);
  assert.equal(hello.serverChallenge.byteLength, 32);
  guardian.child.kill();
});
