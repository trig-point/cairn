#!/usr/bin/env node
// CAI-2038 across the real boundary: the cairn-connector executable beside a throwaway headless
// herdr session holding a Codex agent that already has a session, a sidecar composed here, and
// prompts sent from the browser socket. It records the stage frames the browser receives for one
// prompt that starts, one sent while the agent is busy, and one slash command.
// CAIRN_SMOKE_PROMPT_TIMEOUT_MS picks the bounded wait for a prompt's start.
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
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
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type SidecarHandle } from "../src/index.ts";

const runFile = promisify(execFile);
const ALLOWED_ORIGIN = "https://127.0.0.1";
const NODE_ID = "cai-2038-smoke-machine";
const SIDECAR_LOCAL_NODE_ID = "cai-2038-smoke-local";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "cai-2038-smoke-secret-value" };
const START_TIMEOUT_MS = 60_000;
const PROMPT_TIMEOUT_MS = Number(process.env.CAIRN_SMOKE_PROMPT_TIMEOUT_MS ?? "20000");

const connectorEntryPoint = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "connector",
  "dist",
  "bin.js",
);

// A codex lane starts only with its cairn-corpus MCP server, so the smoke names the built bundle.
const corpusMcpServerPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "mcp",
  "dist",
  "server.mjs",
);

/** No default: a machine-specific path baked in here would be a literal outside the config layer. */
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
const daemonProtocolVersion = Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? "20");
const forkCommit = (): string => requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");
const herdrSession = (): string => requiredEnvironment("CAIRN_SMOKE_HERDR_SESSION");
const agentName = (): string => requiredEnvironment("CAIRN_SMOKE_AGENT_NAME");

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

async function settle(milliseconds: number): Promise<void> {
  await new Promise((resolveSettle) => setTimeout(resolveSettle, milliseconds));
}

function smokeConfigInput(
  uplinkPort: number,
  stateFeedSocketPath: string,
  credentialPath: string,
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
      session: herdrSession(),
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
      deliveryTimeoutMilliseconds: PROMPT_TIMEOUT_MS,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: START_TIMEOUT_MS,
      readinessTimeoutMilliseconds: Math.min(30_000, START_TIMEOUT_MS),
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 10_000,
      heartbeatIntervalMilliseconds: 2_000,
    },
    connector: {
      paths: { stateRoot: dirname(credentialPath), spawnRoot: spawnRoot() },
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
  waitFor(
    predicate: (message: ServerMessage) => boolean,
    description: string,
    timeoutMs?: number,
  ): Promise<ConsumerFrame>;
}>;

async function openConsumer(sidecar: SidecarHandle): Promise<ConsumerSocket> {
  const url = new URL(`ws://${sidecar.address.host}:${String(sidecar.address.port)}`);
  url.pathname = SIDECAR_WEBSOCKET_PATH;
  const socket = new WebSocket(url, [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", resolveOpen);
    socket.once("error", rejectOpen);
  });
  const received: ConsumerFrame[] = [];
  const waiters: {
    predicate: (message: ServerMessage) => boolean;
    resolve: (frame: ConsumerFrame) => void;
  }[] = [];
  socket.on("message", (data: RawData) => {
    const raw = decodeSocketText(data);
    const frame: ConsumerFrame = { raw, message: JSON.parse(raw) as ServerMessage };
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
    waitFor: async (predicate, description, timeoutMs = 60_000) => {
      const existing = received.find((frame) => predicate(frame.message));
      if (existing !== undefined) {
        return existing;
      }
      return await new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(
          () => rejectWait(new Error(`timed out waiting for ${description}`)),
          timeoutMs,
        );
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

async function spawnConnector(configHome: string): Promise<Readonly<{ stop: () => void }>> {
  const child: ChildProcess = spawn(process.execPath, [connectorEntryPoint], {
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
      stamp(`connector process: ${line}`);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (lines.some((line) => line.includes("dialling the sidecar"))) {
      return { stop: () => child.kill("SIGTERM") };
    }
    if (child.exitCode !== null) {
      throw new Error(`the connector process exited ${String(child.exitCode)}: ${lines.join(" | ")}`);
    }
    await settle(50);
  }
  child.kill("SIGTERM");
  throw new Error(`the connector never dialled the sidecar: ${lines.join(" | ")}`);
}

async function reserveUplinkPort(): Promise<number> {
  const holder = createTcpServer();
  await new Promise<void>((resolveListen) => holder.listen(0, "127.0.0.1", resolveListen));
  const address = holder.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolveClose) => holder.close(() => resolveClose()));
  return port;
}

async function sendPrompt(
  consumer: ConsumerSocket,
  requestId: string,
  sessionId: string,
  epoch: number,
  prompt: string,
): Promise<readonly ConsumerFrame[]> {
  consumer.socket.send(JSON.stringify({
    type: "session.prompt",
    requestId,
    nodeId: NODE_ID,
    sessionId,
    epoch,
    prompt,
  }));
  await consumer.waitFor(
    (message) => "requestId" in message
      && message.requestId === requestId
      && message.type !== "prompt.delivered",
    `the frame that settles ${requestId}`,
    PROMPT_TIMEOUT_MS + 30_000,
  );
  const frames = consumer.received.filter(
    (frame) => "requestId" in frame.message && frame.message.requestId === requestId,
  );
  for (const frame of frames) {
    stamp(`${requestId} frame: ${frame.raw}`);
  }
  return frames;
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-2038-smoke-"));
  const uplinkPort = await reserveUplinkPort();
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(CREDENTIAL), "utf8");
  // The sidecar reads this machine only through the connector; its own feed socket is a dead path
  // placed where the config's session check reads it as the same named session.
  const deadFeedSocketPath = join(temporaryDirectory, "sessions", herdrSession(), "nothing.sock");
  const sidecarConfig: CairnConfig = configSchema.parse(
    smokeConfigInput(uplinkPort, deadFeedSocketPath, credentialPath),
  );
  const connectorConfigHome = join(temporaryDirectory, "connector-config");
  await mkdir(join(connectorConfigHome, "cairn"), { recursive: true });
  await writeFile(
    join(connectorConfigHome, "cairn", "config.json"),
    JSON.stringify(smokeConfigInput(uplinkPort, daemonApiSocketPath(), credentialPath)),
    "utf8",
  );

  const sidecar = await composeSidecar(sidecarConfig);
  const connector = await spawnConnector(connectorConfigHome);
  const consumer = await openConsumer(sidecar);
  await runClientHello(consumer.socket, {
    requestId: "cai-2038-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 10_000,
  });
  consumer.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "cai-2038-feed" }));

  const stateFrame = await consumer.waitFor(
    (message) => message.type === "agent.state"
      && message.name === agentName()
      && message.sessionId !== null,
    `an agent.state for ${agentName()} carrying its session`,
    30_000,
  ).catch((error: unknown) => {
    for (const frame of consumer.received) {
      stamp(`received: ${frame.raw.slice(0, 600)}`);
    }
    throw error;
  });
  stamp(`feed record: ${stateFrame.raw}`);
  const sessionId = stateFrame.message.type === "agent.state" ? stateFrame.message.sessionId : null;
  assert.ok(sessionId !== null, "the feed record carries a session");

  consumer.socket.send(JSON.stringify({
    type: "lease.claim",
    requestId: "cai-2038-claim",
    nodeId: NODE_ID,
    sessionId,
  }));
  const grant = await consumer.waitFor(
    (message) => message.type === "lease.granted" && message.requestId === "cai-2038-claim",
    "the lease grant",
    10_000,
  );
  const epoch = grant.message.type === "lease.granted" ? grant.message.epoch : 0;
  stamp(`lease: ${grant.raw}`);

  const startedFrames = await sendPrompt(
    consumer,
    "cai-2038-starts",
    sessionId,
    epoch,
    "Count from 1 to 150 in your reply, one number per line, and nothing else.",
  );
  const busyFrames = await sendPrompt(
    consumer,
    "cai-2038-while-busy",
    sessionId,
    epoch,
    "After that, reply with only the word later.",
  );
  const slashFrames = await sendPrompt(consumer, "cai-2038-slash", sessionId, epoch, "/status");

  for (const frames of [startedFrames, busyFrames, slashFrames]) {
    assert.equal(frames[0]?.message.type, "prompt.delivered", "the delivered stage comes first");
    assert.equal(frames.length, 2, "one delivered frame, then one settling frame");
  }

  // What the daemon holds, read from herdr rather than from the frames this smoke received.
  const listed = await runFile(herdrBinary(), ["--session", herdrSession(), "agent", "get", agentName()], { windowsHide: true });
  stamp(`herdr agent get: ${listed.stdout.trim().slice(0, 400)}`);

  consumer.socket.close();
  void connector.stop();
  await settle(300);
  await sidecar.close();
  await rm(temporaryDirectory, { force: true, recursive: true });
  stamp(`CAI-2038 smoke settled: ${[startedFrames, busyFrames, slashFrames]
    .map((frames) => frames.at(-1)?.message.type ?? "none").join(", ")}`);
}

await main();
