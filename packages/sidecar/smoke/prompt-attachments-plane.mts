#!/usr/bin/env node
// CAI-2351 across the real boundary: a sidecar composed here serving this build's web app, the
// cairn-connector executable under its own node id beside the live herdr daemon, and one scratch
// Claude pane and one scratch Codex pane spawned through it. It writes what a browser needs to
// drive the plane to CAIRN_SMOKE_PLANE_STATE, then holds until SIGINT or SIGTERM, when it hashes
// every image the connector wrote against the attached file, closes both panes and stops.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createTcpServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PROMPT_ATTACHMENTS_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  SIDECAR_WEBSOCKET_PATH,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type SidecarHandle } from "../src/index.ts";

const runFile = promisify(execFile);
const NODE_ID = "cai-2351-smoke-machine";
const SIDECAR_LOCAL_NODE_ID = "cai-2351-smoke-local";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "cai-2351-smoke-secret-value" };
const AUTH_TOKEN = "cai-2351-smoke-token";
const START_TIMEOUT_MS = 90_000;
const smokeDirectory = dirname(fileURLToPath(import.meta.url));
const connectorEntryPoint = resolve(smokeDirectory, "..", "..", "connector", "dist", "bin.js");
const corpusMcpServerPath = resolve(smokeDirectory, "..", "..", "mcp", "dist", "server.mjs");
const webBuildDirectory = resolve(smokeDirectory, "..", "..", "..", "apps", "web", "dist");

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

const daemonClientSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const daemonApiSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const herdrBinary = (): string => requiredEnvironment("CAIRN_SMOKE_HERDR_BIN");
const spawnRoot = (): string => requiredEnvironment("CAIRN_SMOKE_SPAWN_ROOT");
const forkCommit = (): string => requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");
const imagePath = (): string => requiredEnvironment("CAIRN_SMOKE_IMAGE");
const planeStatePath = (): string => requiredEnvironment("CAIRN_SMOKE_PLANE_STATE");
const daemonProtocolVersion = Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? "22");

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function smokeConfigInput(
  ports: Readonly<{ uplink: number; sidecar: number }>,
  stateFeedSocketPath: string,
  credentialPath: string,
): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: ports.sidecar,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [`http://127.0.0.1:${String(ports.sidecar)}`],
      authToken: AUTH_TOKEN,
      webBuildDirectory,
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
      maxFrameRingBytes: 1_048_576,
      rebaselineTimeoutMilliseconds: 10_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 1_048_576,
      deliveryTimeoutMilliseconds: 20_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: START_TIMEOUT_MS,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
    connector: {
      paths: { stateRoot: dirname(credentialPath), spawnRoot: spawnRoot() },
      uplink: {
        url: `ws://127.0.0.1:${String(ports.uplink)}/connector`,
        bindHost: "127.0.0.1",
        port: ports.uplink,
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
      corpusMcpHost: { nodePath: process.execPath, serverPath: corpusMcpServerPath },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 512,
        maxPendingBytes: 4_194_304,
        reobserveBudget: 64,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 10_000,
      },
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
}

type ConsumerFrame = Readonly<{ raw: string; message: ServerMessage }>;

type ConsumerSocket = Readonly<{
  socket: WebSocket;
  received: ConsumerFrame[];
  waitFor(predicate: (message: ServerMessage) => boolean, description: string, timeoutMs: number): Promise<ConsumerFrame>;
}>;

async function openConsumer(sidecar: SidecarHandle): Promise<ConsumerSocket> {
  const origin = `http://127.0.0.1:${String(sidecar.address.port)}`;
  const url = new URL(`ws://${sidecar.address.host}:${String(sidecar.address.port)}`);
  url.pathname = SIDECAR_WEBSOCKET_PATH;
  const tokenProtocol = `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(AUTH_TOKEN, "utf8").toString("base64url")}`;
  const socket = new WebSocket(url, [SIDECAR_AUTH_SUBPROTOCOL, tokenProtocol], { origin });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", resolveOpen);
    socket.once("error", rejectOpen);
  });
  const received: ConsumerFrame[] = [];
  const waiters: Array<{ predicate: (message: ServerMessage) => boolean; resolve: (frame: ConsumerFrame) => void }> = [];
  socket.on("message", (data: RawData) => {
    const raw = decodeSocketText(data);
    const frame: ConsumerFrame = { raw, message: JSON.parse(raw) as ServerMessage };
    received.push(frame);
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(frame.message));
    if (waiterIndex >= 0) {
      waiters.splice(waiterIndex, 1)[0]?.resolve(frame);
    }
  });
  return {
    socket,
    received,
    waitFor: async (predicate, description, timeoutMs) => {
      const existing = received.find((frame) => predicate(frame.message));
      if (existing !== undefined) {
        return existing;
      }
      return await new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${description}`)), timeoutMs);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolveWait(frame);
          },
        });
      });
    },
  };
}

async function spawnConnector(configHome: string): Promise<Readonly<{ stop: () => void; lines: string[] }>> {
  const child: ChildProcess = spawn(process.execPath, [connectorEntryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines: string[] = [];
  let dialled: (() => void) | undefined;
  const dialledPromise = new Promise<void>((resolveDialled) => {
    dialled = resolveDialled;
  });
  const collect = (chunk: Buffer): void => {
    for (const line of chunk.toString("utf8").split("\n").filter((text) => text.length > 0)) {
      lines.push(line);
      stamp(`connector process: ${line}`);
      if (line.includes("dialling the sidecar")) {
        dialled?.();
      }
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const exited = new Promise<never>((_resolveExit, rejectExit) => {
    child.once("exit", (code) => rejectExit(new Error(`the connector exited ${String(code)}: ${lines.join(" | ")}`)));
  });
  await Promise.race([dialledPromise, exited]);
  // After the dial, an exit is the stop this smoke asked for, not a failure.
  exited.catch(() => undefined);
  return { stop: () => child.kill("SIGTERM"), lines };
}

async function reservePort(): Promise<number> {
  const holder = createTcpServer();
  await new Promise<void>((resolveListen) => holder.listen(0, "127.0.0.1", resolveListen));
  const address = holder.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolveClose) => holder.close(() => resolveClose()));
  return port;
}

type SpawnedAgent = Readonly<{ kind: string; name: string; agentId: string; paneId: string }>;

async function spawnAgent(
  consumer: ConsumerSocket,
  kind: "claude" | "codex",
  onSpawned: (agent: SpawnedAgent) => void,
): Promise<SpawnedAgent> {
  const name = `cai-2351-${kind}-${String(Date.now()).slice(-6)}`;
  const requestId = `cai-2351-spawn-${kind}`;
  consumer.socket.send(JSON.stringify({
    type: "agent.spawn",
    requestId,
    nodeId: NODE_ID,
    name,
    kind,
    workingDirectory: spawnRoot(),
    parentAgentId: null,
  }));
  const spawned = await consumer.waitFor(
    (message) => (message.type === "agent.spawned" || message.type === "error") && message.requestId === requestId,
    `agent.spawned for ${kind}`,
    START_TIMEOUT_MS,
  );
  if (spawned.message.type !== "agent.spawned") {
    throw new Error(`the ${kind} spawn was refused: ${spawned.raw}`);
  }
  stamp(`agent.spawned: ${spawned.raw}`);
  // A fresh agent has no session until its first prompt, which the browser sends as startup input.
  const agent = { kind, name, agentId: spawned.message.agentId, paneId: spawned.message.paneId };
  onSpawned(agent);
  return agent;
}

async function writtenImages(stateRoot: string, expectedHash: string): Promise<void> {
  const attachmentsRoot = join(stateRoot, "attachments");
  for (const directory of await readdir(attachmentsRoot)) {
    for (const name of await readdir(join(attachmentsRoot, directory))) {
      const path = join(attachmentsRoot, directory, name);
      const hash = createHash("sha256").update(await readFile(path)).digest("hex");
      stamp(`written image ${path} sha256 ${hash} ${hash === expectedHash ? "matches" : "DIFFERS FROM"} the attached bytes`);
    }
  }
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-2351-plane-"));
  const ports = { uplink: await reservePort(), sidecar: await reservePort() };
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(CREDENTIAL), "utf8");
  const sidecarConfig: CairnConfig = configSchema.parse(
    smokeConfigInput(ports, join(temporaryDirectory, "nothing.sock"), credentialPath),
  );
  const connectorConfigHome = join(temporaryDirectory, "connector-config");
  await mkdir(join(connectorConfigHome, "cairn"), { recursive: true });
  await writeFile(
    join(connectorConfigHome, "cairn", "config.json"),
    JSON.stringify(smokeConfigInput(ports, daemonApiSocketPath(), credentialPath)),
    "utf8",
  );
  const imageBytes = await readFile(imagePath());
  const imageHash = createHash("sha256").update(imageBytes).digest("hex");
  stamp(`attached image ${imagePath()} sha256 ${imageHash}`);

  // Armed before anything is spawned, so a stop during a spawn still closes what it made.
  const stopRequested = new Promise<string>((resolveStop) => {
    process.once("SIGINT", () => resolveStop("SIGINT"));
    process.once("SIGTERM", () => resolveStop("SIGTERM"));
  });
  const sidecar = await composeSidecar(sidecarConfig);
  const connector = await spawnConnector(connectorConfigHome);
  const consumer = await openConsumer(sidecar);
  const hello = await runClientHello(consumer.socket, {
    requestId: "cai-2351-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [PROMPT_ATTACHMENTS_CAPABILITY],
    timeoutMilliseconds: 10_000,
  });
  stamp(`hello peer capabilities: ${JSON.stringify(hello.peerCapabilities)}`);
  consumer.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "cai-2351-feed" }));
  // Mutating actions are listed only once the connector acknowledged the fence; a spawn sent
  // earlier is refused.
  const status = await consumer.waitFor(
    (message) => message.type === "agent.feed.status"
      && message.nodeId === NODE_ID
      && message.status === "feed-available"
      && message.actionCapabilities?.includes("workspace.create") === true,
    "the smoke machine's feed status with spawn actions",
    30_000,
  );
  stamp(`feed status: ${status.raw.slice(0, 400)}`);

  const agents: SpawnedAgent[] = [];
  const closePanes = async (): Promise<void> => {
    for (const agent of agents) {
      await runFile(herdrBinary(), ["pane", "close", agent.paneId], { windowsHide: true }).then(
        () => stamp(`closed scratch pane ${agent.paneId} (${agent.name})`),
        (error: unknown) => stamp(`could not close scratch pane ${agent.paneId}: ${String(error)}`),
      );
    }
  };
  for (const kind of ["claude", "codex"] as const) {
    await spawnAgent(consumer, kind, (agent) => agents.push(agent));
  }

  await writeFile(planeStatePath(), JSON.stringify({
    url: `http://127.0.0.1:${String(ports.sidecar)}/`,
    token: AUTH_TOKEN,
    nodeId: NODE_ID,
    stateRoot: dirname(credentialPath),
    imageHash,
    agents,
  }, null, 2), "utf8");
  stamp(`plane ready at http://127.0.0.1:${String(ports.sidecar)}/; state in ${planeStatePath()}`);

  stamp(`${await stopRequested} received, closing the scratch panes`);
  await writtenImages(dirname(credentialPath), imageHash).catch((error: unknown) => stamp(`no written images: ${String(error)}`));
  await closePanes();
  consumer.socket.close();
  connector.stop();
  await sidecar.close();
  await rm(temporaryDirectory, { force: true, recursive: true });
  stamp("CAI-2351 plane stopped");
}

await main();
