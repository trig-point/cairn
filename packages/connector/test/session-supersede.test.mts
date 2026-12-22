import assert from "node:assert/strict";
import test from "node:test";
import { FleetConnector } from "../src/index.ts";
import {
  CONNECTOR_PROTOCOL_VERSION,
  serializeFrame,
  singleUseObservationId,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket, type FakeSocket } from "./support/fake-socket.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const OBSERVATION_ID = "observation-1";


async function settle(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

/**
 * A resize that lands before the first baseline is the same act as one that lands after it: the
 * newer re-observe holds the baseline and its own timeout, so the leg is recovering, not dead.
 */
void test("a resize before the first baseline keeps the session and its replacement observation", async () => {
  const dialled: FakeSocket[] = [];
  const world = fakeObservations();
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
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
      maxPendingFrames: 64,
      maxPendingBytes: 65_536,
      reobserveBudget: 8,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 5_000,
    },
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => {
      const socket = fakeSocket();
      dialled.push(socket);
      return socket;
    },
    observationFactory: world.factory,
  });
  try {
    connector.start();
    const control = dialled[0];
    assert.ok(control !== undefined);
    control.open();
    control.receive(
      serializeFrame({
        type: "connector.hello.ack",
        protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId,
        fence: 0,
      }),
    );
    control.receive(
      serializeFrame({
        type: "connector.observe.open",
        observationId: OBSERVATION_ID,
        sessionId: "session-a",
        paneId: "w0P:p1",
      }),
    );
    const session = dialled[1];
    assert.ok(session !== undefined, "the observe.open dials this session's own leg");
    session.open();
    await settle();
    assert.equal(world.observations.length, 1, "the daemon observation is open");

    // The resize arrives while the first baseline is still outstanding.
    control.receive(
      serializeFrame({
        type: "connector.observe.resize",
        observationId: OBSERVATION_ID,
        geometry: { width: 100, height: 30 },
      }),
    );
    await settle();
    assert.equal(world.observations.length, 2, "the resize re-observes at the new geometry");
    world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("RESIZED-BASELINE") });
    await settle();

    assert.equal(connector.openSessionCount, 1, "the session survives its own resize");
    assert.equal(session.closedWith, undefined, "the replacement leg is not closed");
    const failures = control.sent.filter((text) => text.includes("connector.observation.failed"));
    assert.deepEqual(failures, [], "a supersede is not a failure to report");
    const frames = session.sent.filter((text) => text.includes("connector.frame"));
    assert.equal(frames.length, 1, "the resize's baseline reaches the sidecar");
  } finally {
    await connector.stop();
  }
});

function supersedeConnector(dialled: FakeSocket[], world: ReturnType<typeof fakeObservations>,
  extra: Partial<ConstructorParameters<typeof FleetConnector>[0]> = {}): FleetConnector {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: CREDENTIAL,
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 64,
      maxPendingBytes: 65_536,
      reobserveBudget: 8,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 5_000,
    },
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => {
      const socket = fakeSocket();
      dialled.push(socket);
      return socket;
    },
    observationFactory: world.factory,
    ...extra,
  });
}

function openControl(dialled: FakeSocket[], open: { expectedTerminalId?: string } = {}): FakeSocket {
  const control = dialled[0];
  assert.ok(control !== undefined);
  control.open();
  control.receive(serializeFrame({
    type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
  }));
  control.receive(serializeFrame({
    type: "connector.observe.open", observationId: OBSERVATION_ID, sessionId: "session-a", paneId: "w0P:p1", ...open,
  }));
  return control;
}

void test("resizes that arrive while a leg dials open one observation at the newest geometry", async () => {
  const dialled: FakeSocket[] = [];
  const world = fakeObservations();
  const connector = supersedeConnector(dialled, world);
  try {
    connector.start();
    const control = openControl(dialled);
    for (const geometry of [{ width: 90, height: 20 }, { width: 100, height: 30 }]) {
      control.receive(serializeFrame({ type: "connector.observe.resize", observationId: OBSERVATION_ID, geometry }));
    }
    control.receive(serializeFrame({ type: "connector.observe.refresh", observationId: OBSERVATION_ID, reason: "resubscribe" }));
    await settle();
    assert.equal(world.observations.length, 0, "nothing observes the daemon before the leg opens");
    const session = dialled[1];
    assert.ok(session !== undefined);
    session.open();
    await settle();
    assert.deepEqual(world.observations.map((observation) => observation.geometry), [{ width: 100, height: 30 }]);
    world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("NEWEST") });
    await settle();
    assert.equal(session.sent.filter((text) => text.includes("connector.frame")).length, 1);
    assert.deepEqual(control.sent.filter((text) => text.includes("connector.observation.failed")), []);
  } finally {
    await connector.stop();
  }
});

void test("a session socket that closes after opening but before its baseline reports the failure", async () => {
  const dialled: FakeSocket[] = [];
  const world = fakeObservations();
  const connector = supersedeConnector(dialled, world);
  try {
    connector.start();
    const control = openControl(dialled);
    const session = dialled[1];
    assert.ok(session !== undefined);
    session.open();
    await settle();
    assert.equal(world.observations.length, 1, "the leg is open and waiting on its baseline");
    session.remoteClose("sidecar went away");
    await settle();
    const failures = control.sent.filter((text) => text.includes("connector.observation.failed"));
    assert.equal(failures.length, 1, "the sidecar is told once so its snapshot settles");
    assert.ok(failures[0]?.includes(OBSERVATION_ID));
    assert.equal(connector.openSessionCount, 0);
    assert.equal(world.latest().closed, true, "the daemon observation is released");
  } finally {
    await connector.stop();
  }
});

function frameEpochs(socket: FakeSocket): number[] {
  return socket.sent.flatMap((text) => {
    const frame = JSON.parse(text) as Readonly<{ type?: string; observationEpoch?: number }>;
    return frame.type === "connector.frame" && frame.observationEpoch !== undefined ? [frame.observationEpoch] : [];
  });
}

void test("a legacy observation id keeps its epoch across single-use closes, and a single-use id keeps none", async () => {
  const dialled: FakeSocket[] = [];
  const world = fakeObservations();
  const connector = supersedeConnector(dialled, world);
  connector.start();
  const control = openControl(dialled);
  const open = (observationId: string): void => control.receive(serializeFrame({
    type: "connector.observe.open", observationId, sessionId: "session-a", paneId: "w0P:p1",
  }));
  const close = (observationId: string): void => control.receive(serializeFrame({ type: "connector.observe.close", observationId }));
  const baselineEpoch = async (): Promise<number | undefined> => {
    const session = dialled.at(-1);
    assert.ok(session !== undefined);
    session.open();
    await settle();
    world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("BASELINE") });
    await settle();
    return frameEpochs(session).at(-1);
  };
  const singleUse = singleUseObservationId("pane-target", 1);
  try {
    assert.equal(await baselineEpoch(), 1);
    close(OBSERVATION_ID);
    open(singleUse);
    assert.equal(await baselineEpoch(), 1);
    close(singleUse);
    open(OBSERVATION_ID);
    assert.equal(await baselineEpoch(), 2, "an older sidecar's same-id reopen continues the epoch");
    close(OBSERVATION_ID);

    // Reopening the marked ID makes any mistakenly retained epoch visible on the wire.
    open(singleUse);
    assert.equal(await baselineEpoch(), 1, "a closed single-use id left no epoch behind");
  } finally {
    await connector.stop();
  }
});

void test("observe.open for a pane whose terminal_id changed fails without observing, and hello flags terminal support", async () => {
  const dialled: FakeSocket[] = [];
  const world = fakeObservations();
  const connector = supersedeConnector(dialled, world, {
    daemonClient: { request: () => Promise.resolve({ pane: { terminal_id: "term-b" } }) },
  });
  try {
    connector.start();
    const control = openControl(dialled, { expectedTerminalId: "term-a" });
    const hello = JSON.parse(control.sent[0]!) as { terminals?: true; capabilities?: string[] };
    assert.equal(hello.terminals, true);
    assert.deepEqual(hello.capabilities?.filter((name) => name.startsWith("terminal.")), []);
    const session = dialled[1];
    assert.ok(session !== undefined);
    session.open();
    await settle();
    assert.equal(world.observations.length, 0);
    assert.equal(control.sent.filter((text) => text.includes("connector.observation.failed")).length, 1);
  } finally {
    await connector.stop();
  }
});
