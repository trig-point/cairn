import assert from "node:assert/strict";
import test from "node:test";
import { FleetConnector } from "../src/index.ts";
import { parseConnectorFrame, serializeFrame } from "@cairn/contract/fleet";
import { fakeObservations, type FakeObservationWorld } from "./support/fake-observation.mts";
import { fakeSockets, type FakeSocket, type FakeSocketWorld } from "./support/fake-socket.mts";
import { settle } from "./support/settle.mts";

const CREDENTIAL = { nodeId: "node-a", secret: "node-a-secret-value-here" } as const;

type ReadmitWorld = Readonly<{
  connector: FleetConnector;
  sockets: FakeSocketWorld;
  observations: FakeObservationWorld;
  /** One observe.open on the connector's current control link, through to its first frame. */
  openObservation(observationId: string): Promise<FakeSocket>;
}>;

function buildConnector(sockets: FakeSocketWorld, observations: FakeObservationWorld): FleetConnector {
  return new FleetConnector({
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
    socketFactory: sockets.factory,
    observationFactory: observations.factory,
  });
}

/** The observation epochs a session leg reported, in the order the sidecar would receive them. */
function epochsOn(socket: FakeSocket): number[] {
  return socket.sent
    .map((frameText) => parseConnectorFrame(frameText))
    .filter((frame) => frame.type === "connector.frame")
    .map((frame) => frame.observationEpoch);
}

async function withReadmitWorld(run: (world: ReadmitWorld) => Promise<void>): Promise<void> {
  const sockets = fakeSockets();
  const observations = fakeObservations();
  const connector = buildConnector(sockets, observations);
  connector.start();
  sockets.control().open();
  const world: ReadmitWorld = {
    connector,
    sockets,
    observations,
    openObservation: async (observationId) => {
      sockets.control().receive(serializeFrame({
        type: "connector.observe.open",
        observationId,
        sessionId: observationId,
        paneId: observationId,
      }));
      await settle(1);
      const sessionSocket = sockets.latest();
      sessionSocket.open();
      await settle();
      observations.latest().emit({ sequence: 1, full: true });
      await settle();
      return sessionSocket;
    },
  };
  try {
    await run(world);
  } finally {
    await connector.stop();
  }
}

/**
 * What the sidecar does after an uplink reconnect: it opens the pane again under the observation id
 * it already holds. The old leg is gone with the old control link, so this has to bind a new one.
 */
void test("an observe.open after the control link is replaced opens a leg at a greater epoch", async () => {
  await withReadmitWorld(async (world) => {
    const firstSession = await world.openObservation("pane-a");
    assert.deepEqual(epochsOn(firstSession), [1], "the first leg delivers its baseline at epoch 1");

    world.sockets.control().remoteClose("the uplink went");
    await settle();
    const replacementControl = world.sockets.latest();
    replacementControl.open();
    await settle();

    const secondSession = await world.openObservation("pane-a");

    assert.notEqual(secondSession, firstSession, "the readmitted machine dials a new session leg");
    assert.deepEqual(
      epochsOn(secondSession),
      [2],
      "the epoch advances past the one the retired leg reached",
    );
    assert.equal(world.observations.observations.length, 2, "a fresh daemon observation is opened");
  });
});

/**
 * The premise the sidecar's frame ring rests on: epochs are numbered within one connector process,
 * so a replacement process starts again at one and a ring that kept the old floor refuses it.
 */

/**
 * The sidecar opens an observation id only when it holds no live observation for it, so a leg still
 * in this book is stale. Answering nothing left the sidecar waiting out its baseline (CAI-1893).
 */
void test("an observe.open for an observation that still has a leg supersedes it", async () => {
  await withReadmitWorld(async (world) => {
    const firstSession = await world.openObservation("pane-a");
    assert.deepEqual(epochsOn(firstSession), [1], "the first leg delivers its baseline at epoch 1");
    assert.deepEqual(world.connector.openSessionIds, ["pane-a"]);

    const secondSession = await world.openObservation("pane-a");

    assert.notEqual(secondSession, firstSession, "the colliding open dials a new session leg");
    assert.deepEqual(
      epochsOn(secondSession),
      [2],
      "and answers it with a baseline rather than with silence",
    );
    assert.equal(world.observations.observations.length, 2, "a fresh daemon observation is opened");
    assert.deepEqual(
      world.connector.openSessionIds,
      ["pane-a"],
      "with one leg for the observation, not two",
    );
  });
});
