import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer, type WebSocket } from "ws";
import test from "node:test";
import { HerdrDaemonClient, type DaemonSocket } from "@cairn/herdr-client";
import {
  FleetConnector,
  type FleetConnectorOptions,
} from "../src/index.ts";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseConnectorFrame,
  serializeFrame,
  type ConnectorActionRequestFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSockets, type FakeSocket, type FakeSocketWorld } from "./support/fake-socket.mts";
import { settle, waitUntil } from "./support/settle.mts";
import { readGeminiGatewayLane, readLaneTickets, StartAttempts, startAttemptsPath } from "../src/actions/start-attempts.ts";
import { ActionExecutor } from "../src/actions/executor.ts";
import { geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import { recordGeminiRoute } from "../src/gemini-session-sync.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const CREDENTIAL: MachineCredential = {
  nodeId: "node-fence-restart",
  secret: "fence-restart-secret",
};
const NODE_ID = CREDENTIAL.nodeId;

type WrittenDaemonRequest = Readonly<{ id: string; method: string }>;

type DaemonReplyControl = {
  paused: boolean;
  heldReplies: Array<() => void>;
  terminalId?: string;
  onStartWrite?: () => void;
};

class RecordingDaemonSocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly replyControl: DaemonReplyControl;
  public readonly written: WrittenDaemonRequest[] = [];
  public destroyed = false;

  public constructor(replyControl: DaemonReplyControl) {
    this.replyControl = replyControl;
  }

  public connect(): this {
    this.emitter.emit("connect");
    return this;
  }

  public setEncoding(encoding: BufferEncoding): this {
    void encoding;
    return this;
  }

  public write(text: string): boolean {
    const frame = JSON.parse(text) as Readonly<{ id: string; method: string }>;
    this.written.push({ id: frame.id, method: frame.method });
    const result = frame.method === "ping"
      ? { type: "pong", version: "test", protocol: 20, capabilities: {} }
      : frame.method === "workspace.create"
        ? { type: "workspace_created", workspace: { workspace_id: "work" }, root_pane: { pane_id: "pane", terminal_id: "terminal" } }
        : frame.method === "agent.start"
          ? { type: "agent_started", agent: { pane_id: "pane", terminal_id: "terminal" } }
          : frame.method === "pane.get"
            ? { type: "pane_info", pane: { terminal_id: this.replyControl.terminalId ?? "terminal" } }
            : { type: "ok" };
    const deliverReply = (): void => {
      this.emitter.emit("data", `${JSON.stringify({ id: frame.id, result })}\n`);
    };
    const onStartWrite = frame.method === "agent.start" ? this.replyControl.onStartWrite : undefined;
    if (onStartWrite !== undefined || (this.replyControl.paused && frame.method !== "ping")) {
      this.replyControl.heldReplies.push(deliverReply);
      onStartWrite?.();
    } else {
      queueMicrotask(deliverReply);
    }
    return true;
  }

  public on(eventName: "data", listener: (chunk: string) => void): this {
    this.emitter.on(eventName, listener);
    return this;
  }

  public once(eventName: string, listener: (...argumentsList: never[]) => void): this {
    this.emitter.once(eventName, listener as (...argumentsList: unknown[]) => void);
    return this;
  }

  public destroy(): this {
    this.destroyed = true;
    return this;
  }
}

type ConnectorWorld = Readonly<{
  connector: FleetConnector;
  sockets: FakeSocketWorld;
  diagnostics: string[];
}>;

async function withConnector(
  run: (world: ConnectorWorld) => Promise<void>,
  overrides: Partial<FleetConnectorOptions> = {},
): Promise<void> {
  const sockets = fakeSockets();
  const observations = fakeObservations();
  const diagnostics: string[] = [];
  const connector = new FleetConnector({
    ...connectorOptions(),
    onDiagnostic: (message) => diagnostics.push(message),
    socketFactory: sockets.factory,
    observationFactory: observations.factory,
    ...overrides,
  });
  connector.start();
  sockets.control().open();
  try {
    await run({ connector, sockets, diagnostics });
  } finally {
    await connector.stop();
  }
}

function connectorOptions(): FleetConnectorOptions {
  return {
    uplinkUrl: "memory://connector",
    credential: CREDENTIAL,
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 256,
      maxPendingBytes: 1_048_576,
      reobserveBudget: 32,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 5_000,
    },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 1_000,
    reconnectMaxDelayMs: 1_000,
    closeGraceMs: 25,
  };
}

function hello(socket: FakeSocket, incarnation: string, fence: number): void {
  socket.receive(serializeFrame({
    type: "connector.hello.ack",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    nodeId: NODE_ID,
    incarnation,
    fence,
  }));
}

function raise(socket: FakeSocket, fence: number): void {
  socket.receive(serializeFrame({ type: "connector.fence", nodeId: NODE_ID, fence }));
}

function sendAction(socket: FakeSocket, requestId: string): void {
  const frame: ConnectorActionRequestFrame = {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: 5_000,
    fence: 8,
    daemonGeneration: 7,
    action: "pane.input",
    payload: { paneId: "pane-a", text: requestId },
  };
  socket.receive(serializeFrame(frame));
}

function fenceAcknowledgements(socket: FakeSocket): number[] {
  return socket.sent
    .map((text) => parseConnectorFrame(text))
    .filter((frame) => frame.type === "connector.fence.ack")
    .map((frame) => frame.fence);
}

function actionWrites(sockets: readonly RecordingDaemonSocket[]): WrittenDaemonRequest[] {
  return sockets
    .flatMap((socket) => socket.written)
    .filter((written) => written.method === "pane.send_text");
}

void test("F1: a written old-incarnation action blocks the replacement fence until its reply settles", async () => {
  const replyControl: DaemonReplyControl = { paused: false, heldReplies: [] };
  const daemonSockets: RecordingDaemonSocket[] = [];
  const daemonClient = new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: "unix:///fence-restart-daemon",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 65_536,
    socketFactory: () => {
      const socket = new RecordingDaemonSocket(replyControl);
      daemonSockets.push(socket);
      queueMicrotask(() => socket.connect());
      return socket;
    },
  });
  daemonClient.setFeedGeneration(7);

  await withConnector(async (world) => {
    const first = world.sockets.control();
    world.connector.daemonGenerationChanged(7);
    hello(first, "sidecar-a", 8);
    raise(first, 8);

    sendAction(first, "warm");
    await settle(12);
    assert.equal(actionWrites(daemonSockets).length, 1);

    replyControl.paused = true;
    sendAction(first, "held");
    await settle(12);
    assert.equal(replyControl.heldReplies.length, 1);

    first.remoteClose("sidecar restarted");
    assert.equal(
      await waitUntil(() => world.sockets.sockets.length === 2, 1_000),
      true,
    );
    const second = world.sockets.latest();
    second.open();
    hello(second, "sidecar-b", 0);
    raise(second, 1);
    await settle(12);

    const evidence = {
      acksBeforeDaemonReply: fenceAcknowledgements(second),
      heldDaemonReplies: replyControl.heldReplies.length,
      oldActionWrites: actionWrites(daemonSockets).length,
    };
    console.log(JSON.stringify(evidence));
    assert.deepEqual(evidence.acksBeforeDaemonReply, []);

    replyControl.paused = false;
    for (const deliverReply of replyControl.heldReplies.splice(0)) {
      deliverReply();
    }
    await settle(12);
    assert.deepEqual(fenceAcknowledgements(second), [1]);
  }, { daemonClient, reconnectInitialDelayMs: 1, reconnectMaxDelayMs: 1 });
});

void test("F2: a retired hello cannot consume the successor hello slot", async () => {
  await withConnector(async (world) => {
    const first = world.sockets.control();
    world.connector.daemonGenerationChanged(7);
    hello(first, "sidecar-a", 8);
    raise(first, 8);
    first.remoteClose("sidecar restarted");
    assert.equal(
      await waitUntil(() => world.sockets.sockets.length === 2, 1_000),
      true,
    );

    const second = world.sockets.latest();
    second.open();
    hello(first, "sidecar-a", 8);
    hello(second, "sidecar-b", 0);
    raise(second, 1);
    await settle(12);

    const evidence = {
      highestAfterRetiredHello: world.connector.executionFence.highestAcknowledgedFence,
      acks: fenceAcknowledgements(second),
    };
    console.log(JSON.stringify(evidence));
    assert.equal(evidence.highestAfterRetiredHello, 1);
    assert.deepEqual(evidence.acks, [1]);
  }, { reconnectInitialDelayMs: 1, reconnectMaxDelayMs: 1 });
});

void test("F2: a retired fence cannot raise the successor namespace", async () => {
  await withConnector(async (world) => {
    const first = world.sockets.control();
    world.connector.daemonGenerationChanged(7);
    hello(first, "sidecar-a", 8);
    raise(first, 8);
    first.remoteClose("sidecar restarted");
    assert.equal(
      await waitUntil(() => world.sockets.sockets.length === 2, 1_000),
      true,
    );

    const second = world.sockets.latest();
    second.open();
    hello(second, "sidecar-b", 0);
    raise(second, 1);
    await settle(12);
    hello(first, "sidecar-a", 8);
    raise(first, 9);
    await settle(12);

    const evidence = {
      highestAfterRetiredFence: world.connector.executionFence.highestAcknowledgedFence,
      acks: fenceAcknowledgements(second),
    };
    console.log(JSON.stringify(evidence));
    assert.equal(evidence.highestAfterRetiredFence, 1);
    assert.deepEqual(evidence.acks, [1]);
  }, { reconnectInitialDelayMs: 1, reconnectMaxDelayMs: 1 });
});

void test("a real connector fences replay and recovers a discarded start receipt across restart", { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-attempt-"));
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const daemons: RecordingDaemonSocket[] = [];
  const startWrite = Promise.withResolvers<void>();
  const replyControl: DaemonReplyControl = { paused: false, heldReplies: [] };
  context.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const { port } = address;
  const attemptId = "a0000000-0000-4000-8000-000000000000";
  const workspace: Pick<Extract<ConnectorActionRequestFrame, { action: "workspace.create" }>, "action" | "payload"> = { action: "workspace.create", payload: { workingDirectory: root, label: "managed", attemptId, profile: null } } as const;
  const start: Pick<Extract<ConnectorActionRequestFrame, { action: "agent.start" }>, "action" | "payload"> = { action: "agent.start", payload: { paneId: "pane", attempt: { id: attemptId, terminalId: "terminal" }, name: "lane", kind: "claude", args: [] } } as const;
  const reconcile: Pick<Extract<ConnectorActionRequestFrame, { action: "agent.start.attempt" }>, "action" | "payload"> = { action: "agent.start.attempt", payload: { attemptId, revoke: true } };
  const pane = { workspaceId: "work", paneId: "pane", terminalId: "terminal" };
  async function connect() {
    const daemonClient = new HerdrDaemonClient({
      nodeId: NODE_ID, stateFeedUrl: "unix:///attempt-test", callDeadlineMs: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
      maxReplyFrameBytes: 65_536, socketFactory: () => {
        const daemon = new RecordingDaemonSocket(replyControl);
        daemons.push(daemon);
        queueMicrotask(() => daemon.connect());
        return daemon;
      },
    });
    daemonClient.setFeedGeneration(7);
    const connector = new FleetConnector({
      ...connectorOptions(), uplinkUrl: `ws://127.0.0.1:${port}/connector`,
      daemonClient, startAttemptStateRoot: root, probeAgentCliPresence: () => Promise.resolve("present"),
    });
    context.after(() => connector.stop());
    const connection = once(server, "connection");
    connector.daemonGenerationChanged(7);
    connector.start();
    const [socket] = await connection as [WebSocket];
    const helloFrame = parseConnectorFrame(String((await once(socket, "message"))[0]));
    assert.ok(helloFrame.type === "connector.hello" && helloFrame.managedStartAttempts);
    assert.equal(helloFrame.capabilities?.includes("agent.start.attempt"), false);
    socket.send(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE_ID, fence: 8 }));
    socket.send(serializeFrame({ type: "connector.fence", nodeId: NODE_ID, fence: 8 }));
    let ready = false;
    while (!ready) ready = parseConnectorFrame(String((await once(socket, "message"))[0])).type === "connector.fence.ack";
    return { connector, async send(requestId: string, action: typeof workspace | typeof start | typeof reconcile) {
      socket.send(serializeFrame({ type: "connector.action.request", nodeId: NODE_ID, requestId, fence: 8,
        daemonGeneration: 7, budgetMs: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS, ...action }));
      for (;;) {
        const frame = parseConnectorFrame(String((await once(socket, "message"))[0]));
        if (frame.type === "connector.action.reply" && frame.requestId === requestId) return frame;
      }
    } };
  }
  const first = await connect();
  await first.send("discarded-create", workspace);
  const status = await first.send("recover-discarded-create", { ...reconcile, payload: { attemptId, revoke: false } });
  assert.ok(status.outcome === "ok" && status.action === "agent.start.attempt");
  assert.deepEqual(status.result, { kind: "bound", pane, start: "available" });
  assert.equal((await first.send("duplicate-create", workspace)).outcome, "refused");
  replyControl.terminalId = "replacement";
  const wrongTerminal = await first.send("wrong-terminal", start);
  assert.ok(wrongTerminal.outcome === "refused" && wrongTerminal.reason.code === "not-authorized");
  replyControl.terminalId = "terminal";
  replyControl.onStartWrite = startWrite.resolve;
  const started = first.send("first-start", start);
  await startWrite.promise;
  const recovered = await first.send("recover-bound", reconcile);
  assert.ok(recovered.outcome === "ok" && recovered.action === "agent.start.attempt");
  const consumed = { kind: "bound", pane, start: "consumed",
    receipt: { result: { agentId: pane.terminalId, paneId: pane.paneId, sessionId: null } } };
  assert.deepEqual(recovered.result, consumed);
  delete replyControl.onStartWrite;
  replyControl.heldReplies.shift()!();
  assert.equal((await started).outcome, "ok");
  const duplicate = await first.send("duplicate-start", start);
  assert.ok(duplicate.outcome === "refused" && duplicate.reason.code === "not-authorized");
  await first.connector.stop();
  const second = await connect();
  assert.equal((await second.send("restart-replay", workspace)).outcome, "refused");
  const afterRestart = await second.send("restart-evidence", reconcile);
  assert.ok(afterRestart.outcome === "ok" && afterRestart.action === "agent.start.attempt");
  assert.deepEqual(afterRestart.result, consumed);
  const mutations = daemons.flatMap(({ written }) => written.map(({ method }) => method))
    .filter((method) => method === "workspace.create" || method === "agent.start");
  assert.deepEqual(mutations, ["workspace.create", "agent.start"]);
  await second.connector.stop();
});

void test("a full connector attempt store retains revoked and unconfirmed records", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-attempt-limit-"));
  const attempts = new StartAttempts(root, NODE_ID, 2);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  assert.deepEqual(attempts.read("revoked", true, 7), { kind: "revoked" });
  assert.equal(attempts.consumeCreate("revoked", 7), false);
  assert.equal(attempts.consumeCreate("unconfirmed", 7), true);
  assert.throws(() => attempts.consumeCreate("new", 7), /store is full/u);
  assert.throws(() => attempts.read("missing", true, 7), /store is full/u);
  assert.deepEqual(attempts.read("missing", false, 7), { kind: "missing" });
  assert.deepEqual(attempts.read("unconfirmed", true, 7), { kind: "create-unconfirmed" });
});

void test("an acknowledged start stays unresolved until an exact ready observation", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-launch-evidence-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(attempts.inventoryReason(), "coverage-unproven");
  assert.equal(attempts.journalLaunch("request", 7, "pane", "lane"), "ok");
  assert.equal(attempts.inventoryReason(), "start-in-flight");
  attempts.endLaunchWrite("request", true, "terminal");
  attempts.observeLaunches(7, []);
  assert.equal(attempts.inventoryReason(), "start-unconfirmed");
  const ready = { pane_id: "pane", name: "lane", terminal_id: "terminal", workspace_id: "workspace",
    agent_status: "idle" as const, interactive_ready: true };
  attempts.observeLaunches(8, [ready]);
  attempts.observeLaunches(7, [{ ...ready, terminal_id: "other" }, { ...ready, interactive_ready: false }]);
  assert.equal(attempts.inventoryReason(), "start-unconfirmed");
  attempts.observeLaunches(7, [ready]);
  assert.equal(attempts.inventoryReason(), "coverage-unproven");
  assert.ok(attempts.holdSource("operation"));
  assert.equal(attempts.journalLaunch("held", 7, "pane", "lane"), "source-held");
});

void test("a consumed launch settles once and keeps its proof across connector restart", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-launch-evidence-"));
  const attempts = new StartAttempts(root, NODE_ID);
  const stores = [attempts];
  // After hooks run in registration order, and Windows cannot remove an open SQLite file.
  context.after(async () => { for (const open of stores) open.close(); await rm(root, { recursive: true, force: true }); });
  const pane = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace" };
  for (const attempt of ["ready", "fenced", "no-write", "legacy"] as const) {
    assert.ok(attempts.consumeCreate(attempt, 7));
    attempts.bind(attempt, 7, pane);
    const marker = { link: "/marker/link", script: "/marker/script", argvDigest: "digest" };
    const receipt = { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null },
      launch: { ...marker, notBeforeMs: 1, leg: "leg" } };
    const consume = () => attempts.consumeStart(attempt, 7, pane.paneId, pane.terminalId, receipt);
    assert.equal(attempts.journalLaunch(attempt, 7, "pane", "lane", consume, attempt === "legacy" ? undefined : attempt), "ok");
    assert.equal(attempts.inventoryReason(), "start-in-flight");
    if (attempt !== "no-write") attempts.acknowledgeLaunch(attempt);
    if (attempt !== "no-write") attempts.endLaunchWrite(attempt, true);
    assert.equal(attempts.canRetireLauncher(attempt), false);
    assert.equal(attempts.launchSettlement(attempt), undefined);
    if (attempt === "legacy" || attempt === "fenced") {
      assert.equal(attempts.settleFencedLaunch(attempt, "different", marker), false);
      assert.equal(attempts.settleFencedLaunch(attempt, attempt, { ...marker, link: "/other/link" }), false);
      assert.equal(attempts.settleFencedLaunch(attempt, attempt, marker), attempt === "fenced");
    }
    if (attempt === "legacy") continue;
    if (attempt === "ready") assert.equal(attempts.settleLaunch(attempt, "ready"), true);
    if (attempt === "no-write") attempts.endLaunchWrite(attempt, false);
    assert.equal(attempts.settleLaunch(attempt, "fenced"), false);
    assert.equal(attempts.canRetireLauncher(attempt), true);
  }
  assert.equal(attempts.inventoryReason(), "start-unconfirmed");
  assert.ok(attempts.holdSource("operation"));
  assert.equal(attempts.journalLaunch("held", 7, "pane", "lane"), "source-held");
  attempts.close();
  const reopened = new StartAttempts(root, NODE_ID);
  stores.push(reopened);
  assert.deepEqual(reopened.launchSettlement("fenced"), { kind: "fenced", attemptId: "fenced" });
  assert.deepEqual(reopened.launchSettlement("no-write"), { kind: "no-write", attemptId: "no-write" });
  assert.equal(reopened.launchSettlement("legacy"), undefined);
  assert.equal(reopened.inventoryReason(), "coverage-unproven");
  assert.equal(reopened.sourceHold(), "operation");
});

function journalAttempt(attempts: StartAttempts, id: string, cairnAgentId: string): void {
  const pane = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace" };
  assert.equal(attempts.consumeCreate(id, 7), true);
  attempts.bind(id, 7, pane);
  const receipt = { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, cairnAgentId };
  const consume = () => attempts.consumeStart(id, 7, pane.paneId, pane.terminalId, receipt);
  assert.equal(attempts.journalLaunch(id, 7, pane.paneId, "lane", consume, id), "ok");
  attempts.endLaunchWrite(id, true);
}

void test("the first store call sweeps prior-instance launches with and without attempts", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-launch-sweep-"));
  const previous = new StartAttempts(root, NODE_ID);
  const handles: (StartAttempts | DatabaseSync)[] = [previous];
  context.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(previous.journalLaunch("no-attempt", 7, "pane", "lane"), "ok");
  previous.endLaunchWrite("no-attempt", true);
  journalAttempt(previous, "attempt-backed", "cairn-agent");
  previous.close();

  const database = new DatabaseSync(startAttemptsPath(root, NODE_ID), { readOnly: true });
  handles.push(database);
  const rows = database.prepare("SELECT id, terminal FROM unresolved_launches ORDER BY id");
  const priorRows = [["attempt-backed", null], ["no-attempt", null]];
  const readRows = () => rows.all().map(row => [row.id, row.terminal]);
  assert.deepEqual(readRows(), priorRows);
  const restarted = new StartAttempts(root, NODE_ID);
  handles.push(restarted);
  assert.deepEqual(readRows(), priorRows);
  restarted.sourceHold();
  assert.deepEqual(readRows(), []);
  assert.equal(restarted.inventoryReason(), "coverage-unproven");
});

void test("a launch journaled after first open stays unconfirmed until normal settlement", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-current-launch-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });

  assert.equal(attempts.journalLaunch("current", 7, "pane", "lane"), "ok");
  attempts.endLaunchWrite("current", true);
  assert.equal(attempts.sourceHold(), null);
  assert.equal(attempts.inventoryReason(), "start-unconfirmed");
  assert.equal(attempts.settleLaunch("current", "ready"), true);
  assert.equal(attempts.inventoryReason(), "coverage-unproven");
});

void test("sweeping a prior launch preserves its settlement, consumed receipt and ticket precedence", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-launch-sweep-receipts-"));
  const previous = new StartAttempts(root, NODE_ID);
  const handles: (StartAttempts | DatabaseSync)[] = [previous];
  context.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });

  const agentId = "cairn-agent";
  journalAttempt(previous, "older", agentId);
  previous.recordTicket("older", "CAI-6038");
  assert.equal(previous.settleLaunch("older", "ready"), true);
  const database = new DatabaseSync(startAttemptsPath(root, NODE_ID), { readOnly: true });
  handles.push(database);
  assert.equal(readLaneTickets(database, [agentId]).get(agentId), "CAI-6038");

  journalAttempt(previous, "newer", agentId);
  const consumed = previous.read("newer", false, 7);
  assert.equal(consumed.kind, "bound");
  assert.equal(consumed.start, "consumed");
  assert.ok(consumed.receipt);
  assert.equal(readLaneTickets(database, [agentId]).has(agentId), false);
  previous.close();

  const restarted = new StartAttempts(root, NODE_ID);
  handles.push(restarted);
  assert.equal(restarted.launchSettlement("newer"), undefined);
  const settlement = database.prepare("SELECT outcome FROM launch_settlements WHERE attempt = ?").get("newer");
  assert.equal(settlement?.outcome, null);
  assert.deepEqual(restarted.read("newer", false, 7), consumed);
  assert.equal(readLaneTickets(database, [agentId]).has(agentId), false);
});

void test("a failed prior-instance sweep leaves rows intact and retries on the same store", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-launch-sweep-retry-"));
  const previous = new StartAttempts(root, NODE_ID);
  const handles: (StartAttempts | DatabaseSync)[] = [previous];
  context.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(previous.journalLaunch("no-attempt", 7, "pane", "lane"), "ok");
  previous.endLaunchWrite("no-attempt", true);
  journalAttempt(previous, "attempt-backed", "cairn-agent");
  previous.close();

  const database = new DatabaseSync(startAttemptsPath(root, NODE_ID));
  handles.push(database);
  database.exec(`
    CREATE TRIGGER abort_sweep BEFORE DELETE ON unresolved_launches
    WHEN OLD.id = 'no-attempt'
    BEGIN SELECT RAISE(ABORT, 'forced sweep failure'); END;
  `);
  const rows = database.prepare("SELECT id FROM unresolved_launches ORDER BY id");
  const reopened = new StartAttempts(root, NODE_ID);
  handles.push(reopened);
  assert.throws(() => reopened.inventoryReason(), /forced sweep failure/);
  assert.deepEqual(rows.all().map(row => row.id), ["attempt-backed", "no-attempt"]);
  database.exec("DROP TRIGGER abort_sweep");
  assert.equal(reopened.inventoryReason(), "coverage-unproven");
  assert.deepEqual(rows.all(), []);
});

void test("a ready proof binds to the attempt's marker and survives reopen, while a proofless ready stays unreported", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-ready-proof-"));
  const attempts = new StartAttempts(root, NODE_ID);
  const stores = [attempts];
  context.after(async () => { for (const open of stores) open.close(); await rm(root, { recursive: true, force: true }); });
  const pane = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace" };
  const marker = { link: "/marker/link", script: "/marker/script", argvDigest: "digest" };
  for (const attempt of ["proven", "pinned"]) {
    assert.ok(attempts.consumeCreate(attempt, 7));
    attempts.bind(attempt, 7, pane);
    const receipt = { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: { ...marker, notBeforeMs: 1, leg: "leg" } };
    attempts.journalLaunch(attempt, 7, "pane", "lane", () => attempts.consumeStart(attempt, 7, pane.paneId, pane.terminalId, receipt), attempt);
    attempts.endLaunchWrite(attempt, true);
  }
  const proof = { pid: 42, startedAtMs: 3_000, sequence: 9, argvDigest: "digest" };
  assert.equal(attempts.settleReadyLaunch("proven", { ...marker, link: "/other/link" }, proof), undefined);
  assert.deepEqual(attempts.settleReadyLaunch("proven", marker, proof), proof);
  assert.deepEqual(attempts.settleReadyLaunch("proven", marker, { ...proof, sequence: 12 }), proof);
  assert.equal(attempts.settleReadyLaunch("proven", marker, { ...proof, pid: 43 }), undefined);
  assert.equal(attempts.settleLaunch("pinned", "ready"), true);
  assert.equal(attempts.settleReadyLaunch("pinned", marker, proof), undefined);
  attempts.close();
  const reopened = new StartAttempts(root, NODE_ID);
  stores.push(reopened);
  assert.deepEqual(reopened.readyProof("proven"), proof);
  assert.equal(reopened.readyProof("pinned"), undefined);
  assert.equal(reopened.canRetireLauncher("proven"), true);
});

void test("a managed attempt keeps its first sample in the accepting generation", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-first-foreground-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const pane = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace" };
  const processIdentity = { pid: 42, startedAtMs: 3_000 };
  const launch = { link: "private-link", script: "private-script", argvDigest: "digest", notBeforeMs: 3_000, leg: "current-leg" };
  const receipt = { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch };
  for (const [id, first, verified] of [
    ["matching", processIdentity, true], ["unreadable", undefined, false],
    ["replacement", { pid: 44, startedAtMs: 3_000 }, false], ["before-write", { pid: 42, startedAtMs: 2_000 }, true],
  ] as const) {
    assert.equal(attempts.consumeCreate(id, 7), true);
    attempts.bind(id, 7, pane);
    assert.equal(attempts.consumeStart(id, 7, pane.paneId, pane.terminalId, receipt), true);
    attempts.sampleStart(id, 7, pane.paneId, first, verified);
    attempts.sampleStart(id, 7, pane.paneId, processIdentity, true);
    assert.deepEqual(attempts.verifiedSample(id, 7, "current-leg")?.process, id === "matching" ? processIdentity : undefined);
    assert.equal(attempts.verifiedSample(id, 8, "current-leg"), undefined);
    assert.equal(attempts.verifiedSample(id, 7, "new-leg"), undefined);
    const publicReceipt = JSON.stringify(attempts.read(id, false, 7));
    assert.equal(publicReceipt.includes(launch.link) || publicReceipt.includes(launch.leg), false);
  }
});

void test("launch candidates require the exact target, generation and leg", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-proof-candidates-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const pane = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace" };
  const process = { pid: 42, startedAtMs: 3_000 };
  const argv = ["/marker/link"];
  const launch = { link: argv[0]!, script: "/marker/script", argvDigest: createHash("sha256").update(JSON.stringify(argv)).digest("hex"), notBeforeMs: 3_000, leg: "leg",
    runtime: { workspaceId: pane.workspaceId, shell: process, kind: "claude" as const } };
  assert.equal(attempts.launchCandidates(pane, 7, "leg"), undefined);
  const record = (id: string, identity = process, marker = launch, target = pane, generation = 7) => {
    assert.equal(attempts.consumeCreate(id, generation), true);
    attempts.bind(id, generation, target);
    assert.equal(attempts.consumeStart(id, generation, target.paneId, target.terminalId,
      { result: { paneId: target.paneId, agentId: target.terminalId, sessionId: null }, launch: marker }), true);
    attempts.sampleStart(id, generation, target.paneId, identity, true);
  };
  record("exact");
  for (const field of ["workspaceId", "paneId", "terminalId"] as const)
    assert.deepEqual(attempts.launchCandidates({ ...pane, [field]: "other" }, 7, "leg"), [], field);
  assert.deepEqual([attempts.launchCandidates(pane, 8, "leg"), attempts.launchCandidates(pane, 7, "old-leg")], [[], []]);
  const database = attempts["open"]();
  database.exec("BEGIN IMMEDIATE");
  for (let index = 0; index < 1025; index += 1) {
    if (index % 2 === 0) record(`older-${index}`, process, launch, pane, 6);
    else record(`other-pane-${index}`, process, launch, { ...pane, paneId: "other" });
  }
  database.exec("COMMIT");
  assert.deepEqual(attempts.launchCandidates(pane, 7, "leg"), [{ id: "exact", marker: launch, process }]);
  let reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
  const link = { send(text: string) { reply.resolve(parseConnectorFrame(text)); } };
  let connection = { link, generation: 7 };
  let current = process;
  let duringBirth = () => {};
  let negotiated = false;
  let foregroundKind: "claude" | "codex" = "claude";
  let paneWorkspace: string | undefined = pane.workspaceId;
  const info = () => ({ foreground_process_group_id: current.pid, foreground_processes: [{ pid: current.pid, argv }] });
  const executor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 1, platform: "darwin", startAttempts: attempts, clock: () => 0,
    isAdmittedLink: () => true, supportsStartLaunchProof: () => negotiated,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    isCurrentLink: candidate => candidate === connection.link, currentLaunchConnection: () => connection,
    client: { request(_node, method, _params, _type, options) {
      assert.equal(options?.expectedGeneration, 7);
      if (method === "agent.list") return Promise.resolve({ agents: [{ pane_id: pane.paneId, terminal_id: pane.terminalId,
        workspace_id: pane.workspaceId, agent: foregroundKind, agent_status: "idle", state_change_seq: 9 }] });
      return Promise.resolve(method === "pane.get" ? { pane: { workspace_id: paneWorkspace, terminal_id: pane.terminalId } } : { process_info: info() });
    } },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info()), readStartedAtMs: pid => {
      duringBirth();
      return Promise.resolve((pid === current.pid ? current : process).startedAtMs);
    } }),
  });
  executor["managedLaunchLegs"].set(link, "leg");
  assert.deepEqual(await executor.readLaunchProof(pane), { ...pane, attemptId: "exact" });
  const remoteId = "a0000000-0000-4000-8000-000000000000";
  const readRemote = async (requestId: string, revoke: boolean, budgetMs = 2_000, kind: "claude" | "codex" = "claude") => {
    foregroundKind = kind;
    reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
    executor.receive({ type: "connector.action.request", requestId, action: "agent.start.attempt", nodeId: NODE_ID,
      daemonGeneration: 7, fence: 1, budgetMs, payload: { attemptId: remoteId, revoke } }, link);
    const frame = await reply.promise;
    assert.ok(frame.type === "connector.action.reply" && frame.action === "agent.start.attempt" && frame.outcome === "ok" && frame.result.kind === "bound");
    assert.deepEqual(frame.result.foreground, { kind: foregroundKind, name: null, sequence: 9 });
    return frame.result.launchProof;
  };
  current = { ...process, startedAtMs: process.startedAtMs + 1 };
  assert.equal(await executor.readLaunchProof(pane), undefined);
  current = process;
  duringBirth = () => { connection = { link: { send() {} }, generation: 7 }; };
  assert.equal(await executor.readLaunchProof(pane), undefined, "link replaced during birth read");
  connection = { link, generation: 7 };
  current = { ...current, pid: process.pid + 1 };
  record("replacement", current);
  duringBirth = () => {};
  assert.deepEqual(await executor.readLaunchProof(pane), { ...pane, attemptId: "replacement" });
  duringBirth = () => record("ambiguous", current);
  assert.equal(await executor.readLaunchProof(pane), undefined);
  duringBirth = () => {};
  current = { ...current, pid: current.pid + 1 };
  record(remoteId, current);
  assert.equal(await readRemote("legacy", false), undefined);
  negotiated = true;
  assert.deepEqual(await readRemote("negotiated", false),
    { ...pane, attemptId: remoteId, format: 1, kind: "claude", name: null, sequence: 9 });
  assert.equal(await readRemote("wrong-runtime", false, 2_000, "codex"), undefined);
  assert.equal(await readRemote("short-budget", false, 49), undefined);
  paneWorkspace = undefined;
  assert.equal(await readRemote("missing-workspace", false), undefined);
  paneWorkspace = pane.workspaceId;
  assert.equal(await readRemote("revoke", true), undefined);
  record("malformed", current, { ...launch, argvDigest: "malformed" });
  assert.equal(await readRemote("malformed-journal", false), undefined);
});

void test("the connector records a moved pane's conversation on its lane, and refuses one begun on the own sign-in", {
  skip: process.platform === "win32",
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-gemini-route-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const attempts = new StartAttempts(root, NODE_ID);
  const argv = [join(root, "agy")];
  const started = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
  const cleared = "7d3f1a20-0c9e-4b7a-9d51-3f2a8c6e1b04";
  const ownLogin = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
  const start = (id: string, pane: typeof started, sessionId: string | null, launch: object) => {
    attempts.consumeCreate(id, 7);
    attempts.bind(id, 7, pane);
    assert.equal(attempts.consumeStart(id, 7, pane.paneId, pane.terminalId,
      { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId }, launch, daemonIdentity: "daemon" } as unknown as
        Parameters<StartAttempts["consumeStart"]>[4]), true);
  };
  start("own", { workspaceId: "w9", paneId: "w9:p9", terminalId: "term-9" }, ownLogin, {});
  start("gateway", started, null, { link: argv[0]!, script: join(root, "launch"), leg: "leg", notBeforeMs: 0,
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470"),
    argvDigest: createHash("sha256").update(JSON.stringify(argv)).digest("hex") });
  const connector = new FleetConnector({ ...connectorOptions(), startAttemptStateRoot: root,
    daemonClient: { readSocketIdentity: () => "daemon" } as unknown as HerdrDaemonClient });
  context.after(() => connector.stop());
  const { record } = (connector as unknown as { geminiSessions: { options: {
    record: (pane: object, conversation: string) => Promise<boolean>;
  } } }).geminiSessions.options;
  const moved = { workspaceId: "w2", paneId: "w2:p7", terminalId: "term-1", session: undefined, pid: 11, startedAtMs: 1,
    info: { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, name: "agy", argv }] } };
  assert.equal(await record(moved, cleared), true);
  assert.equal(attempts.geminiConversationRoute(cleared, "w3:p3"), "gateway");
  assert.equal(await record(moved, ownLogin), false);
  assert.equal(attempts.geminiConversationRoute(ownLogin, "w3:p3"), "own-login");

  // A conversation /clear made on the own sign-in has no start receipt, and must stay the own one.
  const ownCleared = "5a1e0c77-2b4d-4f6a-9c3e-8d5b7f0a1c92";
  const ownAgy = { ...moved, terminalId: "term-own", info: {} };
  assert.equal(await recordGeminiRoute(attempts, "daemon", ownAgy, ownCleared, () => Promise.resolve(false)), true);
  assert.equal(await record(moved, ownCleared), false);
  assert.equal(attempts.geminiConversationRoute(ownCleared, "w1:p1"), "own-login");

  const sighted = "c4b90d12-7e35-4a88-b1f6-0d2e9a47c5b3";
  attempts.recordUnclearGeminiConversation(sighted, true);
  assert.equal(await record(moved, sighted), false);
  assert.equal(attempts.rememberOwnGeminiConversation(sighted), false);
  assert.equal(attempts.geminiConversationRoute(sighted, "w1:p1"), "unrecorded");
});

void test("Gemini start attempts match saved routes across UUID case", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-gemini-route-case-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => {
    attempts.close();
    await rm(root, { recursive: true, force: true });
  });
  const conversation = "5a1e0c77-2b4d-4f6a-9c3e-8d5b7f0a1c92";
  const uppercase = conversation.toUpperCase();
  const unrouted = "c4b90d12-7e35-4a88-b1f6-0d2e9a47c5b3";
  const ownLogin = "3f1d9a52-6c0e-4b7d-9a18-2e5c4b6a7d01";
  assert.equal(attempts.rememberOwnGeminiConversation(ownLogin), true);
  const legacy = new DatabaseSync(startAttemptsPath(root, NODE_ID));
  try {
    legacy.prepare("INSERT INTO gemini_conversations VALUES (?, ?)").run(uppercase, "gateway");
    legacy.prepare("INSERT INTO gemini_unclear VALUES (?, 1)").run(unrouted.toUpperCase());
  } finally {
    legacy.close();
  }
  assert.equal(attempts.geminiLaneHolds("gateway", conversation), true);
  assert.equal(attempts.geminiConversationRoute(conversation, "w1:p1"), "gateway");
  assert.equal(attempts.geminiConversationRoute(ownLogin.toUpperCase(), "w1:p1"), "own-login");
  assert.equal(attempts.recordGeminiGatewayConversation("gateway", ownLogin.toUpperCase()), false);
  assert.equal(attempts.geminiConversationRoute(unrouted, "w1:p1"), "unrecorded");
  assert.equal(attempts.recordGeminiGatewayConversation("gateway", unrouted), false);
});

void test("StartAttempts keeps a Gemini model mismatch refusal across a connector restart and never settles ready", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-gemini-mismatch-restart-"));
  const first = new StartAttempts(root, NODE_ID);
  const handles: (StartAttempts | DatabaseSync)[] = [first];
  context.after(async () => {
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });
  const pane = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
  const marker = {
    link: join(root, "agy"), script: join(root, "launch"), argvDigest: "digest-1",
    notBeforeMs: 100, leg: "leg-1", deadlineAtMs: 10_000,
    requestedModel: "gemini-3.1-flash-lite-preview", requestedEffort: "high" as const,
    runtime: { workspaceId: "w1", shell: { pid: 10, startedAtMs: 50 }, kind: "gemini" as const },
  };
  const gatewayMarker = {
    ...marker,
    childEnv: geminiChildEnvironment("http://127.0.0.1:4321"),
  };
  first.consumeCreate("attempt-settled", 1);
  first.bind("attempt-settled", 1, pane);
  assert.equal(first.journalLaunch("req-settled", 1, pane.paneId, "worker", () => first.consumeStart(
    "attempt-settled", 1, pane.paneId, pane.terminalId,
    { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: gatewayMarker },
  ), "attempt-settled"), "ok");
  assert.equal(first.settleModelMismatch("attempt-settled", gatewayMarker, {
    requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false,
  }), true);
  // While an unended refused gateway start still runs, its pane still counts as a gateway lane.
  const dbCheck = new DatabaseSync(startAttemptsPath(root, NODE_ID), { readOnly: true });
  try {
    assert.equal(readGeminiGatewayLane(dbCheck, { paneId: pane.paneId, terminalId: pane.terminalId }), true);
    assert.equal(first.markModelMismatchEnded("attempt-settled"), true);
    // Once ended, the refused gateway pane no longer counts as a gateway lane.
    assert.equal(readGeminiGatewayLane(dbCheck, { paneId: pane.paneId, terminalId: pane.terminalId }), false);
  } finally {
    dbCheck.close();
  }

  first.consumeCreate("attempt-unsettled", 1);
  first.bind("attempt-unsettled", 1, pane);
  assert.equal(first.journalLaunch("req-unsettled", 1, pane.paneId, "worker", () => first.consumeStart(
    "attempt-unsettled", 1, pane.paneId, pane.terminalId,
    { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "attempt-unsettled"), "ok");
  // Without a verified process sample, geminiRequestedLaunch returns undefined.
  assert.equal(first.geminiRequestedLaunch("attempt-unsettled", 5_000), undefined);
  first.sampleStart("attempt-unsettled", 1, pane.paneId, { pid: 20, startedAtMs: 200 }, true, 500);
  first.close();

  const restarted = new StartAttempts(root, NODE_ID);
  handles.push(restarted);
  assert.deepEqual(restarted.launchSettlement("attempt-settled"), {
    kind: "model-mismatch", attemptId: "attempt-settled",
    requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true,
  });
  assert.equal(restarted.settleReadyLaunch("attempt-settled", gatewayMarker, { pid: 20, startedAtMs: 200, sequence: 1, argvDigest: marker.argvDigest }), undefined);
  assert.partialDeepStrictEqual(restarted.geminiRequestedLaunch("attempt-unsettled", 5_000), {
    requestedModel: "gemini-3.1-flash-lite-preview", requestedEffort: "high", process: { pid: 20, startedAtMs: 200 },
  });
  // Past its own saved deadline, an open start is no longer checked.
  assert.equal(restarted.geminiRequestedLaunch("attempt-unsettled", 10_001), undefined);
});

void test("ActionExecutor checks Gemini start model once while open, never after ready, uses /exit on Windows, and refuses own sign-in without ending", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-gemini-exec-"));
  const stores: StartAttempts[] = [];
  context.after(async () => {
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  });
  const pane = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
  const mismatchScreen = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "⚠ Warning",
    '  ⎿  model gemini-3.1-flash-lite-preview is not recognized. Using "Gemini 4 Neon (High)" instead.',
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                             Gemini 4 Neon · high",
  ].join("\n");
  const markerLink = join(root, "agy");
  const marker = {
    link: markerLink, script: join(root, "launch"),
    argvDigest: createHash("sha256").update(JSON.stringify([markerLink])).digest("hex"),
    notBeforeMs: 100, leg: "leg-old", deadlineAtMs: 10_000,
    requestedModel: "gemini-3.1-flash-lite-preview",
    runtime: { workspaceId: "w1", shell: { pid: 10, startedAtMs: 50 }, kind: "gemini" as const },
  };
  const runExecutor = (options: Readonly<{
    attempts: StartAttempts;
    platform?: NodeJS.Platform;
    nowMs?: number;
    screen?: string;
    exitScreen?: string;
    pid?: number;
    alive?: () => boolean;
    onExitSend?: (method: string, params: Record<string, unknown>) => void;
  }>) => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    let reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
    const link = { send(text: string) { reply.resolve(parseConnectorFrame(text)); } };
    let typedExit = false;
    const pid = options.pid ?? 424242;
    const executor = new ActionExecutor({
      nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 4,
      platform: options.platform ?? "darwin", startAttempts: options.attempts,
      clock: () => 0, wallClock: () => new Date(options.nowMs ?? 1_000),
      isAdmittedLink: () => true, isCurrentLink: () => true,
      agentCliPresence: () => ({ gemini: "present" }),
      fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
      client: {
        request(_node, method, params) {
          sent.push({ method, params });
          options.onExitSend?.(method, params);
          if (method === "pane.get") return Promise.resolve({ pane: { workspace_id: pane.workspaceId, terminal_id: pane.terminalId } });
          if (method === "pane.process_info") {
            return Promise.resolve({
              process_info: {
                shell_pid: 10, foreground_process_group_id: pid,
                foreground_processes: options.alive?.() === false ? [] : [{ pid, name: "agy", argv: [marker.link] }],
              },
            });
          }
          if (method === "pane.send_text" && params.text === "/exit") { typedExit = true; return Promise.resolve({ type: "ok" }); }
          if (method === "pane.send_keys") return Promise.resolve({ type: "ok" });
          if (method === "pane.read") {
            const text = typedExit && options.exitScreen !== undefined ? options.exitScreen : (options.screen ?? mismatchScreen);
            return Promise.resolve({ read: { text, truncated: false } });
          }
          if (method === "agent.start") {
            return Promise.resolve({ agent: { pane_id: pane.paneId, terminal_id: pane.terminalId, session_id: null } });
          }
          return Promise.resolve({ type: "ok" });
        },
      },
      startProcessReader: new AgentProcessReader({
        readProcessInfo: () => Promise.resolve({ foreground_processes: [{ pid, name: "agy", argv: [marker.link] }] }),
        readStartedAtMs: () => Promise.resolve(options.alive?.() === false ? undefined : 200),
      }),
    });
    let requestSequence = 0;
    const sendAttempt = async (attemptId: string) => {
      reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
      requestSequence += 1;
      executor.receive({ type: "connector.action.request", requestId: `req-${attemptId}-${requestSequence}`, action: "agent.start.attempt",
        nodeId: NODE_ID, daemonGeneration: 7, fence: 1, budgetMs: 2_000, payload: { attemptId, revoke: false } }, link);
      return await reply.promise;
    };
    return { executor, sent, link, sendAttempt, nextReply: () => { reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>(); return reply.promise; } };
  };

  // 1. Saved ready + connector restart + another model on screen: no screen read, no signal, no /exit, no refusal.
  const storeReady = new StartAttempts(join(root, "ready"), NODE_ID);
  stores.push(storeReady);
  storeReady.consumeCreate("ready-1", 7);
  storeReady.bind("ready-1", 7, pane);
  assert.equal(storeReady.journalLaunch("j-ready-1", 7, pane.paneId, "worker", () => storeReady.consumeStart(
    "ready-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "ready-1"), "ok");
  assert.ok(storeReady.settleReadyLaunch("ready-1", marker, { pid: 424242, startedAtMs: 200, sequence: 1, argvDigest: marker.argvDigest }));
  const readyAfterRestart = new StartAttempts(join(root, "ready"), NODE_ID);
  stores.push(readyAfterRestart);
  const readyRun = runExecutor({ attempts: readyAfterRestart });
  const readyFrame = await readyRun.sendAttempt("ready-1");
  assert.ok(readyFrame.type === "connector.action.reply" && readyFrame.action === "agent.start.attempt" && readyFrame.outcome === "ok");
  assert.notEqual(readyFrame.result.kind === "bound" ? readyFrame.result.settlement?.kind : undefined, "model-mismatch");
  assert.equal(readyRun.sent.some((item) => item.method === "pane.read" || item.method === "pane.send_text" || item.method === "pane.send_keys"), false);

  // 2. Open start + connector restart + mismatch on screen: refused once; second read returns saved refusal without re-reading screen.
  const storeOpen = new StartAttempts(join(root, "open"), NODE_ID);
  stores.push(storeOpen);
  storeOpen.consumeCreate("open-1", 7);
  storeOpen.bind("open-1", 7, pane);
  assert.equal(storeOpen.journalLaunch("j-open-1", 7, pane.paneId, "worker", () => storeOpen.consumeStart(
    "open-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "open-1"), "ok");
  storeOpen.sampleStart("open-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  const openAfterRestart = new StartAttempts(join(root, "open"), NODE_ID);
  stores.push(openAfterRestart);
  const openRun = runExecutor({ attempts: openAfterRestart, pid: process.pid });
  (openRun.executor as unknown as { signalProcessTerm: () => "failed" }).signalProcessTerm = () => "failed";
  const firstOpen = await openRun.sendAttempt("open-1");
  assert.ok(firstOpen.type === "connector.action.reply" && firstOpen.action === "agent.start.attempt" && firstOpen.outcome === "ok");
  assert.partialDeepStrictEqual(firstOpen.result, {
    kind: "bound",
    settlement: { kind: "model-mismatch", attemptId: "open-1", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false },
  });
  const readsAfterFirst = openRun.sent.filter((item) => item.method === "pane.read").length;
  const secondOpen = await openRun.sendAttempt("open-1");
  assert.ok(secondOpen.type === "connector.action.reply" && secondOpen.action === "agent.start.attempt" && secondOpen.outcome === "ok");
  assert.deepEqual(secondOpen.result, firstOpen.result);
  assert.equal(openRun.sent.filter((item) => item.method === "pane.read").length, readsAfterFirst);

  // 2b. Open start without a verified process: no screen read, no refusal.
  const storeNoProc = new StartAttempts(join(root, "no-proc"), NODE_ID);
  stores.push(storeNoProc);
  storeNoProc.consumeCreate("noproc-1", 7);
  storeNoProc.bind("noproc-1", 7, pane);
  assert.equal(storeNoProc.journalLaunch("j-noproc-1", 7, pane.paneId, "worker", () => storeNoProc.consumeStart(
    "noproc-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "noproc-1"), "ok");
  const noProcRun = runExecutor({ attempts: storeNoProc });
  const noProcFrame = await noProcRun.sendAttempt("noproc-1");
  assert.ok(noProcFrame.type === "connector.action.reply" && noProcFrame.action === "agent.start.attempt" && noProcFrame.outcome === "ok");
  assert.equal(noProcFrame.result.kind === "bound" ? noProcFrame.result.settlement : undefined, undefined);
  assert.equal(noProcRun.sent.some((item) => item.method === "pane.read"), false);

  // 2c. Open start + connector restart + footer shows another model without a warning: start is good (no refusal).
  const footerOnlyScreen = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                             Gemini 4 Neon · high",
  ].join("\n");
  const storeFooter = new StartAttempts(join(root, "footer-ok"), NODE_ID);
  stores.push(storeFooter);
  storeFooter.consumeCreate("footer-1", 7);
  storeFooter.bind("footer-1", 7, pane);
  assert.equal(storeFooter.journalLaunch("j-footer-1", 7, pane.paneId, "worker", () => storeFooter.consumeStart(
    "footer-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "footer-1"), "ok");
  storeFooter.sampleStart("footer-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  const footerAfterRestart = new StartAttempts(join(root, "footer-ok"), NODE_ID);
  stores.push(footerAfterRestart);
  const footerRun = runExecutor({ attempts: footerAfterRestart, pid: process.pid, screen: footerOnlyScreen });
  const footerFrame = await footerRun.sendAttempt("footer-1");
  assert.ok(footerFrame.type === "connector.action.reply" && footerFrame.action === "agent.start.attempt" && footerFrame.outcome === "ok");
  assert.equal(footerFrame.result.kind === "bound" ? footerFrame.result.settlement : undefined, undefined);

  // 3. Store refuses settleModelMismatch: no refusal and nothing ended.
  const storeRefuse = new StartAttempts(join(root, "refuse"), NODE_ID);
  stores.push(storeRefuse);
  storeRefuse.consumeCreate("refuse-1", 7);
  storeRefuse.bind("refuse-1", 7, pane);
  assert.equal(storeRefuse.journalLaunch("j-refuse-1", 7, pane.paneId, "worker", () => storeRefuse.consumeStart(
    "refuse-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "refuse-1"), "ok");
  storeRefuse.sampleStart("refuse-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  const refuseAfterRestart = new StartAttempts(join(root, "refuse"), NODE_ID);
  stores.push(refuseAfterRestart);
  refuseAfterRestart.settleModelMismatch = () => false;
  const refuseRun = runExecutor({ attempts: refuseAfterRestart, pid: process.pid });
  const refuseFrame = await refuseRun.sendAttempt("refuse-1");
  assert.ok(refuseFrame.type === "connector.action.reply" && refuseFrame.action === "agent.start.attempt" && refuseFrame.outcome === "ok");
  assert.equal(refuseFrame.result.kind === "bound" ? refuseFrame.result.settlement : undefined, undefined);
  assert.equal(refuseRun.sent.some((item) => item.method === "pane.send_text" || item.method === "pane.send_keys"), false);

  // 4. Windows /exit path: types /exit, sees /exit in composer, sends Enter, marks agentEnded true when process exits.
  const storeWin = new StartAttempts(join(root, "win"), NODE_ID);
  stores.push(storeWin);
  storeWin.consumeCreate("win-1", 7);
  storeWin.bind("win-1", 7, pane);
  assert.equal(storeWin.journalLaunch("j-win-1", 7, pane.paneId, "worker", () => storeWin.consumeStart(
    "win-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "win-1"), "ok");
  storeWin.sampleStart("win-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  const winAfterRestart = new StartAttempts(join(root, "win"), NODE_ID);
  stores.push(winAfterRestart);
  let winAlive = true;
  const winRun = runExecutor({
    attempts: winAfterRestart, platform: "win32", pid: process.pid, alive: () => winAlive,
    exitScreen: "────────────────────────────────────────\n> /exit\n────────────────────────────────────────\n? for shortcuts   Gemini 4 Neon · high",
    onExitSend: (method, params) => {
      if (method === "pane.send_keys" && Array.isArray(params.keys) && params.keys.includes("enter")) winAlive = false;
    },
  });
  const winExecutor = winRun.executor as unknown as { processAlive: (pid: number) => boolean; provenProcessState: () => Promise<"running" | "exited"> };
  winExecutor.processAlive = () => winAlive;
  winExecutor.provenProcessState = () => Promise.resolve(winAlive ? "running" : "exited");
  const winFrame = await winRun.sendAttempt("win-1");
  assert.ok(winFrame.type === "connector.action.reply" && winFrame.action === "agent.start.attempt" && winFrame.outcome === "ok");
  assert.partialDeepStrictEqual(winFrame.result, {
    kind: "bound",
    settlement: { kind: "model-mismatch", attemptId: "win-1", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true },
  });
  assert.ok(winRun.sent.some((item) => item.method === "pane.send_text" && item.params.text === "/exit"));
  assert.ok(winRun.sent.some((item) => item.method === "pane.send_keys" && Array.isArray(item.params.keys) && item.params.keys.includes("enter")));

  // 4b. Windows with a draft in the input box: nothing typed, agentEnded false.
  const storeWinDraft = new StartAttempts(join(root, "win-draft"), NODE_ID);
  stores.push(storeWinDraft);
  storeWinDraft.consumeCreate("win-draft-1", 7);
  storeWinDraft.bind("win-draft-1", 7, pane);
  assert.equal(storeWinDraft.journalLaunch("j-win-draft-1", 7, pane.paneId, "worker", () => storeWinDraft.consumeStart(
    "win-draft-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "win-draft-1"), "ok");
  storeWinDraft.sampleStart("win-draft-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  const winDraftScreen = mismatchScreen.replace("\n>\n", "\n> draft in box\n");
  const winDraftRun = runExecutor({ attempts: storeWinDraft, platform: "win32", pid: process.pid, screen: winDraftScreen });
  (winDraftRun.executor as unknown as { processAlive: () => boolean; provenProcessState: () => Promise<"running"> }).processAlive = () => true;
  (winDraftRun.executor as unknown as { provenProcessState: () => Promise<"running"> }).provenProcessState = () => Promise.resolve("running");
  const winDraftFrame = await winDraftRun.sendAttempt("win-draft-1");
  assert.ok(winDraftFrame.type === "connector.action.reply" && winDraftFrame.action === "agent.start.attempt" && winDraftFrame.outcome === "ok");
  assert.partialDeepStrictEqual(winDraftFrame.result, {
    kind: "bound",
    settlement: { kind: "model-mismatch", attemptId: "win-draft-1", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false },
  });
  assert.equal(winDraftRun.sent.some((item) => item.method === "pane.send_text" || item.method === "pane.send_keys"), false);

  // 5. Own sign-in (writeFallbackStart) with another model on screen: refused with agentEnded false, nothing ended.
  const storeOwn = new StartAttempts(join(root, "own"), NODE_ID);
  stores.push(storeOwn);
  const ownRun = runExecutor({ attempts: storeOwn });
  const ownReply = ownRun.nextReply();
  ownRun.executor.receive({
    type: "connector.action.request", requestId: "req-own-1", action: "agent.start",
    nodeId: NODE_ID, daemonGeneration: 7, fence: 1, budgetMs: 2_000,
    payload: { paneId: pane.paneId, name: "worker", kind: "gemini", workingDirectory: root, args: [], model: "gemini-3.1-flash-lite-preview" },
  }, ownRun.link);
  const ownFrame = await ownReply;
  assert.ok(ownFrame.type === "connector.action.reply" && ownFrame.action === "agent.start" && ownFrame.outcome === "refused", JSON.stringify(ownFrame));
  assert.deepEqual(ownFrame.reason, {
    code: "gemini-model-mismatch", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false,
  });
  assert.equal(ownRun.sent.some((item) => item.method === "pane.send_text" || item.method === "pane.send_keys"), false);

  // 6. Refused and still running (held), failed read stays held, then person quits agy: next read frees it without reading screen.
  const storeQuit = new StartAttempts(join(root, "quit"), NODE_ID);
  stores.push(storeQuit);
  storeQuit.consumeCreate("quit-1", 7);
  storeQuit.bind("quit-1", 7, pane);
  assert.equal(storeQuit.journalLaunch("j-quit-1", 7, pane.paneId, "worker", () => storeQuit.consumeStart(
    "quit-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "quit-1"), "ok");
  storeQuit.sampleStart("quit-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  assert.equal(storeQuit.settleModelMismatch("quit-1", marker, {
    requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false,
  }), true);
  let quitState: "running" | "unknown" | "exited" = "running";
  const quitRun = runExecutor({ attempts: storeQuit, pid: process.pid });
  (quitRun.executor as unknown as { provenProcessState: () => Promise<"running" | "unknown" | "exited"> }).provenProcessState = () => Promise.resolve(quitState);
  for (const state of ["running", "unknown"] as const) {
    quitState = state;
    const heldFrame = await quitRun.sendAttempt("quit-1");
    assert.ok(heldFrame.type === "connector.action.reply" && heldFrame.action === "agent.start.attempt" && heldFrame.outcome === "ok");
    assert.partialDeepStrictEqual(heldFrame.result, { kind: "bound", settlement: { kind: "model-mismatch", attemptId: "quit-1", agentEnded: false } });
  }
  quitState = "exited";
  const freedFrame = await quitRun.sendAttempt("quit-1");
  assert.ok(freedFrame.type === "connector.action.reply" && freedFrame.action === "agent.start.attempt" && freedFrame.outcome === "ok");
  assert.partialDeepStrictEqual(freedFrame.result, { kind: "bound", settlement: { kind: "model-mismatch", attemptId: "quit-1", agentEnded: true } });
  assert.equal(quitRun.sent.some((item) => item.method === "pane.read" || item.method === "pane.send_text" || item.method === "pane.send_keys"), false);

  // 7. Marked start / reportReadyStart: unproven never saves ready; next attempt proves process and refuses mismatch.
  const storeUnproven = new StartAttempts(join(root, "unproven"), NODE_ID);
  stores.push(storeUnproven);
  const sameLegMarker = { ...marker, leg: "leg-live", ready: { name: "worker", baseline: 0 } };
  storeUnproven.consumeCreate("unproven-1", 7);
  storeUnproven.bind("unproven-1", 7, pane);
  assert.equal(storeUnproven.journalLaunch("j-unproven-1", 7, pane.paneId, "worker", () => storeUnproven.consumeStart(
    "unproven-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: sameLegMarker },
  ), "unproven-1"), "ok");
  storeUnproven.sampleStart("unproven-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 0);
  const unprovenSent: string[] = [];
  let unprovenReply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
  const unprovenLink = { send(text: string) { unprovenReply.resolve(parseConnectorFrame(text)); } };
  let proveFailsOnce = true;
  let processReads = 0;
  const unprovenExecutor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 4, platform: "darwin", startAttempts: storeUnproven,
    clock: () => 5_000, wallClock: () => new Date(5_000), isAdmittedLink: () => true, isCurrentLink: () => true,
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    client: {
      request(_node, method) {
        unprovenSent.push(method);
        if (method === "pane.get") return Promise.resolve({ pane: { workspace_id: pane.workspaceId, terminal_id: pane.terminalId } });
        if (method === "agent.list") return Promise.resolve({ agents: [{ pane_id: pane.paneId, terminal_id: pane.terminalId, workspace_id: pane.workspaceId, agent: "agy", name: "worker", agent_status: "idle", state_change_seq: 1 }] });
        if (method === "pane.process_info") {
          processReads += 1;
          // Reads 1-4 pass reportReadyStart's two matches(); reads >= 5 fail proveGeminiBeforeScreenRead once so checkSampledGeminiMismatch gets "unproven".
          const fg = proveFailsOnce && processReads >= 5 ? [] : [{ pid: process.pid, name: "agy", argv: [sameLegMarker.link] }];
          return Promise.resolve({ process_info: { shell_pid: 10, foreground_process_group_id: process.pid, foreground_processes: fg } });
        }
        if (method === "pane.read") return Promise.resolve({ read: { text: mismatchScreen, truncated: false } });
        return Promise.resolve({ type: "ok" });
      },
    },
    startProcessReader: new AgentProcessReader({
      readProcessInfo: () => Promise.resolve({ foreground_processes: [{ pid: process.pid, name: "agy", argv: [sameLegMarker.link] }] }),
      readStartedAtMs: () => Promise.resolve(200),
    }),
  });
  (unprovenExecutor as unknown as { managedLaunchLegs: Map<object, string> }).managedLaunchLegs.set(unprovenLink, "leg-live");
  (unprovenExecutor as unknown as { signalProcessTerm: () => "sent" | "exited" | "failed" }).signalProcessTerm = () => "exited";
  (unprovenExecutor as unknown as { provenProcessState: () => Promise<"running" | "exited"> }).provenProcessState = () => Promise.resolve("running");
  unprovenExecutor.receive({ type: "connector.action.request", requestId: "req-unp-1", action: "agent.start.attempt",
    nodeId: NODE_ID, daemonGeneration: 7, fence: 1, budgetMs: 2_000, payload: { attemptId: "unproven-1", revoke: false } }, unprovenLink);
  const firstUnproven = await unprovenReply.promise;
  assert.ok(firstUnproven.type === "connector.action.reply" && firstUnproven.action === "agent.start.attempt" && firstUnproven.outcome === "ok");
  assert.equal(storeUnproven.readyProof("unproven-1"), undefined);
  assert.ok(processReads >= 5);
  assert.equal(unprovenSent.includes("pane.read"), false);
  proveFailsOnce = false;
  unprovenReply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
  unprovenExecutor.receive({ type: "connector.action.request", requestId: "req-unp-2", action: "agent.start.attempt",
    nodeId: NODE_ID, daemonGeneration: 7, fence: 1, budgetMs: 2_000, payload: { attemptId: "unproven-1", revoke: false } }, unprovenLink);
  const secondUnproven = await unprovenReply.promise;
  assert.ok(secondUnproven.type === "connector.action.reply" && secondUnproven.action === "agent.start.attempt" && secondUnproven.outcome === "ok");
  assert.partialDeepStrictEqual(secondUnproven.result, {
    kind: "bound",
    settlement: { kind: "model-mismatch", attemptId: "unproven-1", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true },
  });
  assert.equal(storeUnproven.readyProof("unproven-1"), undefined);

  // 8. Late reportReadyStart (past deadlineAtMs) with another model on screen: no pane.read, no signal, logs diagnostic, saves ready.
  const storeLate = new StartAttempts(join(root, "late"), NODE_ID);
  stores.push(storeLate);
  storeLate.consumeCreate("late-1", 7);
  storeLate.bind("late-1", 7, pane);
  assert.equal(storeLate.journalLaunch("j-late-1", 7, pane.paneId, "worker", () => storeLate.consumeStart(
    "late-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: sameLegMarker },
  ), "late-1"), "ok");
  storeLate.sampleStart("late-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 0);
  const lateSent: string[] = [];
  const lateDiagnostics: string[] = [];
  const lateReply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
  const lateLink = { send(text: string) { lateReply.resolve(parseConnectorFrame(text)); } };
  const lateExecutor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 4, platform: "darwin", startAttempts: storeLate,
    clock: () => 20_000, wallClock: () => new Date(20_000), isAdmittedLink: () => true, isCurrentLink: () => true,
    onDiagnostic: (message) => { lateDiagnostics.push(message); },
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    client: {
      request(_node, method) {
        lateSent.push(method);
        if (method === "pane.get") return Promise.resolve({ pane: { workspace_id: pane.workspaceId, terminal_id: pane.terminalId } });
        if (method === "agent.list") return Promise.resolve({ agents: [{ pane_id: pane.paneId, terminal_id: pane.terminalId, workspace_id: pane.workspaceId, agent: "agy", name: "worker", agent_status: "idle", state_change_seq: 1 }] });
        if (method === "pane.process_info") return Promise.resolve({ process_info: { shell_pid: 10, foreground_process_group_id: process.pid, foreground_processes: [{ pid: process.pid, name: "agy", argv: [sameLegMarker.link] }] } });
        if (method === "pane.read") return Promise.resolve({ read: { text: mismatchScreen, truncated: false } });
        return Promise.resolve({ type: "ok" });
      },
    },
    startProcessReader: new AgentProcessReader({
      readProcessInfo: () => Promise.resolve({ foreground_processes: [{ pid: process.pid, name: "agy", argv: [sameLegMarker.link] }] }),
      readStartedAtMs: () => Promise.resolve(200),
    }),
  });
  (lateExecutor as unknown as { managedLaunchLegs: Map<object, string> }).managedLaunchLegs.set(lateLink, "leg-live");
  lateExecutor.receive({ type: "connector.action.request", requestId: "req-late-1", action: "agent.start.attempt",
    nodeId: NODE_ID, daemonGeneration: 7, fence: 1, budgetMs: 2_000, payload: { attemptId: "late-1", revoke: false } }, lateLink);
  const lateFrame = await lateReply.promise;
  assert.ok(lateFrame.type === "connector.action.reply" && lateFrame.action === "agent.start.attempt" && lateFrame.outcome === "ok");
  assert.partialDeepStrictEqual(lateFrame.result, {
    kind: "bound",
    receipt: { result: { modelUnchecked: true } },
    settlement: { kind: "ready", attemptId: "late-1", process: "running" },
  });
  assert.equal(lateSent.includes("pane.read"), false);
  assert.ok(lateDiagnostics.some((line) => /not checked/u.test(line)));

  // 9. No warning and no footer: bounded wait caps at 5s (leaving budget for the rest of the start) and returns modelUnchecked.
  await verifyBoundedGeminiWait(root, pane, stores);

  // 10. Working agy ("esc to cancel ...") on the recovery path: read once immediately without waiting, no refusal.
  const workingScreen = [
    "      ▄▀▀▄        Antigravity CLI 1.6.4",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "esc to cancel                                               Gemini 4 Neon · high",
  ].join("\n");
  const storeWorking = new StartAttempts(join(root, "working-footer"), NODE_ID);
  stores.push(storeWorking);
  storeWorking.consumeCreate("work-1", 7);
  storeWorking.bind("work-1", 7, pane);
  assert.equal(storeWorking.journalLaunch("j-work-1", 7, pane.paneId, "worker", () => storeWorking.consumeStart(
    "work-1", 7, pane.paneId, pane.terminalId, { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch: marker },
  ), "work-1"), "ok");
  storeWorking.sampleStart("work-1", 7, pane.paneId, { pid: process.pid, startedAtMs: 200 }, true, 500);
  const workingAfterRestart = new StartAttempts(join(root, "working-footer"), NODE_ID);
  stores.push(workingAfterRestart);
  const workingRun = runExecutor({ attempts: workingAfterRestart, pid: process.pid, screen: workingScreen });
  const workingFrame = await workingRun.sendAttempt("work-1");
  assert.equal(workingFrame.type, "connector.action.reply");
  assert.equal(workingFrame.outcome, "ok");
  assert.equal(workingFrame.action, "agent.start.attempt");
  assert.equal(workingFrame.result.kind === "bound" ? workingFrame.result.settlement : undefined, undefined);
  assert.equal(workingRun.sent.filter((item) => item.method === "pane.read").length, 1);
});

async function verifyBoundedGeminiWait(
  root: string,
  pane: Readonly<{ workspaceId: string; paneId: string; terminalId: string }>,
  stores: StartAttempts[],
): Promise<void> {
  let steppedNow = 1_000;
  const storeWait = new StartAttempts(join(root, "bounded-wait"), NODE_ID);
  stores.push(storeWait);
  const waitReply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
  const waitLink = { send(text: string) { waitReply.resolve(parseConnectorFrame(text)); } };
  const waitResponses = new Map<string, Readonly<Record<string, unknown>>>([
    ["pane.get", { pane: { workspace_id: pane.workspaceId, terminal_id: pane.terminalId } }],
    ["pane.read", { read: { text: "Welcome to the Antigravity CLI. You are currently not signed in.", truncated: false } }],
    ["agent.start", { agent: { pane_id: pane.paneId, terminal_id: pane.terminalId, session_id: null } }],
  ]);
  const waitExecutor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 20_000, maxOutstandingActions: 4, platform: "darwin", startAttempts: storeWait,
    clock: () => steppedNow, wallClock: () => new Date(steppedNow),
    timer: (callback, ms) => {
      if (ms > 100) return () => {};
      steppedNow += Math.max(1, ms);
      queueMicrotask(callback);
      return () => {};
    },
    isAdmittedLink: () => true, isCurrentLink: () => true,
    agentCliPresence: () => ({ gemini: "present" }),
    fence: { admit: () => ({ kind: "ok" }), outstandingChanged() {} },
    client: { request: (_node, method) => Promise.resolve(waitResponses.get(method) ?? { type: "ok" }) },
  });
  waitExecutor.receive({
    type: "connector.action.request", requestId: "req-wait-1", action: "agent.start",
    nodeId: NODE_ID, daemonGeneration: 7, fence: 1, budgetMs: 20_000,
    payload: { paneId: pane.paneId, name: "worker", kind: "gemini", workingDirectory: root, args: [], model: "gemini-3.1-flash-lite-preview" },
  }, waitLink);
  const waitFrame = await waitReply.promise;
  assert.ok(waitFrame.type === "connector.action.reply" && waitFrame.action === "agent.start" && waitFrame.outcome === "ok", JSON.stringify(waitFrame));
  assert.equal(waitFrame.result.modelUnchecked, true);
  assert.equal(steppedNow - 1_000, 5_000);
}
