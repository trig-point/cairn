import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectToSupervisor, openWorkerChannel, runPipePath } from "../src/backup/windows-processes.ts";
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
  const first = await connectToSupervisor(path);
  if ("failure" in first) assert.fail(first.failure);
  first.send({ kind: "hello" });

  // A unix socket refuses the second client once the listener has closed; Windows keeps spare pipe
  // instances, so a second client can connect first, and the channel destroys it unread.
  const second = await connectToSupervisor(path);
  if (!("failure" in second)) {
    second.send({ kind: "escalate", step: "not-the-worker" });
    await second.end();
  }
  const raw = connect(path);
  await new Promise<void>((settle) => raw.once("error", () => settle()).once("close", () => settle()));

  await first.end();
  await channel.closed;
  assert.deepEqual(received, [{ kind: "hello" }]);
});

void test("a worker whose supervisor is not listening gets a failure, not a silent run", options, async () => {
  const pipe = await connectToSupervisor(await channelPath());
  assert.ok("failure" in pipe);
});
