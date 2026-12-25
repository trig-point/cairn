#!/usr/bin/env node
// An observational smoke for task 2.11's restart clause (CAI-1672). It crosses a live herdr daemon
// boundary and restarts a real sidecar process. Preconditions:
// Required: CAIRN_SMOKE_HERDR_BIN=<absolute path from command -v herdr>
// CAIRN_SMOKE_DAEMON_CLIENT_SOCKET=$HOME/.config/herdr-dev/herdr-client.sock
// CAIRN_SMOKE_DAEMON_API_SOCKET=$HOME/.config/herdr-dev/herdr.sock
// CAIRN_SMOKE_FORK_COMMIT=<git -C "$HOME/Developer/herdr" rev-parse --short HEAD>
// Optional: CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION=<protocol version>
// CAIRN_SMOKE_AGENT_NAME is NOT required here: this smoke asserts nothing about agent attribution,
// which is the sibling smoke's subject, so it needs no marker agent and creates no pane.
//
// What is real here and what stands in:
// REAL: the sidecar process from its built executable, its SIGHUP, and its STOP and RESTART; both
// cairn-connector processes; the uplink HTTP and WebSocket boundaries; the credential files on disk;
// the revocation state document, its lock, and the atomic replacement of it; and MACHINE A's daemon,
// which is the live herdr daemon on this machine.
// STANDS IN: machine B's daemon is a scripted unix socket answering an empty agent list, because
// this machine runs one daemon and B exists to be revoked rather than to serve agents.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createTcpServer, connect as connectTcp } from "node:net";
import { createServer as createUnixServer, type Server, type Socket } from "node:net";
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
import { resolveFleetStateLockPaths } from "@cairn/contract/config";
import { tryTakeRunLock } from "@cairn/host-service";
import type { CairnConfigInput } from "@cairn/contract/config";
import {
  CONNECTOR_REVOKED_EXIT_CODE,
  FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_REVOKED,
  decodeSocketText,
} from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { runClientHello } from "../src/handshake/hello.ts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const SIDECAR_LOCAL_NODE_ID = "smoke-sidecar-local";
/**
 * Minted per run rather than written here: a machine secret in a source file is a committed secret
 * whatever it is used for, and a fresh one exercises the same admission path.
 */
function mintMachineSecret(): string {
  return randomBytes(24).toString("base64url");
}

const MACHINE_A = { nodeId: "smoke-machine-a", secret: mintMachineSecret() } as const;
const MACHINE_B = { nodeId: "smoke-machine-b", secret: mintMachineSecret() } as const;
const MACHINE_B_SECOND_SECRET = mintMachineSecret();

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set for the real daemon smoke`);
  }
  return value;
}

// Read where they are used, not at load: nothing here may bake in a machine path.
const daemonClientSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const daemonApiSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const forkCommit = (): string => requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");
const daemonProtocolVersion = Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? "20");

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sidecarEntryPoint = join(packageRoot, "dist", "bin.js");
const connectorEntryPoint = resolve(packageRoot, "..", "connector", "dist", "bin.js");

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

async function settle(milliseconds: number): Promise<void> {
  await new Promise((resolveSettle) => setTimeout(resolveSettle, milliseconds));
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await settle(25);
  }
  throw new Error(`timed out waiting for ${description}`);
}

/** A port the operating system has just confirmed free, so the config can name it before it binds. */
async function reservePort(): Promise<number> {
  const server = createTcpServer();
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("the reservation server bound no network address"));
        return;
      }
      resolvePort(address.port);
    });
  });
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

/**
 * The far side of one machine's daemon socket: enough of herdr's request protocol that a connector's
 * feed opens and reports available. An empty roster is deliberate, because what this smoke reads is
 * the per-machine feed status rather than any agent on it.
 */
class FakeMachineDaemon {
  private readonly server: Server;
  private readonly socketPath: string;
  private readonly sockets = new Set<Socket>();

  public constructor(socketPath: string) {
    this.server = createUnixServer((socket) => {
      this.sockets.add(socket);
      socket.on("error", () => undefined);
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            const request = JSON.parse(line) as Readonly<{ id: string; method: string }>;
            if (request.method === "agent.list") {
              socket.write(
                `${JSON.stringify({ id: request.id, result: { type: "agent_list", agents: [] } })}\n`,
              );
            }
          }
          newlineIndex = buffer.indexOf("\n");
        }
      });
      socket.on("close", () => this.sockets.delete(socket));
    });
    this.socketPath = socketPath;
  }

  public async start(): Promise<void> {
    await new Promise<void>((resolveListen, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, () => resolveListen());
    });
  }

  public async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
  }
}

type MachineRow = Readonly<{ nodeId: string; credentialPath: string }>;

function sidecarConfigInput(
  options: Readonly<{
    sidecarPort: number;
    uplinkPort: number;
    machines: readonly MachineRow[];
    unservedFeedSocketPath: string;
    /** Named explicitly so the smoke never writes into the operator's own state home. */
    statePath: string;
  }>,
): CairnConfigInput {
  return {
    ...baseConfigInput(options.unservedFeedSocketPath, SIDECAR_LOCAL_NODE_ID),
    sidecar: {
      bindHost: "127.0.0.1",
      port: options.sidecarPort,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
      fleet: { machines: [...options.machines], statePath: options.statePath },
    },
    connector: connectorSection(options.uplinkPort, options.uplinkPort, "/unused-by-the-sidecar", "/unused"),
  };
}

/**
 * One machine's connector config: its own credential file and its own daemon socket. The uplink
 * section is present because that is where the dial url lives; this process never listens on it.
 */
function connectorConfigInput(
  options: Readonly<{
    uplinkPort: number;
    credentialPath: string;
    /** Where this machine's agent list comes from: a daemon API socket, or a stand-in. */
    stateFeedSocketPath: string;
    /** Where this machine's panes are observed: a daemon client socket, or a stand-in. */
    clientSocketPath: string;
    nodeId: string;
  }>,
): CairnConfigInput {
  return {
    ...baseConfigInput(options.stateFeedSocketPath, options.nodeId),
    connector: connectorSection(
      0,
      options.uplinkPort,
      options.credentialPath,
      options.clientSocketPath,
    ),
  };
}

function baseConfigInput(stateFeedSocketPath: string, nodeId: string): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${stateFeedSocketPath}`,
      nodeId,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 4_194_304,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 524_288,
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
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
}

function connectorSection(
  bindPort: number,
  dialPort: number,
  credentialPath: string,
  daemonSocketPath: string,
): NonNullable<CairnConfigInput["connector"]> {
  return {
    // The node lock lives under this root, so it goes beside this run's own credential.
    paths: { stateRoot: dirname(credentialPath) },
    uplink: {
      url: `ws://127.0.0.1:${dialPort}/connector`,
      bindHost: "127.0.0.1",
      port: bindPort,
      credentialPath,
      helloTimeoutMilliseconds: 5_000,
      keepaliveIntervalMilliseconds: 25_000,
      keepaliveTimeoutMilliseconds: 10_000,
      reconnectInitialDelayMilliseconds: 250,
      reconnectMaxDelayMilliseconds: 1_000,
    },
    daemon: {
      clientSocketUrl: `unix://${daemonSocketPath}`,
      protocolVersion: daemonProtocolVersion,
      forkCommit: forkCommit(),
      helloTimeoutMilliseconds: 5_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometryWidth: 120,
      defaultGeometryHeight: 40,
      maxPendingFrames: 256,
      maxPendingBytes: 1_048_576,
      reobserveBudget: 8,
      reobserveWindowMilliseconds: 60_000,
      baselineTimeoutMilliseconds: 10_000,
    },
  };
}

type SpawnedProcess = Readonly<{
  child: ChildProcess;
  lines: string[];
  exited: Promise<number | null>;
  stop(): void;
}>;

function spawnWithConfig(label: string, entryPoint: string, configHome: string): SpawnedProcess {
  const child = spawn(process.execPath, [entryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines: string[] = [];
  const collect = (chunk: Buffer): void => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.length === 0) {
        continue;
      }
      lines.push(line);
      stamp(`${label}: ${line}`);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const exited = new Promise<number | null>((resolveExit) => {
    child.once("exit", (code) => resolveExit(code));
  });
  return { child, lines, exited, stop: () => child.kill("SIGTERM") };
}

/** The sidecar is up when its own port answers, which is the only thing a browser needs of it. */
async function waitForPort(port: number, description: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const reachable = await new Promise<boolean>((resolveReachable) => {
      const socket = connectTcp({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolveReachable(true);
      });
      socket.once("error", () => {
        socket.destroy();
        resolveReachable(false);
      });
    });
    if (reachable) {
      return;
    }
    await settle(50);
  }
  throw new Error(`timed out waiting for ${description}`);
}

type Consumer = Readonly<{
  socket: WebSocket;
  statuses: Array<Readonly<{ nodeId: string; status: string; reason: string | undefined }>>;
  /** Agent rows as the browser receives them, so attribution is read rather than assumed. */
  agents: Array<Readonly<{ nodeId: string; name: string }>>;
}>;

/** The browser's view: every attributed feed status the sidecar publishes, in arrival order. */
async function openConsumer(port: number): Promise<Consumer> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(url.toString(), [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
  });
  await new Promise<void>((resolveOpen, reject) => {
    socket.once("open", () => resolveOpen());
    socket.once("error", reject);
  });
  const statuses: Array<Readonly<{ nodeId: string; status: string; reason: string | undefined }>> = [];
  const agents: Array<Readonly<{ nodeId: string; name: string }>> = [];
  socket.on("message", (data: RawData) => {
    const message = JSON.parse(decodeSocketText(data)) as ServerMessage &
      Readonly<{ nodeId?: string; status?: string; reason?: string; name?: string }>;
    if (message.type === "agent.state" && message.nodeId !== undefined) {
      agents.push({ nodeId: message.nodeId, name: message.name ?? "" });
      return;
    }
    if (message.type !== "agent.feed.status" || message.nodeId === undefined) {
      return;
    }
    statuses.push({
      nodeId: message.nodeId,
      status: message.status ?? "",
      reason: message.reason,
    });
    stamp(`browser feed: ${message.nodeId} ${message.status ?? ""} ${message.reason ?? ""}`);
  });
  await runClientHello(socket, {
    requestId: "cai-1419-smoke-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 5_000,
  });
  // The feed is subscribed to, not pushed: a browser hears a machine's status once it has asked.
  socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "cai-1419-smoke-feed" }));
  return { socket, statuses, agents };
}

function statusesFor(consumer: Consumer, nodeId: string): readonly string[] {
  return consumer.statuses
    .filter((status) => status.nodeId === nodeId)
    .map((status) => `${status.status}${status.reason === undefined ? "" : ` (${status.reason})`}`);
}

/** The raw refusal a fresh dial gets, which is where the typed revoked header lives. */
async function dialRefusal(
  uplinkPort: number,
  secret: string,
): Promise<Readonly<{ statusCode: number; refusal: string | undefined }>> {
  const { machineSubprotocols } = await import("@cairn/contract/fleet");
  const socket = new WebSocket(`ws://127.0.0.1:${uplinkPort}/connector`, [
    ...machineSubprotocols(secret),
  ]);
  socket.on("error", () => undefined);
  try {
    return await new Promise((resolveRefusal, reject) => {
      const timer = setTimeout(() => reject(new Error("the uplink neither admitted nor refused")), 10_000);
      socket.once("unexpected-response", (_request, response) => {
        clearTimeout(timer);
        response.resume();
        const header = response.headers[FLEET_REFUSAL_HEADER];
        resolveRefusal({
          statusCode: response.statusCode ?? 0,
          refusal: typeof header === "string" ? header : undefined,
        });
      });
      socket.once("open", () => {
        clearTimeout(timer);
        reject(new Error("the uplink admitted a dial it should have refused"));
      });
    });
  } finally {
    socket.terminate();
  }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-durable-revocation-smoke-"));
  const sidecarPort = await reservePort();
  const uplinkPort = await reservePort();
  const credentialsDirectory = join(root, "credentials");
  await mkdir(credentialsDirectory, { recursive: true });
  const statePath = join(root, "state", "fleet-revocation.json");
  const { runLockPath } = resolveFleetStateLockPaths(statePath);
  const rowA: MachineRow = {
    nodeId: MACHINE_A.nodeId,
    credentialPath: join(credentialsDirectory, "machine-a.json"),
  };
  const rowB: MachineRow = {
    nodeId: MACHINE_B.nodeId,
    credentialPath: join(credentialsDirectory, "machine-b.json"),
  };
  const rowBSecond: MachineRow = {
    nodeId: MACHINE_B.nodeId,
    credentialPath: join(credentialsDirectory, "machine-b-second.json"),
  };
  await writeFile(rowA.credentialPath, JSON.stringify(MACHINE_A), "utf8");
  await writeFile(rowB.credentialPath, JSON.stringify(MACHINE_B), "utf8");
  await writeFile(
    rowBSecond.credentialPath,
    JSON.stringify({ nodeId: MACHINE_B.nodeId, secret: MACHINE_B_SECOND_SECRET }),
    "utf8",
  );

  const daemonB = new FakeMachineDaemon(join(root, "daemon-b.sock"));
  await daemonB.start();

  const sidecarConfigHome = join(root, "sidecar-home");
  await mkdir(join(sidecarConfigHome, "cairn"), { recursive: true });
  const writeSidecarRegistry = async (machines: readonly MachineRow[]): Promise<void> => {
    await writeFile(
      join(sidecarConfigHome, "cairn", "config.json"),
      JSON.stringify(
        sidecarConfigInput({
          sidecarPort,
          uplinkPort,
          machines,
          unservedFeedSocketPath: join(root, "no-daemon-here.sock"),
          statePath,
        }),
        null,
        2,
      ),
      "utf8",
    );
  };

  const writeConnectorHome = async (
    name: string,
    credentialPath: string,
    sockets: Readonly<{ stateFeedSocketPath: string; clientSocketPath: string }>,
    nodeId: string,
  ): Promise<string> => {
    const configHome = join(root, name);
    await mkdir(join(configHome, "cairn"), { recursive: true });
    await writeFile(
      join(configHome, "cairn", "config.json"),
      JSON.stringify(
        connectorConfigInput({
          uplinkPort,
          credentialPath,
          stateFeedSocketPath: sockets.stateFeedSocketPath,
          clientSocketPath: sockets.clientSocketPath,
          nodeId,
        }),
        null,
        2,
      ),
      "utf8",
    );
    return configHome;
  };

  const machineADaemon = {
    stateFeedSocketPath: daemonApiSocketPath(),
    clientSocketPath: daemonClientSocketPath(),
  } as const;
  const machineBDaemon = {
    stateFeedSocketPath: join(root, "daemon-b.sock"),
    clientSocketPath: join(root, "daemon-b.sock"),
  } as const;

  const running: SpawnedProcess[] = [];
  let consumer: Consumer | undefined;

  /** One sidecar run, from spawn to a browser feed that answers. */
  const startSidecarProcess = async (label: string): Promise<SpawnedProcess> => {
    const spawned = spawnWithConfig(label, sidecarEntryPoint, sidecarConfigHome);
    running.push(spawned);
    await waitForPort(sidecarPort, `${label} to listen`);
    assert.equal((await tryTakeRunLock(runLockPath)).kind, "busy", "the serving sidecar holds its state lock");
    return spawned;
  };

  const stopSidecarProcess = async (spawned: SpawnedProcess): Promise<void> => {
    spawned.stop();
    const exitCode = await Promise.race([
      spawned.exited,
      settle(15_000).then(() => "timed out" as const),
    ]);
    assert.notEqual(exitCode, "timed out", "the sidecar exited on SIGTERM");
    // The lock must be free, or the next start refuses. Proving it here is what makes the restart
    // below a test of revocation rather than an accidental test of the lock.
    const attempt = await tryTakeRunLock(runLockPath);
    assert.equal(attempt.kind, "held", "the sidecar released its state lock");
    if (attempt.kind === "held") attempt.lock.release();
  };

  try {
    // D1: A and B both admitted from a cold state directory.
    await writeSidecarRegistry([rowA, rowB]);
    let sidecar = await startSidecarProcess("sidecar run 1");
    consumer = await openConsumer(sidecarPort);
    const openConsumerHandle = consumer;
    const homeA = await writeConnectorHome("connector-a", rowA.credentialPath, machineADaemon, MACHINE_A.nodeId);
    running.push(spawnWithConfig("connector A", connectorEntryPoint, homeA));
    const homeB = await writeConnectorHome("connector-b", rowB.credentialPath, machineBDaemon, MACHINE_B.nodeId);
    const connectorB = spawnWithConfig("connector B", connectorEntryPoint, homeB);
    running.push(connectorB);
    await waitFor(
      () => statusesFor(openConsumerHandle, MACHINE_A.nodeId).includes("feed-available"),
      "machine A to read available",
    );
    await waitFor(
      () => statusesFor(openConsumerHandle, MACHINE_B.nodeId).includes("feed-available"),
      "machine B to read available",
    );
    stamp("D1 PASS: machines A and B admitted from a cold state directory");

    // D2: B is revoked by configuration and a SIGHUP, exactly as task 2.11's first PR proved.
    await writeSidecarRegistry([rowA]);
    sidecar.child.kill("SIGHUP");
    await waitFor(
      () => sidecar.lines.some((line) => line.includes("generation 2 applied")),
      "the sidecar to apply registry generation 2",
    );
    const exitCodeB = await Promise.race([
      connectorB.exited,
      settle(20_000).then(() => "timed out" as const),
    ]);
    assert.equal(exitCodeB, CONNECTOR_REVOKED_EXIT_CODE, "machine B's connector exited 3");
    stamp("D2 PASS: machine B revoked on a SIGHUP, its connector exited 3");

    // D3: THE CLAIM. Stop the sidecar, start it again, dial with B's old secret.
    consumer.socket.close();
    consumer = undefined;
    await stopSidecarProcess(sidecar);
    sidecar = await startSidecarProcess("sidecar run 2");
    // Machine A was carried across the restart rather than added, so it never appears in the
    // reload's added set. Its feed has to come back anyway, or its agents vanish from the browser.
    consumer = await openConsumer(sidecarPort);
    const restartedConsumerHandle = consumer;
    await waitFor(
      () => statusesFor(restartedConsumerHandle, MACHINE_A.nodeId).includes("feed-available"),
      "machine A's feed to come back after the restart",
    );
    stamp("D3a PASS: machine A, carried across the restart, is on the feed again");
    const refusalAfterRestart = await dialRefusal(uplinkPort, MACHINE_B.secret);
    assert.equal(refusalAfterRestart.statusCode, 403);
    assert.equal(refusalAfterRestart.refusal, FLEET_REFUSAL_REVOKED);
    stamp(
      `D3 PASS: after a full restart a dial with the revoked secret was refused 403 ${FLEET_REFUSAL_HEADER}: ${refusalAfterRestart.refusal}`,
    );

    // D4: B is re-admitted under a NEW secret, so the next step has a live machine to strand.
    consumer.socket.close();
    consumer = undefined;
    await writeSidecarRegistry([rowA, rowBSecond]);
    sidecar.child.kill("SIGHUP");
    await waitFor(
      () => sidecar.lines.some((line) => line.includes("applied")),
      "the sidecar to apply the re-added registry",
    );
    consumer = await openConsumer(sidecarPort);
    const secondConsumerHandle = consumer;
    const homeBSecond = await writeConnectorHome(
      "connector-b-second",
      rowBSecond.credentialPath,
      machineBDaemon,
      MACHINE_B.nodeId,
    );
    const connectorBSecond = spawnWithConfig("connector B2", connectorEntryPoint, homeBSecond);
    running.push(connectorBSecond);
    await waitFor(
      () => statusesFor(secondConsumerHandle, MACHINE_B.nodeId).includes("feed-available"),
      "machine B to rejoin on its new secret",
    );
    stamp("D4 PASS: machine B re-admitted under a new secret");

    // D5: remove B's row WHILE THE SIDECAR IS DOWN. Only startup reconciliation can revoke it.
    consumer.socket.close();
    consumer = undefined;
    await stopSidecarProcess(sidecar);
    await writeSidecarRegistry([rowA]);
    sidecar = await startSidecarProcess("sidecar run 3");
    consumer = await openConsumer(sidecarPort);
    const finalConsumerHandle = consumer;
    await waitFor(
      () => statusesFor(finalConsumerHandle, MACHINE_A.nodeId).includes("feed-available"),
      "machine A's feed to survive the second restart",
    );
    stamp("D5a PASS: machine A is still on the feed after the second restart");
    const refusalAfterRemovalWhileDown = await dialRefusal(uplinkPort, MACHINE_B_SECOND_SECRET);
    assert.equal(refusalAfterRemovalWhileDown.statusCode, 403);
    assert.equal(refusalAfterRemovalWhileDown.refusal, FLEET_REFUSAL_REVOKED);
    const exitCodeBSecond = await Promise.race([
      connectorBSecond.exited,
      settle(30_000).then(() => "timed out" as const),
    ]);
    assert.equal(exitCodeBSecond, CONNECTOR_REVOKED_EXIT_CODE, "machine B's second connector exited 3");
    stamp(
      `D5 PASS: a machine removed while the sidecar was stopped was revoked at startup, refused 403 ${FLEET_REFUSAL_HEADER}: ${refusalAfterRemovalWhileDown.refusal}, and its connector exited 3`,
    );

    stamp("durable revocation smoke: D1 to D5 PASS");
  } finally {
    consumer?.socket.close();
    for (const spawned of running) {
      spawned.stop();
    }
    await settle(500);
    for (const spawned of running) {
      spawned.child.kill("SIGKILL");
    }
    await daemonB.close();
    await rm(root, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  stamp(`durable revocation smoke FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
