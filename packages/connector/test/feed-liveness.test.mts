import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  serializeFrame,
  type FeedSourceLifecycle,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { FleetConnector } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSockets, type FakeSocketWorld } from "./support/fake-socket.mts";
import { ManualTimer } from "./support/manual-timer.mts";

const CREDENTIAL: MachineCredential = {
  nodeId: "feed-liveness-node",
  secret: "feed-liveness-node-secret-value",
};
const FEED_DEADLINE_MS = 20_000;
const RECONNECT_DELAY_MS = 1;
const ADMISSION_FRAME = serializeFrame({
  type: "connector.hello.ack",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  nodeId: CREDENTIAL.nodeId,
  fence: 0,
});

type Harness = Readonly<{
  connector: FleetConnector;
  world: FakeSocketWorld;
  timer: ManualTimer;
  diagnostics: string[];
  /** The lifecycle of the connector's current feed subscription, which the test opens by hand. */
  feedLifecycle: () => FeedSourceLifecycle | undefined;
}>;

function harness(): Harness {
  const world = fakeSockets();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  let lifecycle: FeedSourceLifecycle | undefined;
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
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: {
      nodeId: CREDENTIAL.nodeId,
      subscribe: (_listener, subscribedLifecycle) => {
        lifecycle = subscribedLifecycle;
        return () => undefined;
      },
    },
    reconnectInitialDelayMs: RECONNECT_DELAY_MS,
    reconnectMaxDelayMs: RECONNECT_DELAY_MS,
    feedFirstFrameDeadlineMs: FEED_DEADLINE_MS,
    feedDeadlineTimer: timer,
    reconnectDelayTimer: timer,
    socketFactory: world.factory,
    onDiagnostic: (message) => diagnostics.push(message),
    observationFactory: fakeObservations().factory,
  });
  return { connector, world, timer, diagnostics, feedLifecycle: () => lifecycle };
}

void test("an admitted control link whose feed never starts is closed and redialled at the deadline", async () => {
  const { connector, world, timer, diagnostics } = harness();
  try {
    connector.start();
    world.control().open();
    world.control().receive(ADMISSION_FRAME);

    timer.runDelay(FEED_DEADLINE_MS);

    assert.deepEqual(world.control().closeReasons, ["the local feed never started on this leg"]);
    assert.ok(diagnostics.includes(
      `connector control connection was admitted but the local feed sent nothing within ${String(FEED_DEADLINE_MS)} ms; redialling`,
    ));
    // The fake peer answers the close on a microtask, which schedules the redial.
    await Promise.resolve();
    timer.runDelay(RECONNECT_DELAY_MS);
    assert.equal(world.sockets.length, 2, "the closed link entered the reconnect path");
  } finally {
    await connector.stop();
  }
});
