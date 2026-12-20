#!/usr/bin/env node
/**
 * The pane size rule end to end (task 9.9): two page clients speaking the browser protocol to a
 * composed sidecar, which sizes the pane through a real connector process against a live herdr
 * daemon. Three cases: the lease holder's fit is applied and a second page is refused; after the
 * release the other page's view is applied; with a herdr client attached, a view is reverted and
 * the reply names both sizes.
 *
 * Point it at a throwaway herdr session, never the operator's own daemon:
 *   CAIRN_SMOKE_DAEMON_API_SOCKET     the session's herdr.sock
 *   CAIRN_SMOKE_DAEMON_CLIENT_SOCKET  the session's herdr-client.sock
 *   CAIRN_SMOKE_PANE                  a pane running a detected agent
 *   CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION  the daemon's private protocol (22 on herdr 0.9.1)
 *   CAIRN_SMOKE_DAEMON_SESSION        the throwaway session's name
 *   CAIRN_SMOKE_ATTACH_COMMAND        a command that attaches one herdr client to that session
 * Exit 0 when all three cases hold, 1 otherwise.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar, runClientHello, type ComposedSidecar } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const MACHINE_NODE_ID = "pane-size-smoke-machine";
const WAIT_CEILING_MS = 30_000;

const connectorEntryPoint = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "connector",
  "dist",
  "bin.js",
);

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

const apiSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const clientSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const paneId = requiredEnvironment("CAIRN_SMOKE_PANE");
const attachCommand = requiredEnvironment("CAIRN_SMOKE_ATTACH_COMMAND");
const readRowsCommand = requiredEnvironment("CAIRN_SMOKE_READ_ROWS_COMMAND");
const execFileAsync = promisify(execFile);
const daemonSession = requiredEnvironment("CAIRN_SMOKE_DAEMON_SESSION");
const daemonProtocolVersion = Number(requiredEnvironment("CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION"));

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function configInput(
  uplinkPort: number,
  credentialPath: string,
  feedSocketPath: string,
  session?: string,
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
      stateFeedUrl: `unix://${feedSocketPath}`,
      nodeId: "pane-size-smoke-sidecar",
      ...(session === undefined ? {} : { session }),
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
      paths: { stateRoot: dirname(credentialPath) },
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

function spawnConnector(configHome: string): ChildProcess {
  const child = spawn(process.execPath, [connectorEntryPoint], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const forward = (label: string) => (chunk: Buffer | string): void => {
    for (const line of chunk.toString().split("\n").filter((text) => text.length > 0)) {
      stamp(`connector ${label}: ${line}`);
    }
  };
  child.stdout?.on("data", forward("stdout"));
  child.stderr?.on("data", forward("stderr"));
  return child;
}

async function openBrowser(sidecar: ComposedSidecar, label: string): Promise<Readonly<{
  socket: WebSocket;
  waitFor: (predicate: (message: ServerMessage) => boolean, description: string) => Promise<ServerMessage>;
}>> {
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
    requestId: `${label}-hello`,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 5_000,
  });
  const waitFor = async (
    predicate: (message: ServerMessage) => boolean,
    description: string,
  ): Promise<ServerMessage> => {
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

type Page = Awaited<ReturnType<typeof openBrowser>>;
type Geometry = Readonly<{ width: number; height: number }>;

let requestCount = 0;

function send(page: Page, message: Record<string, unknown>): string {
  requestCount += 1;
  const requestId = `pane-size-smoke-${String(requestCount)}`;
  page.socket.send(JSON.stringify({ ...message, requestId }));
  return requestId;
}

async function answer(page: Page, requestId: string, what: string): Promise<ServerMessage> {
  const reply = await page.waitFor((message) => "requestId" in message && message.requestId === requestId, what);
  stamp(`${what}: ${JSON.stringify(reply)}`);
  return reply;
}

/** Polls herdr itself, because the feed reports rows later than the connector's confirmation window. */
async function herdrRows(accept: (rows: number) => boolean, what: string): Promise<number> {
  const deadline = Date.now() + WAIT_CEILING_MS;
  while (Date.now() < deadline) {
    const { stdout } = await execFileAsync("/bin/sh", ["-c", readRowsCommand], { windowsHide: true });
    const rows = Number(stdout.trim());
    if (accept(rows)) {
      stamp(`${what}: herdr reports ${String(rows)} rows`);
      return rows;
    }
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function feedShows(page: Page, occurrenceId: string, geometry: Geometry, what: string): Promise<void> {
  const state = await page.waitFor(
    (message) => message.type === "agent.state"
      && message.occurrenceId === occurrenceId
      && message.nativeRows === geometry.height
      && message.nativeColumns === geometry.width,
    what,
  );
  if (state.type === "agent.state") {
    stamp(`${what}: feed rows=${String(state.nativeRows)} columns=${String(state.nativeColumns)}`);
  }
}

async function main(): Promise<number> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cai-2031-size-"));
  // Fleet state and its lock stay in the temp dir, never in the machine's own state directory.
  process.env.XDG_STATE_HOME = join(temporaryDirectory, "state");
  const credential: MachineCredential = { nodeId: MACHINE_NODE_ID, secret: randomBytes(24).toString("hex") };
  const credentialPath = join(temporaryDirectory, "machine-credential.json");
  await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  const uplinkPort = await reserveUplinkPort(credential);
  // The sidecar's own feed points at a socket that does not exist, so the pane is only reachable
  // through the connector.
  const sidecarConfig = configSchema.parse(
    configInput(uplinkPort, credentialPath, join(dirname(apiSocketPath), "absent-feed.sock"), daemonSession),
  );
  const connectorHome = join(temporaryDirectory, "connector-config");
  await mkdir(join(connectorHome, "cairn"), { recursive: true });
  await writeFile(
    join(connectorHome, "cairn", "config.json"),
    JSON.stringify(configInput(uplinkPort, credentialPath, apiSocketPath, daemonSession)),
    { mode: 0o600 },
  );
  const sidecar = await composeSidecar(sidecarConfig);
  const connector = spawnConnector(connectorHome);
  let attachedClient: ChildProcess | undefined;
  const results: string[] = [];
  try {
    const holder = await openBrowser(sidecar, "page-holder");
    const viewer = await openBrowser(sidecar, "page-viewer");
    for (const page of [holder, viewer]) {
      page.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: `feed-${String(requestCount += 1)}` }));
    }
    await holder.waitFor(
      (message) => message.type === "agent.feed.status"
        && message.nodeId === MACHINE_NODE_ID
        && (message.actionCapabilities ?? []).includes("pane.resize"),
      "the connector's acknowledged leg advertising pane.resize",
    );
    const listed = await holder.waitFor(
      (message) => message.type === "agent.state" && message.paneId === paneId,
      "the pane's agent in the feed",
    );
    if (listed.type !== "agent.state" || listed.occurrenceId === undefined) {
      throw new Error("the pane's agent state carries no occurrence");
    }
    const occurrenceId = listed.occurrenceId;
    stamp(`pane ${paneId} occurrence ${occurrenceId} feed rows=${String(listed.nativeRows)} columns=${String(listed.nativeColumns)}`);
    const target = { nodeId: MACHINE_NODE_ID, occurrenceId };

    // Case 1: the holder's fit is applied, and a second page is refused as not the holder.
    const granted = await answer(holder, send(holder, { type: "lease.claim", ...target }), "holder claims the lease");
    const epoch = granted.type === "lease.granted" ? granted.epoch : 1;
    const holderFit: Geometry = { width: 110, height: 35 };
    const holderReply = await answer(
      holder,
      send(holder, { type: "pane.resize", ...target, paneId, epoch, geometry: holderFit }),
      "case 1 holder resize",
    );
    const refused = await answer(
      viewer,
      send(viewer, { type: "pane.resize", ...target, paneId, epoch: 1, geometry: { width: 90, height: 28 } }),
      "case 1 second page resize",
    );
    await feedShows(holder, occurrenceId, holderFit, "case 1 feed after the holder's fit");
    results.push(`case 1 ${holderReply.type === "pane.resized" && holderReply.outcome === "applied"
      && refused.type === "error" && refused.code === "no-lease" ? "PASS" : "FAIL"}`);

    // Case 2: after the release, the page that views next sizes the pane.
    await answer(holder, send(holder, { type: "lease.release", ...target, epoch }), "holder releases the lease");
    const viewFit: Geometry = { width: 90, height: 28 };
    const viewReply = await answer(
      viewer,
      send(viewer, { type: "pane.resize", ...target, paneId, epoch: 1, geometry: viewFit }),
      "case 2 viewer resize after release",
    );
    await feedShows(viewer, occurrenceId, viewFit, "case 2 feed after the viewer's size");
    results.push(`case 2 ${viewReply.type === "pane.resized" && viewReply.outcome === "applied" ? "PASS" : "FAIL"}`);

    // Case 3: an attached herdr client sets the pane back; the reply names both sizes.
    attachedClient = spawn("/bin/sh", ["-c", attachCommand], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    attachedClient.stderr?.on("data", (chunk: Buffer) => stamp(`attached client stderr: ${chunk.toString().trim()}`));
    // The attach itself resizes the pane to the client's window.
    await herdrRows((rows) => rows !== viewFit.height, "the attached client's rows");
    const revertFit: Geometry = { width: 96, height: 30 };
    const revertRequest = send(viewer, { type: "pane.resize", ...target, paneId, epoch: 1, geometry: revertFit });
    const revertReply = await answer(viewer, revertRequest, "case 3 view with a herdr client attached");
    results.push(`case 3 ${revertReply.type === "pane.resized" && revertReply.outcome === "reverted"
      && revertReply.requested?.height === revertFit.height
      && revertReply.geometry.height !== revertFit.height ? "PASS" : "FAIL"}`);
    for (const result of results) {
      stamp(result);
    }
    holder.socket.close();
    viewer.socket.close();
  } finally {
    attachedClient?.kill("SIGTERM");
    connector.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (connector.exitCode !== null || connector.signalCode !== null) {
        resolveExit();
        return;
      }
      connector.once("exit", () => resolveExit());
    });
    await sidecar.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
  return results.length === 3 && results.every((result) => result.endsWith("PASS")) ? 0 : 1;
}

process.exitCode = await main();
