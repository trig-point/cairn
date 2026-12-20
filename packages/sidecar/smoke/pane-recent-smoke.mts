#!/usr/bin/env node
/**
 * Reads a pane's recent rows end to end: a browser socket sends pane.recent.read to a composed
 * sidecar, which dispatches pane.read over the uplink to a real connector process, which reads a
 * live herdr daemon. It prints the row count, the daemon's truncated flag, and the refusal
 * returned for a missing pane.
 *
 * Point it at a throwaway herdr session, never the operator's own daemon:
 *   CAIRN_SMOKE_DAEMON_API_SOCKET     the session's herdr.sock
 *   CAIRN_SMOKE_DAEMON_CLIENT_SOCKET  the session's herdr-client.sock
 *   CAIRN_SMOKE_PANE                  a pane that has printed more rows than the recent bound
 *   CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION  the daemon's private protocol (22 on herdr 0.9.1)
 *   CAIRN_SMOKE_DAEMON_SESSION        the throwaway session's name, which the sockets must belong to
 * Exit 0 when the read returns rows and the missing pane is refused by name, 1 otherwise.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type ComposedSidecar } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const MACHINE_NODE_ID = "pane-recent-smoke-machine";
const WAIT_CEILING_MS = 30_000;

const connectorEntryPoint = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "connector",
  "dist",
  "bin.js",
);

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

const apiSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const clientSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const paneId = requiredEnvironment("CAIRN_SMOKE_PANE");
const daemonProtocolVersion = Number(requiredEnvironment("CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION"));
const daemonSession = requiredEnvironment("CAIRN_SMOKE_DAEMON_SESSION");

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function configInput(uplinkPort: number, credentialPath: string, feedSocketPath: string): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${feedSocketPath}`,
      nodeId: "pane-recent-smoke-sidecar",
      session: daemonSession,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 4_194_304,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 1_048_576,
      rebaselineTimeoutMilliseconds: 10_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 5_000,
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
    feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
    connector: {
      paths: { stateRoot: dirname(credentialPath) },
      uplink: {
        url: `ws://127.0.0.1:${uplinkPort}/connector`,
        bindHost: "127.0.0.1",
        port: uplinkPort,
        credentialPath,
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 250,
        reconnectMaxDelayMilliseconds: 4_000,
      },
      daemon: {
        clientSocketUrl: `unix://${clientSocketPath}`,
        protocolVersion: daemonProtocolVersion,
        forkCommit: "stock-herdr-0.9.1",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 64,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 10_000,
      },
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
}

async function reserveUplinkPort(credential: MachineCredential): Promise<number> {
  const holder = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([credential]),
    helloTimeoutMs: 1_000,
  });
  const port = holder.address().port;
  await holder.close();
  return port;
}

function spawnConnector(configHome: string): ChildProcess {
  const child = spawn(process.execPath, [connectorEntryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const forward = (label: string) => (chunk: Buffer | string): void => {
    for (const line of chunk.toString().split("\n").filter((text) => text.length > 0)) {
      stamp(`connector ${label}: ${line}`);
    }
  };
  child.stdout?.on("data", forward("stdout"));
  child.stderr?.on("data", forward("stderr"));
  return child;
}

async function openBrowser(sidecar: ComposedSidecar): Promise<Readonly<{
  socket: WebSocket;
  waitFor: (predicate: (message: ServerMessage) => boolean, description: string) => Promise<ServerMessage>;
}>> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, "ws://127.0.0.1");
  url.port = String(sidecar.address.port);
  const socket = new WebSocket(url.toString(), [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", resolveOpen);
    socket.once("error", rejectOpen);
  });
  const received: ServerMessage[] = [];
  const waiters: Array<Readonly<{ predicate: (message: ServerMessage) => boolean; resolve: (message: ServerMessage) => void }>> = [];
  socket.on("message", (data: RawData) => {
    const message = JSON.parse(decodeSocketText(data)) as ServerMessage;
    received.push(message);
    const index = waiters.findIndex((waiter) => waiter.predicate(message));
    if (index >= 0) {
      waiters.splice(index, 1)[0]?.resolve(message);
    }
  });
  await runClientHello(socket, {
    requestId: "pane-recent-smoke-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 5_000,
  });
  const waitFor = async (
    predicate: (message: ServerMessage) => boolean,
    description: string,
  ): Promise<ServerMessage> => {
    const existing = received.find(predicate);
    if (existing !== undefined) {
      return existing;
    }
    return await new Promise<ServerMessage>((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => rejectMessage(new Error(`timed out waiting for ${description}`)), WAIT_CEILING_MS);
      waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          resolveMessage(message);
        },
      });
    });
  };
  return { socket, waitFor };
}

async function main(): Promise<number> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-2029-recent-"));
  const credential: MachineCredential = { nodeId: MACHINE_NODE_ID, secret: randomBytes(24).toString("hex") };
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const uplinkPort = await reserveUplinkPort(credential);
  // The sidecar's own feed points at a socket that does not exist, so the pane is only reachable
  // through the connector.
  const sidecarConfig = configSchema.parse(
    configInput(uplinkPort, credentialPath, join(temporaryDirectory, "sessions", daemonSession, "absent-feed.sock")),
  );
  const connectorHome = join(temporaryDirectory, "connector-config");
  await mkdir(join(connectorHome, "cairn"), { recursive: true });
  await writeFile(
    join(connectorHome, "cairn", "config.json"),
    JSON.stringify(configInput(uplinkPort, credentialPath, apiSocketPath)),
    { mode: 0o600 },
  );
  const sidecar = await composeSidecar(sidecarConfig);
  const connector = spawnConnector(connectorHome);
  let exitCode = 1;
  try {
    const browser = await openBrowser(sidecar);
    browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "pane-recent-smoke-feed" }));
    await browser.waitFor(
      (message) => message.type === "agent.feed.status"
        && message.nodeId === MACHINE_NODE_ID
        && (message.actionCapabilities ?? []).includes("pane.read"),
      "the connector's acknowledged leg advertising pane.read",
    );
    stamp(`connector leg admitted for ${MACHINE_NODE_ID} with pane.read`);

    browser.socket.send(JSON.stringify({
      type: "pane.recent.read",
      requestId: "pane-recent-smoke-read",
      nodeId: MACHINE_NODE_ID,
      paneId,
    }));
    const reply = await browser.waitFor(
      (message) => "requestId" in message && message.requestId === "pane-recent-smoke-read",
      "the pane.recent reply",
    );
    let readSucceeded = false;
    if (reply.type === "pane.recent") {
      const rows = reply.text.replace(/\r?\n$/u, "").split(/\r?\n/u);
      stamp(`pane.recent pane=${reply.paneId} rows=${String(rows.length)} truncated=${String(reply.truncated)}`);
      stamp(`first row: ${JSON.stringify(rows[0])}`);
      stamp(`last row: ${JSON.stringify(rows.at(-1))}`);
      readSucceeded = rows.length > 0;
    } else {
      stamp(`pane.recent.read answered ${JSON.stringify(reply)}`);
    }

    browser.socket.send(JSON.stringify({
      type: "pane.recent.read",
      requestId: "pane-recent-smoke-missing",
      nodeId: MACHINE_NODE_ID,
      paneId: "w99:p99",
    }));
    const refusal = await browser.waitFor(
      (message) => "requestId" in message && message.requestId === "pane-recent-smoke-missing",
      "the missing-pane refusal",
    );
    stamp(`missing pane answered ${JSON.stringify(refusal)}`);
    const refusedByName = refusal.type === "error" && refusal.message.length > 0;
    exitCode = readSucceeded && refusedByName ? 0 : 1;
    browser.socket.close();
  } finally {
    connector.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (connector.exitCode !== null || connector.signalCode !== null) {
        resolveExit();
        return;
      }
      connector.once("exit", () => resolveExit());
    });
    await sidecar.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
  return exitCode;
}

process.exitCode = await main();
