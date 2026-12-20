#!/usr/bin/env node
/**
 * Reads a clipped tool call's full output end to end: a browser socket sends transcript.item.read
 * to a composed sidecar, which dispatches it over the uplink to a real connector process
 * (packages/connector/smoke/transcript-item-connector.mts) serving the real Claude reader over a
 * fixture Claude home and the real Codex reader over a fixture thread, beside a live herdr daemon
 * whose feed lists both sessions.
 *
 * Point it at a throwaway herdr session, never the operator's own daemon:
 *   CAIRN_SMOKE_HERDR_BIN                the herdr executable
 *   CAIRN_SMOKE_DAEMON_API_SOCKET        the session's herdr.sock
 *   CAIRN_SMOKE_DAEMON_CLIENT_SOCKET     the session's herdr-client.sock
 *   CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION  the daemon's private protocol (22 on herdr 0.9.1)
 *   CAIRN_SMOKE_DAEMON_SESSION           the throwaway session's name
 *   CAIRN_SMOKE_WORK_DIRECTORY           a scratch directory for the smoke's panes, homes and state
 * Exit 0 when both outputs reassemble to their sources from more than one chunk, every reply frame
 * the connector wrote is within the frame limit, only the last chunk says it is last, a stored path
 * linked to a subagent transcript is refused output-unavailable, and an unlisted session is refused
 * before the connector sees it; 1 otherwise.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  type ServerMessage,
  type TranscriptPageMessage,
} from "@cairn/contract";
import { configSchema, MAX_TRANSCRIPT_REPLY_FRAME_BYTES, type CairnConfigInput } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type ComposedSidecar } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const MACHINE_NODE_ID = "transcript-item-smoke-machine";
const WAIT_CEILING_MS = 60_000;
const CLAUDE_SESSION = "3f2b8c1a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const CODEX_THREAD = "019a0000-0000-7000-8000-00000000beef";
const UNLISTED_SESSION = "0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d";
const REPLY_FRAME_LINE = "reply frame ";
const MEASURED_CHARACTERS = 1_033_893;
const CONNECTOR_SCRIPT = fileURLToPath(new URL("../../connector/smoke/transcript-item-connector.mts", import.meta.url));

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

/** Exactly MEASURED_CHARACTERS code points of rows mixing multi-byte characters and JSON escapes. */
function outputOf(label: string): string {
  const characters: string[] = [];
  for (let row = 1; characters.length < MEASURED_CHARACTERS; row += 1) {
    characters.push(...`${label} ${String(row)} "é" \\ 😀 中文\t${"x".repeat(150)}\n`);
  }
  return characters.slice(0, MEASURED_CHARACTERS).join("");
}

type Fixtures = Readonly<{ claudeHome: string; codexFixturePath: string; claudeOutput: string; codexOutput: string }>;

/** A Claude session with a stored output over 1 MB and one linked to a subagent transcript, and a Codex thread. */
async function writeFixtures(directory: string): Promise<Fixtures> {
  const claudeHome = join(directory, "claude-home");
  const sessionDirectory = join(claudeHome, "projects", "smoke-project", CLAUDE_SESSION);
  const toolResults = join(sessionDirectory, "tool-results");
  await mkdir(toolResults, { recursive: true });
  await mkdir(join(sessionDirectory, "subagents"), { recursive: true });
  const claudeOutput = outputOf("claude");
  await writeFile(join(toolResults, "toolu_stored.txt"), claudeOutput);
  await writeFile(join(sessionDirectory, "subagents", "agent-a1.jsonl"), "{\"subagent\":\"transcript\"}\n");
  await symlink(join(sessionDirectory, "subagents", "agent-a1.jsonl"), join(toolResults, "toolu_escape.txt"));
  const time = "2026-09-30T02:55:09.428Z";
  const turn = (toolKey: string, command: string, parent: string | null): Record<string, unknown>[] => {
    const storedPath = join(toolResults, `${toolKey}.txt`);
    return [
      { type: "user", uuid: `${toolKey}-prompt`, parentUuid: parent, timestamp: time, message: { role: "user", content: `run ${command}` } },
      {
        type: "assistant",
        uuid: `${toolKey}-call`,
        parentUuid: `${toolKey}-prompt`,
        timestamp: time,
        message: { id: `msg-${toolKey}`, role: "assistant", content: [{ type: "tool_use", id: toolKey, name: "Bash", input: { command } }] },
      },
      {
        type: "user",
        uuid: `${toolKey}-result`,
        parentUuid: `${toolKey}-call`,
        timestamp: time,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolKey, content: `<persisted-output>\nOutput too large (1MB). Full output saved to: ${storedPath}\n` }] },
        toolUseResult: { persistedOutputPath: storedPath },
      },
    ];
  };
  const records = [...turn("toolu_stored", "print the rows", null), ...turn("toolu_escape", "print the link", "toolu_stored-result")];
  await writeFile(join(claudeHome, "projects", "smoke-project", `${CLAUDE_SESSION}.jsonl`), records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  const codexOutput = outputOf("codex");
  const codexFixturePath = join(directory, "codex-thread.json");
  await writeFile(codexFixturePath, JSON.stringify([
    { item: { type: "userMessage", id: "item-user", content: [{ type: "text", text: "print the rows" }] }, startedAtMs: 1_790_737_624_129, completedAtMs: 1_790_737_624_129 },
    {
      item: { type: "commandExecution", id: "call_rows", command: "seq", commandActions: [], status: "completed", aggregatedOutput: codexOutput, exitCode: 0 },
      startedAtMs: 1_790_737_624_229,
      completedAtMs: 1_790_737_644_229,
    },
  ]));
  return { claudeHome, codexFixturePath, claudeOutput, codexOutput };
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
      nodeId: "transcript-item-smoke-sidecar",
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

type ReplyFrame = Readonly<{ action: string; outcome: string; bytes: number }>;

function spawnConnector(configPath: string, fixtures: Fixtures, frames: ReplyFrame[]): ChildProcess {
  const child = spawn(process.execPath, [CONNECTOR_SCRIPT, configPath, fixtures.claudeHome, fixtures.codexFixturePath], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const forward = (label: string) => (chunk: Buffer | string): void => {
    for (const line of chunk.toString().split("\n").filter((text) => text.length > 0)) {
      if (line.startsWith(REPLY_FRAME_LINE)) {
        const [action = "", outcome = "", bytes = "NaN"] = line.slice(REPLY_FRAME_LINE.length).split(" ");
        frames.push({ action, outcome, bytes: Number(bytes) });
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

async function openBrowser(sidecar: ComposedSidecar): Promise<Browser> {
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
    requestId: "transcript-item-smoke-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 5_000,
  });
  const waitFor = async (predicate: (message: ServerMessage) => boolean, description: string): Promise<ServerMessage> => {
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

async function request(browser: Browser, message: Readonly<Record<string, unknown>> & { requestId: string }): Promise<ServerMessage> {
  browser.socket.send(JSON.stringify(message));
  return await browser.waitFor((reply) => "requestId" in reply && reply.requestId === message.requestId, `the reply to ${message.requestId}`);
}

type WholeOutput = Readonly<{ text: string; chunks: number; lastFlags: boolean[]; failure: string | undefined }>;

async function readWholeOutput(browser: Browser, vendor: "claude" | "codex", sessionId: string, itemId: string): Promise<WholeOutput> {
  const parts: string[] = [];
  const lastFlags: boolean[] = [];
  let offset = 0;
  for (let chunk = 0; chunk < 64; chunk += 1) {
    const reply = await request(browser, {
      type: "transcript.item.read",
      requestId: `${vendor}-chunk-${String(chunk)}`,
      nodeId: MACHINE_NODE_ID,
      sessionId,
      vendor,
      itemId,
      offset,
    });
    if (reply.type !== "transcript.item.chunk") {
      return { text: parts.join(""), chunks: parts.length, lastFlags, failure: JSON.stringify(reply) };
    }
    stamp(`${vendor} chunk ${String(chunk)}: offset ${String(offset)} to ${String(reply.nextOffset)} of ${String(reply.totalBytes)}, ${String(reply.text.length)} characters, last ${String(reply.last)}`);
    parts.push(reply.text);
    lastFlags.push(reply.last);
    offset = reply.nextOffset;
    if (reply.last) {
      return { text: parts.join(""), chunks: parts.length, lastFlags, failure: undefined };
    }
  }
  return { text: parts.join(""), chunks: parts.length, lastFlags, failure: "no last chunk within 64 chunks" };
}

async function clippedToolItem(browser: Browser, vendor: "claude" | "codex", sessionId: string): Promise<ReadonlyArray<TranscriptPageMessage["items"][number]>> {
  const page = await request(browser, {
    type: "transcript.read",
    requestId: `${vendor}-page`,
    nodeId: MACHINE_NODE_ID,
    sessionId,
    vendor,
    direction: "before",
    limit: 50,
  });
  if (page.type !== "transcript.page") {
    throw new Error(`the ${vendor} page read failed: ${JSON.stringify(page)}`);
  }
  stamp(`${vendor} page: ${JSON.stringify(page.items.map((item) => item.kind === "tool" ? { kind: item.kind, itemId: item.itemId, clip: item.clip } : { kind: item.kind, itemId: item.itemId }))}`);
  return page.items.filter((item) => item.kind === "tool");
}

async function waitForFrames(frames: readonly ReplyFrame[], count: number): Promise<void> {
  const deadline = Date.now() + WAIT_CEILING_MS;
  while (frames.filter((frame) => frame.action === "transcript.item.read").length < count && Date.now() < deadline) {
    await new Promise((resolveTick) => setImmediate(resolveTick));
  }
}

async function waitForHerdr(ready: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_CEILING_MS;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 200));
  }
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
  const temporaryDirectory = await mkdtemp(join(workDirectory, "run-"));
  const fixtures = await writeFixtures(temporaryDirectory);
  const created = JSON.parse(herdr("workspace", "create", "--cwd", workDirectory, "--label", "transcript-item-smoke", "--no-focus")) as {
    result: { root_pane: { pane_id: string }; workspace: { workspace_id: string } };
  };
  const claudePane = created.result.root_pane.pane_id;
  const split = JSON.parse(herdr("pane", "split", claudePane, "--direction", "right")) as { result: { pane: { pane_id: string } } };
  const codexPane = split.result.pane.pane_id;
  // herdr detects an agent by its foreground process name; a symlink keeps the system binary's signature.
  // A command typed before the pane's shell is ready is lost, and a session reported for a pane herdr
  // does not yet list as an agent is dropped, so each step waits for the one before it.
  for (const [pane, agent, sessionId] of [[claudePane, "claude", CLAUDE_SESSION], [codexPane, "codex", CODEX_THREAD]] as const) {
    const fakeAgent = join(temporaryDirectory, agent);
    await symlink("/bin/sleep", fakeAgent);
    await waitForHerdr(() => herdr("pane", "read", pane, "--lines", "5").trim().length > 0, `${pane}'s shell`);
    herdr("pane", "run", pane, `${fakeAgent} 100000`);
    await waitForHerdr(() => herdr("agent", "list").includes(`"pane_id":"${pane}"`), `herdr listing ${pane} as ${agent}`);
    herdr("pane", "report-agent-session", "--source", `herdr:${agent}`, "--agent", agent, "--agent-session-id", sessionId, pane);
  }

  const credential: MachineCredential = { nodeId: MACHINE_NODE_ID, secret: randomBytes(24).toString("hex") };
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const uplinkPort = await reserveUplinkPort(credential);
  // The sidecar's own feed points at a socket that does not exist, so both sessions are reachable only through the connector.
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
  const frames: ReplyFrame[] = [];
  const connector = spawnConnector(connectorConfigPath, fixtures, frames);
  const checks: Array<readonly [string, boolean]> = [];
  try {
    const browser = await openBrowser(sidecar);
    browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "transcript-item-smoke-feed" }));
    await browser.waitFor(
      (message) => message.type === "agent.feed.status"
        && message.nodeId === MACHINE_NODE_ID
        && (message.actionCapabilities ?? []).includes("transcript.item.read"),
      "the connector's leg advertising transcript.item.read",
    );
    for (const sessionId of [CLAUDE_SESSION, CODEX_THREAD]) {
      await browser.waitFor((message) => message.type === "agent.state" && message.sessionId === sessionId, `the feed listing ${sessionId}`);
    }
    stamp(`connector leg admitted with transcript.item.read; feed lists ${CLAUDE_SESSION} and ${CODEX_THREAD}`);
    stamp(`herdr lists: ${herdr("agent", "list").trim()}`);

    // A page read before the newest item lists newest first, so each call is found by its command.
    const claudeTools = await clippedToolItem(browser, "claude", CLAUDE_SESSION);
    const claudeStored = claudeTools.find((item) => item.kind === "tool" && item.inputSummary === "print the rows");
    const claudeEscape = claudeTools.find((item) => item.kind === "tool" && item.inputSummary === "print the link");
    const claudeBytes = Buffer.byteLength(fixtures.claudeOutput, "utf8");
    checks.push(["the Claude page shows the stored output clipped with its whole size", claudeStored?.kind === "tool" && claudeStored.clip.clipped && claudeStored.clip.totalBytes === claudeBytes]);
    const claudeWhole = await readWholeOutput(browser, "claude", CLAUDE_SESSION, claudeStored?.itemId ?? "");
    checks.push([`the Claude stored output (${String(claudeBytes)} bytes, ${String(MEASURED_CHARACTERS)} characters) reassembles from ${String(claudeWhole.chunks)} chunks`, claudeWhole.failure === undefined && claudeWhole.chunks > 1 && claudeWhole.text === fixtures.claudeOutput]);
    checks.push(["only the Claude read's last chunk says it is last", claudeWhole.lastFlags.every((last, index) => last === (index === claudeWhole.lastFlags.length - 1))]);

    const escape = await request(browser, { type: "transcript.item.read", requestId: "claude-escape", nodeId: MACHINE_NODE_ID, sessionId: CLAUDE_SESSION, vendor: "claude", itemId: claudeEscape?.itemId ?? "", offset: 0 });
    stamp(`claude-escape answered ${JSON.stringify(escape)}`);
    checks.push(["a stored path linked to a subagent transcript is refused output-unavailable", escape.type === "error" && escape.code === "transcript-refused" && escape.transcriptRefusal === "output-unavailable"]);

    const [codexTool] = await clippedToolItem(browser, "codex", CODEX_THREAD);
    const codexBytes = Buffer.byteLength(fixtures.codexOutput, "utf8");
    checks.push(["the Codex page shows the command output clipped with its whole size", codexTool?.kind === "tool" && codexTool.clip.clipped && codexTool.clip.totalBytes === codexBytes]);
    const codexWhole = await readWholeOutput(browser, "codex", CODEX_THREAD, codexTool?.itemId ?? "");
    checks.push([`the Codex output (${String(codexBytes)} bytes, ${String(MEASURED_CHARACTERS)} characters) reassembles from ${String(codexWhole.chunks)} chunks`, codexWhole.failure === undefined && codexWhole.chunks > 1 && codexWhole.text === fixtures.codexOutput]);
    checks.push(["only the Codex read's last chunk says it is last", codexWhole.lastFlags.every((last, index) => last === (index === codexWhole.lastFlags.length - 1))]);

    const itemFramesBefore = claudeWhole.chunks + codexWhole.chunks + 1;
    await waitForFrames(frames, itemFramesBefore);
    const unlisted = await request(browser, { type: "transcript.item.read", requestId: "unlisted", nodeId: MACHINE_NODE_ID, sessionId: UNLISTED_SESSION, vendor: "claude", itemId: "tool-unlisted", offset: 0 });
    stamp(`unlisted answered ${JSON.stringify(unlisted)}`);
    const itemFrames = frames.filter((frame) => frame.action === "transcript.item.read");
    checks.push(["an unlisted session is refused not-found and the connector never sees it", unlisted.type === "error" && unlisted.code === "not-found" && itemFrames.length === itemFramesBefore]);
    const largest = Math.max(...frames.map((frame) => frame.bytes));
    stamp(`connector transcript reply frames: ${JSON.stringify(frames)}`);
    checks.push([
      `every transcript reply frame the connector wrote is within ${String(MAX_TRANSCRIPT_REPLY_FRAME_BYTES)} bytes (largest ${String(largest)}, ${String(itemFrames.filter((frame) => frame.outcome === "ok").length)} item chunks)`,
      frames.length > 0 && frames.every((frame) => Number.isInteger(frame.bytes) && frame.bytes <= MAX_TRANSCRIPT_REPLY_FRAME_BYTES)
        && itemFrames.filter((frame) => frame.outcome === "ok").length === claudeWhole.chunks + codexWhole.chunks,
    ]);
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
  for (const [name, passed] of checks) {
    stamp(`${passed ? "PASS" : "FAIL"} ${name}`);
  }
  return checks.length === 9 && checks.every(([, passed]) => passed) ? 0 : 1;
}

process.exitCode = await main();
