#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION, FLEET_REFUSAL_HEADER, FLEET_REFUSAL_REVOKED, decodeSocketText, machineSubprotocols } from "@cairn/contract/fleet";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { recordFirstHost } from "@cairn/contract/host-record";
import { serializeConfig } from "@cairn/contract/config-writer";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { TEST_HANG_CEILING_MILLISECONDS } from "../test/helpers.mts";
import WebSocket, { type RawData } from "ws";

const ceilingMs = TEST_HANG_CEILING_MILLISECONDS;
const deadlineAt = Date.now() + ceilingMs;
const signal = AbortSignal.timeout(ceilingMs);
function remainingMs(): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error("self-revoke smoke hang ceiling exceeded");
  return remaining;
}
const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-self-revoke-")));
const environment = {
  HOME: join(root, "home"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_STATE_HOME: join(root, "state"),
  PATH: process.env.PATH,
};
const member = { nodeId: "smoke-member", secret: randomBytes(24).toString("base64url") };
const other = { nodeId: "smoke-other", secret: randomBytes(24).toString("base64url") };
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(packageRoot, "dist", "bin.js");
let child: ChildProcess | undefined;
let lockHolder: ChildProcess | undefined;
let memberSocket: WebSocket | undefined;
let memberExtraSocket: WebSocket | undefined;
let otherSocket: WebSocket | undefined;

function startSidecar(): ChildProcess {
  return spawn(process.execPath, [entry], { env: environment, stdio: "ignore", windowsHide: true });
}

async function port(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const value = address.port;
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return value;
}

function waitFrame(socket: WebSocket, predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolveFrame, reject) => {
    const timer = setTimeout(() => reject(new Error("self-revoke smoke hang ceiling exceeded")), remainingMs());
    socket.on("message", (data: RawData) => {
      const frame = JSON.parse(decodeSocketText(data)) as Record<string, unknown>;
      if (predicate(frame)) { clearTimeout(timer); resolveFrame(frame); }
    });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.once("close", (code, reason) => { clearTimeout(timer); reject(new Error(`socket closed before expected frame: ${code} ${reason.toString()}`)); });
  });
}

async function connect(node: typeof member, control = true): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${uplinkPort}/connector`, [...machineSubprotocols(node.secret)]);
  socket.on("error", () => undefined);
  await new Promise<void>((resolveOpen, reject) => {
    const timer = setTimeout(() => reject(new Error("self-revoke smoke hang ceiling exceeded")), remainingMs());
    socket.once("open", () => { clearTimeout(timer); resolveOpen(); });
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  const ack = waitFrame(socket, (frame) => frame.type === "connector.hello.ack");
  socket.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "smoke", daemonProtocolVersion: 20 }));
  await ack;
  if (control) socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
  return socket;
}

async function expectRevoked(): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${uplinkPort}/connector`, [...machineSubprotocols(member.secret)]);
  socket.on("error", () => undefined);
  const refusal = await new Promise<{ statusCode: number | undefined; headers: Record<string, string | string[] | undefined> }>((resolveResponse, reject) => {
    const timer = setTimeout(() => reject(new Error("self-revoke smoke hang ceiling exceeded")), remainingMs());
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      resolveResponse({ statusCode: response.statusCode, headers: response.headers });
    });
    socket.once("open", () => { clearTimeout(timer); reject(new Error("revoked credential was admitted")); });
  });
  assert.equal(refusal.statusCode, 403);
  assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_REVOKED);
}

async function stopSidecar(): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([exited, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("self-revoke smoke hang ceiling exceeded stopping sidecar")), remainingMs());
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

const uplinkPort = await port();
const sidecarPort = await port();
const paths = resolveHostInstallPaths(environment, "smoke-host");
const statePath = join(paths.cairnState, "fleet-revocation.json");
const memberPath = resolveHostInstallPaths(environment, member.nodeId).credentialPath;
const otherPath = resolveHostInstallPaths(environment, other.nodeId).credentialPath;
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const config = buildHostInstallConfig({ nodeId: "smoke-host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST,
  tunnelName: "scratch", reviewResearchHostNodeId: "smoke-host", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "self-revoke-smoke" });
config.sidecar.port = sidecarPort;
delete config.sidecar.webBuildDirectory;
config.sidecar.fleet!.uplink!.port = uplinkPort;
config.sidecar.fleet!.machines = [
  { nodeId: member.nodeId, credentialPath: memberPath },
  { nodeId: other.nodeId, credentialPath: otherPath },
];
const configPath = resolveConfigFilePath(environment);

async function run(): Promise<void> {
  await mkdir(dirname(memberPath), { recursive: true, mode: 0o700 });
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await mkdir(dirname(paths.recordPath), { recursive: true, mode: 0o700 });
  await writeFile(memberPath, JSON.stringify(member), { mode: 0o600 });
  await writeFile(otherPath, JSON.stringify(other), { mode: 0o600 });
  const text = serializeConfig(config, configPath);
  await writeFile(configPath, text, { mode: 0o600 });
  await writeFile(paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }), { mode: 0o600 });
  await recordFirstHost("smoke-host", environment);
  child = startSidecar();
  const pid = child.pid;
  const deadline = deadlineAt;
  while (memberSocket === undefined && Date.now() < deadline) {
    try { memberSocket = await connect(member); } catch { if (child.exitCode !== null) throw new Error("sidecar exited before uplink readiness"); }
  }
  assert.ok(memberSocket, "member control leg connected before hang ceiling");
  otherSocket = await connect(other);
  memberExtraSocket = await connect(member, false);
  const closed = once(memberSocket, "close", { signal });
  const extraClosed = once(memberExtraSocket, "close", { signal });
  lockHolder = spawn(process.execPath, ["--input-type=module", "-e", `
    import { tryTakeRunLock, protectInstallLock } from "@cairn/host-service";
    const attempt = await tryTakeRunLock(process.argv[1], "cairn admit");
    if (attempt.kind !== "held") throw new Error("lock unavailable");
    await protectInstallLock(process.argv[1]); process.stdout.write("held");
    process.stdin.once("data", () => { attempt.lock.release(); process.exit(0); });
  `, paths.lockPath], { cwd: repositoryRoot, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  assert.equal(String((await once(lockHolder.stdout!, "data", { signal }))[0]), "held");
  const busy = waitFrame(memberSocket, (frame) => frame.type === "connector.revoke.self.reply");
  memberSocket.send(JSON.stringify({ type: "connector.revoke.self", requestId: "smoke-lock-busy" }));
  const refusal = (await busy).result;
  assert.partialDeepStrictEqual(refusal, { kind: "refused", reason: "lock-busy", holder: { pid: lockHolder.pid, command: "cairn admit" } });
  const { holder } = refusal as { holder: { acquiredAt: string } };
  assert.equal(new Date(holder.acquiredAt).toISOString(), holder.acquiredAt);
  const cli = spawn(process.execPath, [join(repositoryRoot, "packages/cli/dist/bin.js"), "revoke", member.nodeId], { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let cliOutput = "";
  cli.stdout.on("data", (bytes: Buffer) => { cliOutput += bytes.toString(); });
  cli.stderr.on("data", (bytes: Buffer) => { cliOutput += bytes.toString(); });
  assert.equal((await once(cli, "exit", { signal }))[0], 1);
  assert.match(cliOutput, /already-running/u);
  assert.equal(await readFile(configPath, "utf8"), text);
  const released = once(lockHolder, "exit", { signal }); lockHolder.stdin!.end("release"); await released;
  process.stdout.write(`cross-process-lock=cli-busy,sidecar-busy holder=PID ${lockHolder.pid}, cairn admit, since ${holder.acquiredAt} config=unchanged\n`);
  const reply = waitFrame(memberSocket, (frame) => frame.type === "connector.revoke.self.reply");
  memberSocket.send(JSON.stringify({ type: "connector.revoke.self", requestId: "smoke-self-revoke", nodeId: other.nodeId }));
  const result = await reply;
  assert.equal((result.result as { kind: string }).kind, "committed");
  assert.deepEqual(result, { type: "connector.revoke.self.reply", requestId: "smoke-self-revoke", result: { kind: "committed", generation: 2 } });
  assert.equal((await closed)[0], 4403);
  assert.equal((await extraClosed)[0], 4403);
  await expectRevoked();
  assert.equal(otherSocket.readyState, WebSocket.OPEN);
  otherSocket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "still-live", sentAtMilliseconds: Math.floor(performance.now()) }));
  await waitFrame(otherSocket, (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "still-live");
  const diskConfig = JSON.parse(await readFile(configPath, "utf8")) as { sidecar: { fleet: { machines: { nodeId: string }[] } } };
  assert.deepEqual(diskConfig.sidecar.fleet.machines.map((row) => row.nodeId), [other.nodeId]);
  const snapshot = JSON.parse(await readFile(statePath, "utf8")) as { generation: number; admitted: { nodeId: string }[]; revokedHashes: string[] };
  assert.equal(snapshot.generation, 2);
  assert.deepEqual(snapshot.admitted.map((row) => row.nodeId), [other.nodeId]);
  assert.ok(snapshot.revokedHashes.includes(machineSecretHash(member.secret)));
  process.stdout.write(`self-revoke=committed generation=${snapshot.generation} member-legs=4403,4403 other=live pid=${pid}\n`);
  otherSocket.terminate();
  await stopSidecar();
  child = startSidecar();
  let restartedOther: WebSocket | undefined;
  const restartDeadline = deadlineAt;
  while (restartedOther === undefined && Date.now() < restartDeadline) {
    try { restartedOther = await connect(other); } catch { if (child.exitCode !== null) throw new Error("sidecar exited during restart"); }
  }
  assert.ok(restartedOther, "other control leg admitted after restart");
  await expectRevoked();
  process.stdout.write("restart=durable member-redial=revoked\n");
  restartedOther.terminate();
}

try { await run(); }
finally {
  memberSocket?.terminate(); memberExtraSocket?.terminate(); otherSocket?.terminate();
  if (lockHolder?.exitCode === null) lockHolder.kill("SIGTERM");
  await stopSidecar();
  await rm(root, { recursive: true, force: true });
}
