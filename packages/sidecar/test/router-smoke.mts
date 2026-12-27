#!/usr/bin/env node

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  type ServerMessage,
} from "@cairn/contract";
import { recordFirstHost } from "@cairn/contract/host-record";
import WebSocket from "ws";
import { runClientHello } from "../src/handshake/hello.ts";

const executeFile = promisify(execFile);
const allowedOrigin = "https://127.0.0.1";

async function findAvailablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("smoke listener did not bind to TCP");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
  return address.port;
}

async function waitForHealth(port: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const healthy = await new Promise<boolean>((resolve) => {
      const request = get({ host: "127.0.0.1", port, path: "/healthz" }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      });
      request.once("error", () => resolve(false));
    });
    if (healthy) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("sidecar smoke process did not become healthy");
}

async function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

async function openClient(port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: allowedOrigin,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  await runClientHello(socket, {
    requestId: "smoke-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 1_000,
  });
  return socket;
}

async function main(): Promise<void> {
  const herdrSocketPath = process.env.HERDR_SOCKET_PATH;
  if (herdrSocketPath === undefined || herdrSocketPath.length === 0) {
    throw new Error("HERDR_SOCKET_PATH is required for the router smoke run");
  }
  const temporaryDirectory = await realpath(await mkdtemp(join(tmpdir(), "cairn-router-smoke-")));
  const configDirectory = join(temporaryDirectory, "cairn");
  const nodeId = hostname().split(".")[0]!;
  const port = await findAvailablePort();
  await mkdir(configDirectory, { recursive: true });
  const config = {
    sidecar: {
      bindHost: "127.0.0.1",
      port,
      helloTimeoutMilliseconds: 1_000,
      allowedOrigins: [allowedOrigin],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${herdrSocketPath}`,
      nodeId,
    },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 5_000,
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
  };
  await writeFile(
    join(configDirectory, "config.json"),
    JSON.stringify(config),
    "utf8",
  );

  const environment = { ...process.env, XDG_CONFIG_HOME: temporaryDirectory, XDG_STATE_HOME: join(temporaryDirectory, "state") };
  await recordFirstHost(nodeId, environment);
  const child = spawn(process.execPath, ["src/bin.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let standardError = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    standardError += chunk;
  });

  let socket: WebSocket | undefined;
  try {
    await waitForHealth(port);
    socket = await openClient(port);
    const receivedFrames: Array<{ raw: string; message: ServerMessage }> = [];
    const frameWaiters: Array<{
      predicate: (message: ServerMessage) => boolean;
      resolve: (frame: { raw: string; message: ServerMessage }) => void;
    }> = [];
    socket.on("message", (data) => {
      const raw = Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString("utf8")
          : data.toString("utf8");
      process.stdout.write(`${raw}\n`);
      const frame = { raw, message: JSON.parse(raw) as ServerMessage };
      const waiterIndex = frameWaiters.findIndex((waiter) => waiter.predicate(frame.message));
      if (waiterIndex >= 0) {
        const [waiter] = frameWaiters.splice(waiterIndex, 1);
        waiter?.resolve(frame);
      } else {
        receivedFrames.push(frame);
      }
    });
    const waitForFrame = async (
      predicate: (message: ServerMessage) => boolean,
    ): Promise<{ raw: string; message: ServerMessage }> => {
      const existingIndex = receivedFrames.findIndex((frame) => predicate(frame.message));
      if (existingIndex >= 0) {
        return receivedFrames.splice(existingIndex, 1)[0]!;
      }
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("timed out waiting for smoke frame")),
          2_000,
        );
        frameWaiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timeout);
            resolve(frame);
          },
        });
      });
    };

    socket.send(JSON.stringify({
      type: "agent.feed.subscribe",
      requestId: "smoke-feed",
    }));
    await new Promise<void>((resolve) => setTimeout(resolve, 10_000));
    const agentStateCount = receivedFrames.filter(
      (frame) => frame.message.type === "agent.state",
    ).length;
    const agentListOutput = await executeFile("herdr", ["agent", "list"], { windowsHide: true });
    const agentList = JSON.parse(agentListOutput.stdout) as {
      result: { agents: readonly unknown[] };
    };
    process.stdout.write(
      `herdr agent list | jq '.result.agents | length' = ${agentList.result.agents.length}; agent.state frames = ${agentStateCount}\n`,
    );

    socket.send(JSON.stringify({ type: "bogus", requestId: "smoke-bogus" }));
    await waitForFrame(
      (message) => message.type === "error" && message.requestId === "smoke-bogus",
    );
    socket.send(JSON.stringify({ type: "pane.attach", requestId: "smoke-attach" }));
    await waitForFrame(
      (message) => message.type === "error" && message.requestId === "smoke-attach",
    );
    socket.send(JSON.stringify({
      type: "lease.claim",
      requestId: "smoke-lease",
      nodeId: config.daemon.nodeId,
      sessionId: "smoke-session",
    }));
    await waitForFrame(
      (message) => message.type === "lease.granted" && message.requestId === "smoke-lease",
    );
  } finally {
    socket?.close();
    child.kill("SIGTERM");
    await waitForExit(child);
    await rm(temporaryDirectory, { force: true, recursive: true });
    if (standardError.length > 0) {
      process.stderr.write(standardError);
    }
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
