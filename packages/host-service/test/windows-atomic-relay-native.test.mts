import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { relayDiagnosticEdits } from "./support/atomic-relay-diagnostics.mts";
import { randomBytes } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { encodeFrame, MAX_FRAME_BYTES, type Frame } from "../src/windows-atomic-frame.ts";
import { requestPayload } from "../src/windows-atomic-request.ts";
import { directoryAbsent } from "../src/windows-atomic-staged.ts";
import { readAtomicTerminal } from "../src/windows-atomic-terminal.ts";
import { acceptStaged, acknowledge, authenticate, buildGuardian, feedSecret, sendBudget, sendLaunch, startGuardian, within, type BuiltGuardian } from "./support/atomic-session-harness.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

const native = { skip: process.platform === "win32" ? false : "requires Windows session pipes", timeout: ceiling };
const builds = new Map<string, BuiltGuardian>();
const echo = "$sourceStream=[Console]::OpenStandardInput();$targetStream=[Console]::OpenStandardOutput();$buffer=New-Object byte[] 65536;while(($count=$sourceStream.Read($buffer,0,$buffer.Length)) -gt 0){$targetStream.Write($buffer,0,$count);$targetStream.Flush()};[Console]::OpenStandardError().Write([byte[]](0,255,13,10),0,4)";
async function buildVariant(variant: string): Promise<BuiltGuardian> {
  const existing = builds.get(variant); if (existing !== undefined) return existing;
  let edits: readonly (readonly [string, string])[] = [];
  if (variant === "before-resume") edits = [["state = new RequestState(runUntil, launch.Payload[0] == 1, until, CairnAtomicGuardian.Now);", "state = new RequestState(runUntil, true, CairnAtomicGuardian.Now, CairnAtomicGuardian.Now);"]];
  else if (variant === "deadline") edits = [["state.Prepare(command.Payload, CairnAtomicGuardian.Now);", "state.Prepare(command.Payload, checked((long)CairnFrame.GetU64(command.Payload, 8)));"]];
  else if (variant === "queue") edits = [["forwarding.IsBackground = true; forwarding.Start();", "forwarding.IsBackground = true;"]];
  else assert.equal(variant, "real");
  const built = await buildGuardian([...relayDiagnosticEdits, ...edits]); builds.set(variant, built); return built;
}

after(async () => { for (const built of builds.values()) await built.dispose(); });

async function open(context: TestContext, source = echo, variant = "real", budget?: number) {
  const built = await buildVariant(variant);
  const guardian = startGuardian(built.executable), stdout: Buffer[] = [], stderr: Buffer[] = [];
  const phase = (name: string): void => context.diagnostic("owner phase=" + name + " monotonic=" + String(performance.now()));
  guardian.child.stdout.once("end", () => phase("stdout-eof"));
  guardian.child.stderr.once("end", () => phase("stderr-eof"));
  guardian.child.once("exit", (code) => phase("guardian-exit-" + String(code)));
  guardian.child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  guardian.child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  context.after(async () => {
    if (guardian.child.exitCode === null && guardian.child.signalCode === null) guardian.child.kill();
    await guardian.exit;
    for (const filename of await readdir(dirname(built.executable))) {
      if (filename.startsWith("guardian-error-" + guardian.run + "-")) context.diagnostic(filename + "\n" + await readFile(join(dirname(built.executable), filename), "utf8"));
    }
  });
  const secret = randomBytes(32), origin = Math.floor(performance.now()); feedSecret(guardian, secret);
  const owner = await authenticate(guardian, secret, context.signal);
  owner.link.socket.once("close", () => phase("control-close"));
  context.diagnostic("guardian pid=" + String(guardian.child.pid) + " birth=" + String(owner.hello.guardianBirth) + " parent=" + String(process.pid));
  const sent = await sendBudget(owner.link, { runMs: 180_000, callerRemainingMs: 180_000, graceMs: 10_000 }, origin, context.signal, { accept: false });
  const staged = await acceptStaged(owner.link, context.signal); context.diagnostic("staged=" + staged.path + " run=" + guardian.run); sendLaunch(owner.link, source, budget);
  return { guardian, link: owner.link, staged, stdout, stderr, bound: sent.bound };
}
type Session = Awaited<ReturnType<typeof open>>;
async function ready(context: TestContext, session: Session): Promise<Frame> {
  const frame = await session.link.receiveFrame(context.signal);
  assert.equal(frame.kind, "ready"); assert.equal(frame.payload.length, 20);
  assert.ok(frame.payload.readUInt32LE(0) > 0 && frame.payload.readBigUInt64LE(4) > 0n);
  assert.ok(Number(frame.payload.readBigUInt64LE(12)) <= session.bound.runUntil);
  return frame;
}
async function finish(context: TestContext, session: Session, status: 0 | 2 | 124): Promise<void> {
  const terminal = await session.link.receiveFrame(context.signal), parsed = readAtomicTerminal(terminal);
  context.diagnostic("public terminal=" + terminal.payload.toString("hex") + " monotonic=" + String(performance.now()));
  assert.equal(parsed.status, status); assert.equal(await directoryAbsent(session.staged.path), true);
  await within(context.signal, session.guardian.outputEof);
  assert.equal(session.guardian.child.exitCode, null, "raw EOF arrives while the guardian still accepts acknowledgement");
  context.diagnostic("owner phase=before-ack sequence=" + String(session.link.nextSequence) + " monotonic=" + String(performance.now()));
  await acknowledge(session.link, terminal);
  context.diagnostic("owner phase=ack-enqueued monotonic=" + String(performance.now()));
  assert.equal(await within(context.signal, session.guardian.exit), 0);
}
async function outputAtLeast(context: TestContext, session: Session, length: number): Promise<void> {
  if (Buffer.concat(session.stdout).length >= length) return;
  await within(context.signal, new Promise<void>((resolve) => {
    const changed = (): void => { if (Buffer.concat(session.stdout).length >= length) { session.guardian.child.stdout.off("data", changed); resolve(); } };
    session.guardian.child.stdout.on("data", changed); changed();
  }));
}

void test("C1 real relay: large source, binary request and next, separate stderr, complete, end-input and EOF before acknowledgement; RED corrupt and truncated bytes", native, async (context) => {
  const session = await open(context, "#".repeat(40_000) + "\n" + echo); await ready(context, session);
  const first = Buffer.alloc(524_288), second = Buffer.alloc(MAX_FRAME_BYTES - 50);
  for (let index = 0; index < first.length; index += 1) first[index] = index % 256;
  second.fill(255); second[0] = 0;
  session.link.send("request", requestPayload(1n, 180_000, first));
  const armed = await session.link.receiveFrame(context.signal);
  assert.equal(armed.kind, "armed"); assert.equal(armed.payload.readBigUInt64LE(0), 1n);
  await outputAtLeast(context, session, first.length);
  session.link.send("next", requestPayload(2n, 180_000, second, 1n));
  const next = await session.link.receiveFrame(context.signal); assert.equal(next.kind, "armed"); assert.equal(next.payload.readBigUInt64LE(0), 2n);
  await outputAtLeast(context, session, first.length + second.length);
  const complete = Buffer.alloc(8); complete.writeBigUInt64LE(2n); session.link.send("complete", complete); session.link.send("end-input", Buffer.alloc(0));
  await finish(context, session, 0);
  const output = Buffer.concat(session.stdout), expected = Buffer.concat([first, second]);
  assert.deepEqual(output, expected); assert.deepEqual(Buffer.concat(session.stderr), Buffer.from([0, 255, 13, 10]));
  assert.notDeepEqual(output.subarray(1), expected, "RED truncated bytes cannot satisfy the oracle");
  const corrupt = Buffer.from(output); corrupt[0] = 1; assert.notDeepEqual(corrupt, expected, "RED corrupt bytes cannot satisfy the oracle");
});

void test("C1 whole-script source exits without requests; RED no-input cutoff before resume returns 124 without ready or helper output", native, async (context) => {
  const healthy = await open(context, "[Console]::Write('resumed')", "real", 180_000); await ready(context, healthy); await finish(context, healthy, 0);
  assert.equal(Buffer.concat(healthy.stdout).toString(), "resumed");
  const expired = await open(context, "[Console]::Write('must-not-resume')", "before-resume", 180_000); await finish(context, expired, 124);
  assert.equal(Buffer.concat(expired.stdout).length, 0);
});

void test("C1 request cutoff arms before payload release; RED stepped expiry terminates with 124 and confirmed cleanup", native, async (context) => {
  const session = await open(context, echo, "deadline"); await ready(context, session);
  session.link.send("request", requestPayload(1n, 180_000, Buffer.from("must-not-release"))); await finish(context, session, 124);
  assert.equal(Buffer.concat(session.stdout).length, 0);
});

void test("C1 backpressure: out-of-band cancel passes a blocked stdin writer and paused stdout; RED cancel cannot become normal completion", native, async (context) => {
  const source = "[Console]::Write('started');[Console]::Out.Flush();$bytes=New-Object byte[] 2097152;[Console]::OpenStandardOutput().Write($bytes,0,$bytes.Length);[void][Console]::In.ReadLine()";
  const session = await open(context, source); await ready(context, session); await outputAtLeast(context, session, 7);
  session.guardian.child.stdout.pause();
  session.link.send("request", requestPayload(1n, 180_000, Buffer.alloc(MAX_FRAME_BYTES - 42)));
  assert.equal((await session.link.receiveFrame(context.signal)).kind, "armed");
  session.link.send("cancel", Buffer.alloc(0)); session.guardian.child.stdout.resume(); await finish(context, session, 2);
});
void test("C1 RED duplicate-sequence poisons owner framing; terminal fault cannot confirm delivery", native, async (context) => {
  const session = await open(context); await ready(context, session);
  session.link.send("request", requestPayload(1n, 180_000, Buffer.alloc(0)), 1n);
  const terminal = await session.link.receiveFrame(context.signal);
  assert.equal(readAtomicTerminal(terminal).status, 2);
  assert.equal(await directoryAbsent(session.staged.path), true);
  await within(context.signal, session.guardian.outputEof);
  assert.equal(await within(context.signal, session.guardian.exit), 1);
});
for (const fault of ["truncated-eof", "reset"] as const) {
  void test("C1 RED raw owner " + fault + " while guardian lives is a fault, never end-input or success", native, async (context) => {
    const session = await open(context); await ready(context, session);
    assert.equal(session.guardian.child.exitCode, null);
    if (fault === "reset") session.link.socket.destroy();
    else session.link.socket.end(encodeFrame({ kind: "end-input", runId: session.link.run, sequence: session.link.nextSequence, payload: Buffer.alloc(0) }).subarray(0, 6));
    assert.equal(await within(context.signal, session.guardian.exit), 1); assert.equal(await directoryAbsent(session.staged.path), true);
  });
}
