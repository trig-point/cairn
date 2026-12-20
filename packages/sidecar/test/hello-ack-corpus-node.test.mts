import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION, decodeSocketText, machineSubprotocols, parseSidecarFrame,
  type ConnectorHelloAckFrame, type MachineCredential,
} from "@cairn/contract/fleet";
import { configSchema } from "@cairn/contract/config";
import { WebSocket } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { uplinkUrlFor } from "./connector-uplink-harness.mts";
import { waitForUplinkCondition } from "./connector-uplink-test-deadline.mts";
import { TEST_HANG_CEILING_MILLISECONDS, sidecarConfig } from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const MEMBER: MachineCredential = { nodeId: "member-node", secret: "member-node-secret-value-xy" };
const hello = { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 };

async function helloAck(port: number): Promise<ConnectorHelloAckFrame> {
  const socket = new WebSocket(uplinkUrlFor(port), [...machineSubprotocols(MEMBER.secret)]);
  const received: ConnectorHelloAckFrame[] = [];
  socket.on("message", (data) => { const frame = parseSidecarFrame(decodeSocketText(data)); if (frame.type === "connector.hello.ack") received.push(frame); });
  socket.on("error", () => undefined);
  try {
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    socket.send(JSON.stringify(hello));
    await waitForUplinkCondition(() => received.length > 0, "the hello acknowledgement");
    return received[0]!;
  } finally { socket.terminate(); }
}

/** A host sidecar composed from its config, as the installed service starts it. */
async function ackFromHost(canonicalNodeId: string | undefined): Promise<ConnectorHelloAckFrame> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-ack-corpus-"));
  const previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  try {
    const credentialPath = join(directory, "member-credential.json");
    await writeFile(credentialPath, JSON.stringify(MEMBER));
    const config = configSchema.parse({
      sidecar: { ...sidecarConfig(), authToken: null, fleet: { machines: [{ nodeId: MEMBER.nodeId, credentialPath }], statePath: join(directory, "fleet.json"), uplink: { bindHost: "127.0.0.1", port: 0 } } },
      daemon: { baseUrl: `http://${[127, 0, 0, 1].join(".")}:4000`, stateFeedUrl: socketFixtureAddress(process.platform, undefined, directory).socketUrl, nodeId: "host-node" },
      lease: { ttlMilliseconds: 10_000 },
      attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
      input: { daemonCallDeadlineMilliseconds: TEST_HANG_CEILING_MILLISECONDS, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, pollIntervalMilliseconds: 10, observationLines: 40 },
      spawn: { startTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, readinessTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, daemonCallTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
      kill: { deadlineMilliseconds: TEST_HANG_CEILING_MILLISECONDS, daemonCallTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
      feed: { heartbeatSilenceMilliseconds: TEST_HANG_CEILING_MILLISECONDS, heartbeatIntervalMilliseconds: 1_000 },
      ...(canonicalNodeId === undefined ? {} : { corpus: { canonicalNodeId } }),
      paths: { sessionRoot: directory, corpusRoot: directory },
      tunnel: { name: "cairn" },
    });
    const composed = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      assert.ok(composed.connectorUplink);
      return await helloAck(composed.connectorUplink.address().port);
    } finally { await composed.close(); }
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    await rm(directory, { recursive: true, force: true });
  }
}

void test("a host with a corpus names its canonical corpus node on every member's acknowledgment", async () => {
  assert.equal((await ackFromHost("host-node")).canonicalCorpusNodeId, "host-node");
});
