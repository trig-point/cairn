#!/usr/bin/env node
/**
 * One ask's command, end to end against this machine's real Herdr and login shell: a sidecar composed
 * here, the built cairn-connector as its own process, the built CLI that posts and reads the ask, and
 * an operator who clicks Run and leaves. State lives in a temporary folder; only the terminal the run opens is touched.
 *
 *   pnpm install --frozen-lockfile
 *   pnpm turbo run build --filter=@cairn/sidecar... --filter=@cairn/connector... --filter=@cairn/cli...
 *   node packages/sidecar/smoke/ask-run-live.mts
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH } from "@cairn/contract";
import { configSchema, loadConfig } from "@cairn/contract/config";
import { decodeSocketText, LANE_UPLINK_PATH, machineSubprotocols } from "@cairn/contract/fleet";
import { decodeUnixSocketPath } from "@cairn/herdr-client";
import WebSocket from "ws";
import { composeSidecar, runClientHello } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

type Reply = Record<string, unknown> & { result?: Record<string, unknown>; terminals?: unknown[]; message?: string };
const token = randomUUID();
const windows = process.platform === "win32";
// An ask needs a public origin to link to.
const origin = `https://${["cairn", "invalid"].join(".")}`;
const credential = { nodeId: "ask-run-live", secret: randomUUID() };
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-ask-run-")));
const folder = join(root, "a folder");
mkdirSync(folder);
const installed = await loadConfig();
if (installed.connector === undefined) throw new Error("This machine's Cairn config has no connector section");
let failures = 0;

function check(name: string, passed: boolean, detail: unknown = ""): void {
  if (!passed) failures += 1;
  process.stdout.write(`${passed ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail).slice(0, 300)}\n`);
}

async function waitFor<Value>(name: string, read: () => Value | undefined | Promise<Value | undefined>): Promise<Value> {
  const end = Date.now() + 60_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${name}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** The built CLI as a lane of the sidecar composed here, with no telemetry and no Herdr pane. */
async function cairn(args: readonly string[]): Promise<{ code: number | null; out: string; err: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HERDR_|OTEL_|CAIRN_)/u.test(name)));
  const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "dist", "bin.js"), ...args], {
    env: { ...env, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "cli-state") },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let out = "", err = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  return { code, out: out.trim(), err: err.trim() };
}

async function freePort(): Promise<number> {
  const holder = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0,
    verifier: new StaticMachineRegistry([credential]), helloTimeoutMs: 1_000 });
  const { port } = holder.address();
  await holder.close();
  return port;
}

const port = await freePort();
const credentialPath = join(root, "credential.json");
writeFileSync(credentialPath, JSON.stringify(credential), { mode: 0o600 });
// Listed as a machine too, so that its lane socket is admitted.
const input = {
  sidecar: { bindHost: "127.0.0.1", port: 0, helloTimeoutMilliseconds: 2_000, allowedOrigins: [origin], authToken: token,
    fleet: { statePath: join(root, "state", "fleet"), machines: [{ nodeId: credential.nodeId, credentialPath }] } },
  daemon: { baseUrl: installed.daemon.baseUrl, stateFeedUrl: installed.daemon.stateFeedUrl, nodeId: "ask-run-host" },
  lease: { ttlMilliseconds: 30_000 },
  attach: { maxQueueBytes: 4_194_304, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 1_048_576, rebaselineTimeoutMilliseconds: 10_000 },
  input: { daemonCallDeadlineMilliseconds: 5_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000,
    pollIntervalMilliseconds: 250, observationLines: 40 },
  spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
  kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
  feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
  connector: {
    paths: { stateRoot: root },
    uplink: { url: `ws://127.0.0.1:${String(port)}/connector`, bindHost: "127.0.0.1", port, credentialPath,
      helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
      reconnectInitialDelayMilliseconds: 250, reconnectMaxDelayMilliseconds: 4_000 },
    daemon: { clientSocketUrl: installed.connector.daemon.clientSocketUrl, protocolVersion: installed.connector.daemon.protocolVersion,
      forkCommit: installed.connector.daemon.forkCommit, helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 512, maxPendingBytes: 8_388_608,
      reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 10_000 },
  },
  paths: { sessionRoot: join(root, "sessions"), corpusRoot: join(root, "corpus"), spawnRoot: root },
  tunnel: { name: "cairn", browserHostname: new URL(origin).hostname },
};
mkdirSync(join(root, "config", "cairn"), { recursive: true });
writeFileSync(join(root, "config", "cairn", "config.json"), JSON.stringify(input));

const sidecar = await composeSidecar(configSchema.parse(input));
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HERDR_")));
const connector = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "..", "..", "connector", "dist", "bin.js")], {
  env: { ...environment, HERDR_SOCKET_PATH: decodeUnixSocketPath(installed.daemon.stateFeedUrl), XDG_CONFIG_HOME: join(root, "config") },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
const connectorLines: string[] = [];
for (const stream of [connector.stdout, connector.stderr]) stream.on("data", (chunk: Buffer) => connectorLines.push(chunk.toString("utf8")));

async function connect(socketPort: number, path: string, protocols: readonly string[]) {
  const socket = new WebSocket(`ws://127.0.0.1:${String(socketPort)}${path}`, [...protocols], { origin });
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  await runClientHello(socket, { requestId: randomUUID(), protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [], timeoutMilliseconds: 5_000 });
  const frames: Reply[] = [];
  socket.on("message", (data: WebSocket.RawData) => frames.push(JSON.parse(decodeSocketText(data)) as Reply));
  const request = async (message: Record<string, unknown>): Promise<Reply> => {
    const requestId = randomUUID();
    socket.send(JSON.stringify({ ...message, requestId }));
    return await waitFor(String(message.type), () => frames.find((frame) => frame.requestId === requestId));
  };
  return { socket, request };
}

const operator = () => connect(sidecar.address.port, SIDECAR_WEBSOCKET_PATH, [SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(token).toString("base64url")]);

try {
  const lane = await connect(sidecar.connectorUplink!.address().port, LANE_UPLINK_PATH, machineSubprotocols(credential.secret));
  const askId = randomUUID();
  const marker = `cairn-live-${randomUUID().slice(0, 8)}`;
  // The sleep keeps the command running while the operator leaves.
  const text = windows ? `Start-Sleep -Seconds 5; echo '${marker}'; cmd /c exit 7`
    : `sleep 5; echo ${marker}; exit 7`;
  const state = async () => {
    const reply = await lane.request({ type: "operator.ask.request", operation: { action: "get", id: askId } });
    return (reply.result?.ask as { run?: { state: string; exitCode?: number } } | undefined)?.run;
  };
  // The connector's leg takes a moment, and a machine that is not connected yet gives a run that did not start.
  await waitFor("the connector", () => sidecar.connectorUplink!.hasControlLeg(credential.nodeId) ? true : undefined);
  writeFileSync(join(root, "body.md"), "A live check.");
  writeFileSync(join(root, "command.txt"), `${text}\n`);
  const posted = await cairn(["ask", "post", "--id", askId, "--crew", "live", "--title", "Run it?",
    "--body-file", join(root, "body.md"), "--command-file", join(root, "command.txt"), "--machine", credential.nodeId, "--folder", folder]);
  check("the CLI posts the command", posted.code === 0, posted);
  const held = (await lane.request({ type: "operator.ask.request", operation: { action: "get", id: askId } })).result?.ask as
    { updatedAt?: string; command?: { text: string } } | undefined;
  const updatedAt = held?.updatedAt;
  check("the ask holds the command", held?.command?.text === text, held);

  const clicker = await operator();
  const clicked = await clicker.request({ type: "operator.ask.run", askId, runId: randomUUID(), updatedAt });
  check("Run is accepted", clicked.result?.kind === "run", clicked);
  const running = await waitFor("the line to be typed", async () => {
    const run = await state();
    return run === undefined || run.state === "opening" || run.state === "sending" ? undefined : run;
  });
  clicker.socket.close();
  check("running when the operator leaves", running.state === "running", running);
  const ended = await waitFor("the end of the run", async () => {
    const run = await state();
    return run?.state === "running" ? undefined : run;
  });
  check("exit code 7 is stored", ended.state === "exited" && ended.exitCode === 7, ended);

  const read = await cairn(["ask", "get", askId]);
  check("cairn ask get prints the state and exit code", read.code === 0 && read.out.includes('"run":{"state":"exited","exitCode":7}'), read);

  const back = await operator();
  const output = await back.request({ type: "operator.ask.output", askId });
  check("the output is stored", String(output.result?.output).includes(marker), output);
  const closed = await waitFor("the terminal to close", async () => {
    const list = await back.request({ type: "terminal.list.subscribe" });
    return list.terminals?.length === 0 ? list : undefined;
  });
  check("the terminal is closed", closed.type === "terminal.list", closed);
  const laneOutput = await lane.request({ type: "operator.ask.output", askId });
  check("a lane gets no output", laneOutput.type === "error" && !JSON.stringify(laneOutput).includes(marker), laneOutput);
  const stateFiles = readdirSync(join(root, "state")).filter((name) => readFileSync(join(root, "state", name)).includes(marker));
  // The command holds the marker too, so the ask database has it; the output file must be the other one.
  check("the output is in its own file", stateFiles.includes("fleet.operator-ask-output"), stateFiles);
  await back.request({ type: "operator.ask.request", operation: { action: "answer", id: askId, updatedAt, answer: "Done" } });
  const removed = await back.request({ type: "operator.ask.output", askId });
  check("the answer removes the output", removed.message === "Output not kept", removed);
  back.socket.close();
  lane.socket.close();
} catch (error: unknown) {
  check("the script ran to its end", false, { error: String(error), connector: connectorLines.join("").slice(-1_000) });
} finally {
  const left = await operator();
  const list = await left.request({ type: "terminal.list.subscribe" });
  for (const terminal of (list.terminals ?? []) as { id: string }[]) await left.request({ type: "terminal.close", id: terminal.id });
  left.socket.close();
  connector.kill();
  await sidecar.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.stdout.write(failures === 0 ? "ALL PASSED\n" : `${String(failures)} FAILED\n`);
  process.exitCode = failures === 0 ? 0 : 1;
}
