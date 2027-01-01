import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test as runTest, type TestFn } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  errorSchema,
  type ErrorMessage,
  type PromptSender,
  type ServerMessage,
} from "@cairn/contract";
import {
  LeaseRegistry,
  type LeaseKey,
  type LeaseScheduler,
  occurrenceLeaseKey,
} from "../src/lease/index.ts";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputAdmissionValidator,
  type PaneObserver,
  type SessionInputHandlerOptions,
  type SessionLocator,
} from "../src/input/index.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { sessionInputFeed } from "../src/compose.ts";
import type { RawAgentSnapshot } from "../src/feed/index.ts";
import { CLAUDE_EMPTY_PROMPT_SCREEN, ScriptedFeedSource, agentList, createQuestionHarness, rawAgent, withFakeClock } from "./feed-question-harness.mts";

const test = (name: string, body: TestFn) => runTest(name, {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, body);

interface TextCall {
  readonly nodeId: string;
  readonly paneId: string;
  readonly text: string;
}

interface PromptCall {
  readonly nodeId: string;
  readonly paneId: string;
  readonly prompt: string;
}

interface ReadCall {
  readonly nodeId: string;
  readonly paneId: string;
  readonly lines: number;
}

type ObserverResponse = string | PromiseLike<string>;

function rejectWithFailure(failure: unknown): Promise<void> {
  return Promise.resolve().then(() => {
    throw failure;
  });
}

class FakePort implements DaemonInputPort {
  public readonly textCalls: TextCall[] = [];
  public readonly promptCalls: PromptCall[] = [];
  public textFailure: unknown;
  public promptFailure: unknown;
  public trace: string[] | undefined;
  public onSend: (() => void) | undefined;

  public sendText(nodeId: string, paneId: string, text: string): Promise<void> {
    this.textCalls.push({ nodeId, paneId, text });
    if (this.textFailure !== undefined) {
      return rejectWithFailure(this.textFailure);
    }
    this.trace?.push("send");
    this.onSend?.();
    return Promise.resolve();
  }

  public sendKeys(nodeId: string, paneId: string, keys: readonly string[], admission: InputAdmissionValidator): Promise<void> {
    void nodeId;
    void paneId;
    void keys;
    void admission;
    this.trace?.push("send");
    this.onSend?.();
    return Promise.resolve();
  }

  public submitPrompt(nodeId: string, paneId: string, prompt: string): Promise<void> {
    this.promptCalls.push({ nodeId, paneId, prompt });
    if (this.promptFailure !== undefined) {
      return rejectWithFailure(this.promptFailure);
    }
    this.trace?.push("send");
    this.onSend?.();
    return Promise.resolve();
  }
}

class FakeObserver implements PaneObserver {
  public readonly reads: ReadCall[] = [];
  public readonly postSendReads: ReadCall[] = [];
  public readonly responses: ObserverResponse[] = [];
  public failure: unknown;
  public trace: string[] | undefined;
  public postSend = false;
  public onRead: (() => void) | undefined;

  public readRecent(nodeId: string, paneId: string, lines: number): Promise<string> {
    const readCall = { nodeId, paneId, lines };
    this.reads.push(readCall);
    if (this.postSend) {
      this.postSendReads.push(readCall);
    }
    this.trace?.push("read");
    this.onRead?.();
    if (this.failure !== undefined) {
      return rejectWithFailure(this.failure);
    }
    return Promise.resolve(this.responses.shift() ?? "");
  }
}

class FakeLocator implements SessionLocator {
  public readonly calls: Array<{ readonly nodeId: string; readonly sessionId: string }> = [];
  public paneId: string | undefined = "pane-a";

  public locate(nodeId: string, sessionId: string): { paneId: string } | undefined {
    this.calls.push({ nodeId, sessionId });
    return this.paneId === undefined ? undefined : { paneId: this.paneId };
  }
}

const LEASE_KEY: LeaseKey = { nodeId: "node-a", sessionId: "session-a" };
const NO_EXPIRY_SCHEDULER: LeaseScheduler = (delayMs, callback) => {
  void delayMs;
  void callback;
  return () => undefined;
};

function createRegistry(): LeaseRegistry {
  return new LeaseRegistry({ ttlMs: 10_000, schedule: NO_EXPIRY_SCHEDULER });
}

interface FakeMonotonicClock {
  readonly now: () => number;
  timer: NonNullable<SessionInputHandlerOptions["timer"]>;
  advance(milliseconds: number): Promise<void>;
  run<TValue>(operation: Promise<TValue>): Promise<TValue>;
}

function createFakeMonotonicClock(): FakeMonotonicClock {
  let currentTimeMs = 0;
  const timers = new Set<{ dueMs: number; callback: () => void }>();
  const nextTimer = () => [...timers].sort((first, second) => first.dueMs - second.dueMs)[0];
  const clock: FakeMonotonicClock = {
    now: () => currentTimeMs,
    timer: (callback, delayMs) => {
      const scheduled = { dueMs: currentTimeMs + delayMs, callback };
      timers.add(scheduled);
      return () => { timers.delete(scheduled); };
    },
    advance: async (milliseconds) => {
      await nextTurn();
      const targetMs = currentTimeMs + milliseconds;
      let scheduled = nextTimer();
      while (scheduled !== undefined && scheduled.dueMs <= targetMs) {
        currentTimeMs = scheduled.dueMs;
        timers.delete(scheduled);
        scheduled.callback();
        await nextTurn();
        scheduled = nextTimer();
      }
      currentTimeMs = targetMs;
    },
    run: async <TValue>(operation: Promise<TValue>): Promise<TValue> => {
      let settled = false;
      void operation.then(() => { settled = true; }, () => { settled = true; });
      await nextTurn();
      while (!settled) {
        const scheduled = nextTimer();
        assert.ok(scheduled, "pending operation must have a clock event to step");
        await clock.advance(scheduled.dueMs - currentTimeMs);
      }
      return await operation;
    },
  };
  return clock;
}

function createInputMessage(
  overrides: Partial<{
    readonly requestId: string;
    readonly nodeId: string;
    readonly sessionId: string;
    readonly occurrenceId: string;
    readonly epoch: number;
    readonly data: string;
  }> = {},
) {
  return {
    type: "session.input" as const,
    requestId: "request-input",
    nodeId: LEASE_KEY.nodeId,
    sessionId: LEASE_KEY.sessionId,
    epoch: 1,
    data: "hello world",
    ...overrides,
  };
}

function createPromptMessage(
  overrides: Partial<{
    readonly requestId: string;
    readonly nodeId: string;
    readonly sessionId: string;
    readonly occurrenceId: string;
    readonly epoch: number;
    readonly prompt: string;
  }> = {},
) {
  return {
    type: "session.prompt" as const,
    requestId: "request-prompt",
    nodeId: LEASE_KEY.nodeId,
    sessionId: LEASE_KEY.sessionId,
    epoch: 1,
    prompt: "hello world",
    ...overrides,
  };
}

function claimLease(registry: LeaseRegistry, ownerId: string): number {
  const claimResult = registry.claim(LEASE_KEY, ownerId, `claim-${ownerId}`);
  assert.equal(claimResult.type, "lease.granted");
  return claimResult.epoch;
}

function assertErrorResponse(response: ServerMessage, code: ErrorMessage["code"]): ErrorMessage {
  assert.equal(response.type, "error");
  const errorMessage = errorSchema.parse(response);
  assert.equal(errorMessage.code, code);
  return errorMessage;
}

function createHandlerWithRegistry(
  registry: LeaseRegistry,
  locator: SessionLocator,
  port: DaemonInputPort,
  observer: PaneObserver,
  overrides: Partial<SessionInputHandlerOptions> = {},
): SessionInputHandler {
  return new SessionInputHandler({
    leases: registry,
    locator,
    port,
    observer,
    deliveryTimeoutMs: 100,
    pollIntervalMs: 5,
    observationLines: 40,
    ...overrides,
  });
}

void test("rejects input without a lease before locating or delivering", async () => {
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  const handler = createHandlerWithRegistry(registry, locator, port, observer);

  const response = await handler.handleClientMessage(createInputMessage(), "owner-a");

  const errorMessage = assertErrorResponse(response, "no-lease");
  assert.equal(errorMessage.requestId, "request-input");
  assert.equal(locator.calls.length, 0);
  assert.equal(port.textCalls.length, 0);
  assert.equal(observer.reads.length, 0);
});

void test("Stop checks the pane after taking the session lease and returns its refusal", async () => {
  const registry = createRegistry();
  const epoch = claimLease(registry, "desktop");
  const port = new FakePort();
  port.sendKeys = (_node, _pane, keys, admission) => {
    assert.equal(admission.guardedStop, true);
    assert.equal(admission.inputAdmission.ownerId, "phone");
    assert.ok(admission.inputAdmission.epoch > epoch);
    assert.deepEqual(keys, ["escape"]);
    return Promise.reject(new Error("A question is open"));
  };
  const handler = createHandlerWithRegistry(registry, new FakeLocator(), port, new FakeObserver());
  const response = await handler.deliverKeys({
    type: "session.keys", requestId: "stop", ...LEASE_KEY, epoch, data: "\x1b", takeover: true, guardedStop: true,
  }, "phone", "operator", () => {
    const takeover = registry.claim(LEASE_KEY, "phone", "stop", { takeover: true });
    assert.equal(takeover.type, "lease.granted");
    return { epoch: takeover.epoch };
  });
  assert.equal(assertErrorResponse(response, "internal").message, "A question is open");
});

const clearLineKeys = (epoch: number) => ({
  type: "session.keys", requestId: "clear", ...LEASE_KEY, occurrenceId: "occurrence-a", epoch, data: "\x15",
  clearLine: { rows: ["SECRET draft"] },
} as const);
const oneOccurrence = { occurrenceLocator: { locateOccurrence: () => ({ paneId: "pane-a", sessionId: LEASE_KEY.sessionId, agentId: "agent-a" }) } };

for (const { title, origin, answer, expected, sends } of [
  { title: "the operator's Clear line answers with the rows that stand", origin: "operator", sends: 1,
    answer: () => Promise.resolve({ rows: ["SECRET"] }), expected: { type: "keys.accepted", inputLine: { rows: ["SECRET"] } } },
  { title: "an agent's Clear line is refused with no key", origin: "automation", sends: 0,
    answer: () => Promise.resolve({ rows: [] }), expected: { type: "error", code: "validation-failed", message: "Not sent" } },
  { title: "a Clear line with no reading back is unknown", origin: "operator", sends: 1,
    answer: () => Promise.resolve(), expected: { type: "error", code: "delivery-unconfirmed", message: "Clear unconfirmed" } },
  { title: "a refused Clear line keeps its own words", origin: "operator", sends: 1,
    answer: () => Promise.reject(Object.assign(new Error("Input line unreadable"), { nothingTyped: true })),
    expected: { type: "error", code: "internal", message: "Input line unreadable" } },
  { title: "a failed Clear line names no row", origin: "operator", sends: 1,
    answer: () => Promise.reject(new Error("SECRET draft")), expected: { type: "error", code: "internal", message: "Clear unconfirmed" } },
] as const) {
  void test(title, async () => {
    const registry = createRegistry();
    const epoch = claimLease(registry, "desktop");
    const port = new FakePort();
    const sent: unknown[] = [];
    port.sendKeys = (_node, _pane, keys, admission) => {
      sent.push([keys, admission.clearLineRows, admission.expectedTerminalId]);
      return answer() as Promise<void>;
    };
    const handler = createHandlerWithRegistry(registry, new FakeLocator(), port, new FakeObserver(), oneOccurrence);
    const response = await handler.deliverKeys(clearLineKeys(epoch), "desktop", origin);
    assert.partialDeepStrictEqual(response, expected);
    assert.deepEqual(sent, Array.from({ length: sends }, () => [["ctrl+u"], ["SECRET draft"], "agent-a"]));
  });
}

void test("a Clear line waits its turn in the agent's order", async () => {
  const registry = createRegistry();
  const epoch = claimLease(registry, "desktop");
  const port = new FakePort();
  const trace: string[] = [];
  port.sendKeys = () => {
    trace.push("clear");
    return Promise.resolve();
  };
  const handler = createHandlerWithRegistry(registry, new FakeLocator(), port, new FakeObserver(), oneOccurrence);
  const earlier = Promise.withResolvers<void>();
  const held = handler.runInAgentOrder(LEASE_KEY.nodeId, undefined, "occurrence-a", async () => {
    await earlier.promise;
    trace.push("earlier");
  });
  const cleared = handler.deliverKeys(clearLineKeys(epoch), "desktop", "operator");
  earlier.resolve();
  await Promise.all([held, cleared]);
  assert.deepEqual(trace, ["earlier", "clear"]);
});

const cancelKeys = (epoch: number) => ({
  type: "session.keys", requestId: "cancel", ...LEASE_KEY, occurrenceId: "occurrence-a", epoch, data: "\x1b[A",
  cancelWaiting: { sendIds: ["waiting-send"] },
} as const);

for (const { title, origin, expected, sends } of [
  { title: "the operator's Cancel answers with what the agent's record showed", origin: "operator", sends: 1,
    expected: { type: "keys.accepted", cancel: "canceled" } },
  { title: "an agent's Cancel is refused with no key", origin: "automation", sends: 0,
    expected: { type: "error", code: "validation-failed", message: "Not sent" } },
] as const) {
  void test(title, async () => {
    const registry = createRegistry();
    const epoch = claimLease(registry, "desktop");
    const port = new FakePort();
    const sent: unknown[] = [];
    const earlier = Promise.withResolvers<void>();
    const trace: string[] = [];
    port.sendKeys = (_node, _pane, keys, admission) => {
      trace.push("cancel");
      sent.push([keys, admission.cancelSendIds, admission.expectedTerminalId]);
      return Promise.resolve({ cancel: "canceled" }) as unknown as Promise<void>;
    };
    const handler = createHandlerWithRegistry(registry, new FakeLocator(), port, new FakeObserver(), oneOccurrence);
    const held = handler.runInAgentOrder(LEASE_KEY.nodeId, undefined, "occurrence-a", async () => {
      await earlier.promise;
      trace.push("earlier");
    });
    const response = handler.deliverKeys(cancelKeys(epoch), "desktop", origin);
    earlier.resolve();
    await held;
    assert.partialDeepStrictEqual(await response, expected);
    assert.deepEqual(sent, Array.from({ length: sends }, () => [["up"], ["waiting-send"], "agent-a"]));
    assert.deepEqual(trace, ["earlier", ...Array.from({ length: sends }, () => "cancel")]);
  });
}

void test("rejects an old epoch after the lease is reclaimed", async () => {
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  const handler = createHandlerWithRegistry(registry, locator, port, observer);
  const firstEpoch = claimLease(registry, "owner-a");
  const releaseResult = registry.release(LEASE_KEY, "owner-a", firstEpoch, "release-a");
  assert.equal(releaseResult.type, "lease.released");
  const secondEpoch = claimLease(registry, "owner-b");

  const response = await handler.handleClientMessage(
    createInputMessage({ epoch: firstEpoch }),
    "owner-a",
  );

  const errorMessage = assertErrorResponse(response, "stale-owner");
  assert.equal(errorMessage.requestId, "request-input");
  assert.match(errorMessage.message, new RegExp(String(secondEpoch), "u"));
  assert.equal(port.textCalls.length, 0);
  assert.equal(observer.reads.length, 0);
});

void test("reads the baseline before sending and accepts newly observed input", async () => {
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  const trace: string[] = [];
  port.trace = trace;
  observer.trace = trace;
  observer.responses.push("shell output", "shell output hello world");
  const handler = createHandlerWithRegistry(registry, locator, port, observer, {
    isConnectedFor: () => true,
    observationLines: 64,
  });
  const epoch = claimLease(registry, "owner-a");

  const response = await handler.handleClientMessage(
    createInputMessage({ epoch, data: "hello world" }),
    "owner-a",
  );

  assert.deepEqual(response, {
    type: "input.accepted",
    requestId: "request-input",
    sessionId: LEASE_KEY.sessionId,
    epoch,
  });
  assert.deepEqual(trace, ["read", "send", "read"]);
  assert.deepEqual(port.textCalls, [{
    nodeId: LEASE_KEY.nodeId,
    paneId: "pane-a",
    text: "hello world",
  }]);
  assert.equal(observer.reads.length, 2);
  assert.equal(observer.reads[0]?.lines, 64);
});

void test("a disconnected prompt revalidates after reconnect or expires as machine-not-connected", async () => {
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  for (const outcome of ["delivered", "stale-owner", "not-found", "expired"] as const) {
    const source = new ScriptedFeedSource(LEASE_KEY.nodeId);
    const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 30_000 });
    const registry = createRegistry();
    const port = new FakePort();
    const observer = new FakeObserver();
    const clock = createFakeMonotonicClock();
    const listening = Promise.withResolvers<void>();
    let connected = false;
    let stopped = false;
    const epoch = claimLease(registry, "owner-a");
    const handler = createHandlerWithRegistry(registry, consumer, port, observer, {
      isConnectedFor: () => connected, now: clock.now, timer: clock.timer,
      onReconnect: (nodeId, wake) => {
        const unsubscribe = consumer.onRosterComplete((changedNodeId) => {
          if (changedNodeId === nodeId) wake();
        });
        listening.resolve();
        return () => { unsubscribe(); stopped = true; };
      },
    });
    try {
      source.open(1);
      source.emit(agentList([rawAgent("a")]));
      source.close("uplink disconnected");
      const pending = handler.handleClientMessage(createPromptMessage({ epoch }), "owner-a");
      await Promise.race([listening.promise, pending.then(() => assert.fail("prompt settled before reconnect"))]);
      assert.deepEqual(port.promptCalls, []);
      assert.deepEqual(observer.reads, []);
      if (outcome !== "expired") {
        if (outcome === "stale-owner") {
          assert.equal(registry.claim(LEASE_KEY, "owner-b", "reconnect-takeover", { takeover: true }).type, "lease.granted");
        }
        connected = true;
        source.open(2);
        observer.responses.push(composer, `hello world\n${composer}`);
        source.emit(agentList(outcome === "not-found" ? [] : [rawAgent("a")]));
        source.emit(agentList(outcome === "not-found" ? [] : [rawAgent("a")]));
      }
      const response = await clock.run(pending);
      if (outcome === "delivered") {
        assert.equal(response.type, "prompt.accepted");
        assert.deepEqual(port.promptCalls, [{ nodeId: LEASE_KEY.nodeId, paneId: "pane-a", prompt: "hello world" }]);
      } else {
        assertErrorResponse(response, outcome === "expired" ? "machine-not-connected" : outcome);
        assert.deepEqual(port.promptCalls, []);
        assert.deepEqual(observer.reads, []);
      }
      assert.equal(stopped, true);
    } finally { consumer.close(); }
  }
});

async function createReconnectFixture() {
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  const { nodeId, sessionId } = LEASE_KEY;
  const source = new ScriptedFeedSource(nodeId);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 30_000 });
  const registry = createRegistry();
  const port = new FakePort();
  const clock = createFakeMonotonicClock();
  const epoch = claimLease(registry, "owner-a");
  const wakes = new Set<() => void>();
  const held = Promise.withResolvers<void>();
  const link = { control: true, fence: true };
  const handler = createHandlerWithRegistry(registry, {
    locate: (node, session) => consumer.locateSession(node, session),
  }, port, {
    readRecent: () => Promise.resolve([...port.promptCalls.map((call) => call.prompt), composer].join("\n")),
  }, {
    occurrenceLocator: consumer, now: clock.now, timer: clock.timer,
    isConnectedFor: () => link.control,
    isReadyForPrompt: () => link.fence && consumer.rosterGenerationFor(nodeId) !== undefined,
    onReconnect: (_node, wake) => {
      const stopRoster = consumer.onRosterComplete(wake);
      wakes.add(wake);
      held.resolve();
      return () => { stopRoster(); wakes.delete(wake); };
    },
  });
  source.open(1);
  source.emit(agentList([rawAgent("a")]));
  const occurrenceId = consumer.locateSession(nodeId, sessionId)?.occurrenceId;
  assert.ok(occurrenceId);
  const connect = () => {
    Object.assign(link, { control: true, fence: true });
    for (const wake of [...wakes]) wake();
  };
  const send = (prompt: string, sender?: PromptSender) => handler.handleClientMessage(
    createPromptMessage({ requestId: prompt, epoch, prompt, occurrenceId }), "owner-a",
    undefined, undefined, undefined, "operator", undefined, undefined, undefined, sender === undefined ? {} : { sender },
  );
  return {
    source, consumer, port, clock, handler, link, epoch, occurrenceId, connect, send,
    drop: () => {
      Object.assign(link, { control: false, fence: false });
      source.close("uplink disconnected");
    },
    returnWith: (agents: readonly RawAgentSnapshot[]) => {
      source.open(2);
      source.emit(agentList(agents));
      connect();
    },
    waiting: (pending: Promise<ServerMessage>) => Promise.race([
      held.promise, pending.then((reply) => assert.fail(`prompt settled before the reconnect: ${JSON.stringify(reply)}`)),
    ]),
    assertDelivered: (replies: readonly ServerMessage[], prompts: readonly string[]) => {
      assert.deepEqual(replies.map((reply) => reply.type), prompts.map(() => "prompt.accepted"));
      assert.deepEqual(port.promptCalls, prompts.map((prompt) => ({ nodeId, paneId: "pane-a", prompt })));
    },
    assertRefused: (reply: ServerMessage) => {
      assertErrorResponse(reply, "not-found");
      assert.deepEqual([port.promptCalls, port.textCalls], [[], []]);
    },
  };
}

async function withReconnect(body: (fixture: Awaited<ReturnType<typeof createReconnectFixture>>) => Promise<void>) {
  const fixture = await createReconnectFixture();
  try { await body(fixture); } finally { fixture.consumer.close(); }
}

void test("a prompt held through a dropped connection reaches the same terminal and session once", () => withReconnect(async (fixture) => {
  fixture.drop();
  const pending = fixture.send("held");
  await fixture.waiting(pending);
  fixture.returnWith([rawAgent("a")]);
  fixture.assertDelivered([await fixture.clock.run(pending)], ["held"]);
}));

void test("two prompts sent during one dropped connection each arrive once and in order", () => withReconnect(async (fixture) => {
  fixture.drop();
  const pending = [fixture.send("first"), fixture.send("second")];
  await fixture.waiting(pending[0]!);
  fixture.returnWith([rawAgent("a")]);
  fixture.assertDelivered(await fixture.clock.run(Promise.all(pending)), ["first", "second"]);
}));

void test("a prompt sent after the roster returns waits for the fence acknowledgement and arrives once", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.source.open(2);
  fixture.source.emit(agentList([rawAgent("a")]));
  fixture.link.control = true;
  const pending = fixture.send("before fence");
  await fixture.waiting(pending);
  assert.deepEqual(fixture.port.promptCalls, []);
  fixture.connect();
  fixture.assertDelivered([await fixture.clock.run(pending)], ["before fence"]);
}));

void test("a prompt that first arrives after the reconnect with the old occurrence is delivered once", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a")]);
  fixture.assertDelivered([await fixture.clock.run(fixture.send("late"))], ["late"]);
}));

void test("session and occurrence prompts refuse after repeated reconnects during idle confirmation", () => withFakeClock(async (clock) => {
  const { source, consumer, reader, close } = createQuestionHarness({ nodeId: LEASE_KEY.nodeId, now: () => clock.now() });
  const registry = createRegistry();
  const port = new FakePort();
  const epoch = claimLease(registry, "owner-a");
  const inputClock = createFakeMonotonicClock();
  const inputFeed = sessionInputFeed(consumer);
  const handler = createHandlerWithRegistry(registry, inputFeed.locator, port, {
    readRecent: () => Promise.resolve([...port.promptCalls.map((call) => call.prompt), CLAUDE_EMPTY_PROMPT_SCREEN].join("\n")),
  }, {
    ...inputFeed,
    now: inputClock.now, timer: inputClock.timer,
  });
  const snapshot = rawAgent("a", { agent_status: "idle" });
  try {
    reader.screens.set("pane-a", CLAUDE_EMPTY_PROMPT_SCREEN);
    source.open(1);
    source.emit(agentList([snapshot]));
    await clock.flush();
    reader.manual = true;
    source.emit(agentList([{ ...snapshot, state_change_seq: 1 }]));
    reader.failOldest();
    await clock.flush();
    for (const generation of [2, 3]) {
      source.close("link interrupted");
      source.open(generation);
      source.emit(agentList([snapshot]));
      const occurrenceId = consumer.locateSession(LEASE_KEY.nodeId, LEASE_KEY.sessionId)?.occurrenceId;
      assert.ok(occurrenceId);
      assert.equal(inputFeed.locator.locate(LEASE_KEY.nodeId, LEASE_KEY.sessionId)?.agentId, snapshot.terminal_id);
      for (const target of [{}, { occurrenceId }]) {
        const reply = await inputClock.run(handler.handleClientMessage(createPromptMessage({ epoch, ...target }), "owner-a",
          undefined, undefined, undefined, "automation"));
        assertErrorResponse(reply, "operator-session-required");
        assert.deepEqual(port.promptCalls, []);
      }
    }
    assert.deepEqual(port.promptCalls, []);
  } finally { close(); }
}));

void test("a prompt with a current occurrence waits out a control drop while the feed stays up", () => withReconnect(async (fixture) => {
  fixture.link.control = false;
  const pending = fixture.send("feed up");
  await fixture.waiting(pending);
  fixture.connect();
  fixture.assertDelivered([await fixture.clock.run(pending)], ["feed up"]);
}));

void test("an old occurrence is still followed after a second routine agent list", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a")]);
  fixture.source.emit(agentList([rawAgent("a")]));
  fixture.assertDelivered([await fixture.clock.run(fixture.send("routine"))], ["routine"]);
}));

void test("a prompt is refused when its session came back in a new terminal", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a", { terminal_id: "terminal-new" })]);
  fixture.assertRefused(await fixture.clock.run(fixture.send("new terminal")));
}));

void test("a prompt is refused when its terminal came back with another session", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a", { agent_session: rawAgent("b").agent_session })]);
  assert.equal(fixture.consumer.occurrenceAfterReconnect(LEASE_KEY.nodeId, fixture.occurrenceId), undefined);
  fixture.assertRefused(await fixture.clock.run(fixture.send("other session")));
}));

void test("a prompt is refused when its session came back in two panes", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a"), rawAgent("b", { agent_session: rawAgent("a").agent_session })]);
  fixture.assertRefused(await fixture.clock.run(fixture.send("two panes")));
}));

void test("a prompt is refused when its lane was restarted after the reconnect", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a")]);
  fixture.source.emit(agentList([]));
  fixture.source.emit(agentList([rawAgent("a")]));
  fixture.assertRefused(await fixture.clock.run(fixture.send("restarted")));
}));

void test("terminal input that names the old occurrence is refused after a reconnect", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a")]);
  const { epoch, occurrenceId } = fixture;
  fixture.assertRefused(await fixture.clock.run(
    fixture.handler.handleClientMessage(createInputMessage({ epoch, occurrenceId }), "owner-a"),
  ));
}));

void test("an ask answer that names the old occurrence is refused after a reconnect", () => withReconnect(async (fixture) => {
  fixture.drop();
  fixture.returnWith([rawAgent("a")]);
  fixture.assertRefused(await fixture.clock.run(fixture.send("ask answer", { kind: "operator", via: "ask" })));
}));

// Test contract corrected because: a daemon acknowledgement is the delivered stage only; a slash
// prompt with no observed start now settles as pending (remote-agent-control, CAI-2038).
void test("a slash prompt the daemon accepts without an echo is delivered and pending", async () => {
  const clock = createFakeMonotonicClock();
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  observer.responses.push("shell output");
  const handler = createHandlerWithRegistry(registry, locator, port, observer, {
    now: clock.now,
    timer: clock.timer,
    deliveryTimeoutMs: 10,
    pollIntervalMs: 3,
  });
  const epoch = claimLease(registry, "owner-a");

  const response = await clock.run(handler.handleClientMessage(
    createPromptMessage({ epoch, prompt: "/model" }),
    "owner-a",
  ));

  assert.equal(response.type, "prompt.pending");
  assert.deepEqual({ ...response, waitedMs: 0 }, {
    type: "prompt.pending",
    requestId: "request-prompt",
    sessionId: LEASE_KEY.sessionId,
    epoch,
    waitedMs: 0,
  });
  assert.deepEqual(port.promptCalls, [{
    nodeId: LEASE_KEY.nodeId,
    paneId: "pane-a",
    prompt: "/model",
  }]);
  assert.equal(observer.reads.length, 0);
});

void test("a submitted prompt is seen above a captured box with the compaction notice on its own row", async () => {
  const composer = await readFile(new URL("./fixtures/prompt/claude-2.1.355-mac-compact-percent-idle-ansi.txt", import.meta.url), "utf8");
  const clock = createFakeMonotonicClock();
  const registry = createRegistry();
  const observer = new FakeObserver();
  observer.responses.push(composer, `hello world\n${composer}`);
  const handler = createHandlerWithRegistry(registry, new FakeLocator(), new FakePort(), observer, {
    now: clock.now, timer: clock.timer, deliveryTimeoutMs: 10, pollIntervalMs: 3,
  });
  const epoch = claimLease(registry, "owner-a");

  const response = await clock.run(handler.handleClientMessage(createPromptMessage({ epoch, prompt: "hello world" }), "owner-a"));

  assert.equal(response.type, "prompt.accepted");
});

void test("accepts a prompt observed through ANSI styling and terminal wrapping", async () => {
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  observer.responses.push(composer, `\u001b[32mold output hello\nworld\u001b[0m\n${composer}`);
  const handler = createHandlerWithRegistry(registry, locator, port, observer);
  const epoch = claimLease(registry, "owner-a");

  const response = await handler.handleClientMessage(
    createPromptMessage({ epoch, prompt: "hello world" }),
    "owner-a",
  );

  // Test contract corrected because: a started prompt now names what was seen (CAI-2038).
  assert.deepEqual(response, {
    type: "prompt.accepted",
    requestId: "request-prompt",
    sessionId: LEASE_KEY.sessionId,
    epoch,
    startedBy: "text",
  });
  assert.deepEqual(port.promptCalls, [{
    nodeId: LEASE_KEY.nodeId,
    paneId: "pane-a",
    prompt: "hello world",
  }]);
});

void test("does not confirm text that was already present before the send", async () => {
  const clock = createFakeMonotonicClock();
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  const preexistingText = "history hello world";
  observer.responses.push(
    preexistingText,
    preexistingText,
    preexistingText,
    preexistingText,
    preexistingText,
  );
  const handler = createHandlerWithRegistry(registry, locator, port, observer, {
    now: clock.now,
    timer: clock.timer,
    deliveryTimeoutMs: 200,
    pollIntervalMs: 3,
  });
  const epoch = claimLease(registry, "owner-a");

  const response = await clock.run(handler.handleClientMessage(
    createInputMessage({ epoch, data: "hello world" }),
    "owner-a",
  ));

  assertErrorResponse(response, "delivery-unconfirmed");
  assert.equal(port.textCalls.length, 1);
  assert.ok(observer.reads.length > 1);
});

void test("re-authorizes after the baseline read before delivering", async () => {
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  let resolveBaselineRead: ((text: string) => void) | undefined;
  const baselineRead = new Promise<string>((resolve) => {
    resolveBaselineRead = resolve;
  });
  observer.responses.push(baselineRead);
  let reclaimedEpoch: number | undefined;
  observer.onRead = () => {
    if (observer.reads.length !== 1) {
      return;
    }
    const releaseResult = registry.release(LEASE_KEY, "owner-a", 1, "release-a");
    assert.equal(releaseResult.type, "lease.released");
    reclaimedEpoch = claimLease(registry, "owner-b");
    resolveBaselineRead?.("history");
  };
  const handler = createHandlerWithRegistry(registry, locator, port, observer);
  const firstEpoch = claimLease(registry, "owner-a");

  const response = await handler.handleClientMessage(
    createInputMessage({ epoch: firstEpoch }),
    "owner-a",
  );

  const errorMessage = assertErrorResponse(response, "stale-owner");
  assert.equal(reclaimedEpoch, firstEpoch + 1);
  assert.match(errorMessage.message, new RegExp(String(reclaimedEpoch), "u"));
  assert.equal(port.textCalls.length, 0);
  assert.equal(observer.reads.length, 1);
});

void test("reports an input port failure as internal without acknowledging", async () => {
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  port.textFailure = new Error("daemon refused input");
  const observer = new FakeObserver();
  const handler = createHandlerWithRegistry(registry, locator, port, observer);
  const epoch = claimLease(registry, "owner-a");

  const response = await handler.handleClientMessage(
    createInputMessage({ epoch }),
    "owner-a",
  );

  const errorMessage = assertErrorResponse(response, "internal");
  assert.equal(errorMessage.requestId, "request-input");
  assert.match(errorMessage.message, /daemon refused input/u);
  assert.equal(observer.reads.length, 1);
  assert.notEqual(response.type, "input.accepted");
});

void test("preserves every router error code returned by an input port", async () => {
  const routerCodeCases: readonly Readonly<{ routerCode: unknown; expectedCode: ErrorMessage["code"] }>[] = [
    { routerCode: "version-mismatch", expectedCode: "version-mismatch" },
    { routerCode: "not-found", expectedCode: "not-found" },
    { routerCode: "validation-failed", expectedCode: "validation-failed" },
    { routerCode: "machine-not-connected", expectedCode: "machine-not-connected" },
    { routerCode: "delivery-unconfirmed", expectedCode: "delivery-unconfirmed" },
    { routerCode: "not-a-router-code", expectedCode: "internal" },
  ];
  const registry = createRegistry();
  const locator = new FakeLocator();
  const port = new FakePort();
  const observer = new FakeObserver();
  const handler = createHandlerWithRegistry(registry, locator, port, observer);
  const epoch = claimLease(registry, "owner-a");

  for (const [codeIndex, routerCodeCase] of routerCodeCases.entries()) {
    port.textFailure = Object.assign(
      new Error(`input port returned ${String(routerCodeCase.routerCode)}`),
      { routerCode: routerCodeCase.routerCode },
    );
    const response = await handler.handleClientMessage(
      createInputMessage({ requestId: `router-code-${String(codeIndex)}`, epoch }),
      "owner-a",
    );
    const errorMessage = assertErrorResponse(response, routerCodeCase.expectedCode);
    assert.match(errorMessage.message, new RegExp(String(routerCodeCase.routerCode), "u"));
  }
});

for (const route of ["session.prompt", "occurrence.keys"] as const) {
  void test(`${route}: a refusal for text in the input line answers with its rows`, async () => {
    const registry = createRegistry();
    const inputLine = { rows: ["half a draft"] };
    const port = new FakePort();
    port.promptFailure = Object.assign(new Error("Input line has text"),
      { nothingTyped: true, routerCode: "operator-session-required", inputLine });
    const starting = route === "occurrence.keys";
    const key = starting ? occurrenceLeaseKey(LEASE_KEY.nodeId, "occurrence-a") : LEASE_KEY;
    const claim = registry.claim(key, "desktop", "claim");
    assert.equal(claim.type, "lease.granted");
    const epoch = claim.type === "lease.granted" ? claim.epoch : 0;
    const handler = createHandlerWithRegistry(registry, new FakeLocator(), port, new FakeObserver(), { occurrenceLocator: {
      locateOccurrence: () => ({ paneId: "pane-a", sessionId: starting ? null : LEASE_KEY.sessionId, agentId: "agent-a" }) } });
    const response = starting
      ? await handler.deliverOccurrenceKeys({ type: "occurrence.keys", requestId: "send", nodeId: LEASE_KEY.nodeId, agentId: "agent-a",
        occurrenceId: "occurrence-a", epoch, data: "do it\r" }, "desktop", undefined, undefined, undefined, "operator")
      : await handler.handleClientMessage({ type: "session.prompt", requestId: "send", ...LEASE_KEY, epoch, prompt: "do it" },
        "desktop", undefined, undefined, undefined, "operator");
    assert.partialDeepStrictEqual(response, { type: "error", code: "operator-session-required", inputLine });
  });
}

void test("an automated first prompt refuses unconfirmed starting input", async () => {
  const registry = createRegistry();
  const port = new FakePort();
  const occurrenceId = "occurrence-a";
  const claim = registry.claim(occurrenceLeaseKey(LEASE_KEY.nodeId, occurrenceId), "desktop", "claim");
  assert.equal(claim.type, "lease.granted");
  const handler = createHandlerWithRegistry(registry, new FakeLocator(), port, new FakeObserver(), {
    occurrenceLocator: { locateOccurrence: () => ({ paneId: "pane-a", sessionId: null, agentId: "agent-a" }) },
    inputStateForAgent: () => "starting",
    inputUnconfirmedForAgent: () => true,
  });
  const response = await handler.deliverOccurrenceKeys({ type: "occurrence.keys", requestId: "send", nodeId: LEASE_KEY.nodeId,
    occurrenceId, agentId: "agent-a", epoch: claim.epoch, data: "do it\r" }, "desktop", undefined, undefined, undefined,
  "automation");
  assert.partialDeepStrictEqual(response, { type: "error", code: "operator-session-required", message: "Agent input is being checked" });
  assert.deepEqual([port.promptCalls, port.textCalls], [[], []]);
});
