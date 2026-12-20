import assert from "node:assert/strict";
import test from "node:test";

import { createAgentIdentities } from "../src/agent-identity-runtime.ts";
import {
  CAIRN_CODEX_SESSION_LINE,
  CodexThreadError,
  openCodexThread,
} from "../src/codex-thread.ts";
import { PROCESS_GROUP_EXIT_BOUND_MS, type AppServerChild } from "../src/transcript/codex/app-server.ts";
import {
  FAKE_THREAD_ID,
  FakeAppServer,
  fakeAppServerWorld,
  fakeThreadServers,
  NIL_THREAD_ID,
  standardReply,
  type Reply,
} from "./support/fake-app-server.mts";
import { settle } from "./support/settle.mts";

const THREAD_ID = FAKE_THREAD_ID;

function harness(reply: Reply, remainingMs = 5_000, overrides: Parameters<typeof fakeThreadServers>[1] = {}) {
  const world = fakeThreadServers(reply, overrides);
  const controller = new AbortController();
  let remaining = remainingMs;
  const options = {
    startServer: world.startServer,
    cwd: "/spawn/project",
    remainingMs: () => remaining,
    signal: controller.signal,
    onDiagnostic: world.onDiagnostic,
  };
  return {
    ...world,
    controller,
    options,
    child: () => {
      const child = world.children[0];
      assert.ok(child !== undefined, "a child was started");
      return child;
    },
    setRemaining: (value: number) => {
      remaining = value;
    },
  };
}

/** A reap that signals the fake child but leaves it running until the test calls exit(). */
const reapWithoutExit = {
  reapChild: (child: AppServerChild): void => {
    (child as unknown as FakeAppServer).reaped += 1;
  },
};

void test("the exchange starts the thread in the requested directory and injects the session line", async () => {
  const world = harness(standardReply());
  const thread = await openCodexThread(world.options);

  assert.equal(thread.threadId, THREAD_ID);
  const child = world.child();
  assert.deepEqual(child.methods(), [
    "initialize",
    "initialized",
    "thread/items/list",
    "thread/start",
    "thread/inject_items",
  ]);
  assert.deepEqual(child.requests[3]?.params, { cwd: "/spawn/project" });
  assert.deepEqual(child.requests[4]?.params, {
    threadId: THREAD_ID,
    items: [{
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: CAIRN_CODEX_SESSION_LINE }],
    }],
  });
});

void test("a thread create runs on its own child, which has exited before openCodexThread returns", async () => {
  const world = harness(standardReply(), 5_000, reapWithoutExit);
  let returned = false;
  const opening = openCodexThread(world.options).finally(() => {
    returned = true;
  });
  await settle();

  const child = world.child();
  assert.equal(child.reaped, 1, "the create stopped its child once the thread was injected");
  assert.equal(returned, false, "the create waits while the child is still running");

  child.exit();
  const thread = await opening;
  assert.equal(thread.threadId, THREAD_ID);
  assert.equal(child.exited, true);

  const second = openCodexThread(world.options);
  await settle();
  world.children[1]?.exit();
  await second;
  assert.equal(world.children.length, 2, "the next create starts a fresh child");
  assert.equal(world.servers.length, 2);
});

void test("a create whose child's process group outlives the kill bound fails as deadline, naming the thread", async () => {
  const world = harness(standardReply(), 5_000, { processGroupAlive: () => true });
  const opening = openCodexThread(world.options).then(() => undefined, (error: unknown) => error);
  await settle();

  assert.equal(world.child().reaped, 1);
  world.timer.runDelay(PROCESS_GROUP_EXIT_BOUND_MS);
  const failure = await opening;
  assert.ok(failure instanceof CodexThreadError);
  assert.equal(failure.reason, "deadline");
  assert.equal(failure.threadId, THREAD_ID, "the caller archives a thread whose writer may still be held");
});

void test("an error reply fails the exchange, and the create's child is stopped", async () => {
  const world = harness(standardReply({
    "thread/inject_items": (id) => JSON.stringify({ id, error: { code: -32600, message: "no" } }),
  }));
  await assert.rejects(
    openCodexThread(world.options),
    (error: unknown) => error instanceof CodexThreadError && error.reason === "rpc-error" && error.rpcCode === -32600,
  );
  assert.equal(world.child().reaped, 1);
});

void test("output closing before the reply fails as end of file", async () => {
  const world = harness(standardReply({
    "thread/start": () => {
      queueMicrotask(() => world.child().stdout.end());
      return undefined;
    },
  }));
  await assert.rejects(
    openCodexThread(world.options),
    (error: unknown) => error instanceof CodexThreadError && error.reason === "eof",
  );
  assert.equal(world.child().reaped, 1);
});

void test("an exited child fails the exchange as end of file", async () => {
  const world = harness(standardReply({
    initialize: () => {
      queueMicrotask(() => world.child().exit());
      return undefined;
    },
  }));
  await assert.rejects(
    openCodexThread(world.options),
    (error: unknown) => error instanceof CodexThreadError && error.reason === "eof",
  );
});

void test("provider and child text never reaches an error or a diagnostic, only the method and a numeric code", async () => {
  const marker = "PROVIDER-TEXT-7f3a";
  const seen: string[] = [];

  const refused = harness(standardReply({
    "thread/start": (id) => JSON.stringify({ id, error: { code: -32603, message: marker } }),
  }));
  const refusal = await openCodexThread(refused.options).catch((error: unknown) => error);
  assert.ok(refusal instanceof CodexThreadError);
  assert.equal(refusal.reason, "rpc-error");
  assert.match(refusal.message, /thread\/start/u);
  assert.match(refusal.message, /-32603/u);
  seen.push(refusal.message, ...refused.diagnostics);

  const failing = harness(() => undefined);
  const opening = openCodexThread(failing.options).catch((error: unknown) => error);
  await settle();
  failing.child().emit("error", new Error(marker));
  const childFailure = await opening;
  assert.ok(childFailure instanceof CodexThreadError);
  seen.push(childFailure.message, ...failing.diagnostics);

  assert.ok(seen.length > 0);
  assert.equal(seen.some((text) => text.includes(marker)), false, JSON.stringify(seen));
});

void test("a failed injection still names the thread thread/start created, so it can be archived", async () => {
  const world = harness(standardReply({
    "thread/inject_items": (id) => JSON.stringify({ id, error: { code: -32603, message: "lost" } }),
  }));
  const failure = await openCodexThread(world.options).catch((error: unknown) => error);

  assert.ok(failure instanceof CodexThreadError);
  assert.equal(failure.threadId, THREAD_ID);
  assert.equal(world.child().reaped, 1);
});

void test("a create never restarts or interrupts the shared child's chat reads", async () => {
  const answered = standardReply();
  const isChatRead = (request: Record<string, unknown>): boolean => request.method === "thread/items/list"
    && (request.params as Record<string, unknown> | undefined)?.threadId !== NIL_THREAD_ID;
  const shared = fakeAppServerWorld((request) => (isChatRead(request) ? undefined : answered(request)));
  const read = shared.server.call({
    method: "thread/items/list",
    params: { threadId: THREAD_ID, limit: 50 },
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
  });
  await settle();
  const sharedChild = shared.children[0];
  assert.ok(sharedChild !== undefined, "the chat read started the shared child");

  const creators = fakeThreadServers();
  const identities = createAgentIdentities({
    path: "/unused/agent-identities.json",
    herdrSession: "default",
    startCodexThreadServer: creators.startServer,
    startMuseSessionServer: () => { throw new Error("no muse serve in this test"); },
    timer: creators.timer,
    onDiagnostic: creators.onDiagnostic,
  });
  const routeFlags = ["-c", "model_provider='cairn-gateway'"];
  const thread = await identities.port.openCodexThread({
    cwd: "/spawn/project",
    configArgs: routeFlags,
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
  });
  await identities.port.archiveCodexThread({ threadId: thread.threadId, signal: new AbortController().signal });

  assert.equal(shared.children.length, 1, "the shared child was never replaced");
  assert.equal(sharedChild.reaped, 0, "the shared child was never stopped");
  assert.equal(sharedChild.methods().includes("thread/start"), false);
  assert.equal(sharedChild.methods().includes("thread/archive"), false);
  assert.equal(creators.children.length, 2, "the create and the archive each ran their own child");
  assert.deepEqual(creators.launches.map((launch) => launch.configArgs), [routeFlags, []], "only the create carries the route's flags");

  const readRequest = sharedChild.requests.find(isChatRead);
  assert.ok(readRequest !== undefined);
  sharedChild.send(JSON.stringify({ id: readRequest.id, result: { data: [], nextCursor: null } }));
  assert.deepEqual(await read, { data: [], nextCursor: null }, "the chat read in flight completes");
});
