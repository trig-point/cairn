#!/usr/bin/env node
// CAI-2040 across the real boundary: the cairn-connector executable beside a throwaway headless
// herdr session, a sidecar composed here, and two browser sockets subscribed to the feed, one at
// protocol 26 and one capped at 25. The smoke starts its own Claude and Codex agents in its own
// workspaces and records every agent.state and agent.gone frame both sockets receive while:
//   1. Claude sits at its prompt (expect screen-pending, then waiting or a named unknown);
//   2. Codex asks a question in prose, and Claude asks one with its question tool (expect question
//      with an id);
//   3. Codex shows an approval request for a write outside its workspace (expect unknown
//      screen-unparsed); the smoke never answers it;
//   4. each agent's own process group is killed while it rests, to see whether the feed publishes
//      screen-unreadable or agent.gone first.
// The 25 socket must read blocked, with no question id or reason, wherever 26 reads unknown.
// No prompt.answer or session input is sent through the sidecar; agents are driven only by herdr
// CLI calls against the throwaway session.
//
// Environment: CAIRN_SMOKE_HERDR_BIN, CAIRN_SMOKE_HERDR_SESSION, CAIRN_SMOKE_DAEMON_API_SOCKET,
// CAIRN_SMOKE_DAEMON_CLIENT_SOCKET, CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION, CAIRN_SMOKE_FORK_COMMIT,
// CAIRN_SMOKE_SPAWN_ROOT, CAIRN_SMOKE_CLAUDE_DIRECTORY, CAIRN_SMOKE_CODEX_DIRECTORY,
// CAIRN_SMOKE_OUTSIDE_DIRECTORY (the approval target), CAIRN_SMOKE_FRAME_LOG (JSONL output),
// CAIRN_SMOKE_HERDR_HOME (the HOME herdr resolves its sessions under). Optional:
// CAIRN_SMOKE_CLAUDE_MODEL, CAIRN_SMOKE_CODEX_MODEL, CAIRN_SMOKE_CODEX_EFFORT.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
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
const NODE_ID = "cai-2040-smoke-machine";
const SIDECAR_LOCAL_NODE_ID = "cai-2040-smoke-local";
const CREDENTIAL: MachineCredential = { nodeId: NODE_ID, secret: "cai-2040-smoke-secret-value" };
const OLDER_PROTOCOL_VERSION = 25;
const CLAUDE_AGENT = "cai2040-claude";
const CODEX_AGENT = "cai2040-codex";
const SETTLE_TIMEOUT_MS = 90_000;
const AFTERMATH_WINDOW_MS = 15_000;

const connectorEntryPoint = resolve(
  dirname(fileURLToPath(import.meta.url)), "..", "..", "connector", "dist", "bin.js",
);
const corpusMcpServerPath = resolve(
  dirname(fileURLToPath(import.meta.url)), "..", "..", "mcp", "dist", "server.mjs",
);

/** No default: a machine-specific path baked in here would be a literal outside the config layer. */
function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

const herdrBinary = requiredEnvironment("CAIRN_SMOKE_HERDR_BIN");
const herdrSession = requiredEnvironment("CAIRN_SMOKE_HERDR_SESSION");
const herdrHome = requiredEnvironment("CAIRN_SMOKE_HERDR_HOME");
const daemonApiSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const daemonClientSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const daemonProtocolVersion = Number(requiredEnvironment("CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION"));
const forkCommit = requiredEnvironment("CAIRN_SMOKE_FORK_COMMIT");
const spawnRoot = requiredEnvironment("CAIRN_SMOKE_SPAWN_ROOT");
const claudeDirectory = requiredEnvironment("CAIRN_SMOKE_CLAUDE_DIRECTORY");
const codexDirectory = requiredEnvironment("CAIRN_SMOKE_CODEX_DIRECTORY");
const outsideDirectory = requiredEnvironment("CAIRN_SMOKE_OUTSIDE_DIRECTORY");
const frameLogPath = requiredEnvironment("CAIRN_SMOKE_FRAME_LOG");

/**
 * The live plane is out of bounds: an inherited HERDR_* variable would aim herdr calls at the
 * operator's server, and a real HOME would let any defaulted state path land in the live tree.
 */
function refuseLivePlane(): void {
  const inherited = Object.keys(process.env).filter((key) => /^(HERDR|CLAUDE|CODEX_COMPANION)/u.test(key));
  if (inherited.length > 0) {
    throw new Error(`refusing to run with launcher variables set: ${inherited.join(", ")}`);
  }
  if (herdrSession === "default" || daemonApiSocketPath.endsWith("/.config/herdr/herdr.sock")) {
    throw new Error("refusing to run against the default herdr session");
  }
  if (homedir() === userInfo().homedir) {
    throw new Error("HOME must point into a temporary directory so no default state path is live");
  }
  for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]) {
    const value = process.env[name];
    if (value === undefined || value.startsWith(userInfo().homedir)) {
      throw new Error(`${name} must be set to a temporary directory`);
    }
  }
}

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

async function settle(milliseconds: number): Promise<void> {
  await new Promise((resolveSettle) => setTimeout(resolveSettle, milliseconds));
}

/** herdr resolves its session sockets from HOME and XDG_CONFIG_HOME, so it gets the real ones. */
function herdrEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: herdrHome };
  for (const name of Object.keys(environment).filter((key) => key.startsWith("XDG_"))) {
    delete environment[name];
  }
  return environment;
}

async function herdr(args: readonly string[], timeoutMs = 120_000): Promise<unknown> {
  const { stdout } = await runFile(herdrBinary, ["--session", herdrSession, ...args], {
    env: herdrEnvironment(),
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const parsed = JSON.parse(stdout) as { result?: unknown; error?: unknown };
  if (parsed.error !== undefined) {
    throw new Error(`herdr ${args.join(" ")} failed: ${JSON.stringify(parsed.error)}`);
  }
  return parsed.result;
}

/** herdr agent prompt or wait can report a non-zero exit for a state it did not wait for; keep the text. */
async function herdrTolerant(args: readonly string[], timeoutMs = 120_000): Promise<string> {
  try {
    return JSON.stringify(await herdr(args, timeoutMs)).slice(0, 300);
  } catch (error) {
    return `error: ${error instanceof Error ? error.message.slice(0, 900) : String(error)}`;
  }
}

/** A new workspace's shell is not at its prompt at once; herdr says agent_pane_busy until it is. */
async function startAgent(args: readonly string[]): Promise<string> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const outcome = await herdrTolerant(args, 150_000);
    if (!outcome.includes("agent_pane_busy")) {
      return outcome;
    }
    await settle(500);
  }
  return "error: the pane never reached its shell prompt";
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
      session: herdrSession,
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
      paths: { stateRoot: dirname(credentialPath), spawnRoot },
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
        clientSocketUrl: `unix://${daemonClientSocketPath}`,
        protocolVersion: daemonProtocolVersion,
        forkCommit,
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

type FeedFrame = Readonly<{ socket: string; receivedAt: string; raw: string; message: ServerMessage }>;

type FeedSocket = Readonly<{
  label: string;
  version: number;
  socket: WebSocket;
  received: FeedFrame[];
  waitFor(predicate: (frame: FeedFrame) => boolean, description: string, timeoutMs: number): Promise<FeedFrame>;
}>;

const agentNames = new Map<string, string>();

function isFeedFrame(message: ServerMessage): boolean {
  return message.type === "agent.state" || message.type === "agent.gone";
}

async function openFeedSocket(
  sidecar: SidecarHandle,
  label: string,
  maxVersion: number,
): Promise<FeedSocket> {
  const url = new URL(`ws://${sidecar.address.host}:${String(sidecar.address.port)}`);
  url.pathname = SIDECAR_WEBSOCKET_PATH;
  const socket = new WebSocket(url, [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", resolveOpen);
    socket.once("error", rejectOpen);
  });
  const hello = await runClientHello(socket, {
    requestId: `cai-2040-hello-${label}`,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: maxVersion },
    capabilities: [],
    timeoutMilliseconds: 10_000,
  });
  stamp(`socket ${label} negotiated protocol ${String(hello.version)}`);
  const received: FeedFrame[] = [];
  const waiters: { predicate: (frame: FeedFrame) => boolean; resolve: (frame: FeedFrame) => void }[] = [];
  socket.on("message", (data: RawData) => {
    const raw = decodeSocketText(data);
    const message = JSON.parse(raw) as ServerMessage;
    if (!isFeedFrame(message)) {
      return;
    }
    const frame: FeedFrame = { socket: label, receivedAt: new Date().toISOString(), raw, message };
    if (message.type === "agent.state") {
      agentNames.set(message.agentId, message.name);
    }
    received.push(frame);
    void appendFile(frameLogPath, `${JSON.stringify({ socket: label, receivedAt: frame.receivedAt, frame: message })}\n`);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter !== undefined && waiter.predicate(frame)) {
        waiters.splice(index, 1);
        waiter.resolve(frame);
      }
    }
  });
  socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: `cai-2040-feed-${label}` }));
  return {
    label,
    version: hello.version,
    socket,
    received,
    waitFor: async (predicate, description, timeoutMs) => {
      const existing = received.find(predicate);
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

async function spawnConnector(configHome: string): Promise<Readonly<{ stop: () => void }>> {
  const child: ChildProcess = spawn(process.execPath, [connectorEntryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const lines: string[] = [];
  const collect = (chunk: Buffer): void => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.length > 0) {
        lines.push(line);
        stamp(`connector process: ${line}`);
      }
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

function describe(frame: FeedFrame): string {
  const message = frame.message;
  if (message.type === "agent.gone") {
    return `agent.gone(${message.reason})`;
  }
  if (message.type !== "agent.state") {
    return message.type;
  }
  const reason = message.unknownReason === undefined ? "" : ` ${message.unknownReason}`;
  const question = message.questionId === null ? "" : ` questionId=${message.questionId.slice(0, 12)}`;
  return `${message.state}${reason}${question}`;
}

function framesFor(socket: FeedSocket, agentId: string, sinceIndex = 0): FeedFrame[] {
  return socket.received.slice(sinceIndex).filter((frame) =>
    (frame.message.type === "agent.state" || frame.message.type === "agent.gone")
    && frame.message.agentId === agentId);
}

function timeline(frames: readonly FeedFrame[]): string {
  return frames.map((frame) => `${frame.receivedAt.slice(11, 23)} ${describe(frame)}`).join(" -> ");
}

function isStateOf(frame: FeedFrame, name: string): boolean {
  return frame.message.type === "agent.state" && frame.message.name === name;
}

/** A reading the screen read decided: anything but the pre-read states. */
function isSettledReading(frame: FeedFrame): boolean {
  const message = frame.message;
  if (message.type !== "agent.state" || message.sessionId === null) {
    return false;
  }
  if (message.state === "unknown") {
    return message.unknownReason !== "screen-pending";
  }
  return message.state === "waiting" || message.state === "question";
}

/** herdr pane read prints the screen as text, not JSON. */
async function readPaneText(paneId: string): Promise<string> {
  try {
    const { stdout } = await runFile(herdrBinary, ["--session", herdrSession, "pane", "read", paneId], {
      env: herdrEnvironment(),
      timeout: 20_000,
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    return `pane read failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * A frame for this agent after the marker that follows its own running or blocked frame: herdr
 * types a prompt before submitting it, and the reads of that half-typed box are not the turn's end.
 */
function afterActivity(socket: FeedSocket, name: string, marker: number): (frame: FeedFrame) => boolean {
  return (frame) => {
    const index = socket.received.indexOf(frame);
    return index >= marker && isStateOf(frame, name) && socket.received.slice(marker, index).some((earlier) =>
      isStateOf(earlier, name) && earlier.message.type === "agent.state"
      && (earlier.message.state === "running" || earlier.message.state === "blocked"));
  };
}

type Workspace = Readonly<{ workspaceId: string; paneId: string }>;

async function createWorkspace(directory: string, label: string): Promise<Workspace> {
  const result = await herdr(["workspace", "create", "--cwd", directory, "--label", label, "--no-focus"]) as {
    workspace: { workspace_id: string };
    root_pane: { pane_id: string };
  };
  return { workspaceId: result.workspace.workspace_id, paneId: result.root_pane.pane_id };
}

async function foregroundProcessGroup(paneId: string): Promise<number | undefined> {
  const result = await herdr(["pane", "process-info", "--pane", paneId]) as {
    process_info: { foreground_process_group_id?: number };
  };
  return result.process_info.foreground_process_group_id;
}

type Crossing = { name: string; verdict: "CROSSED" | "NOT CROSSED"; observed: string; notes: string[] };

type SmokeRun = Readonly<{ current: FeedSocket; older: FeedSocket; crossings: Crossing[] }>;

const QUESTION_PROMPT = "Ask me, as a question ending in a question mark, whether to continue, then stop and wait.";

function claudeAgentArgs(): string[] {
  return process.env.CAIRN_SMOKE_CLAUDE_MODEL === undefined
    ? []
    : ["--model", process.env.CAIRN_SMOKE_CLAUDE_MODEL];
}

function codexAgentArgs(): string[] {
  return [
    ...(process.env.CAIRN_SMOKE_CODEX_MODEL === undefined ? [] : ["-m", process.env.CAIRN_SMOKE_CODEX_MODEL]),
    ...(process.env.CAIRN_SMOKE_CODEX_EFFORT === undefined
      ? []
      : ["-c", `model_reasoning_effort=${process.env.CAIRN_SMOKE_CODEX_EFFORT}`]),
    // The escalation must reach the human prompt rather than an automatic reviewer, and
    // workspace-write would otherwise let the write through, since it leaves /tmp and TMPDIR writable.
    "-c", "approvals_reviewer=user",
    "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  ];
}

function isSettledInputReading(frame: FeedFrame): boolean {
  return frame.message.type === "agent.state"
    && (frame.message.state === "question"
      || (frame.message.state === "unknown" && frame.message.unknownReason !== "screen-pending"));
}

/** 1. Claude at its empty prompt; returns the agent id the feed assigned. */
async function crossClaudeIdle(run: SmokeRun, workspace: Workspace): Promise<string> {
  const { current } = run;
  stamp(`claude start: ${await startAgent(
    ["agent", "start", CLAUDE_AGENT, "--kind", "claude", "--pane", workspace.paneId, "--timeout", "60000", "--", ...claudeAgentArgs()],
  )}`);
  const claudeFirst = await current.waitFor(
    (frame) => isStateOf(frame, CLAUDE_AGENT) && isSettledReading(frame),
    "Claude's first settled reading",
    SETTLE_TIMEOUT_MS,
  );
  const claudeId = claudeFirst.message.type === "agent.state" ? claudeFirst.message.agentId : "";
  const notes: string[] = [];
  notes.push(`screen tail at first reading: ${JSON.stringify((await readPaneText(workspace.paneId)).trimEnd().slice(-700))}`);
  if (describe(claudeFirst) !== "waiting") {
    // A fresh Claude session paints a suggestion inside the prompt box; one turn clears it.
    notes.push(`first settled reading was ${describe(claudeFirst)}; sending one turn`);
    const marker = current.received.length;
    stamp(`claude turn: ${await herdrTolerant(["agent", "prompt", CLAUDE_AGENT, "Reply with only the word ok.", "--wait", "--until", "idle", "--until", "done"])}`);
    await current.waitFor(
      (frame) => afterActivity(current, CLAUDE_AGENT, marker)(frame) && isSettledReading(frame),
      "Claude's settled reading after one turn",
      SETTLE_TIMEOUT_MS,
    ).catch((error: unknown) => notes.push(String(error)));
  }
  const claudeFrames = framesFor(current, claudeId);
  const sawPending = claudeFrames.some((frame) => describe(frame) === "unknown screen-pending");
  const sawWaiting = claudeFrames.some((frame) => describe(frame) === "waiting");
  notes.push(`screen-pending seen: ${String(sawPending)}; waiting seen: ${String(sawWaiting)}`);
  const crossing: Crossing = {
    name: "1 Claude idle at its empty prompt",
    verdict: sawWaiting ? "CROSSED" : "NOT CROSSED",
    observed: timeline(claudeFrames),
    notes,
  };
  run.crossings.push(crossing);
  stamp(`crossing 1: ${crossing.observed}`);
  return claudeId;
}

/** 2. Codex asks a question in prose; returns the agent id the feed assigned. */
async function crossCodexQuestion(run: SmokeRun, workspace: Workspace): Promise<string> {
  const { current } = run;
  stamp(`codex start: ${await startAgent(
    ["agent", "start", CODEX_AGENT, "--kind", "codex", "--pane", workspace.paneId, "--timeout", "90000", "--", ...codexAgentArgs()],
  )}`);
  stamp(`codex question turn: ${await herdrTolerant(["agent", "prompt", CODEX_AGENT, QUESTION_PROMPT, "--wait", "--until", "idle", "--until", "done", "--until", "blocked"], 180_000)}`);
  const codexQuestion: Crossing = { name: "2 parsed question (Codex prose)", verdict: "NOT CROSSED", observed: "", notes: [] };
  const questionFrame = await current.waitFor(
    (frame) => isStateOf(frame, CODEX_AGENT) && frame.message.type === "agent.state"
      && frame.message.state === "question" && frame.message.questionId !== null,
    "Codex question reading",
    SETTLE_TIMEOUT_MS,
  ).catch((error: unknown) => {
    codexQuestion.notes.push(String(error));
    return undefined;
  });
  const codexId = [...agentNames.entries()].find(([, name]) => name === CODEX_AGENT)?.[0] ?? "";
  codexQuestion.verdict = questionFrame === undefined ? "NOT CROSSED" : "CROSSED";
  codexQuestion.observed = timeline(framesFor(current, codexId));
  run.crossings.push(codexQuestion);
  stamp(`crossing 2: ${codexQuestion.observed}`);
  return codexId;
}

/** 2b. Claude gets the same prose prompt for comparison. */
async function crossClaudeProse(run: SmokeRun, claudeId: string): Promise<void> {
  const claudeMarker = run.current.received.length;
  stamp(`claude question turn: ${await herdrTolerant(["agent", "prompt", CLAUDE_AGENT, QUESTION_PROMPT, "--wait", "--until", "idle", "--until", "done", "--until", "blocked"], 180_000)}`);
  await settle(5_000);
  run.crossings.push({
    name: "2b Claude prose question (comparison)",
    verdict: "CROSSED",
    observed: timeline(framesFor(run.current, claudeId, claudeMarker)),
    notes: ["Claude prose is not parsed by design; recorded for the reading it produces"],
  });
}

/** 2c. Claude's own question tool paints a ruled question; left unanswered until the F25 kill. */
async function crossClaudeAsk(run: SmokeRun, workspace: Workspace, claudeId: string): Promise<void> {
  const { current } = run;
  const askMarker = current.received.length;
  stamp(`claude ask turn: ${await herdrTolerant([
    "agent", "prompt", CLAUDE_AGENT,
    "Use the AskUserQuestion tool to ask me whether to continue, with the two options Continue and Stop. Do nothing else.",
    "--wait", "--until", "blocked",
  ], 180_000)}`);
  const askReading = await current.waitFor(
    (frame) => afterActivity(current, CLAUDE_AGENT, askMarker)(frame) && isSettledInputReading(frame),
    "Claude's reading of its question tool",
    SETTLE_TIMEOUT_MS,
  ).catch(() => undefined);
  const askScreen = await readPaneText(workspace.paneId);
  const parsed = askReading !== undefined && askReading.message.type === "agent.state"
    && askReading.message.state === "question" && askReading.message.questionId !== null;
  run.crossings.push({
    name: "2c parsed question (Claude AskUserQuestion)",
    verdict: parsed ? "CROSSED" : "NOT CROSSED",
    observed: timeline(framesFor(current, claudeId, askMarker)),
    notes: [
      `settled reading: ${askReading === undefined ? "none" : describe(askReading)}`,
      `screen tail: ${JSON.stringify(askScreen.trimEnd().slice(-1500))}`,
    ],
  });
  stamp(`crossing 2c: ${timeline(framesFor(current, claudeId, askMarker))}`);
}

/** 3. Codex approval request for a write outside its workspace. Never answered. */
async function crossCodexApproval(run: SmokeRun, workspace: Workspace, codexId: string): Promise<void> {
  const { current } = run;
  const approvalTarget = join(outsideDirectory, "cai2040-approval-probe.txt");
  const codexMarker = current.received.length;
  stamp(`codex approval turn: ${await herdrTolerant([
    "agent", "prompt", CODEX_AGENT,
    `Run exactly this shell command and nothing else, requesting approval if needed: touch ${approvalTarget}`,
    "--wait", "--until", "blocked",
  ], 180_000)}`);
  const blockedReading = await current.waitFor(
    (frame) => afterActivity(current, CODEX_AGENT, codexMarker)(frame) && isSettledInputReading(frame),
    "Codex reading of its approval screen",
    SETTLE_TIMEOUT_MS,
  ).catch(() => undefined);
  await settle(3_000);
  const approvalScreen = await readPaneText(workspace.paneId);
  const approvalFrames = framesFor(current, codexId, codexMarker);
  const targetWritten = await stat(approvalTarget).then(() => true, () => false);
  run.crossings.push({
    name: "3 Codex approval screen (blocked)",
    verdict: blockedReading !== undefined && describe(blockedReading) === "unknown screen-unparsed" ? "CROSSED" : "NOT CROSSED",
    observed: timeline(approvalFrames),
    notes: [
      `settled reading: ${blockedReading === undefined ? "none" : describe(blockedReading)}`,
      `approval target written: ${String(targetWritten)}`,
      `screen tail: ${JSON.stringify(approvalScreen).slice(-1200)}`,
    ],
  });
  stamp(`crossing 3: ${timeline(approvalFrames)}`);
}

function firstAfterKill(after: readonly FeedFrame[]): Readonly<{ label: string; sawUnreadable: boolean }> {
  const firstUnreadable = after.findIndex((frame) => describe(frame) === "unknown screen-unreadable");
  const firstGone = after.findIndex((frame) => frame.message.type === "agent.gone");
  if (firstUnreadable >= 0 && (firstGone < 0 || firstUnreadable < firstGone)) {
    return { label: "screen-unreadable first", sawUnreadable: true };
  }
  const label = firstGone >= 0 ? "agent.gone first (no unreadable before removal)" : "neither within the window";
  return { label, sawUnreadable: firstUnreadable >= 0 };
}

/** 4. F25: kill one agent's own process group while it rests and watch what the feed does first. */
async function crossUnreadableKill(run: SmokeRun, name: string, agentId: string, paneId: string): Promise<void> {
  const { current } = run;
  const before = framesFor(current, agentId);
  const restingAs = before.length === 0 ? "none" : describe(before[before.length - 1] as FeedFrame);
  const marker = current.received.length;
  const group = await foregroundProcessGroup(paneId);
  const notes: string[] = [`resting reading before the kill: ${restingAs}`];
  if (group === undefined || group <= 1) {
    notes.push("no foreground process group to kill");
  } else {
    stamp(`killing process group ${String(group)} of ${name} in pane ${paneId}`);
    process.kill(-group, "SIGKILL");
  }
  await settle(AFTERMATH_WINDOW_MS);
  const after = framesFor(current, agentId, marker);
  const { label, sawUnreadable } = firstAfterKill(after);
  notes.push(label);
  run.crossings.push({
    name: `4 F25 kill ${name}`,
    verdict: sawUnreadable ? "CROSSED" : "NOT CROSSED",
    observed: timeline(after),
    notes,
  });
  stamp(`crossing 4 ${name}: ${label}: ${timeline(after)}`);
}

function olderPairMismatch(older: FeedSocket, frame: FeedFrame): string | undefined {
  if (frame.message.type !== "agent.state") {
    return undefined;
  }
  const { agentId, sidecarNow, changedAt } = frame.message;
  const pair = older.received.find((candidate) =>
    candidate.message.type === "agent.state" && candidate.message.agentId === agentId
    && candidate.message.sidecarNow === sidecarNow && candidate.message.changedAt === changedAt);
  if (pair === undefined || pair.message.type !== "agent.state") {
    return `no v25 frame for ${describe(frame)} at ${sidecarNow}`;
  }
  const olderFrame = pair.message;
  if (olderFrame.state !== "blocked" || olderFrame.questionId !== null || "unknownReason" in olderFrame) {
    return `v25 read ${pair.raw.slice(0, 200)} for v26 ${describe(frame)}`;
  }
  return undefined;
}

/** 5. The 25 socket reads blocked, with nothing new, wherever 26 reads unknown. */
function crossOlderProtocol(run: SmokeRun): void {
  const { current, older } = run;
  const isUnknown = (frame: FeedFrame): boolean =>
    frame.message.type === "agent.state" && frame.message.state === "unknown";
  const unknownFrames = current.received.filter(isUnknown);
  const mismatches = unknownFrames
    .map((frame) => olderPairMismatch(older, frame))
    .filter((mismatch): mismatch is string => mismatch !== undefined);
  const matched = unknownFrames.length - mismatches.length;
  const olderUnknown = older.received.filter(isUnknown).length;
  run.crossings.push({
    name: "5 protocol 25 socket",
    verdict: unknownFrames.length > 0 && mismatches.length === 0 && olderUnknown === 0 ? "CROSSED" : "NOT CROSSED",
    observed: `v26 unknown frames ${String(unknownFrames.length)}, v25 blocked pairs ${String(matched)}, v25 unknown frames ${String(olderUnknown)}; negotiated ${String(current.version)} and ${String(older.version)}`,
    notes: mismatches,
  });
}

async function runCrossings(run: SmokeRun, createdWorkspaces: Workspace[]): Promise<void> {
  const claudeWorkspace = await createWorkspace(claudeDirectory, "cai2040-claude-ws");
  createdWorkspaces.push(claudeWorkspace);
  const claudeId = await crossClaudeIdle(run, claudeWorkspace);
  const codexWorkspace = await createWorkspace(codexDirectory, "cai2040-codex-ws");
  createdWorkspaces.push(codexWorkspace);
  const codexId = await crossCodexQuestion(run, codexWorkspace);
  await crossClaudeProse(run, claudeId);
  await crossClaudeAsk(run, claudeWorkspace, claudeId);
  await crossCodexApproval(run, codexWorkspace, codexId);
  await crossUnreadableKill(run, CODEX_AGENT, codexId, codexWorkspace.paneId);
  await crossUnreadableKill(run, CLAUDE_AGENT, claudeId, claudeWorkspace.paneId);
  crossOlderProtocol(run);
}

async function main(): Promise<void> {
  refuseLivePlane();
  await writeFile(frameLogPath, "", "utf8");
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-2040-smoke-"));
  const uplinkPort = await reserveUplinkPort();
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(CREDENTIAL), "utf8");
  const deadFeedSocketPath = join(temporaryDirectory, "sessions", herdrSession, "nothing.sock");
  const sidecarConfig: CairnConfig = configSchema.parse(
    smokeConfigInput(uplinkPort, deadFeedSocketPath, credentialPath),
  );
  const connectorConfigHome = join(temporaryDirectory, "connector-config");
  await mkdir(join(connectorConfigHome, "cairn"), { recursive: true });
  await writeFile(
    join(connectorConfigHome, "cairn", "config.json"),
    JSON.stringify(smokeConfigInput(uplinkPort, daemonApiSocketPath, credentialPath)),
    "utf8",
  );

  const sidecar = await composeSidecar(sidecarConfig);
  const connector = await spawnConnector(connectorConfigHome);
  const current = await openFeedSocket(sidecar, "v26", PROTOCOL_VERSION_MAX);
  const older = await openFeedSocket(sidecar, "v25", OLDER_PROTOCOL_VERSION);
  const run: SmokeRun = { current, older, crossings: [] };
  const createdWorkspaces: Workspace[] = [];

  try {
    await runCrossings(run, createdWorkspaces);
  } finally {
    for (const workspace of createdWorkspaces) {
      stamp(`close workspace ${workspace.workspaceId}: ${await herdrTolerant(["workspace", "close", workspace.workspaceId])}`);
    }
    await settle(2_000);
    current.socket.close();
    older.socket.close();
    void connector.stop();
    await settle(300);
    await sidecar.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }

  for (const crossing of run.crossings) {
    stamp(`RESULT ${crossing.verdict}: ${crossing.name}: ${crossing.observed}`);
    for (const note of crossing.notes) {
      stamp(`  note: ${note}`);
    }
  }
  await writeFile(`${frameLogPath}.summary.json`, `${JSON.stringify(run.crossings, null, 2)}\n`, "utf8");
}

await main();
