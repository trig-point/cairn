#!/usr/bin/env node
// CAI-2048 across the real boundaries: a scratch herdr server, the cairn-connector executable run
// from a built release tree, a sidecar composed here, and web spawns of Claude Code and Codex
// through each CLI's launch route. The unit tests prove the arguments are built; only this proves
// the CLIs start with them, route through them, and that the pane probe reads the key baseline.
// Run one leg per invocation: node packages/sidecar/smoke/launch-route-smoke.mts <leg> [run ...]
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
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
import { composeSidecar, runClientHello } from "../src/index.ts";

type Leg = "operator-shell" | "shim-free";
type Kind = "claude" | "codex";
type Expectation =
  | "answer"
  | "listener-only"
  | "provider-refused"
  | "probe-only"
  | "refused-before-create"
  | "closed-after-refusal"
  | "stop-then-start";

type RunPlan = Readonly<{
  name: string;
  kind: Kind;
  expectation: Expectation;
  /** Builds the route and any extra server environment, given the scratch dir and a listener port. */
  prepare: (scratch: string, listenerPort: number) => Readonly<{
    route: Record<string, string>;
    serverEnvironment?: Record<string, string>;
    /** Removed after the last heartbeat and just before the spawn, so only the connector sees it gone. */
    removeBeforeSpawn?: string;
  }>;
}>;

const ALLOWED_ORIGIN = "https://127.0.0.1";
const NODE_ID = "cai-2048-smoke-machine";
const SENTINEL = "sentinel-made-up-anthropic-key-cai2048-smoke";
const DEAD_KEY_VARIABLE = "CAI2048_SMOKE_DEAD_KEY";
const QUESTION = "What is 17 times 3? Reply with only the number.";
// The whole reply line, so a status line such as "Working (51s" never reads as the answer.
const ANSWER = /^\s*[•⏺]?\s*51\s*$/mu;
const STRIPPED_VARIABLES = [
  /^HERDR_/u,
  /^CLAUDECODE$/u,
  /^CLAUDE_CODE_(?:CHILD_SESSION|ENTRYPOINT|EXECPATH|MESSAGING_SOCKET|MESSAGING_TOKEN|SESSION_ATTENDED|SESSION_ID)$/u,
  /^CLAUDE_(?:PID|EFFORT|PLUGIN_DATA)$/u,
  /^CODEX_COMPANION_/u,
  /^(?:HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/iu,
];

/** No default: a machine-specific path baked in here would be a literal outside the config layer. */
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

const herdrBinary = required("CAIRN_SMOKE_HERDR_BIN");
const releaseRoot = required("CAIRN_SMOKE_RELEASE_ROOT");
const spawnRoot = required("CAIRN_SMOKE_SPAWN_ROOT");
const teamClaudeCa = required("CAIRN_SMOKE_TEAMCLAUDE_CA");
const teamClaudeConfig = required("CAIRN_SMOKE_TEAMCLAUDE_CONFIG");
const teamClaudeProxy = required("CAIRN_SMOKE_TEAMCLAUDE_PROXY");
const shimFreePath = required("CAIRN_SMOKE_SHIM_FREE_PATH");
const evidenceDirectory = required("CAIRN_SMOKE_EVIDENCE_DIR");
const home = homedir();
// The live sidecar's revocation memory: a run that changes it has left its scratch dir.
const LIVE_FLEET_STATE = join(home, ".local", "state", "cairn", "fleet-revocation.json");
const shorten = (text: string): string => text.replaceAll(home, "~");

let evidenceLines: string[] = [];
function stamp(line: string): void {
  const stamped = `${new Date().toISOString()} ${shorten(line)}`;
  evidenceLines.push(stamped);
  process.stdout.write(`${stamped}\n`);
}

async function pause(milliseconds: number): Promise<void> {
  await new Promise((resolvePause) => setTimeout(resolvePause, milliseconds));
}

async function pollUntil<T>(read: () => Promise<T | undefined> | T | undefined, ceilingMs: number, stepMs = 500): Promise<T | undefined> {
  const deadline = Date.now() + ceilingMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await pause(stepMs);
  }
  return undefined;
}

/** One newline-framed request to the scratch server's API socket. */
async function herdrApi(socketPath: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return await new Promise((resolveCall, rejectCall) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      rejectCall(new Error(`herdr ${method} timed out`));
    }, 10_000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: `smoke-${method}`, method, params })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      clearTimeout(timer);
      socket.end();
      const reply = JSON.parse(buffer.slice(0, newline)) as { result?: Record<string, unknown>; error?: unknown };
      if (reply.result === undefined) {
        rejectCall(new Error(`herdr ${method} failed: ${JSON.stringify(reply.error)}`));
        return;
      }
      resolveCall(reply.result);
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      rejectCall(error);
    });
  });
}

/** Accepts connections and never reads a byte or answers: a dead address that says it was used. */
async function deadListener(): Promise<Readonly<{ server: Server; port: number; connections: () => number }>> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.pause();
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { server, port, connections: () => connections };
}

async function freePort(): Promise<number> {
  const holder = createServer();
  await new Promise<void>((resolveListen) => holder.listen(0, "127.0.0.1", resolveListen));
  const address = holder.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolveClose) => holder.close(() => resolveClose()));
  return port;
}

function legEnvironment(leg: Leg, scratch: string): Record<string, string> {
  const environment = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !STRIPPED_VARIABLES.some((pattern) => pattern.test(name))) {
      environment[name] = value;
    }
  }
  // herdr's sockets and state live under the scratch dir; the shim is told where TeamClaude's config
  // is, since it would otherwise look under the moved XDG_CONFIG_HOME.
  environment.XDG_CONFIG_HOME = join(scratch, "config");
  environment.XDG_STATE_HOME = join(scratch, "state");
  environment.TEAMCLAUDE_CONFIG = teamClaudeConfig;
  if (leg === "shim-free") {
    const emptyStartupDirectory = join(scratch, "empty-zdotdir");
    mkdirSync(emptyStartupDirectory, { recursive: true });
    environment.ZDOTDIR = emptyStartupDirectory;
    environment.PATH = shimFreePath;
  }
  return environment;
}

function claudeSettings(scratch: string, name: string, proxy: string): string {
  const path = join(scratch, `${name}.json`);
  writeFileSync(path, JSON.stringify({
    // Both spellings: the shim exports lowercase proxy variables too, and a client may read those first.
    env: {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      ALL_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      all_proxy: proxy,
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
      NODE_EXTRA_CA_CERTS: teamClaudeCa,
    },
  }));
  return path;
}

function deadCodexHome(scratch: string, listenerPort: number): string {
  const codexHome = join(scratch, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), [
    "model_provider = \"cai2048-dead\"",
    "",
    "[model_providers.cai2048-dead]",
    "name = \"cai2048 dead address\"",
    `base_url = "http://127.0.0.1:${String(listenerPort)}/v1"`,
    `env_key = "${DEAD_KEY_VARIABLE}"`,
    "wire_api = \"responses\"",
    "",
    `[projects."${spawnRoot}"]`,
    "trust_level = \"trusted\"",
    "",
  ].join("\n"));
  return codexHome;
}

const RUNS: readonly RunPlan[] = [
  {
    name: "claude-mitm-route",
    kind: "claude",
    expectation: "answer",
    prepare: (scratch) => ({ route: { label: "TeamClaude MITM", settingsFile: claudeSettings(scratch, "mitm", teamClaudeProxy) } }),
  },
  {
    name: "claude-dead-route",
    kind: "claude",
    expectation: "listener-only",
    prepare: (scratch, port) => ({
      route: { label: "dead address", settingsFile: claudeSettings(scratch, "dead", `http://127.0.0.1:${String(port)}`) },
    }),
  },
  {
    name: "codex-lb-route",
    kind: "codex",
    expectation: "answer",
    prepare: () => ({ route: { label: "codex-lb", modelProvider: "codex-lb" } }),
  },
  {
    name: "codex-dead-route",
    kind: "codex",
    expectation: "listener-only",
    prepare: (scratch, port) => ({
      route: { label: "dead address", modelProvider: "cai2048-dead" },
      serverEnvironment: { CODEX_HOME: deadCodexHome(scratch, port), [DEAD_KEY_VARIABLE]: "made-up-not-a-key" },
    }),
  },
  {
    name: "codex-missing-provider",
    kind: "codex",
    expectation: "provider-refused",
    prepare: () => ({ route: { label: "missing provider", modelProvider: "cai2048-no-such-provider" } }),
  },
  {
    name: "claude-unusable-route",
    kind: "claude",
    expectation: "refused-before-create",
    prepare: (scratch) => ({ route: { label: "missing file", settingsFile: join(scratch, "never-written.json") } }),
  },
  {
    name: "claude-route-lost",
    kind: "claude",
    expectation: "closed-after-refusal",
    prepare: (scratch, port) => {
      const settingsFile = claudeSettings(scratch, "lost", `http://127.0.0.1:${String(port)}`);
      return { route: { label: "lost file", settingsFile }, removeBeforeSpawn: settingsFile };
    },
  },
  {
    name: "probe-stop-then-start",
    kind: "claude",
    expectation: "stop-then-start",
    prepare: () => ({ route: {} }),
  },
  {
    name: "sentinel-key-probe",
    kind: "claude",
    expectation: "probe-only",
    prepare: () => ({ route: {}, serverEnvironment: { ANTHROPIC_API_KEY: SENTINEL } }),
  },
];

function connectorConfig(scratch: string, session: string, sessionDirectory: string, uplinkPort: number, credentialPath: string, kind: Kind, route: Record<string, string>): CairnConfigInput {
  const stateFeedSocketPath = join(sessionDirectory, "herdr.sock");
  const clientSocketPath = join(sessionDirectory, "herdr-client.sock");
  return {
    sidecar: { bindHost: "127.0.0.1", port: 0, helloTimeoutMilliseconds: 2_000, allowedOrigins: [ALLOWED_ORIGIN], authToken: null },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${stateFeedSocketPath}`,
      nodeId: "cai-2048-smoke-local",
      session,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: { maxQueueBytes: 4_194_304, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 1_048_576, rebaselineTimeoutMilliseconds: 10_000 },
    input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000, pollIntervalMilliseconds: 250, observationLines: 40 },
    // A codex start reads `codex mcp list` and `mcp get` first (about 2 s each here), past a 5 s budget.
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 30_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
    connector: {
      paths: { stateRoot: join(scratch, "connector-state"), spawnRoot },
      uplink: {
        url: `ws://127.0.0.1:${String(uplinkPort)}/connector`,
        bindHost: "127.0.0.1",
        port: uplinkPort,
        credentialPath,
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 4_000,
        keepaliveTimeoutMilliseconds: 3_000,
        reconnectInitialDelayMilliseconds: 250,
        reconnectMaxDelayMilliseconds: 4_000,
      },
      daemon: {
        clientSocketUrl: `unix://${clientSocketPath}`,
        protocolVersion: 22,
        forkCommit: "stock-herdr",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      corpusMcpHost: { nodePath: process.execPath, serverPath: join(releaseRoot, "packages", "mcp", "dist", "server.mjs") },
      ...(Object.keys(route).length === 0 ? {} : { agentRoutes: { [kind]: route } }),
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
    paths: { sessionRoot: join(scratch, "sessions"), corpusRoot: join(scratch, "corpus") },
    tunnel: { name: "cairn" },
  };
}

function startLogged(command: string, args: readonly string[], environment: Record<string, string>, logPath: string): ChildProcess {
  const log = createWriteStream(logPath);
  const child = spawn(command, args, { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  child.kill("SIGTERM");
  await Promise.race([exited, pause(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
}

type Consumer = Readonly<{ socket: WebSocket; received: ServerMessage[] }>;

async function openConsumer(address: Readonly<{ host: string; port: number }>): Promise<Consumer> {
  const url = new URL(`ws://${address.host}:${String(address.port)}`);
  url.pathname = SIDECAR_WEBSOCKET_PATH;
  const socket = new WebSocket(url, [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", resolveOpen);
    socket.once("error", rejectOpen);
  });
  const received: ServerMessage[] = [];
  socket.on("message", (data: RawData) => received.push(JSON.parse(decodeSocketText(data)) as ServerMessage));
  return { socket, received };
}

function argvsOf(processInfo: unknown): string[][] {
  const info = processInfo as { foreground_processes?: Array<{ argv?: unknown }> } | undefined;
  return (info?.foreground_processes ?? [])
    .map((entry) => (Array.isArray(entry.argv) ? entry.argv.filter((part): part is string => typeof part === "string") : []))
    .filter((argv) => argv.length > 0);
}

// "answer" wants the reply; "listener-only" wants no reply and at least one dead-listener connection.
async function judgeAnswer(apiSocket: string, paneId: string, expectation: Expectation, connections: () => number): Promise<boolean> {
  // Wait for the TUI to settle before typing: two identical reads a second apart.
  await pollUntil(async () => {
    const first = await paneText(apiSocket, paneId);
    await pause(1_000);
    return first.trim().length > 0 && first === await paneText(apiSocket, paneId) ? true : undefined;
  }, 45_000, 250);
  await herdrApi(apiSocket, "pane.send_input", { pane_id: paneId, text: QUESTION, keys: ["Enter"] });
  const ceiling = expectation === "answer" ? 120_000 : 60_000;
  const answered = await pollUntil(async () => {
    const text = await paneText(apiSocket, paneId);
    const afterQuestion = text.slice(text.lastIndexOf("17 times 3") + 1);
    return ANSWER.test(afterQuestion) ? afterQuestion : undefined;
  }, ceiling, 1_000);
  const answerLine = answered?.split("\n").find((line) => ANSWER.test(line));
  stamp(`answer line: ${answerLine?.trim() ?? "<no answer within the ceiling>"}; dead-listener connections: ${String(connections())}`);
  if (answerLine === undefined) {
    await stampPaneTail(apiSocket, paneId);
  }
  return expectation === "answer" ? answerLine !== undefined : answerLine === undefined && connections() > 0;
}

async function probeWorkspaceCount(apiSocket: string): Promise<number> {
  const listed = await herdrApi(apiSocket, "workspace.list", {});
  return ((listed.workspaces as Array<{ label?: string }> | undefined) ?? [])
    .filter((workspace) => (workspace.label ?? "").startsWith("cairn-env-probe")).length;
}

async function paneCount(apiSocket: string): Promise<number> {
  const listed = await herdrApi(apiSocket, "pane.list", {});
  return ((listed.panes as unknown[] | undefined) ?? []).length;
}

// Counts the scratch server's own log lines for one API method.
function herdrMethodCount(logPath: string, method: string): number {
  const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  return text.split("\n").filter((line) => line.includes("api.request.start") && line.includes(`method="${method}"`)).length;
}

type SpawnBaseline = Readonly<{ creates: number; panes: number }>;

async function spawnBaseline(apiSocket: string, herdrLog: string, removeBeforeSpawn: string | undefined): Promise<SpawnBaseline> {
  const baseline = { creates: herdrMethodCount(herdrLog, "workspace.create"), panes: await paneCount(apiSocket) };
  if (removeBeforeSpawn !== undefined) {
    rmSync(removeBeforeSpawn);
    stamp("removed the route's settings file after the last heartbeat");
  }
  return baseline;
}

// The preflight refusal expects no workspace.create at all; the connector's refusal expects one, closed again.
async function judgeRefusal(
  apiSocket: string,
  herdrLog: string,
  reply: ServerMessage | undefined,
  expectation: "refused-before-create" | "closed-after-refusal",
  baseline: SpawnBaseline,
): Promise<boolean> {
  const message = reply?.type === "error" ? reply.message : "<no error reply>";
  const creates = herdrMethodCount(herdrLog, "workspace.create") - baseline.creates;
  const panes = await paneCount(apiSocket);
  stamp(`workspace.create calls for the spawn: ${String(creates)}; panes before ${String(baseline.panes)}, after ${String(panes)}`);
  const wanted = expectation === "refused-before-create"
    ? { pattern: /launch route on machine \S+ is unusable: route-target-missing/u, creates: 0 }
    : { pattern: /agent\.start refused.*was closed/u, creates: 1 };
  return reply?.type === "error" && wanted.pattern.test(message) && creates === wanted.creates && panes === baseline.panes;
}

function recordedProbeNonces(statePath: string): string[] {
  if (!existsSync(statePath)) {
    return [];
  }
  const record = JSON.parse(readFileSync(statePath, "utf8")) as { probes?: Array<{ nonce?: string }> };
  return (record.probes ?? []).map((probe) => probe.nonce ?? "");
}

async function probeLabels(apiSocket: string): Promise<string[]> {
  const listed = await herdrApi(apiSocket, "workspace.list", {});
  return ((listed.workspaces as Array<{ label?: string }> | undefined) ?? [])
    .map((workspace) => workspace.label ?? "")
    .filter((label) => label.startsWith("cairn-env-probe"));
}

// A stop mid-probe leaves the workspace and its nonce; the next start's recovery must close exactly that one.
async function judgeStopThenStart(
  apiSocket: string,
  connector: ChildProcess,
  statePath: string,
  restart: () => ChildProcess,
): Promise<boolean> {
  const opened = await pollUntil(async () => ((await probeWorkspaceCount(apiSocket)) > 0 ? true : undefined), 30_000, 50);
  stamp(`probe workspace seen open before the stop: ${String(opened === true)}`);
  const exited = new Promise<string>((resolveExit) => {
    connector.once("exit", (code, signal) => resolveExit(`exited with code ${String(code)}, signal ${String(signal)}`));
  });
  connector.kill("SIGTERM");
  const exit = await Promise.race([exited, pause(30_000).then(() => "no exit within 30 s")]);
  const leftLabels = await probeLabels(apiSocket);
  const leftNonces = recordedProbeNonces(statePath);
  stamp(`first connector after SIGTERM: ${exit}; probe workspaces left open: ${JSON.stringify(leftLabels)}; recorded nonces: ${JSON.stringify(leftNonces)}`);
  const leftNonce = leftNonces[0];
  if (opened !== true || !exit.startsWith("exited") || leftNonce === undefined || !leftLabels.includes(`cairn-env-probe-${leftNonce}`)) {
    return false;
  }
  restart();
  const recovered = await pollUntil(async () => {
    const labels = await probeLabels(apiSocket);
    const nonces = recordedProbeNonces(statePath);
    return labels.length === 0 && nonces.length === 0 ? { labels, nonces } : undefined;
  }, 60_000, 200);
  stamp(`after the second start: probe workspaces open: ${JSON.stringify(recovered?.labels ?? await probeLabels(apiSocket))}; recorded nonces: ${JSON.stringify(recovered?.nonces ?? recordedProbeNonces(statePath))}`);
  return recovered !== undefined;
}

async function stampPaneTail(apiSocket: string, paneId: string): Promise<void> {
  const lines = (await paneText(apiSocket, paneId)).split("\n").filter((line) => line.trim().length > 0);
  for (const line of lines.slice(-12)) {
    stamp(`pane tail: ${line.trimEnd().slice(0, 160)}`);
  }
}

// Codex exits before process_info can sample it, so the shell's echo of the typed line stands in.
async function judgeProviderRefusal(apiSocket: string, paneId: string, provider: string, argvCarriedRoute: boolean): Promise<boolean> {
  const refusal = await pollUntil(async () => {
    const text = await paneText(apiSocket, paneId);
    return text.includes(provider) && /not found/iu.test(text) ? text : undefined;
  }, 60_000);
  const refusalLine = refusal?.split("\n").find((line) => /not found/iu.test(line));
  stamp(`codex refusal line: ${refusalLine ?? "<none>"}`);
  const echoedLine = refusal?.split("\n").find((line) => line.includes("model_provider=") && line.includes(provider));
  stamp(`typed launch line carrying the route: ${echoedLine?.trim() ?? "<none>"}`);
  return (argvCarriedRoute || echoedLine !== undefined) && refusalLine !== undefined;
}

async function paneText(apiSocket: string, paneId: string): Promise<string> {
  const read = await herdrApi(apiSocket, "pane.read", { pane_id: paneId, source: "recent", lines: 200, format: "text" });
  const text = (read.read as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text : "";
}

async function runOne(leg: Leg, plan: RunPlan): Promise<boolean> {
  // A short root: herdr's socket path under macOS's per-user temp dir exceeds sun_path.
  const scratch = mkdtempSync("/tmp/c48-");
  const session = `c48-${randomBytes(3).toString("hex")}`;
  const listener = await deadListener();
  const prepared = plan.prepare(scratch, listener.port);
  const serverEnvironment = { ...legEnvironment(leg, scratch), ...(prepared.serverEnvironment ?? {}) };
  const sessionDirectory = join(scratch, "config", "herdr", "sessions", session);
  const apiSocket = join(sessionDirectory, "herdr.sock");
  const logs = { herdr: join(scratch, "herdr-server.log"), connector: join(scratch, "connector.log"), restarted: join(scratch, "connector-restarted.log") };
  stamp(`=== ${leg} / ${plan.name}: scratch ${scratch}, session ${session}`);
  process.env.XDG_CONFIG_HOME = join(scratch, "config");
  process.env.XDG_STATE_HOME = join(scratch, "state");
  const liveStateBefore = statSync(LIVE_FLEET_STATE, { throwIfNoEntry: false })?.mtimeMs;
  const herdr = startLogged(herdrBinary, ["--session", session, "server"], serverEnvironment, logs.herdr);
  let connector: ChildProcess | undefined;
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  const sidecarDiagnostics: string[] = [];
  let passed = false;
  try {
    const bound = await pollUntil(() => (existsSync(apiSocket) && existsSync(join(sessionDirectory, "herdr-client.sock")) ? true : undefined), 20_000, 200);
    assert.ok(bound, "the scratch herdr server bound both sockets");
    const uplinkPort = await freePort();
    const credential: MachineCredential = { nodeId: NODE_ID, secret: `cai-2048-smoke-${randomBytes(8).toString("hex")}` };
    const credentialPath = join(scratch, "machine-credential.json");
    writeFileSync(credentialPath, JSON.stringify(credential));
    mkdirSync(join(scratch, "connector-state"), { recursive: true });
    const input = connectorConfig(scratch, session, sessionDirectory, uplinkPort, credentialPath, plan.kind, prepared.route);
    mkdirSync(join(scratch, "config", "cairn"), { recursive: true });
    writeFileSync(join(scratch, "config", "cairn", "config.json"), JSON.stringify(input));
    // The sidecar serves no local daemon here: its own feed points at a socket nothing listens on.
    const silentFeedSocketPath = join(sessionDirectory, "none.sock");
    const sidecarDaemon = { ...input.daemon, stateFeedUrl: `unix://${silentFeedSocketPath}` };
    const fleet = {
      machines: [{ nodeId: NODE_ID, credentialPath }],
      uplink: { bindHost: "127.0.0.1", port: uplinkPort },
      statePath: join(scratch, "state", "fleet-revocation.json"),
    };
    sidecar = await composeSidecar(configSchema.parse({ ...input, sidecar: { ...input.sidecar, fleet }, daemon: sidecarDaemon }), {
      onDiagnostic: (message: unknown) => sidecarDiagnostics.push(message instanceof Error ? message.message : String(message)),
    });
    const connectorArguments = [join(releaseRoot, "packages", "connector", "dist", "bin.js")];
    const connectorEnvironment = { ...serverEnvironment, PATH: process.env.PATH ?? "" };
    connector = startLogged(process.execPath, connectorArguments, connectorEnvironment, logs.connector);
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink !== undefined, "the sidecar composed a connector uplink");
    if (plan.expectation === "stop-then-start") {
      passed = await judgeStopThenStart(apiSocket, connector, join(scratch, "connector-state", "env-probe.json"), () => {
        connector = startLogged(process.execPath, connectorArguments, connectorEnvironment, logs.restarted);
        return connector;
      });
      return passed;
    }
    const routes = await pollUntil(() => uplink.launchRoutesFor(NODE_ID), 30_000);
    stamp(`launchRoutesFor(${NODE_ID}): ${JSON.stringify(routes)}`);
    const environment = await pollUntil(() => {
      const current = uplink.launchEnvironmentFor(NODE_ID);
      return current !== undefined && !(current.anthropicApiKey.status === "could-not-check" && current.anthropicApiKey.reason === "probe-pending")
        ? current
        : undefined;
    }, 45_000);
    stamp(`launchEnvironmentFor(${NODE_ID}): ${JSON.stringify(environment ?? uplink.launchEnvironmentFor(NODE_ID))}`);
    const probeLeftovers = await probeWorkspaceCount(apiSocket);
    stamp(`probe workspaces left open after the probe: ${String(probeLeftovers)}`);
    if (plan.expectation === "probe-only") {
      passed = environment?.anthropicApiKey.status === "present" && probeLeftovers === 0;
      return passed;
    }

    const consumer = await openConsumer(sidecar.address);
    await runClientHello(consumer.socket, {
      requestId: "cai-2048-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 10_000,
    });
    const requestId = `cai-2048-${plan.name}`;
    const herdrLog = join(sessionDirectory, "herdr-server.log");
    const baseline = await spawnBaseline(apiSocket, herdrLog, prepared.removeBeforeSpawn);
    consumer.socket.send(JSON.stringify({
      type: "agent.spawn",
      requestId,
      nodeId: NODE_ID,
      name: `cai2048-${plan.kind}-${randomBytes(3).toString("hex")}`,
      kind: plan.kind,
      workingDirectory: spawnRoot,
      parentAgentId: null,
    }));
    const reply = await pollUntil(() => consumer.received.find((message) =>
      (message.type === "agent.spawned" || message.type === "agent.spawn.pending" || message.type === "error")
      && "requestId" in message && message.requestId === requestId), 90_000);
    stamp(`spawn reply: ${JSON.stringify(reply)}`);
    if (plan.expectation === "refused-before-create" || plan.expectation === "closed-after-refusal") {
      passed = await judgeRefusal(apiSocket, herdrLog, reply, plan.expectation, baseline);
      consumer.socket.close();
      return passed;
    }
    if (reply?.type !== "agent.spawned" && reply?.type !== "agent.spawn.pending") {
      consumer.socket.close();
      return false;
    }
    const paneId = reply.paneId;
    const routeMarker = plan.kind === "claude" ? "--settings" : `model_provider='${prepared.route.modelProvider ?? ""}'`;
    const routedArgv = await pollUntil(async () => {
      const info = await herdrApi(apiSocket, "pane.process_info", { pane_id: paneId });
      return argvsOf(info.process_info).find((argv) => argv.includes(routeMarker));
    }, 30_000);
    stamp(`pane.process_info argv carrying the route: ${JSON.stringify(routedArgv ?? null)}`);
    if (plan.expectation === "provider-refused") {
      passed = await judgeProviderRefusal(apiSocket, paneId, prepared.route.modelProvider ?? "", routedArgv !== undefined);
    } else {
      passed = routedArgv !== undefined && await judgeAnswer(apiSocket, paneId, plan.expectation, listener.connections);
    }
    consumer.socket.close();
    return passed;
  } catch (error: unknown) {
    stamp(`run failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    if (connector !== undefined) {
      await stopChild(connector);
    }
    await sidecar?.close().catch(() => undefined);
    await stopChild(herdr);
    listener.server.close();
    writeFileSync(join(scratch, "sidecar-diagnostics.log"), sidecarDiagnostics.join("\n"));
    const connectorLog = existsSync(logs.connector) ? readFileSync(logs.connector, "utf8") : "<no connector log>";
    stamp(`connector log tail: ${connectorLog.split("\n").slice(-8).join(" | ")}`);
    if (existsSync(logs.restarted)) {
      stamp(`restarted connector log tail: ${readFileSync(logs.restarted, "utf8").split("\n").slice(-8).join(" | ")}`);
    }
    const liveStateAfter = statSync(LIVE_FLEET_STATE, { throwIfNoEntry: false })?.mtimeMs;
    stamp(`live fleet state untouched: ${String(liveStateAfter === liveStateBefore)}`);
    passed &&= liveStateAfter === liveStateBefore;
    stamp(`${passed ? "PASS" : "FAIL"} ${leg} / ${plan.name}`);
    if (plan.expectation === "probe-only") {
      stamp(`sentinel occurrences in every file under the scratch dir: ${String(countSentinel(scratch))}`);
    }
  }
}

function countSentinel(directory: string): number {
  let count = 0;
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    const stats = statSync(path, { throwIfNoEntry: false });
    if (stats === undefined) {
      continue;
    }
    if (stats.isDirectory()) {
      count += countSentinel(path);
    } else if (stats.isFile()) {
      count += readFileSync(path).toString("latin1").split(SENTINEL).length - 1;
    }
  }
  return count;
}

async function main(): Promise<void> {
  const leg = process.argv[2] as Leg | undefined;
  if (leg !== "operator-shell" && leg !== "shim-free") {
    throw new Error("usage: launch-route-smoke.mts <operator-shell|shim-free> [run-name ...]");
  }
  const selected = process.argv.slice(3);
  const plans = RUNS.filter((plan) => selected.length === 0 || selected.includes(plan.name));
  const outcomes: string[] = [];
  for (const plan of plans) {
    evidenceLines = [];
    const passed = await runOne(leg, plan);
    outcomes.push(`${passed ? "PASS" : "FAIL"} ${plan.name}`);
    writeFileSync(join(evidenceDirectory, `smoke-${leg}-${plan.name}.txt`), `${evidenceLines.join("\n")}\n`);
  }
  stamp(`summary for ${leg}: ${outcomes.join(", ")}`);
  process.exitCode = outcomes.every((outcome) => outcome.startsWith("PASS")) ? 0 : 1;
}

await main();
