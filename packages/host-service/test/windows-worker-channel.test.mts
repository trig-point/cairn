import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { connectWorkerChannel, openWorkerChannel, workerChannelPath } from "../src/windows-worker-channel.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

function channelPath(context: TestContext): string {
  if (process.platform === "win32") return workerChannelPath(randomUUID());
  const directory = mkdtempSync(join(tmpdir(), "cairn-ipc-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "ipc.sock");
}

void test("a caller with the wrong token is refused and hears nothing", { timeout: ceiling }, async (context) => {
  const owner = openWorkerChannel(channelPath(context));
  await owner.listening;
  const impostor = createConnection(owner.environment.CAIRN_WORKER_CHANNEL!);
  context.after(() => { impostor.destroy(); owner.close(); });
  const heard: Buffer[] = [];
  impostor.on("data", (chunk: Buffer) => heard.push(chunk));
  impostor.write(`${"0".repeat(64)}\n${JSON.stringify("hello")}\n`);
  await assert.rejects(owner.accepted, /refused its caller/u);
  await new Promise((resolve) => impostor.once("close", resolve));
  assert.deepEqual(heard, []);
});

void test("the worker that proves the token exchanges messages in order both ways", { timeout: ceiling }, async (context) => {
  const owner = openWorkerChannel(channelPath(context));
  await owner.listening;
  const worker = await connectWorkerChannel(owner.environment);
  context.after(() => { worker.close(); owner.close(); });
  worker.receive((message) => { if (message === "go") worker.send({ step: 3 }); });
  worker.send({ step: 1 });
  worker.send({ step: 2 });
  const parent = await owner.accepted;
  const fromWorker: unknown[] = [];
  const third = Promise.withResolvers<void>();
  parent.receive((message) => { fromWorker.push(message); if ((message as { step: number }).step === 3) third.resolve(); });
  parent.send("go");
  await third.promise;
  assert.deepEqual(fromWorker, [{ step: 1 }, { step: 2 }, { step: 3 }]);
  owner.close();
  assert.throws(() => parent.send("after the run"), /not open/u);
  await worker.closed;
});
