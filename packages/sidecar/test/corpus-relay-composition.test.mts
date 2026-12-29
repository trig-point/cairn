/**
 * The composed sidecar installs the corpus relay, so a member's write reaches the same handler a
 * browser write does. The canonical machine is never connected here: the answer that proves the
 * relay is wired is canonical-unreachable, where an unwired host would answer no-corpus.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorCorpusWriteReplyFrame,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import type WebSocket from "ws";
import { composeSidecar } from "../src/compose.ts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { openUplinkSocket } from "./connector-uplink-harness.mts";
import { awaitUplinkOperation } from "./connector-uplink-test-deadline.mts";
import { closeWebSocket } from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

const LOCAL_NODE_ID = "node-host";
const CANONICAL_NODE_ID = "node-canonical";
const MEMBER_NODE_ID = "node-member";
const MEMBER_SECRET = "node-member-relay-secret-value";

function hostConfig(daemonSocketUrl: string, statePath: string, credentialPath: string): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: ["https://127.0.0.1"],
      authToken: null,
      fleet: {
        machines: [{ nodeId: MEMBER_NODE_ID, credentialPath }],
        statePath,
        uplink: { bindHost: "127.0.0.1", port: 0 },
      },
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: daemonSocketUrl, nodeId: LOCAL_NODE_ID },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 200,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 500,
      pollIntervalMilliseconds: 10,
      observationLines: 40,
    },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 2_000, heartbeatIntervalMilliseconds: 1_000 },
    corpus: { canonicalNodeId: CANONICAL_NODE_ID },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

/** Resolves with the first frame of the given type, ignoring the fence and anything else before it. */
function frameOfType<TType extends SidecarToConnectorFrame["type"]>(
  socket: WebSocket,
  type: TType,
): Promise<Extract<SidecarToConnectorFrame, { type: TType }>> {
  return new Promise((resolveFrame) => {
    const onMessage = (data: Buffer): void => {
      const frame = parseSidecarFrame(data.toString("utf8"));
      if (frame.type === type) {
        socket.off("message", onMessage);
        resolveFrame(frame as Extract<SidecarToConnectorFrame, { type: TType }>);
      }
    };
    socket.on("message", onMessage);
  });
}

async function withMember(configure: (config: CairnConfig) => CairnConfig, run: (member: WebSocket) => Promise<void>): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-relay-compose-"));
  const daemonSocketAddress = socketFixtureAddress(process.platform);
  const credentialPath = join(temporaryDirectory, "member-credential.json");
  const feedServer = new CompositionFeedServer(daemonSocketAddress.socketPath);
  await feedServer.ready();
  await writeFile(credentialPath, JSON.stringify({ nodeId: MEMBER_NODE_ID, secret: MEMBER_SECRET }));
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let member: WebSocket | undefined;
  try {
    sidecar = await composeSidecar(configure(hostConfig(
      daemonSocketAddress.socketUrl,
      join(temporaryDirectory, "state", "fleet-revocation.json"),
      credentialPath,
    )));
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink);
    member = await openUplinkSocket(() => undefined, uplink.address().port, machineSubprotocols(MEMBER_SECRET));
    const helloAck = frameOfType(member, "connector.hello.ack");
    member.send(serializeFrame({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
    }));
    await awaitUplinkOperation(helloAck, "member hello ack");
    const fence = frameOfType(member, "connector.fence");
    member.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    await awaitUplinkOperation(fence, "member control fence");
    await run(member);
  } finally {
    if (member !== undefined) {
      await closeWebSocket(member);
    }
    await sidecar?.close();
    await feedServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

void test("the composed sidecar routes a member's relayed write and read to the corpus handlers", async () => {
  await withMember(config => config, async member => {
    const replied = frameOfType(member, "connector.corpus.write.reply");
    member.send(serializeFrame({
      type: "connector.corpus.write",
      requestId: "composed-relay-1",
      operationId: "caller:composed-relay-1",
      canonicalNodeId: CANONICAL_NODE_ID,
      payload: { kind: "write", relativePath: "_global/personal/cairn/2026-10-12-composed.md", content: "# Composed\n" },
    }));
    const reply: ConnectorCorpusWriteReplyFrame = await awaitUplinkOperation(replied, "member relay reply");
    assert.equal(reply.result.outcome === "error" ? reply.result.code : reply.result.outcome, "canonical-unreachable");
    // An unwired read route answers not-canonical-host; the composed router finds no host connected.
    const read = frameOfType(member, "connector.corpus.read.reply");
    member.send(serializeFrame({ type: "connector.corpus.read", requestId: "composed-read-1", canonicalNodeId: CANONICAL_NODE_ID, tool: "aidb_get", arguments: { relative_path: "notes.md" } }));
    assert.deepEqual((await awaitUplinkOperation(read, "member read reply")).result,
      { outcome: "refused", refusal: "host-unreachable", canonicalNodeId: CANONICAL_NODE_ID, message: `Corpus host ${CANONICAL_NODE_ID} is unreachable: its connector is not connected (stopped, or the machine is off)` });
  });
});

// A Linux host keeps no GitHub tokens, so it never answers that one is missing.
void test("the composed host answers a missing GitHub owner with its public address", { skip: process.platform === "linux" }, async () => {
  const origin = "https://cairn-host";
  await withMember(config => ({ ...config, sidecar: { ...config.sidecar, allowedOrigins: [origin] }, tunnel: { ...config.tunnel, browserHostname: "cairn-host" } }), async member => {
    const replied = frameOfType(member, "connector.github-token.reply");
    member.send(serializeFrame({ type: "connector.github-token.request", requestId: randomUUID(), owner: "nobody" }));
    assert.deepEqual((await awaitUplinkOperation(replied, "member token reply")).result, { kind: "missing", browserOrigin: origin });
  });
});
