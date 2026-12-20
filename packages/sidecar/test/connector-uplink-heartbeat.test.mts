import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  serializeHeartbeat,
  parseSidecarFrame,
  serializeFrame,
  type GatewayKeyReport,
  type MachineCredential,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";
import { machineSecretHash, RevocableMachineRegistry, StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { riggedResources, startUplink, uplinkUrlFor } from "./connector-uplink-harness.mts";
import { awaitUplinkOperation, waitForUplinkCondition } from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-h", secret: "node-h-secret-value-here" };
// Small enough that the idle deadline (2 x interval + timeout) lands in 50 ms rather than a minute.
const INTERVAL_MS = 20;
const TIMEOUT_MS = 10;
// Eight stepped beats span multiple deadlines to verify each beat resets the deadline.
const SLACK_INTERVAL_MS = 200;
const SLACK_TIMEOUT_MS = 100;
const SLACK_DEADLINE_MS = 2 * SLACK_INTERVAL_MS + SLACK_TIMEOUT_MS;
const SLACK_BEAT_MS = 100;

const HELLO_FRAME = serializeFrame({
  type: "connector.hello",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  forkCommit: "8504e5cf",
  daemonProtocolVersion: 20,
});

type FakeConnectorLeg = Readonly<{
  socket: WebSocket;
  received: SidecarToConnectorFrame[];
  closes: number[];
  /** Sends the hello and waits for the acknowledgement that admits the leg. */
  admit: () => Promise<void>;
  heartbeat: (nonce: string, gatewayKey?: GatewayKeyReport) => void;
}>;

/**
 * A raw leg, so the test says exactly which frames go out and when. The sidecar is real here;
 * the connector end is the fake peer.
 */
async function fakeConnectorLeg(port: number, credential = CREDENTIAL): Promise<FakeConnectorLeg> {
  const socket = new WebSocket(uplinkUrlFor(port), machineSubprotocols(credential.secret));
  const received: SidecarToConnectorFrame[] = [];
  const closes: number[] = [];
  socket.on("message", (data) => received.push(parseSidecarFrame(decodeSocketText(data))));
  socket.on("close", (code) => closes.push(code));
  socket.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    received,
    closes,
    admit: async () => {
      socket.send(HELLO_FRAME);
      await waitForUplinkCondition(
        () => received.some((frame) => frame.type === "connector.hello.ack"),
        "the hello acknowledgement",
      );
    },
    heartbeat: (nonce, gatewayKey) => {
      socket.send(serializeFrame({
        type: "connector.heartbeat",
        nonce,
        sentAtMilliseconds: 1_234,
        ...(gatewayKey === undefined ? {} : { gatewayKey }),
      }));
    },
  };
}

async function riggedLeg(intervalMs = INTERVAL_MS, timeoutMs = TIMEOUT_MS, onGatewayKeyReport?: (nodeId: string, report: GatewayKeyReport) => void) {
  return awaitUplinkOperation(
    riggedResources(async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
        keepaliveIntervalMs: intervalMs,
        keepaliveTimeoutMs: timeoutMs,
        ...(onGatewayKeyReport === undefined ? {} : { onGatewayKeyReport }),
      });
      const leg = await fakeConnectorLeg(server.address().port);
      register(() => {
        leg.socket.terminate();
      });
      return { ...leg, server };
    }),
    "the uplink leg",
  );
}

void test("a gateway key report on a heartbeat reaches the key coordinator", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const reports: string[] = [];
  let rigged: Awaited<ReturnType<typeof riggedLeg>> | undefined;
  try {
    rigged = await riggedLeg(SLACK_INTERVAL_MS, SLACK_TIMEOUT_MS, (nodeId, report) => reports.push(`${nodeId}:${report.state}:${report.state === "present" ? report.fingerprint.slice(0, 4) : "-"}`));
    const leg = rigged.value;
    await leg.admit();
    leg.heartbeat("nonce-one");
    leg.heartbeat("nonce-two", { state: "present", fingerprint: "ab".repeat(32) });
    await waitForUplinkCondition(
      () => leg.received.filter((frame) => frame.type === "connector.heartbeat.ack").length === 2 || leg.closes.length > 0,
      "both heartbeat echoes or a leg close",
    );
    assert.deepEqual(reports, ["node-h:present:abab"]);
  } finally {
    context.mock.timers.reset();
    if (rigged !== undefined) {
      await rigged.release();
    }
  }
});

void test("a heartbeat on the interval holds the idle deadline off", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let rigged: Awaited<ReturnType<typeof riggedLeg>> | undefined;
  try {
    rigged = await riggedLeg(SLACK_INTERVAL_MS, SLACK_TIMEOUT_MS);
    const leg = rigged.value;
    await leg.admit();
    for (let beatIndex = 1; beatIndex <= 8; beatIndex += 1) {
      leg.heartbeat(`nonce-${String(beatIndex)}`);
      await waitForUplinkCondition(
        () =>
          leg.received.filter((frame) => frame.type === "connector.heartbeat.ack").length === beatIndex ||
          leg.closes.length > 0,
        "the heartbeat echo or leg close",
      );
      assert.equal(
        leg.closes.length,
        0,
        `the leg closed before heartbeat ${String(beatIndex)} (code ${String(leg.closes[0])})`,
      );
      context.mock.timers.tick(SLACK_BEAT_MS);
    }
    assert.deepEqual(leg.closes, [], "a leg that keeps beating is never forgotten");
    // The other half: stop beating and the same leg goes. Without it, this test passes with no
    // deadline at all, which is the one outcome it exists to rule out.
    context.mock.timers.tick(SLACK_DEADLINE_MS);
    await waitForUplinkCondition(
      () => leg.closes.length === 1,
      "the close once the beats stop",
    );
    assert.equal(leg.socket.readyState, WebSocket.CLOSED);
  } finally {
    context.mock.timers.reset();
    if (rigged !== undefined) {
      await rigged.release();
    }
  }
});

void test("pair heartbeat replies follow the committed registry while old legs remain open", async () => {
  const credential = (nodeId: string): MachineCredential => ({ nodeId, secret: randomUUID() });
  const caller = credential("fixture-caller");
  const peer = credential("fixture-peer");
  const unpaired = credential("fixture-unpaired");
  const registryRow = (machine: MachineCredential, generation: number) => ({
    nodeId: machine.nodeId, secretHash: machineSecretHash(machine.secret), credentialGeneration: generation,
  });
  const admitted = [registryRow(caller, 1), registryRow(peer, 2), registryRow(unpaired, 3)] as const;
  const registry = new RevocableMachineRegistry({ generation: 3, admitted, revokedHashes: [] });
  const { value: legs, release } = await riggedResources(async register => {
    const server = await startUplink(register, {
      bindHost: "127.0.0.1", port: 0, verifier: registry, helloTimeoutMs: 2_000,
      signInPair: { pair: [caller.nodeId, peer.nodeId], readCommittedRegistry: () => registry.snapshot },
    });
    const connect = async (machine: MachineCredential) => {
      const leg = await fakeConnectorLeg(server.address().port, machine);
      register(() => leg.socket.terminate());
      await leg.admit();
      leg.socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      return async (peerNodeId?: string) => {
        const nonce = randomUUID();
        leg.socket.send(serializeHeartbeat({ nonce, sentAtMilliseconds: 0,
          ...(peerNodeId === undefined ? {} : { signInPairRequest: { version: 1, peerNodeId } }),
        }));
        const receipt = () => leg.received.find(frame => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
        await waitForUplinkCondition(() => receipt() !== undefined, "pair heartbeat echo");
        const reply = receipt();
        assert.ok(reply?.type === "connector.heartbeat.ack" && reply.signInPairSupported);
        return reply.signInPairReply;
      };
    };
    return Promise.all([connect(caller), connect(peer), connect(unpaired)]);
  });
  try {
    const [ask, askPeer, askUnpaired] = legs;
    assert.equal(await askPeer(), undefined);
    const allowed = await ask(peer.nodeId);
    assert.equal(allowed?.status, "current");
    assert.deepEqual(allowed, await askPeer(caller.nodeId));
    assert.deepEqual(allowed.members.map(member => member.generation), [1, 2]);
    const denied = { version: 1, status: "unavailable" };
    assert.deepEqual(await ask("unknown"), denied);
    assert.deepEqual(await askUnpaired(caller.nodeId), denied);
    const [callerRow, peerRow, unpairedRow] = admitted;
    registry.applySnapshot({ generation: 4, admitted: [callerRow, unpairedRow,
      { ...peerRow, secretHash: machineSecretHash(randomUUID()), credentialGeneration: 4 }], revokedHashes: [peerRow.secretHash] });
    assert.deepEqual(await ask(peer.nodeId), denied);
    assert.deepEqual(await askPeer(caller.nodeId), denied);
  } finally {
    await release();
  }
});
