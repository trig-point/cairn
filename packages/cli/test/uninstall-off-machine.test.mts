import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER, MEMBER_TUNNEL_NAME_PLACEHOLDER, resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { PRODUCT_NAMES } from "@cairn/contract/config-values";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { markSnapshotKey } from "../src/snapshot-key-marker.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { domain, request, type Fixture, sandbox, uninstallContext, uninstall, put } from "./support/uninstall-fixture.mts";

void test("CAI-3156: uninstall names the snapshot deploy key and the Cloudflare tunnel, DNS records and Access application, never the tunnel secret", async () => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: Record<string, string> };
  const tunnelId = randomUUID();
  const recordedTunnelId = randomUUID();
  Object.assign(config.tunnel, { id: tunnelId, uplinkHostname: `browser.${domain}`, relayHostname: `relay.${domain}`, webhookHostname: `webhooks.${domain}` });
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  const secret = Buffer.alloc(32, 7).toString("base64");
  await put(join(fixture.paths.cairnState, "setup-cloudflare", request.nodeId, "intent.json"),
    JSON.stringify({ version: 1, accountId: "a".repeat(32), name: `cairn-${request.nodeId}`, secret, attempted: true, tunnelId: recordedTunnelId }));
  const snapshotKey = `ssh-ed25519 ${"B".repeat(68)} aidb-corpus deploy key`;
  const producer = resolveSnapshotProducerPaths(fixture.paths, process.platform);
  await put(producer.key, "Cairn-created private key\n");
  await put(producer.publicKey, `${snapshotKey}\n`);
  await markSnapshotKey(producer.key);
  const cloudflare = [
    `Delete this yourself: Cloudflare tunnel cairn-${request.nodeId} (${recordedTunnelId}), in Zero Trust > Networks > Tunnels.`,
    `Delete this yourself: Cloudflare tunnel ${config.tunnel.name} (${tunnelId}), in Zero Trust > Networks > Tunnels.`,
    `Delete this yourself: Cloudflare DNS record browser.${domain}, in the zone's DNS > Records.`,
    `Delete this yourself: Cloudflare DNS record relay.${domain}, in the zone's DNS > Records.`,
    `Delete this yourself: Cloudflare DNS record webhooks.${domain}, in the zone's DNS > Records.`,
    `Delete this yourself: Cloudflare Access application ${PRODUCT_NAMES.map((product) => `${product} (browser.${domain})`).join(" or ")}, in Zero Trust > Access > Applications.`,
  ];
  const manualCloudflareLines = (lines: string[]) => lines.filter(line => line.startsWith("Delete this yourself: Cloudflare "));
  const preview: string[] = [];
  const context = { ...uninstallContext(fixture), ask: () => {
    preview.push(...manualCloudflareLines(fixture.output));
    return Promise.resolve(true);
  } };
  assert.equal(await runUninstallCommand([], context), 0, fixture.output.join("\n"));
  assert.deepEqual(preview, cloudflare);
  const completedAt = fixture.output.indexOf("Cairn uninstall completed.");
  assert.ok(completedAt >= 0, fixture.output.join("\n"));
  assert.deepEqual(manualCloudflareLines(fixture.output.slice(0, completedAt)), cloudflare);
  assert.deepEqual(manualCloudflareLines(fixture.output.slice(completedAt + 1)), cloudflare);
  assert.ok(fixture.output.includes(`GitHub deploy key to delete manually: cairn-${request.nodeId}-snapshot (${snapshotKey}), repository tester/corpus, https://${BACKUP_GITHUB_SSH_HOST}/tester/corpus/settings/keys.`), fixture.output.join("\n"));
  assert.ok(!fixture.output.join("\n").includes(secret));
  await assert.rejects(lstat(join(fixture.paths.cairnState, "setup-cloudflare")), { code: "ENOENT" });
}));

void test("uninstall names a configured Cloudflare tunnel with no ID", async () => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: { name: string; id?: string } };
  delete config.tunnel.id;
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  const line = `Delete this yourself: Cloudflare tunnel ${config.tunnel.name}, in Zero Trust > Networks > Tunnels.`;
  const manager = fixture.launchctl.manager;
  const beforeRemove: number[] = [];
  assert.equal(await uninstall(fixture, { manager: { ...manager, remove: (...args) => {
    beforeRemove.push(fixture.output.filter(notice => notice === line).length);
    return manager.remove(...args);
  } } }), 0, fixture.output.join("\n"));
  assert.ok(beforeRemove.length > 0 && beforeRemove.every(count => count === 1), fixture.output.join("\n"));
  const completedAt = fixture.output.indexOf("Cairn uninstall completed.");
  assert.equal(fixture.output.filter(notice => notice === line).length, 2, fixture.output.join("\n"));
  assert.ok(completedAt >= 0 && fixture.output.lastIndexOf(line) > completedAt, fixture.output.join("\n"));
}));

void test("a recordless uninstall with nothing to remove prints each Cloudflare instruction once", async () => sandbox(async (fixture) => {
  const folder = join(fixture.paths.cairnState, "setup-cloudflare", "lost-node");
  const name = "cairn-lost-node";
  const id = randomUUID();
  await put(join(folder, "intent.json"), JSON.stringify({
    version: 1, accountId: "a".repeat(32), name, secret: Buffer.alloc(32).toString("base64"), attempted: true, tunnelId: id,
  }));
  await put(join(folder, ".git"), "gitdir: kept checkout\n");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  await assert.rejects(lstat(fixture.paths.recordPath), { code: "ENOENT" });
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), fixture.output.join("\n"));
  assert.deepEqual(fixture.output.filter(line => line.startsWith("Delete this yourself: Cloudflare ")), [
    `Delete this yourself: Cloudflare tunnel ${name} (${id}), in Zero Trust > Networks > Tunnels.`,
    "Delete this yourself: Cloudflare DNS records pointing to the tunnel, in the zone's DNS > Records.",
    `Delete this yourself: Cloudflare Access application named ${PRODUCT_NAMES.map((product) => `${product} (<browser hostname>)`).join(" or ")}, in Zero Trust > Access > Applications.`,
  ]);
}));

void test("uninstall prefers the configured tunnel ID when the same tunnel intent is unreadable", async () => sandbox(async (fixture) => {
  const name = `cairn-${request.nodeId}`;
  const id = randomUUID();
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: Record<string, string> };
  Object.assign(config.tunnel, { name, id });
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  await put(join(fixture.paths.cairnState, "setup-cloudflare", request.nodeId, "intent.json"), "{ not json");
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.deepEqual(fixture.output.filter(line => line.startsWith(`Delete this yourself: Cloudflare tunnel ${name}`)), [
    `Delete this yourself: Cloudflare tunnel ${name} (${id}), in Zero Trust > Networks > Tunnels.`,
  ]);
}));

void test("uninstall omits the member tunnel placeholder", async () => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: { name: string } };
  config.tunnel = { name: MEMBER_TUNNEL_NAME_PLACEHOLDER };
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.some(line => line.includes("Uninstall requires --yes")), fixture.output.join("\n"));
  assert.ok(!fixture.output.some(line => line.startsWith("Delete this yourself: Cloudflare tunnel ")), fixture.output.join("\n"));
}));

void test("local host uninstall prints no Cloudflare notices and omits absent cloudflared.yml, regardless of tunnel.name", async () => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { sidecar: { hostMode?: string; access?: unknown }; tunnel: { name: string } };
  config.sidecar.hostMode = "local";
  delete config.sidecar.access;
  config.tunnel = { name: "custom-local-tunnel-name" };
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.equal(fixture.output.some(line => line.startsWith("Delete this yourself: Cloudflare ")), false, fixture.output.join("\n"));
  assert.equal(fixture.output.some(line => line.includes("cloudflared.yml")), false, fixture.output.join("\n"));
}));

void test("web-address host uninstall still prints Cloudflare notices even when tunnel.name matches the local placeholder", async () => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: { name: string } };
  config.tunnel = { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER };
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Delete this yourself: Cloudflare tunnel ${LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER}, in Zero Trust > Networks > Tunnels.`), fixture.output.join("\n"));
}));

void test("CAI-3156: uninstall names the Cloudflare tunnel after completion when its intent is unreadable", async () => sandbox(async (fixture) => {
  const intent = join(fixture.paths.cairnState, "setup-cloudflare", "lost-node", "intent.json");
  await put(intent, "{ not json");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const line = `Delete this yourself: Cloudflare tunnel cairn-lost-node (ID unavailable from ${intent}), in Zero Trust > Networks > Tunnels.`;
  const completedAt = fixture.output.indexOf("Cairn uninstall completed.");
  assert.ok(completedAt >= 0, fixture.output.join("\n"));
  assert.ok(fixture.output.slice(completedAt + 1).includes(line), fixture.output.join("\n"));
  await assert.rejects(lstat(intent), { code: "ENOENT" });
}));

/** Points the host config's tunnel at a credentials file, as `--tunnel-credentials-file` does; `bytes` undefined leaves it missing. */
async function useTunnelCredentials(fixture: Fixture, path: string, bytes: string | undefined) {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: Record<string, string> };
  Object.assign(config.tunnel, { id: randomUUID(), credentialsFile: path });
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  if (bytes !== undefined) await put(path, bytes);
}

const secretLine = (path: string, platform: "darwin" | "win32") => `Left ${path}: it holds the Cloudflare tunnel secret. Remove it with: ${platform === "win32"
  ? `Remove-Item -LiteralPath '${path}' -Force` : `rm '${path}'`}`;

void test("CAI-3186: a tunnel credentials file outside Cairn's folders is named as the tunnel secret in the preview and the run, and kept", async () => sandbox(async (fixture) => {
  const path = join(fixture.root, "gw-replica", "tunnel", "502ed568-credentials.json");
  await useTunnelCredentials(fixture, path, "{\"TunnelSecret\":\"synthetic\"}\n");
  assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(secretLine(path, "darwin")), fixture.output.join("\n"));
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(secretLine(path, "darwin")), fixture.output.join("\n"));
  assert.equal(await readFile(path, "utf8"), "{\"TunnelSecret\":\"synthetic\"}\n");
}));

await finishTests();
