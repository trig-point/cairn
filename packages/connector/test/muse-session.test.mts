import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createMuseServeClient } from "../src/agent-session-clients.ts";
import { readAgentVersion } from "../src/launch-models.ts";
import { agentStartEnvironment, posixAgentStartEnvironment } from "../src/github-lane-environment.ts";
import type { AgentIdentityRecord } from "../src/agent-identities.ts";
import { buildLaunchFlags } from "../src/actions/launch-flags.ts";
import { museLaunch } from "../src/muse-launch-env.ts";
import {
  prepareLaunchIdentity,
  type LaunchIdentityRequest,
  type LaunchIdentityStore,
  type LaunchProgress,
} from "../src/launch-identity.ts";
import { MuseSessionError, newMuseSessionId, openGeminiSession, openMuseSession, type MuseSessionServer } from "../src/muse-session.ts";
import { findGeminiSession, findMuseSession, listGeminiSessions, listMuseSessions } from "../src/sessions/muse.ts";
import { SessionListRefusal } from "../src/sessions/types.ts";
import { MuseServeClient, MuseServeError, type MuseServeChild } from "../src/transcript/muse/serve-client.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { settle } from "./support/settle.mts";

const capturedSessionRead = JSON.parse(
  readFileSync(new URL("./fixtures/muse-session-read.json", import.meta.url), "utf8"),
) as Record<string, unknown> & { session: Record<string, unknown> };
const capturedSessionRename = JSON.parse(
  readFileSync(new URL("./fixtures/muse-session-rename.json", import.meta.url), "utf8"),
) as { jsonrpc: string; result: { commandId: string; status: string; name: string } };
assert.equal(typeof capturedSessionRename.result.commandId, "string");
assert.equal(capturedSessionRename.result.status, "accepted");
assert.equal(typeof capturedSessionRename.result.name, "string");

const SESSION_ID = "01a1355c-5afa-70a9-812b-2e226140e871";
const CAIRN_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";

type ReplyMode = "ok" | "rpc-error" | "never" | "spawn-error";

class FakeServeChild extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public pid: number | undefined = 4242;
  public readonly requests: { method: string | undefined; params: Record<string, unknown> | undefined }[] = [];
  public killed: string[] = [];
  public exitOnKill = true;
  public spawnFailed = false;
  public exitOnSessionStart = false;
  public splitUtf8 = false;
  public afterInitializeReply: (() => void) | undefined;
  public renameStatus = "accepted";
  public renameErrorCode: number | undefined;
  public renameGate: Promise<void> | undefined;
  public onRename: (() => void) | undefined;
  public onStart: (() => void) | undefined;
  public neverRename = false;
  public sessionStore: Map<string, boolean> | undefined;
  public readonly sessions = new Set<string>();
  readonly #mode: ReplyMode;
  #buffer = "";

  public constructor(mode: ReplyMode) {
    super();
    this.#mode = mode;
    this.stdin.on("data", (chunk: Buffer) => {
      this.#buffer += chunk.toString("utf8");
      let index = this.#buffer.indexOf("\n");
      while (index >= 0) {
        const line = this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + 1);
        index = this.#buffer.indexOf("\n");
        if (line.trim().length > 0) this.#answer(JSON.parse(line) as Record<string, unknown>);
      }
    });
  }

  #answer(request: Record<string, unknown>): void {
    const method = typeof request.method === "string" ? request.method : undefined;
    this.requests.push({ method, params: request.params as Record<string, unknown> | undefined });
    if (this.#mode === "never" || this.#mode === "spawn-error" || request.id === undefined) return;
    if (method === "initialize") {
      this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { serverInfo: { name: "muse", version: "1.5.5" } } })}\n`);
      this.afterInitializeReply?.();
      return;
    }
    if (this.exitOnSessionStart && method === "session/start") {
      this.exit();
      return;
    }
    if (this.#mode === "rpc-error") {
      this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "bad params", data: { kind: "invalidParams" } } })}\n`);
      return;
    }
    const params = request.params as Record<string, unknown>;
    if (method === "session/start" && typeof params.sessionId === "string") {
      this.onStart?.();
      this.sessions.add(params.sessionId);
      if (this.sessionStore !== undefined) {
        for (const [sessionId, named] of this.sessionStore) {
          if (!named) this.sessionStore.delete(sessionId);
        }
        this.sessionStore.set(params.sessionId, false);
      }
    }
    if (method === "session/rename") {
      this.#rename(request, params);
      return;
    }
    const reply = `${JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: { session: { sessionId: params.sessionId, status: "idé" }, viewCursor: "" },
    })}\n`;
    if (!this.splitUtf8) {
      this.stdout.write(reply);
      return;
    }
    const bytes = Buffer.from(reply, "utf8");
    const splitAt = bytes.indexOf(0xc3) + 1;
    this.stdout.write(bytes.subarray(0, splitAt));
    queueMicrotask(() => this.stdout.write(bytes.subarray(splitAt)));
  }

  #rename(request: Record<string, unknown>, params: Record<string, unknown>): void {
    this.onRename?.();
    if (this.neverRename) return;
    const answer = () => {
      const missing = this.sessionStore !== undefined && !this.sessionStore.has(String(params.sessionId));
      const code = this.renameErrorCode ?? (missing ? -32000 : undefined);
      if (code !== undefined) {
        this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message: "rename failed" } })}\n`);
        return;
      }
      if (this.sessionStore !== undefined) this.sessionStore.set(String(params.sessionId), true);
      this.stdout.write(`${JSON.stringify({ ...capturedSessionRename, id: request.id, result: {
        ...capturedSessionRename.result, commandId: params.commandId, status: this.renameStatus, name: params.name,
      } })}\n`);
    };
    if (this.renameGate === undefined) answer();
    else void this.renameGate.then(answer);
  }

  public kill(signal?: string): boolean {
    this.killed.push(signal ?? "SIGTERM");
    if (this.spawnFailed) return false;
    if (this.exitOnKill) queueMicrotask(() => this.exit());
    return true;
  }

  public exit(): void {
    this.emit("exit", 0, null);
  }
}

function serveHarness(mode: ReplyMode = "ok") {
  const child = new FakeServeChild(mode);
  const diagnostics: string[] = [];
  const client = new MuseServeClient({
    cwd: "/spawn/project",
    clientVersion: "test",
    onDiagnostic: (message) => diagnostics.push(message),
    startChild: () => {
      if (mode === "spawn-error") {
        child.spawnFailed = true;
        child.pid = undefined;
        const error = new Error("spawn muse ENOENT") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        queueMicrotask(() => child.emit("error", error));
      }
      return child as unknown as MuseServeChild;
    },
  });
  return { child, client, diagnostics };
}

function openOptions(client: MuseServeClient, overrides: Record<string, unknown> = {}) {
  return {
    startServer: () => client,
    cwd: "/spawn/project",
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
    onDiagnostic: () => undefined,
    newSessionId: () => SESSION_ID,
    ...overrides,
  };
}

void test("an abort after initialize creates no session and waits for child exit", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const { child, client } = serveHarness();
  const controller = new AbortController();
  child.afterInitializeReply = () => controller.abort();
  let exited = false;
  child.once("exit", () => { exited = true; });
  await assert.rejects(
    openMuseSession(openOptions(client, { signal: controller.signal })),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "cancelled",
  );
  assert.deepEqual(child.requests.map((request) => request.method), ["initialize"]);
  assert.deepEqual([...child.sessions], []);
  assert.equal(exited, true);
});

void test("a muse session id the connector mints is a lowercase UUIDv7", () => {
  const minted = newMuseSessionId();
  assert.match(minted, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
});

void test("a new Muse session receives a durable unique name before its host exits", async () => {
  const { child, client } = serveHarness();
  const opened = await openMuseSession(openOptions(client));
  const rename = child.requests.find((request) => request.method === "session/rename");
  assert.equal(opened.sessionId, SESSION_ID);
  assert.equal(rename?.params?.sessionId, SESSION_ID);
  assert.equal(rename?.params?.name, SESSION_ID);
  assert.match(String(rename?.params?.commandId), /^[0-9a-f-]{36}$/u);
});

void test("a Muse session is refused when its durable name is not accepted", async () => {
  const { child, client } = serveHarness();
  child.renameStatus = "rejected";
  await assert.rejects(openMuseSession(openOptions(client)),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "rpc-error");
  assert.ok(child.killed.length > 0 || child.stdin.writableEnded);
});

void test("concurrent Muse creates keep both sessions until each host exits", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const first = serveHarness();
  const second = serveHarness();
  const third = serveHarness();
  const sessions = new Map<string, boolean>();
  first.child.sessionStore = sessions;
  second.child.sessionStore = sessions;
  third.child.sessionStore = sessions;
  const starts: string[] = [];
  second.child.onStart = () => starts.push("second");
  third.child.onStart = () => starts.push("third");
  const rename = Promise.withResolvers<void>();
  first.child.renameGate = rename.promise;
  first.child.exitOnKill = false;
  const nextId = "01a1355c-5afa-70a9-812b-2e226140e872";
  const lastId = "01a1355c-5afa-70a9-812b-2e226140e873";
  const firstOpening = openMuseSession(openOptions(first.client));
  await settle();
  assert.ok(first.child.requests.some((request) => request.method === "session/rename"));
  const secondOpening = openMuseSession(openOptions(second.client, { newSessionId: () => nextId }));
  const thirdOpening = openMuseSession(openOptions(third.client, { newSessionId: () => lastId }));
  const outcomes = Promise.allSettled([firstOpening, secondOpening, thirdOpening]);
  await settle();
  const startedBeforeRename = second.child.requests.some((request) => request.method === "session/start");
  rename.resolve();
  await settle();
  const startedBeforeExit = second.child.requests.some((request) => request.method === "session/start");
  first.child.exit();
  const results = await outcomes;
  assert.equal(startedBeforeRename, false);
  assert.equal(startedBeforeExit, false);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "fulfilled", "fulfilled"]);
  assert.deepEqual(starts, ["second", "third"]);
  assert.deepEqual([...sessions], [[SESSION_ID, true], [nextId, true], [lastId, true]]);
});

void test("an older Muse without session rename keeps the created session and records a diagnostic", async () => {
  const { child, client } = serveHarness();
  child.renameErrorCode = -32601;
  const diagnostics: string[] = [];
  const opened = await openMuseSession(openOptions(client, { onDiagnostic: (message: string) => diagnostics.push(message) }));
  assert.equal(opened.sessionId, SESSION_ID);
  assert.ok(diagnostics.some((message) => message.includes("session/rename")));
  assert.ok(child.killed.length > 0);
});

void test("a Muse rename RPC error refuses the create and releases the next launch", async () => {
  const first = serveHarness();
  first.child.renameErrorCode = -32000;
  const second = serveHarness();
  await assert.rejects(openMuseSession(openOptions(first.client)),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "rpc-error" && error.rpcCode === -32000);
  assert.ok(first.child.killed.length > 0);
  assert.equal((await openMuseSession(openOptions(second.client))).sessionId, SESSION_ID);
});

void test("a Muse rename deadline stops the host and releases the next launch", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const first = serveHarness();
  first.child.neverRename = true;
  const opening = openMuseSession(openOptions(first.client, { remainingMs: () => 1_000 }));
  const refused = assert.rejects(opening, (error: unknown) => error instanceof MuseSessionError && error.reason === "deadline");
  await settle();
  assert.ok(first.child.requests.some((request) => request.method === "session/rename"));
  context.mock.timers.tick(1_000);
  await refused;
  assert.ok(first.child.killed.length > 0);
  const second = serveHarness();
  assert.equal((await openMuseSession(openOptions(second.client))).sessionId, SESSION_ID);
});

void test("an abort after Muse session start stops the host and releases the next launch", async () => {
  const first = serveHarness();
  const controller = new AbortController();
  first.child.onRename = () => controller.abort();
  await assert.rejects(openMuseSession(openOptions(first.client, { signal: controller.signal })),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "cancelled");
  assert.ok(first.child.requests.some((request) => request.method === "session/start"));
  assert.ok(first.child.killed.length > 0);
  const second = serveHarness();
  assert.equal((await openMuseSession(openOptions(second.client))).sessionId, SESSION_ID);
});

void test("an aborted queued Muse create leaves the next waiter able to start", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const first = serveHarness();
  const held = Promise.withResolvers<void>();
  first.child.renameGate = held.promise;
  const opening = openMuseSession(openOptions(first.client));
  await settle();
  const second = serveHarness();
  const controller = new AbortController();
  const waiting = openMuseSession(openOptions(second.client, { signal: controller.signal }));
  const refused = assert.rejects(waiting, (error: unknown) => error instanceof MuseSessionError && error.reason === "cancelled");
  controller.abort();
  await refused;
  assert.equal(second.child.requests.length, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const third = serveHarness();
  const following = openMuseSession(openOptions(third.client));
  held.resolve();
  await opening;
  assert.equal((await following).sessionId, SESSION_ID);
});

void test("a queued Muse create expires on its own deadline and leaves the next waiter able to start", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const first = serveHarness();
  const held = Promise.withResolvers<void>();
  first.child.renameGate = held.promise;
  const opening = openMuseSession(openOptions(first.client));
  await settle();
  const second = serveHarness();
  const controller = new AbortController();
  const waiting = openMuseSession(openOptions(second.client, { signal: controller.signal, remainingMs: () => 1_000 }));
  const refused = assert.rejects(waiting, (error: unknown) => error instanceof MuseSessionError && error.reason === "deadline");
  await settle();
  context.mock.timers.tick(1_000);
  await refused;
  assert.equal(second.child.requests.length, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const third = serveHarness();
  const following = openMuseSession(openOptions(third.client));
  held.resolve();
  await opening;
  assert.equal((await following).sessionId, SESSION_ID);
});

void test("a Muse create cancelled while its host exits refuses and releases the queue", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const first = serveHarness();
  first.child.exitOnKill = false;
  const controller = new AbortController();
  const opening = openMuseSession(openOptions(first.client, { signal: controller.signal }));
  const refused = assert.rejects(opening, (error: unknown) => error instanceof MuseSessionError && error.reason === "cancelled");
  await settle();
  assert.deepEqual(first.child.killed, ["SIGTERM"]);
  const next = serveHarness();
  const following = openMuseSession(openOptions(next.client));
  controller.abort();
  first.child.exit();
  await refused;
  assert.equal((await following).sessionId, SESSION_ID);
});

void test("a Muse create whose deadline expires while its host exits refuses and releases the queue", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const first = serveHarness();
  first.child.exitOnKill = false;
  let remaining = 5_000;
  const opening = openMuseSession(openOptions(first.client, { remainingMs: () => remaining }));
  const refused = assert.rejects(opening, (error: unknown) => error instanceof MuseSessionError && error.reason === "deadline");
  await settle();
  assert.deepEqual(first.child.killed, ["SIGTERM"]);
  const next = serveHarness();
  const following = openMuseSession(openOptions(next.client));
  remaining = 0;
  first.child.exit();
  await refused;
  assert.equal((await following).sessionId, SESSION_ID);
});

void test("a queued Muse deadline read that throws rejects and releases the next waiter", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const first = serveHarness();
  first.child.exitOnKill = false;
  const opening = openMuseSession(openOptions(first.client));
  await settle();
  assert.deepEqual(first.child.killed, ["SIGTERM"]);
  const second = serveHarness();
  const failure = new Error("deadline read failed");
  let reads = 0;
  const waiting = openMuseSession(openOptions(second.client, { remainingMs: () => {
    reads += 1;
    if (reads > 1) throw failure;
    return 5_000;
  } }));
  const refused = assert.rejects(waiting, (error: unknown) => error === failure);
  const third = serveHarness();
  const following = openMuseSession(openOptions(third.client));
  first.child.exit();
  await opening;
  await refused;
  assert.equal(second.child.requests.length, 0);
  assert.equal((await following).sessionId, SESSION_ID);
});

void test("session create initializes, starts with the minted id, and the child has exited before it returns", async () => {
  const { child, client } = serveHarness();
  child.exitOnKill = false;
  const events: string[] = [];
  child.once("exit", () => events.push("child-exited"));
  let returned = false;
  const opening = openMuseSession(openOptions(client)).then((opened) => {
    returned = true;
    events.push("create-returned");
    return opened;
  });
  await settle();
  assert.equal(returned, false, "the create waits for its serve child to exit");
  assert.deepEqual(child.requests.map((request) => request.method), ["initialize", "initialized", "session/start", "session/rename"]);
  const startParams = child.requests[2]?.params ?? {};
  assert.equal(startParams.sessionId, SESSION_ID);
  assert.equal(startParams.workspaceRoot, "/spawn/project");
  assert.equal(startParams.providerId, "meta");
  assert.match(String(startParams.commandId), /^[0-9a-f-]{36}$/u);
  child.exit();
  const opened = await opening;
  assert.equal(opened.sessionId, SESSION_ID);
  assert.deepEqual(events, ["child-exited", "create-returned"]);
});

void test("the muse serve that opens a conversation takes the gateway's port and the placeholder", async () => {
  const child = new FakeServeChild("ok");
  const started: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  const muse = museLaunch("http://127.0.0.1:18317");
  await openMuseSession(openOptions(createMuseServeClient("/spawn/project", () => undefined, muse, {
    startChild: (args, env) => { started.push({ args, env }); return child as unknown as MuseServeChild; },
  })));
  assert.equal(started[0]?.args[0], "serve");
  assert.ok(started[0].args.includes(`endpoint_transport={"base_url":"http://127.0.0.1:18317/v1","auth":"bearer"}`));
  assert.ok(started[0].args.includes("telemetry.enabled=false"));
  assert.equal(started[0].env.META_API_KEY, "cairn-gateway-placeholder");
});

void test("a missing muse binary refuses the create as executable-missing", async () => {
  const { client } = serveHarness("spawn-error");
  await assert.rejects(
    openMuseSession(openOptions(client)),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "executable-missing",
  );
});

void test("a serve error reply refuses the create and stops the child", async () => {
  const { child, client } = serveHarness("rpc-error");
  await assert.rejects(
    openMuseSession(openOptions(client)),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "rpc-error" && error.rpcCode === -32602,
  );
  assert.ok(child.killed.length > 0 || child.stdin.writableEnded, "the failed create stopped its child");
});

void test("a created session is not returned when the serve child's exit is never confirmed", async () => {
  const { client } = serveHarness();
  const unexited: MuseSessionServer = {
    call: ({ method, params }) => {
      if (method === "session/start") return Promise.resolve({ session: { sessionId: SESSION_ID } });
      const rename = params as { commandId: string; name: string };
      return Promise.resolve({ commandId: rename.commandId, name: rename.name, status: "accepted" });
    },
    stopAndWaitForExit: () => Promise.resolve(false),
  };
  await assert.rejects(
    openMuseSession(openOptions(client, { startServer: () => unexited })),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "deadline",
  );
});

void test("a muse launch carries the model and reasoning effort flags", () => {
  assert.deepEqual(buildLaunchFlags({ kind: "muse", model: "muse-wonder-full-1.0", effort: "xhigh" }), {
    accepted: true,
    flags: ["--model", "muse-wonder-full-1.0", "--reasoning-effort", "xhigh"],
  });
  assert.deepEqual(buildLaunchFlags({ kind: "muse" }), { accepted: true, flags: [] });
});

void test("an effort muse does not accept is refused", () => {
  const refused = buildLaunchFlags({ kind: "muse", effort: "ludicrous" as never });
  assert.equal(refused.accepted, false);
  if (!refused.accepted) assert.match(refused.reason, /muse/);
});

function identityHarness(openSession: LaunchIdentityRequest["openMuseSession"]) {
  const records: AgentIdentityRecord[] = [];
  const store: LaunchIdentityStore = {
    herdrSession: "default",
    read: () => Promise.resolve({ kind: "ok" as const, records }),
    record: (record) => {
      records.push(record);
      return Promise.resolve({ kind: "recorded" as const });
    },
    newClaudeSessionId: () => SESSION_ID,
  };
  const progress: LaunchProgress = { recorded: false, written: false };
  const request: LaunchIdentityRequest = {
    cairnAgentId: CAIRN_ID,
    kind: "muse",
    name: "muse-lane",
    paneId: "w1:p1",
    workingDirectory: "/spawn/project",
    identities: store,
    progress,
    openThread: () => Promise.reject(new Error("a muse launch opens no Codex thread")),
    threadRefusal: (error) => (error instanceof Error ? error : new Error(String(error))),
    openMuseSession: openSession,
    museSessionRefusal: (error) => (error instanceof Error ? error : new Error(String(error))),
    listTuples: () => Promise.resolve([]),
    assertRunnable: () => undefined,
    refuse: (code, message) => Object.assign(new Error(message), { code }),
    onDiagnostic: () => undefined,
  };
  return { records, request };
}

void test("a recorded muse launch resumes its pre-created session under the herdr:muse tuple", async () => {
  const { records, request } = identityHarness(() => Promise.resolve({ sessionId: SESSION_ID, reap: () => Promise.resolve() }));
  const identity = await prepareLaunchIdentity(request);
  assert.deepEqual(identity.prefixArgs, ["resume", SESSION_ID]);
  assert.equal(records[0]?.agentKind, "muse");
  assert.deepEqual(records[0]?.tuple, { agent: "muse", source: "herdr:muse", kind: "id", value: SESSION_ID });
});

void test("a failed session create refuses the launch and records nothing, so no pane is started", async () => {
  const { records, request } = identityHarness(() => Promise.reject(new MuseSessionError("executable-missing", "muse was not created")));
  await assert.rejects(prepareLaunchIdentity(request), /muse was not created/u);
  assert.deepEqual(records, []);
});

void test("an in-flight serve timeout fires on a stepped clock and a stopped child is never SIGKILLed later", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { child, client } = serveHarness("never");
  let settled = false;
  const opening = openMuseSession(openOptions(client, { remainingMs: () => 1_000 })).then(
    () => { settled = true; return "opened"; },
    (error: unknown) => { settled = true; throw error; },
  );
  const expectation = assert.rejects(opening, (error: unknown) => error instanceof MuseSessionError && error.reason === "deadline");
  await settle();
  assert.equal(settled, false, "nothing settles before the stepped deadline");
  t.mock.timers.tick(1_000);
  await settle();
  await expectation;
  assert.deepEqual(child.killed, ["SIGTERM"]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(child.killed, ["SIGTERM"], "the grace timer was cleared once exit was observed");
});

void test("a reply split inside a multibyte character still reads back intact", async () => {
  const { child, client } = serveHarness();
  child.splitUtf8 = true;
  const result = await client.call({
    method: "session/start",
    params: { sessionId: SESSION_ID },
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
  });
  assert.deepEqual(result, { session: { sessionId: SESSION_ID, status: "idé" }, viewCursor: "" });
  assert.equal(await client.stopAndWaitForExit(), true);
});

void test("a stdin pipe error rejects the pending call instead of crashing the process", async () => {
  const { child, client } = serveHarness("never");
  const pending = client.call({
    method: "session/start",
    params: { sessionId: SESSION_ID },
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
  });
  const expectation = assert.rejects(pending, (error: unknown) => error instanceof MuseServeError && error.reason === "eof" && /input/u.test(error.message));
  await settle();
  const pipeError = new Error("write EPIPE") as NodeJS.ErrnoException;
  pipeError.code = "EPIPE";
  child.stdin.emit("error", pipeError);
  await expectation;
  child.exit();
  assert.equal(await client.stopAndWaitForExit(), true);
});

void test("a stdout pipe error rejects the pending call instead of crashing the process", async () => {
  const { child, client } = serveHarness("never");
  const pending = client.call({
    method: "session/start",
    params: { sessionId: SESSION_ID },
    remainingMs: () => 5_000,
    signal: new AbortController().signal,
  });
  const expectation = assert.rejects(pending, (error: unknown) => error instanceof MuseServeError && error.reason === "eof" && /output/u.test(error.message));
  await settle();
  child.stdout.emit("error", new Error("read failed"));
  await expectation;
  child.exit();
  assert.equal(await client.stopAndWaitForExit(), true);
});

function findServer(reply: unknown, stopped: { count: number }, exitConfirmed = true): MuseSessionServer {
  return {
    call: () => reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
    stopAndWaitForExit: () => {
      stopped.count += 1;
      return Promise.resolve(exitConfirmed);
    },
  };
}

function findOptions(server: MuseSessionServer) {
  return {
    startServer: () => server,
    sessionId: SESSION_ID,
    aliases: ["/spawn/project"],
    resolvedDirectory: "/spawn/project",
    platform: "darwin" as const,
    signal: new AbortController().signal,
    remainingMs: () => 5_000,
  };
}

void test("findMuseSession reads the workspace root and stops its child", async () => {
  const stopped = { count: 0 };
  const server = findServer(sessionReadReply("/spawn/project"), stopped);
  assert.equal(await findMuseSession(findOptions(server)), true);
  assert.equal(stopped.count, 1);
});

void test("findMuseSession stops its child on a malformed reply", async () => {
  const stopped = { count: 0 };
  const server = findServer({ session: {} }, stopped);
  await assert.rejects(findMuseSession(findOptions(server)), (error: unknown) => error instanceof SessionListRefusal);
  assert.equal(stopped.count, 1, "the malformed-reply path stops and awaits the child");
});

void test("findMuseSession refuses when the child's exit is not confirmed", async () => {
  const stopped = { count: 0 };
  const server = findServer(sessionReadReply("/spawn/project"), stopped, false);
  await assert.rejects(findMuseSession(findOptions(server)), (error: unknown) => error instanceof SessionListRefusal);
  assert.equal(stopped.count, 1);
});

function sessionReadReply(workspaceRoot: string | null) {
  return {
    ...capturedSessionRead,
    session: { ...capturedSessionRead.session, workspaceRoot },
  };
}

void test("findMuseSession reads a missing session as not held and stops its child", async () => {
  const stopped = { count: 0 };
  const missing = new MuseServeError("rpc-error", "muse serve refused the call with code -32000", -32000, "sessionNotFound");
  const server = findServer(missing, stopped);
  assert.equal(await findMuseSession(findOptions(server)), false);
  assert.equal(stopped.count, 1);
});

void test("openGeminiSession calls session/new, validates the UUID, and waits for child exit", async () => {
  const calls: Array<Readonly<{ method: string; params: unknown }>> = [];
  const stopped = { count: 0 };
  const server: MuseSessionServer = {
    call: (request) => { calls.push({ method: request.method, params: request.params }); return Promise.resolve({ sessionId: SESSION_ID }); },
    stopAndWaitForExit: () => { stopped.count += 1; return Promise.resolve(true); },
  };
  const opened = await openGeminiSession({ startServer: () => server, cwd: "C:\\work", remainingMs: () => 5_000, signal: new AbortController().signal, onDiagnostic: () => undefined });
  assert.equal(opened.sessionId, SESSION_ID);
  assert.deepEqual(calls, [{ method: "session/new", params: { cwd: "C:\\work", mcpServers: [] } }]);
  assert.equal(stopped.count, 1);
  await assert.rejects(
    openGeminiSession({ startServer: () => findServer({ sessionId: "not-a-uuid" }, stopped), cwd: "C:\\work", remainingMs: () => 5_000, signal: new AbortController().signal, onDiagnostic: () => undefined }),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "malformed-reply",
  );
  await assert.rejects(
    openGeminiSession({ startServer: () => findServer({ sessionId: SESSION_ID }, stopped, false), cwd: "C:\\work", remainingMs: () => 5_000, signal: new AbortController().signal, onDiagnostic: () => undefined }),
    (error: unknown) => error instanceof MuseSessionError && error.reason === "deadline",
  );
});

void test("findGeminiSession matches exact conversation IDs across Windows URI-style paths and rejects mismatches", async () => {
  const reply = { sessions: [{ sessionId: SESSION_ID, cwd: "/C:/work" }, { sessionId: CAIRN_ID, cwd: "E:\\Other" }] };
  const runFind = async (sessionId: string, exitConfirmed = true) => {
    const stopped = { count: 0 };
    const result = await findGeminiSession({
      startServer: () => findServer(reply, stopped, exitConfirmed),
      sessionId, aliases: ["C:\\work"], resolvedDirectory: "C:\\work", platform: "win32",
      signal: new AbortController().signal, remainingMs: () => 5_000,
    });
    assert.equal(stopped.count, 1);
    return result;
  };
  assert.equal(await runFind(SESSION_ID), true);
  assert.equal(await runFind(SESSION_ID.slice(0, 8)), false);
  assert.equal(await runFind(CAIRN_ID), false);
  await assert.rejects(runFind(SESSION_ID, false), SessionListRefusal);
});

void test("a Gemini list reads every page, keeps the folder's own newest first and counts past the cap", async () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 9, 7, 0, minute)).toISOString();
  const saved = Array.from({ length: 25 }, (_, minute) => ({ sessionId: `thread-${String(minute)}`, cwd: "/spawn/project", title: `Turn ${String(minute)}`, updatedAt: at(minute) }));
  const others = [{ sessionId: "elsewhere", cwd: "/spawn/other", title: "Other", updatedAt: at(40) }, { sessionId: "undated", cwd: "/spawn/project" },
    { sessionId: "untitled-thread", cwd: "/spawn/project", updatedAt: at(30) }];
  const asked: unknown[] = [];
  const stopped = { count: 0 };
  const list = async (pages: readonly unknown[], endless = false) => await listGeminiSessions({
    ...findOptions({
      call: (request) => {
        asked.push(request.params);
        const page = asked.length - 1;
        return Promise.resolve({ sessions: pages[page] ?? [], ...(endless || page + 1 < pages.length ? { nextCursor: `page-${String(page + 1)}` } : {}) });
      },
      stopAndWaitForExit: () => { stopped.count += 1; return Promise.resolve(true); },
    }),
  });

  const result = await list([saved.slice(0, 10), [...saved.slice(10), ...others]]);
  assert.deepEqual(asked, [{ cwd: "/spawn/project" }, { cwd: "/spawn/project", cursor: "page-1" }]);
  assert.deepEqual(result.entries.slice(0, 2), [{ sessionId: "untitled-thread", title: "untitled", lastActiveAt: at(30) },
    { sessionId: "thread-24", title: "Turn 24", lastActiveAt: at(24) }]);
  assert.deepEqual([result.entries.length, result.olderCount, result.complete, result.unreadable], [20, 6, true, 1]);

  asked.length = 0;
  const cut = await list([], true);
  assert.deepEqual([asked.length, cut.complete, cut.entries.length, stopped.count], [16, false, 0, 2]);
});

void test("a Gemini list that cannot ask agy is refused, never empty", async () => {
  const stopped = { count: 0 };
  const startFails = { ...findOptions(findServer({ sessions: [] }, stopped)), startServer: () => Promise.reject(new Error("no agy")) };
  for (const options of [startFails, findOptions(findServer(new Error("refused"), stopped)), findOptions(findServer({}, stopped))]) {
    await assert.rejects(listGeminiSessions(options), { name: "SessionListRefusal", message: "gemini conversations could not be read" });
  }
  assert.equal(stopped.count, 2);
});

const museList = async (museHome: string, reply: unknown) => await listMuseSessions({
  ...findOptions(findServer(reply, { count: 0 })), museHome,
});

void test("a Muse list shows the folder's own conversations by title, else first words", async () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 9, 7, 0, minute)).toISOString();
  const row = (sessionId: string, fields: Record<string, unknown>) => ({ sessionId, workspaceRoot: "/spawn/project", kind: "root", updatedAt: at(1), ...fields });
  const result = await museList(join(tmpdir(), "cairn-no-muse-home"), { sessions: [
    row("titled", { title: "Fix the list", firstUserPrompt: "please fix", lastActivityAt: at(9) }),
    row("first-words", { firstUserPrompt: "  please\n fix  ", updatedAt: at(5) }),
    row("unnamed-thread", {}),
    row("helper", { kind: "subagent" }),
    row("elsewhere", { workspaceRoot: "/spawn/other" }),
    row("undated", { updatedAt: undefined }),
  ], nextCursor: null });
  assert.deepEqual(result, { entries: [
    { sessionId: "titled", title: "Fix the list", lastActiveAt: at(9) },
    { sessionId: "first-words", title: "please fix", lastActiveAt: at(5) },
    { sessionId: "unnamed-thread", title: "unnamed-", lastActiveAt: at(1) },
  ], olderCount: 0, complete: true, unreadable: 1 });

  const captured: unknown = JSON.parse(readFileSync(new URL("./fixtures/muse-session-list.json", import.meta.url), "utf8"));
  assert.deepEqual((await museList(join(tmpdir(), "cairn-no-muse-home"), captured)).entries, [
    { sessionId: "01a2bed1-5d88-7b20-9525-b4d1f9ee3628", title: "Reply with the word ready", lastActiveAt: "2026-12-28T22:42:02.924Z" },
  ]);
});

void test("a Muse folder or file that cannot be opened is reported, never listed as empty", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-muse-unread-"));
  const day = join(home, "sessions", "2026", "10", "07");
  const file = join(day, SESSION_ID, "session.jsonl");
  await mkdir(join(day, SESSION_ID), { recursive: true });
  await writeFile(file, "");
  context.after(async () => {
    await chmod(day, 0o700);
    await rm(home, { recursive: true, force: true });
  });
  const empty = { sessions: [], nextCursor: null };
  await chmod(file, 0);
  assert.equal((await museList(home, empty)).unreadable, 1);
  await chmod(day, 0);
  await assert.rejects(museList(home, empty), { name: "SessionListRefusal", message: "muse conversations could not be read" });
});

void test("a Muse list stops its file check when the request is cancelled, before or during it", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-muse-cancel-"));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "sessions", "2026", "10", "07", SESSION_ID), { recursive: true });
  const stopped = { count: 0 };
  let looks = 0;
  // The check looks once for each folder it enters, so the third look is in the middle of it.
  const during = { get aborted() { looks += 1; return looks > 2; } } as AbortSignal;
  for (const signal of [AbortSignal.abort(), during]) {
    const options = { ...findOptions(findServer({ sessions: [], nextCursor: null }, stopped)), museHome: home, signal };
    await assert.rejects(listMuseSessions(options), { name: "SessionListRefusal" });
  }
  assert.deepEqual([looks, stopped.count], [3, 0]);
});

void test("no Muse process Cairn runs inherits the person's Muse keys", { skip: process.platform === "win32" }, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-muse-env-"));
  const names = ["META_API_KEY", "META_AI_KEY", "PATH"] as const;
  const previous = names.map((name) => [name, process.env[name]] as const);
  context.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(folder, { recursive: true, force: true });
  });
  // The fake tells only which names it was given, never a value: as its version or in its reply.
  await writeFile(join(folder, "muse"), `#!${process.execPath}
const given = ["META_API_KEY", "META_AI_KEY"].filter((name) => name in process.env);
if (process.argv[2] === "--version") { console.log("muse 1.0." + given.length); process.exit(0); }
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const request = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (request.id !== undefined) process.stdout.write(JSON.stringify({ id: request.id, result: { given, placeholder: process.env.META_API_KEY === "cairn-gateway-placeholder" } }) + "\\n");
  }
});
`, { mode: 0o755 });
  Object.assign(process.env, { META_API_KEY: "persons-own", META_AI_KEY: "persons-own", PATH: folder });
  const client = createMuseServeClient(folder, () => undefined, museLaunch("http://127.0.0.1:1"));
  const reply = await client.call({ method: "model/list", params: {}, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MS,
    signal: new AbortController().signal });
  assert.equal(await client.stopAndWaitForExit(), true);
  assert.deepEqual(reply, { given: ["META_API_KEY"], placeholder: true });
  assert.deepEqual(await readAgentVersion("muse"), { status: "read", value: { version: "1.0.0" } });
});

void test("a Muse pane's start unsets the person's Muse keys, and no other kind's does", () => {
  const typed = (kind: string) => posixAgentStartEnvironment(agentStartEnvironment({ name: "lane", kind }));
  assert.match(typed("muse"), /unset META_API_KEY; unset META_AI_KEY/u);
  assert.doesNotMatch(typed("codex"), /META_/u);
});
