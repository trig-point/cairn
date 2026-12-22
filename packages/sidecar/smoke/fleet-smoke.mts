#!/usr/bin/env node
// Observational smokes for task 2.10 across every real boundary: the cairn-connector executable
// spawned as its own process beside the live herdr daemon, a sidecar composed here, and a scripted
// frame consumer on the sidecar's WebSocket.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createTcpServer, connect as connectTcp, type Server as TcpServer, type Socket } from "node:net";
import { execFile } from "node:child_process";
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
import { composeSidecar, runClientHello, type SidecarHandle } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { acceptedQuietLatencyMs } from "./quiet-delivery.mts";

const runFile = promisify(execFile);
const ALLOWED_ORIGIN = "https://127.0.0.1";
const LOOPBACK_WEBSOCKET_BASE = "ws://127.0.0.1";
const NODE_ID = "smoke-machine";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "cai-1418-smoke-secret-value" };
const OBSERVER_GEOMETRY = { width: 120, height: 40 } as const;
const SIDECAR_LOCAL_NODE_ID = "smoke-sidecar-local";

/**
 * Written before the smoke runs, from the condition 1 probes on this machine: a flooding pane
 * rendered about 16.5 frames per second at roughly 22 kilobytes per second, and a concurrent quiet
 * session's end-to-end latency was 8 ms minimum, 44 ms median, 147 ms maximum.
 */
const QUIET_SESSION_LATENCY_CEILING_MS = 500;

/** Enough arrivals that the widest gap is a measurement rather than an accident of two frames. */
const QUIET_MINIMUM_FRAMES = 5;
const QUEUE_DEPTH_CEILING = 256;
const MAX_PENDING_BYTES = 1_048_576;

/**
 * The configured ring holds roughly 37 seconds of this flood, so at the production bound the
 * overflow transition never fires. S3b tightens the ring to 64 KiB, about 2 seconds of the same
 * flood, so the transition is real rather than an assertion that cannot fail.
 */
const TIGHT_RING_BYTES = 65_536;

/** Past the WebSocket upgrade and into frame traffic, so the hold acts on a live session. */
const HOLD_BACK_AFTER_MS = 2_500;

const connectorEntryPoint = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "connector",
  "dist",
  "bin.js",
);

/** No default: a machine-specific path baked in here would be a literal outside the config layer. */
function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

// Read where they are used, not at load: the controls below judge the smoke's own helpers and
// must run on a machine with no daemon at all, which is where CI would run them.
const daemonClientSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const daemonApiSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const daemonProtocolVersion = Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? "20");
const forkCommit = (): string => requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");
const floodingPaneId = process.env.CAIRN_SMOKE_FLOOD_PANE ?? "w0P:p1";
const quietPaneId = process.env.CAIRN_SMOKE_QUIET_PANE ?? "w0Q:p1";
const stage = process.argv[2] ?? "all";

/**
 * The environment every child of this smoke runs with. herdr's CLI follows HERDR_SOCKET_PATH, and a
 * smoke started from inside a herdr pane inherits the live daemon's socket, so without this the
 * flood would be typed into the operator's session instead of the target daemon.
 */
function isolatedDaemonEnvironment(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("HERDR_")) {
      environment[name] = value;
    }
  }
  return { ...environment, HERDR_SOCKET_PATH: daemonApiSocketPath(), ...extra };
}

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

async function settle(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * The written form, not the parsed one: parsing turns a secret into a SecretValue, so a parsed
 * config serialized back to JSON is not a config the loader will accept.
 */
function smokeConfigInput(
  uplinkPort: number,
  dialPort: number,
  stateFeedSocketPath: string,
  credentialPath: string,
  maxFrameRingBytes: number,
  maxPendingBytes: number,
): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    // The sidecar's copy names a socket nothing serves, so its own daemon leg reports unavailable
    // and every agent this smoke observes arrived over the connector's leg. The connector's copy
    // names the real daemon: two processes, two config files, which is the deployment shape.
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
        url: `ws://127.0.0.1:${dialPort}/connector`,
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
        protocolVersion: daemonProtocolVersion,
        forkCommit: forkCommit(),
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: OBSERVER_GEOMETRY.width,
        defaultGeometryHeight: OBSERVER_GEOMETRY.height,
        maxPendingFrames: QUEUE_DEPTH_CEILING,
        maxPendingBytes,
        reobserveBudget: 64,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 10_000,
      },
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
}

type ConsumerFrame = Readonly<{ raw: string; message: ServerMessage; arrivedAtMs: number }>;

type ConsumerSocket = Readonly<{
  socket: WebSocket;
  received: ConsumerFrame[];
  waitFor(
    predicate: (message: ServerMessage) => boolean,
    description: string,
    timeoutMs?: number,
  ): Promise<ConsumerFrame>;
}>;

/** Built from the address the sidecar actually bound, so no machine address is written here. */
function sidecarWebSocketUrl(address: Readonly<{ host: string; port: number }>): URL {
  const webSocketUrl = new URL(SIDECAR_WEBSOCKET_PATH, LOOPBACK_WEBSOCKET_BASE);
  webSocketUrl.hostname = address.host;
  webSocketUrl.port = String(address.port);
  return webSocketUrl;
}

async function openConsumer(sidecar: SidecarHandle): Promise<ConsumerSocket> {
  const socket = new WebSocket(sidecarWebSocketUrl(sidecar.address), [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const received: ConsumerFrame[] = [];
  const waiters: {
    predicate: (message: ServerMessage) => boolean;
    resolve: (frame: ConsumerFrame) => void;
  }[] = [];
  socket.on("message", (data: RawData) => {
    const raw = decodeSocketText(data);
    const frame: ConsumerFrame = {
      raw,
      message: JSON.parse(raw) as ServerMessage,
      arrivedAtMs: Date.now(),
    };
    received.push(frame);
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame.message));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      waiter?.resolve(frame);
    }
  });
  return {
    socket,
    received,
    waitFor: async (predicate, description, timeoutMs = 20_000) => {
      const existing = received.find((frame) => predicate(frame.message));
      if (existing !== undefined) {
        return existing;
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for ${description}`)),
          timeoutMs,
        );
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
  };
}

type ConnectorProcess = Readonly<{
  child: ChildProcess;
  lines: string[];
  /** The same lines with the time each arrived, for measuring when the connector said something. */
  timedLines: { line: string; atMs: number }[];
  stop(): void;
}>;

/**
 * The connector as it actually ships: its own process, started from the built executable, reading
 * a config file it resolves for itself. Nothing of it is constructed here.
 */
async function spawnConnector(configHome: string): Promise<ConnectorProcess> {
  const child = spawn(process.execPath, [connectorEntryPoint], {
    env: isolatedDaemonEnvironment({ XDG_CONFIG_HOME: configHome }),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines: string[] = [];
  const timedLines: { line: string; atMs: number }[] = [];
  const collect = (chunk: Buffer): void => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.length === 0) {
        continue;
      }
      lines.push(line);
      timedLines.push({ line, atMs: Date.now() });
      stamp(`connector process: ${line}`);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const started = Date.now() + 15_000;
  while (Date.now() < started) {
    if (lines.some((line) => line.includes("dialling the sidecar"))) {
      return { child, lines, timedLines, stop: () => child.kill("SIGTERM") };
    }
    if (child.exitCode !== null) {
      throw new Error(`the connector process exited ${child.exitCode}: ${lines.join(" | ")}`);
    }
    await settle(50);
  }
  child.kill("SIGKILL");
  throw new Error(`the connector process never announced its dial: ${lines.join(" | ")}`);
}

/**
 * How the relay slows the one connection it throttles. Holding back stops reading in bursts; a
 * rate reads at a steady byte budget, which is what a genuinely slow link looks like to the sender.
 * A rate of `undefined` throttles nothing and only counts, which is the control.
 */
type RelayThrottle =
  | Readonly<{ kind: "hold-back"; pauseMs: number; resumeMs: number }>
  | Readonly<{ kind: "rate"; bytesPerSecond: number | undefined }>;

type RelayOptions = Readonly<{ throttledConnectionIndex: number; throttle: RelayThrottle }>;

type RelayedBytes = { bytes: number; firstAtMs: number; lastAtMs: number };

/**
 * A TCP relay in front of the uplink that slows READING one connection. Loopback drains a socket
 * the instant it is written, so nothing else in this smoke can make a connector leg back up, and a
 * byte ceiling that never bites is a bound nobody has observed.
 */
class ThrottlingUplinkRelay {
  private readonly server: TcpServer;
  private readonly upstreamPort: number;
  private readonly options: RelayOptions;
  private connectionCount = 0;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Every socket this relay accepted or opened, because a net server's close waits on all of them. */
  private readonly sockets: Socket[] = [];
  /** Bytes the connector wrote on each connection, keyed by the order the connections arrived. */
  private readonly fromConnector = new Map<number, RelayedBytes>();

  private constructor(server: TcpServer, upstreamPort: number, options: RelayOptions) {
    this.server = server;
    this.upstreamPort = upstreamPort;
    this.options = options;
  }

  public static async start(
    upstreamPort: number,
    options: RelayOptions,
  ): Promise<ThrottlingUplinkRelay> {
    const server = createTcpServer();
    const relay = new ThrottlingUplinkRelay(server, upstreamPort, options);
    server.on("connection", (clientSocket) => relay.accept(clientSocket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    return relay;
  }

  public get port(): number {
    const address = this.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the throttling relay is not listening on a network address");
    }
    return address.port;
  }

  public relayedFromConnector(connectionIndex: number): Readonly<RelayedBytes> | undefined {
    const relayed = this.fromConnector.get(connectionIndex);
    return relayed === undefined ? undefined : { ...relayed };
  }

  public async close(): Promise<void> {
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    // A held-back socket is paused rather than closed, and server.close waits for every connection
    // it accepted, so releasing them is what makes this close finite.
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.length = 0;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private later(callback: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, delayMs);
    this.timers.add(timer);
  }

  private accept(clientSocket: Socket): void {
    this.connectionCount += 1;
    const connectionIndex = this.connectionCount;
    const upstream = connectTcp(this.upstreamPort, "127.0.0.1");
    this.sockets.push(clientSocket, upstream);
    const drop = (): void => {
      clientSocket.destroy();
      upstream.destroy();
    };
    clientSocket.on("error", drop);
    upstream.on("error", drop);
    clientSocket.on("data", (chunk: Buffer) => {
      const nowMs = Date.now();
      const relayed = this.fromConnector.get(connectionIndex);
      if (relayed === undefined) {
        this.fromConnector.set(connectionIndex, { bytes: chunk.byteLength, firstAtMs: nowMs, lastAtMs: nowMs });
      } else {
        relayed.bytes += chunk.byteLength;
        relayed.lastAtMs = nowMs;
      }
    });
    upstream.pipe(clientSocket);
    const throttle = this.options.throttle;
    if (connectionIndex !== this.options.throttledConnectionIndex) {
      clientSocket.pipe(upstream);
      return;
    }
    if (throttle.kind === "rate") {
      this.readAtRate(clientSocket, upstream, connectionIndex, throttle.bytesPerSecond);
      return;
    }
    clientSocket.pipe(upstream);
    const holdBack = (): void => {
      if (clientSocket.destroyed) {
        return;
      }
      // unpipe THEN pause: a piped source resumes itself whenever its destination drains, so a
      // bare pause is undone within the tick and the leg never actually falls behind.
      clientSocket.unpipe(upstream);
      clientSocket.pause();
      stamp(`relay: connection ${connectionIndex} held back for ${throttle.pauseMs} ms`);
      this.later(() => {
        if (clientSocket.destroyed) {
          return;
        }
        clientSocket.pipe(upstream);
        stamp(`relay: connection ${connectionIndex} reading again`);
        this.later(holdBack, throttle.resumeMs);
      }, throttle.pauseMs);
    };
    // Not from the first byte: holding back during the WebSocket upgrade stalls the handshake, and
    // a session that never opened proves nothing about a session that is behind.
    this.later(holdBack, HOLD_BACK_AFTER_MS);
  }

  /**
   * A token bucket on reads: after each chunk the socket stays paused until the budget has paid
   * for it, so the kernel buffers behind it fill at the flood rate minus this one.
   */
  private readAtRate(
    clientSocket: Socket,
    upstream: Socket,
    connectionIndex: number,
    bytesPerSecond: number | undefined,
  ): void {
    stamp(
      `relay: connection ${connectionIndex} reads at ${bytesPerSecond === undefined ? "an unthrottled rate" : `${bytesPerSecond} bytes per second`}`,
    );
    let paidUntilMs = Date.now();
    clientSocket.on("data", (chunk: Buffer) => {
      upstream.write(chunk);
      if (bytesPerSecond === undefined) {
        return;
      }
      paidUntilMs = Math.max(paidUntilMs, Date.now()) + (chunk.byteLength / bytesPerSecond) * 1_000;
      const waitMs = paidUntilMs - Date.now();
      if (waitMs <= 0) {
        return;
      }
      clientSocket.pause();
      this.later(() => {
        if (!clientSocket.destroyed) {
          clientSocket.resume();
        }
      }, waitMs);
    });
  }
}

type Rig = Readonly<{
  uplink: ConnectorUplinkServer;
  sidecar: SidecarHandle;
  connector: ConnectorProcess;
  consumer: ConsumerSocket;
  temporaryDirectory: string;
  uplinkPort: number;
  relay?: ThrottlingUplinkRelay | undefined;
}>;

/**
 * A port the uplink can bind, learned by binding and releasing one: the config names the uplink's
 * port and the connector's URL, and both are written before composeSidecar binds anything.
 */
async function reserveUplinkPort(): Promise<number> {
  const holder = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([CREDENTIAL]),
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
  await writeFile(join(directory, "cairn", "config.json"), JSON.stringify(config), "utf8");
  return directory;
}

async function writeSmokeConfig(
  temporaryDirectory: string,
  uplinkPort: number,
  dialPort: number,
  maxFrameRingBytes: number,
  maxPendingBytes: number,
): Promise<Readonly<{ config: CairnConfig; connectorConfigHome: string }>> {
  const deadFeedSocketPath = join(temporaryDirectory, ["nothing", "sock"].join("."));
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(CREDENTIAL), "utf8");
  const config = configSchema.parse(
    smokeConfigInput(
      uplinkPort,
      dialPort,
      deadFeedSocketPath,
      credentialPath,
      maxFrameRingBytes,
      maxPendingBytes,
    ),
  );
  const connectorConfig = smokeConfigInput(
    uplinkPort,
    dialPort,
    daemonApiSocketPath(),
    credentialPath,
    maxFrameRingBytes,
    maxPendingBytes,
  );
  const connectorConfigHome = await writeConfigHome(
    join(temporaryDirectory, "connector-config"),
    connectorConfig,
  );
  return { config, connectorConfigHome };
}

async function buildRig(
  maxFrameRingBytes = 1_048_576,
  maxPendingBytes = MAX_PENDING_BYTES,
  relayOptions?: RelayOptions,
): Promise<Rig> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-1418-smoke-"));
  const uplinkPort = await reserveUplinkPort();
  const relay = relayOptions === undefined
    ? undefined
    : await ThrottlingUplinkRelay.start(uplinkPort, relayOptions);
  const written = await writeSmokeConfig(
    temporaryDirectory,
    uplinkPort,
    relay?.port ?? uplinkPort,
    maxFrameRingBytes,
    maxPendingBytes,
  );
  // The sidecar composes its own uplink from the config, which is the production path; nothing
  // here injects a pane source or a feed source.
  const sidecar = await composeSidecar(written.config);
  const uplink = sidecar.connectorUplink;
  assert.ok(uplink !== undefined, "composeSidecar composed the fleet leg from the config");
  const connector = await spawnConnector(written.connectorConfigHome);
  const consumer = await openConsumer(sidecar);
  await runClientHello(consumer.socket, {
    requestId: "smoke-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 5_000,
  });
  return { uplink, sidecar, connector, consumer, temporaryDirectory, uplinkPort, relay };
}

async function tearDown(rig: Rig): Promise<void> {
  rig.consumer.socket.close();
  void rig.connector.stop();
  await settle(300);
  await rig.sidecar.close();
  await rig.relay?.close();
  await rm(rig.temporaryDirectory, { force: true, recursive: true });
}

async function pokePane(paneId: string, text: string): Promise<void> {
  const herdrBinary = requiredEnvironment("CAIRN_SMOKE_HERDR_BIN");
  const env = isolatedDaemonEnvironment();
  await runFile(herdrBinary, ["pane", "send-text", paneId, text], { env, windowsHide: true });
  await runFile(herdrBinary, ["pane", "send-keys", paneId, "Enter"], { env, windowsHide: true });
}

async function attach(
  rig: Rig,
  sessionId: string,
  paneId: string,
  requestId: string,
): Promise<void> {
  rig.consumer.socket.send(
    JSON.stringify({ type: "pane.attach", requestId, nodeId: NODE_ID, sessionId, paneId }),
  );
  const attached = await rig.consumer.waitFor(
    (message) => message.type === "pane.attached" && message.requestId === requestId,
    `pane.attached for ${paneId}`,
  );
  stamp(attached.raw.slice(0, 400));
}

type PaneFrameMessage = Extract<PaneOutputMessage | PaneSnapshotMessage, { paneId: string }>;

function paneFrameOf(frame: ConsumerFrame): PaneFrameMessage | undefined {
  return (frame.message.type === "pane.output" || frame.message.type === "pane.snapshot") && "paneId" in frame.message
    ? frame.message
    : undefined;
}

function paneFramesFor(rig: Rig, observedFrom: number, paneId: string): readonly ConsumerFrame[] {
  return rig.consumer.received
    .slice(observedFrom)
    .filter((frame) => paneFrameOf(frame)?.paneId === paneId);
}

function frameByteLength(frame: ConsumerFrame): number {
  return Buffer.from(paneFrameOf(frame)?.data ?? "", "base64").byteLength;
}

function isOverflowBump(frame: ConsumerFrame): boolean {
  const paneFrame = paneFrameOf(frame);
  return paneFrame?.epochReason === "overflow" && paneFrame.full;
}

type ResetCycle = Readonly<{
  epoch: number;
  epochReason: string;
  fullFrames: number;
  framesDelivered: number;
}>;

/**
 * Frames grouped by the epoch they actually carry. Starting a cycle at every full frame made a
 * duplicate full frame inside one epoch look like a new cycle, so the one-full-per-cycle
 * assertion could not fail on the thing it was written to catch.
 */
function resetCyclesByEpoch(frames: readonly ConsumerFrame[]): readonly ResetCycle[] {
  const cycles = new Map<number, { epochReason: string; fullFrames: number; framesDelivered: number }>();
  const order: number[] = [];
  for (const frame of frames) {
    const paneFrame = paneFrameOf(frame);
    if (paneFrame === undefined) {
      continue;
    }
    let cycle = cycles.get(paneFrame.epoch);
    if (cycle === undefined) {
      cycle = { epochReason: paneFrame.epochReason, fullFrames: 0, framesDelivered: 0 };
      cycles.set(paneFrame.epoch, cycle);
      order.push(paneFrame.epoch);
    }
    cycle.framesDelivered += 1;
    if (paneFrame.full) {
      cycle.fullFrames += 1;
    }
  }
  return order.map((epoch) => ({ epoch, ...cycles.get(epoch)! }));
}

/**
 * The first frame the resize epoch delivered. A frame from an older epoch can arrive inside the
 * same window without the resize having gone wrong, so the pick is by epoch rather than by order.
 */
function firstFrameOfEpoch(
  frames: readonly ConsumerFrame[],
  epoch: number,
): ConsumerFrame | undefined {
  return frames.find((frame) => paneFrameOf(frame)?.epoch === epoch);
}

function syntheticFrame(
  epoch: number,
  sequence: number,
  full: boolean,
  epochReason: string,
): ConsumerFrame {
  const message = {
    type: "pane.output",
    paneId: floodingPaneId,
    epoch,
    sequence,
    full,
    truncated: false,
    geometry: { width: OBSERVER_GEOMETRY.width, height: OBSERVER_GEOMETRY.height },
    epochReason,
    data: "",
  } as unknown as ServerMessage;
  return { raw: JSON.stringify(message), message, arrivedAtMs: 0 };
}

/**
 * The cycle helper is judged before it judges anything: a second full frame inside one epoch must
 * read as two, or the assertion that follows is decoration.
 */
function proveCycleHelperCanFail(): void {
  const duplicated = resetCyclesByEpoch([
    syntheticFrame(1, 0, true, "resubscribe"),
    syntheticFrame(1, 1, false, "resubscribe"),
    syntheticFrame(1, 2, true, "resubscribe"),
  ]);
  assert.equal(duplicated.length, 1, "one epoch is one cycle");
  assert.equal(duplicated[0]?.fullFrames, 2, "two full frames in one epoch read as two");
  const clean = resetCyclesByEpoch([
    syntheticFrame(1, 0, true, "resubscribe"),
    syntheticFrame(2, 0, true, "overflow"),
  ]);
  assert.deepEqual(
    clean.map((cycle) => cycle.fullFrames),
    [1, 1],
    "two epochs each opening once read as one apiece",
  );
  stamp(
    "cycle helper control: a duplicate full frame inside one epoch reads as fullFrames=2, so the one-full assertion can fail",
  );
}

/**
 * The sequence S2 has to survive: an older epoch's diff lands after the resize was asked for and
 * before its full frame arrives. Picking by order chooses that diff, which fails a correct resize;
 * picking by epoch chooses the frame that opened the resize epoch.
 */
function proveResizePickIgnoresOlderEpochs(): void {
  const staleDiff = syntheticFrame(1, 9, false, "resubscribe");
  const resizeBaseline = syntheticFrame(2, 0, true, "resize");
  const resizeDiff = syntheticFrame(2, 1, false, "resize");
  const window = [staleDiff, resizeBaseline, resizeDiff];
  const byOrder = window.find((frame) => paneFrameOf(frame) !== undefined);
  assert.equal(byOrder?.raw, staleDiff.raw, "picking by order chooses the older epoch's diff");
  assert.equal(
    firstFrameOfEpoch(window, 2)?.raw,
    resizeBaseline.raw,
    "picking by epoch chooses the frame that opened the resize epoch",
  );
  assert.equal(
    firstFrameOfEpoch(window, 3),
    undefined,
    "an epoch with no frames in the window has no first frame",
  );
  stamp(
    "resize pick control: by order the stale diff wins and the assertion would fail a correct resize, by epoch the resize baseline wins",
  );
}

async function smokeOne(rig: Rig): Promise<void> {
  stamp("S1 begins: the connector process's feed leg and one pane attach round trip");
  rig.consumer.socket.send(
    JSON.stringify({ type: "agent.feed.subscribe", requestId: "smoke-feed" }),
  );
  const agentState = await rig.consumer.waitFor(
    (message) => message.type === "agent.state" && message.nodeId === NODE_ID,
    `an agent attributed to ${NODE_ID}`,
  );
  stamp(`S1 feed: ${agentState.raw.slice(0, 400)}`);
  assert.equal(agentState.message.type, "agent.state");
  if (agentState.message.type === "agent.state") {
    assert.equal(agentState.message.nodeId, NODE_ID);
  }
  const localFeed = rig.consumer.received.filter(
    (frame) =>
      frame.message.type === "agent.feed.status"
      && frame.message.nodeId === SIDECAR_LOCAL_NODE_ID,
  );
  stamp(
    `S1 the sidecar's own daemon leg is ${localFeed[0]?.raw ?? "silent"}, so every agent above crossed the connector`,
  );

  await attach(rig, "smoke-session-1", floodingPaneId, "smoke-attach-1");
  const snapshot = await rig.consumer.waitFor(
    (message) => message.type === "pane.snapshot",
    "the first full frame",
  );
  stamp(`S1 snapshot: ${snapshot.raw.slice(0, 240)}`);
  assert.equal(snapshot.message.type, "pane.snapshot");
  if (snapshot.message.type === "pane.snapshot") {
    assert.equal(snapshot.message.full, true, "the baseline must be a full frame");
    assert.deepEqual(snapshot.message.geometry, OBSERVER_GEOMETRY);
  }
  await pokePane(floodingPaneId, "echo CAI-1418-S1-MARKER");
  const output = await rig.consumer.waitFor(
    (message) => message.type === "pane.output" && !message.full,
    "a diff after the full frame",
  );
  stamp(`S1 diff: ${output.raw.slice(0, 240)}`);
  stamp(
    "S1 PASS: the spawned cairn-connector executable attributed its agents to its node id and delivered a full frame then diffs",
  );
}

async function smokeTwo(rig: Rig): Promise<void> {
  stamp("S2 begins: a resize re-observes at the new geometry");
  const target = { nodeId: NODE_ID, sessionId: "smoke-session-1", paneId: floodingPaneId };
  const before = rig.consumer.received.length;
  const resized = rig.uplink.resizeObservation(target, { width: 200, height: 60 });
  assert.equal(resized, true, "the open observation accepted the resize");
  const resizeFrame = await rig.consumer.waitFor(
    (message) =>
      (message.type === "pane.output" || message.type === "pane.snapshot")
      && message.epochReason === "resize",
    "an epoch bump with reason resize",
  );
  stamp(`S2 resize frame: ${resizeFrame.raw.slice(0, 300)}`);
  const resizePaneFrame = paneFrameOf(resizeFrame);
  assert.ok(resizePaneFrame !== undefined);
  assert.equal(resizePaneFrame.full, true, "the resize epoch opens on a full frame");
  assert.deepEqual(resizePaneFrame.geometry, { width: 200, height: 60 });
  const firstOfEpoch = firstFrameOfEpoch(rig.consumer.received.slice(before), resizePaneFrame.epoch);
  assert.equal(firstOfEpoch?.raw, resizeFrame.raw, "no diff precedes the resize epoch's full frame");
  stamp("S2 PASS: epoch bump with reason resize whose first frame is full at the new geometry");
}

const QUIET_HEARTBEAT_PERIOD_MS = 1_000;
const QUIET_HEARTBEAT_TICKS = 40;

async function startFlood(seconds = 18): Promise<void> {
  await pokePane(
    floodingPaneId,
    `end=$((SECONDS+${seconds})); while [ $SECONDS -lt $end ]; do print -r -- "CAI-1418-S3-FLOOD-$RANDOM-0123456789abcdefghijklmnopqrstuvwxyz"; done`,
  );
}

/**
 * The responsive session drives itself with a one-per-second heartbeat started BEFORE the flood.
 * Poking it during the flood measured the daemon's input path instead, which queues behind the
 * flood's rendering.
 */
async function startQuietHeartbeat(rig: Rig): Promise<void> {
  await pokePane(
    quietPaneId,
    `for tick in $(seq 1 ${QUIET_HEARTBEAT_TICKS}); do date +%s.%N; sleep 1; done`,
  );
  const deadline = Date.now() + 30_000;
  const before = rig.consumer.received.length;
  while (Date.now() < deadline) {
    const delivering = rig.consumer.received
      .slice(before)
      .filter((frame) => paneFrameOf(frame)?.paneId === quietPaneId);
    if (delivering.length >= 2) {
      return;
    }
    await settle(50);
  }
  throw new Error("the responsive session never started delivering, so the flood would prove nothing");
}

type QuietDelivery = Readonly<{ gaps: readonly number[]; frames: number }>;

/** Inter-frame gaps for the responsive session, against its known one-second heartbeat. */
function quietDelivery(rig: Rig, observedFrom: number): QuietDelivery {
  const arrivals = paneFramesFor(rig, observedFrom, quietPaneId).map((frame) => frame.arrivedAtMs);
  const gaps: number[] = [];
  for (let index = 1; index < arrivals.length; index += 1) {
    gaps.push(arrivals[index]! - arrivals[index - 1]!);
  }
  return { gaps, frames: arrivals.length };
}

type OverflowReading = Readonly<{ pendingFrames: number; pendingBytes: number; bound: string }>;

type HighWaterReading = Readonly<{ target: string; frames: number; bytes: number }>;

/** The deepest each leg ever got, reported by the connector process when it closes the session. */
function highWaterReadings(connector: ConnectorProcess): readonly HighWaterReading[] {
  const readings: HighWaterReading[] = [];
  for (const line of connector.lines) {
    const match = /session (\S+) closing at highWaterFrames=(\d+) highWaterBytes=(\d+)/u.exec(line);
    if (match !== null) {
      readings.push({
        target: match[1]!,
        frames: Number(match[2]),
        bytes: Number(match[3]),
      });
    }
  }
  return readings;
}

/**
 * The depth the connector's own queue reached, read from the process that owns it. The smoke used
 * to print the configured ceilings, which say nothing about what the leg actually held.
 */
function overflowReadings(connector: ConnectorProcess): readonly OverflowReading[] {
  const readings: OverflowReading[] = [];
  for (const line of connector.lines) {
    const match = /overflowed its (\w+) bound at pendingFrames=(\d+) pendingBytes=(\d+)/u.exec(line);
    if (match !== null) {
      readings.push({
        bound: match[1]!,
        pendingFrames: Number(match[2]),
        pendingBytes: Number(match[3]),
      });
    }
  }
  return readings;
}

async function smokeThree(rig: Rig): Promise<void> {
  stamp("S3a begins: a flooding pane beside a responsive pane, at the configured bounds");
  await attach(rig, "smoke-session-2f", floodingPaneId, "smoke-attach-2f");
  await rig.consumer.waitFor(
    (message) => message.type === "pane.snapshot" && message.requestId === "smoke-attach-2f",
    "the flooding session's baseline",
  );
  await attach(rig, "smoke-session-2q", quietPaneId, "smoke-attach-2q");
  await rig.consumer.waitFor(
    (message) => message.type === "pane.snapshot" && message.requestId === "smoke-attach-2q",
    "the responsive session's baseline",
  );
  await startQuietHeartbeat(rig);
  const observedFrom = rig.consumer.received.length;
  const startedAtMs = Date.now();
  await startFlood();
  await settle(14_000);
  const elapsedSeconds = (Date.now() - startedAtMs) / 1000;
  const paneFrames = paneFramesFor(rig, observedFrom, floodingPaneId);
  const diffBytes = paneFrames.reduce((total, frame) => total + frameByteLength(frame), 0);
  const delivery = quietDelivery(rig, observedFrom);
  const addedLatencyMs = acceptedQuietLatencyMs("S3a", delivery, {
    minimumFrames: QUIET_MINIMUM_FRAMES,
    heartbeatPeriodMs: QUIET_HEARTBEAT_PERIOD_MS,
    ceilingMs: QUIET_SESSION_LATENCY_CEILING_MS,
  });
  stamp(
    `S3a measured flood: frames=${paneFrames.length} framesPerSecond=${(paneFrames.length / elapsedSeconds).toFixed(2)} `
      + `bytesPerSecond=${Math.round(diffBytes / elapsedSeconds)} maxFrameBytes=${Math.max(...paneFrames.map(frameByteLength))}`,
  );
  stamp(
    `S3a configured: queueDepthCeiling=${QUEUE_DEPTH_CEILING} frames maxPendingBytes=${MAX_PENDING_BYTES} `
      + `quietLatencyCeiling=${QUIET_SESSION_LATENCY_CEILING_MS} ms`,
  );
  stamp(
    `S3a responsive session on a ${QUIET_HEARTBEAT_PERIOD_MS} ms heartbeat: frames=${delivery.frames} `
      + `addedLatency=${addedLatencyMs} ms`,
  );
  const productionReadings = overflowReadings(rig.connector);
  stamp(
    `S3a connector queue overflows at the production bound: ${JSON.stringify(productionReadings)}`,
  );
  assert.deepEqual(
    productionReadings,
    [],
    "at the production bound this flood never reaches the connector's ceiling, which is why S3b holds a leg back",
  );
  stamp(
    "S3a PASS: at the configured bounds the flood never crosses them, and the responsive session stays under its ceiling",
  );
}

async function smokeThreeOverflow(): Promise<void> {
  stamp(
    `S3b begins: the same flood against a deliberately tight ${TIGHT_RING_BYTES} byte ring, with the flooding leg held back`,
  );
  // Connection 1 is the control leg and 2 is the first session opened, which is the flooding pane.
  const rig = await buildRig(TIGHT_RING_BYTES, MAX_PENDING_BYTES, {
    throttledConnectionIndex: 2,
    throttle: { kind: "hold-back", pauseMs: 8_000, resumeMs: 2_000 },
  });
  try {
    await settle(2_000);
    await attach(rig, "smoke-session-3", floodingPaneId, "smoke-attach-3");
    await rig.consumer.waitFor(
      (message) => message.type === "pane.snapshot" && message.requestId === "smoke-attach-3",
      "the flooding session's baseline",
    );
    await attach(rig, "smoke-session-4", quietPaneId, "smoke-attach-4");
    await rig.consumer.waitFor(
      (message) => message.type === "pane.snapshot" && message.requestId === "smoke-attach-4",
      "the quiet session's baseline",
    );
    await startQuietHeartbeat(rig);
    const observedFrom = rig.consumer.received.length;
    const startedAtMs = Date.now();
    await startFlood();
    await settle(14_000);
    const elapsedSeconds = (Date.now() - startedAtMs) / 1000;
    const floodFrames = paneFramesFor(rig, observedFrom, floodingPaneId);
    const quietFrames = paneFramesFor(rig, observedFrom, quietPaneId);
    const cycles = resetCyclesByEpoch(floodFrames);
    const overflowBumps = floodFrames.filter(isOverflowBump);
    const quietOverflowBumps = quietFrames.filter(isOverflowBump);
    const delivery = quietDelivery(rig, observedFrom);
    const addedLatencyMs = acceptedQuietLatencyMs("S3b", delivery, {
      minimumFrames: QUIET_MINIMUM_FRAMES,
      heartbeatPeriodMs: QUIET_HEARTBEAT_PERIOD_MS,
      ceilingMs: QUIET_SESSION_LATENCY_CEILING_MS,
    });
    // A closing observer reports the deepest its leg ever got, so the connector is shut down here
    // rather than at teardown: reading the mark while frames were still moving would understate it.
    void rig.connector.stop();
    const highWaterDeadline = Date.now() + 10_000;
    while (
      Date.now() < highWaterDeadline
      && highWaterReadings(rig.connector).length < 2
    ) {
      await settle(100);
    }
    const highWater = highWaterReadings(rig.connector);
    const readings = overflowReadings(rig.connector);
    stamp(`S3b the deepest each leg ever got: ${JSON.stringify(highWater)}`);
    stamp(
      `S3b measured: floodFrames=${floodFrames.length} framesPerSecond=${(floodFrames.length / elapsedSeconds).toFixed(2)} `
        + `bytesPerSecond=${Math.round(floodFrames.reduce((total, frame) => total + frameByteLength(frame), 0) / elapsedSeconds)}`,
    );
    stamp(
      `S3b the connector's own queue, read from its process at each overflow: ${JSON.stringify(readings)}`,
    );
    stamp(
      `S3b forward progress: overflowEpochBumps=${overflowBumps.length} resetCycles=${cycles.length} `
        + `cyclesByEpoch=${JSON.stringify(cycles)}`,
    );
    stamp(
      `S3b responsive session under the same flood: frames=${delivery.frames} `
        + `addedLatency=${addedLatencyMs} ms overflowBumps=${quietOverflowBumps.length}`,
    );
    for (const bump of overflowBumps.slice(0, 3)) {
      stamp(`S3b overflow frame: ${bump.raw.slice(0, 260)}`);
    }
    assert.equal(highWater.length, 2, "both legs reported the depth they reached");
    for (const leg of highWater) {
      assert.ok(
        leg.frames <= QUEUE_DEPTH_CEILING && leg.bytes <= MAX_PENDING_BYTES,
        `a leg that never overflowed must never have exceeded its own ceiling: ${JSON.stringify(leg)}`,
      );
    }
    // Measured, not assumed: two eight-second read stalls on the flooding leg left the connector's
    // own queue one frame deep and zero bytes behind, because the kernel socket buffers hold far
    // more than this daemon renders. The connector's ceiling is therefore NOT the guard that fires
    // here, and saying so is why the overflow list below is asserted empty rather than printed.
    assert.deepEqual(
      readings,
      [],
      "at this flood rate the connector's own ceiling is never crossed, so the ring is the overflow source",
    );
    assert.ok(overflowBumps.length > 0, "the tight ring must produce an overflow epoch bump");
    for (const bump of overflowBumps) {
      assert.equal(paneFrameOf(bump)?.full, true, "every overflow epoch opens on a full frame");
    }
    // The first epoch in the window opened before the flood did, so it is observed mid-chain and
    // its baseline is not in this slice; the last is still running when the window closes.
    const wholeCycles = cycles.slice(1);
    assert.ok(wholeCycles.length > 0, "the window has to contain at least one whole epoch");
    assert.ok(
      wholeCycles.every((cycle) => cycle.fullFrames === 1),
      `every whole epoch opens on exactly one full frame: ${JSON.stringify(cycles)}`,
    );
    assert.ok(
      wholeCycles.slice(0, -1).every((cycle) => cycle.framesDelivered > 1),
      "every completed cycle delivered frames past its baseline, so no cycle livelocked",
    );
    assert.equal(
      quietOverflowBumps.length,
      0,
      "the responsive session is never reset by its flooding neighbour",
    );
    stamp(
      `S3b PASS: ${overflowBumps.length} overflow bumps, each one full frame first, ${cycles.length} epochs all making forward progress, the flooding leg held back twice and never past its own ceiling, the responsive session untouched`,
    );
  } finally {
    await tearDown(rig);
  }
}

/** Overridable so one build can sweep link rates and bounds; the defaults are the recorded run. */
function slowLinkNumber(name: string, fallback: number): number {
  const configured = process.env[name];
  if (configured === undefined) {
    return fallback;
  }
  const parsed = Number(configured);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got ${configured}`);
  }
  return parsed;
}

/**
 * About half the roughly 94 KB/s flood. Measured on this rig: 16 KB/s lost the leg to the keepalive
 * before the backlog drained, and 80 KB/s never outran the kernel buffers inside a 40 s flood.
 */
const SLOW_LINK_BYTES_PER_SECOND = slowLinkNumber("CAIRN_SMOKE_SLOW_LINK_BYTES_PER_SECOND", 49_152);
const SLOW_LINK_MAX_PENDING_BYTES = slowLinkNumber("CAIRN_SMOKE_SLOW_LINK_MAX_PENDING_BYTES", MAX_PENDING_BYTES);
const SLOW_LINK_FLOOD_SECONDS = slowLinkNumber("CAIRN_SMOKE_SLOW_LINK_FLOOD_SECONDS", 40);
const SLOW_LINK_DRAIN_SECONDS = slowLinkNumber("CAIRN_SMOKE_SLOW_LINK_DRAIN_SECONDS", 30);

/**
 * The sidecar's ring mints its own overflow epoch once a megabyte of diffs piles up behind a
 * baseline, which an unthrottled 94 KB/s flood does in about 16 s. Sized far larger than a whole
 * run's flood, the ring cannot overflow, so an overflow epoch at the consumer came from the connector.
 */
const SLOW_LINK_RING_BYTES = 64 * 1_048_576;

/**
 * S5: the connector's own queue overflowing from a slow link rather than a test seam. The flooding
 * session's leg reads at a fixed byte rate while an unthrottled sibling session on the same pane,
 * on its own consumer, measures what the flood actually offers.
 */
async function smokeSlowLink(bytesPerSecond: number | undefined): Promise<void> {
  const label = bytesPerSecond === undefined ? "S5 unthrottled control" : "S5";
  stamp(
    `${label} begins: maxPendingFrames=${QUEUE_DEPTH_CEILING} maxPendingBytes=${SLOW_LINK_MAX_PENDING_BYTES} sidecarRingBytes=${SLOW_LINK_RING_BYTES} `
      + `relayRate=${bytesPerSecond ?? "unthrottled"} floodSeconds=${SLOW_LINK_FLOOD_SECONDS}`,
  );
  // Connection 1 is the control leg, 2 the first session opened, 3 the sibling opened after it.
  const throttledConnection = 2;
  const siblingConnection = 3;
  const rig = await buildRig(SLOW_LINK_RING_BYTES, SLOW_LINK_MAX_PENDING_BYTES, {
    throttledConnectionIndex: throttledConnection,
    throttle: { kind: "rate", bytesPerSecond },
  });
  const relay = rig.relay!;
  const siblingConsumer = await openConsumer(rig.sidecar);
  try {
    await runClientHello(siblingConsumer.socket, {
      requestId: "slow-link-sibling-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 5_000,
    });
    await settle(2_000);
    await attach(rig, "slow-link-session", floodingPaneId, "slow-link-attach");
    await rig.consumer.waitFor(
      (message) => message.type === "pane.snapshot" && message.requestId === "slow-link-attach",
      "the throttled session's baseline",
      60_000,
    );
    await attach({ ...rig, consumer: siblingConsumer }, "slow-link-sibling", floodingPaneId, "slow-link-sibling-attach");
    await siblingConsumer.waitFor(
      (message) => message.type === "pane.snapshot" && message.requestId === "slow-link-sibling-attach",
      "the sibling session's baseline",
    );
    const observedFrom = rig.consumer.received.length;
    const siblingObservedFrom = siblingConsumer.received.length;
    const connectorLinesFrom = rig.connector.timedLines.length;
    const throttledBefore = relay.relayedFromConnector(throttledConnection)?.bytes ?? 0;
    const siblingBefore = relay.relayedFromConnector(siblingConnection)?.bytes ?? 0;
    const floodStartedAtMs = Date.now();
    await startFlood(SLOW_LINK_FLOOD_SECONDS);
    const floodEndsAtMs = floodStartedAtMs + SLOW_LINK_FLOOD_SECONDS * 1_000;
    const deadlineMs = floodEndsAtMs + SLOW_LINK_DRAIN_SECONDS * 1_000;
    let siblingFloodBytes: number | undefined;
    let throttledFloodBytes: number | undefined;
    let overflowFrame: ConsumerFrame | undefined;
    while (Date.now() < deadlineMs) {
      if (siblingFloodBytes === undefined && Date.now() >= floodEndsAtMs) {
        siblingFloodBytes = (relay.relayedFromConnector(siblingConnection)?.bytes ?? 0) - siblingBefore;
        throttledFloodBytes = (relay.relayedFromConnector(throttledConnection)?.bytes ?? 0) - throttledBefore;
      }
      overflowFrame = paneFramesFor(rig, observedFrom, floodingPaneId).find(isOverflowBump);
      if (overflowFrame !== undefined && siblingFloodBytes !== undefined) {
        break;
      }
      await settle(100);
    }
    const floodSeconds = SLOW_LINK_FLOOD_SECONDS;
    const overflowLines = rig.connector.timedLines
      .slice(connectorLinesFrom)
      .filter((timed) => timed.line.includes("overflowed its"));
    const drainLines = rig.connector.timedLines
      .slice(connectorLinesFrom)
      .filter((timed) => timed.line.includes("backlog drained after"));
    const keepaliveLines = rig.connector.timedLines
      .slice(connectorLinesFrom)
      .filter((timed) => timed.line.includes("keepalive"));
    const siblingOverflowFrames = siblingConsumer.received
      .slice(siblingObservedFrom)
      .filter((frame) => paneFrameOf(frame)?.paneId === floodingPaneId && isOverflowBump(frame));
    void rig.connector.stop();
    const highWaterDeadline = Date.now() + 10_000;
    while (Date.now() < highWaterDeadline && highWaterReadings(rig.connector).length < 2) {
      await settle(100);
    }
    const readings = overflowReadings(rig.connector);
    const siblingFrames = siblingConsumer.received
      .slice(siblingObservedFrom)
      .filter((frame) => paneFrameOf(frame)?.paneId === floodingPaneId && frame.arrivedAtMs <= floodEndsAtMs);
    stamp(
      `${label} flood offered on the unthrottled sibling leg: bytes=${siblingFloodBytes ?? "unmeasured"} `
        + `bytesPerSecond=${siblingFloodBytes === undefined ? "unmeasured" : Math.round(siblingFloodBytes / floodSeconds)} `
        + `frames=${siblingFrames.length} framesPerSecond=${(siblingFrames.length / floodSeconds).toFixed(2)}`,
    );
    stamp(
      `${label} relayed on the throttled leg during the flood: bytes=${throttledFloodBytes ?? "unmeasured"} `
        + `bytesPerSecond=${throttledFloodBytes === undefined ? "unmeasured" : Math.round(throttledFloodBytes / floodSeconds)} `
        + `configuredRate=${bytesPerSecond ?? "unthrottled"}`,
    );
    stamp(`${label} the deepest each leg ever got: ${JSON.stringify(highWaterReadings(rig.connector))}`);
    stamp(`${label} the connector's own queue at each overflow: ${JSON.stringify(readings)}`);
    stamp(
      `${label} time to first overflow: ${overflowLines[0] === undefined ? "never" : `${overflowLines[0].atMs - floodStartedAtMs} ms after the flood started`}`,
    );
    stamp(
      `${label} drain waits before each overflow re-baseline: ${JSON.stringify(drainLines.map((timed) => /drained after (\d+) ms/u.exec(timed.line)?.[1] ?? "unparsed"))} ms`,
    );
    const openedEpochs = paneFramesFor(rig, observedFrom, floodingPaneId)
      .map(paneFrameOf)
      .filter((frame) => frame?.full === true)
      .map((frame) => `${frame!.epoch}:${frame!.epochReason}`);
    stamp(`${label} epochs the consumer saw open after the flood started: ${JSON.stringify(openedEpochs)}`);
    stamp(`${label} keepalive lines during the flood: ${keepaliveLines.length} ${JSON.stringify(keepaliveLines.slice(0, 3).map((timed) => timed.line))}`);
    stamp(
      `${label} consumer overflow frame: ${overflowFrame === undefined ? "none" : `${overflowFrame.arrivedAtMs - floodStartedAtMs} ms after the flood started, ${overflowFrame.raw.slice(0, 260)}`}`,
    );
    // Two failures, kept apart: a queue that never overflowed says the link was not slow enough, and
    // one that overflowed without the consumer ever seeing it says the re-baseline did not cross.
    if (overflowLines.length === 0) {
      throw new Error(`${label}: overflow not observed: the connector's queue never crossed a bound`);
    }
    if (overflowFrame === undefined) {
      const failedLine = rig.connector.lines.find((line) => line.includes("budget"));
      throw new Error(
        `${label}: overflow not delivered: connectorOverflows=${overflowLines.length} and no full frame with epochReason overflow reached the consumer`
          + `${failedLine === undefined ? "" : `; ${failedLine}`}`,
      );
    }
    assert.ok(
      overflowFrame.arrivedAtMs >= overflowLines[0]!.atMs,
      "the consumer's overflow frame follows the connector's own overflow, so the connector is its source",
    );
    assert.equal(siblingOverflowFrames.length, 0, "the unthrottled sibling session is never reset by the slow one");
    stamp(
      `${label} PASS: bound=${readings[0]?.bound} tripped ${overflowLines[0]!.atMs - floodStartedAtMs} ms into the flood and the consumer received a full frame with epochReason overflow`,
    );
  } finally {
    siblingConsumer.socket.close();
    await tearDown(rig);
  }
}

/**
 * S4 with a live terminal on it. The earlier version opened a pane source and never attached, so
 * "the terminal leg survives a sidecar restart" was never the thing being observed.
 */
async function smokeFour(): Promise<void> {
  stamp("S4 begins: the sidecar is down when the connector starts");
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-1418-smoke-s4-"));
  const uplinkPort = await reserveUplinkPort();
  const written = await writeSmokeConfig(
    temporaryDirectory,
    uplinkPort,
    uplinkPort,
    1_048_576,
    MAX_PENDING_BYTES,
  );
  const connector = await spawnConnector(written.connectorConfigHome);
  try {
    await settle(3_000);
    const failedLines = connector.lines.filter((line) => line.includes("failed"));
    const backoffLines = connector.lines.filter((line) => line.includes("reconnecting in"));
    assert.ok(
      failedLines.length > 0,
      "the unreachable sidecar is reported loudly rather than silently retried",
    );
    assert.ok(backoffLines.length > 0, "the reconnect delay is stated");
    stamp(`S4 loud failure: ${failedLines[0] ?? ""}`);
    stamp(`S4 bounded backoff: ${backoffLines.slice(0, 4).join(" | ")}`);

    stamp("S4 the sidecar comes up; a terminal attaches and takes a baseline before anything dies");
    const sidecar = await composeSidecar(written.config);
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink !== undefined, "the revived sidecar composed its fleet leg");
    const consumer = await openConsumer(sidecar);
    await runClientHello(consumer.socket, {
      requestId: "s4-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 5_000,
    });
    const firstRig: Rig = {
      uplink,
      sidecar,
      connector,
      consumer,
      temporaryDirectory,
      uplinkPort,
    };
    // The connector is mid-backoff when the sidecar comes up, so the attach waits for the dial
    // rather than racing it; a timeout here would say nothing about the terminal leg.
    const firstReconnectDeadline = Date.now() + 20_000;
    while (
      Date.now() < firstReconnectDeadline
      && uplink.open({ nodeId: NODE_ID, sessionId: "s4-probe", paneId: floodingPaneId }, 1_024).kind
        !== "opened"
    ) {
      await settle(100);
    }
    await attach(firstRig, "s4-session", floodingPaneId, "s4-attach-1");
    const baseline = await consumer.waitFor(
      (message) => message.type === "pane.snapshot" && message.requestId === "s4-attach-1",
      "the terminal's baseline before the shutdown",
    );
    stamp(`S4 baseline before shutdown: ${baseline.raw.slice(0, 240)}`);
    await pokePane(floodingPaneId, "echo CAI-1418-S4-BEFORE");
    const beforeDiff = await consumer.waitFor(
      (message) =>
        message.type === "pane.output" && !message.full && "paneId" in message && message.paneId === floodingPaneId,
      "a diff on the live terminal before the shutdown",
    );
    stamp(`S4 live diff before shutdown: ${beforeDiff.raw.slice(0, 200)}`);

    stamp("S4 killing the sidecar under the live terminal");
    const backoffBefore = connector.lines.filter((line) => line.includes("reconnecting in")).length;
    consumer.socket.close();
    await sidecar.close();
    await settle(3_000);
    const backoffAfter = connector.lines.filter((line) => line.includes("reconnecting in")).length;
    assert.ok(
      backoffAfter > backoffBefore,
      "the kill produced FRESH reconnect attempts, not a count that was already high",
    );
    stamp(
      `S4 fresh post-shutdown backoff lines: ${connector.lines
        .filter((line) => line.includes("reconnecting in"))
        .slice(backoffBefore)
        .slice(0, 4)
        .join(" | ")}`,
    );

    stamp("S4 the sidecar restarts and the terminal reattaches");
    const restarted = await composeSidecar(written.config);
    const restartedUplink = restarted.connectorUplink;
    assert.ok(restartedUplink !== undefined, "the restarted sidecar composed its fleet leg");
    try {
      const secondConsumer = await openConsumer(restarted);
      await runClientHello(secondConsumer.socket, {
        requestId: "s4-hello-2",
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        timeoutMilliseconds: 5_000,
      });
      const secondRig: Rig = {
        uplink: restartedUplink,
        sidecar: restarted,
        connector,
        consumer: secondConsumer,
        temporaryDirectory,
        uplinkPort,
      };
      const reconnectDeadline = Date.now() + 20_000;
      while (
        Date.now() < reconnectDeadline
        && restartedUplink.open({ nodeId: NODE_ID, sessionId: "s4-probe", paneId: floodingPaneId }, 1_024)
          .kind !== "opened"
      ) {
        await settle(100);
      }
      await attach(secondRig, "s4-session-again", floodingPaneId, "s4-attach-2");
      const reattachBaseline = await secondConsumer.waitFor(
        (message) => message.type === "pane.snapshot" && message.requestId === "s4-attach-2",
        "a full frame on the reattached terminal",
      );
      stamp(`S4 reattach baseline: ${reattachBaseline.raw.slice(0, 240)}`);
      assert.equal(paneFrameOf(reattachBaseline)?.full, true, "the reattach opens on a full frame");
      await pokePane(floodingPaneId, "echo CAI-1418-S4-AFTER");
      const afterDiff = await secondConsumer.waitFor(
        (message) =>
          message.type === "pane.output" && !message.full && "paneId" in message && message.paneId === floodingPaneId,
        "a diff on the reattached terminal",
      );
      stamp(`S4 live diff after restart: ${afterDiff.raw.slice(0, 200)}`);
      secondConsumer.socket.close();
      stamp(
        "S4 PASS: loud on every unreachable dial, bounded backoff, fresh attempts after a kill under a live terminal, and a completed reattach with a full frame and diffs",
      );
    } finally {
      await restarted.close();
    }
  } finally {
    void connector.stop();
    await settle(300);
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

async function main(): Promise<void> {
  proveCycleHelperCanFail();
  proveResizePickIgnoresOlderEpochs();
  // The control alone, for proving the helper can fail without touching the daemon or the panes.
  if (stage === "control") {
    return;
  }
  if (stage === "s4") {
    await smokeFour();
    return;
  }
  if (stage === "s5") {
    await smokeSlowLink(SLOW_LINK_BYTES_PER_SECOND);
    return;
  }
  if (stage === "s5-unthrottled") {
    await smokeSlowLink(undefined);
    return;
  }
  const rig = await buildRig();
  try {
    await settle(2_000);
    if (stage === "all" || stage === "s1") {
      await smokeOne(rig);
    }
    if (stage === "all" || stage === "s2") {
      await smokeTwo(rig);
    }
    if (stage === "all" || stage === "s3") {
      await smokeThree(rig);
    }
  } finally {
    await tearDown(rig);
  }
  if (stage === "all" || stage === "s3") {
    await smokeThreeOverflow();
  }
  if (stage === "all") {
    await smokeFour();
  }
}

await main();
process.exit(0);
