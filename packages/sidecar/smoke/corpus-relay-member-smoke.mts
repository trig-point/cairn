#!/usr/bin/env node
/*
 * A member machine's corpus write across the real boundaries (CAI-2604, CAI-2602): a client process
 * writes to the member connector's relay socket, the member's FleetConnector relays it over a real
 * WebSocket uplink to a composed host sidecar, and the canonical connector's real ActionExecutor runs
 * it. A second write starts from an MCP client driving the built MCP bundle (`node build.mjs` in
 * packages/mcp first). The publisher is a counter.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ActionExecutor, FleetConnector, startCorpusRelayListener, type ActionControlLink } from "@cairn/connector";
import { configSchema } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  parseCorpusRelayLocalReply,
  parseSidecarFrame,
  type CorpusWriteActionPayload,
  type DaemonFeedSource,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { CompositionFeedServer } from "../test/composition-daemon-server.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const MEMBER: MachineCredential = { nodeId: "relay-member", secret: "relay-member-smoke-secret" };
const CANONICAL: MachineCredential = { nodeId: "relay-canonical", secret: "relay-canonical-smoke-secret" };
const SMOKE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const MCP_CLIENT = join(SMOKE_DIRECTORY, "..", "..", "mcp", "scripts", "relay-write.smoke.mts");

function emit(step: string, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), step, ...fields })}\n`);
}

const scratch = await mkdtemp(join(tmpdir(), "crs-"));
const daemonAddress = socketFixtureAddress(process.platform);
const feedServer = new CompositionFeedServer(daemonAddress.socketPath);
await feedServer.ready();
const memberCredentialPath = join(scratch, "member.json");
const canonicalCredentialPath = join(scratch, "canonical.json");
await writeFile(memberCredentialPath, JSON.stringify(MEMBER));
await writeFile(canonicalCredentialPath, JSON.stringify(CANONICAL));
const sidecar = await composeSidecar(configSchema.parse({
  sidecar: {
    bindHost: "127.0.0.1",
    port: 0,
    helloTimeoutMilliseconds: 5_000,
    allowedOrigins: ["https://127.0.0.1"],
    authToken: null,
    fleet: {
      machines: [{ nodeId: MEMBER.nodeId, credentialPath: memberCredentialPath }, { nodeId: CANONICAL.nodeId, credentialPath: canonicalCredentialPath }],
      statePath: join(scratch, "state", "fleet-revocation.json"),
      uplink: { bindHost: "127.0.0.1", port: 0 },
    },
  },
  daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: daemonAddress.socketUrl, nodeId: "relay-host" },
  lease: { ttlMilliseconds: 10_000 },
  attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 2_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
  input: { daemonCallDeadlineMilliseconds: 200, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: 500, pollIntervalMilliseconds: 10, observationLines: 40 },
  spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
  kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
  feed: { heartbeatSilenceMilliseconds: 2_000, heartbeatIntervalMilliseconds: 1_000 },
  corpus: { canonicalNodeId: CANONICAL.nodeId },
  paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
  tunnel: { name: "cairn" },
}));
const uplink = sidecar.connectorUplink;
assert.ok(uplink);
const uplinkUrl = `ws://127.0.0.1:${String(uplink.address().port)}/connector`;
emit("host-composed", { uplinkUrl });

// The canonical machine: the real executor on a raw socket, with a counting publisher.
const published: CorpusWriteActionPayload[] = [];
const canonicalSocket = new WebSocket(uplinkUrl, [...machineSubprotocols(CANONICAL.secret)]);
const canonicalLink: ActionControlLink = { send: (text) => canonicalSocket.send(text) };
const executor = new ActionExecutor({
  nodeId: CANONICAL.nodeId,
  client: { request: () => Promise.reject(new Error("a corpus write never reaches the daemon")) },
  maxBudgetMilliseconds: 30_000,
  maxOutstandingActions: 4,
  isCurrentLink: (candidate) => candidate === canonicalLink,
  corpusPublisher: {
    publish: (payload) => {
      if (payload.kind === "knowledge-record") throw new Error("Expected a document write");
      published.push(payload);
      return Promise.resolve({
        outcome: "written",
        written: {
          kind: payload.kind,
          stagedRelativePath: "_inbox/_global/personal/cairn/2026-10-12-member-smoke.md",
          promotesTo: "_global/personal/cairn/2026-10-12-member-smoke.md",
          bytesWritten: 16,
          contentSha256: "e".repeat(64),
          writeResult: {},
          updateResult: null,
          handoffResult: null,
        },
      });
    },
  },
});
const canonicalReady = Promise.withResolvers<void>();
canonicalSocket.on("message", (data: Buffer) => {
  const frame = parseSidecarFrame(data.toString("utf8"));
  if (frame.type === "connector.fence") {
    canonicalSocket.send(JSON.stringify({ type: "connector.fence.ack", fence: frame.fence, legId: "smoke", daemonGeneration: 1 }));
    canonicalReady.resolve();
  }
  if (frame.type === "connector.action.request") executor.receive(frame, canonicalLink);
});
canonicalSocket.on("open", () => {
  canonicalSocket.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20, capabilities: ["corpus.write"] }));
  canonicalSocket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
});
await canonicalReady.promise;
emit("canonical-admitted", { nodeId: CANONICAL.nodeId });

// The member machine: a real FleetConnector over a real WebSocket, and its relay socket.
const feedSource: DaemonFeedSource = {
  nodeId: MEMBER.nodeId,
  subscribe: (_listener, lifecycle) => {
    lifecycle.open(1);
    return () => undefined;
  },
};
const member = new FleetConnector({
  uplinkUrl,
  credential: MEMBER,
  daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
  session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
  feedSource,
  reconnectInitialDelayMs: 100,
  reconnectMaxDelayMs: 1_000,
  corpusRelay: { replyTimeoutMs: 35_000, readinessWaitMs: 10_000 },
  onDiagnostic: (message) => emit("member-diagnostic", { message }),
});
member.start();
const memberStateRoot = join(scratch, "member-state");
const socketPath = join(memberStateRoot, "corpus-relay.sock");
const listener = await startCorpusRelayListener({ socketPath, relay: (request) => member.relayCorpusWrite(request) });
emit("member-listening", { socketPath });

const request = {
  relay: 1,
  operationId: "smoke:member-relay-1",
  canonicalNodeId: CANONICAL.nodeId,
  payload: { kind: "write", relativePath: "_global/personal/cairn/2026-10-12-member-smoke.md", content: "# Member smoke\n" },
};
const client = spawn(process.execPath, [join(SMOKE_DIRECTORY, "corpus-relay-client.mts"), socketPath, JSON.stringify(request)], {
  stdio: ["ignore", "pipe", "inherit"],
  windowsHide: true,
});
let clientOutput = "";
client.stdout.on("data", (chunk: Buffer) => {
  clientOutput += chunk.toString("utf8");
});
const exitCode = await new Promise<number | null>((resolveExit) => client.on("exit", resolveExit));
emit("client-exited", { exitCode, pid: client.pid });
assert.equal(exitCode, 0, `the client exited with code ${String(exitCode)}`);
const reply = parseCorpusRelayLocalReply(clientOutput.trim());
emit("client-reply", { reply });
assert.equal(reply.sent, true);
assert.equal(reply.result.outcome, "written");
assert.equal(published.length, 1);
assert.equal(published[0]?.source, `cairn-plane:node:${MEMBER.nodeId}`);
emit("published", { source: published[0]?.source, count: published.length });

// The same member through the MCP: its config names another node canonical and this connector's state root.
const mcpConfigHome = join(scratch, "mcp-config");
await mkdir(join(mcpConfigHome, "cairn"), { recursive: true });
await writeFile(join(mcpConfigHome, "cairn", "config.json"), JSON.stringify({
  sidecar: { bindHost: "127.0.0.1", port: 8420, helloTimeoutMilliseconds: 5_000, allowedOrigins: ["https://127.0.0.1"], authToken: null },
  daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: daemonAddress.socketUrl, nodeId: MEMBER.nodeId },
  lease: { ttlMilliseconds: 10_000 },
  attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 2_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
  input: { daemonCallDeadlineMilliseconds: 200, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: 500, pollIntervalMilliseconds: 10, observationLines: 40 },
  spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
  kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
  feed: { heartbeatSilenceMilliseconds: 2_000, heartbeatIntervalMilliseconds: 1_000 },
  corpus: { canonicalNodeId: CANONICAL.nodeId },
  paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
  tunnel: { name: "cairn" },
  connector: {
    paths: { stateRoot: memberStateRoot },
    uplink: {
      url: uplinkUrl, bindHost: "127.0.0.1", port: 4200, credentialPath: memberCredentialPath, helloTimeoutMilliseconds: 5_000,
      keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000, reconnectInitialDelayMilliseconds: 500, reconnectMaxDelayMilliseconds: 30_000,
    },
    daemon: { clientSocketUrl: "unix:///unused-daemon-client", protocolVersion: 20, forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8", helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576, reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 5_000 },
  },
}));
const mcpClient = spawn(process.execPath, [MCP_CLIENT, mcpConfigHome, scratch, "smoke:mcp-relay-1"], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
let mcpOutput = "";
mcpClient.stdout.on("data", (chunk: Buffer) => {
  mcpOutput += chunk.toString("utf8");
});
const mcpExitCode = await new Promise<number | null>((resolveExit) => mcpClient.on("exit", resolveExit));
emit("mcp-client-exited", { exitCode: mcpExitCode, pid: mcpClient.pid });
assert.equal(mcpExitCode, 0, `the MCP client exited with code ${String(mcpExitCode)}`);
const toolResult = JSON.parse(mcpOutput.trim().split("\n").at(-1) ?? "{}") as { isError?: boolean; structuredContent?: Record<string, unknown> };
emit("mcp-tool-result", { toolResult });
assert.notEqual(toolResult.isError, true);
assert.equal(toolResult.structuredContent?.operationId, "smoke:mcp-relay-1");
assert.equal(published.length, 2);
assert.equal(published[1]?.source, `cairn-plane:node:${MEMBER.nodeId}`);
emit("mcp-published", { source: published[1]?.source, count: published.length });

await listener.close();
await member.stop();
canonicalSocket.close();
await sidecar.close();
await feedServer.close();
await rm(scratch, { recursive: true, force: true });
emit("done", { ok: true });
