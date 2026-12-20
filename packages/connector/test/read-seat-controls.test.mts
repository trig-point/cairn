import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import {
  HerdrDaemonClientError,
  HerdrDaemonClient,
  type DaemonRequestOptions,
  type DirectoryListingPort,
} from "@cairn/herdr-client";
import {
  READINESS_SAMPLE_INTERVAL_MS,
} from "@cairn/contract/config";
import type {
  ConnectorActionReplyFrame,
  ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionDaemonRequestClient,
  type ActionTimer,
} from "../src/actions/executor.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const NODE_ID = "node-a";
const DAEMON_GENERATION = 7;
const MAX_BUDGET_MILLISECONDS = 5_000;
const MAX_OUTSTANDING_ACTIONS = 4;

type DaemonResult = Readonly<Record<string, unknown>>;

type FakeDaemonScript = Readonly<{
  result?: DaemonResult;
  error?: Error;
  deferAdmission?: boolean;
  beforeAdmission?: () => void;
}>;

class FakeDaemonCall {
  public readonly method: string;
  public readonly params: Readonly<Record<string, unknown>>;
  public readonly options: DaemonRequestOptions;
  public readonly promise: Promise<DaemonResult>;
  public written = false;
  private admitted = false;
  private settled = false;
  private readonly script: FakeDaemonScript;
  private resolvePromise: (result: DaemonResult) => void = () => undefined;
  private rejectPromise: (error: Error) => void = () => undefined;

  public constructor(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options: DaemonRequestOptions,
    script: FakeDaemonScript,
  ) {
    this.method = method;
    this.params = params;
    this.options = options;
    this.script = script;
    this.promise = new Promise<DaemonResult>((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = (error) => reject(error);
    });
  }

  public admit(): void {
    if (this.admitted || this.settled) {
      return;
    }
    this.script.beforeAdmission?.();
    const verdict = this.options.admission?.admit();
    if (verdict !== undefined && verdict.kind !== "ok") {
      this.fail(new HerdrDaemonClientError(
        "admission-refused",
        `fake admission refused: ${verdict.kind}`,
        undefined,
        verdict,
      ));
      return;
    }
    this.admitted = true;
    this.written = true;
    try {
      this.options.onAdmitted?.(this.options.expectedGeneration ?? DAEMON_GENERATION);
    } catch (error: unknown) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (this.script.error !== undefined) {
      this.fail(this.script.error);
      return;
    }
    if (this.script.result !== undefined) {
      this.complete(this.script.result);
    }
  }

  public complete(result: DaemonResult): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.resolvePromise(result);
  }

  public fail(error: Error): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.rejectPromise(error);
  }
}

class FakeDaemonClient implements ActionDaemonRequestClient {
  public readonly calls: FakeDaemonCall[] = [];
  private readonly scripts = new Map<string, FakeDaemonScript[]>();

  public enqueue(method: string, script: FakeDaemonScript): void {
    const methodScripts = this.scripts.get(method) ?? [];
    methodScripts.push(script);
    this.scripts.set(method, methodScripts);
  }

  public request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<DaemonResult> {
    const methodScripts = this.scripts.get(method);
    const script = methodScripts?.shift();
    if (script === undefined) {
      throw new Error(`no fake daemon script for ${method}`);
    }
    const call = new FakeDaemonCall(method, params, options, script);
    this.calls.push(call);
    if (script.deferAdmission !== true) {
      call.admit();
    }
    return call.promise;
  }
}

type ScheduledTimer = {
  readonly dueMs: number;
  readonly callback: () => void;
  cancelled: boolean;
};

class FakeClock {
  public nowMs = 0;
  public readonly requestedDelays: number[] = [];
  private readonly timers: ScheduledTimer[] = [];
  public readonly clock = (): number => this.nowMs;
  public readonly timer: ActionTimer = (callback, delayMs) => {
    const scheduledTimer: ScheduledTimer = {
      dueMs: this.nowMs + delayMs,
      callback,
      cancelled: false,
    };
    this.requestedDelays.push(delayMs);
    this.timers.push(scheduledTimer);
    return () => {
      scheduledTimer.cancelled = true;
    };
  };

  public advance(delayMs: number): void {
    assert.ok(delayMs >= 0);
    this.nowMs += delayMs;
  }

  public runDueTimers(): void {
    while (true) {
      const dueTimer = this.timers.find(
        (scheduledTimer) => !scheduledTimer.cancelled && scheduledTimer.dueMs <= this.nowMs,
      );
      if (dueTimer === undefined) {
        return;
      }
      dueTimer.cancelled = true;
      dueTimer.callback();
    }
  }
}

type ActionWorld = Readonly<{
  client: FakeDaemonClient;
  clock: FakeClock;
  executor: ActionExecutor;
  link: ActionControlLink & { readonly frames: string[] };
  setCurrentLink(link: ActionControlLink | undefined): void;
}>;

type SocketDaemonRequest = Readonly<{
  id: string | number;
  method: string;
}>;

function parseSocketDaemonRequest(text: string): SocketDaemonRequest {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || !("id" in value) || !("method" in value)) {
    throw new Error("socket probe received an invalid daemon request");
  }
  const requestId = value.id;
  const method = value.method;
  if ((typeof requestId !== "string" && typeof requestId !== "number") || typeof method !== "string") {
    throw new Error("socket probe received an invalid daemon request shape");
  }
  return { id: requestId, method };
}

function actionWorld(
  client: FakeDaemonClient,
  options: Readonly<{
    maxBudgetMilliseconds?: number;
    maxOutstandingActions?: number;
    supportedActions?: readonly ConnectorActionRequestFrame["action"][];
    directoryListing?: DirectoryListingPort & Readonly<{ hasConfiguredRoot?(): boolean }>;
    clock?: FakeClock;
    timer?: ActionTimer;
  }> = {},
): ActionWorld {
  const clock = options.clock ?? new FakeClock();
  const frames: string[] = [];
  const link = {
    frames,
    send: (text: string) => {
      frames.push(text);
    },
  };
  let currentLink: ActionControlLink | undefined = link;
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client,
    maxBudgetMilliseconds: options.maxBudgetMilliseconds ?? MAX_BUDGET_MILLISECONDS,
    maxOutstandingActions: options.maxOutstandingActions ?? MAX_OUTSTANDING_ACTIONS,
    isCurrentLink: (candidateLink) => candidateLink === currentLink,
    ...(options.directoryListing === undefined ? {} : { directoryListing: options.directoryListing }),
    ...(options.supportedActions === undefined ? {} : { supportedActions: options.supportedActions }),
    clock: clock.clock,
    timer: options.timer ?? clock.timer,
  });
  return {
    client,
    clock,
    executor,
    link,
    setCurrentLink: (nextLink) => {
      currentLink = nextLink;
    },
  };
}

function actionRequest(
  action: ConnectorActionRequestFrame["action"],
  payload: unknown,
  requestId: string,
  budgetMs = MAX_BUDGET_MILLISECONDS,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs,
    fence: 3,
    daemonGeneration: DAEMON_GENERATION,
    action,
    payload,
  } as ConnectorActionRequestFrame;
}

function shellAloneProcessInfo(): DaemonResult {
  return {
    shell_pid: 4242,
    foreground_process_group_id: 4242,
    foreground_processes: [{ pid: 4242, name: "zsh" }],
  };
}

function processInfoResult(processInfo: DaemonResult): DaemonResult {
  return { type: "pane_process_info", process_info: processInfo };
}

function replies(link: ActionWorld["link"]): ConnectorActionReplyFrame[] {
  return link.frames
    .map((frameText) => JSON.parse(frameText) as ConnectorActionReplyFrame)
    .filter((frame): frame is ConnectorActionReplyFrame => frame.type === "connector.action.reply");
}

function refusalReason(link: ActionWorld["link"]): unknown {
  const reply = replies(link)[0];
  return reply?.outcome === "refused" ? reply.reason : undefined;
}

async function flushActionWork(rounds = 12): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve();
  }
}

void test("read seat: duplicate below capacity cannot write twice", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", { deferAdmission: true });
  const world = actionWorld(client);
  const request = actionRequest("pane.input", { paneId: "pane-a", text: "hello" }, "duplicate");
  world.executor.receive(request, world.link);
  world.executor.receive(request, world.link);
  const originalCall = client.calls[0];
  assert.ok(originalCall);
  originalCall.admit();
  originalCall.complete({ type: "ok" });
  await flushActionWork();
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls.filter(call => call.written).length, 1);
  assert.deepEqual(replies(world.link), [
    {
      type: "connector.action.reply",
      requestId: "duplicate",
      action: "pane.input",
      outcome: "ok",
      result: { accepted: true },
    },
  ]);
});

void test("read seat: a sent request expires unknown and settles once", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", {});
  const world = actionWorld(client);
  world.executor.receive(actionRequest("pane.input", { paneId: "pane-a", text: "hello" }, "expiry", 10), world.link);
  world.clock.advance(10);
  world.clock.runDueTimers();
  client.calls[0]?.complete({ type: "ok" });
  client.calls[0]?.fail(new HerdrDaemonClientError("transport", "closed"));
  await flushActionWork();
  assert.deepEqual(replies(world.link).map(reply => reply.outcome), ["unknown"]);
  assert.equal(world.executor.outstandingCount, 0);
});

void test("a late prompt correction preserves executor ordering and execution duration", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("agent.prompt", {});
  const world = actionWorld(client);
  world.executor.receive(actionRequest(
    "agent.prompt",
    { paneId: "pane-a", text: "/model" },
    "late-prompt",
    369,
  ), world.link);
  world.clock.advance(369);
  world.clock.runDueTimers();
  assert.deepEqual(replies(world.link).map((reply) => reply.outcome), ["unknown"]);

  world.clock.advance(125);
  client.calls[0]?.complete({ type: "agent_prompted" });
  await flushActionWork();
  const promptReplies = replies(world.link);
  assert.deepEqual(promptReplies.map((reply) => reply.outcome), ["unknown", "ok"]);
  assert.equal(promptReplies[1]?.executionDurationMs, 494);
});

void test("read seat: accepted daemon reply cannot settle ok after the deadline", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", {});
  const world = actionWorld(client);
  world.executor.receive(actionRequest("pane.input", { paneId: "pane-a", text: "hello" }, "late-reply", 10), world.link);
  client.calls[0]?.complete({ type: "ok" });
  queueMicrotask(() => world.clock.advance(10));
  await flushActionWork();
  assert.deepEqual(replies(world.link).map(reply => reply.outcome), ["unknown"]);
  assert.equal(world.executor.outstandingCount, 0);
  world.clock.runDueTimers();
  assert.equal(replies(world.link).length, 1);
});

void test("read seat: client expiry clears the entry before the executor timer runs", async () => {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", {});
  const world = actionWorld(client);
  world.executor.receive(actionRequest("pane.input", { paneId: "pane-a", text: "hello" }, "client-expiry", 10), world.link);
  world.clock.advance(10);
  client.calls[0]?.fail(new HerdrDaemonClientError("deadline-exceeded", "client expired"));
  await flushActionWork();
  assert.equal(world.executor.outstandingCount, 0);
  assert.deepEqual(replies(world.link).map(reply => reply.outcome), ["unknown"]);
});

void test("read seat: admission checks deadline without running the timer", async () => {
  for (const action of ["pane.input", "pane.readiness"] as const) {
    const client = new FakeDaemonClient();
    const method = action === "pane.input" ? "pane.send_text" : "pane.process_info";
    client.enqueue(method, { deferAdmission: true });
    const world = actionWorld(client);
    world.executor.receive(actionRequest(action, { paneId: "pane-a", text: "hello" }, action, 10), world.link);
    world.clock.advance(10);
    client.calls[0]?.admit();
    await flushActionWork();
    assert.equal(client.calls[0]?.written, false);
    assert.deepEqual(refusalReason(world.link), { code: "budget-expired" });
    assert.equal(world.executor.outstandingCount, 0);
  }
});

void test("read seat: later readiness samples recheck link and budget", async () => {
  for (const stale of [false, true]) {
    const client = new FakeDaemonClient();
    client.enqueue("pane.process_info", { result: processInfoResult(shellAloneProcessInfo()) });
    client.enqueue("pane.process_info", { deferAdmission: true });
    const world = actionWorld(client);
    world.executor.receive(actionRequest("pane.readiness", { paneId: "pane-a" }, "later-sample", 1_000), world.link);
    await flushActionWork();
    world.clock.advance(READINESS_SAMPLE_INTERVAL_MS);
    world.clock.runDueTimers();
    await flushActionWork();
    assert.equal(client.calls.length, 2);
    if (stale) world.setCurrentLink(undefined);
    else world.clock.advance(1_000);
    client.calls[1]?.admit();
    await flushActionWork();
    assert.equal(client.calls[1]?.written, false);
    assert.equal(world.executor.outstandingCount, 0);
  }
});

function permutations(items: readonly string[]): string[][] {
  if (items.length === 0) return [[]];
  return items.flatMap((item, itemIndex) => permutations(
    items.filter((candidateItem, candidateIndex) => candidateIndex !== itemIndex),
  ).map(rest => [item, ...rest]));
}

function applyRaceEvent(
  event: string,
  sent: boolean,
  client: FakeDaemonClient,
  world: ActionWorld,
): void {
  switch (event) {
    case "reply":
      if (sent) client.calls[0]?.complete({ type: "ok" });
      return;
    case "close":
      client.calls[0]?.fail(new HerdrDaemonClientError("transport", "closed"));
      return;
    case "cancel":
      world.executor.receive(
        actionRequest("cancel", { targetRequestId: "race" }, "cancel-race"),
        world.link,
      );
      return;
    case "expiry":
      world.clock.advance(10);
      world.clock.runDueTimers();
      return;
    case "replace":
      world.setCurrentLink(undefined);
      return;
  }
}

async function runRaceOrder(sent: boolean, order: readonly string[]): Promise<void> {
  const client = new FakeDaemonClient();
  client.enqueue("pane.send_text", { deferAdmission: !sent });
  const world = actionWorld(client);
  world.executor.receive(
    actionRequest("pane.input", { paneId: "pane-a", text: "hello" }, "race", 10),
    world.link,
  );
  for (const event of order) applyRaceEvent(event, sent, client, world);
  await flushActionWork();
  const orderDescription = order.join(",");
  assert.ok(
    replies(world.link).filter(reply => reply.requestId === "race").length <= 1,
    orderDescription,
  );
  assert.equal(world.executor.outstandingCount, 0, orderDescription);
  client.calls[0]?.admit();
  assert.equal(client.calls[0]?.written, sent);
}

void test("read seat: same tick reply close cancel deadline and replacement settle once", async () => {
  const events = ["reply", "close", "cancel", "expiry", "replace"];
  for (const sent of [false, true]) {
    for (const order of permutations(events)) await runRaceOrder(sent, order);
  }
});

async function socketControl(action: "pane.input" | "agent.start", daemonError?: string): Promise<void> {
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const sockets = new Set<Socket>();
  const writes: string[] = [];
  const server = createServer(socket => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffered = "";
    socket.on("data", chunk => {
      buffered += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!buffered.includes("\n")) return;
      const request = parseSocketDaemonRequest(buffered.trim());
      writes.push(request.method);
      const result = request.method === "ping" ? { type: "pong", protocol: 22 } : { type: "ok" };
      const response = daemonError !== undefined && request.method !== "ping"
        ? { id: request.id, error: { code: daemonError, message: "scripted daemon error" } }
        : { id: request.id, result };
      socket.end(JSON.stringify(response) + "\n");
    });
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(socketPath);
  await once(server, "listening");
  const daemon = new HerdrDaemonClient({ nodeId: NODE_ID, stateFeedUrl: socketAddress.socketUrl, callDeadlineMs: 2_000, maxReplyFrameBytes: 65_536 });
  daemon.setFeedGeneration(DAEMON_GENERATION);
  let resolveReply: ((text: string) => void) | undefined;
  const received = new Promise<string>(resolve => { resolveReply = resolve; });
  const link = { send: (text: string) => resolveReply?.(text) };
  const executor = new ActionExecutor({ agentCliPresence: () => ({ claude: "present", codex: "present" }), nodeId: NODE_ID, client: daemon, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 4, isCurrentLink: candidate => candidate === link });
  try {
    executor.receive(actionRequest(action, { paneId: "pane-a", text: "hello", name: "agent", kind: "codex", args: [] }, "socket-control", 2_000), link);
    const reply = JSON.parse(await received) as ConnectorActionReplyFrame;
    console.log(JSON.stringify({ control: "real-client-unix-socket", action, daemonError, writes, reply }));
    assert.deepEqual(writes, ["ping", action === "pane.input" ? "pane.send_text" : "agent.start"]);
    assert.equal(reply.outcome, daemonError === undefined ? "ok" : "unknown");
    assert.equal(executor.outstandingCount, 0);
  } finally {
    executor.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

void test("read seat: actual client accepts the expected daemon result type", async () => {
  await socketControl("pane.input");
});

async function latePromptSocketControl(
  responseAtMs: number,
  expectedOutcomes: readonly ConnectorActionReplyFrame["outcome"][],
  runDeadlineTimerBeforeResponse = true,
): Promise<void> {
  const actionBudgetMs = 200;
  const lateReplyGraceMs = 250;
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const sockets = new Set<Socket>();
  let promptSocketClosedBeforeResponse = false;
  let promptSocket: Socket | undefined;
  let sendPromptResponse: (() => void) | undefined;
  let reportPromptRequest: (() => void) | undefined;
  const promptRequestReceived = new Promise<void>((resolve) => {
    reportPromptRequest = resolve;
  });
  let reportPromptSocketClosed: (() => void) | undefined;
  const promptSocketClosed = new Promise<void>((resolve) => {
    reportPromptSocketClosed = resolve;
  });
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!buffered.includes("\n")) {
        return;
      }
      const request = parseSocketDaemonRequest(buffered.trim());
      if (request.method === "ping") {
        socket.end(`${JSON.stringify({ id: request.id, result: { type: "pong", protocol: 22 } })}\n`);
        return;
      }
      promptSocket = socket;
      sendPromptResponse = () => {
        promptSocketClosedBeforeResponse = socket.destroyed;
        socket.end(`${JSON.stringify({ id: request.id, result: { type: "agent_prompted" } })}\n`);
      };
      reportPromptRequest?.();
    });
    socket.on("close", () => {
      sockets.delete(socket);
      if (socket === promptSocket) {
        reportPromptSocketClosed?.();
      }
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  const clock = new FakeClock();
  const daemon = new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: socketAddress.socketUrl,
    callDeadlineMs: 2_000,
    maxReplyFrameBytes: 65_536,
    clock: clock.clock,
  });
  daemon.setFeedGeneration(DAEMON_GENERATION);
  const frames: string[] = [];
  let reportFirstFrame: (() => void) | undefined;
  const firstFrameReceived = new Promise<void>((resolve) => {
    reportFirstFrame = resolve;
  });
  const link = { send: (text: string) => {
    frames.push(text);
    if (frames.length === 1) {
      reportFirstFrame?.();
    }
  } };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: daemon,
    maxBudgetMilliseconds: 2_000,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    clock: clock.clock,
    timer: clock.timer,
  });
  try {
    executor.receive({
      ...actionRequest(
        "agent.prompt",
        { paneId: "pane-a", text: "/model" },
        "late-real-client",
        actionBudgetMs,
      ),
      lateReplyGraceMs,
    }, link);
    await promptRequestReceived;
    if (runDeadlineTimerBeforeResponse) {
      clock.advance(actionBudgetMs);
      clock.runDueTimers();
      clock.advance(responseAtMs - actionBudgetMs);
    } else {
      clock.advance(responseAtMs);
    }
    assert.ok(sendPromptResponse !== undefined);
    sendPromptResponse();
    await Promise.all([firstFrameReceived, promptSocketClosed]);
    await flushActionWork();
    if (!runDeadlineTimerBeforeResponse) {
      clock.runDueTimers();
      await flushActionWork();
    }
    const promptReplies = frames.map((frame) => JSON.parse(frame) as ConnectorActionReplyFrame);
    assert.equal(promptSocketClosedBeforeResponse, false);
    assert.deepEqual(promptReplies.map((reply) => reply.outcome), expectedOutcomes);
  } finally {
    executor.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

void test("read seat: actual client keeps listening for a prompt reply inside the late grace", async () => {
  await latePromptSocketControl(300, ["unknown", "ok"]);
});

void test("read seat: actual client refuses a prompt reply after the late grace", async () => {
  await latePromptSocketControl(500, ["unknown"]);
});

void test("read seat defect: agent start input failure remains unknown after send", async () => {
  await socketControl("agent.start", "agent_start_input_failed");
});
