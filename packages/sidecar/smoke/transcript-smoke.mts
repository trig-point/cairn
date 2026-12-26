#!/usr/bin/env node
/**
 * Reads a provider session's transcript end to end: a browser socket sends transcript.read to a
 * composed sidecar, which dispatches transcript.read over the uplink to a real connector process
 * serving a fixture reader, beside a live herdr daemon that lists the session for a pane.
 *
 * The same file is the connector process: run with --connector <config path>, it builds a
 * FleetConnector whose only transcript reader is the fixture, and prints each read it serves.
 *
 * Point it at a throwaway herdr session, never the operator's own daemon:
 *   CAIRN_SMOKE_HERDR_BIN                the herdr executable
 *   CAIRN_SMOKE_DAEMON_API_SOCKET        the session's herdr.sock
 *   CAIRN_SMOKE_DAEMON_CLIENT_SOCKET     the session's herdr-client.sock
 *   CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION  the daemon's private protocol (22 on herdr 0.9.1)
 *   CAIRN_SMOKE_DAEMON_SESSION           the throwaway session's name
 *   CAIRN_SMOKE_WORK_DIRECTORY           a scratch directory for the smoke's pane and state
 * Exit 0 when the listed session is served, a second read inside 500 ms is refused too-soon, an
 * unlisted session is refused not-found, a departed agent's session is still served within the
 * grace, and the connector served exactly the reads the sidecar let through; 1 otherwise.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { acquireNodeLock, FleetConnector, readMachineCredential, type FleetConnectorOptions } from "@cairn/connector";
import {
  AppliedPaneGeometry,
  decodeUnixSocketPath,
  HerdrDaemonClient,
  HerdrSocketFeedSource,
} from "@cairn/herdr-client";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type ComposedSidecar } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const MACHINE_NODE_ID = "transcript-smoke-machine";
const WAIT_CEILING_MS = 30_000;
const FIRST_SESSION = "3f2b8c1a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const NEXT_SESSION = "7c6d5e4f-3a2b-4c1d-9e8f-7a6b5c4d3e2f";
const UNLISTED_SESSION = "0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d";
const SERVED_LINE = "fixture reader served ";

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

/** Two items per session, so the browser can see which session a page came from. */
const fixtureReader: NonNullable<NonNullable<NonNullable<FleetConnectorOptions["transcript"]>["readers"]>["claude"]> = {
  read: (request) => {
    process.stdout.write(`${SERVED_LINE}${request.sessionId} ${request.direction} ${String(request.limit)}\n`);
    const entry = (itemId: string, kind: "you" | "agent", text: string) => ({
      item: {
        kind,
        itemId,
        revision: 0,
        recordedAt: "2026-09-29T12:00:00.000Z",
        text: text as never, // Only the connector's mask makes its text type, and this fixture holds no key.
        clip: { clipped: false },
        abandoned: false,
      } as const,
      resumeCursor: `after-${itemId}`,
    });
    return Promise.resolve({
      entries: [
        entry(`${request.sessionId}-2`, "agent", `Printed 1 to 1000 in session ${request.sessionId}.`),
        entry(`${request.sessionId}-1`, "you", "print 1 to 1000"),
      ],
      cursor: `before-${request.sessionId}-1`,
      reachedEnd: true,
    });
  },
};

async function runConnector(configPath: string): Promise<void> {
  const config = configSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
  const connectorConfig = config.connector;
  if (connectorConfig === undefined) {
    throw new Error("the smoke connector config has no connector section");
  }
  const credential = await readMachineCredential(connectorConfig.uplink.credentialPath);
  const onDiagnostic = (message: string, error?: unknown): void => {
    const detail = error instanceof Error ? error.message : JSON.stringify(error);
    process.stderr.write(`${message}${error === undefined ? "" : `: ${detail}`}\n`);
  };
  const daemonClient = new HerdrDaemonClient({
    nodeId: credential.nodeId,
    stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: connectorConfig.uplink.maxBudgetMilliseconds,
    maxReplyFrameBytes: connectorConfig.daemon.maxFrameBytes,
  });
  const nodeLock = await acquireNodeLock({
    stateRoot: connectorConfig.paths.stateRoot,
    nodeId: credential.nodeId,
    onCompromised: (error) => onDiagnostic("node lock compromised", error),
  });
  const appliedPaneGeometry = new AppliedPaneGeometry({ onDiagnostic });
  const holder: { connector: FleetConnector | undefined } = { connector: undefined };
  const connector = new FleetConnector({
    nodeLock,
    uplinkUrl: connectorConfig.uplink.url,
    credential,
    daemon: {
      clientSocketPath: decodeUnixSocketPath(connectorConfig.daemon.clientSocketUrl),
      protocolVersion: connectorConfig.daemon.protocolVersion,
      forkCommit: connectorConfig.daemon.forkCommit,
      helloTimeoutMs: connectorConfig.daemon.helloTimeoutMilliseconds,
      maxFrameBytes: connectorConfig.daemon.maxFrameBytes,
    },
    session: {
      defaultGeometry: {
        width: connectorConfig.session.defaultGeometryWidth,
        height: connectorConfig.session.defaultGeometryHeight,
      },
      maxPendingFrames: connectorConfig.session.maxPendingFrames,
      maxPendingBytes: connectorConfig.session.maxPendingBytes,
      reobserveBudget: connectorConfig.session.reobserveBudget,
      reobserveWindowMs: connectorConfig.session.reobserveWindowMilliseconds,
      baselineTimeoutMs: connectorConfig.session.baselineTimeoutMilliseconds,
    },
    appliedPaneGeometry,
    feedSource: new HerdrSocketFeedSource({
      appliedPaneGeometry,
      nodeId: credential.nodeId,
      stateFeedUrl: config.daemon.stateFeedUrl,
      heartbeatIntervalMs: config.feed.heartbeatIntervalMilliseconds,
      agentListTimeoutMs: config.feed.heartbeatSilenceMilliseconds - config.feed.heartbeatIntervalMilliseconds,
      retryForProcessLifetime: true,
      onDiagnostic,
      onConnectionGenerationChange: (generation) => {
        daemonClient.setFeedGeneration(generation);
        holder.connector?.daemonGenerationChanged(generation);
      },
    }),
    reconnectInitialDelayMs: connectorConfig.uplink.reconnectInitialDelayMilliseconds,
    reconnectMaxDelayMs: connectorConfig.uplink.reconnectMaxDelayMilliseconds,
    feedFirstFrameDeadlineMs: 2 * config.feed.heartbeatSilenceMilliseconds,
    onDiagnostic,
    daemonClient,
    transcript: { readers: { claude: fixtureReader } },
  });
  holder.connector = connector;
  process.once("SIGTERM", () => {
    void connector.stop();
    process.exit(0);
  });
  connector.start();
}

function configInput(
  statePath: string,
  uplinkPort: number,
  credentialPath: string,
  feedSocketPath: string,
  clientSocketPath: string,
  daemonProtocolVersion: number,
  daemonSession: string,
): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
      // Never the default under the operator's state home, which other runs share.
      fleet: {
        machines: [{ nodeId: MACHINE_NODE_ID, credentialPath }],
        uplink: { bindHost: "127.0.0.1", port: uplinkPort },
        statePath,
      },
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${feedSocketPath}`,
      nodeId: "transcript-smoke-sidecar",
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
      paths: { stateRoot: join(credentialPath, "..", "connector-state") },
      uplink: {
        url: `ws://127.0.0.1:${String(uplinkPort)}/connector`,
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

function spawnConnector(configPath: string, served: string[]): ChildProcess {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--connector", configPath], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const forward = (label: string) => (chunk: Buffer | string): void => {
    for (const line of chunk.toString().split("\n").filter((text) => text.length > 0)) {
      if (line.startsWith(SERVED_LINE)) {
        served.push(line.slice(SERVED_LINE.length));
      }
      stamp(`connector ${label}: ${line}`);
    }
  };
  child.stdout?.on("data", forward("stdout"));
  child.stderr?.on("data", forward("stderr"));
  return child;
}

type Browser = Readonly<{
  socket: WebSocket;
  waitFor: (predicate: (message: ServerMessage) => boolean, description: string) => Promise<ServerMessage>;
}>;

async function openBrowser(sidecar: ComposedSidecar, name: string): Promise<Browser> {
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
    requestId: `transcript-smoke-hello-${name}`,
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

async function read(browser: Browser, requestId: string, sessionId: string): Promise<ServerMessage> {
  browser.socket.send(JSON.stringify({
    type: "transcript.read",
    requestId,
    nodeId: MACHINE_NODE_ID,
    sessionId,
    vendor: "claude",
    direction: "before",
    limit: 50,
  }));
  const reply = await browser.waitFor(
    (message) => "requestId" in message && message.requestId === requestId,
    `the reply to ${requestId}`,
  );
  stamp(`${requestId} (${sessionId}) answered ${JSON.stringify(reply)}`);
  return reply;
}

async function main(): Promise<number> {
  const herdrBinary = requiredEnvironment("CAIRN_SMOKE_HERDR_BIN");
  const apiSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
  const clientSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
  const daemonProtocolVersion = Number(requiredEnvironment("CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION"));
  const daemonSession = requiredEnvironment("CAIRN_SMOKE_DAEMON_SESSION");
  const workDirectory = requiredEnvironment("CAIRN_SMOKE_WORK_DIRECTORY");
  const herdr = (...args: string[]): string => execFileSync(herdrBinary, args, {
    env: { ...process.env, HERDR_SOCKET_PATH: apiSocketPath },
    encoding: "utf8",
    windowsHide: true,
  });
  const created = JSON.parse(herdr("workspace", "create", "--cwd", workDirectory, "--label", "transcript-smoke", "--no-focus")) as {
    result: { root_pane: { pane_id: string }; workspace: { workspace_id: string } };
  };
  const paneId = created.result.root_pane.pane_id;
  const temporaryDirectory = await mkdtemp(join(workDirectory, "run-"));
  // herdr detects an agent by its foreground process name, and ignores a lifecycle report for a
  // pane running only a shell. A symlink keeps the system binary's signature, which a copy loses.
  const fakeAgent = join(temporaryDirectory, "claude");
  await symlink("/bin/sleep", fakeAgent);
  // herdr binds one session per agent process, so a new session needs a new process.
  const startAgent = (sessionId: string): void => {
    herdr("pane", "run", paneId, `${fakeAgent} 100000`);
    herdr("pane", "report-agent-session", "--source", "herdr:claude", "--agent", "claude", "--agent-session-id", sessionId, paneId);
  };
  startAgent(FIRST_SESSION);

  const credential: MachineCredential = { nodeId: MACHINE_NODE_ID, secret: randomBytes(24).toString("hex") };
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const uplinkPort = await reserveUplinkPort(credential);
  // The sidecar's own feed points at a socket that does not exist, so the session is only
  // reachable through the connector.
  const statePath = join(temporaryDirectory, "fleet-revocation.json");
  const sidecarConfig = configSchema.parse(configInput(
    statePath,
    uplinkPort,
    credentialPath,
    join(temporaryDirectory, "sessions", daemonSession, "absent-feed.sock"),
    clientSocketPath,
    daemonProtocolVersion,
    daemonSession,
  ));
  const connectorConfigPath = join(temporaryDirectory, "connector-config.json");
  await mkdir(join(temporaryDirectory, "connector-state"), { recursive: true });
  await writeFile(
    connectorConfigPath,
    JSON.stringify(configInput(statePath, uplinkPort, credentialPath, apiSocketPath, clientSocketPath, daemonProtocolVersion, daemonSession)),
    { mode: 0o600 },
  );
  const sidecar = await composeSidecar(sidecarConfig);
  const served: string[] = [];
  const connector = spawnConnector(connectorConfigPath, served);
  const checks: Array<readonly [string, boolean]> = [];
  try {
    const browser = await openBrowser(sidecar, "first");
    browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "transcript-smoke-feed" }));
    await browser.waitFor(
      (message) => message.type === "agent.feed.status"
        && message.nodeId === MACHINE_NODE_ID
        && (message.actionCapabilities ?? []).includes("transcript.read"),
      "the connector's leg advertising transcript.read",
    );
    await browser.waitFor(
      (message) => message.type === "agent.state" && message.sessionId === FIRST_SESSION,
      "the feed listing the fixture session",
    );
    stamp(`connector leg admitted for ${MACHINE_NODE_ID} with transcript.read; feed lists ${FIRST_SESSION}`);
    stamp(`herdr lists: ${herdr("agent", "list").trim()}`);

    const listed = await read(browser, "read-listed", FIRST_SESSION);
    checks.push(["the listed session is served", listed.type === "transcript.page" && listed.items.length === 2]);
    const tooSoon = await read(browser, "read-too-soon", FIRST_SESSION);
    checks.push(["a second read inside 500 ms is refused too-soon", tooSoon.type === "error" && tooSoon.code === "too-soon"]);
    const unlisted = await read(browser, "read-unlisted", UNLISTED_SESSION);
    checks.push(["an unlisted session is refused not-found", unlisted.type === "error" && unlisted.code === "not-found"]);

    // The agent exits and the pane stays open: its last session departs into the grace.
    const departed = browser.waitFor(
      (message) => message.type === "agent.gone" && message.sessionId === FIRST_SESSION,
      "the first session's departure",
    );
    herdr("pane", "send-keys", paneId, "ctrl+c");
    stamp(`departure published: ${JSON.stringify(await departed)}`);
    const second = await openBrowser(sidecar, "second");
    const graced = await read(second, "read-departed-within-grace", FIRST_SESSION);
    checks.push(["a departed agent's session is served within the grace", graced.type === "transcript.page"]);
    const nextListed = browser.waitFor(
      (message) => message.type === "agent.state" && message.sessionId === NEXT_SESSION,
      "the pane's next session in the feed",
    );
    startAgent(NEXT_SESSION);
    await nextListed;
    const replacement = await read(second, "read-new-session", NEXT_SESSION);
    checks.push(["the new session is served", replacement.type === "transcript.page"]);
    second.socket.close();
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
    herdr("workspace", "close", created.result.workspace.workspace_id);
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
  stamp(`the connector served: ${JSON.stringify(served)}`);
  checks.push([
    "the connector served exactly the three reads the sidecar let through",
    JSON.stringify(served) === JSON.stringify([
      `${FIRST_SESSION} before 50`,
      `${FIRST_SESSION} before 50`,
      `${NEXT_SESSION} before 50`,
    ]),
  ]);
  for (const [name, passed] of checks) {
    stamp(`${passed ? "PASS" : "FAIL"} ${name}`);
  }
  return checks.length === 6 && checks.every(([, passed]) => passed) ? 0 : 1;
}

if (process.argv[2] === "--connector") {
  const configPath = process.argv[3];
  if (configPath === undefined) {
    throw new Error("--connector needs the config path");
  }
  await runConnector(configPath);
} else {
  process.exitCode = await main();
}
