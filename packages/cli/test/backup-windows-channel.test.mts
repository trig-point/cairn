import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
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

void test("the channel takes one connection: nothing a second connection sends is relayed", options, async () => {
  const path = await channelPath();
  const channel = await openWorkerChannel(path);
  if ("failure" in channel) assert.fail(channel.failure);
  const received: PipeMessage[] = [];
  channel.onMessage((message) => received.push(message));
  // Both connect before the channel can accept either, so the second takes a spare pipe instance on Windows.
  // Connecting after the channel has its one connection waits 30 s for a busy pipe instead.
  const [first, second] = await Promise.all([connectToSupervisor(path), connectToSupervisor(path)]);
  if ("failure" in first) assert.fail(first.failure);
  first.send({ kind: "hello" });
  if (process.platform === "win32") assert.ok(!("failure" in second), "the second client did not connect");
  if (!("failure" in second)) second.send({ kind: "escalate", step: "not-the-worker" });
  // Not awaited before the check: a channel that wrongly kept this connection would never close it.
  const secondEnded = "failure" in second ? undefined : second.end();

  await first.end();
  await channel.closed;
  assert.deepEqual(received, [{ kind: "hello" }]);
  await secondEnded;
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
