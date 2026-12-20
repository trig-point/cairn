#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema } from "@cairn/contract/config";
import WebSocket, { type RawData } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { HerdrDaemonClient } from "../src/daemon/index.ts";

const LOCAL_NODE_ID = "local-smoke";
const ALLOWED_ORIGIN = "http://127.0.0.1:4173";
const AGENT_NAME = "smoke-1553";
const RECOGNIZED_SHELLS = new Set(["zsh", "bash", "fish", "sh"]);

function stamp(): string {
  return execFileSync("date", ["-u"], { encoding: "utf8", windowsHide: true }).trim();
}

function report(label: string, payload: unknown): void {
  console.log(`${stamp()} ${label} ${typeof payload === "string" ? payload : JSON.stringify(payload)}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The daemon answers one request per connection and then closes, so each call opens
// its own socket rather than multiplexing over a retained one.
class DaemonProbe {
  private readonly socketPath: string;
  private nextRequestNumber = 1;

  public constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  public async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestId = `probe-${String(this.nextRequestNumber)}`;
    this.nextRequestNumber += 1;
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = createConnection({ path: this.socketPath });
      socket.setEncoding("utf8");
      let buffer = "";
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`${method} timed out`));
        }
      }, 15_000);
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex < 0 || settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        const parsed: unknown = JSON.parse(buffer.slice(0, newlineIndex));
        socket.end();
        if (!isRecord(parsed)) {
          reject(new Error(`${method} returned a non-object reply`));
          return;
        }
        resolve(parsed);
      });
      socket.once("error", (error: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(error);
        }
      });
      socket.once("connect", () => {
        socket.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
      });
    });
    report(`DAEMON ${method}`, reply);
    return reply;
  }
}

function requireResult(reply: Record<string, unknown>, method: string): Record<string, unknown> {
  const result = reply.result;
  if (!isRecord(result)) {
    throw new Error(`${method} returned no result: ${JSON.stringify(reply)}`);
  }
  return result;
}

function isShellAlone(result: Record<string, unknown>): boolean {
  const shellPid = result.shell_pid;
  const foregroundProcesses = result.foreground_processes;
  if (typeof shellPid !== "number" || !Array.isArray(foregroundProcesses)) {
    return false;
  }
  if (result.foreground_process_group_id !== shellPid || foregroundProcesses.length !== 1) {
    return false;
  }
  const foregroundProcess: unknown = foregroundProcesses[0];
  return isRecord(foregroundProcess)
    && foregroundProcess.pid === shellPid
    && typeof foregroundProcess.name === "string"
    && RECOGNIZED_SHELLS.has(foregroundProcess.name);
}

class FrameQueue {
  private readonly frames: ServerMessage[] = [];
  private readonly waiters: Array<{
    predicate: (message: ServerMessage) => boolean;
    resolve(message: ServerMessage): void;
  }> = [];

  public constructor(socket: WebSocket) {
    socket.on("message", (data) => {
      const message = JSON.parse(webSocketDataText(data)) as ServerMessage;
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex < 0) {
        this.frames.push(message);
        return;
      }
      const waiter = this.waiters.splice(waiterIndex, 1)[0];
      waiter?.resolve(message);
    });
  }

  public async next(
    predicate: (message: ServerMessage) => boolean,
    operationName: string,
    timeoutMs = 30_000,
  ): Promise<ServerMessage> {
    const frameIndex = this.frames.findIndex(predicate);
    if (frameIndex >= 0) {
      const frame = this.frames.splice(frameIndex, 1)[0];
      if (frame !== undefined) {
        return frame;
      }
    }
    return await new Promise<ServerMessage>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`${operationName} timed out`));
      }, timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timeout);
          resolve(message);
        },
      });
    });
  }
}

function webSocketDataText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

function smokeConfig(herdrSocketPath: string): ReturnType<typeof configSchema.parse> {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 1_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${herdrSocketPath}`,
      nodeId: LOCAL_NODE_ID,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 5_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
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
      heartbeatSilenceMilliseconds: 5_000,
      heartbeatIntervalMilliseconds: 2_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

async function openSubscribedSocket(port: number, frameLabel: string): Promise<{
  socket: WebSocket;
  frames: FrameQueue;
}> {
  const socket = await new Promise<WebSocket>((resolve, reject) => {
    const pendingSocket = new WebSocket(
      `ws://127.0.0.1:${String(port)}/ws`,
      [SIDECAR_AUTH_SUBPROTOCOL],
      { origin: ALLOWED_ORIGIN },
    );
    pendingSocket.once("open", () => resolve(pendingSocket));
    pendingSocket.once("error", reject);
  });
  const frames = new FrameQueue(socket);
  socket.send(JSON.stringify({
    type: "hello",
    requestId: `${frameLabel}-hello`,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
  }));
  report(`SIDECAR ${frameLabel}`, await frames.next(
    (message) => message.type === "hello.ack",
    "sidecar hello",
  ));
  socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: `${frameLabel}-feed` }));
  report(`SIDECAR ${frameLabel}`, await frames.next(
    (message) => message.type === "agent.feed.status" && message.status === "feed-available",
    "live feed availability",
  ));
  return { socket, frames };
}

async function closeWebSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) {
    return;
  }
  await new Promise<void>((resolve) => {
    socket.once("close", resolve);
    socket.close();
  });
}

async function createStartedAgent(probe: DaemonProbe): Promise<{
  workspaceId: string;
  paneId: string;
  terminalId: string;
}> {
  const created = requireResult(await probe.request("workspace.create", {
    label: "cairn-smoke-1553",
    cwd: process.cwd(),
    focus: false,
  }), "workspace.create");
  const workspace = created.workspace;
  const rootPane = created.root_pane;
  if (!isRecord(workspace) || !isRecord(rootPane)) {
    throw new Error("workspace.create returned no workspace or root pane");
  }
  const workspaceId = String(workspace.workspace_id);
  const paneId = String(rootPane.pane_id);

  const readinessDeadline = Date.now() + 60_000;
  let shellAlone = false;
  while (!shellAlone && Date.now() < readinessDeadline) {
    const processInfo = requireResult(
      await probe.request("pane.process_info", { pane_id: paneId }),
      "pane.process_info",
    ).process_info;
    shellAlone = isRecord(processInfo) && isShellAlone(processInfo);
    report("READINESS", shellAlone ? "shell alone, safe to start" : "startup child present, polling again");
    if (!shellAlone) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    }
  }
  if (!shellAlone) {
    throw new Error(`pane ${paneId} never reached the shell-alone predicate`);
  }

  const started = requireResult(await startAgentWhenPaneFrees(probe, paneId), "agent.start");
  const startedAgent = started.agent;
  if (!isRecord(startedAgent) || typeof startedAgent.terminal_id !== "string") {
    throw new Error("agent.start returned no terminal id");
  }
  return { workspaceId, paneId, terminalId: startedAgent.terminal_id };
}

// The daemon refuses agent.prompt with agent_not_ready while launch_pending is set,
// so the prompt stimulus waits for the interactive agent the A19 probe observed.
async function waitForInteractiveAgent(probe: DaemonProbe, paneId: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const reply = await probe.request("agent.get", { target: paneId });
    const result = reply.result;
    const agent = isRecord(result) ? result.agent : undefined;
    if (isRecord(agent) && agent.interactive_ready === true) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`agent in pane ${paneId} never reported interactive readiness`);
}

// The shell-alone predicate can hold and then lapse before the write lands, and the daemon
// answers agent_pane_busy, using the same bounded retry pattern as the input smoke.
async function startAgentWhenPaneFrees(
  probe: DaemonProbe,
  paneId: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 30_000;
  while (true) {
    const reply = await probe.request("agent.start", {
      name: AGENT_NAME,
      kind: "codex",
      pane_id: paneId,
      args: ["--sandbox", "read-only", "-a", "never"],
    });
    const errorReply = reply.error;
    const isBusy = isRecord(errorReply) && errorReply.code === "agent_pane_busy";
    if (!isBusy || Date.now() >= deadline) {
      return reply;
    }
    report("READINESS", "daemon answered agent_pane_busy, retrying the start");
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
  }
}

function isStateFor(message: ServerMessage, terminalId: string): boolean {
  return message.type === "agent.state" && message.agentId === terminalId;
}

async function runHandoverRun(probe: DaemonProbe, port: number): Promise<void> {
  console.log("");
  report("RUN", "1 of 2: starting occurrence, session hand-over, then departure");
  const { workspaceId, paneId, terminalId } = await createStartedAgent(probe);
  const { socket, frames } = await openSubscribedSocket(port, "run1");
  try {
    const startingFrame = await frames.next(
      (message) => isStateFor(message, terminalId)
        && message.type === "agent.state"
        && message.state === "starting",
      "starting agent.state",
    );
    report("FEED starting", startingFrame);
    await waitForInteractiveAgent(probe, paneId);
    await probe.request("agent.prompt", {
      target: paneId,
      text: "Reply with the single word ready and nothing else.",
    });
    const sessionFrame = await frames.next(
      (message) => isStateFor(message, terminalId)
        && message.type === "agent.state"
        && message.sessionId !== null,
      "session-carrying agent.state",
      120_000,
    );
    report("FEED session-carrying", sessionFrame);

    await probe.request("workspace.close", { workspace_id: workspaceId });
    report("FEED departure", await frames.next(
      (message) => message.type === "agent.gone" && message.agentId === terminalId,
      "agent.gone for the session-carrying record",
    ));
  } finally {
    await closeWebSocket(socket);
  }
}

async function runStartingDepartureRun(probe: DaemonProbe, port: number): Promise<void> {
  console.log("");
  report("RUN", "2 of 2: workspace closed while the occurrence is still starting");
  const { workspaceId, paneId, terminalId } = await createStartedAgent(probe);
  const { socket, frames } = await openSubscribedSocket(port, "run2");
  try {
    report("FEED starting", await frames.next(
      (message) => isStateFor(message, terminalId)
        && message.type === "agent.state"
        && message.state === "starting",
      "starting agent.state",
    ));
    await probe.request("agent.get", { target: paneId });

    await probe.request("workspace.close", { workspace_id: workspaceId });
    report("FEED departure", await frames.next(
      (message) => message.type === "agent.gone" && message.agentId === terminalId,
      "agent.gone for the starting record",
    ));
  } finally {
    await closeWebSocket(socket);
  }
}

async function main(): Promise<void> {
  const herdrSocketPath = process.env.HERDR_SOCKET_PATH;
  if (herdrSocketPath === undefined || herdrSocketPath.length === 0) {
    throw new Error("HERDR_SOCKET_PATH is required");
  }
  report("SMOKE", `starting-occurrence smoke against ${herdrSocketPath}`);

  const probe = new DaemonProbe(herdrSocketPath);
  const config = smokeConfig(herdrSocketPath);
  const daemonClient = new HerdrDaemonClient({
    nodeId: LOCAL_NODE_ID,
    stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: config.input.daemonCallDeadlineMilliseconds,
    maxReplyFrameBytes: config.input.maxReplyFrameBytes,
  });
  const sidecar = await composeSidecar(config, { daemonClient });
  try {
    report("SIDECAR", `listening on port ${String(sidecar.address.port)}`);
    await probe.request("ping", {});
    await runHandoverRun(probe, sidecar.address.port);
    await runStartingDepartureRun(probe, sidecar.address.port);
    console.log("");
    report("SMOKE", "both runs complete");
  } finally {
    await sidecar.close();
  }
}

await main();
