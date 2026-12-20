import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { markSnapshotKey } from "../src/snapshot-key-marker.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/uninstall-off-machine.ts";
import "../src/herdr-signing/mac-tools.ts";
import "../src/install-shared-types.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-plan.ts";
import "../src/uninstall-mux.ts";
import "../src/uninstall-legacy-corpus.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/uninstall-bootstrap.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/uninstall-services.ts";
import "../src/outside-command.ts";
import "../src/setup-command-runner.ts";
import "../src/uninstall-command.ts";
import "../src/uninstall-receipt.ts";
import { domain, request, type Fixture, sandbox, uninstallContext, uninstall, put } from "./support/uninstall-fixture.mts";

void test("CAI-3156: uninstall names the snapshot deploy key and the Cloudflare tunnel, DNS records and Access application, never the tunnel secret", async () => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: Record<string, string> };
  const tunnelId = randomUUID();
  const recordedTunnelId = randomUUID();
  Object.assign(config.tunnel, { id: tunnelId, relayHostname: `relay.${domain}`, webhookHostname: `webhooks.${domain}` });
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  const secret = Buffer.alloc(32, 7).toString("base64");
  await put(join(fixture.paths.cairnState, "setup-cloudflare", request.nodeId, "intent.json"),
    JSON.stringify({ version: 1, accountId: "a".repeat(32), name: `cairn-${request.nodeId}`, secret, attempted: true, tunnelId: recordedTunnelId }));
  const snapshotKey = `ssh-ed25519 ${"B".repeat(68)} aidb-corpus deploy key`;
  const producer = resolveSnapshotProducerPaths(fixture.paths, process.platform);
  await put(producer.key, "Cairn-created private key\n");
  await put(producer.publicKey, `${snapshotKey}\n`);
  await markSnapshotKey(producer.key);
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const line of [
    `GitHub deploy key to delete manually: cairn-${request.nodeId}-snapshot (${snapshotKey}), repository tester/corpus, https://${BACKUP_GITHUB_SSH_HOST}/tester/corpus/settings/keys.`,
    `Cloudflare tunnel to delete: cairn-${request.nodeId} (${recordedTunnelId}), in Zero Trust > Networks > Tunnels.`,
    `Cloudflare tunnel to delete: ${config.tunnel.name} (${tunnelId}), in Zero Trust > Networks > Tunnels.`,
    `Cloudflare DNS record to delete: relay.${domain}, in the zone's DNS > Records.`,
    `Cloudflare DNS record to delete: webhooks.${domain}, in the zone's DNS > Records.`,
    `Cloudflare Access application to delete: Cairn (browser.${domain}), in Zero Trust > Access > Applications.`,
  ]) assert.ok(fixture.output.includes(line), `${line}\n${fixture.output.join("\n")}`);
  assert.ok(!fixture.output.join("\n").includes(secret));
  await assert.rejects(lstat(join(fixture.paths.cairnState, "setup-cloudflare")), { code: "ENOENT" });
}));

void test("CAI-3156: an unreadable tunnel intent is named as undetermined before it is removed, never skipped", async () => sandbox(async (fixture) => {
  const intent = join(fixture.paths.cairnState, "setup-cloudflare", "lost-node", "intent.json");
  await put(intent, "{ not json");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const line = `Cloudflare tunnel could not be determined from ${intent}; delete the cairn-lost-node tunnel in Zero Trust > Networks > Tunnels.`;
  assert.ok(fixture.output.includes(line), fixture.output.join("\n"));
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
