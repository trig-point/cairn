import assert from "node:assert/strict";
import test from "node:test";
import type { WebSocket } from "ws";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorToSidecarFrame,
  type MachineCredential,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { attachPane, type PaneStreamMessage } from "../src/attach/index.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import type { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import {
  openUplinkSocket,
  riggedResources,
  startUplink,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };

type RawLeg = Readonly<{
  socket: WebSocket;
  received: SidecarToConnectorFrame[];
  receivedWire: string[];
  closed: () => boolean;
  send(frame: ConnectorToSidecarFrame): void;
}>;

type UplinkServerInternals = {
  machineFeedSource(nodeId: string): unknown;
};

type MachineFeedSourceObservation = Readonly<{
  calls(): number;
  restore(): void;
}>;

function observeMachineFeedSource(
  server: ConnectorUplinkServer,
): MachineFeedSourceObservation {
  const internals = server as unknown as UplinkServerInternals;
  const originalMachineFeedSource = internals.machineFeedSource.bind(server);
  let callCount = 0;
  internals.machineFeedSource = (nodeId) => {
    callCount += 1;
    return originalMachineFeedSource(nodeId);
  };
  return {
    calls: () => callCount,
    restore: () => {
      internals.machineFeedSource = originalMachineFeedSource;
    },
  };
}

/**
 * A connector leg the test drives frame by frame, including the frames a well-behaved connector
 * never sends. The role rules can only be exercised by a client willing to break them.
 */
async function rawLeg(register: ResourceRegistrar, port: number): Promise<RawLeg> {
  const socket = await awaitUplinkOperation(
    openUplinkSocket(register, port, machineSubprotocols(CREDENTIAL.secret)),
    "role test uplink socket open",
  );
  const received: SidecarToConnectorFrame[] = [];
  const receivedWire: string[] = [];
  let isClosed = false;
  socket.on("message", (data) => {
    const text = decodeSocketText(data);
    receivedWire.push(text);
    received.push(parseSidecarFrame(text));
  });
  socket.on("close", () => {
    isClosed = true;
  });
  socket.on("error", () => {
    isClosed = true;
  });
  const leg: RawLeg = {
    socket,
    received,
    receivedWire,
    closed: () => isClosed,
    send: (frame) => socket.send(serializeFrame(frame)),
  };
  leg.send({
    type: "connector.hello",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
  });
  return leg;
}

function fullFrame(observationEpoch: number, sequence: number, text: string) {
  return {
    type: "connector.frame",
    observationEpoch,
    sequence,
    full: true,
    geometry: { width: 120, height: 40 },
    data: Buffer.from(text).toString("base64"),
  } as const;
}

type Rig = Awaited<ReturnType<typeof riggedUplink>>;

async function riggedUplink() {
  const diagnostics: string[] = [];
  const rigged = await awaitUplinkOperation(
    riggedResources(async (register) => {
    const server = await startUplink(register, {
      bindHost: "127.0.0.1",
      port: 0,
      verifier: new StaticMachineRegistry([CREDENTIAL]),
      helloTimeoutMs: 2_000,
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const port = server.address().port;
    const openLeg = async (): Promise<RawLeg> => await rawLeg(register, port);
    const control = await awaitUplinkOperation(openLeg(), "role test control leg open");
    control.send({ type: "connector.feed.status", status: "feed-available" });
    await waitForUplinkCondition(
      () =>
        server.open({ nodeId: "node-a", sessionId: "probe", paneId: "probe" }, 1_024).kind
          === "opened",
      "the control connection to register",
    );
    return { server, port, control, leg: openLeg, diagnostics };
    }),
    "role test fixture setup",
  );
  return { ...rigged.value, close: rigged.release };
}

type Attachment = Readonly<{
  observationId: string;
  received: PaneStreamMessage[];
  close(): void;
}>;

/** Attaches a pane and returns the observation id the sidecar asked the connector to open. */
async function attachedObservation(
  rig: Rig,
  sessionId: string,
  paneId: string,
  requestId: string,
  session: RawLeg,
): Promise<Attachment> {
  const opened = rig.server.open({ nodeId: "node-a", sessionId, paneId }, 524_288);
  if (opened.kind !== "opened") {
    throw new Error("the pane source refused to open");
  }
  const opensBefore = rig.control.received.filter(
    (frame) => frame.type === "connector.observe.open",
  ).length;
  const received: PaneStreamMessage[] = [];
  const attachment = attachPane(
    opened.source,
    opened.ring,
    {
      send: (message) => {
        received.push(message);
      },
      close: () => undefined,
    },
    {
      paneId,
      requestId,
      maxQueueBytes: 262_144,
      stalledSendTimeoutMs: 5_000,
      rebaselineTimeoutMs: 5_000,
    },
  );
  await waitForUplinkCondition(
    () =>
      rig.control.received.filter((frame) => frame.type === "connector.observe.open").length
      > opensBefore,
    `the observe.open for ${paneId}`,
  );
  const opens = rig.control.received.filter((frame) => frame.type === "connector.observe.open");
  const observeOpen = opens.at(-1);
  if (observeOpen === undefined || observeOpen.type !== "connector.observe.open") {
    throw new Error("no observe.open reached the control leg");
  }
  const observationId = observeOpen.observationId;
  session.send({ type: "connector.session.bind", observationId });
  session.send(fullFrame(1, 0, `BASELINE-${paneId}`));
  const handle = await awaitUplinkOperation(attachment, `role test attachment for ${paneId}`);
  await waitForUplinkCondition(
    () => received.some((message) => message.type === "pane.snapshot"),
    `the baseline for ${paneId}`,
  );
  return { observationId, received, close: () => handle.close() };
}

void test("self revoke rejects session legs before duplicates and correlates one control request", async () => {
  const rig = await riggedUplink();
  let calls = 0;
  try {
    rig.server.useSelfRevokeHandler((request) => Promise.resolve().then(() => {
      calls += 1;
      assert.equal(request.nodeId, CREDENTIAL.nodeId);
      assert.equal(request.credentialGeneration, 0);
      request.reply({ kind: "refused", reason: "self" });
    }));
    const session = await rig.leg();
    const attachment = await attachedObservation(rig, "revoke-session", "revoke-pane", "attach-revoke", session);
    const replies = (leg: RawLeg) => leg.received.filter((frame) => frame.type === "connector.revoke.self.reply");
    session.send({ type: "connector.revoke.self", requestId: "session-revoke" });
    session.send({ type: "connector.revoke.self", requestId: "session-revoke" });
    await waitForUplinkCondition(() => replies(session).length === 2, "session revoke replies");
    assert.ok(replies(session).every((frame) => frame.result.kind === "refused" && frame.result.reason === "session-leg"));
    rig.control.send({ type: "connector.revoke.self", requestId: "control-revoke" });
    await waitForUplinkCondition(() => replies(rig.control).length === 1, "control revoke reply");
    rig.control.send({ type: "connector.revoke.self", requestId: "control-revoke" });
    await waitForUplinkCondition(() => replies(rig.control).length === 2, "duplicate revoke reply");
    assert.deepEqual(replies(rig.control).map((frame) => [frame.requestId, frame.result]), [
      ["control-revoke", { kind: "refused", reason: "self" }],
      ["control-revoke", { kind: "refused", reason: "duplicate-request" }],
    ]);
    assert.equal(calls, 1);
    attachment.close();
  } finally { await rig.close(); }
});

void test("an unassigned leg's missing bind is refused without becoming control", async () => {
  const diagnostics: string[] = [];
  const rigged = await awaitUplinkOperation(
    riggedResources(async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
        onDiagnostic: (message) => diagnostics.push(message),
      });
      const leg = await rawLeg(register, server.address().port);
      const feedSourceObservation = observeMachineFeedSource(server);
      return { server, leg, feedSourceObservation };
    }),
    "missing bind fixture setup",
  );
  try {
    await waitForUplinkCondition(
      () => rigged.value.leg.received.some((frame) => frame.type === "connector.hello.ack"),
      "missing bind hello acknowledgement",
    );
    const secretObservationId = "/private/secret";
    let closeReason: string | undefined;
    rigged.value.leg.socket.on("close", (_closeCode, reason) => {
      closeReason = reason.toString();
    });
    rigged.value.leg.send({ type: "connector.session.bind", observationId: secretObservationId });
    await waitForUplinkCondition(() => rigged.value.leg.closed(), "missing bind refusal");
    if (closeReason === undefined) {
      throw new Error("missing bind refusal did not report a close reason");
    }
    assert.equal(closeReason, "unknown observation");
    assert.doesNotMatch(
      [...rigged.value.leg.receivedWire, closeReason].join("\n"),
      /\/private\/secret/u,
      "the observation id never crosses back to the connector",
    );
    assert.equal(
      rigged.value.feedSourceObservation.calls(),
      0,
      "a refused bind does not create or use a machine feed source",
    );
    assert.equal(
      rigged.value.server.open({ nodeId: CREDENTIAL.nodeId, sessionId: "unassigned", paneId: "pane" }, 1_024).kind,
      "unavailable",
      "the refused leg never registers a control connection",
    );
    assert.equal(
      diagnostics.some((message) => message.includes(`no observation ${secretObservationId} to bind`)),
      true,
      "the observation id remains available only to server diagnostics",
    );
  } finally {
    rigged.value.feedSourceObservation.restore();
    await awaitUplinkOperation(rigged.release(), "missing bind fixture cleanup");
  }
});
