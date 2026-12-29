import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { decodeSocketText, machineSubprotocols } from "@cairn/contract/fleet";
import { LEASE_RENEW_CAPABILITY, PROTOCOL_VERSION_MIN, leaseClaimSchema, sessionInputSchema, sessionPromptSchema, wireMessageTable, type ServerMessage } from "@cairn/contract";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { SessionInputHandler, type DaemonInputPort, type InputAdmissionVerdict } from "../src/input/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController } from "../src/router/feed-lease.ts";
import { serveBrowserSocket } from "../src/sidecar.ts";
import { MessageRouter, type RouterDispositionTable, type RouterHandlerContext } from "../src/router/router.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { TEST_HANG_CEILING_MILLISECONDS, TEST_OPERATOR_ACCESS } from "./helpers.mts";

void test("a revoked lane has nothing dispatched after the server's CLOSE, even when the peer never acknowledges it", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const handled: string[] = [];
  const before = Promise.withResolvers<void>();
  const afterReceived = Promise.withResolvers<void>();
  const closeReceived = Promise.withResolvers<void>();
  const dispositions = Object.fromEntries(Object.entries(wireMessageTable)
    .filter(([, definition]) => definition.direction === "client-to-server")
    .map(([messageType]) => [messageType, {
      kind: "handler",
      handle: (message: { requestId?: string }) => {
        handled.push(message.requestId ?? "missing");
        if (message.requestId === "before") before.resolve();
      },
    }])) as unknown as RouterDispositionTable;
  const router = new MessageRouter({ dispositions, nodeIdDefault: "host" });
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000,
    verifier: new StaticMachineRegistry([{ nodeId: "member", secret: "synthetic-machine-secret" }]),
    onLane: (lane) => {
      serveBrowserSocket(lane.socket, {
        helloTimeoutMilliseconds: 2_000, nodeId: "host", inputOrigin: "automation",
        laneNodeId: lane.nodeId, revoked: lane.revoked, onConnection: (connection) => router.onConnection(connection),
      });
      lane.socket.on("message", (data) => {
        if ((JSON.parse(decodeSocketText(data)) as { requestId?: string }).requestId === "after") afterReceived.resolve();
      });
    },
  });
  const socket = new WebSocket(`ws://127.0.0.1:${String(server.address().port)}/lane`, [...machineSubprotocols("synthetic-machine-secret")]);
  socket.on("error", () => undefined);
  try {
    await once(socket, "open");
    await runClientHello(socket, { requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [], timeoutMilliseconds: 2_000 });
    socket.send(JSON.stringify({ type: "session.prompt", requestId: "before", nodeId: "host", sessionId: "session", epoch: 1, prompt: "synthetic" }));
    await before.promise;
    // The peer keeps its side open: it hears the CLOSE but never sends the acknowledgement.
    const receiver = (socket as unknown as { _receiver: EventEmitter })._receiver;
    receiver.removeAllListeners("conclude");
    receiver.once("conclude", () => closeReceived.resolve());
    server.closeRevokedLegs(new Map());
    await closeReceived.promise;
    socket.send(JSON.stringify({ type: "session.prompt", requestId: "after", nodeId: "host", sessionId: "session", epoch: 1, prompt: "synthetic" }));
    await afterReceived.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(handled, ["before"]);
  } finally {
    socket.terminate();
    router.close();
    await server.close();
  }
});

type HeldWriteWorld = Readonly<{
  socket: WebSocket;
  server: ConnectorUplinkServer;
  heldLeases: () => number;
  reachedWrite: Promise<void>;
  releaseWrite: () => void;
  inputFinished: Promise<void>;
  laneClosed: Promise<void>;
  outcome: () => Readonly<{ verdict: string | undefined; writes: readonly string[] }>;
  close: () => Promise<void>;
}>;

/**
 * A real lane socket whose takeover prompt is held inside the port's write, after the first
 * admission, until the test releases it; the second admission then decides whether it is written.
 */
async function heldWriteWorld(): Promise<HeldWriteWorld> {
  const reachedWrite = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  const inputFinished = Promise.withResolvers<void>();
  const laneClosed = Promise.withResolvers<void>();
  const writes: string[] = [];
  let verdict: InputAdmissionVerdict | undefined;
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, clock: () => 0, schedule: () => () => undefined, onListenerError: () => undefined });
  const port: DaemonInputPort = {
    sendText: () => Promise.reject(new Error("unexpected typing")),
    sendKeys: () => Promise.reject(new Error("unexpected keys")),
    submitPrompt: async (nodeId, paneId, prompt, admission) => {
      void nodeId;
      void paneId;
      assert.equal(admission.admit().kind, "ok", "the live lane reaches the port with valid authority");
      reachedWrite.resolve();
      await releaseWrite.promise;
      verdict = admission.admit();
      if (verdict.kind !== "ok") throw Object.assign(new Error("write refused"), { admissionVerdict: verdict });
      writes.push(prompt);
      throw new Error("stopped after recording the admitted write");
    },
  };
  const input = new SessionInputHandler({ leases, locator: { locate: () => ({ paneId: "target-pane" }) }, port,
    observer: { readRecent: () => Promise.resolve("> ") }, deliveryTimeoutMs: 5_000, pollIntervalMs: 50, observationLines: 40,
    now: () => 0, timer: () => () => undefined });
  // The resume window never closes here, so any lease a closed lane keeps stays held for the whole test.
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, { inputHandler: input, ownerIdentityScheduler: () => () => undefined });
  const dispositions = controller.createDispositionTable();
  const prompt = dispositions["session.prompt"];
  if (prompt?.kind !== "handler") throw new Error("the real prompt handler must be present");
  const router = new MessageRouter({
    dispositions: { ...dispositions, "session.prompt": { kind: "handler", handle: async (message, context) => {
      try {
        await prompt.handle(message, context);
      } finally {
        inputFinished.resolve();
      }
    } } },
    nodeIdDefault: "host",
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => {
      controller.closeConnection(context);
      laneClosed.resolve();
    },
  });
  const server = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000,
    verifier: new StaticMachineRegistry([{ nodeId: "member", secret: "synthetic-machine-secret" }]),
    onLane: (lane) => serveBrowserSocket(lane.socket, { helloTimeoutMilliseconds: 2_000, nodeId: "host",
      inputOrigin: "automation", laneNodeId: lane.nodeId, revoked: lane.revoked, laneCredentialCurrent: () => !lane.revoked.aborted, onConnection: (connection) => router.onConnection(connection) }) });
  const socket = new WebSocket(`ws://127.0.0.1:${String(server.address().port)}/lane`, [...machineSubprotocols("synthetic-machine-secret")]);
  socket.on("error", () => undefined);
  await once(socket, "open");
  await runClientHello(socket, { requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [], timeoutMilliseconds: 2_000 });
  socket.send(JSON.stringify({ type: "session.prompt", requestId: "held-write", nodeId: "host", sessionId: "session", epoch: 1, prompt: "REPORT held-write", takeover: true }));
  return {
    socket,
    server,
    heldLeases: () => leases.heldLeases().length,
    reachedWrite: reachedWrite.promise,
    releaseWrite: () => releaseWrite.resolve(),
    inputFinished: inputFinished.promise,
    laneClosed: laneClosed.promise,
    outcome: () => ({ verdict: verdict?.kind, writes }),
    close: async () => {
      releaseWrite.resolve();
      socket.terminate();
      router.close();
      controller.close();
      consumer.close();
      await server.close();
    },
  };
}

void test("a revoked lane whose prompt is held at the write, while the peer withholds CLOSE, fails the write-time admission", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const world = await heldWriteWorld();
  context.after(world.close);
  await world.reachedWrite;
  const before = world.heldLeases();
  const closeReceived = Promise.withResolvers<void>();
  const receiver = (world.socket as unknown as { _receiver: EventEmitter })._receiver;
  receiver.removeAllListeners("conclude");
  receiver.once("conclude", () => closeReceived.resolve());
  world.server.closeRevokedLegs(new Map());
  const after = world.heldLeases();
  await closeReceived.promise;
  world.releaseWrite();
  await world.inputFinished;
  assert.deepEqual({ before, after, ...world.outcome() }, { before: 1, after: 0, verdict: "no-lease", writes: [] });
});


/** Typing waits on a gate the test opens; a prompt write is recorded and announced. */
class HeldInputPort implements DaemonInputPort {
  public readonly prompts: string[] = [];
  public readonly typingStarted = Promise.withResolvers<void>();
  public readonly promptSubmitted = Promise.withResolvers<void>();
  readonly #typing = Promise.withResolvers<void>();

  public releaseTyping(): void {
    this.#typing.resolve();
  }

  public async sendText(): Promise<void> {
    this.typingStarted.resolve();
    await this.#typing.promise;
  }

  public sendKeys(): Promise<void> {
    return Promise.reject(new Error("these tests send no keys"));
  }

  public submitPrompt(nodeId: string, paneId: string, prompt: string): Promise<void> {
    void nodeId;
    void paneId;
    this.prompts.push(prompt);
    this.promptSubmitted.resolve();
    return Promise.resolve();
  }
}

type LaneInputFixture = Readonly<{
  connect: (ownerId: string, frames: ServerMessage[], revoked?: AbortSignal) => RouterHandlerContext;
  claim: (context: RouterHandlerContext) => Promise<void>;
  type: (context: RouterHandlerContext) => Promise<void>;
  prompt: (context: RouterHandlerContext) => Promise<void>;
  releaseBrowser: (context: RouterHandlerContext) => ServerMessage;
  holder: () => readonly [string, number] | undefined;
  port: HeldInputPort;
  promptQueued: Promise<void>;
  close: () => void;
}>;

function handlerOf(disposition: unknown, label: string): (message: unknown, context: RouterHandlerContext) => Promise<void> {
  const entry = disposition as { kind: string; handle?: (message: unknown, context: RouterHandlerContext) => Promise<void> };
  if (entry.kind !== "handler" || entry.handle === undefined) {
    throw new Error(`${label} disposition must be a handler`);
  }
  return entry.handle;
}

/** The real lease registry, router controller and input handler, with the pane read and the typing held. */
function laneInputFixture(): LaneInputFixture {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, clock: () => 0, schedule: () => () => undefined, onListenerError: () => undefined });
  const port = new HeldInputPort();
  const promptQueued = Promise.withResolvers<void>();
  const inputHandler = new class extends SessionInputHandler {
    override handleClientMessage(...args: Parameters<SessionInputHandler["handleClientMessage"]>) {
      const reply = super.handleClientMessage(...args);
      if (args[0].type === "session.prompt") promptQueued.resolve();
      return reply;
    }
  }({
    leases,
    locator: { locate: () => ({ paneId: "pane-a" }) },
    port,
    observer: { readRecent: () => Promise.resolve("> ") },
    deliveryTimeoutMs: 5_000,
    pollIntervalMs: 50,
    observationLines: 40,
    now: () => 0,
    timer: () => () => undefined,
  });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    inputHandler,
    ownerIdentityScheduler: () => () => undefined,
  });
  const table = controller.createDispositionTable();
  const key = { nodeId: "node-a", sessionId: "session-a" };
  return {
    connect: (ownerId, frames, revoked) => {
      const context: RouterHandlerContext = {
        ownerId,
        nodeIdDefault: "node-a",
        version: 33,
        peerCapabilities: [LEASE_RENEW_CAPABILITY],
        inputOrigin: revoked === undefined ? "operator" : "automation",
        ...(revoked === undefined ? { operatorAccess: TEST_OPERATOR_ACCESS } : { laneNodeId: "member-a", revoked, laneCredentialCurrent: () => !revoked.aborted }),
        send: (message) => frames.push(message),
        sendWithCompletion: () => Promise.resolve(),
        terminate: () => undefined,
      };
      controller.openConnection(context);
      return context;
    },
    claim: (context) => handlerOf(table["lease.claim"], "lease claim")(
      leaseClaimSchema.parse({ type: "lease.claim", requestId: `claim-${context.ownerId}`, ...key }), context),
    type: (context) => handlerOf(table["session.input"], "session input")(
      sessionInputSchema.parse({ type: "session.input", requestId: `type-${context.ownerId}`, ...key, epoch: 1, data: "x", terminalKeystroke: true }), context),
    prompt: (context) => handlerOf(table["session.prompt"], "session prompt")(
      sessionPromptSchema.parse({ type: "session.prompt", requestId: `prompt-${context.ownerId}`, ...key, epoch: 1, prompt: "REPORT lane DONE", takeover: true }), context),
    releaseBrowser: (context) => leases.release(key, context.ownerId, 1, "browser-release"),
    holder: () => {
      const held = leases.heldLeases().find((lease) => lease.key.sessionId === key.sessionId);
      return held === undefined ? undefined : [held.ownerId, held.epoch];
    },
    port,
    promptQueued: promptQueued.promise,
    close: () => {
      controller.close();
      consumer.close();
    },
  };
}

void test("a lane takeover waiting behind other input takes nothing when the lane is revoked before its turn", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const fixture = laneInputFixture();
  context.after(fixture.close);
  const browser = fixture.connect("browser-owner", []);
  await fixture.claim(browser);
  const revocation = new AbortController();
  const laneFrames: ServerMessage[] = [];
  const lane = fixture.connect("lane-owner", laneFrames, revocation.signal);
  const typing = fixture.type(browser);
  await fixture.port.typingStarted.promise;
  const lanePrompt = fixture.prompt(lane);
  await Promise.race([fixture.promptQueued, lanePrompt]);
  assert.deepEqual(laneFrames, []);
  revocation.abort();
  assert.equal(fixture.releaseBrowser(browser).type, "lease.released");
  fixture.port.releaseTyping();
  await Promise.race([Promise.all([typing, lanePrompt]), fixture.port.promptSubmitted.promise]);

  assert.equal(fixture.holder(), undefined);
  assert.deepEqual(fixture.port.prompts, []);
  assert.partialDeepStrictEqual(laneFrames.at(-1), { type: "error", code: "unauthorized" });
});
