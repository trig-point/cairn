import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { openAtomicSession, type AtomicSession } from "../src/windows-atomic-client.ts";
import type { Frame } from "../src/windows-atomic-frame.ts";
import { openAtomicSessionWith, spawnAtomicTransport, type AtomicOpenOptions } from "../src/windows-atomic-transport.ts";
import { startWindowsJobTool } from "../src/windows-job-tool.ts";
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
