import assert from "node:assert/strict";
import test from "node:test";

import { archiveCodexThread } from "../src/codex-thread.ts";
import { FAKE_THREAD_ID, fakeThreadServers, standardReply, type Reply } from "./support/fake-app-server.mts";
import { settle } from "./support/settle.mts";

function harness(reply: Reply) {
  const world = fakeThreadServers(reply);
  const controller = new AbortController();
  const options = {
    startServer: world.startServer,
    threadId: FAKE_THREAD_ID,
    signal: controller.signal,
    timer: world.timer,
    onDiagnostic: world.onDiagnostic,
  };
  const archiveLines = (): string[] => world.diagnostics.filter((line) => line.includes("archive"));
  return { ...world, controller, options, archiveLines };
}

void test("an archive runs on its own child, archives the thread by id, and stops that child", async () => {
  const world = harness(standardReply());
  assert.equal(await archiveCodexThread(world.options), true);

  const child = world.children[0];
  assert.deepEqual(child?.methods(), ["initialize", "initialized", "thread/items/list", "thread/archive"]);
  assert.deepEqual(child?.requests.at(-1)?.params, { threadId: FAKE_THREAD_ID });
  assert.equal(child?.reaped, 1);
  assert.equal(child?.exited, true, "the archive's child has exited before the archive returns");
  assert.deepEqual(world.archiveLines(), []);
});

void test("cancelling mid-archive fails the archive as cancelled", async () => {
  const world = harness(standardReply({ "thread/archive": () => undefined }));
  const archiving = archiveCodexThread(world.options);
  await settle();
  world.controller.abort();

  assert.equal(await archiving, false);
  assert.match(world.archiveLines()[0] ?? "", /cancelled/u);
});

void test("an archive that fails still stops its own child", async () => {
  const world = harness(standardReply({ "thread/archive": () => undefined }));
  const archiving = archiveCodexThread(world.options);
  await settle();
  world.controller.abort();

  assert.equal(await archiving, false);
  assert.equal(world.children[0]?.reaped, 1);
  assert.equal(world.children[0]?.exited, true);
});
