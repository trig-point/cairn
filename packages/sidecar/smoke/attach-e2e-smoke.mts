#!/usr/bin/env node

// This smoke test crosses a live Herdr daemon boundary. Preconditions:
// Required: CAIRN_SMOKE_HERDR_BIN=<absolute path from command -v herdr>; CAIRN_SMOKE_AGENT_NAME=<live marker agent>
// CAIRN_SMOKE_DAEMON_CLIENT_SOCKET=$HOME/.config/herdr-dev/herdr-client.sock
// CAIRN_SMOKE_DAEMON_API_SOCKET=$HOME/.config/herdr-dev/herdr.sock
// CAIRN_SMOKE_FORK_COMMIT=<git -C "$HOME/Developer/herdr" rev-parse --short HEAD>
// Optional: CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION=<protocol version>
// Optional: CAIRN_SMOKE_SINGLE_IDENTITY=1 gives the connector credential the sidecar's own daemon
// node id, so one identity is both watched over the uplink and driven over the daemon leg. That
// mode also claims a lease and sends one session.input, which the two-identity default cannot do.
// Create the marker pane: herdr pane split --current --direction down --cwd "$PWD" --no-focus
// Start it: herdr agent start cai-1673-marker --kind codex --pane <id> -- -m gpt-6-luna -c model_reasoning_effort=low
// The smoke test prompts this agent for markers; close it afterward: herdr pane close <id>

import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  type PaneOutputMessage,
  type PaneSnapshotMessage,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import {
  composeSidecar,
  runClientHello,
  type ComposedSidecar,
} from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

const runFile = promisify(execFile);
const ALLOWED_ORIGIN = "https://127.0.0.1";
const LOOPBACK_WEBSOCKET_BASE = "ws://127.0.0.1";
const MACHINE_NODE_ID = "attach-e2e-smoke-machine";
const SIDECAR_LOCAL_NODE_ID = "attach-e2e-sidecar-local";
const INPUT_MARKER = "E2E-CAI-1705-INPUT-20260912";
const OBSERVER_GEOMETRY = { width: 100, height: 30 } as const;
const FIRST_MARKER = "E2E-CAI-1673-FIRST-20260910";
const SECOND_MARKER = "E2E-CAI-1673-SECOND-20260910";
const FRAME_WAIT_TIMEOUT_MS = 30_000;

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
    throw new Error(`${name} must be set for the real daemon smoke`);
  }
  return value;
}

function daemonClientSocketPath(): string {
  return requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
}

function daemonApiSocketPath(): string {
  return requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
}

function daemonProtocolVersion(): number {
  return Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? "20");
}

function forkCommit(): string {
  return requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");
}

function herdrBinary(): string {
  return requiredEnvironment("CAIRN_SMOKE_HERDR_BIN");
}

/** Whether the connector dials in under the sidecar's own daemon identity (CAI-1705). */
function singleIdentity(): boolean {
  return (process.env.CAIRN_SMOKE_SINGLE_IDENTITY ?? "") !== "";
}

function machineNodeId(): string {
  return singleIdentity() ? SIDECAR_LOCAL_NODE_ID : MACHINE_NODE_ID;
}

function markerAgentName(): string {
  return requiredEnvironment("CAIRN_SMOKE_AGENT_NAME");
}

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function formatUnknown(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  if (typeof value === "string") {
    return value;
  }
  const serialized = JSON.stringify(value);
  return serialized ?? String(value);
}

async function settle(milliseconds: number): Promise<void> {
  await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function smokeConfigInput(
  uplinkPort: number,
  stateFeedSocketPath: string,
  credentialPath: string,
  maxFrameRingBytes: number,
): CairnConfigInput {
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
      stateFeedUrl: `unix://${stateFeedSocketPath}`,
      nodeId: SIDECAR_LOCAL_NODE_ID,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 4_194_304,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes,
      rebaselineTimeoutMilliseconds: 10_000,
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
      heartbeatSilenceMilliseconds: 10_000,
      heartbeatIntervalMilliseconds: 2_000,
    },
    connector: {
      // The node lock lives under this root, so it goes beside this run's own credential.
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
        clientSocketUrl: `unix://${daemonClientSocketPath()}`,
        protocolVersion: daemonProtocolVersion(),
        forkCommit: forkCommit(),
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: OBSERVER_GEOMETRY.width,
        defaultGeometryHeight: OBSERVER_GEOMETRY.height,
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

type ConsumerFrame = Readonly<{
  raw: string;
  message: ServerMessage;
  arrivedAtMs: number;
}>;

type ConsumerWaiter = Readonly<{
  predicate: (message: ServerMessage) => boolean;
  resolve: (frame: ConsumerFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>;

type ConsumerSocket = Readonly<{
  socket: WebSocket;
  received: ConsumerFrame[];
  waitFor(
    predicate: (message: ServerMessage) => boolean,
    description: string,
    timeoutMs?: number,
  ): Promise<ConsumerFrame>;
}>;

function sidecarWebSocketUrl(address: Readonly<{ host: string; port: number }>): URL {
  const webSocketUrl = new URL(SIDECAR_WEBSOCKET_PATH, LOOPBACK_WEBSOCKET_BASE);
  webSocketUrl.hostname = address.host;
  webSocketUrl.port = String(address.port);
  return webSocketUrl;
}

async function openConsumer(sidecar: ComposedSidecar): Promise<ConsumerSocket> {
  const socket = new WebSocket(sidecarWebSocketUrl(sidecar.address), [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    socket.once("open", resolvePromise);
    socket.once("error", rejectPromise);
  });
  const received: ConsumerFrame[] = [];
  const waiters: ConsumerWaiter[] = [];
  const rejectWaiters = (error: Error): void => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  socket.on("error", (error: Error) => rejectWaiters(error));
  socket.on("close", () => rejectWaiters(new Error("browser WebSocket closed")));
  socket.on("message", (data: RawData) => {
    const raw = decodeSocketText(data);
    const frame: ConsumerFrame = {
      raw,
      message: JSON.parse(raw) as ServerMessage,
      arrivedAtMs: Date.now(),
    };
    received.push(frame);
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame.message));
    if (waiterIndex < 0) {
      return;
    }
    const [waiter] = waiters.splice(waiterIndex, 1);
    if (waiter === undefined) {
      return;
    }
    clearTimeout(waiter.timer);
    waiter.resolve(frame);
  });
  return {
    socket,
    received,
    waitFor: async (
      predicate,
      description,
      timeoutMs = FRAME_WAIT_TIMEOUT_MS,
    ): Promise<ConsumerFrame> => {
      const existingFrame = received.find((frame) => predicate(frame.message));
      if (existingFrame !== undefined) {
        return existingFrame;
      }
      return await new Promise<ConsumerFrame>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          const waiterIndex = waiters.findIndex((waiter) => waiter.timer === timer);
          if (waiterIndex >= 0) {
            waiters.splice(waiterIndex, 1);
          }
          rejectPromise(new Error(`timed out waiting for ${description}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: resolvePromise,
          reject: rejectPromise,
          timer,
        });
      });
    },
  };
}

type ConnectorProcess = Readonly<{
  child: ChildProcess;
  lines: string[];
  stop(): Promise<void>;
}>;

type OutputCollector = {
  pending: string;
  append(chunk: Buffer | string): void;
  finish(): void;
};

function outputCollector(
  lines: string[],
  label: string,
): OutputCollector {
  let pending = "";
  const appendLine = (line: string): void => {
    if (line.length === 0) {
      return;
    }
    lines.push(line);
    stamp(`${label}: ${line}`);
  };
  return {
    get pending(): string {
      return pending;
    },
    set pending(value: string) {
      pending = value;
    },
    append(chunk: Buffer | string): void {
      pending += chunk.toString();
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex >= 0) {
        appendLine(pending.slice(0, newlineIndex).replace(/\r$/u, ""));
        pending = pending.slice(newlineIndex + 1);
        newlineIndex = pending.indexOf("\n");
      }
    },
    finish(): void {
      if (pending.length > 0) {
        appendLine(pending);
        pending = "";
      }
    },
  };
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.off("exit", handleExit);
      rejectPromise(new Error(`process ${String(child.pid)} did not exit within ${timeoutMs} ms`));
    }, timeoutMs);
    const handleExit = (): void => {
      clearTimeout(timer);
      resolvePromise();
    };
    child.once("exit", handleExit);
  });
}

async function spawnConnector(configHome: string): Promise<ConnectorProcess> {
  const child = spawn(process.execPath, [connectorEntryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines: string[] = [];
  const stdoutCollector = outputCollector(lines, "connector stdout");
  const stderrCollector = outputCollector(lines, "connector stderr");
  child.stdout?.on("data", (chunk: Buffer | string) => stdoutCollector.append(chunk));
  child.stderr?.on("data", (chunk: Buffer | string) => stderrCollector.append(chunk));
  child.once("close", () => {
    stdoutCollector.finish();
    stderrCollector.finish();
  });
  let stopPromise: Promise<void> | undefined;
  const stop = async (): Promise<void> => {
    stopPromise ??= (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      try {
        await waitForExit(child, 5_000);
      } catch {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await waitForExit(child, 5_000);
      }
      assert.ok(
        child.exitCode !== null || child.signalCode !== null,
        `connector process ${String(child.pid)} remained alive after teardown`,
      );
    })();
    await stopPromise;
  };
  const startupDeadline = Date.now() + 15_000;
  while (Date.now() < startupDeadline) {
    if (lines.some((line) => line.includes("dialling the sidecar"))) {
      return { child, lines, stop };
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`connector exited before dialing: ${lines.join(" | ")}`);
    }
    await settle(50);
  }
  await stop();
  throw new Error(`connector never announced its dial: ${lines.join(" | ")}`);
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

async function writeConfigHome(
  directory: string,
  config: CairnConfigInput,
): Promise<string> {
  await mkdir(join(directory, "cairn"), { recursive: true });
  await writeFile(join(directory, "cairn", "config.json"), JSON.stringify(config), {
    encoding: "utf8",
    mode: 0o600,
  });
  return directory;
}

async function writeSmokeConfig(
  temporaryDirectory: string,
  uplinkPort: number,
  maxFrameRingBytes: number,
  credential: MachineCredential,
): Promise<Readonly<{ config: CairnConfig; connectorConfigHome: string }>> {
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(credential), {
    encoding: "utf8",
    mode: 0o600,
  });
  // The two-identity default points the sidecar's own feed at a socket that does not exist, so the
  // roster can only come from the connector. In single-identity mode that feed is the only one the
  // admitted row has, so it is the live daemon socket.
  const sidecarFeedSocketPath = singleIdentity()
    ? daemonApiSocketPath()
    : join(temporaryDirectory, "sidecar-feed.sock");
  const sidecarConfigInput = smokeConfigInput(
    uplinkPort,
    sidecarFeedSocketPath,
    credentialPath,
    maxFrameRingBytes,
  );
  const connectorConfigInput = smokeConfigInput(
    uplinkPort,
    daemonApiSocketPath(),
    credentialPath,
    maxFrameRingBytes,
  );
  const config = configSchema.parse(sidecarConfigInput);
  configSchema.parse(connectorConfigInput);
  const connectorConfigHome = await writeConfigHome(
    join(temporaryDirectory, "connector-config"),
    connectorConfigInput,
  );
  return { config, connectorConfigHome };
}

type Rig = Readonly<{
  sidecar: ComposedSidecar;
  connector: ConnectorProcess;
  consumer: ConsumerSocket;
  temporaryDirectory: string;
}>;

async function buildRig(): Promise<Rig> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-1673-attach-e2e-"));
  let sidecar: ComposedSidecar | undefined;
  let connector: ConnectorProcess | undefined;
  let consumer: ConsumerSocket | undefined;
  try {
    const credential: MachineCredential = {
      nodeId: machineNodeId(),
      secret: randomBytes(24).toString("hex"),
    };
    const uplinkPort = await reserveUplinkPort(credential);
    const written = await writeSmokeConfig(
      temporaryDirectory,
      uplinkPort,
      1_048_576,
      credential,
    );
    sidecar = await composeSidecar(written.config);
    assert.ok(sidecar.connectorUplink !== undefined, "sidecar composed connector.uplink");
    connector = await spawnConnector(written.connectorConfigHome);
    consumer = await openConsumer(sidecar);
    await runClientHello(consumer.socket, {
      requestId: "attach-e2e-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 5_000,
    });
    return { sidecar, connector, consumer, temporaryDirectory };
  } catch (error: unknown) {
    consumer?.socket.close();
    void connector?.stop();
    await sidecar?.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
    throw error;
  }
}

async function tearDown(rig: Rig): Promise<void> {
  rig.consumer.socket.close();
  void rig.connector.stop();
  await rig.sidecar.close();
  await rm(rig.temporaryDirectory, { force: true, recursive: true });
}

async function printMarker(marker: string): Promise<void> {
  const prompt = `Use your Bash tool to run exactly: printf '%s\\n' '${marker}'. Do not change files. After it completes, stop.`;
  await runFile(herdrBinary(), ["agent", "prompt", markerAgentName(), prompt], { windowsHide: true });
}

function paneFrameOf(frame: ConsumerFrame): PaneOutputMessage | PaneSnapshotMessage | undefined {
  return frame.message.type === "pane.output" || frame.message.type === "pane.snapshot"
    ? frame.message
    : undefined;
}

function paneBytes(frame: ConsumerFrame): Buffer {
  const paneFrame = paneFrameOf(frame);
  return paneFrame === undefined ? Buffer.alloc(0) : Buffer.from(paneFrame.data, "base64");
}

type FeedIdentity = Readonly<{
  nodeId: string;
  sessionId: string;
  paneId: string;
}>;

function identityFromFeed(frame: ConsumerFrame): FeedIdentity | undefined {
  if (frame.message.type !== "agent.state" || frame.message.sessionId === null) {
    return undefined;
  }
  if (frame.message.name !== markerAgentName()) {
    return undefined;
  }
  assert.ok(frame.message.nodeId !== undefined, "agent.state carried nodeId");
  return {
    nodeId: frame.message.nodeId,
    sessionId: frame.message.sessionId,
    paneId: frame.message.paneId,
  };
}

async function processTree(rig: Rig): Promise<string> {
  const connectorPid = rig.connector.child.pid;
  assert.ok(connectorPid !== undefined, "connector process has a pid");
  const result = await runFile("ps", [
    "-o",
    "pid,ppid,command",
    "-p",
    `${process.pid},${String(connectorPid)}`,
  ], { windowsHide: true });
  return result.stdout.trimEnd();
}

function startSidecarLogCapture(): Readonly<{ lines: string[]; restore(): void }> {
  const lines: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...argumentsList: unknown[]): void => {
    lines.push(argumentsList.map(formatUnknown).join(" "));
    originalConsoleError(...argumentsList);
  };
  return {
    lines,
    restore(): void {
      console.error = originalConsoleError;
    },
  };
}

function printEvidence(
  rig: Rig | undefined,
  sidecarLogs: readonly string[],
  processTreeOutput: string,
  failure: unknown,
): void {
  process.stdout.write("ATTACH_E2E_EVIDENCE_BEGIN\n");
  process.stdout.write(`FAILURE ${failure === undefined ? "none" : formatUnknown(failure)}\n`);
  if (rig === undefined) {
    process.stdout.write("FRAMES unavailable, the rig did not start\n");
  } else {
    process.stdout.write("FRAMES_BEGIN\n");
    for (const frame of rig.consumer.received) {
      process.stdout.write(`${frame.raw}\n`);
    }
    process.stdout.write("FRAMES_END\n");
    process.stdout.write("CONNECTOR_LOGS_BEGIN\n");
    if (rig.connector.lines.length === 0) {
      process.stdout.write("NONE\n");
    } else {
      for (const line of rig.connector.lines) {
        process.stdout.write(`${line}\n`);
      }
    }
    process.stdout.write("CONNECTOR_LOGS_END\n");
  }
  process.stdout.write("SIDECAR_LOGS_BEGIN\n");
  if (sidecarLogs.length === 0) {
    process.stdout.write("NONE\n");
  } else {
    for (const line of sidecarLogs) {
      process.stdout.write(`${line}\n`);
    }
  }
  process.stdout.write("SIDECAR_LOGS_END\n");
  process.stdout.write("PROCESS_TREE_BEGIN\n");
  process.stdout.write(`${processTreeOutput.length === 0 ? "unavailable" : processTreeOutput}\n`);
  process.stdout.write("PROCESS_TREE_END\n");
  process.stdout.write("ATTACH_E2E_EVIDENCE_END\n");
}

async function main(): Promise<void> {
  const sidecarLogCapture = startSidecarLogCapture();
  let rig: Rig | undefined;
  let processTreeOutput = "";
  let failure: unknown;
  try {
    stamp("reusing the running Herdr daemon from the smoke environment");
    stamp(`first marker=${FIRST_MARKER}`);
    await printMarker(FIRST_MARKER);
    rig = await buildRig();
    await settle(1_000);

    rig.consumer.socket.send(JSON.stringify({
      type: "agent.feed.subscribe",
      requestId: "attach-e2e-feed",
    }));
    const identityFrame = await rig.consumer.waitFor(
      (message) => message.type === "agent.state"
        && message.name === markerAgentName()
        && message.sessionId !== null,
      `agent.state for ${markerAgentName()} with a session id`,
    );
    const identity = identityFromFeed(identityFrame);
    assert.ok(identity !== undefined, "feed identity resolved from agent.state");
    stamp(`target identity came from feed nodeId=${identity.nodeId} sessionId=${identity.sessionId} paneId=${identity.paneId}`);

    const attachRequestId = "attach-e2e-pane-attach";
    rig.consumer.socket.send(JSON.stringify({
      type: "pane.attach",
      requestId: attachRequestId,
      nodeId: identity.nodeId,
      sessionId: identity.sessionId,
      paneId: identity.paneId,
    }));
    const attached = await rig.consumer.waitFor(
      (message) => message.type === "pane.attached" && message.requestId === attachRequestId,
      "pane.attached",
    );
    assert.equal(attached.message.type, "pane.attached");
    assert.equal("sessionId" in attached.message ? attached.message.sessionId : null, identity.sessionId);
    assert.equal("paneId" in attached.message ? attached.message.paneId : null, identity.paneId);

    const snapshot = await rig.consumer.waitFor(
      (message) => message.type === "pane.snapshot"
        && message.requestId === attachRequestId
        && "paneId" in message && message.paneId === identity.paneId,
      "pane.snapshot with full baseline",
    );
    assert.equal(snapshot.message.type, "pane.snapshot");
    assert.equal(snapshot.message.full, true);
    assert.deepEqual(snapshot.message.geometry, OBSERVER_GEOMETRY);
    assert.ok(
      paneBytes(snapshot).includes(Buffer.from(FIRST_MARKER)),
      `the full snapshot did not contain ${FIRST_MARKER}`,
    );

    stamp(`second marker=${SECOND_MARKER}`);
    await printMarker(SECOND_MARKER);
    const diff = await rig.consumer.waitFor(
      (message) => message.type === "pane.output"
        && "paneId" in message && message.paneId === identity.paneId
        && !message.full
        && paneBytes({ raw: "", message, arrivedAtMs: Date.now() }).includes(Buffer.from(SECOND_MARKER)),
      `pane.output carrying ${SECOND_MARKER}`,
    );
    assert.equal(diff.message.type, "pane.output");
    assert.equal(diff.message.full, false);
    assert.ok(paneBytes(diff).includes(Buffer.from(SECOND_MARKER)));
    const rosterNodeIds = new Set(
      rig.consumer.received
        .map((frame) => frame.message as ServerMessage & Readonly<{ nodeId?: string }>)
        .filter((message) => message.type === "agent.feed.status" && message.nodeId !== undefined)
        .map((message) => message.nodeId as string),
    );
    stamp(`roster machines=[${[...rosterNodeIds].join(", ")}] count=${rosterNodeIds.size}`);

    if (singleIdentity()) {
      assert.deepEqual(
        [...rosterNodeIds],
        [SIDECAR_LOCAL_NODE_ID],
        "the single-identity run must show exactly one machine",
      );
      const leaseRequestId = "attach-e2e-lease";
      rig.consumer.socket.send(JSON.stringify({
        type: "lease.claim",
        requestId: leaseRequestId,
        nodeId: identity.nodeId,
        sessionId: identity.sessionId,
      }));
      const granted = await rig.consumer.waitFor(
        (message) => message.type === "lease.granted" && message.requestId === leaseRequestId,
        "lease.granted on the identity the uplink is watching",
      );
      assert.equal(granted.message.type, "lease.granted");
      const inputRequestId = "attach-e2e-input";
      rig.consumer.socket.send(JSON.stringify({
        type: "session.input",
        requestId: inputRequestId,
        nodeId: identity.nodeId,
        sessionId: identity.sessionId,
        epoch: granted.message.type === "lease.granted" ? granted.message.epoch : undefined,
        data: INPUT_MARKER,
      }));
      const accepted = await rig.consumer.waitFor(
        (message) => message.type === "input.accepted" && message.requestId === inputRequestId,
        "input.accepted on the identity the uplink is watching",
      );
      assert.equal(accepted.message.type, "input.accepted");
      // input.accepted is itself the observation: the handler polls pane.read on this node id and
      // refuses the input when the delivery is not seen, so acceptance means delivered and observed.
      stamp(
        `input delivered and observed on nodeId=${identity.nodeId} sessionId=${identity.sessionId} data=${INPUT_MARKER}`,
      );
      const uplinkPaneFrames = rig.consumer.received.filter(
        (frame) => paneFrameOf(frame) !== undefined,
      ).length;
      stamp(`uplink pane frames watched on this same identity=${uplinkPaneFrames}`);
    }
    processTreeOutput = await processTree(rig);
    stamp("PASS pane.attached, full pane.snapshot with the first marker, and a subsequent pane.output with the second marker");
  } catch (error: unknown) {
    failure = error;
    stamp(`FAIL ${formatUnknown(error)}`);
  } finally {
    if (rig !== undefined && processTreeOutput.length === 0) {
      try {
        processTreeOutput = await processTree(rig);
      } catch (error: unknown) {
        processTreeOutput = `process tree unavailable: ${formatUnknown(error)}`;
      }
    }
    if (rig !== undefined) {
      try {
        await tearDown(rig);
      } catch (error: unknown) {
        failure ??= error;
        stamp(`teardown failure: ${formatUnknown(error)}`);
      }
    }
    sidecarLogCapture.restore();
  }
  printEvidence(rig, sidecarLogCapture.lines, processTreeOutput, failure);
  if (failure !== undefined) {
    throw failure instanceof Error ? failure : new Error(formatUnknown(failure));
  }
}

await main();
