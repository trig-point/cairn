#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { configSchema } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX } from "@cairn/contract";
import { createLaunchdServiceManager, planeServiceSpecs } from "@cairn/host-service";
import { composeSidecar } from "@cairn/sidecar";
import { NOTIFICATION_LIMITS as limits } from "../src/limits.ts";
import { event } from "../test/support.mts";
import { capturedInboxZeroWebhookPayload } from "../test/support/inbox-zero-webhook.captured.fixture.mts";


const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const root = await mkdtemp(join(tmpdir(), "cairn-notify-fault-smoke-"));
const signal = AbortSignal.timeout(60_000);
const lan = Object.values(networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal && /^10\.|^192\.168\.|^172\.(1[6-9]|2[0-9]|3[01])\./u.test(address.address))?.address;
if (lan === undefined) throw new Error("private LAN address unavailable");
const workerPort = await unusedPort(lan);
const secret = randomBytes(32).toString("hex");
const rulesSecret = randomBytes(32).toString("hex");
const publisherToken = randomBytes(32).toString("hex");
const browserToken = randomBytes(32).toString("hex");
const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
const stateDirectory = join(root, "notification-state");
const label = `test.cairn.notify.${process.pid}.${randomUUID()}`;
const target = { kind: "launchd" as const, label };
const manager = createLaunchdServiceManager({ agentsDirectory: join(root, "agents") });
let ntfyMode: "500" | "timeout" | "accepted" = "500";
let publishes = 0;
const requestObserved: Array<() => void> = [];
const tlsDirectory = join(root, "tls");
await mkdir(tlsDirectory, { recursive: true });
const keyPath = join(tlsDirectory, "key.pem");
const certificatePath = join(tlsDirectory, "cert.pem");
const certificate = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
  "-out", certificatePath, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { encoding: "utf8", windowsHide: true });
assert.equal(certificate.status, 0, "local TLS fixture creation failed");
const ntfy = createHttpsServer({ key: await readFile(keyPath), cert: await readFile(certificatePath) }, (request, response) => {
  assert.equal(request.headers.authorization, `Bearer ${publisherToken}`);
  request.resume();
  request.on("end", () => {
    publishes += 1;
    for (const resolve of requestObserved.splice(0)) resolve();
    if (ntfyMode === "timeout") return;
    response.writeHead(ntfyMode === "500" ? 500 : 200, { "Content-Type": "application/json" });
    response.end(ntfyMode === "500" ? "private ntfy response body" : JSON.stringify({ id: `accepted_${publishes}` }));
  });
});
ntfy.listen(0, "127.0.0.1");
await once(ntfy, "listening", { signal });
const ntfyAddress = ntfy.address();
assert.ok(ntfyAddress !== null && typeof ntfyAddress !== "string");
const input = buildHostInstallConfig({ nodeId: "notification-smoke", browserOrigin: "http://localhost", uplinkHostname: "uplink.example.test", tunnelName: "smoke",
  reviewResearchHostNodeId: "notification-smoke", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "smoke.connector" });
input.sidecar = { ...input.sidecar, authToken: browserToken, port: 0, fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: 0 } } };
input.notifications = { hostNodeId: "notification-smoke", bindHost: lan, port: workerPort,
  ntfy: { serverUrl: `https://localhost:${ntfyAddress.port}`, topic: "glasses", token: publisherToken }, sources: { email: secret, slack: rulesSecret }, stateDirectory };
const configPath = join(environment.XDG_CONFIG_HOME, "cairn", "config.json");
await mkdir(dirname(configPath), { recursive: true });
await mkdir(environment.HOME, { recursive: true });
await writeFile(configPath, serializeConfig(input, configPath), { mode: 0o600 });
const sidecar = await composeSidecar(configSchema.parse(input));
const sidecarPid = process.pid;
let socket: WebSocket | undefined;
let registered = false;
const evidence: unknown[] = [];
try {
  const plane = planeServiceSpecs({ targets: { sidecar: { kind: "launchd", label: "smoke.sidecar" }, tunnel: { kind: "launchd", label: "smoke.tunnel" }, notify: target },
    nodeProgram: process.execPath, repositoryRoot, homeDirectory: environment.HOME, configHome: environment.XDG_CONFIG_HOME, stateHome: environment.XDG_STATE_HOME,
    logDirectory: root, tunnel: { program: process.execPath, configPath: configPath, name: "unused" } });
  const spec = { ...plane.notify!, arguments: ["--disable-warning=ExperimentalWarning", "--import", fileURLToPath(new URL("trust-local-ca.mts", import.meta.url)),
    ...plane.notify!.arguments, "--notification-smoke-ca", certificatePath] };
  const registration = await manager.register(spec);
  assert.equal(registration.outcome, "registered", JSON.stringify(registration)); registered = true;
  await eventually(async () => {
    const response = await fetch(`http://${lan}:${workerPort}/webhooks/email`, { method: "POST", body: "invalid", signal });
    return response.status === 401;
  });
  socket = new WebSocket(`ws://127.0.0.1:${sidecar.address.port}/ws`, [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(browserToken).toString("base64url")}`], { origin: "http://localhost" });
  socket.on("error", () => undefined);
  await once(socket, "open", { signal });
  const helloId = randomUUID();
  const helloAck = waitMessage(socket, (message) => message.type === "hello.ack" && message.requestId === helloId);
  socket.send(JSON.stringify({ type: "hello", requestId: helloId, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] }));
  await helloAck;
  await planeCheck("baseline");
  const before = queueRows();
  for (const auth of [undefined, "wrong"]) {
    const response = await webhook(inboxEnvelope(), auth);
    assert.equal(response.status, 401);
  }
  assert.deepEqual(queueRows(), before); assert.equal(publishes, 0);
  evidence.push({ guard: "authorization", unauthorized: 401, queueWrites: 0, ntfyPosts: 0 }); await planeCheck("unauthorized");
  const malformedEnvelope = JSON.stringify({ ...capturedInboxZeroWebhookPayload,
    email: { ...capturedInboxZeroWebhookPayload.email, messageId: 42 } });
  const oversizedEnvelope = JSON.stringify({ ...capturedInboxZeroWebhookPayload,
    email: { ...capturedInboxZeroWebhookPayload.email, subject: "x".repeat(limits.bodyBytes) } });
  assert.equal((await webhook(malformedEnvelope, secret)).status, 400);
  assert.equal((await webhook(oversizedEnvelope, secret)).status, 413);
  assert.deepEqual(queueRows(), before); evidence.push({ guard: "body", malformed: 400, oversized: 413, queueWrites: 0 }); await planeCheck("malformed-and-oversized");
  const disconnected = connect(workerPort, lan); disconnected.on("error", () => undefined);
  await once(disconnected, "connect", { signal });
  disconnected.write(headers(100) + "{"); disconnected.destroy(); await once(disconnected, "close", { signal });
  const stalled = connect(workerPort, lan); stalled.on("error", () => undefined);
  await once(stalled, "connect", { signal });
  stalled.write(headers(100)); await once(stalled, "close", { signal });
  assert.deepEqual(queueRows(), before); evidence.push({ guard: "request-duration", disconnectedAndStalled: "closed", queueWrites: 0 }); await planeCheck("source-disconnect-and-stall");
  const observed = nextPublish();
  assert.equal((await webhook(inboxEnvelope("refused"), secret)).status, 202);
  await observed;
  await eventually(async () => (await readLog()).some((entry) => entry.status === 500 && entry.decision === "retry"));
  assert.equal(queueRows().receipts, 0); evidence.push({ guard: "ntfy-refusal", status: 500, logged: "retry", receipts: 0 }); await planeCheck("ntfy-500");
  ntfyMode = "timeout";
  await eventually(async () => (await readLog()).some((entry) => entry.status === "timeout"));
  assert.equal(queueRows().receipts, 0); evidence.push({ guard: "ntfy-timeout", logged: "timeout", receipts: 0 }); await planeCheck("ntfy-timeout");
  const replacement = await manager.replace(spec); assert.equal(replacement.outcome, "replaced", JSON.stringify(replacement));
  await eventually(async () => (await webhook(inboxEnvelope("refused"), secret)).status === 409);
  evidence.push({ guard: "worker-restart", duplicate: 409, singleton: "one service target" }); await planeCheck("worker-restart");
  ntfyMode = "accepted";
  await eventually(() => Promise.resolve(queueRows().receipts > 0));
  assert.equal(queueRows().queued, 0); await planeCheck("recovered");
  const acceptedBefore = publishes;
  for (const [index, input] of [event({ source: "slack" }), event({ source: "slack", kind: "mention" }), event({ source: "slack", kind: "direct", senderIsVip: true }), event({ source: "slack", kind: "keyword" })].entries()) {
    const body = JSON.stringify({ ...input, sourceId: `accepted-rule-${index}` });
    assert.equal((await webhook(body, rulesSecret, "slack")).status, 202);
    assert.equal((await webhook(body, rulesSecret, "slack")).status, 409);
  }
  for (const input of [event({ source: "slack", kind: "direct" }), event({ source: "slack", kind: "direct", newsletter: true })]) {
    assert.equal((await webhook(JSON.stringify(input), rulesSecret, "slack")).status, 422);
  }
  await eventually(() => Promise.resolve(queueRows().queued === 0));
  assert.equal(publishes - acceptedBefore, 4);
  evidence.push({ guard: "rules-and-duplicates", acceptedRules: 4, ntfyPosts: 4, repeatedSourceId: 409, drops: 422 });
  await planeCheck("rules-and-duplicates");
  const logs = await readLog();
  const logText = JSON.stringify(logs);
  for (const privateValue of [secret, publisherToken, event().body, event().title, "private ntfy response body", "{malformed"]) assert.ok(!logText.includes(privateValue));
  evidence.push({ guard: "redaction", fields: ["source", "decision", "attempt", "status"], privateValues: "absent" });
  console.log(JSON.stringify({ result: "passed", sidecarPid, workerService: label, evidence }, null, 2));
} finally {
  socket?.terminate();
  if (registered) {
    const removal = await manager.remove(target); assert.equal(removal.outcome, "removed", JSON.stringify(removal));
    assert.equal((await manager.inspect(target)).status, "absent");
  }
  await sidecar.close();
  ntfy.closeAllConnections(); await new Promise<void>((resolve) => ntfy.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}

async function planeCheck(stage: string): Promise<void> {
  assert.equal(process.pid, sidecarPid);
  assert.equal((await fetch(`http://127.0.0.1:${sidecar.address.port}/healthz`, { signal })).status, 200);
  assert.ok(socket !== undefined);
  assert.equal(socket.readyState, WebSocket.OPEN);
  const ack = waitMessage(socket, (message) => message.type === "agent.feed.status");
  socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "smoke-feed" }));
  await ack;
  evidence.push({ stage, sidecarPid, http: 200, websocket: "agent.feed.status" });
}

async function waitMessage(browser: WebSocket, matches: (message: { type?: string; requestId?: string }) => boolean): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const abort = () => { browser.removeListener("message", read); reject(new Error("WebSocket evidence ceiling reached")); };
    const read = (bytes: WebSocket.RawData) => {
      const text = Array.isArray(bytes) ? Buffer.concat(bytes).toString("utf8")
        : bytes instanceof ArrayBuffer ? Buffer.from(bytes).toString("utf8") : bytes.toString("utf8");
      const message = JSON.parse(text) as { type?: string; requestId?: string };
      if (matches(message)) { browser.removeListener("message", read); signal.removeEventListener("abort", abort); resolve(); }
    };
    browser.on("message", read); signal.addEventListener("abort", abort, { once: true });
  });
}

async function unusedPort(host: string): Promise<number> {
  const server = createTcpServer(); server.listen(0, host); await once(server, "listening", { signal });
  const address = server.address(); assert.ok(address !== null && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}

function headers(length: number): string {
  return `POST /webhooks/email HTTP/1.1\r\nHost: localhost\r\nX-Webhook-Secret: ${secret}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;
}

function webhook(body: string, credential: string | undefined, source: "email" | "slack" = "email"): Promise<Response> {
  const headers = source === "email"
    ? credential === undefined ? {} : { "X-Webhook-Secret": credential }
    : credential === undefined ? {} : { Authorization: `Bearer ${credential}` };
  return fetch(`http://${lan}:${workerPort}/webhooks/${source}`, { method: "POST", headers: {
    "Content-Type": "application/json", ...headers,
  }, body, signal });
}

function inboxEnvelope(messageId: string = randomUUID()): string {
  return JSON.stringify({ ...capturedInboxZeroWebhookPayload,
    email: { ...capturedInboxZeroWebhookPayload.email, messageId, headerMessageId: `<${messageId}@invalid>` } });
}

function nextPublish(): Promise<void> {
  return new Promise((resolve) => { requestObserved.push(resolve); });
}

function queueRows(): Readonly<{ queued: number; duplicates: number; receipts: number }> {
  const database = new DatabaseSync(join(stateDirectory, "notifications.db"), { readOnly: true });
  try {
    return { queued: Number(database.prepare("SELECT COUNT(*) AS total FROM queue").get()?.total),
      duplicates: Number(database.prepare("SELECT COUNT(*) AS total FROM duplicates").get()?.total),
      receipts: Number(database.prepare("SELECT COUNT(*) AS total FROM receipts").get()?.total) };
  } finally { database.close(); }
}

async function readLog(): Promise<readonly { decision?: string; status?: string | number }[]> {
  return (await readFile(join(stateDirectory, "notifications.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { decision?: string; status?: string | number });
}

async function eventually(condition: () => Promise<boolean>): Promise<void> {
  while (!signal.aborted) {
    try { if (await condition()) return; } catch { /* The next observation decides whether startup completed. */ }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("notification smoke observation ceiling reached");
}
