import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { SessionInputHandler } from "../src/input/index.ts";
import { SessionKillHandler, type KillDaemonPort } from "../src/kill/index.ts";
import { RemoteKillPort } from "../src/kill/remote-port.ts";
import { LeaseRegistry, occurrenceLeaseKey, type LeaseKey } from "../src/lease/index.ts";
import { FeedLeaseRouterController } from "../src/router/index.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { settleTurns } from "./fleet-fence-harness.mts";
import {
  acceptClose,
  FakeKillPort,
  KILL_DEADLINE_MS,
  ManualClock,
  NODE_ID,
  rawAgent,
  ScriptedFeedSource,
  type CloseBehaviour,
} from "./kill-harness.mts";
import { HeldFenceAuthority } from "./remote-authority-double.mts";

const BROWSER = "browser-owner";
const ORCHESTRATOR = "orchestrator-owner";
const PANE_ID = "pane-a";
const SHAPES = ["sessionful", "sessionless"] as const;

type Shape = (typeof SHAPES)[number];
type Connection = Readonly<{ ownerId: string; context: RouterHandlerContext; messages: ServerMessage[] }>;

type World = Readonly<{
  shape: Shape;
  source: ScriptedFeedSource;
  consumer: FeedConsumer;
  leases: LeaseRegistry;
  controller: FeedLeaseRouterController;
  inputHandler: SessionInputHandler;
  fakePort: FakeKillPort | undefined;
  authority: HeldFenceAuthority | undefined;
  leaseKey: LeaseKey;
  occurrenceId: string;
  connect(ownerId: string, version?: number): Connection;
  holder(): Readonly<{ ownerId: string; epoch: number }> | undefined;
  stop(connection: Connection, overrides?: Record<string, unknown>): Promise<void>;
  close(): void;
}>;

function createWorld(
  shape: Shape,
  options: Readonly<{ remote?: boolean; behaviours?: readonly CloseBehaviour[] }> = {},
): World {
  const source = new ScriptedFeedSource(NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  const clock = new ManualClock();
  const inputHandler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: PANE_ID }) },
    port: {
      sendText: () => Promise.reject(new Error("input is not written in these tests")),
      sendKeys: () => Promise.reject(new Error("input is not written in these tests")),
      submitPrompt: () => Promise.reject(new Error("input is not written in these tests")),
    },
    observer: { readRecent: () => Promise.resolve("") },
    deliveryTimeoutMs: 20,
    pollIntervalMs: 1,
    observationLines: 40,
  });
  const authority = options.remote === true ? new HeldFenceAuthority() : undefined;
  const fakePort = authority === undefined ? new FakeKillPort(options.behaviours ?? [], acceptClose) : undefined;
  const port: KillDaemonPort = authority === undefined
    ? fakePort!
    : new RemoteKillPort({
        authority: authority as unknown as MachineAuthorityRegistry,
        capabilitiesFor: () => ["pane.close"],
        feedGenerationFor: (nodeId) => consumer.feedGenerationFor(nodeId),
        callDeadlineMs: KILL_DEADLINE_MS,
        clock: clock.now,
        timer: clock.schedule,
      });
  const killHandler = new SessionKillHandler({
    feed: consumer,
    leases,
    port,
    deadlineMs: KILL_DEADLINE_MS,
    clock: clock.now,
    timer: clock.schedule,
    inAgentOrder: (nodeId, sessionId, occurrenceId, operation) =>
      inputHandler.runInAgentOrder(nodeId, sessionId, occurrenceId, operation),
  });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, { killHandler, inputHandler });
  source.open(1);
  source.list([rawAgent("a")]);
  if (shape === "sessionless") {
    source.list([rawAgent("a", { agent_session: null })]);
  }
  const record = consumer.lookupKillTarget(NODE_ID, "terminal-a");
  assert.ok(record !== undefined && record.announced);
  assert.equal(record.sessionId === undefined, shape === "sessionless");
  const leaseKey: LeaseKey = record.sessionId === undefined
    ? occurrenceLeaseKey(NODE_ID, record.occurrenceId)
    : { nodeId: NODE_ID, sessionId: record.sessionId };
  const disposition = controller.createDispositionTable()["agent.kill"];
  assert.equal(disposition.kind, "handler");
  const owners = new Set<string>();
  return {
    shape,
    source,
    consumer,
    leases,
    controller,
    inputHandler,
    fakePort,
    authority,
    leaseKey,
    occurrenceId: record.occurrenceId,
    connect: (ownerId, version = 35) => {
      const messages: ServerMessage[] = [];
      const context: RouterHandlerContext = {
        ownerId,
        inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
        nodeIdDefault: NODE_ID,
        version,
        peerCapabilities: [],
        send: (message) => messages.push(message),
        sendWithCompletion: () => Promise.resolve(),
        terminate: () => undefined,
      };
      controller.openConnection(context);
      owners.add(ownerId);
      return { ownerId, context, messages };
    },
    holder: () => leases.heldLeases().find((held) =>
      held.key.nodeId === leaseKey.nodeId && held.key.sessionId === leaseKey.sessionId),
    stop: async (connection, overrides = {}) => {
      if (disposition.kind !== "handler") {
        return;
      }
      await disposition.handle({
        type: "agent.kill",
        requestId: "stop-1",
        nodeId: NODE_ID,
        sessionId: leaseKey.sessionId,
        agentId: "terminal-a",
        occurrenceId: record.occurrenceId,
        paneId: record.paneId,
        epoch: 1,
        takeover: true,
        ...overrides,
      }, connection.context);
    },
    close: () => {
      authority?.release();
      for (const ownerId of new Set([...owners, BROWSER, ORCHESTRATOR])) {
        leases.disconnect(ownerId);
      }
      controller.close();
      consumer.close();
    },
  };
}

/** The pane.close calls the authority saw, as the pane and the requester and epoch they were made under. */
function closes(world: World): ReadonlyArray<Readonly<{ paneId: string; ownerId: string; epoch: number }>> {
  assert.ok(world.authority !== undefined, "this world has no authority double");
  return world.authority.calls.map((call) => ({
    paneId: (call.payload as Readonly<{ paneId: string }>).paneId,
    ownerId: call.caller.ownerId,
    epoch: call.caller.epoch,
  }));
}

function claim(world: World, ownerId: string): number {
  const granted = world.leases.claim(world.leaseKey, ownerId, `claim-${ownerId}`);
  assert.equal(granted.type, "lease.granted");
  return granted.type === "lease.granted" ? granted.epoch : 0;
}

function assertHolder(world: World, ownerId: string, epoch: number, label?: string): void {
  const holder = world.holder();
  assert.equal(holder?.ownerId, ownerId, label);
  assert.equal(holder?.epoch, epoch, label);
}

function replyCode(connection: Connection, requestId = "stop-1"): string {
  const reply = connection.messages.find((message) =>
    (message.type === "error" || message.type === "agent.kill.ack") && message.requestId === requestId);
  return reply === undefined ? "none" : reply.type === "error" ? reply.code : reply.type;
}

function grantedTo(connection: Connection): boolean {
  return connection.messages.some((message) => message.type === "lease.granted" && message.ownerId === connection.ownerId);
}

function gate(): Readonly<{ promise: Promise<void>; release(): void }> {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
}

const heldReply = (requestId: string): ServerMessage => ({ type: "error", requestId, code: "internal", message: "held" });

for (const shape of SHAPES) {
  void test(`${shape}: an explicit stop takes the lease from a browser holding input and closes the pane`, async () => {
    // Red: drop the takeover claim in the kill admission and the stop is refused no-lease, as observed.
    const world = createWorld(shape);
    try {
      const orchestrator = world.connect(ORCHESTRATOR);
      const browserEpoch = claim(world, BROWSER);
      await world.stop(orchestrator, { epoch: 99 });
      assert.equal(replyCode(orchestrator), "agent.kill.ack");
      assert.equal(world.fakePort?.writeCount, 1);
      assert.equal(world.fakePort?.requests[0]?.paneId, PANE_ID);
      const holder = world.holder();
      assert.equal(holder?.ownerId, ORCHESTRATOR);
      assert.ok(holder.epoch > browserEpoch);
      assert.equal(world.fakePort?.requests[0]?.caller.epoch, holder.epoch);
    } finally {
      world.close();
    }
  });

  void test(`${shape}: without the flag the stop is still refused and the browser keeps the lease`, async () => {
    const world = createWorld(shape);
    try {
      const orchestrator = world.connect(ORCHESTRATOR);
      const browserEpoch = claim(world, BROWSER);
      await world.stop(orchestrator, { takeover: undefined });
      assert.equal(replyCode(orchestrator), "no-lease");
      assert.deepEqual(world.fakePort?.requests, []);
      assertHolder(world, BROWSER, browserEpoch);
      assert.equal(grantedTo(orchestrator), false);
    } finally {
      world.close();
    }
  });

  void test(`${shape}: a stop for a target that does not match changes no lease and closes nothing`, async () => {
    const invalid: ReadonlyArray<Readonly<[string, Record<string, unknown>, string]>> = [
      ["another occurrence", { occurrenceId: "occurrence-other" }, "target-not-found"],
      ["another pane", { paneId: "pane-other" }, "target-not-found"],
      ["an unknown agent", { agentId: "terminal-missing" }, "target-not-found"],
      ["an unknown machine", { nodeId: "node-unknown" }, "machine-not-connected"],
      shape === "sessionful"
        ? ["another session", { sessionId: "session-forged" }, "target-not-found"]
        : ["a session the record does not have", { sessionId: "session-forged" }, "target-has-no-session"],
    ];
    for (const [label, overrides, code] of invalid) {
      const world = createWorld(shape);
      try {
        const orchestrator = world.connect(ORCHESTRATOR);
        const browserEpoch = claim(world, BROWSER);
        await world.stop(orchestrator, overrides);
        assert.equal(replyCode(orchestrator), code, label);
        assert.deepEqual(world.fakePort?.requests, [], label);
        assertHolder(world, BROWSER, browserEpoch, label);
        assert.equal(grantedTo(orchestrator), false, label);
      } finally {
        world.close();
      }
    }
  });

  void test(`${shape}: a stop queued behind input waits for it, then takes the lease`, async () => {
    // Red: bypass the shared agent order and the lease moves while the input operation is still running.
    const holders: Record<Shape, readonly string[]> = { sessionful: ["session", "occurrence", "both"], sessionless: ["occurrence"] };
    for (const hold of holders[shape]) {
      const world = createWorld(shape);
      try {
        const orchestrator = world.connect(ORCHESTRATOR);
        const browserEpoch = claim(world, BROWSER);
        const input = gate();
        const operation = async (): Promise<void> => await input.promise;
        const sessionId = world.leaseKey.sessionId;
        const held = hold === "session"
          ? world.inputHandler.runInSessionOrder(NODE_ID, sessionId, "held", async () => {
              await operation();
              return heldReply("held");
            })
          : world.inputHandler.runInAgentOrder(
              NODE_ID,
              hold === "both" ? sessionId : undefined,
              world.occurrenceId,
              operation,
            );
        const pending = world.stop(orchestrator);
        await settleTurns();
        assert.equal(world.holder()?.ownerId, BROWSER, hold);
        assert.equal(world.holder()?.epoch, browserEpoch, hold);
        assert.deepEqual(world.fakePort?.requests, [], hold);
        assert.equal(replyCode(orchestrator), "none", hold);
        input.release();
        await held;
        await pending;
        assert.equal(replyCode(orchestrator), "agent.kill.ack", hold);
        assert.equal(world.fakePort?.writeCount, 1, hold);
      } finally {
        world.close();
      }
    }
  });

  void test(`${shape}: a lease taken back after admission gets no pane.close`, async () => {
    // Red: remove the admission call before dispatch and the stop outlives the lease it was admitted under.
    const world = createWorld(shape, { remote: true });
    try {
      const orchestrator = world.connect(ORCHESTRATOR);
      claim(world, BROWSER);
      const pending = world.stop(orchestrator);
      await world.authority?.waitStarted;
      const retaken = world.leases.claim(world.leaseKey, BROWSER, "browser-retake", { takeover: true });
      assert.equal(retaken.type, "lease.granted");
      world.authority?.release();
      await pending;
      assert.deepEqual(closes(world), []);
      assert.equal(replyCode(orchestrator), "stale-owner");
    } finally {
      world.close();
    }
  });

  void test(`${shape}: with nothing changed the released stop writes exactly one pane.close`, async () => {
    // The control for the three tests above: their zero only means something if this path writes.
    const world = createWorld(shape, { remote: true });
    try {
      const orchestrator = world.connect(ORCHESTRATOR);
      claim(world, BROWSER);
      const pending = world.stop(orchestrator);
      await world.authority?.waitStarted;
      world.authority?.release();
      await pending;
      assert.equal(replyCode(orchestrator), "agent.kill.ack");
      assert.deepEqual(closes(world), [{ paneId: PANE_ID, ownerId: ORCHESTRATOR, epoch: world.holder()?.epoch }]);
    } finally {
      world.close();
    }
  });
}
