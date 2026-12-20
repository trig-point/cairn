#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { SecretValue } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { createLaunchdServiceManager, planeServiceSpecs } from "@cairn/host-service";
import { capturedInboxZeroWebhookPayload } from "../test/support/inbox-zero-webhook.captured.fixture.mts";


const tokenFile = process.argv[2];
if (tokenFile === undefined) throw new Error("publisher token file path required");
assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
const token = new SecretValue((await readFile(tokenFile, "utf8")).trim());
assert.ok(token.reveal().length >= 16);
const serverUrl = process.argv[3];
if (serverUrl === undefined) throw new Error("ntfy HTTPS server URL required");
assert.equal(new URL(serverUrl).protocol, "https:");
const signal = AbortSignal.timeout(60_000);
const probeId = randomUUID();
const probeBody = JSON.stringify({ topic: "glasses", title: "CAI-2344 smoke", message: `Deduplication probe ${probeId}` });
const probe: Array<{ status: number; id: string }> = [];
for (let attempt = 0; attempt < 2; attempt += 1) {
  const response: Response = await fetch(serverUrl, { method: "POST", signal, redirect: "error",
    headers: { Authorization: `Bearer ${token.reveal()}`, "Content-Type": "application/json", "Idempotency-Key": probeId }, body: probeBody });
  assert.equal(response.status, 200);
  const body: unknown = await response.json();
  assert.ok(typeof body === "object" && body !== null && "id" in body && typeof body.id === "string");
  probe.push({ status: response.status, id: body.id });
}
console.log(JSON.stringify({ probe: "identical JSON and Idempotency-Key", publishes: probe, deduplicated: probe[0]!.id === probe[1]!.id }));

const root = await mkdtemp(join(tmpdir(), "cairn-notify-real-service-"));
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
const lan = Object.values(networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal
  && /^10\.|^192\.168\.|^172\.(1[6-9]|2[0-9]|3[01])\./u.test(address.address))?.address;
if (lan === undefined) throw new Error("private LAN address unavailable");
const port = await unusedPort(lan);
const secret = randomBytes(32).toString("hex");
const stateDirectory = join(root, "notifications");
const configPath = join(environment.XDG_CONFIG_HOME, "cairn", "config.json");
const label = `test.cairn.notify.real.${process.pid}.${randomUUID()}`;
const target = { kind: "launchd" as const, label };
const manager = createLaunchdServiceManager({ agentsDirectory: join(root, "agents") });
let registered = false;
try {
  const input = buildHostInstallConfig({ nodeId: "notification-smoke", browserOrigin: "http://localhost", uplinkHostname: "uplink.example.test",
    tunnelName: "smoke", reviewResearchHostNodeId: "notification-smoke", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "unused" });
  input.notifications = { hostNodeId: "notification-smoke", bindHost: lan, port,
    ntfy: { serverUrl, topic: "glasses", token: token.reveal() }, sources: { email: secret }, stateDirectory };
  await mkdir(dirname(configPath), { recursive: true }); await mkdir(environment.HOME, { recursive: true });
  await writeFile(configPath, serializeConfig(input, configPath), { mode: 0o600 });
  const spec = planeServiceSpecs({ targets: { sidecar: { kind: "launchd", label: "unused.sidecar" }, tunnel: { kind: "launchd", label: "unused.tunnel" }, notify: target },
    nodeProgram: process.execPath, repositoryRoot, homeDirectory: environment.HOME, configHome: environment.XDG_CONFIG_HOME, stateHome: environment.XDG_STATE_HOME,
    logDirectory: root, tunnel: { program: process.execPath, configPath, name: "unused" } }).notify!;
  const registration = await manager.register(spec);
  assert.equal(registration.outcome, "registered", JSON.stringify(registration)); registered = true;
  const origin = `http://${lan}:${port}/webhooks/email`;
  await eventually(async () => (await fetch(origin, { method: "POST", body: "unsigned", signal })).status === 401);
  const send = () => fetch(origin, { method: "POST", signal, headers: { "X-Webhook-Secret": secret, "Content-Type": "application/json" }, body: JSON.stringify(capturedInboxZeroWebhookPayload) });
  assert.equal((await send()).status, 202); assert.equal((await send()).status, 409);
  let receipt: { status: number; messageId: string } | undefined;
  await eventually(() => {
    const database = new DatabaseSync(join(stateDirectory, "notifications.db"), { readOnly: true });
    try {
      const row = database.prepare("SELECT status, messageId FROM receipts").get();
      if (row !== undefined && typeof row.status === "number" && typeof row.messageId === "string") receipt = { status: row.status, messageId: row.messageId };
      return Promise.resolve(receipt !== undefined);
    } finally { database.close(); }
  });
  assert.equal(receipt?.status, 200);
  console.log(JSON.stringify({ workerService: label, queued: 202, repeatedSourceId: 409, ntfyAccepted: receipt, displayedOnPhone: "pending-operator" }));
} finally {
  if (registered) {
    const removal = await manager.remove(target); assert.equal(removal.outcome, "removed", JSON.stringify(removal));
    assert.equal((await manager.inspect(target)).status, "absent");
  }
  await rm(root, { recursive: true, force: true });
}

async function unusedPort(host: string): Promise<number> {
  const server = createServer(); server.listen(0, host); await once(server, "listening", { signal });
  const address = server.address(); assert.ok(address !== null && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve())); return address.port;
}

async function eventually(condition: () => Promise<boolean>): Promise<void> {
  while (!signal.aborted) {
    try { if (await condition()) return; } catch { /* The next response or receipt decides startup. */ }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("real notification smoke observation ceiling reached");
}
