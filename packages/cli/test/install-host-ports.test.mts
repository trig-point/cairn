import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfigInput } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import type { HostInstallRequest } from "../src/install-host.ts";
import { prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
const DOMAIN = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node", overwrite: false };
const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: false };
type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; paths: ReturnType<typeof resolveHostInstallPaths> };

async function sandbox(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-host-ports-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } };
    const fixture = await prepareHostFixture(context);
    await body({ ...fixture, root, paths: resolveHostInstallPaths(context.environment, request.nodeId) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function rawConfig(fixture: Fixture): Promise<CairnConfigInput> {
  return JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as CairnConfigInput;
}
async function installed(fixture: Fixture, input: HostInstallRequest = request): Promise<void> {
  const outcome = await runInstall(input, fixture.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
}
async function refused(fixture: Fixture, input: HostInstallRequest, reason: RegExp): Promise<void> {
  const outcome = await runInstall(input, fixture.context);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", reason);
}
async function withTunnel(fixture: Fixture, input: HostInstallRequest): Promise<HostInstallRequest> {
  const credentials = join(fixture.root, "tunnel.json");
  await writeFile(credentials, "");
  return { ...input, tunnelId: randomUUID(), tunnelCredentialsFile: credentials };
}

void test("a fresh host install with no port flags writes today's ports", async () => sandbox(async (fixture) => {
  await installed(fixture, await withTunnel(fixture, request));
  const config = await rawConfig(fixture);
  assert.equal(config.sidecar.port, 8420);
  assert.equal(config.daemon.baseUrl, "http://127.0.0.1:8420");
  assert.deepEqual(config.sidecar.fleet?.uplink, { bindHost: "127.0.0.1", port: 8422 });
  assert.equal(config.connector?.uplink.url, "ws://127.0.0.1:8422/connector");
  assert.equal(config.connector?.uplink.port, 8422);
  const tunnel = await readFile(fixture.paths.tunnelConfigPath, "utf8");
  assert.ok(tunnel.includes("service: http://127.0.0.1:8420\n") && tunnel.includes("service: http://127.0.0.1:8422\n"), tunnel);
}));

void test("chosen ports reach the config and the tunnel ingress, and survive reruns with and without --overwrite", async () => sandbox(async (fixture) => {
  await installed(fixture, await withTunnel(fixture, { ...request, sidecarPort: 18420, uplinkPort: 18422 }));
  for (const overwrite of [false, true]) {
    await installed(fixture, { ...rerun, overwrite });
    const config = await rawConfig(fixture);
    assert.equal(config.sidecar.port, 18420, `overwrite=${String(overwrite)}`);
    assert.equal(config.daemon.baseUrl, "http://127.0.0.1:18420");
    assert.deepEqual(config.sidecar.fleet?.uplink, { bindHost: "127.0.0.1", port: 18422 });
    assert.equal(config.connector?.uplink.url, "ws://127.0.0.1:18422/connector");
    assert.equal(config.connector?.uplink.port, 18422);
    const tunnel = await readFile(fixture.paths.tunnelConfigPath, "utf8");
    assert.ok(tunnel.includes("service: http://127.0.0.1:18420\n") && tunnel.includes("service: http://127.0.0.1:18422\n"), tunnel);
  }
}));

void test("changing a saved port needs --overwrite, and a refusal changes no byte", async () => sandbox(async (fixture) => {
  await installed(fixture, { ...request, sidecarPort: 18420 });
  const before = await treeBytes(fixture.root);
  await refused(fixture, { ...rerun, sidecarPort: 18430 }, /sidecar\.port requires --overwrite/u);
  await refused(fixture, { ...rerun, uplinkPort: 18432 }, /sidecar\.fleet\.uplink requires --overwrite/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
  await installed(fixture, { ...rerun, sidecarPort: 18430, overwrite: true });
  assert.equal((await rawConfig(fixture)).sidecar.port, 18430);
}));

void test("--relay-port refuses on an own-logins fleet", async () => sandbox(async (fixture) => {
  await refused(fixture, { ...request, relayPort: 18424 }, /--relay-port needs a gateway fleet/u);
}));
