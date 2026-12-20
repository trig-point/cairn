#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { renderTunnelConfig } from "../src/host-install-config.ts";
import { cloudflareTunnel } from "../src/setup/cloudflare-tunnel.ts";
import { checkCloudflareAccount } from "../src/setup/cloudflare-account.ts";
import { createCloudflareClient, readCloudflareToken, record, type CloudflareClient } from "../src/setup/cloudflare-client.ts";
import { tunnelFiles, validIntent, tunnelId } from "../src/setup/cloudflare-tunnel-files.ts";
import { emitHelperRun } from "../src/command-telemetry.ts";

function recordResponse(path: string, method: string, body: unknown): void {
  if (!record(body) || typeof body.success !== "boolean") return;
  const fields = ["id", "account_tag", "name", "config_src", "deleted_at", "created_at", "status", "client_id", "client_version", "colo_name"];
  const select = (value: unknown) => record(value) ? Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]])) : null;
  const result = Array.isArray(body.result) ? body.result.map(select) : select(body.result);
  process.stdout.write(`${JSON.stringify({ fixture: { path, method, response: { success: body.success, errors: [], messages: [], result } } })}\n`);
}
async function main(): Promise<number> {
  const [tokenFile, accountId, nodeId, hostname, cloudflared, extra] = process.argv.slice(2);
  if (process.platform !== "darwin" || !tokenFile || !accountId || !nodeId?.startsWith("setup-test-") || !hostname?.startsWith("setup-test-") || !cloudflared || extra !== undefined) throw new Error("Pass the token file, account, test node, test hostname and cloudflared path on the M1.");
  const token = await readCloudflareToken(tokenFile);
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-tunnel-smoke-")));
  let createdId: string | undefined;
  const client = createCloudflareClient(token, async (input, options) => {
    const response = await fetch(input, options);
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path.includes("/cfd_tunnel") && !path.endsWith("/token") && response.ok) recordResponse(path, options?.method ?? "GET", await response.clone().json());
    if (options?.method === "POST" && response.ok) {
      const body: unknown = await response.clone().json();
      if (record(body) && body.success === true && record(body.result) && tunnelId(body.result.id) && body.result.name === `cairn-${nodeId}` && body.result.account_tag === accountId) createdId = body.result.id;
    }
    return response;
  }); token.fill(0);
  let exitCode = 1;
  try {
    const account = await checkCloudflareAccount(client, accountId);
    if (account.state !== "done-and-ours") throw new Error("account");
    process.stdout.write(`${JSON.stringify({ account: account.value })}\n`);
    const session = cloudflareTunnel({ client, accountId, nodeId, directory: join(root, "tunnel"), platform: process.platform });
    if ((await session.check()).state !== "absent") throw new Error("existing tunnel");
    const result = await session.create();
    if (result.state !== "done-and-ours") throw new Error("unresolved tunnel");
    createdId = result.value.tunnelId;
    process.stdout.write(`${JSON.stringify(result.value)}\n`);
    const config = buildHostInstallConfig({ nodeId, browserOrigin: `https://${hostname}`, uplinkHostname: hostname.replace("setup-test-", "setup-test-uplink-"), tunnelName: `cairn-${nodeId}`, reviewResearchHostNodeId: nodeId, environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn-smoke" });
    config.tunnel.id = createdId; config.tunnel.credentialsFile = result.value.credentialsPath;
    const text = renderTunnelConfig(config);
    if (!text) throw new Error("tunnel config");
    const configPath = join(root, "cloudflared.yml");
    await writeFile(configPath, text, { mode: 0o600 });
    await connected(cloudflared, configPath, async () => {
      const connections = await client.request(`/accounts/${accountId}/cfd_tunnel/${createdId}/connections`);
      if (!Array.isArray(connections.result) || connections.result.length === 0) throw new Error("no connections");
      process.stdout.write(`${JSON.stringify({ connected: true, connections: connections.result.length })}\n`);
    });
    exitCode = 0;
  } catch { process.stderr.write("Tunnel connection proof failed.\n"); }
  finally {
    if (!await cleanupTunnelSmoke(client, root, accountId, nodeId, createdId)) exitCode = 1;
    client.dispose();
  }
  return exitCode;
}
export async function cleanupTunnelSmoke(client: CloudflareClient, root: string, accountId: string, nodeId: string, createdId: string | undefined): Promise<boolean> {
  try {
    if (createdId) {
      await client.request(`/accounts/${accountId}/cfd_tunnel/${createdId}`, { method: "DELETE" });
      const remaining = await client.list(`/accounts/${accountId}/cfd_tunnel?name=${encodeURIComponent(`cairn-${nodeId}`)}&is_deleted=false`);
      if (remaining.some((item) => !record(item) || item.id === createdId)) throw new Error("tunnel cleanup unconfirmed");
      process.stdout.write(`${JSON.stringify({ deletedTunnelId: createdId, deletionConfirmed: true })}\n`);
    }
    const intent = await tunnelFiles(join(root, "tunnel"), process.platform).read(join(root, "tunnel", "intent.json"));
    if (createdId === undefined && validIntent(intent) && intent.attempted) throw new Error("unresolved create");
    await rm(root, { recursive: true, force: true });
    return true;
  } catch {
    process.stderr.write(`Cleanup unresolved; private state retained at ${root}.\n`);
    return false;
  }
}
async function connected(program: string, configPath: string, verify: () => Promise<void>): Promise<void> {
  const child = spawn(program, ["tunnel", "--config", configPath, "--no-autoupdate", "run"], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let output = "";
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(() => ready.reject(new Error("cloudflared did not connect")), 60_000);
  const inspect = (bytes: Buffer) => {
    output = `${output}${bytes.toString()}`.slice(-16_384);
    if (output.includes("Registered tunnel connection")) {
      process.stdout.write("cloudflared: Registered tunnel connection\n"); ready.resolve();
    }
  };
  child.stdout.on("data", inspect); child.stderr.on("data", inspect);
  child.once("error", () => ready.reject(new Error("cannot start cloudflared")));
  child.once("exit", () => ready.reject(new Error("cloudflared exited before connection")));
  try { await ready.promise; await verify(); }
  finally {
    clearTimeout(timer); child.kill("SIGTERM");
    const shutdown = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { await exited; } finally { clearTimeout(shutdown); }
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try { exitCode = await main(); }
  catch { process.stderr.write("Tunnel smoke could not finish.\n"); }
  finally { process.exitCode = exitCode; await emitHelperRun("setup-cloudflare-tunnel.mts", started, exitCode, process.env); }
}
