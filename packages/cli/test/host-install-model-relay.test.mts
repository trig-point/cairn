import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, type CairnConfigInput } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { convertFields, fields, gatewayPort, json, loadConfig, loadRecord, ownLoginsFields, repairTunnelDigest, tunnelWithRelay, verifiedTunnel } from "../../../test-support/gateway-install-fields.mts";
import { runHostInstall, type HostInstallRequest } from "./support/isolated-install-commands.mts";
import { fixtureCliResolver, fixtureInstallPlatform, prepareHostFixture } from "./host-install-fixture.mts";
const DOMAIN = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "relay-host", overwrite: false, browserOrigin: `https://browser.${DOMAIN}`,
  uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "host" };
const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: false };
const RELAY_HOSTNAME = `relay.${DOMAIN}`;

async function sandbox(run: (fixture: Awaited<ReturnType<typeof prepareHostFixture>>, root: string) => Promise<void>, platform: "darwin" | "win32" = "darwin") {
  const root = await darwinPrivateTempDirectory(join(await realpath(tmpdir()), "cai2409-relay-install-"));
  try {
    const repositoryRoot = join(root, "release");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform, repositoryRoot, runningNodeVersion: "v22.23.4",
      environment: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"),
        XDG_DATA_HOME: join(home, "data") }, host: {
        ...(platform === "win32" ? { privatePublication: () => Promise.resolve(), windowsKeyCheck: () => Promise.resolve(undefined),
          tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } : {}),
      } });
    const relayRoot = join(repositoryRoot, "packages", "model-relay");
    await mkdir(join(relayRoot, "dist"), { recursive: true });
    await writeFile(join(relayRoot, "package.json"), JSON.stringify({ name: "@cairn/model-relay", bin: { "cairn-model-relay": "dist/bin.js" } }));
    await writeFile(join(relayRoot, "dist", "bin.js"), "model relay fixture v1\n");
    await run(fixture, root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

void test("journey host fields drive ordinary install and restore across interrupted writes", async () => {
  const platform = fixtureInstallPlatform;
  const kind = platform === "win32" ? "claude" : "codex";
  for (const fault of ["none", "tunnel", "connector"]) await sandbox(async (fixture, root) => {
    const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
    const credentials = join(root, "tunnel-credentials.json");
    await writeFile(credentials, "");
    const expectWritten = async (install: Promise<Awaited<ReturnType<typeof runHostInstall>>>) => {
      const result = await install;
      assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    };
    await expectWritten(runHostInstall({ ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, fixture.context));
    const tunnel = await readFile(paths.tunnelConfigPath, "utf8");
    const config = await loadConfig(paths.configPath), record = await loadRecord(paths.recordPath);
    assert.throws(() => verifiedTunnel(tunnel + "# unrecorded input\n", record.tunnelDigest), /Host tunnel differs/u);
    convertFields(config, record, request.nodeId, kind, RELAY_HOSTNAME);
    await writeFile(paths.configPath, json(config));
    await writeFile(paths.recordPath, json(record));
    if (platform === "darwin") {
      fixture.launchctl.control.resolveCli = (name) => name === "docker" ? Promise.resolve({ found: true, command: name, directory: "/run-owned/docker-directory" }) : fixtureCliResolver(name);
    }
    let tunnelWritten = false, failureInjected = false;
    const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (temporary: string, target: string) => {
      if (fault === "tunnel" && tunnelWritten && target === paths.recordPath) { failureInjected = true; throw new Error("lost record save after tunnel write"); }
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
      if (target === paths.tunnelConfigPath) tunnelWritten = true;
    } };
    if (fault === "connector") fixture.launchctl.control.afterBootstrap = (name) => {
      if (name === "cairn.connector") { failureInjected = true; return Promise.reject(new Error("lost record save after connector replacement")); }
      return Promise.resolve();
    };
    const start = () => fixture.scheduler?.operations.length ?? fixture.launchctl.calls.length;
    const applied = (offset: number) => fixture.scheduler?.operations.slice(offset) ?? bootstrapped(fixture.launchctl.calls, offset);
    const conversionOffset = start();
    const converted = await runHostInstall(rerun, { ...fixture.context, writeOperations });
    delete fixture.launchctl.control.afterBootstrap;
    if (fault === "none") {
      assert.equal(converted.status, "written", converted.status === "refused" ? converted.reason : "");
      assertServicesApplied(applied(conversionOffset), platform, ["sidecar", "connector", "tunnel", "relay"]);
      const gateway = (await loadConfig(paths.configPath)).connector.modelGateway;
      assert.ok(gateway?.mode === "gateway" && gateway[kind]?.port === gatewayPort(kind));
      assert.equal(gateway.claude?.caCertPath, kind === "claude" ? join(paths.cairnState, fields.teamClaudeCa) : undefined);
      assert.equal(gateway[kind === "claude" ? "codex" : "claude"], undefined);
    } else {
      assert.equal(converted.status, "refused", fault);
      assert.ok(failureInjected, `reached the ${fault} write window`);
    }
    const live = await loadConfig(paths.configPath), saved = await loadRecord(paths.recordPath);
    const changedTunnel = await readFile(paths.tunnelConfigPath, "utf8");
    assert.equal(changedTunnel, tunnelWithRelay(tunnel, RELAY_HOSTNAME));
    const unrelated = `${changedTunnel}# unrelated edit\n`;
    assert.throws(() => repairTunnelDigest(saved, unrelated, tunnel, changedTunnel), /unrelated edits/u);
    ownLoginsFields(live, saved);
    repairTunnelDigest(saved, changedTunnel, tunnel, tunnelWithRelay(tunnel, RELAY_HOSTNAME));
    await writeFile(paths.recordPath, json(saved));
    await writeFile(paths.configPath, json(live));
    const restoreOffset = start();
    await expectWritten(runHostInstall(rerun, fixture.context));
    const operations = applied(restoreOffset);
    assert.ok(!operations.some((operation) => operation.includes("cairn.relay")));
    if (fault === "none") {
      assertServicesApplied(operations, platform, ["sidecar", "connector", "tunnel"]);
      assert.ok((await loadRecord(paths.recordPath)).services["cairn.relay"], "Driver must remove the relay service after install");
    }
    assert.equal(await readFile(paths.tunnelConfigPath, "utf8"), tunnel);
    assert.equal((await loadConfig(paths.configPath)).connector.modelGateway, undefined);
  }, platform);
});

function assertServicesApplied(operations: string[], platform: "darwin" | "win32", names: string[]): void {
  const expected = names.map((name) => platform === "win32" ? `${name === "relay" ? "register" : "replace"} cairn.${name}` : `cairn.${name}.plist`);
  assert.deepEqual(expected.filter((operation) => !operations.includes(operation)), [], "Expected host service operations are missing");
}

function bootstrapped(calls: readonly (readonly string[])[], start: number): string[] {
  return calls.slice(start).filter((call) => call[1] === "bootstrap").map((call) => basename(call.at(-1) ?? "")).sort();
}

// Test contract corrected because: CAI-2562 has the host install write the relay from its gateway flags; a hand-added relay with no recorded fleet choice now refuses.
void test("the relay runs under its own job, a sidecar-only deploy leaves it running, and its hostname gets an ingress with no Access step", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  const credentials = join(root, "tunnel-credentials.json");
  await writeFile(credentials, "");
  assert.equal((await runHostInstall({ ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, fixture.context)).status, "written");

  let start = fixture.launchctl.calls.length;
  fixture.output.length = 0;
  assert.equal((await runHostInstall({ ...rerun, overwrite: true, modelGatewayMachine: "gateway-machine", relayHostname: RELAY_HOSTNAME }, fixture.context)).status, "written");
  const relayPort = (JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput).modelRelay?.port;
  assert.ok(["cairn.relay.plist", "cairn.tunnel.plist"].every((name) => bootstrapped(fixture.launchctl.calls, start).includes(name)));
  const definition = await readFile(join(fixture.agents, "cairn.relay.plist"), "utf8");
  assert.ok(definition.includes(join(fixture.context.repositoryRoot, "packages", "model-relay", "dist", "bin.js").replaceAll("\\", "/")));
  assert.ok(definition.includes("<key>XDG_CONFIG_HOME</key>"));
  const tunnelText = await readFile(paths.tunnelConfigPath, "utf8");
  assert.ok(tunnelText.includes(`  - hostname: "${RELAY_HOSTNAME}"\n    service: http://127.0.0.1:${relayPort}\n`), tunnelText);
  assert.ok(fixture.output.some((line) => line.includes(RELAY_HOSTNAME) && line.includes("Create no Access application on it")));

  const saved = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  saved.modelRelay!.review = { providerNodeId: "provider-node", clientNodeIds: ["client-node"], maxPendingHandshakes: 5 };
  await writeFile(paths.configPath, JSON.stringify(saved));
  assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
  const after = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  assert.equal(after.modelRelay?.review?.maxPendingHandshakes, 5);

  await writeFile(fixture.sidecarRuntimeEntry, "fixture sidecar runtime v2\n");
  start = fixture.launchctl.calls.length;
  assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
  assert.deepEqual(bootstrapped(fixture.launchctl.calls, start), ["cairn.sidecar.plist"]);

  await writeFile(join(fixture.context.repositoryRoot, "packages", "model-relay", "dist", "bin.js"), "model relay fixture v2\n");
  start = fixture.launchctl.calls.length;
  assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
  assert.deepEqual(bootstrapped(fixture.launchctl.calls, start), ["cairn.relay.plist"]);
}));

void test("a sidecar or uplink port that a model gateway listener holds refuses, naming the port", async () => sandbox(async (fixture, root) => {
  const credentials = join(root, "tunnel-credentials.json");
  await writeFile(credentials, "");
  assert.equal((await runHostInstall({ ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, fixture.context)).status, "written");
  const gateway = { modelGatewayMachine: "gateway-machine", relayHostname: RELAY_HOSTNAME };
  assert.equal((await runHostInstall({ ...rerun, ...gateway, overwrite: true }, fixture.context)).status, "written");
  const config = JSON.parse(await readFile(resolveHostInstallPaths(fixture.context.environment, request.nodeId).configPath, "utf8")) as CairnConfigInput;
  // This host is a gateway client, so its connector listens on the client ports for Claude and Codex.
  for (const [flag, port] of [["sidecarPort", config.connector!.modelGateway!.claude!.port], ["uplinkPort", config.connector!.modelGateway!.codex!.port]] as const) {
    const outcome = await runHostInstall({ ...rerun, [flag]: port, overwrite: true }, fixture.context);
    assert.equal(outcome.status, "refused", `${flag}=${String(port)}`);
    assert.match(outcome.status === "refused" ? outcome.reason : "", new RegExp(`port ${String(port)} is the model gateway's`, "u"));
  }
}));

for (const { version, relay, target, allowed, windows } of [
  { version: "missing", relay: false, target: "relay", allowed: true },
  { version: 1, relay: false, target: "relay", allowed: true },
  { version: 2, relay: false, target: "relay", allowed: false },
  { version: 2, relay: true, target: "relay", allowed: true },
  { version: 2, relay: true, target: "sidecar", allowed: false },
  { version: 2, relay: true, target: "relay", allowed: true, windows: true },
  { version: 2, relay: false, target: "relay", allowed: false, windows: true },
  { version: 2, relay: true, target: "sidecar", allowed: false, windows: true },
]) {
  void test(`host rollback to ${target} with relay capability ${relay} and registry ${version === "missing" ? version : `v${version}`} on ${windows ? "Windows" : "launchd"}`, { skip: Boolean(windows) !== (process.platform === "win32") }, async () => sandbox(async (fixture, root) => {
    const credentials = join(root, "tunnel-credentials.json");
    await writeFile(credentials, "");
    const gateway = { modelGatewayMachine: "gateway-machine", relayHostname: RELAY_HOSTNAME, modelGatewayKinds: ["claude"] as const };
    const installed = await runHostInstall({ ...request, ...gateway, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const { environment, repositoryRoot } = fixture.context;
    const { configPath } = resolveHostInstallPaths(environment, request.nodeId);
    const config = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
    if (version === 2) {
      const self = config.sidecar.fleet!.machines[0]!;
      config.sidecar.fleet!.machines = [{ ...self, role: "member" }];
    }
    const prior = json(config);
    await writeFile(configPath, prior);
    const statePath = resolveFleetStatePath(config.sidecar.fleet?.statePath, environment);
    const snapshot = version === "missing" ? undefined : json({ version, generation: 1, admitted: [], revokedHashes: [] });
    if (snapshot !== undefined) {
      await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
      await writeFile(statePath, snapshot, { mode: 0o600 });
    }
    if (relay) {
      await writeFile(join(repositoryRoot, "SOURCE_SHA.txt"), `${"a".repeat(40)}\n`);
      await writeFile(join(repositoryRoot, "BUILD_CAPABILITIES.json"), json({ build: "a".repeat(40), relay: ["registry-v2"], sidecar: [] }));
    }
    const label = `cairn.${target}`;
    fixture.launchctl.bootstrapOnceFailures.add(label);
    let restoredConfig: string | undefined;
    let savedBackup: string | undefined;
    fixture.launchctl.control.afterBootstrap = async (name) => {
      if (name !== label) return;
      restoredConfig = await readFile(configPath, "utf8");
      savedBackup = await readFile(`${configPath}.pre-upgrade`, "utf8").catch(() => undefined);
    };
    const upgrade = { ...rerun, overwrite: true,
      ...(target === "relay" ? { relayPort: config.modelRelay!.port + 1 } : { sidecarPort: config.sidecar.port + 1 }),
    };
    const outcome = await runHostInstall(upgrade, fixture.context);
    assert.equal(outcome.status, "refused");
    if (!allowed) assert.match(outcome.reason, /Rollback target can't read the v2 fleet store/u);
    assert.equal(fixture.launchctl.loaded.has(label), allowed, outcome.reason);
    if (allowed) assert.ok(savedBackup === prior, "The previous config is retained during restart");
    if (allowed && version !== 2) assert.ok(restoredConfig === prior, "The relay starts on the previous config");
    if (allowed && version === 2) {
      const restored = JSON.parse(restoredConfig!) as CairnConfigInput;
      assert.equal(restored.sidecar.fleet?.machines?.[0]?.role, "member");
      assert.equal(restored.modelRelay?.port, config.modelRelay!.port + 1);
    }
    if (snapshot === undefined) await assert.rejects(readFile(statePath), { code: "ENOENT" });
    else assert.equal(await readFile(statePath, "utf8"), snapshot);
    if (windows && !allowed) {
      const retried = await runHostInstall(upgrade, fixture.context);
      assert.equal(retried.status, "written", retried.status === "refused" ? retried.reason : "");
      assert.equal(fixture.launchctl.loaded.has(label), true);
    }
  }, windows ? "win32" : "darwin"));
}

void test("host rollback refuses an unreadable fleet store without restarting the relay", { skip: process.platform === "win32" }, async () => sandbox(async (fixture, root) => {
  const credentials = join(root, "tunnel-credentials.json");
  await writeFile(credentials, "");
  const gateway = { modelGatewayMachine: "gateway-machine", relayHostname: RELAY_HOSTNAME };
  assert.equal((await runHostInstall({ ...request, ...gateway, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, fixture.context)).status, "written");
  const { environment } = fixture.context;
  const { configPath } = resolveHostInstallPaths(environment, request.nodeId);
  const config = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
  const statePath = resolveFleetStatePath(config.sidecar.fleet?.statePath, environment);
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  await writeFile(statePath, json({ version: 1, generation: 1, admitted: [], revokedHashes: [] }));
  await chmod(statePath, 0o644);
  fixture.launchctl.bootstrapOnceFailures.add("cairn.relay");
  const outcome = await runHostInstall({ ...rerun, overwrite: true, relayPort: config.modelRelay!.port + 1 }, fixture.context);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /Could not verify rollback inputs/u);
  assert.equal(fixture.launchctl.loaded.has("cairn.relay"), false);
}));

void test("an unverified host upgrade retains the saved config for a retry", async () => sandbox(async (fixture) => {
  const { context } = fixture;
  assert.equal((await runHostInstall(request, context)).status, "written");
  const { configPath } = resolveHostInstallPaths(context.environment, request.nodeId);
  const saved = await readFile(configPath, "utf8");
  const config = JSON.parse(saved) as CairnConfigInput;
  const backupPath = `${configPath}.pre-upgrade`;
  const upgrade = { ...rerun, overwrite: true, sidecarPort: config.sidecar.port + 1 };
  const refused = await runHostInstall(upgrade, { ...context, host: { ...context.host, readiness: () => Promise.resolve({ ready: false, reason: "fixture not ready" }) } });
  assert.equal(refused.status, "refused");
  assert.ok(await readFile(backupPath, "utf8") === saved, "The backup holds the exact pre-upgrade config");
  const interruptedTemp = `${backupPath}.${process.pid}.${randomUUID()}.tmp`;
  if (context.platform !== "win32") await writeFile(interruptedTemp, "", { mode: 0o600 });
  assert.equal((await runHostInstall(upgrade, context)).status, "written");
  await assert.rejects(readFile(interruptedTemp), { code: "ENOENT" });
  await assert.rejects(readFile(backupPath), { code: "ENOENT" });
}, fixtureInstallPlatform));
