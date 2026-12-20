#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once, EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { BACKUP_GITHUB_SSH_HOST, resolveSelfRevokeSocketPath } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, buildMemberInstallConfig, resolveHostInstallPaths, resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { CONNECTOR_PROTOCOL_VERSION, FLEET_REFUSAL_HEADER, decodeSocketText, machineSubprotocols } from "@cairn/contract/fleet";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "../test/support/backup-sandbox.mts";

const signal = AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
async function port() {
  const server = createServer(); server.listen(0, "127.0.0.1"); await once(server, "listening", { signal });
  const address = server.address(); assert.ok(address !== null && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}
function child(entry: string, environment: NodeJS.ProcessEnv, args: string[] = []) {
  const processChild = spawn(process.execPath, [join(repositoryRoot, "packages", entry, "dist/bin.js"), ...args], { env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const changed = new EventEmitter(); let output = "";
  for (const stream of [processChild.stdout, processChild.stderr]) stream.on("data", (data) => { output += String(data); changed.emit("data"); });
  const exited = once(processChild, "exit", { signal });
  return { process: processChild, exited, output: () => output, wait: async (text: string) => {
    while (!output.includes(text)) {
      assert.equal(processChild.exitCode, null, output);
      await Promise.race([once(changed, "data", { signal }), exited.then(() => { throw new Error(`child exited: ${output}`); })]);
    }
  } };
}
async function stop(processChild: ChildProcess) {
  if (processChild.exitCode !== null || processChild.signalCode !== null) return;
  const stopped = once(processChild, "exit", { signal }); processChild.kill("SIGTERM"); await stopped;
}
async function frame(socket: WebSocket, type: string) {
  for (;;) { const [data] = await once(socket, "message", { signal }) as [RawData]; const value = JSON.parse(decodeSocketText(data)) as Record<string, unknown>; if (value.type === type) return value; }
}
async function admitted(url: string, secret: string, control = true) {
  const socket = new WebSocket(url, [...machineSubprotocols(secret)]);
  socket.on("error", () => undefined);
  await once(socket, "open", { signal });
  const hello = frame(socket, "connector.hello.ack");
  socket.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "smoke", daemonProtocolVersion: 20 }));
  await hello; if (control) socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" })); return socket;
}

for (const loseReply of [false, true]) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "revoke-"));
  const env = (name: string) => ({ HOME: join(root, name), XDG_CONFIG_HOME: join(root, name, "c"), XDG_STATE_HOME: join(root, name, "s"), PATH: process.env.PATH });
  const hostEnv = env("h"); const memberEnv = env("m");
  const hostPaths = resolveHostInstallPaths(hostEnv, "host"); const memberPaths = resolveMemberInstallPaths(memberEnv, "member");
  const member = { nodeId: "member", secret: randomBytes(24).toString("base64url") };
  const other = { nodeId: "other", secret: randomBytes(24).toString("base64url") };
  const url = `ws://127.0.0.1:${await port()}/connector`;
  const host = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST,
    tunnelName: "scratch", reviewResearchHostNodeId: "host", environment: hostEnv, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "scratch" });
  host.sidecar.port = await port(); delete host.sidecar.webBuildDirectory;
  host.sidecar.fleet!.uplink!.port = Number(new URL(url).port);
  host.sidecar.fleet!.machines = [member, other].map((identity) => ({ nodeId: identity.nodeId, credentialPath: resolveHostInstallPaths(hostEnv, identity.nodeId).credentialPath }));
  const proxy = loseReply ? new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (protocols) => [...protocols][0]! }) : undefined;
  if (proxy !== undefined) {
    await once(proxy, "listening", { signal });
    proxy.on("connection", (downstream, request) => {
      const upstream = new WebSocket(url, request.headers["sec-websocket-protocol"]!.split(",").map((value) => value.trim()));
      const queued: WebSocket.RawData[] = [];
      downstream.on("message", (data) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(data); else queued.push(data); });
      upstream.on("open", () => { for (const data of queued) upstream.send(data); });
      upstream.on("message", (data) => { if ((JSON.parse(decodeSocketText(data)) as { type: string }).type !== "connector.revoke.self.reply") downstream.send(data); });
      upstream.on("close", (code, reason) => downstream.close(code, reason));
      upstream.on("error", () => downstream.terminate()); downstream.on("close", () => upstream.terminate());
    });
  }
  const proxyAddress = proxy?.address();
  const memberUrl = proxyAddress !== undefined && proxyAddress !== null && typeof proxyAddress !== "string" ? `ws://127.0.0.1:${proxyAddress.port}/connector` : url;
  const config = buildMemberInstallConfig({ nodeId: "member", uplinkUrl: memberUrl, environment: memberEnv, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "scratch" });
  config.connector!.paths.stateRoot = join(root, "s");
  const processes: ChildProcess[] = []; const sockets: WebSocket[] = [];
  try {
    for (const path of [hostPaths.configPath, hostPaths.recordPath, memberPaths.configPath, memberPaths.recordPath, memberPaths.credentialPath, ...host.sidecar.fleet!.machines.map((row) => row.credentialPath)]) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    for (const identity of [member, other]) await writeFile(resolveHostInstallPaths(hostEnv, identity.nodeId).credentialPath, JSON.stringify(identity), { mode: 0o600 });
    await writeFile(memberPaths.credentialPath, JSON.stringify(member), { mode: 0o600 });
    await writeFile(hostPaths.configPath, serializeConfig(host, hostPaths.configPath), { mode: 0o600 });
    await writeFile(memberPaths.configPath, serializeConfig(config, memberPaths.configPath), { mode: 0o600 });
    const record = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    await writeFile(hostPaths.recordPath, JSON.stringify(record), { mode: 0o600 });
    await writeFile(memberPaths.recordPath, JSON.stringify({ ...record, member: { nodeId: "member", reviewResearchHostNodeId: "host", uplinkUrl: memberUrl, credentialPath: memberPaths.credentialPath, adopted: false } }), { mode: 0o600 });
    const sidecar = child("sidecar", hostEnv); processes.push(sidecar.process);
    let otherSocket: WebSocket | undefined;
    while (otherSocket === undefined) { try { otherSocket = await admitted(url, other.secret); } catch { assert.equal(sidecar.process.exitCode, null); signal.throwIfAborted(); } }
    sockets.push(otherSocket);
    const extra = await admitted(url, member.secret, false); sockets.push(extra);
    const extraClosed = once(extra, "close", { signal });
    const connector = child("connector", memberEnv); processes.push(connector.process);
    await connector.wait("connector admitted as node member");
    await connector.wait("dialling the sidecar");
    assert.ok(resolveSelfRevokeSocketPath(config.connector!.paths.stateRoot).length < 104);
    const cli = child("cli", memberEnv, ["revoke"]); processes.push(cli.process);
    assert.equal((await cli.exited)[0], loseReply ? 1 : 0, cli.output());
    assert.match(cli.output(), loseReply ? /Registry unconfirmed: member/u : /Registry revoked: member/u);
    assert.equal((await connector.exited)[0], 3, connector.output());
    assert.match(connector.output(), /sidecar closed this machine's leg as revoked/u);
    assert.equal((await extraClosed)[0], 4403);
    const disk = JSON.parse(await readFile(hostPaths.configPath, "utf8")) as { sidecar: { fleet: { machines: { nodeId: string }[] } } };
    assert.deepEqual(disk.sidecar.fleet.machines.map((row: { nodeId: string }) => row.nodeId), ["other"]);
    const heartbeat = frame(otherSocket, "connector.heartbeat.ack");
    otherSocket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "alive", sentAtMilliseconds: 1 })); await heartbeat;
    const redial = new WebSocket(url, [...machineSubprotocols(member.secret)]); sockets.push(redial); redial.on("error", () => undefined);
    const [, refusal] = await once(redial, "unexpected-response", { signal }) as [unknown, IncomingMessage];
    assert.equal(refusal.statusCode, 403); assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], "revoked"); redial.terminate();
    process.stdout.write(`cli=${loseReply ? "unconfirmed exit=1 reply-lost-after-commit" : "committed exit=0"} host-row=absent connector-exit=3 member-leg=4403 redial=revoked other=live\n`);
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const processChild of processes.reverse()) await stop(processChild);
    if (proxy !== undefined) await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}
