#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, Socket, type Server as TcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { webSocketUplink } from "@cairn/connector";
import { configSchema } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  serializeFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import WebSocket from "ws";
import { composeSidecar } from "../src/compose.ts";
import { CompositionFeedServer } from "../test/composition-daemon-server.mts";

const LOOPBACK_HOST = "127.0.0.1";
const EDGE_IDLE_MILLISECONDS = 3_000;
const HEAD_HOLD_MILLISECONDS = 15_000;
const credential: MachineCredential = {
  nodeId: "keepalive-smoke-node",
  secret: "keepalive-smoke-secret-value",
};

async function listen(server: TcpServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

function idleClosingProxy(targetPort: number): Readonly<{
  server: TcpServer;
  sockets: Set<Socket>;
}> {
  const sockets = new Set<Socket>();
  const server = createServer((clientSocket) => {
    const targetSocket = new Socket();
    sockets.add(clientSocket);
    sockets.add(targetSocket);
    let idleTimer: ReturnType<typeof setTimeout>;
    const renewIdleTimer = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        clientSocket.destroy();
        targetSocket.destroy();
      }, EDGE_IDLE_MILLISECONDS);
    };
    const forgetSockets = (): void => {
      clearTimeout(idleTimer);
      sockets.delete(clientSocket);
      sockets.delete(targetSocket);
    };
    clientSocket.on("data", renewIdleTimer);
    clientSocket.once("close", forgetSockets);
    targetSocket.on("data", renewIdleTimer);
    targetSocket.once("close", forgetSockets);
    clientSocket.pipe(targetSocket);
    targetSocket.pipe(clientSocket);
    targetSocket.connect(targetPort, LOOPBACK_HOST, renewIdleTimer);
  });
  return { server, sockets };
}

async function openControlSocket(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url, [...machineSubprotocols(credential.secret)]);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(serializeFrame({
    type: "connector.hello",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
    daemonProtocolVersion: 20,
  }));
  return socket;
}

async function closeProxy(proxy: ReturnType<typeof idleClosingProxy>): Promise<void> {
  for (const socket of proxy.sockets) {
    socket.destroy();
  }
  await new Promise<void>((resolve, reject) => {
    proxy.server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-uplink-keepalive-smoke-"));
const daemonSocketPath = join(temporaryDirectory, "daemon.sock");
const credentialPath = join(temporaryDirectory, "credentials", "machine.json");
const fleetStatePath = join(temporaryDirectory, "state", "fleet.json");
await mkdir(dirname(credentialPath), { recursive: true });
await mkdir(dirname(fleetStatePath), { recursive: true });
await writeFile(credentialPath, JSON.stringify(credential), "utf8");
const daemon = new CompositionFeedServer(daemonSocketPath);
await daemon.ready();
const config = configSchema.parse({
  sidecar: {
    bindHost: LOOPBACK_HOST,
    port: 0,
    helloTimeoutMilliseconds: 5_000,
    allowedOrigins: ["https://127.0.0.1"],
    authToken: null,
    fleet: {
      machines: [{ nodeId: credential.nodeId, credentialPath }],
      uplink: { bindHost: LOOPBACK_HOST, port: 0 },
      statePath: fleetStatePath,
    },
  },
  daemon: {
    baseUrl: "http://127.0.0.1:4000",
    stateFeedUrl: `unix://${daemonSocketPath}`,
    nodeId: "keepalive-sidecar",
  },
  lease: { ttlMilliseconds: 30_000 },
  attach: {
    maxQueueBytes: 262_144,
    stalledSendTimeoutMilliseconds: 15_000,
    maxFrameRingBytes: 524_288,
    rebaselineTimeoutMilliseconds: 5_000,
  },
  input: {
    daemonCallDeadlineMilliseconds: 2_000,
    maxReplyFrameBytes: 1_048_576,
    deliveryTimeoutMilliseconds: 30_000,
    pollIntervalMilliseconds: 250,
    observationLines: 40,
  },
  spawn: {
    startTimeoutMilliseconds: 60_000,
    readinessTimeoutMilliseconds: 30_000,
    daemonCallTimeoutMilliseconds: 10_000,
  },
  kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
  feed: {
    heartbeatSilenceMilliseconds: 15_000,
    heartbeatIntervalMilliseconds: 5_000,
  },
  paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
  tunnel: { name: "keepalive-smoke" },
});

const sidecar = await composeSidecar(config);
const uplink = sidecar.connectorUplink;
if (uplink === undefined) {
  throw new Error("the composed sidecar did not start its connector uplink");
}
const proxy = idleClosingProxy(uplink.address().port);
const proxyPort = await listen(proxy.server);
const proxyUrl = `ws://${LOOPBACK_HOST}:${proxyPort}/connector`;
let baseSocket: WebSocket | undefined;
let headSocket: WebSocket | undefined;

try {
  baseSocket = await openControlSocket(proxyUrl);
  const baseStartedAt = Date.now();
  await new Promise<void>((resolve) => baseSocket?.once("close", () => resolve()));
  const baseElapsedMilliseconds = Date.now() - baseStartedAt;
  assert.ok(baseElapsedMilliseconds >= EDGE_IDLE_MILLISECONDS - 250);
  process.stdout.write(`${JSON.stringify({ base: "dropped", baseElapsedMilliseconds })}\n`);

  headSocket = await openControlSocket(proxyUrl);
  let pongCount = 0;
  headSocket.on("pong", () => {
    pongCount += 1;
  });
  webSocketUplink(headSocket, {
    keepaliveIntervalMilliseconds: 2_000,
    keepaliveTimeoutMilliseconds: 1_000,
    onDiagnostic: (message) => process.stderr.write(`${message}\n`),
  });
  await new Promise((resolve) => setTimeout(resolve, HEAD_HOLD_MILLISECONDS));
  assert.equal(headSocket.readyState, WebSocket.OPEN);
  assert.ok(pongCount >= 2, `expected at least two pongs, received ${pongCount}`);
  process.stdout.write(`${JSON.stringify({ head: "held", headElapsedMilliseconds: HEAD_HOLD_MILLISECONDS, pongCount })}\n`);
} finally {
  baseSocket?.terminate();
  headSocket?.terminate();
  await closeProxy(proxy);
  await sidecar.close();
  await daemon.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
}
