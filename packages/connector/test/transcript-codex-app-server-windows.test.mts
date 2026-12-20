import assert from "node:assert/strict";
import test from "node:test";

import { archiveCodexThread, CodexThreadError, openCodexThread } from "../src/codex-thread.ts";
import type { TreeKillOutcome } from "../src/launch-models.ts";
import {
  CodexAppServer,
  CodexAppServerError,
  WINDOWS_TREE_EXIT_BOUND_MS,
  type AppServerChild,
} from "../src/transcript/codex/app-server.ts";
import {
  FAKE_CODEX_HOME,
  FAKE_IDLE_MS,
  FAKE_THREAD_ID,
  FAKE_WORKING_DIRECTORY,
  FakeAppServer,
  fakeThreadServers,
  standardReply,
} from "./support/fake-app-server.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { settle } from "./support/settle.mts";

const READ = { method: "thread/items/list", params: { threadId: FAKE_THREAD_ID, limit: 1 } } as const;

/** A win32 supervisor with no reapChild hook, so its own taskkill runs against a fake the test answers. */
async function windowsServer() {
  const timer = new ManualTimer();
  const children: FakeAppServer[] = [];
  const diagnostics: string[] = [];
  const kills: number[] = [];
  let answerKill: (pid: number) => Promise<TreeKillOutcome> = () => Promise.resolve("killed");
  const server = new CodexAppServer({
    executablePath: undefined,
    codexHome: FAKE_CODEX_HOME,
    codexHomeSource: "config",
    workingDirectory: FAKE_WORKING_DIRECTORY,
    idleStopMilliseconds: FAKE_IDLE_MS,
    clientVersion: "test",
    timer,
    onDiagnostic: (message) => {
      diagnostics.push(message);
    },
    platform: "win32",
    startChild: () => {
      const child = new FakeAppServer(standardReply());
      children.push(child);
      return child as unknown as AppServerChild;
    },
    killTree: async (pid) => {
      kills.push(pid);
      return await answerKill(pid);
    },
  });
  const read = async (): Promise<unknown> => await server.call({
    ...READ,
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
  });
  await read();
  await settle();
  const child = children[0];
  assert.ok(child !== undefined);
  let settled: boolean | undefined;
  const stop = async (): Promise<boolean> => await server.stopAndWaitForExit().then((gone) => {
    settled = gone;
    return gone;
  });
  return {
    timer,
    children,
    diagnostics,
    kills,
    child,
    read,
    stop,
    settled: () => settled,
    answerKillWith: (answer: (pid: number) => Promise<TreeKillOutcome>) => {
      answerKill = answer;
    },
  };
}

void test("on Windows with no codexExecutablePath, a thread create and an archive refuse by name and start no child", async () => {
  const shim = fakeThreadServers(standardReply(), { platform: "win32", executablePath: undefined });
  const opening = await openCodexThread({
    startServer: shim.startServer,
    cwd: "/spawn/project",
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
    onDiagnostic: shim.onDiagnostic,
  }).then(() => undefined, (error: unknown) => error);
  assert.equal(shim.children.length, 0, "the create started no app-server child");
  assert.ok(opening instanceof CodexThreadError, "the create refuses");
  assert.equal(opening.reason, "executable-path-required");
  const archived = await archiveCodexThread({
    startServer: shim.startServer,
    threadId: FAKE_THREAD_ID,
    signal: new AbortController().signal,
    timer: shim.timer,
    onDiagnostic: shim.onDiagnostic,
  });
  assert.equal(shim.children.length, 0, "the archive started no app-server child");
  assert.equal(archived, false, "the archive refuses");
  const named = shim.diagnostics.filter((line) => line.includes("connector.transcript.codexExecutablePath")
    && line.includes("codex.exe") && line.includes("grandchild"));
  assert.equal(named.length, 2, "each refusal names the key to set and why");

  const configured = fakeThreadServers(standardReply(), { platform: "win32", executablePath: "C:\\codex\\codex.exe" });
  const thread = await openCodexThread({
    startServer: configured.startServer,
    cwd: "/spawn/project",
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
    onDiagnostic: configured.onDiagnostic,
  });
  assert.equal(thread.threadId, FAKE_THREAD_ID, "with codex.exe configured, the create runs");
});

void test("on Windows, stopAndWaitForExit runs taskkill first and settles true on the child's exit event, not on taskkill's answer", async () => {
  const world = await windowsServer();
  let finishKill: (outcome: TreeKillOutcome) => void = () => undefined;
  world.answerKillWith(async () => await new Promise((resolve) => {
    finishKill = resolve;
  }));
  const stopping = world.stop();
  await settle();
  assert.deepEqual(world.kills, [world.child.pid], "taskkill /T is sent to the child's pid before it exits");

  finishKill("killed");
  await settle();
  assert.equal(world.settled(), undefined, "a successful taskkill is not the proof");

  world.child.exit();
  await settle();
  assert.equal(world.settled(), true, "the child's own exit event settles it");
  assert.equal(await stopping, true);
});

void test("on Windows, once Node has reported the child's exit its pid is never killed", async () => {
  const world = await windowsServer();
  world.child.exit();
  await settle();
  assert.deepEqual(world.kills, [], "a child that exited on its own is not killed by pid");

  assert.equal(await world.stop(), true);
  assert.deepEqual(world.kills, [], "nor by a later stop");
});

void test("on Windows, a child with no exit event is refused past the bound, starts a replacement once it exits, and a stop settles false", async () => {
  const shared = await windowsServer();
  shared.timer.runDelay(FAKE_IDLE_MS);
  await settle();
  assert.equal(shared.kills.at(0), shared.child.pid, "the idle stop sent taskkill");
  shared.timer.runDelay(WINDOWS_TREE_EXIT_BOUND_MS);
  const refused = await shared.read().then(() => undefined, (error: unknown) => error);
  assert.ok(refused instanceof CodexAppServerError);
  assert.equal(refused.reason, "deadline", "no replacement while the old child lives");
  shared.child.exit();
  await settle();
  const replaced = await shared.read().then(() => "answered", (error: unknown) => error);
  assert.equal(replaced, "answered", "the exit event, even past the bound, lets a replacement start");
  assert.equal(shared.children.length, 2);

  const stopped = await windowsServer();
  const stopping = stopped.stop();
  await settle();
  stopped.timer.runDelay(WINDOWS_TREE_EXIT_BOUND_MS);
  assert.equal(await stopping, false, "no exit event within the bound");
  assert.ok(
    stopped.diagnostics.some((line) => line.includes("did not exit") && line.includes(String(stopped.child.pid))),
    "the log names the child that did not exit",
  );
});

void test("on Windows, a failed taskkill is named, and the stop still waits for the exit event", async () => {
  const world = await windowsServer();
  world.answerKillWith(async () => await Promise.resolve("failed" as const));
  const stopping = world.stop();
  await settle();
  assert.ok(
    world.diagnostics.some((line) => line.includes("taskkill failed") && line.includes(String(world.child.pid))),
    "the log names the failed taskkill and the pid",
  );
  assert.equal(world.settled(), undefined, "a failed taskkill is not a false gone");

  world.child.exit();
  await settle();
  assert.equal(world.settled(), true, "the exit event settles it");
  assert.equal(await stopping, true);
});
