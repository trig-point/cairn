import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  Deadline,
  HERDR_DAEMON_PROTOCOL_VERSION,
  HerdrDaemonClient,
  HerdrDaemonClientError,
  HerdrDaemonGenerationError,
  HerdrDaemonResponseError,
  type DaemonAdmission,
  type MonotonicClock,
  type DaemonSocket,
} from "../src/index.ts";

type WrittenRequest = Readonly<{
  id: string;
  method: string;
  params: Record<string, unknown>;
}>;

type RequestResponder = (request: WrittenRequest, socket: FakeDaemonSocket) => void;

const ALLOW_INPUT = { admit: () => ({ kind: "ok" as const }) };
const TEST_HANG_CEILING_MILLISECONDS = 20_000;
const REAL_TEST_AWAIT_CEILING_MILLISECONDS = TEST_HANG_CEILING_MILLISECONDS - 1;
const FROZEN_MONOTONIC_CLOCK: MonotonicClock = () => 0;
const setRealTimeout = globalThis.setTimeout.bind(globalThis);
const clearRealTimeout = globalThis.clearTimeout.bind(globalThis);

function createRealTimeTestWaiter(testName: string) {
  return function waitForRealTimeBoundedOperation<TResult>(
    operation: PromiseLike<TResult>,
  ): Promise<TResult> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutOperation = new Promise<never>((resolveTimeout, rejectTimeout) => {
      void resolveTimeout;
      timeoutHandle = setRealTimeout(() => {
        rejectTimeout(new Error(
          `${testName}: awaited operation exceeded the real-time test ceiling`,
        ));
      }, REAL_TEST_AWAIT_CEILING_MILLISECONDS);
    });
    return Promise.race([Promise.resolve(operation), timeoutOperation]).finally(() => {
      if (timeoutHandle !== undefined) {
        clearRealTimeout(timeoutHandle);
      }
    });
  };
}

class TestInputPort {
  private readonly client: HerdrDaemonClient;

  public constructor(client: HerdrDaemonClient) {
    this.client = client;
  }

  public async sendText(
    nodeId: string,
    paneId: string,
    text: string,
    admission: DaemonAdmission,
  ): Promise<void> {
    await this.client.request(
      nodeId,
      "pane.send_text",
      { pane_id: paneId, text },
      "ok",
      { admission },
    );
  }
}

class FakeDaemonSocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly responder: RequestResponder;
  public destroyed = false;
  public writtenFrames: string[] = [];

  public constructor(responder: RequestResponder) {
    this.responder = responder;
  }

  public connect(): void {
    this.emitter.emit("connect");
  }

  public emitData(chunk: string): void {
    this.emitter.emit("data", chunk);
  }

  public setEncoding(encoding: BufferEncoding): this {
    void encoding;
    return this;
  }

  public once(event: "connect", listener: () => void): this;
  public once(event: "error", listener: (error: Error) => void): this;
  public once(event: "close", listener: () => void): this;
  public once(
    event: "connect" | "error" | "close",
    listener: (() => void) | ((error: Error) => void),
  ): this {
    this.emitter.once(event, listener);
    return this;
  }

  public on(event: "data", listener: (chunk: string) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  public write(data: string): boolean {
    this.writtenFrames.push(data);
    const request = JSON.parse(data) as WrittenRequest;
    this.responder(request, this);
    return true;
  }

  public destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
    }
    return this;
  }
}

function respond(
  socket: FakeDaemonSocket,
  requestId: string,
  result: Readonly<Record<string, unknown>>,
): void {
  queueMicrotask(() => socket.emitData(`${JSON.stringify({ id: requestId, result })}\n`));
}

function createClient(
  responder: RequestResponder,
  options: Readonly<{
    deadlineMs?: number;
    maxReplyFrameBytes?: number;
    onConnect?: (socket: FakeDaemonSocket) => void;
    protocolLayoutResolver?: NonNullable<
      ConstructorParameters<typeof HerdrDaemonClient>[0]["protocolLayoutResolver"]
    >;
    clock?: MonotonicClock;
  }> = {},
): Readonly<{
  client: HerdrDaemonClient;
  sockets: FakeDaemonSocket[];
  requests: WrittenRequest[];
}> {
  const sockets: FakeDaemonSocket[] = [];
  const requests: WrittenRequest[] = [];
  const client = new HerdrDaemonClient({
    nodeId: "node-local",
    stateFeedUrl: "unix:///daemon-socket",
    callDeadlineMs: options.deadlineMs ?? TEST_HANG_CEILING_MILLISECONDS - 1,
    maxReplyFrameBytes: options.maxReplyFrameBytes ?? 4_096,
    protocolLayoutResolver: options.protocolLayoutResolver,
    clock: options.clock ?? FROZEN_MONOTONIC_CLOCK,
    socketFactory: () => {
      const socket = new FakeDaemonSocket((request, activeSocket) => {
        requests.push(request);
        responder(request, activeSocket);
      });
      sockets.push(socket);
      queueMicrotask(() => { socket.connect(); options.onConnect?.(socket); });
      return socket;
    },
  });
  client.setFeedGeneration(1);
  return { client, sockets, requests };
}

function respondToPing(request: WrittenRequest, socket: FakeDaemonSocket): boolean {
  if (request.method !== "ping") {
    return false;
  }
  respond(socket, request.id, {
    type: "pong",
    version: "test",
    protocol: HERDR_DAEMON_PROTOCOL_VERSION,
    capabilities: {},
  });
  return true;
}

void test("shared client refuses admission before writing the request frame", async (context) => {
  const monotonicMs = 0;
  const fixture = createClient(
    (request, socket) => {
      respondToPing(request, socket);
    },
    { clock: () => monotonicMs },
  );
  const waitForOperation = createRealTimeTestWaiter(
    "shared client refuses admission before writing the request frame",
  );
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await waitForOperation(assert.rejects(
      () => fixture.client.request(
        "node-local",
        "pane.send_text",
        { pane_id: "pane-1", text: "hello" },
        "ok",
        { admission: { admit: () => ({ kind: "no-lease" as const }) } },
      ),
      (error: unknown) => error instanceof HerdrDaemonClientError
        && error.kind === "admission-refused",
    ));
    assert.equal(fixture.sockets[0]?.writtenFrames.length, 1);
    assert.deepEqual(fixture.sockets[1]?.writtenFrames, []);
  } finally {
    context.mock.timers.reset();
  }
});

void test("client preserves input text and uses the daemon wire methods", async () => {
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    if (request.method === "pane.read") {
      respond(socket, request.id, {
        type: "pane_read",
        read: { text: "recent pane text", revision: 99 },
      });
      return;
    }
    respond(socket, request.id, {
      type: request.method === "pane.send_text" ? "ok" : "agent_prompted",
    });
  });
  const exactText = " first line\n\"quoted\" λ  ";

  await fixture.client.request(
    "node-local", "pane.send_text", { pane_id: "pane-1", text: exactText }, "ok",
    { admission: ALLOW_INPUT },
  );
  await fixture.client.request(
    "node-local", "agent.prompt", { target: "pane-1", text: exactText }, "agent_prompted",
    { admission: ALLOW_INPUT },
  );
  const readResult = await fixture.client.request(
    "node-local", "pane.read",
    { pane_id: "pane-1", source: "recent", lines: 40, format: "text" }, "pane_read",
  );
  assert.deepEqual(readResult.read, { text: "recent pane text", revision: 99 });
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "ping",
    "pane.send_text",
    "agent.prompt",
    "pane.read",
  ]);
  assert.deepEqual(fixture.requests[1]?.params, { pane_id: "pane-1", text: exactText });
  assert.deepEqual(fixture.requests[2]?.params, { target: "pane-1", text: exactText });
  assert.deepEqual(fixture.requests[3]?.params, {
    pane_id: "pane-1",
    source: "recent",
    lines: 40,
    format: "text",
  });
});

void test("client rejects a reply id mismatch", async () => {
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    respond(socket, "different-request", { type: "ok" });
  });
  await assert.rejects(
    () => new TestInputPort(fixture.client).sendText(
      "node-local", "pane-1", "text", ALLOW_INPUT,
    ),
    (error: unknown) => error instanceof HerdrDaemonClientError
      && error.kind === "malformed-response"
      && /reply id/u.test(error.message),
  );
});

void test("client surfaces the daemon error code and message", async () => {
  for (const daemonError of [
    { code: "pane_not_found", message: "pane vanished" },
    { code: "daemon_failure", message: "request failed" },
  ]) {
    const fixture = createClient((request, socket) => {
      if (respondToPing(request, socket)) {
        return;
      }
      queueMicrotask(() => socket.emitData(`${JSON.stringify({
        id: request.id,
        error: daemonError,
      })}\n`));
    });
    await assert.rejects(
      () => new TestInputPort(fixture.client).sendText(
        "node-local", "pane-1", "text", ALLOW_INPUT,
      ),
      (error: unknown) => error instanceof HerdrDaemonResponseError
        && error.daemonError.code === daemonError.code
        && error.daemonError.message === daemonError.message,
    );
    assert.equal(fixture.sockets.at(-1)?.destroyed, true);
  }
});

void test(
  "absolute deadline destroys a socket receiving partial bytes",
  async (context) => {
  let monotonicMs = 0;
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    setTimeout(() => socket.emitData("{"), 4);
    setTimeout(() => socket.emitData("\"id\":"), 8);
    setTimeout(() => socket.emitData("\"still-partial\""), 12);
  }, { deadlineMs: 18, clock: () => monotonicMs });
  const waitForOperation = createRealTimeTestWaiter(
    "absolute deadline destroys a socket receiving partial bytes",
  );
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pendingRequest = new TestInputPort(fixture.client).sendText(
      "node-local", "pane-1", "text", ALLOW_INPUT,
    );
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    monotonicMs = 4;
    context.mock.timers.tick(4);
    monotonicMs = 8;
    context.mock.timers.tick(4);
    monotonicMs = 12;
    context.mock.timers.tick(4);
    monotonicMs = 18;
    context.mock.timers.tick(6);
    await waitForOperation(assert.rejects(
      pendingRequest,
      (error: unknown) => error instanceof HerdrDaemonClientError
        && error.kind === "deadline-exceeded",
    ));
    assert.equal(fixture.sockets.at(-1)?.destroyed, true);
  } finally {
    context.mock.timers.reset();
  }
});

void test(
  "client enforces the reply frame byte cap",
  { timeout: TEST_HANG_CEILING_MILLISECONDS },
  async () => {
    const fixture = createClient((request, socket) => {
      if (respondToPing(request, socket)) {
        return;
      }
      queueMicrotask(() => socket.emitData("x".repeat(129)));
    }, { maxReplyFrameBytes: 128 });
    const waitForOperation = createRealTimeTestWaiter(
      "client enforces the reply frame byte cap",
    );
    const pendingRequest = new TestInputPort(fixture.client).sendText(
      "node-local", "pane-1", "text", ALLOW_INPUT,
    );
    await waitForOperation(assert.rejects(
      pendingRequest,
      (error: unknown) => error instanceof HerdrDaemonClientError
        && error.kind === "reply-too-large",
    ));
    assert.deepEqual(
      fixture.requests.map((request) => request.method),
      ["ping", "pane.send_text"],
    );
  },
);

void test("a JSON reply split across data events is parsed as one frame; red: replacing the buffer loses the first chunk", async () => {
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    const frame = `${JSON.stringify({ id: request.id, result: { type: "ok" } })}\n`;
    const splitIndex = Math.floor(frame.length / 2);
    queueMicrotask(() => {
      socket.emitData(frame.slice(0, splitIndex));
      socket.emitData(frame.slice(splitIndex));
    });
  });

  const result = await fixture.client.request(
    "node-local",
    "pane.send_text",
    { pane_id: "pane-1", text: "split" },
    "ok",
  );
  assert.equal(result.type, "ok");
});

const supportedProtocolSelections = [
  {
    protocolVersion: 20,
    layout: {
      helloShape: "fork",
      observeTerminalVariant: 8,
      serverTerminalVariant: 2,
      serverShutdownVariant: 4,
    },
  },
  {
    protocolVersion: 22,
    layout: {
      helloShape: "upstream-v0.9.0",
      observeTerminalVariant: 7,
      controlTerminalVariant: 8,
      serverTerminalVariant: 1,
      serverShutdownVariant: 3,
    },
  },
] as const;

for (const expectedSelection of supportedProtocolSelections) {
  void test(`protocol ${String(expectedSelection.protocolVersion)} is accepted with its wire layout`, async () => {
    const fixture = createClient((request, socket) => {
      if (request.method === "ping") {
        respond(socket, request.id, {
          type: "pong",
          protocol: expectedSelection.protocolVersion,
        });
        return;
      }
      respond(socket, request.id, { type: "ok" });
    });

    await new TestInputPort(fixture.client).sendText(
      "node-local", "pane-1", "text", ALLOW_INPUT,
    );
    assert.deepEqual(fixture.client.selectedProtocol, expectedSelection);
    assert.deepEqual(fixture.requests.map((request) => request.method), ["ping", "pane.send_text"]);
  });
}

void test("protocol 21 is refused before a daemon mutation", async () => {
  const fixture = createClient((request, socket) => {
    respond(socket, request.id, { type: "pong", protocol: 21 });
  });

  await assert.rejects(
    () => new TestInputPort(fixture.client).sendText(
      "node-local", "pane-1", "text", ALLOW_INPUT,
    ),
    (error: unknown) => error instanceof HerdrDaemonClientError
      && error.kind === "version-mismatch"
      && error.routerCode === "version-mismatch"
      && error.message === "Herdr daemon protocol 21 is unsupported; supported protocols are 20 and 22",
  );
  assert.deepEqual(fixture.requests.map((request) => request.method), ["ping"]);
  assert.equal(fixture.client.selectedProtocol, undefined);
});

void test("a reconnect clears the cached protocol compatibility check", async () => {
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    respond(socket, request.id, { type: "ok" });
  });
  const inputPort = new TestInputPort(fixture.client);
  await inputPort.sendText("node-local", "pane-1", "first", ALLOW_INPUT);
  fixture.client.setFeedGeneration(undefined);
  fixture.client.setFeedGeneration(2);
  await inputPort.sendText("node-local", "pane-1", "second", ALLOW_INPUT);
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "ping",
    "pane.send_text",
    "ping",
    "pane.send_text",
  ]);
});

void test("a connected input waits for its optional pre-write check and keeps generation fencing", async () => {
  const call = (fixture: ReturnType<typeof createClient>, options?: Parameters<HerdrDaemonClient["request"]>[4]) =>
    fixture.client.request("node-local", "pane.send_input", { pane_id: "pane-1" }, "ok", options);
  const respondToInput: RequestResponder = (request, socket) => {
    if (!respondToPing(request, socket)) respond(socket, request.id, { type: "ok" });
  };
  const denied = new Error("pane process table is unreadable");
  for (const row of [
    { name: "without hook", options: undefined, expectedWrites: [1, 1] },
    { name: "with rejected hook", options: { beforeWrite: () => Promise.reject(denied) }, expectedWrites: [1, 0] },
  ]) {
    const writesAtConnect: number[] = [];
    const fixture = createClient(respondToInput, { onConnect: socket => writesAtConnect.push(socket.writtenFrames.length) });
    const result = call(fixture, row.options);
    if (row.options === undefined) await result;
    else await assert.rejects(result, denied);
    assert.deepEqual(writesAtConnect, row.expectedWrites, row.name);
    assert.equal(fixture.requests.length, row.options === undefined ? 2 : 1, row.name);
  }
  for (const generationChanges of [false, true]) {
    const fixture = createClient(respondToInput);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let finished = false;
    const settled = call(fixture, {
      expectedGeneration: 1,
      beforeWrite: () => { entered.resolve(); return release.promise; },
      admission: { admit: () => { assert.equal(finished, true); return { kind: "ok" }; } },
    });
    try {
      await Promise.race([entered.promise, settled.then(() => assert.fail("Input was sent before pre-write validation"))]);
      assert.deepEqual(fixture.requests.map(request => request.method), ["ping"]);
      const refusal = generationChanges ? assert.rejects(settled, { kind: "feed-unavailable" }) : undefined;
      if (generationChanges) fixture.client.setFeedGeneration(2);
      finished = true;
      release.resolve();
      await (refusal ?? settled);
      assert.deepEqual(fixture.requests.map(request => request.method), generationChanges ? ["ping"] : ["ping", "pane.send_input"]);
    } finally { release.resolve(); }
  }
});

void test(
  "a generation change cancels an unsent mutation before deferred connect",
  async (context) => {
  const monotonicMs = 0;
  const sockets: FakeDaemonSocket[] = [];
  const client = new HerdrDaemonClient({
    nodeId: "node-local",
    stateFeedUrl: "unix:///daemon-socket",
    // The contract here is generation cancellation, so the deadline is set out of reach: on a
    // loaded machine a short deadline can expire before the fake socket connects, and the call
    // then fails as a timeout instead of as the refusal this test asserts.
    callDeadlineMs: 60_000,
    maxReplyFrameBytes: 4_096,
    clock: () => monotonicMs,
    socketFactory: () => {
      const socket = new FakeDaemonSocket((request, activeSocket) => {
        if (!respondToPing(request, activeSocket)) {
          respond(activeSocket, request.id, { type: "ok" });
        }
      });
      sockets.push(socket);
      if (sockets.length === 1) {
        queueMicrotask(() => socket.connect());
      }
      return socket;
    },
  });
  client.setFeedGeneration(1);
  const inputPort = new TestInputPort(client);
  const waitForOperation = createRealTimeTestWaiter(
    "a generation change cancels an unsent mutation before deferred connect",
  );
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controlPromise = inputPort.sendText(
      "node-local",
      "pane-1",
      "control mutation",
      ALLOW_INPUT,
    );
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    assert.equal(sockets.length, 2);
    sockets[1]?.connect();
    await waitForOperation(controlPromise);

    const requestPromise = inputPort.sendText(
      "node-local",
      "pane-1",
      "must not cross generations",
      ALLOW_INPUT,
    );
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    assert.equal(sockets.length, 3);
    const refusal = assert.rejects(
      requestPromise,
      (error: unknown) => error instanceof HerdrDaemonClientError
        && error.kind === "feed-unavailable",
    );
    client.setFeedGeneration(2);
    const destroyedBeforeConnect = sockets[2]?.destroyed;
    sockets[2]?.connect();
    await waitForOperation(refusal);
    assert.equal(destroyedBeforeConnect, true);
    assert.deepEqual(
      sockets.flatMap((socket) => socket.writtenFrames.map((frame) =>
        (JSON.parse(frame) as WrittenRequest).method)),
      ["ping", "pane.send_text"],
    );
  } finally {
    context.mock.timers.reset();
  }
});

void test("a cached compatibility request refuses a same-tick generation change before writing", async () => {
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    respond(socket, request.id, { type: "ok" });
  });
  await fixture.client.request("node-local", "ping", {}, "pong");
  const warmRequestCount = fixture.requests.length;
  const requestPromise = fixture.client.request(
    "node-local",
    "pane.send_text",
    { pane_id: "pane-1", text: "must not cross generations" },
    "ok",
    { admission: ALLOW_INPUT },
  );
  fixture.client.setFeedGeneration(2);

  await assert.rejects(
    requestPromise,
    (error: unknown) => error instanceof HerdrDaemonClientError
      && error.kind === "feed-unavailable"
      && /changed before pane\.send_text/u.test(error.message),
  );
  assert.deepEqual(
    fixture.requests.slice(warmRequestCount).map((request) => request.method),
    [],
  );
});

void test("a daemon call that never replies is destroyed and not retried", async (context) => {
  let monotonicMs = 0;
  const fixture = createClient((request, socket) => {
    respondToPing(request, socket);
  }, { deadlineMs: 15, clock: () => monotonicMs });
  const waitForOperation = createRealTimeTestWaiter(
    "a daemon call that never replies is destroyed and not retried",
  );
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pendingRequest = new TestInputPort(fixture.client).sendText(
      "node-local", "pane-1", "text", ALLOW_INPUT,
    );
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    monotonicMs = 15;
    context.mock.timers.tick(15);
    const outcomeAtDeadline = await waitForOperation(Promise.race([
      pendingRequest.then(() => "resolved" as const, (error: unknown) => error),
      new Promise<"pending">((resolve) => setImmediate(() => resolve("pending"))),
    ]));
    assert.notEqual(outcomeAtDeadline, "pending", "the deadline must settle the call");
    assert.notEqual(outcomeAtDeadline, "resolved");
    assert.ok(outcomeAtDeadline instanceof HerdrDaemonClientError);
    assert.equal(outcomeAtDeadline.kind, "deadline-exceeded");
    assert.equal(fixture.sockets.at(-1)?.destroyed, true);
    assert.equal(
      fixture.requests.filter((request) => request.method === "pane.send_text").length,
      1,
    );
  } finally {
    context.mock.timers.reset();
  }
});

void test("an expected generation that no longer matches refuses before any socket is opened; red: the check runs after the socket factory", async () => {
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    respond(socket, request.id, { type: "ok" });
  });
  await fixture.client.request("node-local", "ping", {}, "pong");
  const socketCountAfterPing = fixture.sockets.length;
  fixture.client.setFeedGeneration(2);

  await assert.rejects(
    fixture.client.request("node-local", "workspace.close", { workspace_id: "wA" }, "ok", {
      expectedGeneration: 1,
    }),
    (error: unknown) => {
      assert.ok(error instanceof HerdrDaemonGenerationError);
      assert.equal(error.expectedGeneration, 1);
      assert.equal(error.currentGeneration, 2);
      return true;
    },
  );
  assert.equal(fixture.sockets.length, socketCountAfterPing);
  assert.deepEqual(
    fixture.requests.map((request) => request.method).filter((method) => method !== "ping"),
    [],
  );
});

void test("a matching expected generation reaches the daemon and reports the admitted generation before the write; red: onAdmitted fires after the frame", async () => {
  const admittedGenerations: number[] = [];
  const writesAtAdmission: number[] = [];
  const fixture = createClient((request, socket) => {
    if (respondToPing(request, socket)) {
      return;
    }
    respond(socket, request.id, { type: "workspace_created" });
  });
  const result = await fixture.client.request(
    "node-local",
    "workspace.create",
    { cwd: "/tmp", label: "cairn-spawn abc", focus: false },
    "workspace_created",
    {
      expectedGeneration: 1,
      onAdmitted: (generation) => {
        admittedGenerations.push(generation);
        writesAtAdmission.push(
          fixture.sockets.reduce((total, socket) => total + socket.writtenFrames.length, 0),
        );
      },
    },
  );
  assert.equal(result.type, "workspace_created");
  assert.deepEqual(admittedGenerations, [1]);
  // The ping frame is already written; the admitted callback must precede this call's own frame.
  assert.deepEqual(writesAtAdmission, [1]);
});

void test("a foreign nodeId is refused with no socket factory call; red: the node check runs after connect", async () => {
  const fixture = createClient((request, socket) => {
    respondToPing(request, socket);
  });
  const waitForOperation = createRealTimeTestWaiter(
    "a foreign nodeId is refused with no socket factory call",
  );
  for (const method of ["pane.send_text", "agent.prompt", "pane.read", "workspace.list"]) {
    await waitForOperation(assert.rejects(
      fixture.client.request("node-other", method, {}, "unused", {
        expectedGeneration: 1,
      }),
      (error: unknown) => {
        assert.ok(error instanceof HerdrDaemonClientError);
        assert.equal(error.kind, "foreign-node");
        return true;
      },
    ));
  }
  assert.equal(fixture.sockets.length, 0);
});

void test(
  "a spawn call bound covers the protocol check, so a cold ping cannot spend the input deadline; red: the ping falls back to the client default",
  async (context) => {
  let monotonicMs = 0;
  const fixture = createClient((request, socket) => {
    if (request.method === "ping") {
      // A ping the daemon never answers: the spawn bound must settle it instead of the input bound.
      return;
    }
    respond(socket, request.id, { type: "workspace_created" });
  }, { deadlineMs: 60_000, clock: () => monotonicMs });
  const waitForOperation = createRealTimeTestWaiter(
    "a spawn call bound covers the protocol check, so a cold ping cannot spend the input deadline",
  );
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pendingRequest = fixture.client.request("node-local", "workspace.create", { label: "cairn-spawn x" }, "workspace_created", {
      expectedGeneration: 1,
      deadline: Deadline.after(60, () => monotonicMs),
    }).then(() => "resolved" as const, (error: unknown) => error);
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    monotonicMs = 60;
    context.mock.timers.tick(60);
    const outcome = await waitForOperation(Promise.race([
      pendingRequest,
      new Promise<"still pending">((resolve) => setImmediate(() => resolve("still pending"))),
    ]));

    assert.notEqual(outcome, "still pending", "the spawn bound must settle the cold protocol check");
    assert.notEqual(outcome, "resolved");
    assert.ok(outcome instanceof HerdrDaemonClientError);
    assert.equal(outcome.kind, "deadline-exceeded");
    // The ping inherits the spawn deadline, so the message reports it instead of 60000ms.
    assert.match(outcome.message, /ping exceeded its \d+ms deadline/);
    assert.equal(/60000ms deadline/.test(outcome.message), false);
    assert.deepEqual(
      fixture.requests.map((request) => request.method),
      ["ping"],
      "no frame is written after the protocol check exhausts the bound",
    );
  } finally {
    context.mock.timers.reset();
  }
});

void test(
  "the write inherits the time the protocol check left, never a fresh bound; red: the full call bound is re-armed after a slow ping",
  async (context) => {
  let monotonicMs = 0;
  const pingDelayMs = 40;
  const fixture = createClient((request, socket) => {
    if (request.method === "ping") {
      setTimeout(() => {
        respond(socket, request.id, {
          type: "pong",
          version: "test",
          protocol: HERDR_DAEMON_PROTOCOL_VERSION,
          capabilities: {},
        });
      }, pingDelayMs);
      return;
    }
    // The write is never answered, so its own deadline reports what it was given.
  }, { deadlineMs: 60_000, clock: () => monotonicMs });
  const waitForOperation = createRealTimeTestWaiter(
    "the write inherits the time the protocol check left, never a fresh bound",
  );
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pendingRequest = fixture.client.request("node-local", "workspace.create", { label: "cairn-spawn y" }, "workspace_created", {
      expectedGeneration: 1,
      deadline: Deadline.after(200, () => monotonicMs),
    }).then(() => "resolved" as const, (error: unknown) => error);
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    monotonicMs = pingDelayMs;
    context.mock.timers.tick(pingDelayMs);
    await waitForOperation(new Promise<void>((resolve) => setImmediate(resolve)));
    monotonicMs = 200;
    context.mock.timers.tick(200 - pingDelayMs);
    const outcome = await waitForOperation(Promise.race([
      pendingRequest,
      new Promise<"still pending">((resolve) => setImmediate(() => resolve("still pending"))),
    ]));

    assert.notEqual(outcome, "still pending", "the write must settle on the shared deadline");
    assert.ok(outcome instanceof HerdrDaemonClientError);
    assert.equal(outcome.kind, "deadline-exceeded");
    const reportedMs = Number(/its (\d+)ms deadline/.exec(outcome.message)?.[1] ?? "0");
    assert.ok(reportedMs > 0, outcome.message);
    assert.ok(
      reportedMs === 200 - pingDelayMs,
      `the write asked for ${String(reportedMs)}ms, which is not what the ping left of 200ms`,
    );
    assert.deepEqual(fixture.requests.map((request) => request.method), ["ping", "workspace.create"]);
  } finally {
    context.mock.timers.reset();
  }
});

void test("a forward wall-clock step between the write and its reply does not reject a completed request; red: the deadline is built on Date.now", async () => {
  const realDateNow = Date.now.bind(Date);
  let wallClockOffsetMs = 0;
  Date.now = () => realDateNow() + wallClockOffsetMs;
  try {
    const client = new HerdrDaemonClient({
      nodeId: "node-local",
      stateFeedUrl: "unix:///daemon-socket",
      callDeadlineMs: TEST_HANG_CEILING_MILLISECONDS - 1,
      maxReplyFrameBytes: 4_096,
      socketFactory: () => {
        const socket = new FakeDaemonSocket((request, activeSocket) => {
          if (respondToPing(request, activeSocket)) {
            return;
          }
          wallClockOffsetMs += 60_000;
          respond(activeSocket, request.id, { type: "ok" });
        });
        queueMicrotask(() => socket.connect());
        return socket;
      },
    });
    client.setFeedGeneration(1);

    const result = await client.request(
      "node-local",
      "pane.send_text",
      { pane_id: "p1", text: "t1" },
      "ok",
    );

    assert.equal(result.type, "ok");
  } finally {
    Date.now = realDateNow;
  }
});

void test("the daemon socket identity is read without throwing on a Windows named pipe and is stable on a Unix socket", async () => {
  const socketPath = process.platform === "win32"
    ? `//./pipe/cairn-identity-${process.pid}-${Date.now()}`
    : join(await mkdtemp(join(tmpdir(), "cairn-identity-")), "herdr.sock");
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, resolveListen);
  });
  try {
    const client = new HerdrDaemonClient({
      nodeId: "node-local",
      stateFeedUrl: `unix:///${encodeURIComponent(socketPath.slice(1))}`,
      callDeadlineMs: TEST_HANG_CEILING_MILLISECONDS - 1,
      maxReplyFrameBytes: 4_096,
    });
    // Back-to-back reads: a stat opens a Windows pipe, so later stats find every instance busy.
    const identities = Array.from({ length: 8 }, () => client.readSocketIdentity());
    if (process.platform === "win32") {
      assert.deepEqual(new Set(identities), new Set([undefined]));
    } else {
      assert.match(identities[0] ?? "", /^\d+:\d+:\d+$/u);
      assert.deepEqual(new Set(identities), new Set([identities[0]]));
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});
