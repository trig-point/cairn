import assert from "node:assert/strict";
import test from "node:test";
import type WebSocket from "ws";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  parseSidecarFrame,
  type MachineCredential,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import type { UplinkSocket } from "@cairn/connector";
import type { PaneFrame, PaneSourceFailure } from "../src/attach/index.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";
import {
  openUplinkSocket,
  startUplink,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const NODE_A: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const NODE_B: MachineCredential = { nodeId: "node-b", secret: "node-b-secret-value-here" };

type MachineSocket = Readonly<{
  socket: WebSocket;
  received: SidecarToConnectorFrame[];
  send(frame: unknown): void;
}>;

async function dial(
  register: ResourceRegistrar,
  port: number,
  credential: MachineCredential,
  hello: Readonly<{ terminals?: true }> = {},
): Promise<MachineSocket> {
  const socket = await awaitUplinkOperation(
    openUplinkSocket(register, port, machineSubprotocols(credential.secret)),
    `the ${credential.nodeId} uplink socket open`,
  );
  const received: SidecarToConnectorFrame[] = [];
  socket.on("message", (data) => {
    received.push(parseSidecarFrame(decodeSocketText(data)));
  });
  const machineSocket: MachineSocket = {
    socket,
    received,
    send: (frame) => socket.send(JSON.stringify(frame)),
  };
  machineSocket.send({
    type: "connector.hello",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
    ...hello,
  });
  await waitForUplinkCondition(
    () => received.some((frame) => frame.type === "connector.hello.ack"),
    `the hello ack for ${credential.nodeId}`,
  );
  return machineSocket;
}

/** Knowing another machine's observation id must not confer its authority. */
void test("a socket authenticated as one machine cannot bind another machine's observation", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const diagnostics: string[] = [];
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([NODE_A, NODE_B]),
        helloTimeoutMs: 2_000,
        onDiagnostic: (message) => diagnostics.push(message),
      });
      const { port } = server.address();
      const machineA = await dial(register, port, NODE_A);
      // A control connection is the one that carries feed frames, so declare it as such.
      machineA.send({ type: "connector.feed.status", status: "feed-available" });
      await waitForUplinkCondition(
        () => server.open({ nodeId: "node-a", sessionId: "s", paneId: "p" }, 1_024).kind === "opened",
        "node A's control connection",
      );
      return { server, port, machineA, diagnostics };
    },
    async ({ server, port, machineA, diagnostics }) => {
      const opened = server.open(
        { nodeId: "node-a", sessionId: "session-a", paneId: "pane-a" },
        65_536,
      );
      assert.equal(opened.kind, "opened");
      if (opened.kind !== "opened") {
        return;
      }
      const delivered: PaneFrame[] = [];
      opened.source.subscribe((frame) => delivered.push(frame));
      void opened.source.readSnapshot().catch(() => undefined);
      await waitForUplinkCondition(
        () => machineA.received.some((frame) => frame.type === "connector.observe.open"),
        "the observe.open that names node A's observation id",
      );
      const observeOpen = machineA.received.find(
        (frame) => frame.type === "connector.observe.open",
      );
      assert.ok(observeOpen !== undefined && observeOpen.type === "connector.observe.open");
      const victimObservationId = observeOpen.observationId;

      await withBoundedUplinkFixture(
        async (register) => await dial(register, port, NODE_B),
        async (machineB) => {
          let refusal: string | undefined;
          machineB.socket.once("close", (_code, reason) => {
            refusal = reason.toString();
          });
          machineB.send({
            type: "connector.session.bind",
            observationId: victimObservationId,
          });
          machineB.send({
            type: "connector.frame",
            observationEpoch: 1,
            sequence: 1,
            full: true,
            geometry: { width: 80, height: 24 },
            data: Buffer.from("B-INJECTED-INTO-A").toString("base64"),
          });
          // The refusal close is the observable end of both frames, so waiting for it is what a
          // fixed sleep was approximating.
          await waitForUplinkCondition(
            () => refusal !== undefined,
            "the refusal of the foreign bind",
          );

          assert.deepEqual(
            delivered.map((frame) => Buffer.from(frame.bytes).toString("utf8")),
            [],
            "no frame from the foreign machine reaches node A's observation",
          );
          assert.ok(refusal !== undefined, "the foreign bind is refused loudly rather than ignored");
          assert.equal(refusal, "observation on another machine");
          assert.equal(
            diagnostics.some((message) =>
              message.includes(
                `machine node-b may not bind observation ${victimObservationId}, which machine node-a owns`,
              )),
            true,
            "machine and observation details remain in the server diagnostic",
          );
        },
      );
    },
  );
});

type MemoryLeg = Readonly<{
  socket: UplinkSocket;
  received: SidecarToConnectorFrame[];
  closes: string[];
  send(frame: unknown): void;
}>;

/** A raw leg on the in-memory transport, so every frame arrives in the order the test sends it. */
function memoryLeg(wire: ReturnType<typeof memoryUplink>): MemoryLeg {
  const socket = wire.dialRawLeg(NODE_A.secret);
  assert.ok(socket !== undefined, "the memory transport admits the dial");
  const received: SidecarToConnectorFrame[] = [];
  const closes: string[] = [];
  socket.onMessage((text) => received.push(parseSidecarFrame(text)));
  socket.onClose((close) => closes.push(close.reason));
  const leg: MemoryLeg = { socket, received, closes, send: (frame) => socket.send(JSON.stringify(frame)) };
  leg.send({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 });
  return leg;
}

function paneFrame(observationEpoch: number, sequence: number, full: boolean, text: string): object {
  return {
    type: "connector.frame", observationEpoch, sequence, full,
    geometry: { width: 80, height: 24 }, data: Buffer.from(text).toString("base64"),
  };
}

function observeOpens(control: MemoryLeg): string[] {
  return control.received.flatMap((frame) => frame.type === "connector.observe.open" ? [frame.observationId] : []);
}

async function memoryUplinkServer(diagnostics: string[]) {
  const wire = memoryUplink((secret) => secret === NODE_A.secret ? NODE_A.nodeId : undefined);
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000, verifier: new StaticMachineRegistry([NODE_A]),
    transportFactory: wire.transportFactory, onDiagnostic: (message) => diagnostics.push(message),
  });
  const control = memoryLeg(wire);
  control.send({ type: "connector.feed.status", status: "feed-available" });
  assert.ok(server.hasControlLeg(NODE_A.nodeId));
  const opened = server.open({ nodeId: NODE_A.nodeId, sessionId: "session-a", paneId: "pane-a" }, 65_536);
  assert.ok(opened.kind === "opened");
  return { wire, server, control, source: opened.source, ring: opened.ring };
}

void test("each open of a pane gets a fresh observation id, so the old leg's late events miss the new one", async () => {
  const diagnostics: string[] = [];
  const { wire, server, control, source, ring } = await memoryUplinkServer(diagnostics);
  try {
    const firstFrames: PaneFrame[] = [];
    const stopFirst = source.subscribe((frame) => firstFrames.push(frame));
    const firstSnapshot = source.readSnapshot();
    const firstId = observeOpens(control).at(-1);
    assert.ok(firstId !== undefined);
    const oldLeg = memoryLeg(wire);
    oldLeg.send({ type: "connector.session.bind", observationId: firstId });
    oldLeg.send(paneFrame(1, 1, true, "FIRST"));
    const firstBaseline = await firstSnapshot;
    assert.equal(firstBaseline.observationEpoch, 1);
    assert.equal(ring.rebaseline(firstBaseline, "resubscribe").kind, "admitted");
    const firstPaneEpoch = ring.nextEpoch();
    stopFirst();
    assert.ok(control.received.some((frame) => frame.type === "connector.observe.close" && frame.observationId === firstId));

    const frames: PaneFrame[] = [];
    const failures: PaneSourceFailure[] = [];
    source.subscribe((frame) => frames.push(frame), (failure) => failures.push(failure));
    const secondSnapshot = source.readSnapshot();
    const secondId = observeOpens(control).at(-1);
    assert.ok(secondId !== undefined);
    assert.notEqual(secondId, firstId, "the reopen names a new observation");
    const liveLeg = memoryLeg(wire);
    liveLeg.send({ type: "connector.session.bind", observationId: secondId });

    const lateLeg = memoryLeg(wire);
    lateLeg.send({ type: "connector.session.bind", observationId: firstId });
    control.send({ type: "connector.observation.failed", observationId: firstId, reason: "the old leg failed late" });
    oldLeg.socket.close(1000, "old leg gone");
    assert.deepEqual(lateLeg.closes, ["observation closed"], "a late bind of the old id closes only that leg");
    assert.deepEqual(control.closes, [], "a late failure of the old id leaves the control leg up");
    assert.deepEqual(liveLeg.closes, []);
    assert.deepEqual(failures, [], "no stale event fails the live observation");

    liveLeg.send(paneFrame(1, 1, true, "SECOND"));
    const baseline = await secondSnapshot;
    assert.equal(Buffer.from(baseline.bytes).toString("utf8"), "SECOND", "epoch one of the new id is fresh");
    assert.equal(ring.rebaseline(baseline, "resubscribe").kind, "admitted");
    assert.ok(ring.nextEpoch() > firstPaneEpoch, "the browser epoch survives observation replacement");
    liveLeg.send(paneFrame(1, 2, false, "-live"));
    assert.deepEqual(frames.map((frame) => Buffer.from(frame.bytes).toString("utf8")), ["SECOND", "-live"]);
  } finally {
    await server.close();
  }
});

void test("a bind received between close and reopen cannot fail the pending replacement", async () => {
  const { wire, server, control, source } = await memoryUplinkServer([]);
  try {
    const stopFirst = source.subscribe(() => {});
    const firstSnapshot = source.readSnapshot();
    void firstSnapshot.catch(() => {});
    const firstId = observeOpens(control).at(-1);
    assert.ok(firstId !== undefined);
    stopFirst();

    const lateLeg = memoryLeg(wire);
    lateLeg.send({ type: "connector.session.bind", observationId: firstId });
    assert.deepEqual(lateLeg.closes, ["observation closed"]);
    const failures: PaneSourceFailure[] = [];
    source.subscribe(() => {}, failure => failures.push(failure));
    const secondSnapshot = source.readSnapshot();
    void secondSnapshot.catch(() => {});
    const secondId = observeOpens(control).at(-1);
    assert.ok(secondId !== undefined);
    assert.notEqual(secondId, firstId);
    lateLeg.socket.close(1000, "old leg gone before the new leg binds");
    assert.equal(failures.length, 0, failures[0]?.reason);

    const liveLeg = memoryLeg(wire);
    liveLeg.send({ type: "connector.session.bind", observationId: secondId });
    liveLeg.send(paneFrame(1, 1, true, "SECOND"));
    assert.equal(Buffer.from((await secondSnapshot).bytes).toString(), "SECOND");
  } finally {
    await server.close();
  }
});

void test("a snapshot settles only on a full frame newer than the epoch it was requested at", async () => {
  const diagnostics: string[] = [];
  const { wire, server, control, source } = await memoryUplinkServer(diagnostics);
  try {
    const frames: PaneFrame[] = [];
    source.subscribe((frame) => frames.push(frame));
    const opening = source.readSnapshot();
    const leg = memoryLeg(wire);
    leg.send({ type: "connector.session.bind", observationId: observeOpens(control).at(-1) });
    leg.send(paneFrame(3, 1, true, "EPOCH-3"));
    await opening;

    const refresh = source.readSnapshot();
    assert.ok(control.received.some((frame) => frame.type === "connector.observe.refresh"));
    leg.send(paneFrame(3, 2, true, "OLD-FULL"));
    leg.send(paneFrame(4, 1, true, "EPOCH-4"));
    assert.equal(Buffer.from((await refresh).bytes).toString("utf8"), "EPOCH-4",
      "a full frame from the epoch the refresh replaces does not settle it");
    leg.send(paneFrame(4, 2, false, "+diff"));
    assert.deepEqual(
      frames.map((frame) => Buffer.from(frame.bytes).toString("utf8")),
      ["EPOCH-3", "OLD-FULL", "EPOCH-4", "+diff"],
      "later valid frames still flow to the subscriber",
    );
  } finally {
    await server.close();
  }
});

void test("a terminal's observation is opened again at its last size", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([NODE_A]), helloTimeoutMs: 2_000,
      });
      const machine = await dial(register, server.address().port, NODE_A, { terminals: true });
      machine.send({ type: "connector.feed.status", status: "feed-available" });
      const target = { nodeId: "node-a", sessionId: "terminal:one", paneId: "p", expectedTerminalId: "term-a" };
      await waitForUplinkCondition(() => server.open(target, 65_536).kind === "opened", "the control connection");
      return { server, machine, target };
    },
    async ({ server, machine, target }) => {
      const opened = server.open(target, 65_536);
      assert.ok(opened.kind === "opened");
      const opens = () => machine.received.flatMap((frame) => frame.type === "connector.observe.open" ? [frame] : []);
      const failures: PaneSourceFailure[] = [];
      opened.source.subscribe(() => undefined, (failure) => failures.push(failure));
      void opened.source.readSnapshot().catch(() => undefined);
      await waitForUplinkCondition(() => opens().length === 1, "the first observe.open");
      server.resizeObservation(target, { width: 90, height: 20 });
      machine.send({ type: "connector.observation.failed", observationId: opens()[0]!.observationId, reason: "leg went" });
      await waitForUplinkCondition(() => failures.length === 1, "the failure");
      void opened.source.readSnapshot().catch(() => undefined);
      await waitForUplinkCondition(() => opens().length === 2, "the second observe.open");
      assert.deepEqual(opens().map((frame) => frame.geometry), [undefined, { width: 90, height: 20 }]);
    },
  );
});
