import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished as streamDone } from "node:stream/promises";
import { setImmediate as turn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { openAtomicSession, type AtomicLaunchIdentity, type AtomicSession } from "../src/windows-atomic-client.ts";
import type { Frame } from "../src/windows-atomic-frame.ts";
import { openAtomicSessionWith, spawnAtomicTransport, type AtomicOpenOptions } from "../src/windows-atomic-transport.ts";
import { processSignal, startWindowsJobTool, type WindowsJobChecks, type WindowsJobTool } from "../src/windows-job-tool.ts";
import { FakeGuardian, readyPayload } from "./support/fake-atomic-guardian.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

const IMAGE = fileURLToPath(new URL("../assets/windows-atomic/cairn-atomic-launcher.exe", import.meta.url));
const openOnImage = (options: AtomicOpenOptions): Promise<AtomicSession> =>
  openAtomicSessionWith(options, { executable: () => Promise.resolve(IMAGE), spawn: spawnAtomicTransport, now: () => Math.floor(performance.now()) });

void test("a stdin write calls back only once the tool's pipe has taken its last piece, and end closes the tool's input", { timeout: ceiling }, async () => {
  const offer = Buffer.concat([readyPayload(10_000), Buffer.alloc(12)]);
  offer.writeUInt32LE(4_003, 20);
  offer.writeBigUInt64LE(444n, 24);
  let guardian: FakeGuardian | undefined, arrived = Promise.withResolvers<Frame>();
  const open = ({ runId, budget, target, beforeResume }: AtomicOpenOptions): Promise<AtomicSession> => {
    if (runId === undefined || target === undefined) throw new Error("expected a native target with a run id");
    const fake = guardian = new FakeGuardian({ runId, ready: offer });
    fake.holdArmed = true;
    const send = fake.send.bind(fake);
    fake.send = (frame) => { send(frame); if (frame.kind === "permit") fake.push("resumed", offer); if (frame.kind === "request" || frame.kind === "end-input") arrived.resolve(frame); };
    return openAtomicSession({ runId, budget, target, beforeResume }, fake);
  };
  const next = async (): Promise<Frame> => { const frame = await arrived.promise; arrived = Promise.withResolvers(); return frame; };
  const tool = startWindowsJobTool({ executable: "C:\\tool.exe", args: [], cwd: "C:\\", env: {}, runMs: 60_000, signal: new AbortController().signal }, open);
  assert.deepEqual((await tool.started).holder, { pid: 4_003, birth: 444n });
  const chunk = Buffer.from(Array.from({ length: 65_536 + 10 }, (_unused, index) => index % 251));
  let acknowledged = false;
  tool.stdin.write(chunk, () => { acknowledged = true; });
  const first = await next();
  assert.equal(acknowledged, false, "acknowledged before the tool's pipe took the first piece");
  guardian!.arm(first);
  const last = await next();
  assert.equal(acknowledged, false, "acknowledged before the tool's pipe took the last piece");
  guardian!.arm(last);
  tool.stdin.end();
  assert.equal((await next()).kind, "end-input");
  assert.equal(acknowledged, true);
  assert.deepEqual(guardian!.kinds().slice(guardian!.kinds().indexOf("permit") + 1), ["request", "complete", "request", "complete", "end-input"]);
  assert.deepEqual(Buffer.concat([first, last].map((frame) => frame.payload.subarray(12))), chunk);
  tool.stop();
});

// The tool reads straight from its pipe, 16 KiB per request, so every byte it has not reported is still in the pipe.
const TOOL = (channelModule: string): string => `import { readSync } from "node:fs";
import { connectWorkerChannel } from ${JSON.stringify(channelModule)};
const channel = await connectWorkerChannel();
const buffer = Buffer.alloc(16_384);
let total = 0;
channel.receive(() => {
  let count = 0;
  try { count = readSync(0, buffer, 0, buffer.length, null); } catch (error) { if (error.code !== "EOF") throw error; }
  total += count;
  channel.send(count === 0 ? { total, ended: true, path: process.env.CAIRN_WORKER_CHANNEL } : { total });
  if (count === 0) channel.close();
});
channel.send({ total });
process.stdout.write("out-marker");
process.stderr.write("err-marker");
`;

void test("a real tool in its job keeps stdout and stderr apart, reads stdin to EOF, and the writer never leads it by more than the pipe holds", {
  skip: process.platform === "win32" ? false : "requires the Windows guardian image", timeout: ceiling,
}, async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-job-tool-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const script = join(directory, "tool.mjs");
  writeFileSync(script, TOOL(pathToFileURL(join(import.meta.dirname, "../src/windows-worker-channel.ts")).href));
  const tool = startWindowsJobTool({ executable: process.execPath, args: ["--no-warnings", script], cwd: directory, env: process.env, runMs: ceiling, signal: context.signal, channel: true }, openOnImage);
  const read = (stream: PassThrough): Promise<string> => new Promise((resolve) => { let text = ""; stream.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => resolve(text)); });
  const [stdout, stderr] = [read(tool.stdout), read(tool.stderr)];
  const channel = await tool.channel!;
  const piece = 65_536, pieces = 16;
  let acknowledged = 0;
  const finished = Promise.withResolvers<Readonly<{ total: number; path: string }>>();
  channel.receive((message) => {
    const report = message as { total: number; ended?: boolean; path: string };
    if (report.ended) { finished.resolve(report); return; }
    // An acknowledged piece is already in the tool's pipe, so the writer leads the reader by at most what the pipe holds.
    if (acknowledged > report.total + 2 * piece) finished.reject(new Error(`${acknowledged} bytes acknowledged with ${report.total} read`));
    channel.send("read");
  });
  tool.stdin.on("error", finished.reject);
  for (let index = 0; index < pieces; index += 1) tool.stdin.write(Buffer.alloc(piece, index), () => { acknowledged += piece; });
  tool.stdin.end();
  const report = await finished.promise;
  const exit = await tool.exited;
  assert.equal(report.total, piece * pieces);
  assert.equal(report.path, `\\\\.\\pipe\\cairn-atomic-${(await tool.started).runId}-ipc`);
  assert.deepEqual([await stdout, await stderr], ["out-marker", "err-marker"]);
  assert.deepEqual([exit.workerExit, exit.cleanup, exit.failure], [0, true, undefined]);
});

const windows = { skip: process.platform === "win32" ? false : "requires the Windows guardian image", timeout: ceiling };

/** A tool over the fake guardian, resumed and running, with its own process table and clock. */
async function runningFake(alive: ReadonlySet<number>, prepare: (guardian: FakeGuardian) => void = () => {}) {
  const offer = Buffer.concat([readyPayload(10_000), Buffer.alloc(12)]);
  offer.writeUInt32LE(4_003, 20);
  offer.writeBigUInt64LE(444n, 24);
  let guardian: FakeGuardian | undefined, clock = 0, looks = 0;
  const checks: WindowsJobChecks = {
    signal: (pid) => { looks += 1; return alive.has(pid) ? "present" : "dead"; },
    now: () => clock,
    pause: (ms) => { clock += ms; return Promise.resolve(); },
  };
  const tool = startWindowsJobTool({ executable: "C:\\tool.exe", args: [], cwd: "C:\\", env: {}, runMs: 60_000, graceMs: 100, signal: new AbortController().signal },
    ({ runId, budget, target, beforeResume }) => {
      if (runId === undefined || target === undefined) throw new Error("expected a native target with a run id");
      const fake = guardian = new FakeGuardian({ runId, ready: offer });
      prepare(fake);
      const send = fake.send.bind(fake);
      fake.send = (frame) => { send(frame); if (frame.kind === "permit") fake.push("resumed", offer); };
      return openAtomicSession({ runId, budget, target, beforeResume }, fake);
    }, checks);
  tool.stdout.resume();
  tool.stderr.resume();
  await tool.started;
  return { tool, guardian: guardian!, waited: () => clock, looks: () => looks };
}

const proof = async (tool: WindowsJobTool) => {
  const { cleanup, gone } = await tool.exited;
  return { cleanup, gone };
};

void test("a job ended at its hard limit is shown gone once its processes are", { timeout: ceiling }, async () => {
  const { tool, guardian } = await runningFake(new Set());
  guardian.advance(120_000);
  guardian.endStreams();
  assert.deepEqual(await proof(tool), { cleanup: false, gone: true });
});

void test("a supervisor that stays is reported as running, and both forwarded streams still end", { timeout: ceiling }, async () => {
  const run = await runningFake(new Set([4_003]));
  run.guardian.closeWire();
  run.guardian.exit(1);
  assert.deepEqual(await proof(run.tool), { cleanup: false, gone: false });
  await Promise.all([streamDone(run.tool.stdout), streamDone(run.tool.stderr)]);
  assert.equal(run.waited(), 100, "looked for the grace time and no longer");
  assert.ok(run.looks() > 1);
  assert.deepEqual([run.guardian.stdout.destroyed, run.guardian.stderr.destroyed], [true, true]);
});

void test("only a real exit event stands in for a guardian that still answers by number", { timeout: ceiling }, async () => {
  for (const real of [true, false]) {
    const run = await runningFake(new Set([4_001]), (guardian) => {
      // A child error settles the exit code and says nothing about the process.
      if (!real) Object.assign(guardian, { guardianExited: new Promise<void>(() => {}) });
    });
    run.guardian.closeWire();
    run.guardian.exit(1);
    assert.deepEqual(await proof(run.tool), { cleanup: false, gone: real }, String(real));
  }
});

void test("a raw stream that closes before its end still ends the forwarded one", { timeout: ceiling }, async () => {
  const run = await runningFake(new Set());
  run.guardian.destroyStreams();
  run.guardian.closeWire();
  run.guardian.exit(1);
  assert.deepEqual(await proof(run.tool), { cleanup: false, gone: true });
  await turn();
  assert.deepEqual([run.tool.stdout.writableEnded, run.tool.stderr.writableEnded], [true, true]);
});

/** Polls until the process is gone; the test's own ceiling ends a wait that never finishes. */
async function exited(pid: number): Promise<void> {
  while (processSignal(pid) !== "dead") await turn();
}

void test("a guardian killed under a real job leaves a grandchild that is gone and a job shown gone", windows, async (context) => {
  const script = "import { spawn } from 'node:child_process';const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});process.stdout.write(String(child.pid));setInterval(()=>{},1000)";
  let guardian = 0;
  const open = (options: AtomicOpenOptions): Promise<AtomicSession> => {
    if (options.target === undefined) throw new Error("expected a native target");
    const { beforeResume } = options;
    return openOnImage({ ...options, beforeResume: (identity: AtomicLaunchIdentity, launch: Parameters<typeof beforeResume>[1]) => { guardian = launch.guardian.pid; return beforeResume(identity, launch); } });
  };
  const tool = startWindowsJobTool({ executable: process.execPath, args: ["--input-type=module", "-e", script], cwd: tmpdir(), env: process.env, runMs: ceiling, signal: context.signal }, open);
  tool.stderr.resume();
  const grandchild = Number(await new Promise<string>((resolve) => tool.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString()))));
  assert.equal(processSignal(grandchild), "present");
  process.kill(guardian);
  assert.deepEqual(await proof(tool), { cleanup: false, gone: true });
  await exited(grandchild);
});

void test("a guardian that exits on its own for lack of an acknowledgement leaves a job shown gone", windows, async (context) => {
  const open = (options: AtomicOpenOptions): Promise<AtomicSession> => openAtomicSessionWith(options, {
    executable: () => Promise.resolve(IMAGE), now: () => Math.floor(performance.now()),
    spawn: (spawned) => {
      const transport = spawnAtomicTransport(spawned);
      return { ...transport, send: (frame) => { if (frame.kind !== "terminal-ack") transport.send(frame); } };
    },
  });
  const tool = startWindowsJobTool({ executable: process.execPath, args: ["-e", ""], cwd: tmpdir(), env: process.env, runMs: ceiling, signal: context.signal }, open);
  tool.stdout.resume();
  tool.stderr.resume();
  const exit = await tool.exited;
  assert.deepEqual([exit.workerExit, exit.cleanup, exit.gone], [0, false, true]);
});
