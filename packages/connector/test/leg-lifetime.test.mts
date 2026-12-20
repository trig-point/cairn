import assert from "node:assert/strict";
import test from "node:test";
import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import { dialTimeoutWithin } from "../src/connector.ts";
import type { DaemonRequestOptions } from "@cairn/herdr-client";
import {
  parseConnectorFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorFenceAckFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import type { ActionDaemonRequestClient } from "../src/actions/executor.ts";
import { fakeObservations, type FakeObservationWorld } from "./support/fake-observation.mts";
import { fakeSockets, type FakeSocketWorld, type SocketHazard } from "./support/fake-socket.mts";
import { settle } from "./support/settle.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const CLOSE_GRACE_MS = 25;
const WS_CLOSE_REASON_LIMIT_BYTES = 123;

class CountingActionDaemonClient implements ActionDaemonRequestClient {
  public requestCount = 0;

  public request(): Promise<Readonly<Record<string, unknown>>> {
    this.requestCount += 1;
    return Promise.reject(new Error("the stale-link control must not reach the daemon"));
  }
}

class PausedActionDaemonClient implements ActionDaemonRequestClient {
  public admittedCount = 0;

  public request(
    nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    options?: DaemonRequestOptions,
  ): Promise<Readonly<Record<string, unknown>>> {
    void nodeId;
    void method;
    void params;
    void expectedResultType;
    options?.onAdmitted?.(7);
    this.admittedCount += 1;
    return new Promise<Readonly<Record<string, unknown>>>(() => undefined);
  }
}

type World = Readonly<{
  connector: FleetConnector;
  sockets: FakeSocketWorld;
  observations: FakeObservationWorld;
  diagnostics: string[];
  openLeg(
    observationId: string,
    hazard?: SocketHazard,
    geometry?: Readonly<{ width: number; height: number }>,
  ): Promise<void>;
}>;

/**
 * A world and the body that uses it, with the stop in the finally both share. An assertion that
 * fails before a trailing stop would otherwise leave this file's timers and sockets behind.
 */
async function withConnector(
  run: (world: World) => Promise<void>,
  overrides: Partial<FleetConnectorOptions> = {},
): Promise<void> {
  const world = buildWorld(overrides);
  try {
    await run(world);
  } finally {
    await world.connector.stop();
  }
}

function buildWorld(overrides: Partial<FleetConnectorOptions> = {}): World {
  const sockets = fakeSockets();
  const observations = fakeObservations();
  const diagnostics: string[] = [];
  const connector = new FleetConnector({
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
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 1_000,
    reconnectMaxDelayMs: 1_000,
    closeGraceMs: CLOSE_GRACE_MS,
    onDiagnostic: (message) => diagnostics.push(message),
    socketFactory: sockets.factory,
    observationFactory: observations.factory,
    ...overrides,
  });
  connector.start();
  sockets.control().open();
  return {
    connector,
    sockets,
    observations,
    diagnostics,
    openLeg: async (observationId, hazard = "none", geometry) => {
      sockets.setNextHazard(hazard);
      sockets.control().receive(
        serializeFrame({
          type: "connector.observe.open",
          observationId,
          sessionId: observationId,
          paneId: observationId,
          ...(geometry === undefined ? {} : { geometry }),
        }),
      );
      await settle(1);
      sockets.latest().open();
      await settle();
      observations.latest().emit({ sequence: 1, full: true });
      await settle();
    },
  };
}

void test("an observe.open geometry reaches the daemon observation", async () => {
  await withConnector(async (world) => {
    const geometry = { width: 132, height: 50 } as const;
    await world.openLeg("geometry", "none", geometry);

    assert.deepEqual(world.observations.observations[0]?.geometry, geometry);
  });
});

void test("a request delivered on the first control link after a second link is current is refused without a daemon write", async () => {
  const daemonClient = new CountingActionDaemonClient();
  await withConnector(
    async (world) => {
      const firstControl = world.sockets.control();
      world.connector.start();
      const secondControl = world.sockets.latest();
      secondControl.open();

      firstControl.receive(serializeFrame({
        type: "connector.action.request",
        requestId: "stale-control-request",
        nodeId: CREDENTIAL.nodeId,
        budgetMs: 1_000,
        fence: 3,
        daemonGeneration: 7,
        action: "pane.input",
        payload: { paneId: "pane-a", text: "must-not-write" },
      }));
      await settle();

      assert.equal(daemonClient.requestCount, 0, "the stale request made no daemon write");
      const actionReplies = firstControl.sent
        .map((frameText) => JSON.parse(frameText) as ConnectorActionReplyFrame | { type: string })
        .filter((frame): frame is ConnectorActionReplyFrame => frame.type === "connector.action.reply");
      assert.deepEqual(actionReplies, [{
        type: "connector.action.reply",
        requestId: "stale-control-request",
        action: "pane.input",
        outcome: "refused",
        reason: { code: "stale-leg" },
      }]);
    },
    { daemonClient },
  );
});

void test("stopping with a sent write and a pending raise sends no acknowledgement on the dying link", async () => {
  const daemonClient = new PausedActionDaemonClient();
  await withConnector(
    async (world) => {
      const control = world.sockets.control();
      world.connector.daemonGenerationChanged(7);
      control.receive(serializeFrame({
        type: "connector.fence",
        nodeId: CREDENTIAL.nodeId,
        fence: 5,
      }));
      await settle();

      const acknowledgementFences = (): number[] => control.sent
        .map((frameText) => parseConnectorFrame(frameText))
        .filter((frame): frame is ConnectorFenceAckFrame => frame.type === "connector.fence.ack")
        .map((frame) => frame.fence);
      assert.deepEqual(acknowledgementFences(), [5]);
      control.sent.length = 0;

      control.receive(serializeFrame({
        type: "connector.action.request",
        requestId: "stopping-write",
        nodeId: CREDENTIAL.nodeId,
        budgetMs: 1_000,
        fence: 5,
        daemonGeneration: 7,
        action: "pane.input",
        payload: { paneId: "pane-a", text: "must-stay-outstanding" },
      }));
      await settle();
      assert.equal(daemonClient.admittedCount, 1);

      control.receive(serializeFrame({
        type: "connector.fence",
        nodeId: CREDENTIAL.nodeId,
        fence: 6,
      }));
      await settle();
      assert.deepEqual(acknowledgementFences(), []);

      await world.connector.stop();
      await settle();
      assert.deepEqual(acknowledgementFences(), []);
    },
    { daemonClient },
  );
});

// Test contract corrected because: this branch IS task 7.6, so the frame the predecessor test
// required to be ignored is now the fence the connector has to answer.
void test("a connector.fence frame is acknowledged on the control link with the daemon generation", async () => {
  await withConnector(async (world) => {
    world.connector.daemonGenerationChanged(7);
    world.sockets.control().receive(serializeFrame({
      type: "connector.fence",
      nodeId: CREDENTIAL.nodeId,
      fence: 3,
    }));
    await settle();

    const acks = world.sockets.control().sent
      .map((frameText) => JSON.parse(frameText) as Readonly<Record<string, unknown>>)
      .filter((frame) => frame["type"] === "connector.fence.ack");
    assert.equal(acks.length, 1, JSON.stringify(world.sockets.control().sent));
    assert.equal(acks[0]?.["fence"], 3);
    assert.equal(acks[0]?.["daemonGeneration"], 7);
    assert.ok(
      !world.diagnostics.includes("connector received unsupported control frame connector.fence"),
    );
    assert.equal(world.connector.openSessionCount, 0);
  });
});

function reasonBytes(reason: string): number {
  return Buffer.byteLength(reason, "utf8");
}

/**
 * The reproduction the third review round landed on: a control close whose reason is valid on the
 * wire but overflows the outbound limit once the connector has prefixed it.
 */
void test("a control close with a long reason still releases every leg", async () => {
  await withConnector(async (world) => {
    await world.openLeg("one");
    await world.openLeg("two");
    assert.equal(world.connector.openSessionCount, 2);
    const sessionSockets = world.sockets.sockets.slice(1);

    world.sockets.control().remoteClose("r".repeat(100));
    await settle();

    assert.equal(world.connector.openSessionCount, 0, "both legs left the map");
    assert.deepEqual(
      world.observations.observations.map((observation) => observation.closed),
      [true, true],
      "both observations were closed",
    );
    for (const socket of sessionSockets) {
      assert.ok(socket.closedWith !== undefined || socket.terminated, "each socket was released");
      for (const reason of socket.closeReasons) {
        assert.ok(
          reasonBytes(reason) <= WS_CLOSE_REASON_LIMIT_BYTES,
          `the outbound reason is ${reasonBytes(reason)} bytes, over the wire limit`,
        );
      }
    }
    assert.ok(
      world.diagnostics.some((message) => message.includes("reconnecting in")),
      "the reconnect the aborted cleanup used to skip is scheduled",
    );
    assert.deepEqual(world.connector.leakedResources, [], "nothing leaked");
  });
});

void test("a socket that never answers its close is terminated within the grace", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await withConnector(async (world) => {
    try {
      await world.openLeg("one", "ignores-close");
      const silent = world.sockets.sockets[1];
      assert.ok(silent !== undefined);

      await world.connector.stop();
      await settle(1);
      context.mock.timers.tick(CLOSE_GRACE_MS - 1);
      assert.equal(silent.terminated, false, "the backstop does not fire before its grace is spent");

      context.mock.timers.tick(1);
      assert.equal(
        silent.terminated,
        true,
        "the backstop released a socket the peer abandoned",
      );
      assert.deepEqual(world.connector.leakedResources, []);
    } finally {
      context.mock.timers.reset();
    }
  });
});

/** A dial that dies before its handshake completes must still reach the code that ends the leg. */
void test("a close delivered before open ends the leg rather than abandoning it", async () => {
  await withConnector(async (world) => {
    world.sockets.control().receive(
      serializeFrame({
        type: "connector.observe.open",
        observationId: "one",
        sessionId: "one",
        paneId: "one",
      }),
    );
    await settle(1);
    world.sockets.latest().remoteClose("the uplink hung up first");
    await settle();

    assert.equal(world.connector.openSessionCount, 0, "the leg is gone");
    assert.ok(
      world.diagnostics.some((message) => message.includes("ended while dialling")),
      "the waiting caller was settled and reported the outcome",
    );
    assert.equal(world.observations.observations.length, 0, "no daemon observation was opened");
  });
});

for (const { cause, reason } of [
  { cause: "refusal", reason: "HTTP 503" },
  { cause: "abort", reason: "dial aborted" },
  { cause: "close", reason: "dial closed before upgrade" },
  { cause: "viewer gone", reason: "viewer gone" },
]) {
  void test(`pre-open ${cause} reports once on control or closes for a departed viewer`, async () => {
    await withConnector(async (world) => {
      world.sockets.control().receive(serializeFrame({
        type: "connector.observe.open", observationId: cause, sessionId: cause, paneId: cause,
      }));
      const session = world.sockets.latest();
      const previousFrames = world.sockets.control().sent.length;
      if (cause === "refusal") session.refuse({ statusCode: 503, refusal: undefined });
      if (cause === "abort") session.fail(new Error("dial aborted"));
      if (cause === "close") session.remoteClose("dial closed before upgrade");
      if (cause === "viewer gone") {
        world.sockets.control().receive(serializeFrame({
          type: "connector.observe.close", observationId: cause,
        }));
        session.fail(new Error("error after viewer departure"));
        session.refuse({ statusCode: 503, refusal: undefined });
      }
      await settle();

      const failures = world.sockets.control().sent.slice(previousFrames)
        .map((text) => parseConnectorFrame(text))
        .filter((frame) => frame.type === "connector.observation.failed");
      assert.equal(failures.length, cause === "viewer gone" ? 0 : 1, cause);
      if (cause !== "viewer gone") assert.match(failures[0]?.reason ?? "", new RegExp(reason, "u"));
      assert.ok(world.diagnostics.some((message) => message.includes(reason)), reason);
      assert.equal(world.connector.openSessionCount, 0);
      assert.equal(world.observations.observations.length, 0);
      if (cause === "viewer gone") {
        assert.equal(world.diagnostics.some((message) =>
          message.includes("dropped: session dial error")), false);
        assert.ok(world.diagnostics.some((message) =>
          message.includes("no longer current") && message.includes("HTTP 503")));
      }
    });
  });
}

const DIAL_TIMEOUT_MS = 4_000;

async function withDialDeadline(run: (world: World, timer: ManualTimer) => Promise<void>): Promise<void> {
  const timer = new ManualTimer();
  await withConnector((world) => run(world, timer), {
    dialDeadlineTimer: timer,
    session: {
      defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
      reobserveBudget: 32, reobserveWindowMs: 60_000, baselineTimeoutMs: 5_000, dialTimeoutMs: DIAL_TIMEOUT_MS,
    },
  });
}

void test("a dial that never opens fails with its reason at the deadline, and the next dial binds", async () => {
  await withDialDeadline(async (world, timer) => {
    const previousFrames = world.sockets.control().sent.length;
    world.sockets.control().receive(serializeFrame({
      type: "connector.observe.open", observationId: "stuck", sessionId: "stuck", paneId: "stuck",
    }));
    await settle(1);
    timer.runDelay(DIAL_TIMEOUT_MS);
    await settle();

    const failures = world.sockets.control().sent.slice(previousFrames)
      .map((text) => parseConnectorFrame(text))
      .filter((frame) => frame.type === "connector.observation.failed");
    assert.deepEqual(failures.map((frame) => frame.reason), ["Pane stream took too long to open"]);
    assert.equal(world.connector.openSessionCount, 0);

    await world.openLeg("stuck");
    assert.equal(world.connector.openSessionCount, 1);
  });
});

void test("a dial that opens in time leaves no deadline to fail the leg later", async () => {
  await withDialDeadline(async (world, timer) => {
    await world.openLeg("healthy");

    assert.equal(timer.countDelay(DIAL_TIMEOUT_MS), 0);
    assert.equal(world.connector.openSessionCount, 1);
  });
});

void test("the dial deadline ends before the sidecar's baseline wait does", () => {
  assert.equal(dialTimeoutWithin(5_000), 4_000);
});

void test("stop releases every leg once, however many times it is called", async () => {
  await withConnector(async (world) => {
    await world.openLeg("one");
    const sessionSocket = world.sockets.sockets[1];
    assert.ok(sessionSocket !== undefined);

    await world.connector.stop();
    await world.connector.stop();
    await settle();

    assert.equal(world.connector.openSessionCount, 0);
    assert.equal(sessionSocket.closeReasons.length, 1, "the leg was released exactly once");
    assert.equal(world.sockets.control().closeReasons.length, 1, "so was the control connection");
  });
});

/**
 * Test contract corrected (CAI-1893): this asserted that a colliding open dials nothing, which used
 * "no second dial" as a proxy for one leg per observation. The proxy also caused silence, and the
 * sidecar waited out its whole baseline on it. The invariant it was protecting is asserted directly.
 */
void test("an observe.open for an observation that already has a leg leaves one leg", async () => {
  await withConnector(async (world) => {
    await world.openLeg("one");
    const firstSession = world.sockets.latest();

    world.sockets.control().receive(
      serializeFrame({
        type: "connector.observe.open",
        observationId: "one",
        sessionId: "one",
        paneId: "one",
      }),
    );
    await settle();

    assert.equal(world.connector.openSessionCount, 1, "one leg carries the observation, not two");
    assert.deepEqual(world.connector.openSessionIds, ["one"]);
    assert.equal(
      firstSession.closeReasons.length,
      1,
      "and the leg the open superseded was released exactly once",
    );
  });
});

/**
 * An observation id names whichever leg carries that target now, so an outcome that belongs to a
 * leg the map has already replaced must be dropped rather than charged to its successor. The
 * schedule is a last-detach and immediate reattach with a baseline still outstanding: the retired
 * leg's rejection arrives after the replacement has been admitted under the same id.
 */
void test("a retired leg's late rejection does not kill the leg that replaced it", async () => {
  await withConnector(async (world) => {
    await world.openLeg("one");
    assert.equal(world.connector.openSessionCount, 1);

    // A fresh baseline is outstanding on the old leg, and nothing will ever answer it.
    world.sockets.control().receive(
      serializeFrame({
        type: "connector.observe.refresh",
        observationId: "one",
        reason: "resubscribe",
      }),
    );
    await settle(1);
    assert.deepEqual(world.connector.openSessionStates, ["bound"], "the old leg is still carried");

    // Both commands land in one turn, which is what the sidecar sends on a last detach followed by
    // an immediate reattach, so the replacement is admitted before the rejection continuation runs.
    world.sockets.control().receive(
      serializeFrame({ type: "connector.observe.close", observationId: "one" }),
    );
    world.sockets.control().receive(
      serializeFrame({
        type: "connector.observe.open",
        observationId: "one",
        sessionId: "one",
        paneId: "one",
      }),
    );
    await settle(1);
    world.sockets.latest().open();
    await settle();
    world.observations.latest().emit({ sequence: 1, full: true });
    await settle();

    assert.equal(world.connector.openSessionCount, 1, "the replacement leg survives");
    assert.deepEqual(
      world.connector.openSessionStates,
      ["bound"],
      "and it is bound, not failed by the leg it replaced",
    );
    const replacementSocket = world.sockets.sockets.at(-1);
    assert.ok(replacementSocket !== undefined);
    assert.equal(
      replacementSocket.closedWith,
      undefined,
      "the replacement's own socket was never released",
    );
    const controlFrames = world.sockets.control().sent;
    assert.equal(
      controlFrames.filter((frame) => frame.includes("connector.observation.failed")).length,
      0,
      "and no failure frame went out to unbind the replacement's bridge on the sidecar",
    );
  });
});
