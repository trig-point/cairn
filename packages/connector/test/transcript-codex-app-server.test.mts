import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loginShellAgent, writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";

import {
  DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
  DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
  MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
} from "@cairn/contract/config";

import { createCodexAppServer } from "../src/agent-session-clients.ts";
import { CODEX_CATALOG_KILL_GRACE_MS } from "../src/launch-models.ts";
import { CAIRN_CODEX_SESSION_LINE, CodexThreadError } from "../src/codex-thread.ts";
import {
  CodexAppServer,
  PROCESS_GROUP_EXIT_BOUND_MS,
  PROCESS_GROUP_PROBE_INTERVAL_MS,
  CodexAppServerError,
  readThreadId,
  resolveCodexHome,
  sameCodexHome,
  sameReadableCodexDirectory,
  type AppServerChild,
  type CodexAppServerOptions,
} from "../src/transcript/codex/app-server.ts";
import {
  FAKE_CODEX_HOME,
  FAKE_IDLE_MS,
  FAKE_THREAD_ID,
  FAKE_WORKING_DIRECTORY,
  FakeAppServer,
  fakeAppServerWorld,
  NIL_THREAD_ID,
  standardReply,
  type Reply,
} from "./support/fake-app-server.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { settle, waitUntil } from "./support/settle.mts";

const IDLE_MS = FAKE_IDLE_MS;
const BUDGET_MS = 5_000;
const WORKING_DIRECTORY = FAKE_WORKING_DIRECTORY;
const OTHER_THREAD_ID = "0199aaaa-1111-7222-8333-444455556666";

function supervisor(reply: Reply = standardReply(), overrides: Partial<CodexAppServerOptions> = {}) {
  const { server, timer, children, launches, diagnostics } = fakeAppServerWorld(reply, overrides);
  const read = (threadId = FAKE_THREAD_ID, signal = new AbortController().signal): Promise<unknown> => server.call({
    method: "thread/items/list",
    params: { threadId, limit: 50 },
    remainingMs: () => BUDGET_MS,
    signal,
  });
  const archive = async (threadId = FAKE_THREAD_ID): Promise<boolean> => {
    try {
      await server.call({
        method: "thread/archive",
        params: { threadId },
        remainingMs: () => BUDGET_MS,
        signal: new AbortController().signal,
      });
      return true;
    } catch {
      return false;
    }
  };
  // The supervisor's own late-thread contract, driven directly: production creates and archives
  // run on their own short-lived child since incident-819, and pass no onLateThread.
  const create = async (signal = new AbortController().signal): Promise<Readonly<{ threadId: string }>> => {
    let createdId: string | undefined;
    try {
      const started = await server.call({
        method: "thread/start",
        params: { cwd: "/spawn/project" },
        remainingMs: () => BUDGET_MS,
        signal,
        onLateThread: (threadId) => void archive(threadId),
      });
      createdId = readThreadId(started);
      if (createdId === undefined) {
        throw new CodexAppServerError("malformed-reply", "thread/start did not return a UUID-shaped thread id");
      }
      await server.call({
        method: "thread/inject_items",
        params: {
          threadId: createdId,
          items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: CAIRN_CODEX_SESSION_LINE }] }],
        },
        remainingMs: () => BUDGET_MS,
        signal,
      });
      return { threadId: createdId };
    } catch (error: unknown) {
      const failure = error instanceof CodexAppServerError
        ? error
        : new CodexAppServerError("malformed-reply", "codex thread exchange failed unexpectedly");
      throw new CodexThreadError(failure.reason, failure.message, createdId, failure.rpcCode);
    }
  };
  return { server, timer, children, launches, diagnostics, read, create, archive };
}

/** Answers like standardReply, except the requests `withheld` picks, which get no reply. */
function withholding(withheld: (request: Record<string, unknown>) => boolean): Reply {
  const base = standardReply();
  return (request) => (withheld(request) ? undefined : base(request));
}

function threadOf(request: Record<string, unknown>): unknown {
  return (request.params as Record<string, unknown> | undefined)?.threadId;
}

function isChatRead(request: Record<string, unknown>): boolean {
  return request.method === "thread/items/list" && threadOf(request) !== NIL_THREAD_ID;
}

function requestId(child: FakeAppServer, matches: (request: Record<string, unknown>) => boolean): number {
  const found = child.requests.find(matches);
  assert.ok(found !== undefined, "the request was sent");
  return Number(found.id);
}

async function reasonOf(pending: Promise<unknown>): Promise<string> {
  const error = await pending.then(() => undefined, (failure: unknown) => failure);
  assert.ok(error instanceof CodexAppServerError, `expected a typed failure, got ${String(error)}`);
  return error.reason;
}

function initializeReply(result: Record<string, unknown>): Reply {
  return standardReply({ initialize: (id) => JSON.stringify({ id, result }) });
}

const START_METHODS = ["initialize", "initialized", "thread/items/list"];

void test("thread/start first: it starts the child, and no chat read is ever sent", async () => {
  const world = supervisor();
  const thread = await world.create();

  assert.equal(thread.threadId, FAKE_THREAD_ID);
  assert.equal(world.children.length, 1);
  const child = world.children[0];
  assert.ok(child !== undefined);
  assert.deepEqual(child.methods(), [...START_METHODS, "thread/start", "thread/inject_items"]);
  assert.equal(child.requests.filter(isChatRead).length, 0, "only the start probe lists items, on the nil thread");
  assert.deepEqual(child.requests[2]?.params, { threadId: NIL_THREAD_ID, limit: 1 });
  assert.deepEqual(child.requests[3]?.params, { cwd: "/spawn/project" });
});

void test("a thread/start, a thread/archive and a chat read issued together share one child and all settle", async () => {
  const world = supervisor();
  const [thread, archived, page] = await Promise.all([world.create(), world.archive(OTHER_THREAD_ID), world.read()]);

  assert.equal(thread.threadId, FAKE_THREAD_ID);
  assert.equal(archived, true);
  assert.deepEqual(page, { data: [], nextCursor: null });
  assert.equal(world.children.length, 1);
  const methods = world.children[0]?.methods() ?? [];
  assert.equal(methods.filter((method) => method === "initialize").length, 1);
  assert.deepEqual([...methods].sort(), [
    ...START_METHODS,
    "thread/archive",
    "thread/inject_items",
    "thread/items/list",
    "thread/start",
  ].sort());
});

void test("the child is stopped after the configured idle time, and the next operation starts a new one", async () => {
  const world = supervisor();
  await world.read();
  assert.equal(world.timer.countDelay(IDLE_MS), 1);

  world.timer.runDelay(IDLE_MS);
  assert.equal(world.children[0]?.reaped, 1);
  assert.equal(world.server.pid, undefined);
  assert.ok(world.diagnostics.includes(`codex app-server stopped after ${String(IDLE_MS)} ms idle`));
  assert.equal(world.timer.countDelay(1_000), 0, "an idle stop is not a crash and schedules no backoff");
  assert.equal(world.server.codexVersion, "0.159.0", "the last handshake still names the version");

  await world.read();
  assert.equal(world.children.length, 2);
});

void test("a missing executable is a typed refusal, and the supervisor serves again once one is there", async () => {
  let missing = true;
  const seamed = supervisor(standardReply(), {
    startChild: () => {
      if (missing) {
        throw Object.assign(new Error("spawn failed"), { code: "ENOENT" });
      }
      return new FakeAppServer(standardReply()) as unknown as AppServerChild;
    },
  });
  assert.equal(await reasonOf(seamed.read()), "executable-missing");
  assert.ok(seamed.diagnostics.some((line) => line.includes("executable-missing") && line.includes("1000 ms")));

  missing = false;
  const retried = seamed.read();
  await settle();
  seamed.timer.runDelay(1_000);
  assert.deepEqual(await retried, { data: [], nextCursor: null });
});

void test("a configured executable that does not exist is refused as executable-missing through a real spawn", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-server-missing-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const timer = new ManualTimer();
  const server = new CodexAppServer({
    executablePath: join(directory, "no-such-codex"),
    codexHome: directory,
    codexHomeSource: "config",
    workingDirectory: directory,
    idleStopMilliseconds: IDLE_MS,
    clientVersion: "test",
    timer,
    onDiagnostic: () => undefined,
  });
  const failure = await server.call({
    method: "thread/items/list",
    params: { threadId: FAKE_THREAD_ID },
    remainingMs: () => BUDGET_MS,
    signal: new AbortController().signal,
  }).then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof CodexAppServerError);
  assert.equal(failure.reason, "executable-missing");
  server.stop();
});

void test("a codex below the supported version is a typed unsupported-version refusal, and the child is stopped", async () => {
  const cases: ReadonlyArray<readonly [string, Reply]> = [
    ["older version", initializeReply({ userAgent: "cairn-connector/0.157.9 (Test OS)", codexHome: FAKE_CODEX_HOME })],
    ["unreadable version", initializeReply({ userAgent: "cairn-connector", codexHome: FAKE_CODEX_HOME })],
    ["no items method", standardReply({
      "thread/items/list": (id) => JSON.stringify({ error: { code: -32600, message: "unknown variant" }, id }),
    })],
  ];
  for (const [label, reply] of cases) {
    const world = supervisor(reply);
    assert.equal(await reasonOf(world.read()), "unsupported-version", label);
    assert.equal(world.children[0]?.reaped, 1, `${label}: the child is stopped`);
    assert.equal(world.children[0]?.requests.filter(isChatRead).length, 0, `${label}: the read is never sent`);
  }
});

void test("a child reporting another CODEX_HOME, or none, is refused as codex-home-mismatch", async () => {
  for (const codexHome of ["/somewhere/else/.codex", undefined]) {
    const result: Record<string, unknown> = { userAgent: "cairn-connector/0.159.0 (Test OS)" };
    if (codexHome !== undefined) {
      result.codexHome = codexHome;
    }
    const world = supervisor(initializeReply(result));
    assert.equal(await reasonOf(world.read()), "codex-home-mismatch");
    assert.equal(world.children[0]?.reaped, 1);
  }
});

void test("a child that exits fails the read in flight as eof, and restarts only after the backoff", async () => {
  const world = supervisor(withholding(isChatRead));
  const inFlight = world.read();
  await settle();
  world.children[0]?.exit(1);
  assert.equal(await reasonOf(inFlight), "eof");
  assert.equal(world.timer.countDelay(1_000), 1);

  const next = world.read(OTHER_THREAD_ID);
  await settle();
  assert.equal(world.children.length, 1, "no restart before the backoff runs out");
  world.timer.runDelay(1_000);
  await settle();
  assert.equal(world.children.length, 2);
  const second = world.children[1];
  assert.ok(second !== undefined);
  second.send(JSON.stringify({ id: requestId(second, isChatRead), result: { data: [] } }));
  assert.deepEqual(await next, { data: [] });

  second.exit(1);
  await settle();
  assert.equal(world.timer.countDelay(2_000), 1, "a second crash doubles the backoff");
});

void test("the child runs in the configured working directory under the configured CODEX_HOME", async () => {
  const world = supervisor();
  await world.read();
  assert.equal(world.launches[0]?.cwd, WORKING_DIRECTORY);
  assert.equal(world.launches[0]?.env.CODEX_HOME, FAKE_CODEX_HOME);
  assert.equal(world.launches[0]?.executablePath, "/opt/codex/bin/codex");
  assert.ok(world.diagnostics.some((line) => line.endsWith("CODEX_HOME from config")));
  assert.ok(world.diagnostics.every((line) => !line.includes(FAKE_CODEX_HOME)), "the value itself is never logged");
});

void test("stop refuses later calls as stopped and releases a call waiting out the backoff", async () => {
  const world = supervisor();
  await world.read();
  world.children[0]?.exit(1);
  await settle();
  const waiting = world.read();
  await settle();
  world.server.stop();
  assert.equal(await reasonOf(waiting), "stopped");
  assert.equal(await reasonOf(world.read()), "stopped");
});

void test("stop reaps a running child and fails its calls in flight", async () => {
  const world = supervisor(withholding(isChatRead));
  const inFlight = world.read();
  await settle();
  world.server.stop();
  assert.equal(await reasonOf(inFlight), "stopped");
  assert.equal(world.children[0]?.reaped, 1);
});

void test("an oversized reply that begins with its id fails only that call; a concurrent call still succeeds", async () => {
  const world = supervisor(withholding(isChatRead), { maxReplyLineLength: 200 });
  const large = world.read(FAKE_THREAD_ID);
  const small = world.read(OTHER_THREAD_ID);
  await settle();
  const child = world.children[0];
  assert.ok(child !== undefined);
  const largeId = requestId(child, (request) => isChatRead(request) && threadOf(request) === FAKE_THREAD_ID);
  const smallId = requestId(child, (request) => isChatRead(request) && threadOf(request) === OTHER_THREAD_ID);
  child.stdout.write(`{"id":${String(largeId)},"result":{"data":"`);
  child.stdout.write("x".repeat(150));
  child.stdout.write("x".repeat(150));
  child.stdout.write(`"}}\n{"id":${String(smallId)},"result":{"data":[]}}\n`);

  assert.equal(await reasonOf(large), "oversized-reply");
  assert.deepEqual(await small, { data: [] });
  assert.equal(child.reaped, 0, "the child keeps serving");
});

void test("an oversized line that does not begin with an id restarts the child and fails every call in flight", async () => {
  const world = supervisor(withholding(isChatRead), { maxReplyLineLength: 200 });
  const first = world.read(FAKE_THREAD_ID);
  const second = world.read(OTHER_THREAD_ID);
  await settle();
  const child = world.children[0];
  assert.ok(child !== undefined);
  const firstId = requestId(child, (request) => isChatRead(request) && threadOf(request) === FAKE_THREAD_ID);
  // The id is nested, so it must not be trusted to name the call.
  child.send(`{"result":{"id":${String(firstId)},"data":"${"x".repeat(300)}"}}`);

  assert.equal(await reasonOf(first), "oversized-reply");
  assert.equal(await reasonOf(second), "oversized-reply");
  assert.equal(child.reaped, 1);
  assert.equal(world.timer.countDelay(1_000), 1);
});

void test("a thread/start answered after its create was cancelled is archived once, by the supervisor", async () => {
  const world = supervisor(withholding((request) => request.method === "thread/start"));
  const controller = new AbortController();
  const creating = world.create(controller.signal);
  await settle();
  controller.abort();
  const failure = await creating.then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof CodexThreadError);
  assert.equal(failure.reason, "cancelled");
  assert.equal(failure.threadId, undefined, "the executor has no thread to archive");

  const child = world.children[0];
  assert.ok(child !== undefined);
  child.send(JSON.stringify({
    id: requestId(child, (request) => request.method === "thread/start"),
    result: { thread: { id: FAKE_THREAD_ID } },
  }));
  await settle();
  const archives = child.requests.filter((request) => request.method === "thread/archive");
  assert.deepEqual(archives.map(threadOf), [FAKE_THREAD_ID]);
});

void test("a create cancelled after thread/start answered is archived once, by the caller holding its thread id", async () => {
  const world = supervisor(withholding((request) => request.method === "thread/inject_items"));
  const controller = new AbortController();
  const creating = world.create(controller.signal);
  await settle();
  controller.abort();
  const failure = await creating.then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof CodexThreadError);
  assert.equal(failure.threadId, FAKE_THREAD_ID);
  // What the executor does with a failure that names its thread.
  assert.equal(await world.archive(failure.threadId), true);

  const child = world.children[0];
  assert.ok(child !== undefined);
  child.send(JSON.stringify({
    id: requestId(child, (request) => request.method === "thread/inject_items"),
    result: {},
  }));
  await settle();
  const archives = child.requests.filter((request) => request.method === "thread/archive");
  assert.deepEqual(archives.map(threadOf), [FAKE_THREAD_ID]);
});

/** A reap that signals the fake child but leaves it alive until the test calls exit(). */
const reapWithoutExit = {
  reapChild: (child: AppServerChild): void => {
    (child as unknown as FakeAppServer).reaped += 1;
  },
};

void test("a call after an idle stop waits for the old child to exit before it spawns, so two children are never alive", async () => {
  const world = supervisor(standardReply(), reapWithoutExit);
  const alive = (): number => world.children.filter((child) => !child.exited).length;
  await world.read();
  world.timer.runDelay(IDLE_MS);
  const first = world.children[0];
  assert.ok(first !== undefined);
  assert.equal(first.reaped, 1);
  assert.equal(first.exited, false, "the stopped child is still dying");

  const next = world.read();
  await settle();
  assert.equal(world.children.length, 1, "no replacement spawns before the old child exits");
  assert.equal(alive(), 1);

  first.exit();
  assert.deepEqual(await next, { data: [], nextCursor: null });
  assert.equal(world.children.length, 2);
  assert.equal(alive(), 1);
});

void test("a cancelled create's outstanding reply holds off the idle stop; it is archived once and the child stops only afterwards", async () => {
  const world = supervisor(withholding((request) => request.method === "thread/start"));
  const controller = new AbortController();
  const creating = world.create(controller.signal);
  await settle();
  controller.abort();
  assert.equal(await reasonOf(creating), "cancelled");
  const child = world.children[0];
  assert.ok(child !== undefined);
  assert.equal(world.timer.countDelay(IDLE_MS), 0, "no idle stop is armed while the reply is owed");
  assert.equal(child.reaped, 0);

  child.send(JSON.stringify({
    id: requestId(child, (request) => request.method === "thread/start"),
    result: { thread: { id: FAKE_THREAD_ID } },
  }));
  await settle();
  const archives = child.requests.filter((request) => request.method === "thread/archive");
  assert.deepEqual(archives.map(threadOf), [FAKE_THREAD_ID]);
  assert.equal(child.reaped, 0, "the child outlives the late archive");

  assert.equal(world.timer.countDelay(IDLE_MS), 1);
  world.timer.runDelay(IDLE_MS);
  assert.equal(child.reaped, 1);
});

void test("a process group still alive at the bound refuses its waiter as deadline with caller time left, and a later call too, until the group is gone", async () => {
  let groupAlive = true;
  const world = supervisor(standardReply(), { processGroupAlive: () => groupAlive });
  const longCall = (): Promise<unknown> => world.server.call({
    method: "thread/items/list",
    params: { threadId: FAKE_THREAD_ID },
    remainingMs: () => 20_000,
    signal: new AbortController().signal,
  });
  await longCall();
  world.timer.runDelay(IDLE_MS);
  const waiting = longCall();
  await settle();
  world.timer.runDelay(PROCESS_GROUP_EXIT_BOUND_MS);
  assert.equal(await reasonOf(waiting), "deadline", "refused at the bound, not at the caller's 20 s");
  assert.ok(world.diagnostics.includes(
    "codex app-server process group outlived its kill; no replacement starts until it is gone",
  ));
  assert.equal(await reasonOf(longCall()), "deadline", "a call after the bound is refused while the group lives");
  assert.equal(world.children.length, 1, "nothing spawns beside a live group");

  groupAlive = false;
  world.timer.runDelay(PROCESS_GROUP_PROBE_INTERVAL_MS);
  await settle();
  assert.deepEqual(await longCall(), { data: [], nextCursor: null });
  assert.equal(world.children.length, 2, "probing continued, so a later call recovers once the group is gone");
});

void test("stopAndWaitForExit settles once the stopped child's process group is gone, not before", async () => {
  let groupAlive = true;
  const world = supervisor(standardReply(), { ...reapWithoutExit, processGroupAlive: () => groupAlive });
  await world.read();
  let settled: boolean | undefined;
  const stopping = world.server.stopAndWaitForExit().then((gone) => {
    settled = gone;
  });
  await settle();
  assert.equal(world.children[0]?.reaped, 1);
  assert.equal(settled, undefined, "the child is still running");

  world.children[0]?.exit();
  await settle();
  assert.equal(settled, undefined, "the child exited, but its process group lives on");

  groupAlive = false;
  world.timer.runDelay(PROCESS_GROUP_PROBE_INTERVAL_MS);
  await stopping;
  assert.equal(settled, true);
  assert.equal(await reasonOf(world.read()), "stopped", "the supervisor stays stopped");
});

void test("stopAndWaitForExit settles false at the bound when the process group lingers, and probing ends there", async () => {
  const world = supervisor(standardReply(), { processGroupAlive: () => true });
  await world.read();
  let settled: boolean | undefined;
  const stopping = world.server.stopAndWaitForExit().then((gone) => {
    settled = gone;
  });
  await settle();
  world.timer.runDelay(PROCESS_GROUP_PROBE_INTERVAL_MS);
  await settle();
  assert.equal(settled, undefined, "still probing while the group lives");
  assert.equal(world.timer.countDelay(PROCESS_GROUP_PROBE_INTERVAL_MS), 1);

  world.timer.runDelay(PROCESS_GROUP_EXIT_BOUND_MS);
  await stopping;
  assert.equal(settled, false);
  world.timer.runDelay(PROCESS_GROUP_PROBE_INTERVAL_MS);
  assert.equal(world.timer.countDelay(PROCESS_GROUP_PROBE_INTERVAL_MS), 0, "a stopped supervisor probes no longer");
});

void test("stop releases a call waiting for a dying child as stopped", async () => {
  const world = supervisor(standardReply(), reapWithoutExit);
  await world.read();
  world.timer.runDelay(IDLE_MS);
  const waiting = world.read();
  await settle();
  world.server.stop();
  assert.equal(await reasonOf(waiting), "stopped");
  assert.equal(world.children.length, 1);
});

void test("through real processes, no replacement starts until the previous app-server's whole process group is gone", {
  skip: process.platform === "win32" ? "POSIX process groups; on Windows taskkill /T /F ends the tree" : false,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-server-group-"));
  const launcherPath = join(directory, "codex-launcher");
  const spawnLog = join(directory, "spawns.log");
  await writeFile(launcherPath, groupLauncher(spawnLog), "utf8");
  await chmod(launcherPath, 0o755);
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const server = new CodexAppServer({
    executablePath: launcherPath,
    codexHome: directory,
    codexHomeSource: "config",
    workingDirectory: directory,
    idleStopMilliseconds: IDLE_MS,
    clientVersion: "test",
    timer,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const workers: number[] = [];
  t.after(async () => {
    server.stop();
    for (const pid of workers) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone, which is the expected state.
      }
    }
    await rm(directory, { recursive: true, force: true });
  });
  const describe = async (): Promise<Readonly<{ launcher: number; worker: number }>> => await server.call({
    method: "stub/describe",
    params: {},
    remainingMs: () => 20_000,
    signal: new AbortController().signal,
  }) as Readonly<{ launcher: number; worker: number }>;
  const spawns = async (): Promise<number> => (await readFile(spawnLog, "utf8")).split("\n").filter(Boolean).length;

  const first = await describe();
  workers.push(first.worker);
  assert.equal(await spawns(), 1);
  timer.runDelay(IDLE_MS);
  assert.equal(await waitUntil(() => !isAlive(first.launcher), CONNECTOR_TEST_HANG_CEILING_MS), true, "the launcher exits on SIGTERM");
  assert.equal(isAlive(first.worker), true, "the worker ignores SIGTERM and lives on in the group");

  const stepProbe = (): void => {
    if (timer.countDelay(PROCESS_GROUP_PROBE_INTERVAL_MS) > 0) {
      timer.runDelay(PROCESS_GROUP_PROBE_INTERVAL_MS);
    }
  };
  const next = describe();
  for (let probe = 0; probe < 5; probe += 1) {
    await settle();
    stepProbe();
    // The supervisor records a child the moment it spawns one.
    assert.equal(server.pid, undefined, "no replacement while a member of the old group is alive");
  }

  timer.runDelay(CODEX_CATALOG_KILL_GRACE_MS);
  assert.equal(await waitUntil(() => !isAlive(first.worker), CONNECTOR_TEST_HANG_CEILING_MS), true, "the SIGKILL ends the worker");
  await settle();
  stepProbe();
  const second = await next;
  workers.push(second.worker);
  assert.equal(await spawns(), 2);
  assert.notEqual(second.launcher, first.launcher);
});

/** Starts a create whose thread/start is withheld, with its caller still waiting. */
async function pendingCreate(overrides: Partial<CodexAppServerOptions> = {}) {
  const world = supervisor(withholding((request) => request.method === "thread/start"), overrides);
  const creating = world.create();
  await settle();
  const child = world.children[0];
  assert.ok(child !== undefined);
  const startId = requestId(child, (request) => request.method === "thread/start");
  return { world, child, creating, startId };
}

void test("a capability reply after the startup deadline cannot release thread/start", async () => {
  let now = 0;
  const world = supervisor(withholding((request) => request.method === "thread/items/list"), { clock: () => now });
  const creating = assert.rejects(world.create(), { reason: "start-timeout", message: "startup timed out at thread/items/list" });
  await settle();
  const child = world.children[0];
  assert.ok(child !== undefined);
  const probeId = requestId(child, (request) => request.method === "thread/items/list");
  assert.equal(world.timer.countDelay(25_000), 1);
  now = 25_001;
  child.send(JSON.stringify({ id: probeId, error: { code: -32601, message: "not supported yet" } }));

  await creating;
  assert.deepEqual(child.methods(), ["initialize", "initialized", "thread/items/list"]);
  assert.equal(child.reaped, 1);
});

const pendingOrphanLines = (world: ReturnType<typeof supervisor>): string[] =>
  world.diagnostics.filter((line) => line.startsWith("a pending codex thread/start") && line.endsWith("may be orphaned"));

void test("a create still waiting when the child ends gets eof, and its possible orphan is logged exactly once", async () => {
  const { world, child, creating } = await pendingCreate();
  child.exit(1);
  const failure = await creating.then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof CodexThreadError);
  assert.equal(failure.reason, "eof");
  assert.equal(failure.threadId, undefined);
  assert.deepEqual(pendingOrphanLines(world), [
    "a pending codex thread/start gave no reply before the app-server ended; anything it created may be orphaned",
  ]);
});

void test("an oversized reply pinned on a waiting create is refused and logged as a possible orphan", async () => {
  const { world, child, creating, startId } = await pendingCreate({ maxReplyLineLength: 200 });
  child.send(`{"id":${String(startId)},"result":{"thread":{"id":"${FAKE_THREAD_ID}","padding":"${"x".repeat(300)}"}}}`);
  assert.equal(await reasonOf(creating), "oversized-reply");
  assert.deepEqual(pendingOrphanLines(world), [
    "a pending codex thread/start gave a reply over the line cap; anything it created may be orphaned",
  ]);
  assert.equal(child.reaped, 0);
});

void test("CODEX_HOME comes from config, then the connector's environment, then the home default", () => {
  assert.deepEqual(resolveCodexHome("/configured", { CODEX_HOME: "/inherited" }, "/srv/operator"), {
    path: "/configured",
    source: "config",
  });
  assert.deepEqual(resolveCodexHome(undefined, { CODEX_HOME: "/inherited" }, "/srv/operator"), {
    path: "/inherited",
    source: "environment",
  });
  assert.deepEqual(resolveCodexHome(undefined, { CODEX_HOME: "" }, "/srv/operator"), {
    path: join("/srv/operator", ".codex"),
    source: "default",
  });
});

void test("the CODEX_HOME check ignores a trailing separator", async () => {
  assert.equal(await sameCodexHome("/srv/operator/.codex", "/srv/operator/.codex/", "linux"), true);
  assert.equal(await sameCodexHome("/srv/operator/.codex", "/srv/other/.codex", "linux"), false);
});

void test("on Windows the CODEX_HOME check ignores drive-letter and path case and either separator", async () => {
  assert.equal(await sameCodexHome("D:\\Data\\Codex", "d:/data/CODEX/", "win32"), true);
  assert.equal(await sameCodexHome("D:\\Data\\Codex", "E:\\Data\\Codex", "win32"), false);
});

void test("waiting Codex resolves both Windows folders before comparing them", async () => {
  const resolved = new Map([
    ["C:\\Codex link", "D:\\Data\\Codex"],
    ["d:/data/CODEX/", "d:/Data/Codex"],
    ["E:\\Codex", "E:\\Codex"],
  ]);
  const readDirectory = (path: string) => {
    const directory = resolved.get(path);
    return directory === undefined ? Promise.reject(new Error("folder missing")) : Promise.resolve(directory);
  };
  assert.equal(await sameReadableCodexDirectory("C:\\Codex link", "d:/data/CODEX/", "win32", readDirectory), true);
  assert.equal(await sameReadableCodexDirectory("C:\\Codex link", "E:\\Codex", "win32", readDirectory), false);
  await assert.rejects(sameReadableCodexDirectory("C:\\Missing", "C:\\Missing", "win32", readDirectory), /folder missing/u);
  await assert.rejects(sameReadableCodexDirectory("C:relative", "D:\\Data\\Codex", "win32", readDirectory), /absolute Codex folder/u);
});

void test("the CODEX_HOME check accepts a configured path through a symlink, as codex reports it resolved", {
  skip: process.platform === "win32" ? "creating a symlink needs a privilege Windows runners lack" : false,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-codex-home-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const real = join(directory, "real");
  await mkdir(real);
  await symlink(real, join(directory, "linked"));
  assert.equal(await sameCodexHome(await realpath(real), join(directory, "linked"), process.platform), true);
});

for (const executable of ["configured executable", "login-shell shim", "service PATH shim"]) void test(`app-server runs the ${executable} under the configured CODEX_HOME`, {
  skip: process.platform === "win32" ? "the stub executable is a POSIX script" : false,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-server-stub-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const codexHome = join(directory, "codex-home");
  await mkdir(codexHome);
  const diagnostics: string[] = [];
  const configArgs = ["-c", "model_provider='cairn-gateway'"];
  let stubPath: string | undefined;
  let environment: NodeJS.ProcessEnv | undefined;
  if (executable === "configured executable") {
    stubPath = join(directory, "codex-stub");
    await writeFile(stubPath, `#!${process.execPath}\n${stubExecutable()}`, { mode: 0o755 });
  } else {
    const shim = await loginShellAgent(directory, "codex", stubExecutable());
    environment = executable === "login-shell shim" ? shim.environment : {
      ...shim.environment, SHELL: join(directory, "no-login-shell"), CAIRN_INSTALLED_AGENT_KINDS: "codex",
      PATH: [dirname(shim.executable), dirname(process.execPath)].join(delimiter),
    };
  }
  const server = createCodexAppServer({
    codexHome,
    ...(stubPath === undefined ? {} : { codexExecutablePath: stubPath }),
    inlineClipBytes: DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
    replyFrameBytes: MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
    appServerIdleStopMilliseconds: DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
  }, (message) => diagnostics.push(message), new ManualTimer(), configArgs, undefined, environment);
  t.after(() => server.stop());

  const described = await server.call({
    method: "stub/describe",
    params: {},
    remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MS,
    signal: new AbortController().signal,
  }) as Readonly<{ cwd: string; codexHome: string; argv: readonly string[] }>;

  assert.equal(described.codexHome, codexHome);
  assert.deepEqual(described.argv, ["app-server", "-c", "model_provider='cairn-gateway'"]);
  assert.equal(described.cwd, await realpath(homedir()));
  const repositoryRoot = resolve(fileURLToPath(import.meta.url), "../../../..");
  const inside = relative(repositoryRoot, described.cwd);
  assert.ok(inside.startsWith("..") || resolve(inside) === inside, "the working directory is outside the install tree");
  assert.ok(diagnostics.some((line) => line.endsWith("CODEX_HOME from config")));

  const pid = server.pid;
  assert.ok(pid !== undefined);
  server.stop();
  assert.equal(await waitUntil(() => !isAlive(pid), CONNECTOR_TEST_HANG_CEILING_MS), true, "the stub exits on stop");
});

void test("stopping app-server cancels a pending login-shell lookup", { skip: process.platform === "win32" }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-server-lookup-"));
  const receipt = join(directory, "pid");
  const workerReceipt = join(directory, "worker-pid");
  const shell = join(directory, "shell");
  const worker = join(directory, "worker.cjs");
  let shellPid: number | undefined;
  let workerPid: number | undefined;
  const server = new CodexAppServer({
    executablePath: undefined, codexHome: directory, codexHomeSource: "config", workingDirectory: directory,
    env: { HOME: directory, PATH: directory, SHELL: shell, RECEIPT: receipt, WORKER_RECEIPT: workerReceipt,
      NODE: process.execPath, WORKER: worker }, idleStopMilliseconds: IDLE_MS,
    clientVersion: "fixture", timer: new ManualTimer(), onDiagnostic: () => undefined,
  });
  context.after(async () => {
    server.stop();
    for (const pid of [workerPid, shellPid]) {
      if (pid !== undefined && isAlive(pid)) process.kill(pid, "SIGKILL");
    }
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(worker, 'process.on("SIGTERM", () => {});\n'
    + 'require("node:fs").writeFileSync(process.env.WORKER_RECEIPT, String(process.pid));\n'
    + 'setInterval(() => {}, 1000);\n');
  await writeFixtureLoginShell(shell, 'printf "%s\\n" "$$" > "$RECEIPT"; "$NODE" "$WORKER" & wait "$!"');
  const call = reasonOf(server.call({ method: "stub/describe", params: {}, signal: context.signal, remainingMs: () => BUDGET_MS }));
  assert.ok(await waitUntil(() => {
    try {
      const shellReading = Number(readFileSync(receipt, "utf8"));
      if (Number.isSafeInteger(shellReading) && shellReading > 0) shellPid = shellReading;
      const workerReading = Number(readFileSync(workerReceipt, "utf8"));
      if (Number.isSafeInteger(workerReading) && workerReading > 0) workerPid = workerReading;
      return shellPid !== undefined && workerPid !== undefined;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }, CONNECTOR_TEST_HANG_CEILING_MS));
  assert.ok(await server.stopAndWaitForExit());
  assert.ok(workerPid !== undefined && !isAlive(workerPid), "stop must reap the SIGTERM-resistant profile child holding the lookup pipes");
  assert.equal(await Promise.race([call, settle().then(() => "lookup still pending")]), "stopped");
  assert.ok(shellPid !== undefined && !isAlive(shellPid), "stop must reap the lookup shell");
});

void test("the POSIX login-shell lookup timeout refuses startup before its cap", { skip: process.platform === "win32" }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-app-server-lookup-timeout-"));
  const shell = join(directory, "shell");
  const timer = new ManualTimer();
  let now = 0;
  const server = new CodexAppServer({
    executablePath: undefined, codexHome: directory, codexHomeSource: "config", workingDirectory: directory,
    env: { HOME: directory, PATH: directory, SHELL: shell }, idleStopMilliseconds: IDLE_MS,
    clientVersion: "fixture", timer, clock: () => now, onDiagnostic: () => undefined,
  });
  context.after(async () => {
    await server.stopAndWaitForExit();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFixtureLoginShell(shell, "exec /bin/cat");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const starting = assert.rejects(server.call({ method: "thread/start", params: {}, signal: context.signal, remainingMs: () => 58_999 }),
    { reason: "start-timeout", message: "startup timed out at executable lookup" });
  assert.equal(timer.countDelay(25_000), 1);
  now = 15_000;
  context.mock.timers.tick(now);
  await starting;
  assert.equal(server.pid, undefined);
});

function stubExecutable(): string {
  return `const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const answer = (body) => process.stdout.write(JSON.stringify({ id: request.id, ...body }) + "\\n");
  if (request.method === "initialize") {
    answer({ result: { userAgent: "stub/0.159.0 (stub)", codexHome: process.env.CODEX_HOME } });
  } else if (request.method === "stub/describe") {
    answer({ result: { cwd: process.cwd(), codexHome: process.env.CODEX_HOME, argv: process.argv.slice(2) } });
  } else {
    answer({ error: { code: -32601, message: "not supported yet" } });
  }
});
`;
}

/**
 * A shim-like launcher: it answers JSON-RPC, exits on SIGTERM, and starts a worker that ignores
 * SIGTERM. It describes itself only once the worker's handler is installed.
 */
function groupLauncher(spawnLog: string): string {
  return `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + "\\n");
const worker = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "pipe", "ignore"] });
const workerReady = new Promise((resolve) => worker.stdout.once("data", resolve));
process.on("SIGTERM", () => process.exit(0));
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const answer = (body) => process.stdout.write(JSON.stringify({ id: request.id, ...body }) + "\\n");
  if (request.method === "initialize") {
    answer({ result: { userAgent: "stub/0.159.0 (stub)", codexHome: process.env.CODEX_HOME } });
  } else if (request.method === "stub/describe") {
    workerReady.then(() => answer({ result: { launcher: process.pid, worker: worker.pid } }));
  } else {
    answer({ error: { code: -32601, message: "not supported yet" } });
  }
});
`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
