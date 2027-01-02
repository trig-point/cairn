import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { assertPrivateFixture, privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { appendFile, cp, link, mkdir, readFile, realpath, rename, rm, writeFile, chmod, stat, symlink, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SPAWN_ACTION_CAPABILITIES } from "@cairn/contract";
import { deriveLaneStartKey, loadSpawnRelayKey, startSpawnRelayListener } from "@cairn/connector";
import { configSchema, BACKUP_GITHUB_SSH_HOST, resolveSpawnRelaySocketPath, resolveTaskLedgerPath } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { readHostStanding, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths, writeHostFault } from "@cairn/contract/host-record";
import { endMoveByHand } from "@cairn/contract/program-run";
import { expectedHostCompletion, HOST_INSTALL_SERVICE_PREFIX, hostInstallMode, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseInstallArguments } from "../src/cli-main.ts";
import type { ReadinessInputs } from "../src/host-install-readiness.ts";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import { requireIsolatedInstallHome } from "./support/installation-home-guard.mts";
import { printHostChecklist, runHostInstall, type HostInstallRequest } from "../src/install-host.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { renderJob } from "../src/backup/job-file.ts";
import { prepareHostFixture, fixtureCliResolver, fixtureInstallPlatform, fixtureLaunchctl, treeBytes, filesNamingOldRelease, deadSocket, liveSocket, SOCKET_FIXTURE_PARENT } from "./host-install-fixture.mts";
import { outageCollector } from "./support/outage-collector.mts";
import { emitHostOutage } from "../src/host-outage.ts";
import type { InstallRecord, ServicePlan } from "../src/host-install-record.ts";
import type { RegistrationRecord } from "../src/mcp-registration-record.ts";
import { HostLauncherUpdateFailed, McpRegistrationFailed } from "../src/setup-types.ts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { createWindowsConfigWriteOperations, readTaskJobProcesses, serviceName, withSharedPowerShell, type AgentCliResolver, type ServiceManager, type ServiceTarget, type TunnelStrayInput } from "@cairn/host-service";
import { hostServiceTarget } from "../src/host-install-services.ts";
import { herdrRestartCheck } from "../src/install-herdr-lanes.ts";
import { installCommandResult } from "../src/install-command-result.ts";
import { plutilStyle } from "./support/plutil-layout.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { withLauncherLock } from "../src/launcher-source.ts";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { stageHostMuseHelper } from "../src/model-gateway-install.ts";
import { finishMuseImageStages } from "../src/cliproxy-install.ts";
import { CLIPROXY_MUSE_IMAGE } from "@cairn/host-service/cliproxy-muse-usage";
import { agentDesk } from "./member-install-fixture.mts";
import { checkSetupHost } from "../src/setup-host-runtime.ts";
import { hostCutoverPath } from "../src/host-install-cutover.ts";
import { readHostStateSnapshot } from "../src/host-state-snapshot.ts";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { writeAttachedRecords } from "./support/attached-records.mts";
import { HerdrRestoreGate } from "@cairn/connector";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";

const posixModes = { skip: process.platform === "win32" ? "Windows ACLs do not implement POSIX permission bits" : false };
const launchdOnly = { skip: process.platform === "win32" ? "This case inspects launchd plists and Unix socket files" : false };

const DOMAIN = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node", overwrite: false };
const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: false };
type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; paths: ReturnType<typeof resolveHostInstallPaths>; service: (name: string) => string };

const sandbox = (body: (fixture: Fixture) => Promise<void>, parent?: string): Promise<void> => withSharedPowerShell(() => sandboxOnce(body, parent));
async function sandboxOnce(body: (fixture: Fixture) => Promise<void>, parent = tmpdir()): Promise<void> {
  const directory = await privateTempDirectory(join(parent, "cairn-host-test-"));
  const root = process.platform === "win32" ? directory : await realpath(directory);
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    if (fixtureInstallPlatform === "win32") await mkdir(join(root, "home"));
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), LOCALAPPDATA: join(root, "local-app-data") };
    // Task Scheduler's root folder and Global\ job objects are machine-wide, so a sandbox never takes a live host's names.
    const servicePrefix = `cairn-sandbox-${randomUUID().slice(0, 8)}.`;
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4", environment, host: { servicePrefix } };
    const fixture = await prepareHostFixture(context);
    requireIsolatedInstallHome(fixture.context.environment);
    await body({ ...fixture, root, paths: resolveHostInstallPaths(context.environment, request.nodeId), service: (name) => `${servicePrefix}${name}` });
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function rawConfig(fixture: Fixture) {
  return JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as import("@cairn/contract/config").CairnConfigInput;
}
async function installed(fixture: Fixture, input = request) {
  const outcome = await runInstall(input, fixture.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  return outcome;
}

for (const label of ["cairn.corpus-sync.host-node", "net.example.cairn-corpus-sync.host-node"]) void test(`host upgrade retires the owned launchd job ${label}`, launchdOnly, () => sandbox(async (fixture) => {
  await installed(fixture);
  const agents = join(fixture.paths.home, "Library", "LaunchAgents");
  const legacy = fixtureLaunchctl(agents);
  const target = { kind: "launchd" as const, label };
  const spec = { target, program: process.execPath, arguments: ["old-cli.js", "corpus", "sync", "run"], workingDirectory: fixture.paths.home,
    environment: {}, agentCommands: [], run: { kind: "always" as const } };
  const rendered = await legacy.manager.render(spec);
  assert.equal(rendered.status, "rendered");
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.corpusSyncService = { target, recorded: rendered.definitions, pending: null, adopted: false, appliedDigest: null };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const manager = fixture.launchctl.manager;
  const host = { ...fixture.context.host, manager: { ...manager,
    inspect: (service: ServiceTarget) => service.kind === "launchd" && service.label === label ? legacy.manager.inspect(service) : manager.inspect(service),
    remove: (service: ServiceTarget, expected: Parameters<ServiceManager["remove"]>[1]) => service.kind === "launchd" && service.label === label ? legacy.manager.remove(service, expected) : manager.remove(service, expected),
    start: (service: ServiceTarget, expected: Parameters<ServiceManager["start"]>[1]) => service.kind === "launchd" && service.label === label ? legacy.manager.start(service, expected) : manager.start(service, expected),
  } };
  const upgradable = { ...fixture, context: { ...fixture.context, host } };
  assert.equal((await legacy.manager.register({ ...spec, arguments: ["foreign.js"] })).outcome, "registered");
  const plist = rendered.definitions[0]!.path;
  const foreign = await readFile(plist, "utf8");
  await installed(upgradable, rerun);
  assert.equal(await readFile(plist, "utf8"), foreign);
  assert.equal(legacy.loaded.has(label), true);
  assert.equal(fixture.output.some(line => line.includes(label)), false);
  assert.equal((await legacy.manager.remove(target)).outcome, "removed");
  assert.equal((await legacy.manager.register(spec)).outcome, "registered");
  await installed(upgradable, rerun);
  assert.equal(legacy.loaded.has(label), false, "owned launchd job remains loaded");
  await assert.rejects(stat(plist), { code: "ENOENT" });
  assert.ok(fixture.output.includes(`Removed retired corpus sync job ${label}.`));
  fixture.output.length = 0;
  const before = await treeBytes(fixture.root);
  await installed(upgradable, rerun);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.equal(fixture.output.some(line => line.includes(label)), false);
}));

void test("host upgrade prints why retired corpus sync removal was refused", launchdOnly, () => sandbox(async (fixture) => {
  await installed(fixture);
  const target = { kind: "launchd" as const, label: "cairn.corpus-sync.host-node" };
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const definition = { path: join(fixture.paths.home, "Library", "LaunchAgents", target.label + ".plist"), text: "saved definition" };
  record.corpusSyncService = { target, recorded: [definition], pending: null, adopted: false, appliedDigest: null };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const manager = fixture.launchctl.manager;
  for (const refused of [
    { status: "unreadable" as const, name: target.label, message: "launchctl print refused access" },
    { status: "present" as const, name: target.label, definitions: [{ ...definition, text: "different definition" }], loaded: false, running: false },
  ]) {
    const host = { ...fixture.context.host, manager: { ...manager,
      inspect: (service: ServiceTarget) => service.kind === "launchd" && service.label === target.label ? Promise.resolve(refused) : manager.inspect(service),
    } };
    await installed({ ...fixture, context: { ...fixture.context, host } }, rerun);
  }
  assert.deepEqual(fixture.output.filter(line => line.startsWith("Retired corpus sync removal refused")), [
    "Retired corpus sync removal refused: unreadable status.",
    "Retired corpus sync removal refused: ownership mismatch.",
  ]);
}));

void test("host refusal names every unsafe secret directory and mode without changing materials or services", posixModes, async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const directories = [fixture.paths.cairnState, dirname(fixture.paths.credentialPath), dirname(fixture.paths.keyPath)];
    await mkdir(dirname(fixture.paths.keyPath), { recursive: true, mode: 0o700 });
    for (const [index, path] of directories.entries()) await chmod(path, index === 1 ? 0o750 : 0o755);
    const before = await treeBytes(fixture.root);
    const serviceCalls = fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!));
    const result = await runInstall(rerun, fixture.context);
    assert.equal(result.status, "refused");
    if (result.status !== "refused") assert.fail("unsafe host directories were accepted");
    for (const [index, path] of directories.entries()) {
      const mode = index === 1 ? "0750" : "0755";
      assert.ok(result.reason.includes(`${path}: mode ${mode}, run chmod 700 '${path}'`), result.reason);
      assert.equal((await stat(path)).mode & 0o777, index === 1 ? 0o750 : 0o755);
    }
    assert.deepEqual(await treeBytes(fixture.root), before);
    assert.deepEqual(fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!)), serviceCalls);
  });
});

for (const overwrite of [false, true]) void test(`a loaded label collision refuses both paths without touching the foreign job (overwrite=${String(overwrite)})`, launchdOnly, async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const foreignPath = join(fixture.root, "foreign", "other-app.plist");
    const capture = readFileSync(new URL("fixtures/launchd/host-install-running.txt", import.meta.url), "utf8");
    // Source: retained-HOME launchctl capture, with only the service-level path changed.
    fixture.launchctl.control.printOverride = (name) => name === fixture.service("sidecar")
      ? { exitCode: 0, stdout: capture.replace("<SCRATCH>/agents/cairn-smoke-2055.sidecar.plist", foreignPath), stderr: "" }
      : undefined;
    const before = await treeBytes(fixture.root);
    const callCount = fixture.launchctl.calls.length;
    const outcome = await runInstall({ ...rerun, overwrite, accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "a".repeat(64) }, fixture.context);
    assert.equal(outcome.status, "refused");
    if (outcome.status === "refused") {
      assert.ok(outcome.reason.includes(foreignPath), outcome.reason);
      assert.ok(outcome.reason.includes(fixture.sidecarDefinitionPath), outcome.reason);
      assert.match(outcome.reason, /other job must be removed by hand/u);
    }
    assert.deepEqual(await treeBytes(fixture.root), before);
    assert.deepEqual(fixture.launchctl.calls.slice(callCount).filter((call) => call[1] === "bootout" || call[1] === "bootstrap"), []);
  });
});

void test("host passphrase is printed once, meets the byte minimum, and resides in only the owner-only config", async () => {
  await sandbox(async (fixture) => {
    const recorded: number[] = [];
    assert.equal((await runInstall(request, answering(fixture, recorded))).status, "written");
    assert.deepEqual(recorded, [], "a first install records no host outage");
    const config = configSchema.parse(await rawConfig(fixture));
    const token = config.sidecar.authToken.reveal();
    assert.ok(Buffer.byteLength(token) >= 16);
    assert.equal(fixture.output.filter((line) => line.includes(token)).length, 1);
    assert.equal(Object.values(await treeBytes(fixture.root)).filter((text) => Buffer.from(text, "base64").includes(token)).length, 1);
    await assertPrivateFixture(fixture.paths.configPath, "file");
    assert.match(fixture.warnings.join("\n"), /stdout is not a terminal/u);
    fixture.output.length = 0;
    assert.equal((await runInstall(rerun, answering(fixture, recorded))).status, "written");
    assert.deepEqual(recorded, [], "an install that leaves the sidecar alone records no host outage");
    assert.ok(!fixture.output.join("\n").includes(token));
  });
});

void test("host checklist names local corpus setup, both hostnames, the Access restriction and chosen MCP host", async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const output = fixture.output.join("\n");
    for (const text of ["cloudflared tunnel login", "cloudflared tunnel create cairn", request.uplinkHostname!, "Access application", "only your own email address", "Create no Access application", "/connector", "research-node", "8b. Rerun cairn install --role host after corpus init."]) assert.ok(output.includes(text), text);
    assert.equal(output.includes("Screen Recording"), false);
    assert.equal((await rawConfig(fixture)).fleet?.reviewResearchHostNodeId, "research-node");
    const publisher = JSON.parse(await readFile(fixture.paths.publisherConfigPath, "utf8")) as { remoteUrl: string; canonical: { authoringRoot: string } };
    assert.equal(publisher.remoteUrl, undefined);
    for (const path of [fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`, fixture.paths.corpusKnownHostsPath]) await assert.rejects(readFile(path), { code: "ENOENT" });
    assert.doesNotMatch(output, /deploy key|corpus sync|GitHub/u);
    assert.equal(publisher.canonical.authoringRoot, fixture.paths.authoringRoot);
    assert.deepEqual([...fixture.launchctl.loaded].sort(), ["connector", "herdr", "sidecar"].map(fixture.service));
  });
});

void test("guided host installs omit the manual checklist while raw installs retain it", async () => {
  for (const guidedSetup of [true, false, undefined]) await sandbox(async (fixture) => {
    const outcome = await runInstall(request, { ...fixture.context, host: { ...fixture.context.host,
      ...(guidedSetup === undefined ? {} : { guidedSetup }),
    } });
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const output = fixture.output.join("\n");
    assert.equal(output.includes("Run cloudflared tunnel login"), guidedSetup !== true);
    assert.equal(output.includes("10. Review and research MCP host:"), guidedSetup !== true);
    assert.equal(output.includes("Recovery: config"), guidedSetup !== true);
    const windowsOutput: string[] = [];
    printHostChecklist(await rawConfig(fixture), fixture.paths, (line) => windowsOutput.push(line), "win32", guidedSetup);
    assert.equal(windowsOutput.includes("Stay signed in to Windows."), guidedSetup === true);
    assert.equal(windowsOutput.some((line) => line.includes("Run cloudflared tunnel login")), guidedSetup !== true);
    assert.equal(windowsOutput.some((line) => line.includes("Keep the installing Windows user logged on")), guidedSetup !== true);
  });
});

void test("host pure refusals leave every sandbox byte unchanged and create no install lock", async () => {
  await sandbox(async (fixture) => {
    const before = await treeBytes(fixture.root);
    const contexts = [
      { ...fixture.context, platform: "win32" as const, environment: { ...fixture.context.environment, HOME: "/posix/home" } }, { ...fixture.context, platform: "linux" as const },
      { ...fixture.context, runningNodeVersion: "v26.0.0" },
      { ...fixture.context, environment: { ...fixture.context.environment, AIDB_ROOT: fixture.root } },
      { ...fixture.context, host: { ...fixture.context.host, resolveCli: (command: string) => Promise.resolve({ found: false as const, command, detail: "not present" }) } },
    ];
    for (const context of contexts) {
      const result = await runInstall(request, context);
      assert.equal(result.status, "refused");
      assert.deepEqual(await treeBytes(fixture.root), before);
    }
    for (const invalid of [{ ...request, browserOrigin: `${request.browserOrigin}/path` }, { ...request, tunnelId: randomUUID() }, { ...request, nodeId: "../escape" }, { ...request, accessTeamDomain: `team.${DOMAIN}` }]) {
      await assert.rejects(runInstall(invalid, fixture.context));
      assert.deepEqual(await treeBytes(fixture.root), before);
    }
    await rm(join(fixture.context.repositoryRoot, "apps/web/dist/index.html"));
    const missingBefore = await treeBytes(fixture.root);
    assert.equal((await runInstall(request, fixture.context)).status, "refused");
    assert.deepEqual(await treeBytes(fixture.root), missingBefore);
  });
});

for (const present of ["claude", "codex"]) void test(`macOS host installs with only ${present}`, launchdOnly, async () => sandbox(async (fixture) => {
  fixture.launchctl.control.resolveCli = (command) => command === "agy" ? fixtureCliResolver(command) : Promise.resolve(["claude", "codex"].includes(command) && command !== present
    ? { found: false, command, detail: "not installed" }
    : { found: true, command, directory: dirname(process.execPath) });
  const progress: string[] = [];
  const gateway = await gatewayHost(fixture);
  const result = await runInstall(gateway.request, { ...gateway.context, progress: { isTerminal: false, write: text => { progress.push(text); } }, host: { ...gateway.context.host,
    resolveCli: fixture.launchctl.control.resolveCli,
  } });
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.deepEqual((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).agentKinds, [present]);
  assert.equal(progress.some(line => /checking (?:windows services|sidecar process)/u.test(line)), false, progress.join(""));
  fixture.launchctl.control.resolveCli = fixtureCliResolver;
  assert.equal((await runInstall(rerun, { ...gateway.context, host: { ...gateway.context.host, resolveCli: fixture.launchctl.control.resolveCli } })).status, "written");
  assert.deepEqual((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).agentKinds, ["claude", "codex"]);
}));

void test("missing first-run choices and mutable conflicts leave only the install lock beyond prior files", async () => {
  await sandbox(async (fixture) => {
    const before = await treeBytes(fixture.root);
    const outcome = await runInstall(rerun, fixture.context);
    assert.equal(outcome.status, "refused");
    if (outcome.status === "refused") assert.match(outcome.reason, /missing reviewResearchHost/u);
    const added = Object.keys(await treeBytes(fixture.root)).filter((path) => !(path in before));
    assert.deepEqual(added, process.platform === "win32" ? [] : ["/state/cairn/install-lock.db"]);
    assert.equal(fixture.output.length, 0);
  });
});

for (const kind of ["dangling", "outside"] as const) void test(`a ${kind} built entry symlink is refused before any write, naming the entry`, { skip: fileSymlinkSkip }, async () => {
  await sandbox(async (fixture) => {
    const entry = join(fixture.context.repositoryRoot, "packages/mcp/dist/server.mjs");
    await rm(entry);
    const target = join(fixture.root, "outside.mjs");
    if (kind === "outside") await writeFile(target, "");
    await symlink(target, entry);
    const before = await treeBytes(fixture.root);
    const result = await runInstall(request, fixture.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.ok(result.reason.includes(entry));
    assert.deepEqual(await treeBytes(fixture.root), before);
  });
});

for (const kind of ["dangling", "non-executable"] as const) void test(`a ${kind} external executable is refused before any write, naming its path`, { skip: kind === "non-executable" && process.platform === "win32" ? "Windows has no POSIX executable permission bit" : fileSymlinkSkip }, async () => {
  await sandbox(async (fixture) => {
    const executable = join(fixture.root, "external-herdr");
    const target = join(fixture.root, "external-target");
    if (kind === "non-executable") await writeFile(target, "", { mode: 0o600 });
    await symlink(target, executable);
    const before = await treeBytes(fixture.root);
    const result = await runInstall({ ...request, herdr: executable }, fixture.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.ok(result.reason.includes(executable));
    assert.deepEqual(await treeBytes(fixture.root), before);
  });
});

void test("host corpus ignores retired repository flags; a foreign or invalid publisher refuses", async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const original = await readFile(fixture.paths.publisherConfigPath, "utf8");
    for (const overwrite of [false, true]) {
      const result = await runInstall({ ...rerun, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/other.git`, overwrite }, fixture.context);
      assert.equal(result.status, "written");
      assert.equal(await readFile(fixture.paths.publisherConfigPath, "utf8"), original);
    }
    await writeFile(fixture.paths.publisherConfigPath, "{}");
    assert.equal((await runInstall(rerun, fixture.context)).status, "refused");
    assert.equal(await readFile(fixture.paths.publisherConfigPath, "utf8"), "{}");
    const saved = JSON.parse(original) as { corpusHome: string; canonical: { host: string; authoringRoot: string } };
    saved.canonical = { host: "another-host", authoringRoot: join(fixture.root, "saved-authoring") };
    await writeFile(fixture.paths.publisherConfigPath, JSON.stringify(saved));
    const config = await rawConfig(fixture);
    config.paths.corpusRoot = saved.corpusHome;
    config.corpus = {...config.corpus, authoringRoot: saved.canonical.authoringRoot};
    await writeFile(fixture.paths.configPath, JSON.stringify(config));
    for (const overwrite of [false, true]) {
      await installed(fixture, { ...rerun, overwrite });
      const reread = JSON.parse(await readFile(fixture.paths.publisherConfigPath, "utf8")) as typeof saved;
      assert.deepEqual(reread.canonical, saved.canonical);
      assert.equal((await rawConfig(fixture)).paths.corpusRoot, saved.corpusHome);
    }
  });
});

void test("reruns preserve later corpus, member, Access, routes, passphrase and credential setup with or without overwrite", async (context) => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const config = await rawConfig(fixture);
    const credential = await readFile(fixture.paths.credentialPath, "utf8");
    const token = config.sidecar.authToken;
    config.corpus = { ...config.corpus, canonicalNodeId: "canonical-node" };
    config.connector!.corpusPublisher = { nodePath: process.execPath, serverPath: "/custom/server.mjs" };
    config.connector!.agentRoutes = { codex: { label: "custom", modelProvider: "chosen" } };
    config.connector!.codexGatewayImage = `sha256:${"c".repeat(64)}`;
    config.sidecar.fleet!.machines.push({ nodeId: "member-node", credentialPath: join(fixture.root, "member.json") });
    config.sidecar.access = { operatorEmail: `operator@${DOMAIN}`, teamDomain: `team.${DOMAIN}`, audienceTag: "a".repeat(64) };
    await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2) + "\n");
    for (const overwrite of [false, true]) {
      await installed(fixture, { ...rerun, overwrite, accessTeamDomain: config.sidecar.access.teamDomain, accessAudienceTag: config.sidecar.access.audienceTag });
      const next = await rawConfig(fixture);
      assert.deepEqual(next.corpus, config.corpus);
      assert.deepEqual(next.connector?.corpusPublisher, config.connector?.corpusPublisher);
      assert.deepEqual(next.connector?.agentRoutes, config.connector?.agentRoutes);
      assert.equal(next.connector?.codexGatewayImage, config.connector!.codexGatewayImage);
      assert.deepEqual(next.sidecar.access, config.sidecar.access);
      assert.deepEqual(next.sidecar.fleet?.machines, config.sidecar.fleet?.machines);
      assert.equal(next.sidecar.authToken, token);
      assert.equal(await readFile(fixture.paths.credentialPath, "utf8"), credential);
    }
    await context.test("the installer replaces the HTTPS origin for its browser hostname and keeps other origins", async () => {
      const config = await rawConfig(fixture);
      const alternate = `https://another.${DOMAIN}`;
      config.sidecar.allowedOrigins.push(alternate);
      await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2) + "\n");
      const browser = new URL(request.browserOrigin!);
      browser.port = "8443";
      await installed(fixture, { ...rerun, browserOrigin: browser.origin, overwrite: true });
      const next = await rawConfig(fixture);
      assert.deepEqual(next.sidecar.allowedOrigins, [browser.origin, alternate]);
      assert.equal(next.tunnel.browserHostname, browser.hostname);

      next.sidecar.allowedOrigins.unshift(request.browserOrigin!);
      await writeFile(fixture.paths.configPath, JSON.stringify(next, null, 2) + "\n");
      await installed(fixture, { ...rerun, overwrite: true });
      assert.deepEqual((await rawConfig(fixture)).sidecar.allowedOrigins, [browser.origin, alternate]);
    });
  });
});

/** A copy of the installed release at a new folder, as a deploy unpacks the next release beside the old one. */
async function nextRelease(fixture: Fixture): Promise<InstallContext> {
  const repositoryRoot = join(fixture.root, "next-release");
  await cp(fixture.context.repositoryRoot, repositoryRoot, { recursive: true });
  return { ...fixture.context, repositoryRoot };
}

/** The publisher as corpus init records it: a copy of the MCP host command. */
async function recordPublisher(fixture: Fixture): Promise<void> {
  const config = await rawConfig(fixture);
  config.connector!.corpusPublisher = { ...config.connector!.corpusMcpHost! };
  await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2) + "\n");
}

const RELEASE_FIELDS = ["sidecar.webBuildDirectory", "connector.corpusMcpHost.serverPath", "connector.corpusPublisher.serverPath"] as const;
function releaseFields(config: import("@cairn/contract/config").CairnConfigInput): Record<(typeof RELEASE_FIELDS)[number], string | undefined> {
  return {
    "sidecar.webBuildDirectory": config.sidecar.webBuildDirectory,
    "connector.corpusMcpHost.serverPath": config.connector?.corpusMcpHost?.serverPath,
    "connector.corpusPublisher.serverPath": config.connector?.corpusPublisher?.serverPath,
  };
}
function expectedReleaseFields(repositoryRoot: string): Record<(typeof RELEASE_FIELDS)[number], string> {
  const server = join(repositoryRoot, "packages", "mcp", "dist", "server.mjs");
  return { "sidecar.webBuildDirectory": join(repositoryRoot, "apps", "web", "dist"), "connector.corpusMcpHost.serverPath": server, "connector.corpusPublisher.serverPath": server };
}

for (const overwrite of [false]) void test(`a rerun from a new release folder moves every saved release path to it (overwrite=${String(overwrite)})`, async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    await recordPublisher(fixture);
    const next = await nextRelease(fixture);
    fixture.output.length = 0;
    await installed({ ...fixture, context: next }, { ...rerun, overwrite });
    const moved = expectedReleaseFields(next.repositoryRoot);
    assert.deepEqual(releaseFields(await rawConfig(fixture)), moved);
    for (const field of RELEASE_FIELDS) {
      assert.ok(fixture.output.some((line) => line.includes(field) && line.includes(moved[field])), `no moved line for ${field}: ${fixture.output.join("\n")}`);
    }
    assert.deepEqual(await filesNamingOldRelease(fixture.root, fixture.context.repositoryRoot, next.repositoryRoot), []);
  });
});

void test("a host refuses to move a running Herdr session before stopping it", launchdOnly, async () => {
  await sandbox(async (fixture) => {
    const context = await installedGatewayHost(fixture);
    const before = await treeBytes(fixture.root);
    const stopCount = herdrStopCount(fixture);
    const result = await runInstall({ ...rerun, session: "next-session", overwrite: true, restartHerdr: true }, context);
    assert.deepEqual(result, { status: "refused", reason: "Herdr session or config home would change. Stop Herdr and retry." });
    assert.deepEqual(await treeBytes(fixture.root), before);
    assert.equal(herdrStopCount(fixture), stopCount);
  });
});

void test("the Herdr session guard accepts a legacy start-guard to direct replace only with the same session and config home", async () => {
  const definitions = (kind: "launchd" | "systemd-user", session: string, configHome: string, legacy = false) => {
    const words = legacy ? ["/opt/node", "/opt/cairn/headless-herdr-start.js", "--repository-root", "/opt/cairn", "--herdr", "/opt/herdr", "--session", session]
      : ["/opt/herdr", "--session", session, "server"];
    return kind === "launchd"
      ? [{ path: "/agents/cairn.herdr.plist", text: `<plist version="1.0"><dict><key>ProgramArguments</key><array>${words.map((word) => `<string>${word}</string>`).join("")}</array><key>EnvironmentVariables</key><dict><key>XDG_CONFIG_HOME</key><string>${configHome}</string></dict></dict></plist>` }]
      : [{ path: "/units/cairn.herdr.service", text: `[Service]\nExecStart=${words.map((word) => `"${word}"`).join(" ")}\nEnvironment="XDG_CONFIG_HOME=${configHome}"\n` }];
  };
  for (const kind of ["launchd", "systemd-user"] as const) {
    const running = definitions(kind, "running", "/config", true);
    const manager = { inspect: () => Promise.resolve({ status: "present", name: "cairn.herdr", definitions: running, loaded: true, running: true }) } as unknown as ServiceManager;
    const target = kind === "launchd" ? { kind, label: "cairn.herdr" } : { kind, unitName: "cairn.herdr" };
    const check = herdrRestartCheck(manager, true);
    assert.equal(await check([{ operation: "replace", spec: { target }, definitions: definitions(kind, "running", "/config") } as unknown as ServicePlan]), undefined);
    if (kind === "launchd") {
      const reformatted = running.map((definition) => ({ ...definition, text: plutilStyle(definition.text) }));
      const relaid = { inspect: () => Promise.resolve({ status: "present", name: "cairn.herdr", definitions: reformatted, loaded: true, running: true }) } as unknown as ServiceManager;
      assert.equal(await herdrRestartCheck(relaid, true)([{ operation: "replace", spec: { target }, definitions: definitions(kind, "running", "/config") } as unknown as ServicePlan]), undefined,
        "a running plist plutil relaid out keeps its session and config home");
    }
    for (const [session, configHome] of [["other", "/config"], ["running", "/other"]] as const) {
      const refusal = await check([{ operation: "replace", spec: { target }, definitions: definitions(kind, session, configHome) } as unknown as ServicePlan]);
      assert.match(refusal ?? "", /^Herdr session or config home would change\. Stop Herdr and retry\./u, `${kind} ${session} ${configHome}`);
    }
  }
});

void test("the Herdr session guard refuses a config-home change for a running Windows task", async () => {
  const target = { kind: "windows-task", taskName: "cairn.herdr" } as const;
  const definitions = (configHome: string) => [{
    path: "cairn.herdr.ps1",
    text: [
      `$env:XDG_CONFIG_HOME = '${configHome}'`,
      "$env:HOME = 'C:/home'",
      "$programArguments = @('headless-herdr-start.js', '--session', 'running')",
      "",
    ].join("\r\n"),
  }];
  const manager = { inspect: () => Promise.resolve({
    status: "present", name: "cairn.herdr", definitions: definitions("C:/config"), loaded: true, running: true,
  }) } as unknown as ServiceManager;
  const check = herdrRestartCheck(manager, true);
  const plan = { operation: "replace", spec: { target } } as const;
  assert.equal(await check([{ ...plan, definitions: definitions("C:/config") } as unknown as ServicePlan]), undefined);
  assert.equal(await check([{ ...plan, definitions: definitions("C:/other") } as unknown as ServicePlan]),
    "Herdr session or config home would change. Stop Herdr and retry.");
});

function herdrStopCount(fixture: Fixture): number {
  return fixture.scheduler?.operations.filter((operation) => operation === `replace ${fixture.service("herdr")}`).length
    ?? fixture.launchctl.calls.filter((call) => call[1] === "bootout" && call[2]?.endsWith(`/${fixture.service("herdr")}`)).length;
}

async function hostHerdrUpgrade(fixture: Fixture): Promise<HostInstallRequest> {
  const herdr = join(fixture.root, "next-herdr", process.platform === "win32" ? "herdr.exe" : "herdr");
  await mkdir(dirname(herdr), { recursive: true });
  await writeFile(herdr, "", { mode: 0o755 });
  return { ...rerun, herdr, restartHerdr: true };
}

async function gatewayHost(fixture: Fixture): Promise<{ request: HostInstallRequest; context: InstallContext }> {
  const context = { ...fixture.context, host: { ...fixture.context.host, modelRelayDigest: () => "a".repeat(64),
    privatePublication: () => Promise.resolve(), windowsKeyCheck: () => Promise.resolve(undefined),
    tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } };
  const credentials = join(fixture.root, "tunnel.json");
  await writeFile(credentials, "{}");
  return { context, request: { ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials,
    modelGatewayMachine: "gateway-node", relayHostname: `relay.${DOMAIN}`, modelGatewayKinds: ["claude", "codex"] } };
}

void test("CAI-7190 a first install without --model-gateway-kinds takes all three gateways, and a rerun keeps the saved ones", () => sandbox(async fixture => {
  const { context, request: { modelGatewayKinds: saved = [], ...unnamed } } = await gatewayHost(fixture);
  const kinds = async () => (JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as import("@cairn/contract/config").CairnConfigInput).modelRelay?.balancers;
  await installed({ ...fixture, context }, unnamed);
  assert.deepEqual(await kinds(), ["claude", "codex", "gemini"]);
  await installed({ ...fixture, context }, { ...unnamed, modelGatewayKinds: saved, overwrite: true });
  await installed({ ...fixture, context }, unnamed);
  assert.deepEqual(await kinds(), saved);
}));

void test("a host install naming a gateway machine the record doesn't name refuses before it writes", () => sandbox(async fixture => {
  const { context, request: gatewayRequest } = await gatewayHost(fixture);
  const move = { role: "gateways", number: 1, machine: "other-node", previousMachine: "gateway-node", by: "operator", how: "button" } as const;
  await recordOpenMove(move, context.environment);
  await recordMoveOutcome(move, "started", context.environment);
  await recordMoveOutcome(move, "done", context.environment);
  const outcome = await runInstall(gatewayRequest, context);
  assert.equal(outcome.status === "refused" ? outcome.reason : outcome.status, "other-node runs the gateways. Nothing was written.");
  await assert.rejects(readFile(fixture.paths.configPath), { code: "ENOENT" });
}));

async function installedGatewayHost(fixture: Fixture): Promise<InstallContext> {
  const { context, request } = await gatewayHost(fixture);
  await installed({ ...fixture, context }, request);
  return context;
}

function hostRestoreAgent(fixture: Fixture) {
  return { name: "worker", agent: "claude", pane_id: "w1:p1", terminal_id: "before-1", workspace_id: "w1",
    cwd: fixture.paths.home, agent_status: "idle",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "a9ff883d-d037-4789-b9b9-c03cd5decfd5" } };
}

void test("the host check reads Herdr restore coverage without changing files or services", () => sandbox(async fixture => {
  const installedContext = await installedGatewayHost(fixture);
  const upgrade = await hostHerdrUpgrade(fixture);
  const agent = hostRestoreAgent(fixture);
  const reads: string[] = [];
  const context: InstallContext = { ...installedContext, host: { ...installedContext.host, herdrRead: method => {
    reads.push(method);
    if (method === "agent.list") return Promise.resolve({ type: "agent_list", agents: [agent] });
    return assert.fail(`Unexpected Herdr read ${method}`);
  } } };
  const config = join(fixture.paths.herdr, "config.toml");
  await mkdir(fixture.paths.herdr, { recursive: true });
  await writeFile(config, "[session]\nresume_agents_on_restore = true\n");
  // A kept backup stays for uninstall and must not read as an unfinished upgrade.
  await writeFile(join(fixture.paths.herdr, "config.toml.cairn-member-restore.json"), JSON.stringify({ kept: true }), { mode: 0o600 });
  const before = await treeBytes(fixture.root);
  const stops = herdrStopCount(fixture);
  assert.deepEqual(await runHostInstall(upgrade, context, "check"), { status: "checked" });
  assert.deepEqual(reads, ["agent.list"]);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.equal(herdrStopCount(fixture), stops);
}));

void test("a host replacement that rolls back to a config without the switch gives Herdr its restore back", launchdOnly, () => sandbox(async fixture => {
  const config = join(fixture.paths.herdr, "config.toml");
  const original = "[session]\nresume_agents_on_restore = true\n";
  await mkdir(fixture.paths.herdr, { recursive: true });
  await writeFile(config, original);
  await installed(fixture);
  assert.match(await readFile(config, "utf8"), /resume_agents_on_restore = false/u);
  const before = await rawConfig(fixture);
  delete before.connector!.restartResume;
  await writeFile(fixture.paths.configPath, JSON.stringify(before));
  fixture.launchctl.bootstrapOnceFailures.add(fixture.service("sidecar"));
  let atOldStart: string | undefined;
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === fixture.service("sidecar")) atOldStart = await readFile(config, "utf8");
  };
  const result = await runInstall({ ...rerun, accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "b".repeat(64) }, fixture.context);
  assert.equal(result.status, "refused");
  assert.equal(atOldStart, original, "back before old start");
  assert.equal(await readFile(config, "utf8"), original);
}));

void test("an update of a host without a record writes entry 1 before the new sidecar starts, and only once", () => sandbox(async fixture => {
  await installed(fixture);
  const { recordPath } = resolveHostRecordPaths(fixture.context.environment);
  await unlink(recordPath);
  const atSidecarStart: string[] = [];
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === fixture.service("sidecar")) atSidecarStart.push((await readHostStanding(fixture.context.environment, request.nodeId)).kind);
  };
  await installed(fixture, { ...rerun, accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "b".repeat(64) });
  assert.deepEqual(atSidecarStart, ["host"]);
  const record = await readFile(recordPath, "utf8");
  assert.partialDeepStrictEqual(JSON.parse(record), { version: 1, entries: [{ role: "host", number: 1, machine: request.nodeId, how: "setup", outcome: "done" }] });
  await installed(fixture, rerun);
  assert.equal(await readFile(recordPath, "utf8"), record);
}));

void test("an install that cannot save the first host entry says why and leaves the sidecar alone", () => sandbox(async fixture => {
  await installed(fixture);
  await unlink(resolveHostRecordPaths(fixture.context.environment).recordPath);
  const booted: string[] = [];
  fixture.launchctl.control.afterBootstrap = name => { booted.push(name); return Promise.resolve(); };
  const outcome = await runInstall({ ...rerun, accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "b".repeat(64) }, { ...fixture.context, writeOperations: {
    ...nodeConfigWriteOperations,
    writeNewFile: (path, text) => path.includes("host-record.json") ? Promise.reject(new Error("no space left on device")) : nodeConfigWriteOperations.writeNewFile(path, text),
  } });
  assert.match(outcome.status === "refused" ? outcome.reason : "", /^host install failed during host record write: no space left on device; rerun/u);
  assert.deepEqual(booted, []);
}));

void test("an install refuses before writing when the record or a fault names another machine", () => sandbox(async fixture => {
  await installed(fixture);
  const { environment } = fixture.context;
  const { recordPath } = resolveHostRecordPaths(environment);
  const calm = await readFile(recordPath, "utf8");
  const move = await recordOpenMove({ role: "gateways", machine: "studio", previousMachine: request.nodeId, by: "operator", how: "button" }, environment);
  const moving = await readFile(recordPath, "utf8");
  const refused = { status: "refused", reason: `Gateways are moving to studio. ${endMoveByHand(environment)}` };
  let before = await treeBytes(fixture.root);
  assert.deepEqual(await runInstall(rerun, fixture.context), refused);
  assert.deepEqual(await runHostInstall(rerun, fixture.context, "check"), refused);
  assert.deepEqual(await treeBytes(fixture.root), before);
  await writeFile(recordPath, calm);
  const config = await readFile(fixture.paths.configPath, "utf8");
  // The move opens after the first look and before the lock.
  const progress = { isTerminal: false, write: (text: string) => { if (text.includes("checking release and programs")) writeFileSync(recordPath, moving); } };
  assert.deepEqual(await runInstall(rerun, { ...fixture.context, progress }), refused);
  assert.equal(await readFile(fixture.paths.configPath, "utf8"), config);
  const lock = await tryTakeRunLock(fixture.paths.lockPath);
  assert.equal(lock.kind, "held", "the refused install gave its lock back");
  if (lock.kind === "held") lock.lock.release();
  await recordMoveOutcome(move, "went-back", environment);
  assert.equal((await runInstall(rerun, fixture.context)).status, "written");
  await writeHostFault("other-node", 1, environment);
  before = await treeBytes(fixture.root);
  const outcome = await runInstall(rerun, fixture.context);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /^Stopped: other-node answers as host .*nothing was written$/u);
  assert.deepEqual(await treeBytes(fixture.root), before);
}));

void test("a configuration-only host run writes the switch and leaves Herdr restoring", () => sandbox(async fixture => {
  const config = join(fixture.paths.herdr, "config.toml");
  const original = "[session]\nresume_agents_on_restore = true\n";
  await mkdir(fixture.paths.herdr, { recursive: true });
  await writeFile(config, original);
  const outcome = await runHostInstall(request, fixture.context, "configuration");
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.ok(configSchema.parse(await rawConfig(fixture)).connector!.restartResume !== undefined);
  assert.equal(await readFile(config, "utf8"), original);
}));

void test("host readiness starts after a Herdr that answers 30 seconds late", () => sandbox(async fixture => {
  const context = await installedGatewayHost(fixture);
  // The same install carries the switch the Gemini gate reads.
  const restart = configSchema.parse(await rawConfig(fixture)).connector!.restartResume;
  assert.ok(restart !== undefined);
  const gate = new HerdrRestoreGate(() => restart, path => Promise.resolve({ path }), () => Promise.resolve(true));
  gate.generationChanged(1);
  assert.equal(await gate.verify(), undefined, gate.detail);
  const upgrade = await hostHerdrUpgrade(fixture);
  const clock = new SteppedAdmissionClock();
  const agent = hostRestoreAgent(fixture);
  const saved = configSchema.parse(await rawConfig(fixture));
  await writeAttachedRecords(saved.fleet.dispatchRosterPath, fixture.context.environment, [agent]);
  let bootedAt: number | undefined;
  let readinessAt: number | undefined;
  fixture.launchctl.control.afterBootstrap = name => { if (name === fixture.service("herdr")) bootedAt = clock.now(); return Promise.resolve(); };
  const outcome = await runInstall(upgrade, { ...context, host: { ...context.host, clock,
    readiness: () => { readinessAt = clock.now(); return Promise.resolve({ ready: false, reason: "stop here" }); },
    herdrRead: () => bootedAt !== undefined && clock.now() - bootedAt < 30_000 ? Promise.reject(new Error("agent.list timed out"))
      : Promise.resolve({ type: "agent_list", agents: [agent] }) } });
  assert.equal(outcome.status, "refused");
  assert.ok(bootedAt !== undefined && readinessAt !== undefined && readinessAt - bootedAt >= 30_000, String(readinessAt));
}));

async function withHostResume(fixture: Fixture, resume: () => Promise<"permission-defaulted">,
  verify: (install: (onHostReady?: InstallContext["onHostReady"]) => ReturnType<typeof runInstall>) => Promise<void>,
  installedHost = installedGatewayHost): Promise<void> {
  const context = await installedHost(fixture);
  const upgrade = await hostHerdrUpgrade(fixture);
  const agent = hostRestoreAgent(fixture);
  const config = join(fixture.paths.herdr, "config.toml");
  await mkdir(fixture.paths.herdr, { recursive: true });
  const original = "[session]\nresume_agents_on_restore = true\n";
  await writeFile(config, original);
  const saved = configSchema.parse(await rawConfig(fixture)), connector = saved.connector!;
  await writeAttachedRecords(saved.fleet.dispatchRosterPath, fixture.context.environment, [agent]);
  await mkdir(connector.paths.stateRoot, { recursive: true, mode: 0o700 });
  const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot);
  const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(connector.paths.stateRoot), key, privateWindowsPipe: {},
    relay: () => assert.fail("Unexpected spawn"), agentRestarts: async () => ({ state: "listed", since: "2026-12-24T12:00:00.000Z", entries: [{
      cairnAgentId: "00000000-0000-4000-8000-000000000001", name: agent.name, kind: "claude", paneId: agent.pane_id, reason: await resume().then(String, (error: Error) => error.message), working: false }] }) });
  try {
    let restarted = false;
    fixture.launchctl.control.afterBootstrap = async name => {
      if (name !== fixture.service("herdr")) return;
      restarted = true;
      assert.match(await readFile(config, "utf8"), /resume_agents_on_restore\s*=\s*false/u);
    };
    await verify(onHostReady => runInstall(upgrade, { ...context, ...(onHostReady && { onHostReady }), host: { ...context.host,
      herdrRead: () => Promise.resolve({ type: "agent_list", agents: restarted ? [] : [agent] }) } }));
    assert.equal(await readFile(config, "utf8"), original.replace("= true", "= false"));
  } finally {
    await listener.close();
    key.fill(0);
  }
}

void test("host replacement names the agent the connector does not start again", () => sandbox(fixture =>
  withHostResume(fixture, () => Promise.reject(new Error("start refused")), async install => {
    const outcome = await install();
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const result = installCommandResult(outcome);
    assert.equal(result.exitCode, 5);
    assert.equal(result.stderr, "herdr-resume-unconfirmed (w1:p1): worker: start refused\n1 agent needs a manual resume.\n");
  }), SOCKET_FIXTURE_PARENT));

// Test contract corrected because: the connector restarts agents itself, so a replacement no longer needs a model gateway.
void test("a host without a model gateway replaces Herdr with consent and waits for its agents", () => sandbox(fixture =>
  withHostResume(fixture, () => Promise.reject(new Error("start refused")), async install => {
    const outcome = await install();
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    assert.match(installCommandResult(outcome).stderr, /^herdr-resume-unconfirmed \(w1:p1\): worker: start refused$/mu);
    const { pendingRestarts } = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.deepEqual(pendingRestarts, []);
  }, async plain => {
    await installed(plain);
    assert.equal(configSchema.parse(await rawConfig(plain)).connector?.modelGateway, undefined);
    // As an earlier refused run leaves it: the Herdr restart is still owed.
    const record = JSON.parse(await readFile(plain.paths.recordPath, "utf8")) as InstallRecord;
    await writeFile(plain.paths.recordPath, JSON.stringify({ ...record, pendingRestarts: [plain.service("herdr")] }));
    return plain.context;
  }), SOCKET_FIXTURE_PARENT));

void test("a Windows launcher update failure prints the unconfirmed Herdr pane", { skip: process.platform !== "win32" }, () => sandbox(fixture =>
  withHostResume(fixture, () => Promise.reject(new Error("Resume was refused.")), async install => {
    const tools = join(fixture.context.environment.LOCALAPPDATA!, "Cairn", "tools");
    await mkdir(tools, { recursive: true });
    await withLauncherLock(tools, () => assert.rejects(install(), (error: unknown) => {
      assert.ok(error instanceof HostLauncherUpdateFailed);
      assert.match(error.message, /Launcher update lock is held/u);
      return true;
    }));
    assertResumeWarning(fixture);
  }), SOCKET_FIXTURE_PARENT));

function assertResumeWarning(fixture: Fixture): void {
  const isResumeLine = (line: string) => line.startsWith("herdr-resume-");
  assert.deepEqual(fixture.warnings.filter(isResumeLine), ["herdr-resume-unconfirmed (w1:p1): worker: Resume was refused"]);
  assert.deepEqual(fixture.output.filter(isResumeLine), []);
}

void test("a Windows launcher pin read failure warns once and rethrows the read error", { skip: process.platform !== "win32" }, () => sandbox(async fixture => {
  const revision = "a".repeat(40);
  const release = join(fixture.context.environment.LOCALAPPDATA!, "Cairn", "tools", "releases", `cairn-${revision}`);
  await cp(fixture.context.repositoryRoot, release, { recursive: true });
  await writeFile(join(release, "apps", "web", "dist", "source-sha.txt"), revision);
  const context = { ...fixture.context, repositoryRoot: release, host: { ...fixture.context.host, servedRevision: () => Promise.resolve(revision) } };
  await withHostResume({ ...fixture, context }, () => Promise.reject(new Error("Resume was refused.")), async install => {
    const { recordPath } = fixture.paths;
    await assert.rejects(install(async () => {
      await unlink(recordPath);
      await mkdir(recordPath);
    }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.constructor, Error);
      assert.equal(error.message, `cannot read ${recordPath}`);
      assert.match(error.stack ?? "", /at readOptionalText /u);
      return true;
    });
    assertResumeWarning(fixture);
  });
}, SOCKET_FIXTURE_PARENT));

void test("the host check distinguishes an empty Herdr agent list from an unreadable one", () => sandbox(async fixture => {
  const installedContext = await installedGatewayHost(fixture);
  const upgrade = await hostHerdrUpgrade(fixture);
  let reads = 0;
  let agents: unknown[] | undefined = [];
  const context: InstallContext = { ...installedContext, host: { ...installedContext.host, herdrRead: method => {
    assert.equal(method, "agent.list");
    reads++;
    return Promise.resolve({ type: "agent_list", agents });
  } } };
  assert.deepEqual(await runHostInstall(upgrade, context, "check"), { status: "checked" });
  agents = undefined;
  const outcome = await runHostInstall(upgrade, context, "check");
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /Herdr agent list unreadable/u);
  assert.equal(reads, 2);
}));

async function writePendingHerdrBackup(fixture: Fixture) {
  const configPath = join(fixture.paths.herdr, "config.toml");
  const backupPath = `${configPath}.cairn-member-restore.json`;
  const original = "[session]\nresume_agents_on_restore = true\n";
  const disabled = "[session]\nresume_agents_on_restore = false\n";
  await mkdir(fixture.paths.herdr, { recursive: true, mode: 0o700 });
  await writeFile(configPath, disabled, { mode: 0o600 });
  await writeFile(backupPath, JSON.stringify({ original, disabled, mode: 0o600 }), { mode: 0o600 });
  return { configPath, backupPath, original };
}

void test("host configuration recovers a pending Herdr config", () => sandbox(async fixture => {
  const { configPath, backupPath, original } = await writePendingHerdrBackup(fixture);
  const outcome = await runHostInstall(request, fixture.context, "configuration");
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal(await readFile(configPath, "utf8"), original);
  await assert.rejects(stat(backupPath), { code: "ENOENT" });
}));

void test("host services recover a pending Herdr config without a restore handler", () => sandbox(async fixture => {
  let pending: Awaited<ReturnType<typeof writePendingHerdrBackup>> | undefined;
  const permitPath = join(fixture.paths.cairnState, PERSON_CHECK_FILE_NAME);
  const context: InstallContext = { ...fixture.context, host: { ...fixture.context.host, guidedSetup: true, readiness: async ({ config }) => {
    assert.equal(config.connector?.modelGateway, undefined);
    pending = await writePendingHerdrBackup(fixture);
    return { ready: true };
  } } };

  const configured = await runHostInstall(request, fixture.context, "configuration");
  assert.equal(configured.status, "written");
  await rm(fixture.paths.recordPath);
  await installed({ ...fixture, context }, rerun);
  await assert.rejects(stat(permitPath), { code: "ENOENT" });

  assert.ok(pending);
  const { configPath, backupPath, original } = pending;
  assert.equal(await readFile(configPath, "utf8"), original);
  await assert.rejects(stat(backupPath), { code: "ENOENT" });
}));

/** A saved Claude registration launching the given corpus server, plus a recorder for `cairn mcp` runs triggered by install. */
function claudeCorpus(serverPath: string, exitCode = 0) {
  const runs: (readonly string[])[] = [];
  const owned = { registration: { command: "/usr/bin/env", args: ["-i", "--isolated", "/node", serverPath], env: {} } };
  const read = () => Promise.resolve({ version: 1, owned } as unknown as RegistrationRecord);
  return { runs, read, run: (argumentList: readonly string[]) => { runs.push(argumentList); return Promise.resolve(exitCode); } };
}

void test("a rerun from a new release folder re-registers a Claude corpus registration that names the old bundle", async () => {
  for (const [exitCode, repointFails] of [[0, false], [1, false], [0, true]] as const) await sandbox(async (fixture) => {
    await installed(fixture);
    const old = expectedReleaseFields(fixture.context.repositoryRoot)["connector.corpusMcpHost.serverPath"];
    const registration = claudeCorpus(old, exitCode);
    const repointAgentCorpus = () => repointFails ? Promise.reject(new McpRegistrationFailed("codex MCP cairn-corpus was removed and not added back.", ["codex", "gemini"])) : Promise.resolve(["codex"]);
    const outcome = await runInstall(rerun, { ...await nextRelease(fixture), claudeCorpus: registration, repointAgentCorpus });
    assert.deepEqual(registration.runs, [["install"]]);
    assert.ok(fixture.output.includes(`Claude corpus registration names ${old}; registering this release`), fixture.output.join("\n"));
    assert.equal(repointFails ? fixture.warnings.includes("codex MCP cairn-corpus was removed and not added back.") : fixture.output.includes("codex corpus registration named an earlier release; registered this release"), true);
    assert.equal(outcome.status === "written" && outcome.claudeRegistrationFailed, exitCode === 0 && !repointFails ? undefined : true);
    if (repointFails && outcome.status === "written") {
      assert.equal(installCommandResult(outcome).stderr.split("\n")[0], "Install written; Codex and Gemini registration failed.");
      assert.equal(installCommandResult({ ...outcome, failedAgents: ["claude", "codex", "gemini"] }).stderr.split("\n")[0], "Install written; Claude, Codex and Gemini registration failed.");
    }
  });
});


void test("release-shaped paths under some other folder are kept or refused by name, never moved", async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const elsewhere = join(fixture.root, "elsewhere");
    const config = await rawConfig(fixture);
    config.connector!.corpusPublisher = { nodePath: process.execPath, serverPath: join(elsewhere, "packages", "mcp", "dist", "server.mjs") };
    await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2) + "\n");
    const next = await nextRelease(fixture);
    for (const overwrite of [false, true]) {
      await installed({ ...fixture, context: next }, { ...rerun, overwrite });
      assert.equal((await rawConfig(fixture)).connector?.corpusPublisher?.serverPath, join(elsewhere, "packages", "mcp", "dist", "server.mjs"));
    }
    const web = join(elsewhere, "apps", "web", "dist");
    const changed = await rawConfig(fixture);
    changed.sidecar.webBuildDirectory = web;
    await writeFile(fixture.paths.configPath, JSON.stringify(changed, null, 2) + "\n");
    const outcome = await runInstall(rerun, fixture.context);
    assert.equal(outcome.status, "refused");
    if (outcome.status === "refused") assert.ok(outcome.reason.includes(`sidecar.webBuildDirectory requires --overwrite (sidecar.webBuildDirectory is ${web})`), outcome.reason);
  });
});

async function tunnel(fixture: Fixture): Promise<HostInstallRequest> {
  const credentials = join(fixture.root, "empty-tunnel.json");
  await writeFile(credentials, "");
  return { ...rerun, tunnelId: randomUUID(), tunnelCredentialsFile: credentials };
}

void withSharedPowerShell(() => Promise.all([
  test("tunnel routing is persisted, identical reruns change no byte or job, and hostname changes require overwrite", () => sandboxOnce(async (fixture) => {
    await installed(fixture);
    // The identical rerun below covers the folder too: it changes no byte, and the receipt names it once.
    assert.ok((await stat(join(fixture.context.environment.HOME!, ".cairn", "setup-check"))).isDirectory());
    await installed(fixture, await tunnel(fixture));
    // A balancer an earlier release installed: the rerun, which has no gateway flags, only names it.
    const repository = MODEL_GATEWAY_IMAGES.claude.reference.split(":")[0]!;
    const pin = { reference: `${repository}:1.0.0`, repoDigest: `${repository}@sha256:${"e".repeat(64)}`, keys: true };
    const earlier = MODEL_GATEWAY_IMAGES.claude.earlier as (typeof pin)[];
    const added = earlier.push(pin) - 1;
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    await writeFile(fixture.paths.recordPath, JSON.stringify({ ...record, modelGateway: { publicCaPath: join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem"),
      resources: [{ kind: "container", name: "teamclaude", image: pin.reference, volume: "teamclaude-data", ports: [3456], created: true }] } }));
    const gatewayLines = () => fixture.output.filter((line) => line.startsWith("TeamClaude"));
    try {
      for (const [answers, expected] of [[false, []], [true, [`TeamClaude runs 1.0.0; this Cairn has ${MODEL_GATEWAY_IMAGES.claude.reference.split(":").at(-1)}. Update with: cairn model-gateway update`]]] as const) {
        const run = () => answers ? Promise.resolve({ exitCode: 0, stdout: `${pin.reference}\n` }) : Promise.reject(new Error("unreachable"));
        await installed({ ...fixture, context: { ...fixture.context, docker: { ...fixture.context.docker, run } } }, rerun);
        assert.deepEqual(gatewayLines(), expected);
      }
    } finally { earlier.splice(added, 1); }
    const before = await treeBytes(fixture.root);
    fixture.launchctl.calls.length = 0;
    const taskCount = fixture.scheduler?.operations.length;
    await installed(fixture, rerun);
    assert.deepEqual(await treeBytes(fixture.root), before);
    assert.deepEqual(await probeFolderRecords(fixture.context.environment, fixture.context.platform), ["created"]);
    assert.equal(fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!)).length, 0);
    if (fixture.scheduler !== undefined) assert.equal(fixture.scheduler.operations.length, taskCount);
    const changed = { ...rerun, uplinkHostname: `changed.${DOMAIN}` };
    assert.equal((await runInstall(changed, fixture.context)).status, "refused");
    assert.deepEqual(await treeBytes(fixture.root), before);
    await installed(fixture, { ...changed, overwrite: true });
    assert.ok((await readFile(fixture.paths.tunnelConfigPath, "utf8")).includes(changed.uplinkHostname));
    if (fixture.scheduler === undefined) assert.ok(fixture.launchctl.calls.some((call) => call[1] === "bootout" && call[2]?.endsWith(`/${fixture.service("tunnel")}`)));
    else assert.ok(fixture.scheduler.operations.slice(taskCount).includes(`replace ${fixture.service("tunnel")}`));
  })),
  test("host rerun without gateway flags fetches the Muse usage helper when Gemini is installed", () => sandboxOnce(async (fixture) => {
    await installed(fixture);
    await installed(fixture, await tunnel(fixture));
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    await writeFile(fixture.paths.recordPath, JSON.stringify({ ...record, modelGateway: {
      balancers: ["gemini"], publicCaPath: join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem"),
      resources: [{ kind: "container", name: "cliproxyapi", image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, volume: "cliproxyapi-data", ports: [8317], created: true }],
    } }));
    const imageId = `sha256:${"d".repeat(64)}`;
    for (const mode of ["missing", "present", "failed"] as const) {
      fixture.output.length = 0;
      const museCalls: string[][] = [];
      const mutating: string[][] = [];
      let present = mode === "present";
      const run = (args: readonly string[]) => {
        if (["run", "create", "exec"].includes(args[0]!) || args[0] === "container" && ["start", "stop", "restart", "rm", "update"].includes(args[1]!)) mutating.push([...args]);
        if (args.at(-1) !== CLIPROXY_MUSE_IMAGE) return Promise.resolve({ exitCode: 1, stdout: "" });
        museCalls.push([...args]);
        if (args[0] === "image") return Promise.resolve(present ? { exitCode: 0, stdout: imageId } : { exitCode: 1, stdout: "" });
        if (mode === "failed") return Promise.resolve({ exitCode: 1, stdout: "", stderr: "registry unreachable" });
        present = true;
        return Promise.resolve({ exitCode: 0, stdout: "Pulled" });
      };
      await installed({ ...fixture, context: { ...fixture.context, docker: { ...fixture.context.docker, run } } }, rerun);
      await finishMuseImageStages();
      assert.deepEqual(mutating, [], mode);
      const receipt = await readReceipt(receiptPath(fixture.context.environment, fixture.context.platform)!);
      assert.equal(receipt?.runs.every(entry => entry.ended) ?? true, true, mode);
      const warnings = fixture.output.filter(line => line.startsWith("Muse usage helper"));
      if (mode === "missing") {
        assert.deepEqual(museCalls.map(call => call[0]), ["image", "pull", "image"]);
        assert.deepEqual(warnings, []);
        assert.ok(receipt?.entries.some(item => item.kind === "docker" && item.object === "image" && item.name === CLIPROXY_MUSE_IMAGE && item.id === imageId));
      } else if (mode === "present") {
        assert.deepEqual(museCalls.map(call => call[0]), ["image"]);
        assert.deepEqual(warnings, []);
      } else {
        assert.deepEqual(museCalls.map(call => call[0]), ["image", "pull"]);
        assert.deepEqual(warnings, ["Muse usage helper image is unavailable. Retry: cairn model-gateway login"]);
      }
    }
  })),
]));

void test("starting the host Muse helper fetch warns instead of throwing when setup fails", async () => {
  const warnings: string[] = [];
  const environment: NodeJS.ProcessEnv = {};
  Object.defineProperty(environment, "HOME", {
    enumerable: true,
    get() { throw new Error("unreadable home"); },
  });
  const record: InstallRecord = {
    version: 1,
    agentKinds: ["gemini"],
    services: {},
    pendingRestarts: [],
    tunnelDigest: null,
    modelGateway: {
      balancers: ["gemini"],
      publicCaPath: resolve("/fixture/ca.pem"),
      resources: [{ kind: "container", name: "cliproxyapi", image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, volume: "cliproxyapi-data", ports: [8317], created: true }],
    },
  };
  await stageHostMuseHelper({
    adapter: ABSENT_DOCKER,
    record,
    environment,
    platform: "darwin",
    print: line => { warnings.push(line); },
    signal: undefined,
  });
  await finishMuseImageStages();
  assert.deepEqual(warnings, ["Muse usage helper image is unavailable. Retry: cairn model-gateway login"]);
});

/** The job name a task name opens, read from the script the real job reader would hand PowerShell. */
async function jobOpenedFor(taskName: string): Promise<string> {
  const opened: string[] = [];
  const reading = await readTaskJobProcesses(taskName, (_executable, argumentList) => {
    const script = readFileSync(argumentList.at(-1) ?? "", "utf8");
    opened.push(...[...script.matchAll(/\$jobName = '([^']+)'/gu)].map((match) => match[1]!));
    return Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "read", job: "absent" })}\n`, stderr: "" });
  });
  assert.deepEqual(reading, { job: "absent" });
  assert.equal(opened.length, 1, `job reads for ${taskName}: ${opened.join(", ")}`);
  return opened[0]!;
}

void test("a sandboxed host install resolves no production task or Global job name", async () => {
  const productionTunnel = `${HOST_INSTALL_SERVICE_PREFIX}tunnel`;
  assert.deepEqual(hostServiceTarget({ platform: "win32", servicePrefix: HOST_INSTALL_SERVICE_PREFIX }, "tunnel"), { kind: "windows-task", taskName: productionTunnel });
  assert.equal(await jobOpenedFor(productionTunnel), "Global\\cairn-task-cairn.tunnel");
  await sandbox(async (fixture) => {
    const taskNames = new Set<string>();
    const seen = (target: ServiceTarget) => { taskNames.add(serviceName(target).toLowerCase()); };
    const base = fixture.context.host!.manager!;
    const manager: ServiceManager = { ...base,
      render: (spec) => { seen(spec.target); return base.render(spec); },
      inspect: (target) => { seen(target); return base.inspect(target); },
      register: (spec, apply) => { seen(spec.target); return base.register(spec, apply); },
      replace: (spec, ...rest) => { seen(spec.target); return base.replace(spec, ...rest); },
      remove: (target, expected) => { seen(target); return base.remove(target, expected); },
      start: (target, expected) => { seen(target); return base.start(target, expected); },
    };
    const tunnelStrays = (input: TunnelStrayInput) => { input.taskNames.forEach((name) => taskNames.add(name)); return Promise.resolve({ outcomes: [], reported: [] }); };
    const recorded = { ...fixture, context: { ...fixture.context, host: { ...fixture.context.host, manager, tunnelStrays } } };
    await installed(recorded);
    await installed(recorded, await tunnel(fixture));
    const scope = fixture.service("");
    const names = [...taskNames, ...await Promise.all([...taskNames].map(jobOpenedFor))];
    assert.ok(names.includes(`Global\\cairn-task-${fixture.service("tunnel")}`), names.join(", "));
    const production = (name: string) => name.startsWith(HOST_INSTALL_SERVICE_PREFIX) || name.startsWith(`Global\\cairn-task-${HOST_INSTALL_SERVICE_PREFIX}`);
    assert.deepEqual(names.filter((name) => production(name) || (name.startsWith("Global\\") && !name.includes(scope))), []);
  });
});

void test("named sessions retain both matching sockets and the herdr session argument", launchdOnly, async () => {
  await sandbox(async (fixture) => {
    await installed(fixture, { ...request, session: "test-session" });
    await installed(fixture, rerun);
    const config = configSchema.parse(await rawConfig(fixture));
    assert.ok(config.daemon.stateFeedUrl.includes("/sessions/test-session/"));
    assert.ok(config.connector!.daemon.clientSocketUrl.includes("/sessions/test-session/"));
    const definition = await readFile(join(fixture.agents, `${fixture.service("herdr")}.plist`), "utf8");
    assert.ok(definition.includes("<string>--session</string><string>test-session</string>"));
  });
});

void test("whole-definition ownership refuses a changed tunnel config or herdr session and ignores backup jobs", launchdOnly, async () => {
  await sandbox(async (fixture) => {
    await installed(fixture, { ...request, session: "owned-session" });
    await installed(fixture, await tunnel(fixture));
    const backupDirectory = join(fixture.paths.cairnState, "backup", "canonical");
    await mkdir(backupDirectory, { recursive: true });
    await writeFile(join(backupDirectory, "job.json"), renderJob({ role: "canonical", nodeId: "host-node", repository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/backup.git`, configPath: fixture.paths.configPath, inboxPath: join(fixture.root, "inbox"), stores: [{ name: "store", path: resolveTaskLedgerPath(fixture.context.environment) }], sshKeyPath: fixture.paths.keyPath, knownHostsPath: join(backupDirectory, "known_hosts"), intervalSeconds: 300, localRemote: null }));
    await installed(fixture, rerun); assert.deepEqual(Object.keys((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).services).sort(), ["connector", "herdr", "sidecar", "tunnel"].map(fixture.service));
    for (const [service, from, to] of [["tunnel", fixture.paths.tunnelConfigPath, "/other/cloudflared.yml"], ["herdr", "owned-session", "foreign-session"]]) {
      const path = join(fixture.agents, `${fixture.service(service!)}.plist`);
      const original = await readFile(path, "utf8");
      const edited = original.replace(from!, to!);
      assert.notEqual(edited, original);
      await writeFile(path, edited);
      const refusal = await runInstall(rerun, fixture.context);
      assert.equal(refusal.status, "refused");
      if (refusal.status === "refused") assert.match(refusal.reason, /service-modified/u);
      assert.equal(await readFile(path, "utf8"), edited);
      if (service === "herdr") fixture.launchctl.loaded.delete(fixture.service("herdr"));
      if (service === "herdr") {
        const unflagged = await runInstall({ ...rerun, overwrite: true }, fixture.context);
        assert.equal(unflagged.status === "refused" ? unflagged.reasonCode?.cause : undefined, "not-owned");
        const flagged = await runInstall({ ...rerun, overwrite: true, restartHerdr: true }, fixture.context);
        // Test contract corrected because: with consent a host replaces Herdr whether or not it has a model gateway.
        assert.equal(flagged.status, "written", flagged.status === "refused" ? flagged.reason : "");
        assert.notEqual(await readFile(path, "utf8"), edited);
        continue;
      }
      await installed(fixture, { ...rerun, overwrite: true });
      const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as { services: Record<string, { adopted: boolean }> };
      assert.equal(record.services[fixture.service(service!)]?.adopted, true);
    }
  });
});

void test("a foreign service refuses, an unreadable service refuses, and a stale herdr socket cannot be overwritten", launchdOnly, async () => {
  await sandbox(async (fixture) => {
    await mkdir(fixture.agents, { recursive: true });
    await writeFile(fixture.sidecarDefinitionPath, "foreign definition");
    const refusal = await runInstall(request, fixture.context);
    assert.equal(refusal.status, "refused");
    if (refusal.status === "refused") assert.match(refusal.reason, /service-not-owned/u);
    await writeFile(fixture.sidecarDefinitionPath, "");
    assert.equal((await runInstall({ ...request, overwrite: true }, fixture.context)).status, "refused");
    await rm(fixture.sidecarDefinitionPath);
    const socket = join(fixture.paths.herdr, "herdr.sock");
    await mkdir(dirname(socket), { recursive: true });
    await writeFile(socket, "stale socket");
    assert.equal((await runInstall({ ...request, overwrite: true }, fixture.context)).status, "refused");
  });
});

void test("CAI-6033: a dead herdr socket left by a stopped Herdr does not block install, and a live listener still refuses", launchdOnly, async () => {
  await sandbox(async (fixture) => {
    const socket = join(fixture.paths.herdr, "herdr.sock");
    await deadSocket(socket);
    await installed(fixture);
    assert.equal(decodeURIComponent(new URL(configSchema.parse(await rawConfig(fixture)).daemon.stateFeedUrl).pathname), socket);
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const socket = join(fixture.paths.herdr, "herdr.sock");
    const server = await liveSocket(socket);
    try {
      const refusal = await runInstall(request, fixture.context);
      assert.match(refusal.status === "refused" ? refusal.reason : "", /herdr socket already exists/u);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  }, SOCKET_FIXTURE_PARENT);
});

void test("a supervisor registration failure on the second service names its cause and retains unfinished application", async () => {
  await sandbox(async (fixture) => {
    fixture.launchctl.bootstrapFailureLabels.add(fixture.service("herdr"));
    const result = await runInstall(request, fixture.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.ok(result.reason.includes(`service ${fixture.service("herdr")}: register failed; inspection absent; supervisor outcome failed${fixture.scheduler === undefined ? " at bootstrap" : ";"}`), result.reason);
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as import("../src/host-install-record.ts").InstallRecord;
    assert.deepEqual(record.pendingRestarts, ["herdr", "connector"].map(fixture.service));
    assert.equal(record.services[fixture.service("sidecar")]!.pending, null);
    assert.ok(record.services[fixture.service("sidecar")]!.appliedDigest !== null);
    assert.ok(record.services[fixture.service("herdr")]!.pending !== null);
    assert.equal(record.services[fixture.service("herdr")]!.recorded, null);
    assert.equal(record.services[fixture.service("connector")]!.pending, null);
    assert.equal(record.services[fixture.service("connector")]!.recorded, null);
    fixture.launchctl.bootstrapFailureLabels.clear();
    await installed(fixture, rerun);
    const recovered = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as import("../src/host-install-record.ts").InstallRecord;
    assert.deepEqual(recovered.pendingRestarts, []);
  });
});

void test("configuration changes restart kept definitions, and interruption after config commit is recovered on rerun", async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    const definition = () => fixture.scheduler === undefined ? readFile(fixture.sidecarDefinitionPath, "utf8")
      : Promise.resolve(fixture.scheduler.tasks.get(fixture.service("sidecar"))![1]!.text);
    const oldDefinition = await definition();
    let committed = false;
    const failing = {
      ...fixture.context,
      writeOperations: {
        ...nodeConfigWriteOperations,
        async commitReplacing(temporary: string, target: string) {
          if (target === fixture.paths.recordPath && committed) throw new Error("simulated config/restart interruption");
          await nodeConfigWriteOperations.commitReplacing(temporary, target);
          if (target === fixture.paths.configPath) committed = true;
        },
      },
    };
    const access = { ...rerun, accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "b".repeat(64) };
    assert.equal((await runInstall(access, failing)).status, "refused");
    assert.ok((await rawConfig(fixture)).sidecar.access !== undefined);
    fixture.launchctl.calls.length = 0;
    const taskCount = fixture.scheduler?.operations.length;
    await installed(fixture, rerun);
    assert.equal(await definition(), oldDefinition);
    if (fixture.scheduler === undefined) assert.ok(fixture.launchctl.calls.some((call) => call[1] === "bootout" && call[2]?.endsWith(`/${fixture.service("sidecar")}`)));
    else assert.ok(fixture.scheduler.operations.slice(taskCount).includes(`replace ${fixture.service("sidecar")}`));
  });
});

const answering = (fixture: Fixture, recorded?: number[]): InstallContext => ({ ...fixture.context, host: { ...fixture.context.host,
  ...(recorded === undefined ? {} : { recordOutage: (startedAtMs: number) => { recorded.push(startedAtMs); return Promise.resolve(); } }),
  readiness: (inputs: ReadinessInputs) => {
    inputs.onHttpReady?.();
    return Promise.resolve({ ready: true });
  } } });
const accessRerun = () => ({ ...rerun, accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "b".repeat(64) });
const outageOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

/** A sidecar that answers until its replacement is starting, stops answering there, and answers again after back(). */
function restartingSidecar(fixture: Fixture, stopping: () => void = () => {}) {
  let down = false;
  const seenDown = Promise.withResolvers<void>(), seenBack = Promise.withResolvers<void>();
  let stopped = false;
  fixture.launchctl.control.afterBootstrap = async (label) => {
    if (label !== fixture.service("sidecar")) return;
    stopping();
    down = stopped = true;
    await seenDown.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return {
    health: () => { if (down) seenDown.resolve(); else if (stopped) seenBack.resolve(); return Promise.resolve(!down); },
    async back() { down = false; await seenBack.promise; await new Promise<void>((resolve) => setImmediate(resolve)); },
  };
}
const watching = (context: InstallContext, sidecarHealth: () => Promise<boolean>): InstallContext => ({ ...context, host: { ...context.host, sidecarHealth } });

void test("replacing the running sidecar records one host outage ending at HTTP readiness", { ...outageOptions, ...launchdOnly }, async (context) => sandbox(async (fixture) => {
  await installed(fixture);
  const collector = await outageCollector(context, fixture.paths.configPath);
  let sent = 0;
  const base = answering(fixture);
  // It stays unanswered to the look, so readiness is what sees it back.
  const counted = watching({ ...base, host: { ...base.host, recordOutage: (...outage) => { sent++; return emitHostOutage(...outage); } } }, restartingSidecar(fixture).health);
  const before = Date.now();
  assert.equal((await runInstall(accessRerun(), counted)).status, "written");
  const after = Date.now();
  assert.equal(sent, 1);
  const [outage] = await collector.next();
  assert.equal(outage!["event.name"], "cairn.transport_drop");
  assert.deepEqual([outage!.source, outage!.cause, outage!.hop], ["host", "planned-restart", "origin-to-sidecar"]);
  assert.ok(Number(outage!.started_at_ms) >= before);
  assert.ok(Number(outage!.started_at_ms) + Number(outage!.duration_ms) <= after);
}));

void test("an install whose host outage cannot be sent still succeeds", { ...outageOptions, ...launchdOnly }, async () => sandbox(async (fixture) => {
  await installed(fixture);
  await mkdir(join(dirname(fixture.paths.configPath), "grafana-cloud.env"));
  const outcome = await runInstall(accessRerun(), watching(answering(fixture), restartingSidecar(fixture).health));
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
}));

/** A release move replaces the sidecar and then the connector; the sidecar is back before the connector starts. */
async function replaceWithLaterConnector(fixture: Fixture, context: test.TestContext, connectorStarts: () => void) {
  await installed(fixture);
  const next = await nextRelease(fixture);
  let now = 1_000;
  context.mock.method(Date, "now", () => now);
  // Time passes while the replacement is prepared, before the sidecar goes away.
  const sidecar = restartingSidecar(fixture, () => { now = 5_000; });
  const stopSidecar = fixture.launchctl.control.afterBootstrap!;
  fixture.launchctl.control.afterBootstrap = async (label) => {
    if (label === fixture.service("connector")) { now = 50_000; return connectorStarts(); }
    await stopSidecar(label);
    if (label === fixture.service("sidecar")) await sidecar.back();
  };
  const recorded: number[][] = [];
  const base = answering(fixture);
  const outcome = await runInstall(rerun, watching({ ...next, host: { ...base.host,
    recordOutage: (startedAtMs: number, durationMs: number) => { recorded.push([startedAtMs, durationMs]); return Promise.resolve(); } } }, sidecar.health));
  return { outcome, recorded };
}

void test("the outage ends when the sidecar answers, before a later service has started", { ...outageOptions, ...launchdOnly }, async (context) => sandbox(async (fixture) => {
  const { outcome, recorded } = await replaceWithLaterConnector(fixture, context, () => {});
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.deepEqual(recorded, [[5_000, 0]]);
}));

void test("a later service that fails after the sidecar is back still records the outage", { ...outageOptions, ...launchdOnly }, async (context) => sandbox(async (fixture) => {
  const { outcome, recorded } = await replaceWithLaterConnector(fixture, context, () => { throw new Error("connector start failed"); });
  assert.equal(outcome.status, "refused");
  assert.deepEqual(recorded, [[5_000, 0]]);
}));

void test("a sidecar replace that fails, or a sidecar that was not answering, records no host outage", { ...outageOptions, ...launchdOnly }, async () => sandbox(async (fixture) => {
  await installed(fixture);
  const sidecar = restartingSidecar(fixture);
  const manager = fixture.launchctl.manager;
  const failing: ServiceManager = { ...manager, replace: async (spec, ...rest) => {
    const result = await manager.replace(spec, ...rest);
    if (serviceName(spec.target) !== fixture.service("sidecar")) return result;
    await sidecar.back();
    return { outcome: "failed", name: fixture.service("sidecar"), step: "bootstrap", message: "refused" };
  } };
  const recorded: number[] = [];
  const base = answering(fixture, recorded);
  assert.equal((await runInstall(accessRerun(), watching({ ...base, host: { ...base.host, manager: failing } }, sidecar.health))).status, "refused");
  assert.deepEqual(recorded, []);
  delete fixture.launchctl.control.afterBootstrap;
  let looks = 0;
  const silentAtFirst = () => Promise.resolve(looks++ > 0);
  assert.equal((await runInstall(accessRerun(), watching(answering(fixture, recorded), silentAtFirst))).status, "written");
  assert.ok(looks > 0, "the replace looked at the sidecar");
  assert.deepEqual(recorded, []);
}));

void test("empty and truncated host credentials refuse before any secret output", async () => {
  await sandbox(async (fixture) => {
    await mkdir(dirname(fixture.paths.credentialPath), { recursive: true, mode: 0o700 });
    for (const text of ["", "{", JSON.stringify({ nodeId: "other-node", secret: "x".repeat(32) })]) {
      await writeFile(fixture.paths.credentialPath, text);
      assert.equal((await runInstall(request, fixture.context)).status, "refused");
      assert.equal(fixture.output.length, 0);
    }
    await rm(fixture.paths.credentialPath);
    await installed(fixture);
  });
});

void test("empty, malformed and invalid install records refuse by path without changing prior bytes", async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    for (const text of ["", "{", JSON.stringify({ version: 1, services: {}, pendingRestarts: ["unknown"], tunnelDigest: null })]) {
      await writeFile(fixture.paths.recordPath, text);
      const before = await treeBytes(fixture.root);
      const result = await runInstall(rerun, fixture.context);
      assert.equal(result.status, "refused");
      if (result.status === "refused") assert.ok(result.reason.includes(fixture.paths.recordPath));
      assert.deepEqual(await treeBytes(fixture.root), before);
    }
  });
});

void test("the install lock refuses concurrent writers and the temp sweep leaves unrelated names", async () => {
  await sandbox(async (fixture) => {
    const lock = await tryTakeRunLock(fixture.paths.lockPath);
    assert.equal(lock.kind, "held");
    if (lock.kind !== "held") return;
    try {
      const result = await runInstall(request, fixture.context);
      assert.deepEqual(result, { status: "refused", reason: "install-running" });
    } finally { lock.lock.release(); }
    await mkdir(dirname(fixture.paths.configPath), { recursive: true });
    const unrelated = `${fixture.paths.configPath}.keep.tmp`;
    const priorWriterTemp = `${fixture.paths.configPath}.123.${randomUUID()}.tmp`;
    await writeFile(unrelated, "keep");
    await writeFile(priorWriterTemp, "prior writer");
    await installed(fixture);
    assert.equal(await readFile(unrelated, "utf8"), "keep");
    if (process.platform === "win32") assert.equal(await readFile(priorWriterTemp, "utf8"), "prior writer");
    else await assert.rejects(readFile(priorWriterTemp));
  });
});

void test("readiness checks every kept service and refuses a connector miss without claiming success", async () => {
  await sandbox(async (fixture) => {
    await installed(fixture);
    let count = 0;
    let agentKinds: ReadinessInputs["agentKinds"] | undefined;
    const context = { ...fixture.context, host: { ...fixture.context.host, readiness: (inputs: ReadinessInputs) => {
      agentKinds = inputs.agentKinds;
      count = inputs.services.length;
      return Promise.resolve({ ready: false as const, reason: "connector not ready; missing spawn capabilities" });
    } } };
    const result = await runInstall(rerun, context);
    assert.deepEqual(agentKinds, ["claude", "codex"]);
    assert.equal(count, 3);
    assert.equal(result.status, "refused");
    assert.ok(!fixture.output.some((line) => line.includes("public hostnames work")));
  });
});

const spawnReadinessOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

function installWithSpawnReadiness(signal: AbortSignal, listenForSpawn: boolean) {
  return sandbox(async (fixture) => {
    const server = createServer((incoming, response) => response.end(incoming.url === "/" ? "<html>test</html>" : '{"accessVerification":"local"}'));
    const sockets = new WebSocketServer({ server });
    let relay: Awaited<ReturnType<typeof startSpawnRelayListener>> | undefined;
    const sidecarError = Promise.withResolvers<never>();
    void sidecarError.promise.catch(() => undefined);
    let subscriptions = 0;
    sockets.on("connection", socket => socket.on("message", (bytes) => {
      const text = Array.isArray(bytes) ? Buffer.concat(bytes).toString("utf8") : bytes instanceof ArrayBuffer ? Buffer.from(bytes).toString("utf8") : bytes.toString("utf8");
      const message = JSON.parse(text) as { type: string; requestId: string };
      if (message.type === "hello") socket.send(JSON.stringify({ type: "hello.ack", requestId: message.requestId, protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, ownerId: randomUUID(), capabilities: [] }));
      if (message.type !== "agent.feed.subscribe") return;
      subscriptions++;
      void (async () => {
        if (listenForSpawn) {
          const config = (await rawConfig(fixture)).connector!;
          const { secret } = JSON.parse(await readFile(config.uplink.credentialPath, "utf8")) as { secret: string };
          relay = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(config.paths.stateRoot), key: deriveLaneStartKey(secret),
            relay: () => { throw new Error("Install readiness must not start an agent"); },
            checkSpawnReadiness: () => Promise.resolve({ ready: false, reason: "Agent identities unavailable" }),
          });
        }
        socket.send(JSON.stringify({ type: "agent.feed.status", nodeId: request.nodeId, status: "feed-available",
          actionCapabilities: SPAWN_ACTION_CAPABILITIES, agentCliPresence: { claude: "present", codex: "present" } }));
      })().catch(sidecarError.reject);
    }));
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening", { signal });
      const address = server.address();
      assert.ok(address !== null && typeof address !== "string");
      const host = { ...fixture.context.host };
      delete host.readiness;
      const context = { ...fixture.context, host };
      const outcome = await Promise.race([runInstall({ ...request, sidecarPort: address.port }, context), sidecarError.promise]);
      assert.equal(subscriptions, 1);
      assert.ok(outcome.status === "refused", `Expected an install refusal, got ${outcome.status}`);
      if (listenForSpawn) assert.equal(outcome.reason, "Agent identities unavailable");
      else assert.match(outcome.reason, /^Spawn relay unavailable \(connect (?:ENOENT|ECONNREFUSED)\b/u);
    } finally {
      for (const socket of sockets.clients) socket.terminate();
      await relay?.close();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, SOCKET_FIXTURE_PARENT);
}

void test("host install refuses a failed connector self-check after the feed reports ready", spawnReadinessOptions,
  ({ signal }) => installWithSpawnReadiness(signal, true));
void test("host install names an unreachable spawn relay after the feed reports ready", spawnReadinessOptions,
  ({ signal }) => installWithSpawnReadiness(signal, false));

for (const failure of ["config-commit", "registration", "readiness"] as const) void test(`post-mint ${failure} failure refuses without leaking a secret`, async () => {
  await sandbox(async (fixture) => {
    let token = "";
    const sentinel = randomUUID();
    const fail = () => { throw new Error(token || sentinel); };
    const context: InstallContext = {
      ...fixture.context,
      host: {
        ...fixture.context.host,
        readiness: () => {
          if (failure === "readiness") fail();
          return Promise.resolve({ ready: true });
        },
      },
      writeOperations: {
        ...nodeConfigWriteOperations,
        async writeNewFile(path: string, text: string) {
          if (path.startsWith(`${fixture.paths.configPath}.`)) token = (JSON.parse(text) as { sidecar: { authToken: string } }).sidecar.authToken;
          await nodeConfigWriteOperations.writeNewFile(path, text);
        },
        async commitWithoutReplacing(temporary: string, target: string) {
          if (failure === "config-commit" && target === fixture.paths.configPath) fail();
          await nodeConfigWriteOperations.commitWithoutReplacing(temporary, target);
        },
      },
    };
    if (failure === "registration") fixture.launchctl.control.afterBootstrap = () => Promise.reject(new Error(token));
    const result = await runInstall(request, context);
    assert.equal(result.status, "refused");
    assert.ok(!JSON.stringify(result).includes(sentinel));
    if (token !== "") {
      assert.ok(!JSON.stringify(result).includes(token));
      assert.ok(!JSON.stringify(fixture.launchctl.calls).includes(token));
      if (fixture.scheduler !== undefined) assert.ok(!JSON.stringify([...fixture.scheduler.tasks.values()]).includes(token));
      assert.equal(fixture.output.filter((line) => line.includes(token)).length, failure === "config-commit" ? 0 : 1);
      const files = await treeBytes(fixture.root);
      for (const [path, bytes] of Object.entries(files)) if (path !== fixture.paths.configPath.slice(fixture.root.length)) assert.ok(!Buffer.from(bytes, "base64").includes(token), path);
    } else assert.equal(fixture.output.length, 0);
  });
});

void test("host argument parsing carries every explicit option and leaves stored choices unset on reruns", () => {
  const id = randomUUID();
  const flags = ["install", "--role", "host", "--browser-origin", request.browserOrigin!, "--uplink-hostname", request.uplinkHostname!, "--corpus-repository", request.corpusRepository!, "--review-research-host", "research-node", "--tunnel-id", id, "--tunnel-credentials-file", "/tmp/credentials.json", "--access-team-domain", `team.${DOMAIN}`, "--access-audience-tag", "d".repeat(64), "--session", "named", "--herdr", "/tmp/herdr", "--cloudflared", "/tmp/cloudflared"];
  const parsed = parseInstallArguments(flags, "host-node");
  assert.equal(parsed.role, "host");
  if (parsed.role === "host") assert.deepEqual(parsed, { ...request, nodeIdDefaulted: true, tunnelId: id, tunnelCredentialsFile: "/tmp/credentials.json", accessTeamDomain: `team.${DOMAIN}`, accessAudienceTag: "d".repeat(64), session: "named", herdr: "/tmp/herdr", cloudflared: "/tmp/cloudflared" });
  assert.deepEqual(parseInstallArguments(["install", "--role", "host"], "host-node"), { ...rerun, nodeIdDefaulted: true });
});

async function checkInstallLock() {
  await sandbox(async (fixture) => {
    const host = fixture.context.host;
    assert.ok(host?.manager !== undefined);
    const base = host.manager;
    const states: string[] = [];
    const probe = async (): Promise<void> => {
      const attempt = await tryTakeRunLock(fixture.paths.lockPath);
      states.push(attempt.kind);
      if (attempt.kind === "held") attempt.lock.release();
    };
    const manager: typeof base = {
      ...base,
      register: async (spec) => { await probe(); return base.register(spec); },
      replace: async (spec, beforeStop) => { await probe(); return base.replace(spec, beforeStop); },
      remove: async (target) => { await probe(); return base.remove(target); },
    };
    const outcome = await runInstall(request, { ...fixture.context, host: { ...host, manager } });
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    assert.ok(states.length > 0, "the install changed no service");
    assert.deepEqual([...new Set(states)], ["busy"]);
  });
}

void test("a macOS host whose only agent is agy installs, and its record stays readable", launchdOnly, async () => sandbox(async fixture => {
  const tools = join(fixture.root, "agy tools");
  await mkdir(tools, { mode: 0o700 });
  await writeFile(join(tools, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  fixture.launchctl.control.proveAntigravity = true;
  const resolveCli = (command: string) => command === "agy"
    ? Promise.resolve({ found: true as const, command, directory: tools, executable: join(tools, command) })
    : ["claude", "codex", "agy-launcher"].includes(command) ? Promise.resolve({ found: false as const, command, absent: true as const, detail: "not installed" })
      : fixtureCliResolver(command);
  fixture.launchctl.control.resolveCli = resolveCli;
  const context = { ...fixture.context, host: { ...fixture.context.host, resolveCli } };
  for (const install of [request, rerun]) {
    const outcome = await runInstall(install, context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.deepEqual([saved.agentKinds, saved.antigravityPaths], [["gemini"], { binary: join(tools, "agy") }]);
    assert.match(saved.services[fixture.service("connector")]!.recorded![0]!.text, /<key>CAIRN_INSTALLED_AGENT_KINDS<\/key><string>gemini<\/string>/u);
  }
}));

void test("a macOS host update whose agy lookup fails beside Claude Code changes no service and says so once", launchdOnly, async () => sandbox(async fixture => {
  const desk = agentDesk(fixture.root);
  await desk.install({ claude: "a", agy: "g" });
  fixture.launchctl.control.proveAntigravity = true;
  fixture.launchctl.control.resolveCli = desk.resolveCli;
  const run = async (install: Parameters<typeof runInstall>[0], resolveCli: AgentCliResolver) => {
    const [calls, printed]: [number, string[]] = [fixture.launchctl.calls.length, []];
    const outcome = await runInstall(install, { ...fixture.context, print: line => { printed.push(line); }, host: { ...fixture.context.host, resolveCli } });
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.match(saved.services[fixture.service("connector")]!.recorded![0]!.text, /<key>CAIRN_INSTALLED_AGENT_KINDS<\/key><string>claude<\/string>/u);
    return { agents: [saved.agentKinds, saved.antigravityPaths], changed: fixture.launchctl.calls.slice(calls).filter(call => ["bootout", "bootstrap"].includes(call[1]!)), printed: printed.filter(line => line.includes("Gemini")) };
  };
  const first = await run(request, desk.resolveCli);
  assert.deepEqual(first.agents, [["claude"], { binary: join(desk.folder("g"), "agy") }]);
  const failed = await run(rerun, command => command === "agy" ? Promise.resolve({ found: false, command, detail: "login shell failed" }) : desk.resolveCli(command));
  assert.deepEqual(failed, { agents: first.agents, changed: [], printed: ["Gemini left as it was: agy lookup failed: login shell failed"] });
}));

void test("a first macOS host install whose Claude Code lookup fails beside agy stops and names the lookup", launchdOnly, async () => sandbox(async fixture => {
  const desk = agentDesk(fixture.root);
  await desk.install({ agy: "g" });
  const resolveCli: AgentCliResolver = command => command === "claude" ? Promise.resolve({ found: false, command, detail: "login shell failed" }) : desk.resolveCli(command);
  const outcome = await runInstall(request, { ...fixture.context, host: { ...fixture.context.host, resolveCli } });
  assert.equal(outcome.status, "refused");
  assert.match(outcome.status === "refused" ? outcome.reason : "", /Could not check claude: login shell failed/u);
  assert.equal(fixture.launchctl.calls.some(call => call[1] === "bootstrap"), false);
}));

void test("macOS host setup registers one Antigravity pair and refuses a changed approved executable", launchdOnly, async () => sandbox(async fixture => {
  const tools = join(fixture.root, "agy tools");
  await mkdir(tools, { mode: 0o700 });
  const paths = { binary: join(tools, "agy"), launcher: join(tools, "agy-launcher") };
  const executable = "#!/bin/sh\nexit 0\n";
  for (const path of Object.values(paths)) await writeFile(path, executable, { mode: 0o700 });
  const discoveries: string[] = [];
  fixture.launchctl.control.proveAntigravity = true;
  const context = { ...fixture.context, host: { ...fixture.context.host, resolveCli(command: string) {
    if (command !== "agy" && command !== "agy-launcher") return fixtureCliResolver(command);
    discoveries.push(command);
    return Promise.resolve({ found: true as const, command, directory: tools, executable: join(tools, command) });
  } } };
  const outcome = await runInstall(request, context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.deepEqual([...new Set(discoveries)], ["agy", "agy-launcher"]);
  const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  assert.deepEqual(saved.antigravityPaths, paths);
  for (const name of ["connector", "herdr"].map(fixture.service)) {
    const definition = saved.services[name]?.recorded?.[0]?.text;
    assert.ok(definition?.includes(`<key>CAIRN_AGY_PATH</key><string>${paths.binary}</string>`));
    assert.ok(definition?.includes(`<key>CAIRN_AGY_LAUNCHER_PATH</key><string>${paths.launcher}</string>`));
  }
  await writeFile(`${paths.binary}.next`, executable, { mode: 0o700 });
  const manager = fixture.launchctl.manager;
  await manager.remove({ kind: "launchd", label: fixture.service("herdr") });
  const changed = await runInstall(rerun, { ...context, host: { ...context.host, manager: { ...manager, async register(spec, apply) {
    if (spec.target.kind === "launchd" && spec.target.label === fixture.service("herdr")) await rename(`${paths.binary}.next`, paths.binary);
    return manager.register(spec, apply);
  } } } });
  assert.equal(changed.status, "refused");
  assert.match(changed.reason, /Antigravity paths changed/u);
}));

/** The receipt lines that name the setup check folder, as written; reading them back would merge a second record into the first. */
async function probeFolderRecords(environment: ConfigEnvironment, platform: NodeJS.Platform): Promise<unknown[]> {
  const lines = (await readFile(receiptPath(environment, platform)!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { path?: string; ownership?: string });
  return lines.filter(line => line.path === join(environment.HOME!, ".cairn", "setup-check")).map(line => line.ownership);
}

void test("a host update after adding agy keeps a reordered recorded Herdr and replaces the connector", launchdOnly, async () => sandbox(async (fixture) => {
  const desk = agentDesk(fixture.root);
  await desk.install({ claude: "a" });
  fixture.launchctl.control.proveAntigravity = true;
  fixture.launchctl.control.resolveCli = desk.resolveCli;
  const gateway = await gatewayHost(fixture);
  // --restart-herdr needs the restore handler, which a host has only with the model gateway.
  const context = { ...gateway.context, host: { ...gateway.context.host, resolveCli: desk.resolveCli,
    herdrRead: () => Promise.resolve({ type: "agent_list" as const, agents: [] }) } };
  const first = await runInstall(gateway.request, context);
  assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const saved = record.services[fixture.service("herdr")]!;
  const definition = saved.recorded![0]!;
  const reordered = definition.text.replace("/usr/bin:/bin:", "/bin:/usr/bin:");
  assert.notEqual(reordered, definition.text);
  await writeFile(definition.path, reordered, { mode: 0o600 });
  saved.recorded = [{ path: definition.path, text: reordered }];
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  await desk.install({ claude: "a", agy: "g" });
  for (const pass of ["first", "second"]) {
    const [calls, lines] = [fixture.launchctl.calls.length, fixture.output.length];
    const outcome = await runInstall(rerun, context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const after = (JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).services[fixture.service("herdr")]!;
    const changed = fixture.launchctl.calls.slice(calls).filter(call => ["bootout", "bootstrap", "kickstart"].includes(call[1]!) && call.join(" ").includes(fixture.service("herdr")));
    const connector = fixture.launchctl.calls.slice(calls).some(call => call[1] === "bootstrap" && call.join(" ").includes(fixture.service("connector")));
    assert.equal(connector, pass === "first", pass);
    assert.deepEqual({ pass, changed, text: await readFile(definition.path, "utf8"), recorded: after.recorded?.[0]?.text, digest: after.appliedDigest,
      kept: fixture.output.slice(lines).filter(line => line === "Rerun with --restart-herdr to add new agents to Herdr (ends its panes).").length },
    { pass, changed: [], text: reordered, recorded: reordered, digest: saved.appliedDigest, kept: 1 });
  }
  assert.equal((await checkSetupHost({ ...rerun }, { ...context, servicePrefix: HOST_INSTALL_SERVICE_PREFIX }, new AbortController().signal)).state, "done-and-ours");
  assert.notEqual((await checkSetupHost({ ...rerun, restartHerdr: true }, { ...context, servicePrefix: HOST_INSTALL_SERVICE_PREFIX }, new AbortController().signal)).state, "done-and-ours");
  const consented = await runInstall({ ...rerun, restartHerdr: true }, context);
  assert.equal(consented.status, "written", consented.status === "refused" ? consented.reason : "");
  assert.match(await readFile(definition.path, "utf8"), /CAIRN_AGY_PATH/u);
}));

void test("a local host installs, checks, and reruns without cloudflared or a tunnel service", launchdOnly, async () => sandbox(async (fixture) => {
  const resolveWithoutCloudflared: AgentCliResolver = (command) =>
    command === "cloudflared" ? Promise.resolve({ found: false, command, absent: true, detail: "cloudflared not installed" }) : fixtureCliResolver(command);
  const context = { ...fixture.context, host: { ...fixture.context.host, resolveCli: resolveWithoutCloudflared } };
  const localRequest: HostInstallRequest = { role: "host", nodeId: request.nodeId, local: true, overwrite: false };

  assert.equal((await checkSetupHost(localRequest, { ...context, servicePrefix: fixture.context.host!.servicePrefix! }, new AbortController().signal)).state, "absent");
  const outcome = await runInstall(localRequest, context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  const saved = configSchema.parse(await rawConfig(fixture));
  assert.equal(hostInstallMode(saved), "local");
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  assert.deepEqual(Object.keys(record.services).sort(), expectedHostCompletion("local").requiredServices.map(fixture.service).sort());
  assert.equal(fixture.launchctl.loaded.has(fixture.service("tunnel")), false);
  assert.ok(fixture.output.includes("access: local only (this computer)"), fixture.output.join("\n"));
  assert.deepEqual(
    fixture.output.filter(line => /^[1-5]\. /u.test(line)),
    [
      "1. Run cairn corpus init.",
      "2. Rerun cairn install --role host after corpus init.",
      "3. Run cairn open to open Cairn on this computer.",
      `4. Review and research MCP host: ${request.nodeId}.`,
    ],
  );
  assert.equal(fixture.output.some(line => line.includes("cloudflared") || line.includes("setup connect")), false, fixture.output.join("\n"));

  assert.equal((await checkSetupHost(rerun, { ...context, servicePrefix: fixture.context.host!.servicePrefix! }, new AbortController().signal)).state, "done-and-ours");
  const rerunOutcome = await runInstall(rerun, context);
  assert.equal(rerunOutcome.status, "written", rerunOutcome.status === "refused" ? rerunOutcome.reason : "");
  assert.equal(hostInstallMode(configSchema.parse(await rawConfig(fixture))), "local");
}));

void test("first install without --local or domain still requires cloudflared", launchdOnly, async () => sandbox(async (fixture) => {
  const resolveWithoutCloudflared: AgentCliResolver = (command) =>
    command === "cloudflared" ? Promise.resolve({ found: false, command, absent: true, detail: "cloudflared not installed" }) : fixtureCliResolver(command);
  const context = { ...fixture.context, host: { ...fixture.context.host, resolveCli: resolveWithoutCloudflared } };
  const outcome = await runInstall({ role: "host", nodeId: request.nodeId, overwrite: false }, context);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /cannot resolve cloudflared; CLI status is present only, never logged in\. Use --local/u);
}));

const localHost = { ...rerun, local: true } as const;
const webHost = async (fixture: Fixture) => ({ ...request, ...await tunnel(fixture), reviewResearchHost: request.nodeId, accessTeamDomain: `team.${DOMAIN}`,
  accessAudienceTag: "a".repeat(64), accessOperatorEmail: `operator@${DOMAIN}` });
void withSharedPowerShell(() => Promise.all([
  test("CAI-3088: an install registers and replaces services only while it holds the shared install lock", checkInstallLock),
  test("a failed or interrupted local cutover rolls back config and the new tunnel", () => sandbox(async fixture => {
    const writer = () => process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations;
    const context = { ...fixture.context, host: { ...fixture.context.host, deferLauncher: true }, writeOperations: writer(),
      progress: { isTerminal: false, write: (line: string) => fixture.output.push(line) } };
    await installed({ ...fixture, context }, localHost);
    const { configPath, recordPath, tunnelConfigPath, cairnState } = fixture.paths;
    const web = await webHost(fixture), before = await readFile(configPath), configDirectory = dirname(configPath);
    const refusal = (installContext: InstallContext, input = web) =>
      runInstall(input, installContext).then(outcome => outcome.status === "refused" ? outcome.reason : assert.fail("cutover was written"));
    const checkpoint = hostCutoverPath(fixture.paths), tunnelName = fixture.service("tunnel"), loaded = () => fixture.launchctl.loaded.has(tunnelName);
    const signIns = [LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME].map(name => join(cairnState, name));
    const assertRolledBack = async () => {
      assert.deepEqual([await readFile(configPath), loaded()], [before, false]);
      for (const path of [tunnelConfigPath, checkpoint]) await assert.rejects(stat(path), { code: "ENOENT" });
      const record = JSON.parse(await readFile(recordPath, "utf8")) as InstallRecord;
      assert.deepEqual([record.services[tunnelName], record.tunnelDigest], [undefined, null]);
      for (const path of signIns) assert.equal(await readFile(path, "utf8"), "local state");
    };
    await Promise.all(signIns.map(path => writer().writeNewFile(path, "local state")));
    assert.equal((await runHostInstall(web, context, "configuration")).status, "refused");
    await assertRolledBack();
    const assertUnsafeDirectory = async (installContext: InstallContext) => {
      await chmod(configDirectory, 0o755);
      assert.ok((await refusal(installContext)).includes(`${configDirectory}: mode 0755`));
      await chmod(configDirectory, 0o700);
    };
    if (!fixture.scheduler) await assertUnsafeDirectory(context).then(assertRolledBack);
    const herdrConfig = (await rawConfig(fixture)).connector!.restartResume!.configPath, starts: string[] = [];
    fixture.launchctl.control.afterBootstrap = async name => {
      const mode = hostInstallMode(await rawConfig(fixture));
      if (mode === "local") assert.match(await readFile(herdrConfig, "utf8"), /resume_agents_on_restore = false/u);
      starts.push(`${name}:${mode}`);
    };
    const bytes = () => Promise.all([configPath, recordPath, checkpoint, tunnelConfigPath].map(path => readFile(path)));
    let pending: Buffer[] = [];
    assert.match(await refusal({ ...context, host: { ...context.host, readiness: async () => {
      assert.ok(loaded());
      pending = await bytes();
      await appendFile(configPath, "\n");
      throw new Error("Web readiness refused");
    } } }), /Cannot roll back a changed file/u);
    await writeFile(configPath, pending[0]!);
    const recovering = { ...context, writeOperations: writer() }, expectHostStateFile = join(fixture.root, "snapshot.json");
    assert.deepEqual(await checkSetupHost({ ...web, accessAudienceTag: "b".repeat(64) },
      { ...recovering, servicePrefix: fixture.service("") }, new AbortController().signal), { state: "absent" });
    const assertPending = async () => assert.deepEqual([await bytes(), loaded()], [pending, true]);
    const { snapshot } = await readHostStateSnapshot({ paths: fixture.paths, context: { ...context, servicePrefix: fixture.service("") },
      manager: fixture.launchctl.manager, record: JSON.parse(pending[1]!.toString()) as InstallRecord, tunnelCredentialsFile: web.tunnelCredentialsFile });
    await writeFile(expectHostStateFile, JSON.stringify(snapshot));
    assert.equal(await refusal({ ...recovering, host: { ...recovering.host, privatePublication: () => assert.fail("changed ACLs") } }, { ...web, expectHostStateFile }),
      "Finish the pending web address upgrade before using --expect-host-state.");
    await assertPending();
    if (!fixture.scheduler) {
      await assertUnsafeDirectory(recovering).then(assertPending);
      await link(checkpoint, `${checkpoint}.${process.pid}.${randomUUID()}.tmp`);
    } else fixture.scheduler.disabled.add(tunnelName);
    await writeFile(herdrConfig, "[session]\nresume_agents_on_restore = true\n");
    await installed({ ...fixture, context: recovering }, localHost);
    assert.ok(fixture.output.some(line => line.includes("restoring local host services")));
    await assertRolledBack();
    for (const service of ["sidecar", "connector"].map(fixture.service)) assert.equal(starts.findLast(entry => entry.startsWith(service + ":")), service + ":local");
    const connector = fixture.service("connector"), firstRestart = starts.length;
    fixture.launchctl.bootstrapOnceFailures.add(connector);
    assert.equal((await runInstall(web, context)).status, "refused");
    assert.equal(starts.find((entry, index) => index >= firstRestart && entry.startsWith(connector + ":")), connector + ":local");
    await installed({ ...fixture, context }, web);
    for (const path of signIns) await assert.rejects(stat(path), { code: "ENOENT" });
  }))]));
void test("verified cutover replaces only the plane and retries local sign-in retirement", launchdOnly, async () => {
  for (const failNotify of [false, true]) await sandbox(async fixture => {
    await installed(fixture, localHost);
    const notify = join(fixture.context.repositoryRoot, "packages", "notify"), bin = join(notify, "dist", "bin.js");
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(join(notify, "package.json"), '{"name":"@cairn/notify","bin":{"cairn-notify":"dist/bin.js"}}');
    await writeFile(bin, "");
    const notifications = { hostNodeId: request.nodeId, bindHost: [192, 168, 1, 2].join("."), port: 8791, stateDirectory: join(fixture.root, "notify"),
      ntfy: { serverUrl: `https://ntfy.${DOMAIN}`, topic: "fixture", token: randomUUID() }, sources: { email: randomUUID() } };
    await writeFile(fixture.paths.configPath, JSON.stringify({ ...await rawConfig(fixture), notifications }));
    await installed(fixture, localHost);
    const web = await webHost(fixture), context = { ...fixture.context, servicePrefix: fixture.service("") };
    const signal = new AbortController().signal, host = { ...context.host, resolveCli: (command: string) =>
      command === "cloudflared" ? assert.fail("looked up cloudflared before recognizing the mode change") : fixtureCliResolver(command) };
    assert.deepEqual(await checkSetupHost(web, { ...context, host }, signal), { state: "absent" });
    const [blocked, recovery, ...kept] = [LOCAL_SIGN_IN_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME]
      .map(name => join(fixture.paths.cairnState, name)) as [string, string, string, string];
    for (const path of [recovery, ...kept]) await writeFile(path, "local state", { mode: 0o600 });
    await symlink(kept[0], blocked);
    const credential = await readFile(fixture.paths.credentialPath);
    if (failNotify) { await writeFile(bin, "new notify"); fixture.launchctl.bootstrapOnceFailures.add(fixture.service("notify")); }
    fixture.launchctl.calls.length = 0;
    await installed(fixture, web);
    const jobs = (verb: string) => fixture.launchctl.calls.filter(call => call[1] === verb).map(call => basename(call.at(-1)!, ".plist")).sort();
    if (!failNotify) assert.deepEqual([jobs("bootstrap"), jobs("bootout")],
      [["connector", "sidecar", "tunnel"].map(fixture.service), ["connector", "sidecar"].map(fixture.service)]);
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.ok(record.services[fixture.service("notify")]?.appliedDigest);
    assert.deepEqual([record.notificationRetry?.operation, hostInstallMode(await rawConfig(fixture))], [failNotify ? "application" : undefined, "web-address"]);
    for (const path of [hostCutoverPath(fixture.paths), recovery]) await assert.rejects(stat(path), { code: "ENOENT" });
    assert.ok(fixture.warnings.some(line => line.startsWith(`Could not remove ${LOCAL_SIGN_IN_FILE_NAME}`)));
    assert.equal(await readFile(blocked, "utf8"), "local state");
    await unlink(blocked);
    await writeFile(blocked, "local state", { mode: 0o600 });
    assert.deepEqual(await checkSetupHost(web, context, signal, true), { state: "done-and-ours" });
    await assert.rejects(stat(blocked), { code: "ENOENT" });
    for (const path of kept) assert.equal(await readFile(path, "utf8"), "local state");
    assert.deepEqual(await readFile(fixture.paths.credentialPath), credential);
  });
});

void test("a web-address host install writes no hostMode and keeps its full service list", launchdOnly, async () => sandbox(async (fixture) => {
  const credentials = join(fixture.root, "tunnel-creds.json");
  await writeFile(credentials, "{}\n", { mode: 0o600 });
  const outcome = await runInstall({ ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, fixture.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  const raw = await rawConfig(fixture);
  assert.equal(Object.hasOwn(raw.sidecar, "hostMode"), false);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  assert.deepEqual(Object.keys(record.services).sort(), expectedHostCompletion("web-address").requiredServices.map(fixture.service).sort());
}));

void test("host install fails closed if a web-address tunnel config appears after a local preflight without cloudflared", launchdOnly, async () => sandbox(async (fixture) => {
  const credentials = join(fixture.root, "tunnel-creds.json");
  await writeFile(credentials, "{}\n", { mode: 0o600 });
  await installed(fixture, { ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials });
  const webConfigText = await readFile(fixture.paths.configPath, "utf8");
  const webConfig = JSON.parse(webConfigText) as Record<string, unknown>;
  const localConfig = structuredClone(webConfig) as { sidecar: Record<string, unknown>; tunnel: Record<string, unknown> };
  localConfig.sidecar.hostMode = "local";
  delete localConfig.sidecar.access;
  localConfig.tunnel = { name: "cairn-host-no-tunnel" };
  await writeFile(fixture.paths.configPath, JSON.stringify(localConfig));

  let swapped = false;
  const racingResolver: AgentCliResolver = async (command) => {
    if (command === "cloudflared") return { found: false, command, absent: true, detail: "cloudflared not installed" };
    if (!swapped) {
      swapped = true;
      await writeFile(fixture.paths.configPath, webConfigText);
    }
    return fixtureCliResolver(command);
  };
  const context = { ...fixture.context, host: { ...fixture.context.host, resolveCli: racingResolver } };
  const outcome = await runInstall(rerun, context);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /cannot register tunnel service without cloudflared/u);
}));

void test("checkedHostServicePlans still reports service conflicts when an earlier config problem is present", launchdOnly, async () => sandbox(async (fixture) => {
  const credentials = join(fixture.root, "tunnel-creds.json");
  await writeFile(credentials, "{}\n", { mode: 0o600 });
  await installed(fixture, { ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials });
  await writeFile(fixture.paths.tunnelConfigPath, "# modified outside installer\n", { mode: 0o600 });
  await writeFile(fixture.sidecarDefinitionPath, "foreign definition", { mode: 0o600 });
  const outcome = await runInstall(rerun, fixture.context);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.reason, /modified tunnel config requires --overwrite/u);
  assert.match(outcome.reason, new RegExp(`service-modified ${fixture.service("sidecar").replaceAll(".", "\\.")}`, "u"));
}));

void test("checkSetupHost for --local flags an existing tunnel service when config and record are absent", launchdOnly, async () => sandbox(async (fixture) => {
  const registered = await fixture.launchctl.manager.register({
    target: { kind: "launchd", label: fixture.service("tunnel") },
    program: process.execPath,
    arguments: ["tunnel"],
    workingDirectory: fixture.paths.home,
    environment: {},
    agentCommands: [],
    run: { kind: "always" },
  });
  assert.equal(registered.outcome, "registered");
  const checked = await checkSetupHost(
    { role: "host", nodeId: request.nodeId, local: true, overwrite: false },
    { ...fixture.context, servicePrefix: fixture.context.host!.servicePrefix! },
    new AbortController().signal,
  );
  assert.deepEqual(checked, { state: "conflicting", reason: "Host services exist without an owned configuration." });
}));

void test("checkSetupHost requests installation if the planned host mode differs from the inspected config", launchdOnly, async () => sandbox(async (fixture) => {
  const credentials = join(fixture.root, "tunnel-creds.json");
  await writeFile(credentials, "{}\n", { mode: 0o600 });
  await installed(fixture, { ...request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials });
  const webConfigText = await readFile(fixture.paths.configPath, "utf8");
  const webConfig = JSON.parse(webConfigText) as Record<string, unknown>;
  const localConfig = structuredClone(webConfig) as { sidecar: Record<string, unknown>; tunnel: Record<string, unknown> };
  localConfig.sidecar.hostMode = "local";
  delete localConfig.sidecar.access;
  localConfig.tunnel = { name: "cairn-host-no-tunnel" };
  await writeFile(fixture.paths.configPath, JSON.stringify(localConfig));

  let swapped = false;
  const resolveWithoutCloudflared: AgentCliResolver = (command) =>
    command === "cloudflared" ? Promise.resolve({ found: false, command, absent: true, detail: "cloudflared not installed" }) : fixtureCliResolver(command);
  const checked = await checkSetupHost(
    rerun,
    {
      ...fixture.context,
      servicePrefix: fixture.context.host!.servicePrefix!,
      host: { ...fixture.context.host, resolveCli: resolveWithoutCloudflared },
      phases: {
        mark: () => undefined,
        record: (name) => {
          if (!swapped && name.startsWith("host check: protected config read")) {
            swapped = true;
            writeFileSync(fixture.paths.configPath, webConfigText);
          }
        },
        end: () => undefined,
      },
    },
    new AbortController().signal,
  );
  assert.deepEqual(checked, { state: "absent" });
}));
