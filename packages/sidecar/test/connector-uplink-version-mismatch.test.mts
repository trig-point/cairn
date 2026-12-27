import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebSocket } from "ws";
import { SIDECAR_AUTH_SUBPROTOCOL, type AgentFeedStatusMessage } from "@cairn/contract";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { runClientHello } from "../src/handshake/hello.ts";
import { VersionMismatchError } from "../src/handshake/protocol.ts";
import { closeTestSidecar, openWebSocket, sidecarConfig, startTestSidecar, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { MachineReports, type MachineReport } from "../src/machine-reports.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import type { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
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

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const PLANE_BUILD = "0123456789abcdef0123456789abcdef01234567";
const CONNECTOR_BUILD = "fedcba9876543210fedcba9876543210fedcba98";
const OTHER_VERSION = CONNECTOR_PROTOCOL_VERSION + 1;

function hello(protocolVersion: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "connector.hello",
    protocolVersion,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
    ...extra,
  };
}

type Fleet = Readonly<{
  server: ConnectorUplinkServer;
  consumer: FeedConsumer;
  statuses: AgentFeedStatusMessage[];
  agentStates: unknown[];
  diagnostics: string[];
  /** The machine's report now, and as a host started on the same file reads it. */
  reported: () => Promise<Readonly<{ now: MachineReport | undefined; afterRestart: MachineReport | undefined }>>;
  dial: () => Promise<Leg>;
}>;

type Leg = Readonly<{
  send: (frame: unknown) => void;
  drop: () => void;
  closed: Promise<Readonly<{ code: number; reason: string }>>;
  received: Record<string, unknown>[];
}>;

async function startFleet(register: ResourceRegistrar): Promise<Fleet> {
  const diagnostics: string[] = [];
  const folder = mkdtempSync(join(tmpdir(), "machine-reports-"));
  const openReports = () => new MachineReports({ path: join(folder, "reports.json"), admittedGeneration: () => 0, onDiagnostic: (message) => { diagnostics.push(message); } });
  const reports = openReports();
  register(async () => {
    await reports.written();
    rmSync(folder, { recursive: true, force: true });
  });
  const reported = async () => {
    await reports.written();
    return { now: reports.read(CREDENTIAL.nodeId), afterRestart: openReports().read(CREDENTIAL.nodeId) };
  };
  const server = await startUplink(register, {
    saveMachineReport: (nodeId, generation, report) => reports.record(nodeId, generation, report),
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([CREDENTIAL]),
    helloTimeoutMs: 2_000,
    build: PLANE_BUILD,
    onDiagnostic: (message) => {
      diagnostics.push(message);
    },
  });
  const consumer = new FeedConsumer([server.feedSourceFor(CREDENTIAL.nodeId)], {
    heartbeatSilenceMs: 30_000,
    actionCapabilitiesFor: (nodeId) => server.actionCapabilitiesFor(nodeId),
  });
  server.useFeedConsumer(consumer);
  register(() => {
    consumer.close();
  });
  const statuses: AgentFeedStatusMessage[] = [];
  const agentStates: unknown[] = [];
  consumer.subscribe((attributed) => {
    if (attributed.message.type === "agent.feed.status") {
      statuses.push(attributed.message);
    } else if (attributed.message.type === "agent.state") {
      agentStates.push(attributed.message);
    }
  });
  const dial = async (): Promise<Leg> => {
    const socket: WebSocket = await awaitUplinkOperation(
      openUplinkSocket(register, server.address().port, machineSubprotocols(CREDENTIAL.secret)),
      "connector socket open",
    );
    const closed = new Promise<Readonly<{ code: number; reason: string }>>((resolve) => {
      socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    const received: Record<string, unknown>[] = [];
    socket.on("message", (data) => {
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data).toString("utf8");
      received.push(JSON.parse(text) as Record<string, unknown>);
    });
    return { send: (frame) => socket.send(JSON.stringify(frame)), drop: () => socket.terminate(), closed, received };
  };
  return { server, consumer, statuses, agentStates, diagnostics, reported, dial };
}

function lastStatus(fleet: Fleet): AgentFeedStatusMessage | undefined {
  return fleet.statuses.at(-1);
}

async function refusedDial(fleet: Fleet, frame: unknown): Promise<Readonly<{ code: number; reason: string }>> {
  const leg = await fleet.dial();
  leg.send(frame);
  return await awaitUplinkOperation(leg.closed, "mismatched leg close");
}

void test("browser and connector hellos offering at most version 57 are refused", async (context) => {
  await withBoundedUplinkFixture(startFleet, async (fleet) => {
    const offered = 57;
    const browser = await startTestSidecar(sidecarConfig());
    context.after(() => closeTestSidecar(browser));
    const socket = await openWebSocket(browser, [SIDECAR_AUTH_SUBPROTOCOL]);
    const leg = await fleet.dial();
    const browserRefused = await runClientHello(socket, {
      requestId: "hello-below-floor",
      protocolVersions: { min: offered, max: offered },
      capabilities: [],
      timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
    }).then(() => false, (error: unknown) => {
      if (!(error instanceof VersionMismatchError)) throw error;
      return true;
    });
    let closeCode: number | undefined;
    void leg.closed.then((closed) => { closeCode = closed.code; });
    leg.send(hello(offered));
    await waitForUplinkCondition(
      () => closeCode !== undefined || leg.received.some((frame) => frame.type === "connector.hello.ack"),
      "connector hello acknowledgement or refusal",
    );
    assert.deepEqual({ browserRefused, connectorCloseCode: closeCode }, {
      browserRefused: true,
      connectorCloseCode: 1002,
    });
  });
});

void test("browser hello at version 58 is admitted", async (context) => {
  const browser = await startTestSidecar(sidecarConfig());
  context.after(() => closeTestSidecar(browser));
  const socket = await openWebSocket(browser, [SIDECAR_AUTH_SUBPROTOCOL]);
  const helloResult = await runClientHello(socket, {
    requestId: "hello-at-floor",
    protocolVersions: { min: 58, max: 58 },
    capabilities: [],
    timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
  });
  assert.equal(helloResult.version, 58);
});

void test("a connector on another protocol version is published as a mismatch naming both sides", async () => {
  await withBoundedUplinkFixture(startFleet, async (fleet) => {
    const closed = await refusedDial(fleet, hello(OTHER_VERSION, { build: CONNECTOR_BUILD }));

    assert.deepEqual(closed, {
      code: 1002,
      reason: `connector protocol version ${String(OTHER_VERSION)} is not ${String(CONNECTOR_PROTOCOL_VERSION)}`,
    });
    await waitForUplinkCondition(
      () => lastStatus(fleet)?.unavailable === "version-mismatch",
      "the mismatch to reach the consumer",
    );
    const status = lastStatus(fleet);
    assert.equal(status?.status, "feed-unavailable");
    assert.deepEqual(status?.versionMismatch, {
      connector: { protocolVersion: OTHER_VERSION, build: CONNECTOR_BUILD },
      plane: { protocolVersion: CONNECTOR_PROTOCOL_VERSION, build: PLANE_BUILD },
    });
    assert.match(status?.reason ?? "", new RegExp(`${String(OTHER_VERSION)}.*${CONNECTOR_BUILD}.*${String(CONNECTOR_PROTOCOL_VERSION)}.*${PLANE_BUILD}`));
  });
});

void test("the mismatch clears when the machine later connects on an accepted version", async () => {
  await withBoundedUplinkFixture(startFleet, async (fleet) => {
    await refusedDial(fleet, hello(OTHER_VERSION, { build: CONNECTOR_BUILD }));
    await waitForUplinkCondition(
      () => lastStatus(fleet)?.unavailable === "version-mismatch",
      "the mismatch to reach the consumer",
    );

    const upgraded = await fleet.dial();
    upgraded.send(hello(CONNECTOR_PROTOCOL_VERSION, { build: CONNECTOR_BUILD }));
    upgraded.send({ type: "connector.feed.status", status: "feed-available" });
    await waitForUplinkCondition(
      () => lastStatus(fleet)?.status === "feed-available",
      "the upgraded machine to become available",
    );
    assert.equal(lastStatus(fleet)?.versionMismatch, undefined);

    // The mismatch is not remembered past the recovery: a later drop is an ordinary offline.
    upgraded.send({ type: "connector.feed.status", status: "feed-unavailable", reason: "daemon restarted" });
    await waitForUplinkCondition(
      () => lastStatus(fleet)?.status === "feed-unavailable",
      "the drop to reach the consumer",
    );
    assert.equal(lastStatus(fleet)?.unavailable, "offline");
    assert.equal(lastStatus(fleet)?.versionMismatch, undefined);
  });
});

void test("the host keeps the system and build of a live, an offline and a refused machine across a restart", async () => {
  await withBoundedUplinkFixture(startFleet, async (fleet) => {
    const live = await fleet.dial();
    live.send(hello(CONNECTOR_PROTOCOL_VERSION, { build: CONNECTOR_BUILD, os: "linux" }));
    live.send({ type: "connector.feed.status", status: "feed-available" });
    await waitForUplinkCondition(() => fleet.server.hasControlLeg(CREDENTIAL.nodeId), "the machine's control leg");
    const first = { os: "linux", build: CONNECTOR_BUILD, connectorProtocol: CONNECTOR_PROTOCOL_VERSION } as const;
    assert.deepEqual(await fleet.reported(), { now: first, afterRestart: first }, "live");

    live.drop();
    await waitForUplinkCondition(() => !fleet.server.hasControlLeg(CREDENTIAL.nodeId), "the machine to go offline");
    assert.deepEqual(await fleet.reported(), { now: first, afterRestart: first }, "offline");

    await refusedDial(fleet, hello(OTHER_VERSION, { build: PLANE_BUILD, os: "darwin" }));
    const second = { os: "darwin", build: PLANE_BUILD, connectorProtocol: OTHER_VERSION } as const;
    assert.deepEqual(await fleet.reported(), { now: second, afterRestart: second }, "refused");
  });
});

void test("a mismatch is not recorded over a machine whose accepted leg is still live", async () => {
  await withBoundedUplinkFixture(startFleet, async (fleet) => {
    const live = await fleet.dial();
    live.send(hello(CONNECTOR_PROTOCOL_VERSION, { build: CONNECTOR_BUILD }));
    live.send({ type: "connector.feed.status", status: "feed-available" });
    await waitForUplinkCondition(
      () => lastStatus(fleet)?.status === "feed-available",
      "the live machine to become available",
    );

    const closed = await refusedDial(fleet, hello(OTHER_VERSION, { build: PLANE_BUILD, os: "darwin" }));
    assert.equal(closed.code, 1002);
    assert.deepEqual((await fleet.reported()).now, { build: CONNECTOR_BUILD, connectorProtocol: CONNECTOR_PROTOCOL_VERSION });
    assert.equal(lastStatus(fleet)?.status, "feed-available");
    assert.equal(fleet.server.hasControlLeg(CREDENTIAL.nodeId), true);
  });
});
