import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectToSupervisor, openWorkerChannel, runPipePath, windowsSupervisorPorts } from "../src/backup/windows-processes.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import type { PipeMessage } from "../src/backup/windows-supervisor.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

/** A named pipe on Windows; elsewhere a unix socket under a short temporary directory, which the same net calls serve. */
async function channelPath(): Promise<string> {
  const hex = randomBytes(16).toString("hex");
  return process.platform === "win32" ? runPipePath(hex) : join(await mkdtemp(join(tmpdir(), "cb-")), "pipe");
}

void test("the channel relays the worker's messages in order and closes when the worker ends its side", options, async () => {
  const path = await channelPath();
  const channel = await openWorkerChannel(path);
  if ("failure" in channel) assert.fail(channel.failure);
  const received: PipeMessage[] = [];
  channel.onMessage((message) => received.push(message));

  const pipe = await connectToSupervisor(path);
  if ("failure" in pipe) assert.fail(pipe.failure);
  pipe.send({ kind: "hello" });
  pipe.send({ kind: "step", step: "inbox" });
  pipe.send({ kind: "completed", code: 0 });
  await pipe.end();
  await channel.closed;

  assert.deepEqual(received, [{ kind: "hello" }, { kind: "step", step: "inbox" }, { kind: "completed", code: 0 }]);
});

void test("the channel takes one connection: nothing a second connection sends is relayed", options, async (context) => {
  const path = await channelPath();
  const channel = await openWorkerChannel(path);
  if ("failure" in channel) assert.fail(channel.failure);
  const received: PipeMessage[] = [];
  channel.onMessage((message) => received.push(message));
  // Both connect before the channel can accept either, so the second takes a spare pipe instance on Windows.
  // Connecting after the channel has its one connection waits 30 s for a busy pipe instead.
  const firstConnecting = connectToSupervisor(path);
  // The second client reads and never ends its side, so only the channel closes it. On Windows a client's own
  // end completes before the channel has read what it sent.
  let secondConnected = false;
  const second = connect(path, () => {
    secondConnected = true;
    second.write(`${JSON.stringify({ kind: "escalate", step: "not-the-worker" })}\n`);
  });
  const secondClosed = new Promise<void>((settle) => second.on("error", () => undefined).once("close", () => settle()));
  second.resume();
  context.after(() => second.destroy());
  const first = await firstConnecting;
  if ("failure" in first) assert.fail(first.failure);
  first.send({ kind: "hello" });

  await first.end();
  await channel.closed;
  // Checked before the second connection closes, since a channel that kept it may never close it,
  // and again after, since such a channel may relay the message late.
  assert.deepEqual(received, [{ kind: "hello" }]);
  await secondClosed;
  if (process.platform === "win32") assert.ok(secondConnected, "the second client did not connect");
  assert.deepEqual(received, [{ kind: "hello" }]);
});

void test("a worker whose supervisor is not listening gets a failure, not a silent run", options, async () => {
  const pipe = await connectToSupervisor(await channelPath());
  assert.ok("failure" in pipe);
});

void test("a run-job script runs the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const ports = windowsSupervisorPorts({
    wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" },
    jobPath: join(tmpdir(), "unused-job.json"),
    now: () => new Date(0),
    print: () => undefined,
    scheduleAfter: () => () => undefined,
  });
  await withEmptyPath(context);
  const answer = await ports.startScript("count").finished;
  assert.match(answer.kind === "failed" ? answer.failure.message : answer.kind, /^job Global\\cairn-backup-run-[0-9a-f]{32} does not exist$/u, "the script ran and answered for a job no run created");
});

void test("the run launcher starts the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const ports = windowsSupervisorPorts({
    wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" },
    jobPath: join(tmpdir(), "unused-job.json"),
    now: () => new Date(0),
    print: () => undefined,
    scheduleAfter: () => () => undefined,
    overrides: { launcherPauses: { beforeJoin: ["exit 7"] } },
  });
  await withEmptyPath(context);
  assert.equal(await ports.startLauncher().exited, 7, "the launcher script ran and exited with the code it was given");
});
