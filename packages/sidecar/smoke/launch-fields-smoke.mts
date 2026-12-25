#!/usr/bin/env node
// CAI-1879 across the real boundary: the cairn-connector executable beside the live herdr daemon,
// a sidecar composed here, and one agent spawned with a model and an effort. The unit tests prove
// the flags are built; only this proves the daemon launches the harness with them.
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createWriteStream, readFileSync, watch } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  SPAWN_ACTION_CAPABILITIES,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, resolveConfigFilePath, resolveDispatchRosterPath, resolveFleetStatePath, resolveFleetStateLockPaths, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import { resolveAgentIdentitiesPath } from "@cairn/connector";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type SidecarHandle } from "../src/index.ts";

const runFile = promisify(execFile);
const ALLOWED_ORIGIN = "https://127.0.0.1";
const presenceMode = process.env.CAIRN_SMOKE_AGENT_CLI_PRESENCE;
const NODE_ID = presenceMode === undefined ? "cai-1879-smoke-machine" : "smoke-host";
const SIDECAR_LOCAL_NODE_ID = "cai-1879-smoke-local";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "cai-1879-smoke-secret-value" };
const SPAWN_MODEL = "gpt-6-luna";
const SPAWN_EFFORT = "max";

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

const daemonClientSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const daemonApiSocketPath = (): string => requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const herdrBinary = (): string => requiredEnvironment("CAIRN_SMOKE_HERDR_BIN");
const spawnRoot = (): string => requiredEnvironment("CAIRN_SMOKE_SPAWN_ROOT");
const daemonProtocolVersion = Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? "20");
const forkCommit = (): string => requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");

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
      fleet: {
        machines: [{ nodeId: NODE_ID, credentialPath }],
        uplink: { bindHost: "127.0.0.1", port: uplinkPort },
        statePath: join(dirname(credentialPath), "fleet-revocation.json"),
      },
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
    paths: { sessionRoot: join(dirname(credentialPath), "sessions"), corpusRoot: join(dirname(credentialPath), "corpus") },
    fleet: { dispatchRosterPath: join(dirname(credentialPath), "dispatch-roster.json") },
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

async function spawnConnector(configHome: string): Promise<Readonly<{ stop: () => Promise<void> }>> {
  const child: ChildProcess = spawn(process.execPath, [connectorEntryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome,
      XDG_STATE_HOME: join(configHome, "state"),
      ...(process.env.CAIRN_SMOKE_CONNECTOR_PATH === undefined ? {} : { PATH: process.env.CAIRN_SMOKE_CONNECTOR_PATH }) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const log = createWriteStream(join(configHome, "connector.log"));
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  const stopped = new Promise<void>((resolveStop) => child.once("close", () => log.end(resolveStop)));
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
      return { stop: async () => { child.kill("SIGTERM"); await stopped; } };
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

async function herdrInventory() {
  const [workspaceText, paneText, agentText] = await Promise.all([
    runFile(herdrBinary(), ["workspace", "list"], { windowsHide: true }), runFile(herdrBinary(), ["pane", "list"], { windowsHide: true }), runFile(herdrBinary(), ["agent", "list"], { windowsHide: true }),
  ]);
  const workspaces = (JSON.parse(workspaceText.stdout) as { result: { workspaces: { label: string; workspace_id: string }[] } }).result.workspaces;
  const panes = (JSON.parse(paneText.stdout) as { result: { panes: unknown[] } }).result.panes;
  const agents = (JSON.parse(agentText.stdout) as { result: { agents: unknown[] } }).result.agents;
  assert.ok(Array.isArray(workspaces) && Array.isArray(panes) && Array.isArray(agents));
  return { counts: { workspaces: workspaces.length, panes: panes.length, agents: agents.length }, workspaces };
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-1879-smoke-"));
  const uplinkPort = await reserveUplinkPort();
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(CREDENTIAL), "utf8");
  const deadFeedSocketPath = join(temporaryDirectory, "nothing.sock");
  const sidecarConfig: CairnConfig = configSchema.parse(
    smokeConfigInput(uplinkPort, deadFeedSocketPath, credentialPath),
  );
  const connectorConfigHome = join(temporaryDirectory, "connector-config");
  const fleetState = resolveFleetStatePath(sidecarConfig.sidecar.fleet?.statePath);
  const dispatchRoster = resolveDispatchRosterPath(sidecarConfig.fleet.dispatchRosterPath);
  const ownedPaths = { credentialPath, connectorConfigHome, configFile: resolveConfigFilePath({ XDG_CONFIG_HOME: connectorConfigHome }),
    fleetState, fleetLock: resolveFleetStateLockPaths(fleetState).runLockPath, connectorState: dirname(credentialPath),
    identity: resolveAgentIdentitiesPath(dispatchRoster), identityLock: `${resolveAgentIdentitiesPath(dispatchRoster)}.lock`,
    dispatchRoster, log: join(connectorConfigHome, "connector.log"), xdgState: join(connectorConfigHome, "state") };
  assert.ok(Object.values(ownedPaths).every((path) => {
    const local = relative(temporaryDirectory, path);
    return !local.startsWith("..") && !isAbsolute(local);
  }), "every owned smoke path must remain under its temporary root");
  stamp(`isolated smoke paths: ${JSON.stringify({ temporaryDirectory, ...ownedPaths,
    daemonClientSocket: daemonClientSocketPath(), daemonApiSocket: daemonApiSocketPath() })}`);
  await writeFile(dispatchRoster, JSON.stringify({ version: 2, agents: {} }), "utf8");
  await mkdir(join(connectorConfigHome, "cairn"), { recursive: true });
  await writeFile(
    join(connectorConfigHome, "cairn", "config.json"),
    JSON.stringify(smokeConfigInput(uplinkPort, daemonApiSocketPath(), credentialPath)),
    "utf8",
  );

  const before = presenceMode === undefined ? undefined : await herdrInventory();
  const probeLabels = new Set<string>();
  let probeCaptureError: unknown;
  const probeWatcher = presenceMode === undefined ? undefined : watch(temporaryDirectory, (_event, filename) => {
    if (filename !== "env-probe.json") return;
    try {
      const record = JSON.parse(readFileSync(join(temporaryDirectory, filename), "utf8")) as { probes: { nonce: string }[] };
      for (const probe of record.probes) {
        assert.equal(typeof probe.nonce, "string");
        probeLabels.add(`cairn-env-probe-${probe.nonce}`);
      }
    } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") probeCaptureError = error; }
  });
  const sidecar = await composeSidecar(sidecarConfig);
  const connector = await spawnConnector(connectorConfigHome);
  const consumer = await openConsumer(sidecar);
  await runClientHello(consumer.socket, {
    requestId: "cai-1879-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 10_000,
  });
  consumer.socket.send(JSON.stringify({
    type: "agent.feed.subscribe",
    requestId: "cai-1879-feed",
  }));
  if (presenceMode !== undefined) {
    try {
      assert.ok(presenceMode === "present" || presenceMode === "missing", "CAIRN_SMOKE_AGENT_CLI_PRESENCE must be present or missing");
      const frame = await consumer.waitFor((message) => message.type === "agent.feed.status"
        && message.nodeId === NODE_ID && message.status === "feed-available" && message.agentCliPresence !== undefined
        && SPAWN_ACTION_CAPABILITIES.every((capability) => message.actionCapabilities?.includes(capability)),
      "a real connector's agentCliPresence on agent.feed.status");
      assert.ok(frame.message.type === "agent.feed.status");
      assert.deepEqual(frame.message.agentCliPresence, { claude: "present", codex: presenceMode });
      stamp(`agent.feed.status frame: ${frame.raw}`);
      await consumer.waitFor((message) => message.type === "agent.feed.status" && message.nodeId === NODE_ID
        && message.launchEnvironment !== undefined && (message.launchEnvironment.anthropicApiKey.status !== "could-not-check"
          || message.launchEnvironment.anthropicApiKey.reason !== "probe-pending"), "the connector's environment probe to finish");
    } finally {
      consumer.socket.close();
      void connector.stop();
      probeWatcher?.close();
      await sidecar.close();
      const after = await herdrInventory();
      stamp(`herdr before and after counts: ${JSON.stringify({ before: before?.counts, after: after.counts })}`);
      stamp(`environment probe labels absent after exit: ${JSON.stringify({ labels: [...probeLabels], remaining:
        after.workspaces.filter((workspace) => probeLabels.has(workspace.label)) })}`);
      assert.equal(probeCaptureError, undefined);
      assert.ok(probeLabels.size > 0, "the smoke did not capture its environment probe's nonce");
      assert.deepEqual(after.workspaces.filter((workspace) => probeLabels.has(workspace.label)), [], "BLOCKED: an environment probe workspace remains after connector exit");
      assert.deepEqual(after.counts, before?.counts, "the smoke changed herdr workspace, pane or agent counts");
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
    stamp("CAI-2057 CLI presence smoke passed");
    return;
  }
  await settle(1_500);

  const agentName = `cai-1879-smoke-${String(Date.now()).slice(-6)}`;
  const requestId = "cai-1879-spawn";
  consumer.socket.send(JSON.stringify({
    type: "agent.spawn",
    requestId,
    nodeId: NODE_ID,
    name: agentName,
    kind: "codex",
    workingDirectory: spawnRoot(),
    parentAgentId: null,
    model: SPAWN_MODEL,
    effort: SPAWN_EFFORT,
  }));

  const spawned = await consumer.waitFor(
    (message) => (message.type === "agent.spawned" || message.type === "error")
      && message.requestId === requestId,
    "agent.spawned for the launch-fields spawn",
    90_000,
  ).catch((error: unknown) => {
    // Every frame, because a silent timeout says nothing about which of them arrived.
    for (const frame of consumer.received) {
      stamp(`received: ${frame.raw.slice(0, 600)}`);
    }
    throw error;
  });
  if (spawned.message.type === "error") {
    throw new Error(`the spawn was refused: ${spawned.raw}`);
  }
  stamp(`agent.spawned frame: ${spawned.raw}`);
  assert.equal(spawned.message.type, "agent.spawned");
  if (spawned.message.type !== "agent.spawned") {
    throw new Error("unreachable");
  }
  assert.equal(spawned.message.harness, "codex");
  assert.equal(spawned.message.model, SPAWN_MODEL);
  assert.equal(spawned.message.effort, SPAWN_EFFORT);
  const agentId = spawned.message.agentId;

  // The republish is the claim under test: a record written at spawn must survive to a later frame.
  const stateFrames = consumer.received.filter(
    (frame) => frame.message.type === "agent.state" && frame.message.agentId === agentId,
  );
  const laterState = stateFrames.at(-1)
    ?? await consumer.waitFor(
      (message) => message.type === "agent.state" && message.agentId === agentId,
      "an agent.state for the spawned agent",
      60_000,
    );
  stamp(`agent.state frame: ${laterState.raw}`);
  assert.equal(laterState.message.type, "agent.state");
  if (laterState.message.type !== "agent.state") {
    throw new Error("unreachable");
  }
  assert.equal(laterState.message.harness, "codex");
  assert.equal(laterState.message.model, SPAWN_MODEL);
  assert.equal(laterState.message.effort, SPAWN_EFFORT);

  // What the daemon actually launched, read from herdr rather than from the args this smoke built.
  const listed = await runFile(herdrBinary(), ["agent", "list"], { windowsHide: true });
  const listedLine = listed.stdout
    .split("\n")
    .find((line) => line.includes(agentName));
  stamp(`herdr agent list line: ${listedLine ?? "<the agent is not listed>"}`);
  assert.ok(listedLine !== undefined, "herdr lists the agent this smoke spawned");

  consumer.socket.close();
  void connector.stop();
  await settle(300);
  await sidecar.close();
  await rm(temporaryDirectory, { force: true, recursive: true });
  stamp("CAI-1879 smoke passed");
}

await main();
