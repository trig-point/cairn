import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfigInput } from "@cairn/contract/config";
import { MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_CONTAINER_NAMES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { createWindowsConfigWriteOperations, securePrivateDirectory, withSharedPowerShell } from "@cairn/host-service";
import { readVerifiedKeptGateways } from "../src/kept-gateways.ts";
import { finishKeptGateway, planKeptGatewayRestore, restoreKeptGateway } from "../src/kept-gateway-restore.ts";
import { receiptSite } from "../src/install-receipt-writes.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { fakeContainerId, IMAGE_ID, keptHost, sandbox as oldInstall, scratchHome, uninstallContext } from "./support/uninstall-fixture.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { fixtureInstallPlatform, prepareHostFixture } from "./host-install-fixture.mts";
import { runHostInstall, runInstall, runUninstallCommand, type HostInstallRequest } from "./support/isolated-install-commands.mts";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { runSetupCommand } from "../src/setup-command.ts";
import { checkSetupHostConfig, createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import { handoffKeptHolder } from "../src/kept-gateway-inspection.ts";
import { confirmReplacementHolder, removeKeptWslHolder, verifyKeptWslHolder, verifyWslDockerRoute, type KeptWslRuntime, type KeptWslTask } from "../src/uninstall-wsl-holder.ts";

const domain = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
  reviewResearchHost: "research-node", corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, overwrite: false };
const name = "cliproxyapi", volume = "cliproxyapi-data", id = "a".repeat(64), imageId = `sha256:${"b".repeat(64)}`;
const manifest = { version: 1, kinds: ["gemini"], files: [], receiptImages: [], volumes: [{ name: volume, created: true }],
  containers: [{ name, volume, id, imageId, image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, ports: [CLIPROXYAPI_HOST_PORT], created: true, running: true, restart: "always" }] };
const docker = { ...ABSENT_DOCKER, run: (args: readonly string[]) => {
  if (args[0] === "context") return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ Endpoints: { docker: { Host: "unix:///run/docker-fixture" } } }) });
  assert.deepEqual(args.slice(0, 2), ["--host", "unix:///run/docker-fixture"]);
  return Promise.resolve({ exitCode: 0, stdout: args[2] === "container"
    ? JSON.stringify({ id, imageId, running: true, mounts: [{ Type: "volume", Name: volume }], label: "1" }) : "1" });
} };

function wslHandoffFixture() {
  const environment = { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\fixture", LOCALAPPDATA: "C:\\fixture\\local" };
  const kept: KeptWslTask = { name: "kept-model-gateways-wsl", distribution: "Kept Linux", socket: "unix:///run/kept-fixture",
    definitions: [{ path: "windows-task:\\kept-model-gateways-wsl", text: "Task/Settings/Enabled=dHJ1ZQ==" }] };
  const replacement = "cairn-wsl-holder";
  const launcher = "C:\\fixture\\cairn-wsl-holder.ps1";
  const encode = (value: string) => Buffer.from(value).toString("base64");
  const definitions = [{ path: "windows-task:\\cairn-wsl-holder", text: [
    `Task/Actions/Exec/Command=${encode(`C:\\fixture\\cairn-task-host-${"a".repeat(64)}.exe`)}`,
    `Task/Actions/Exec/Arguments=${encode(`"${launcher}"`)}`,
  ].join("\n") }, { path: launcher, text: "replacement launcher" }];
  const events: string[] = [];
  const state = { distro: kept.distribution, socket: kept.socket, native: false, nativeEndpoint: "npipe:///./pipe/docker_engine",
    marked: true, attached: true, present: true, healthy: true, missingDocker: false, linuxDocker: true, disabled: false, linuxPs: true };
  const ambient: Partial<Record<string, string>> = {};
  let now = 0;
  const result = (stdout: string, exitCode = 0) => Promise.resolve({ exitCode, stdout, stderr: "" });
  const printenv = (variables: readonly string[]) => {
    const values = variables.map(variable => ambient[variable]);
    return result(values.flatMap(value => value === undefined ? [] : [`${value}\n`]).join(""), values.includes(undefined) ? 1 : 0);
  };
  const runtime: KeptWslRuntime = {
    program: () => "C:\\Windows\\System32\\wsl.exe",
    run: (program, args) => {
      if (program === "docker") {
        if (state.missingDocker) return Promise.resolve({ exitCode: 127, stdout: "", stderr: "", spawnErrorCode: "ENOENT" });
        if (args[0] === "context") return result(state.nativeEndpoint);
        events.push("native probe");
        return state.native ? result("28.0.0") : result("", 1);
      }
      if (program.endsWith("tasklist.exe")) return result('"wsl.exe","42","Console","1","1 K"');
      if (args[0] === "--distribution") {
        assert.deepEqual(args.slice(0, 4), ["--distribution", kept.distribution, "--exec", "ps"]);
        events.push("read Linux holder");
        if (!state.linuxPs) return result("", 1);
        return result("999 998 sleep infinity\n" + (state.marked
          ? `110 1 sh -c sleep infinity & wait cairn-wsl-holder\n111 ${state.attached ? 110 : 1} sleep infinity\n` : ""));
      }
      if (args.includes("WSL_DISTRO_NAME")) return result(state.distro);
      if (args[1] === "printenv") return printenv(args.slice(2));
      if (args.includes("context")) return result(state.socket);
      events.push("WSL Docker probe");
      return state.linuxDocker ? result("28.0.0") : result("", 1);
    },
    manager: () => ({
      render: () => Promise.resolve({ status: "rendered", name: replacement, definitions }),
      inspect: (target, options) => {
        assert.equal(target.kind, "windows-task");
        if (target.taskName === replacement) return Promise.resolve(state.healthy
          ? { status: "present", name: replacement, definitions, loaded: true, running: true, processIds: [42], assetHealth: { host: "ok" } }
          : { status: "absent", name: replacement });
        assert.equal(target.taskName, kept.name);
        assert.equal(options, undefined);
        return Promise.resolve(state.present
          ? { status: "present", name: kept.name, loaded: !state.disabled, running: !state.disabled,
            definitions: state.disabled ? kept.definitions.map(definition => ({ ...definition, text: "Task/Settings/Enabled=ZmFsc2U=" })) : kept.definitions }
          : { status: "absent", name: kept.name });
      },
      remove: (target, expected) => {
        assert.deepEqual(target, { kind: "windows-task", taskName: kept.name });
        assert.deepEqual(expected, kept.definitions);
        events.push("remove kept task");
        state.present = false;
        return Promise.resolve({ outcome: "removed", name: kept.name, definitionPath: kept.definitions[0]!.path });
      },
      register: () => assert.fail("unexpected registration"),
      start: () => assert.fail("unexpected start"),
    }),
    clock: { now: () => now, wait: () => { now += 60_000; return Promise.resolve(); } },
  };
  const spec = { target: { kind: "windows-task" as const, taskName: replacement }, program: runtime.program(),
    arguments: ["--exec", "sh", "-c", "sleep infinity & wait", replacement], workingDirectory: environment.USERPROFILE,
    environment: {}, agentCommands: [], run: { kind: "always" as const } };
  const folder = "C:\\fixture\\kept";
  return { environment, kept, spec, runtime, folder, events, state, ambient, handoff: (afterStart?: () => void) => handoffKeptHolder(environment, folder, kept, () => {
    events.push("record replacement");
    return Promise.resolve();
  }, runtime, async (actual, beforeInstall) => {
    assert.deepEqual(actual, spec);
    await beforeInstall?.();
    events.push("start replacement task");
    afterStart?.();
    return runtime.manager(folder);
  }) };
}

void test("WSL takeover rejects Docker routes outside the kept endpoint", async () => {
  const { kept, runtime, events, state, ambient } = wslHandoffFixture();
  const check = () => verifyWslDockerRoute(runtime, kept, {}, new AbortController().signal);
  assert.equal(await check(), undefined);
  state.native = true;
  assert.match((await check())!, /Native Docker shadows/u);
  state.nativeEndpoint = `ssh://${domain}`;
  events.length = 0;
  assert.match((await check())!, /Cannot verify native Docker/u);
  assert.deepEqual(events, []);
  state.nativeEndpoint = "npipe:///./pipe/docker_engine";
  state.native = false;
  state.distro = "Other Linux";
  assert.match((await check())!, /default WSL distribution must be Kept Linux/u);
  state.distro = kept.distribution;
  state.socket = "unix:///run/other-fixture";
  assert.match((await check())!, /default Docker socket .*must be unix:\/\/\/run\/kept-fixture/u);
  state.socket = kept.socket;
  for (const variable of ["DOCKER_HOST", "DOCKER_CONTEXT"]) {
    assert.match((await verifyWslDockerRoute(runtime, kept, { [variable]: "fixture" }, new AbortController().signal))!, /Clear DOCKER_HOST and DOCKER_CONTEXT/u);
    ambient[variable] = "fixture";
    assert.match((await check())!, /without Docker overrides/u);
    delete ambient[variable];
  }
  state.missingDocker = true;
  assert.equal(await check(), undefined);
  state.linuxDocker = false;
  assert.match((await check())!, /did not answer/u);
});

void test("WSL handoff confirms the marked replacement before removing the kept task", async () => {
  const { handoff, events, state } = wslHandoffFixture();
  await handoff();
  assert.deepEqual(events.filter(event => event !== "native probe"),
    ["WSL Docker probe", "record replacement", "start replacement task", "read Linux holder", "WSL Docker probe", "remove kept task"]);
  assert.equal(state.present, false);
});

void test("WSL handoff leaves the kept task when replacement proof fails", async () => {
  const { handoff, events, state } = wslHandoffFixture();
  state.marked = false;
  await assert.rejects(handoff(), /cairn-wsl-holder did not start its WSL process in Kept Linux/u);
  state.marked = true;
  state.attached = false;
  await assert.rejects(handoff(), /cairn-wsl-holder did not start its WSL process in Kept Linux/u);
  state.healthy = false;
  await assert.rejects(handoff(), /could not verify task cairn-wsl-holder/u);
  state.healthy = true;
  state.linuxPs = false;
  await assert.rejects(handoff(), /could not check the Linux process for task cairn-wsl-holder in Kept Linux/u);
  state.linuxPs = state.attached = true;
  await assert.rejects(handoff(() => { state.distro = "Other Linux"; }), /default WSL distribution must be Kept Linux/u);
  assert.ok(!events.includes("remove kept task"));
  assert.equal(state.present, true);
});

void test("WSL takeover retry verifies the replacement after the kept task is gone", async () => {
  const { runtime, folder, kept, spec, state, events } = wslHandoffFixture();
  state.present = false;
  const verify = () => verifyKeptWslHolder(runtime, folder, kept, () => confirmReplacementHolder(runtime, kept, runtime.manager(folder), spec));
  await verify();
  assert.deepEqual(events, ["read Linux holder"]);
  state.present = state.disabled = true;
  await verify();
  assert.deepEqual(events, ["read Linux holder", "read Linux holder"]);
  state.marked = false;
  await assert.rejects(verify(), /cairn-wsl-holder did not start its WSL process in Kept Linux/u);
});

async function freshHost(root: string, environment: NodeJS.ProcessEnv) {
  const repositoryRoot = join(root, "repo");
  await mkdir(repositoryRoot, { mode: 0o700 });
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const { context } = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4", environment: { ...environment, XDG_STATE_HOME: join(root, "s"), LOCALAPPDATA: join(root, "local") },
    ...(process.platform === "win32" ? { writeOperations: createWindowsConfigWriteOperations() } : {}),
    host: { servicePrefix: `cairn-sandbox-${randomUUID().slice(0, 8)}.`, modelRelayDigest: () => "a".repeat(64),
      windowsKeyCheck: () => Promise.resolve(undefined), tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } });
  return { context, paths: resolveHostInstallPaths(context.environment, request.nodeId) };
}
const sandbox = (body: (fixture: Awaited<ReturnType<typeof freshHost>>) => Promise<void>) =>
  scratchHome(async ({ root, environment }) => body(await freshHost(root, environment)));

await withSharedPowerShell(async () => {
  await test("WSL handoff retry removes only the recorded leftover launcher", { skip: process.platform !== "win32" }, () => scratchHome(async ({ home }) => {
    const { runtime, kept, state } = wslHandoffFixture();
    state.present = false;
    const path = join(home, "kept-model-gateways-wsl.ps1");
    const saved = { ...kept, definitions: [...kept.definitions, { path, text: "recorded launcher" }] };
    await writeFile(path, "different bytes");
    await assert.rejects(removeKeptWslHolder(runtime, home, saved), /launcher .* differs/u);
    assert.equal(await readFile(path, "utf8"), "different bytes");
    await writeFile(path, "\uFEFFrecorded launcher");
    await removeKeptWslHolder(runtime, home, saved);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    await removeKeptWslHolder(runtime, home, saved);
  }));

  await test("kept restore waits for a complete sweep and preserves the backup on retry", () => scratchHome(async ({ home, environment }) => {
    const folder = join(home, ".kept-model-gateways");
    const platform = process.platform;
    await securePrivateDirectory(folder, { platform });
    const state = join(home, "state");
    await mkdir(state, { mode: 0o700 });
    const key = "fixture-machine-key-for-restore";
    const keys = JSON.stringify({ version: 1, keys: [{ key, nodeId: "fixture", fingerprint: createHash("sha256").update(key).digest("hex") }] });
    const keptKeys = join(folder, "keys.json");
    const keptManifest = join(folder, "kept.json");
    const operations = platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
    const { writeConfigFileAtomically } = await import("@cairn/contract/config-writer");
    const put = (path: string, text: string) => writeConfigFileAtomically(path, text, { replaceExisting: true }, operations);
    await put(keptKeys, keys);
    await put(keptManifest, JSON.stringify({ ...manifest, files: [{ name: "keys.json", sha256: createHash("sha256").update(keys).digest("hex") }] }));
    const check = () => readVerifiedKeptGateways(environment, platform, docker);
    await writeFile(keptKeys, "damaged");
    const damaged = await check();
    assert.equal(typeof damaged, "string");
    assert.match(damaged as string, /is damaged/u);
    await put(keptKeys, keys);
    const verified = await check();
    assert.ok(verified && typeof verified === "object");
    const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    const config = { daemon: { nodeId: "fixture" }, connector: { paths: { stateRoot: home }, modelGateway: { mode: "gateway", gemini: { port: CLIPROXYAPI_HOST_PORT } } },
      modelRelay: { gatewayNodeId: "fixture", balancers: ["gemini"] } } as CairnConfigInput;
    const restore = planKeptGatewayRestore(verified, config, state, record);
    assert.ok(typeof restore === "object");
    assert.match(planKeptGatewayRestore(verified, config, state, { ...record, modelGateway: restore.gateway }) as string, /does not match/u);
    const recordPath = join(state, "install.json");
    const phase = async () => (JSON.parse(await readFile(recordPath, "utf8")) as InstallRecord).keptGatewayRestore?.phase;
    const keyPath = join(home, "gateway-keys", "keys.json");
    const proofPath = join(home, "gateway-keys", `kept-${Buffer.from(verified.digest, "hex").toString("base64url")}.json`);
    const stage = join(home, "gateway-keys", "crashed.tmp");
    const empty = '{"version":1,"keys":[]}';
    let complete = false, sweeps = 0;
    let interruptCommit = false;
    const restoreFiles = (plan = restore, expected = keys) => restoreKeptGateway(plan, {
      state, recordPath, record, platform, operations, print: undefined, site: receiptSite(environment, platform, "install-host"),
      persist: () => interruptCommit && record.keptGatewayRestore?.phase === "swept"
        ? Promise.reject(new Error("interrupted swept commit")) : writeInstallRecord(recordPath, record, operations),
      sweepStages: async targets => { if (targets.includes(proofPath)) await rm(stage, { force: true }); },
      sweep: async ({ recordPath: geminiRecord, keyRecords, docker: pinned }) => {
        sweeps += 1;
        assert.notEqual(keyRecords.path, keyPath);
        assert.equal(await readFile(keyRecords.path, "utf8"), expected);
        assert.equal(await phase(), "pending");
        assert.equal(geminiRecord, recordPath);
        assert.equal((await pinned(["info"], undefined, 1_000)).exitCode, 0);
        return { complete, gateways: { claude: { state: "absent" }, codex: { state: "absent" },
          gemini: complete ? { state: "cleared", removed: [], left: [], unnamedLeft: 0 } : { state: "unconfirmed", reason: "fixture", keys: [] } } };
      },
    });
    assert.match((await restoreFiles())!, /takeover paused/u);
    assert.equal(await readFile(keyPath, "utf8"), keys);
    assert.equal(await readFile(keptKeys, "utf8"), keys);
    await put(keyPath, "different");
    assert.match((await restoreFiles())!, /different key record/u);
    await put(keyPath, empty);
    await put(proofPath, empty);
    assert.match((await restoreFiles())!, /missing saved keys/u);
    await put(proofPath, keys);
    await link(proofPath, stage);
    complete = true;
    interruptCommit = true;
    await assert.rejects(restoreFiles(), /interrupted swept commit/u);
    assert.equal(await readFile(proofPath, "utf8"), keys);
    assert.equal(await phase(), "pending");
    record.keptGatewayRestore = { digest: verified.digest, phase: "pending" };
    interruptCommit = false;
    assert.equal(await restoreFiles(), undefined);
    assert.deepEqual(JSON.parse(await readFile(keyPath, "utf8")), { version: 1, keys: [] });
    assert.equal(await phase(), "swept");
    await put(proofPath, keys);
    assert.equal(await restoreFiles(), undefined);
    await assert.rejects(readFile(proofPath), { code: "ENOENT" });
    assert.equal(sweeps, 3);
    assert.equal(await readFile(keptKeys, "utf8"), keys);
    await rm(keyPath);
    delete record.keptGatewayRestore;
    delete record.modelGateway;
    const withoutKeys = planKeptGatewayRestore({ ...verified, files: new Map() }, config, state, record);
    assert.ok(typeof withoutKeys === "object");
    assert.equal(await restoreFiles(withoutKeys, '{"version":1,"keys":[]}'), undefined);
    assert.equal(await readFile(keyPath, "utf8"), '{"version":1,"keys":[]}');
    const redirected = join(home, "redirected");
    await mkdir(redirected, { mode: 0o700 });
    await linkDirectory(state, join(redirected, "connector"));
    delete record.keptGatewayRestore;
    await assert.rejects(restoreFiles({ ...restore, connectorState: join(redirected, "connector") }), /unsafe protected directory|reparse|private/i);
    record.keptGatewayRestore = { digest: verified.digest, phase: "swept" };
    const launcherPin = `C:\\fixture\\releases\\cairn-${"a".repeat(40)}`;
    await writeInstallRecord(recordPath, { ...record, releaseLink: { launcherPin, lastGood: null, intended: null, flips: [] } }, operations);
    await finishKeptGateway({ ...restore, verified: { ...verified, manifest: { ...verified.manifest, wslHolder: wslHandoffFixture().kept } } },
      home, environment, record, receiptSite(environment, platform, "install-host"), { path: recordPath, operations }, async (_environment, _folder, _holder, beforeInstall) => {
        const read = async () => (await readReceipt(receiptPath(environment, platform)!))?.entries.some(entry => entry.kind === "windows-task"
          && entry.taskName === "cairn-wsl-holder" && entry.ownership === "created") ?? false;
        assert.equal(await read(), false);
        await beforeInstall?.();
        assert.equal(await read(), true);
      });
    const { releaseLink, keptGatewayRestore } = JSON.parse(await readFile(recordPath, "utf8")) as InstallRecord;
    assert.deepEqual([releaseLink?.launcherPin, keptGatewayRestore], [launcherPin, undefined]);
  }));

  await test("host install refuses a pending kept restore without activation", () => sandbox(async fixture => {
    const installed = await runInstall(request, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    record.modelGateway = { publicCaPath: join(fixture.paths.cairnState, "ca.pem"), resources: [{ kind: "volume", name: "teamclaude-data", created: true }] };
    record.keptGatewayRestore = { digest: "a".repeat(64), phase: "pending" };
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    const result = await runInstall({ role: "host", nodeId: request.nodeId, overwrite: false }, fixture.context);
    assert.deepEqual(result, { status: "refused", reason: "Gateway takeover is pending." });
  }));

  await test("host install stops before starting services when the kept gateway sweep fails", () => sandbox(async fixture => {
    const { context } = fixture;
    const credentials = join(context.repositoryRoot, "tunnel.json");
    await writeFile(credentials, "{}");
    const folder = join(fixture.paths.home, ".kept-model-gateways");
    await securePrivateDirectory(folder, { platform: context.platform });
    await writeFile(join(folder, "kept.json"), JSON.stringify(manifest), { mode: 0o600 });
    const tunnelId = randomUUID();
    const attempt = () => runHostInstall({ ...request, modelGateway: true, modelGatewayMachine: request.nodeId, modelGatewayKinds: ["gemini"], relayHostname: `relay.${domain}`, tunnelId, tunnelCredentialsFile: credentials },
      { ...context, docker, restoreKeptGateway: true, sweepKeptKeys: () => Promise.resolve({ complete: false, gateways: {
        claude: { state: "absent" }, codex: { state: "absent" }, gemini: { state: "unconfirmed", reason: "fixture", keys: [] },
      } }) }, "services");
    const outcome = await attempt();
    assert.equal(outcome.status, "refused");
    assert.match(outcome.status === "refused" ? outcome.reason : "", /takeover paused/u);
    const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.equal(saved.keptGatewayRestore?.phase, "pending");
    assert.deepEqual(saved.services, {});
    const marker = saved.keptGatewayRestore;
    await writeInstallRecord(fixture.paths.recordPath, { ...saved, services: { "fixture.connector": { target: { kind: "launchd", label: "fixture.connector" },
      recorded: null, pending: [{ path: "fixture.plist", text: "fixture" }], adopted: false, appliedDigest: null } } }, context.writeOperations);
    const setupContext = { ...context, servicePrefix: context.host!.servicePrefix!, keptGatewayDigest: marker.digest };
    const setupRequest = { ...request, modelGatewayMachine: request.nodeId, relayHostname: `relay.${domain}` };
    await mkdir(dirname(fixture.paths.publisherConfigPath), { recursive: true, mode: 0o700 });
    await writeFile(fixture.paths.publisherConfigPath, "{}");
    assert.deepEqual(await checkSetupHostConfig(setupRequest, setupContext, new AbortController().signal), { state: "absent" });
    await rm(fixture.paths.publisherConfigPath);
    delete saved.keptGatewayRestore;
    await writeFile(fixture.paths.recordPath, JSON.stringify(saved));
    assert.match(JSON.stringify(await attempt()), /saved gateway record does not match/u);
    saved.keptGatewayRestore = { ...marker, phase: "swept" };
    await writeFile(fixture.paths.recordPath, JSON.stringify(saved));
    assert.equal((await attempt()).status, "written");
    const running = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    running.keptGatewayRestore = marker;
    await writeFile(fixture.paths.recordPath, JSON.stringify(running));
    assert.deepEqual(await attempt(), { status: "refused", reason: "Uninstall the existing connector service before taking over kept gateways." });
  }));

  await test("setup previews kept gateways before running steps and refuses different kinds", () => sandbox(async ({ context, paths }) => {
    const folder = join(paths.home, ".kept-model-gateways");
    await securePrivateDirectory(folder, { platform: context.platform });
    await writeFile(join(folder, "kept.json"), JSON.stringify(manifest), { mode: 0o600 });
    const answers = join(paths.home, "fixture-answers.json");
    const lines: string[] = [];
    const run = async (kind: "claude" | "gemini") => {
      const selection = {
        version: 1 as const, role: "host" as const, nodeId: request.nodeId, agents: ["claude" as const], gatewayKinds: [kind],
        destination: { modelGatewayMachine: request.nodeId, hostNodeId: request.nodeId, reviewResearchHost: request.reviewResearchHost!,
          browserOrigin: request.browserOrigin!, uplinkUrl: `wss://uplink.${domain}/connector` },
        cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`, relayHostname: `relay.${domain}`, allowedEmail: `tester@${domain}` },
      };
      await writeFile(answers, JSON.stringify({ confirmed: true, answers: selection }), { mode: 0o600 });
      if (kind === "gemini") {
        const signal = new AbortController().signal;
        const written = { status: "written", role: "host", configPath: paths.configPath, nodeId: request.nodeId } as const;
        const runtime = createSetupHostRuntime({ ...context, answers: selection, keptGatewayDigest: id }, () => undefined, {
          install: () => Promise.resolve(written),
          prepare: (_request, installation) => Promise.resolve(assert.equal(installation.keptGatewayDigest, undefined)).then(() => written),
        });
        await runtime.install(request, () => undefined, signal);
        await runtime.prepare!(request, signal);
      }
      return runSetupCommand(["--answers", answers], { ...context, docker, print: line => lines.push(line), windowsTokenRunner: () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" }),
        steps: [{ id: "fixture", applies: () => true, action: () => assert.fail("already complete"), check: () => {
          assert.ok(lines.some(line => line.includes("Taking over kept gateways") && line.includes("gemini")));
          return Promise.resolve({ state: "done-and-ours" });
        } }],
      });
    };
    assert.equal(await run("claude"), 1, lines.join("\n"));
    assert.ok(lines.some(line => line.includes("Kept gateway kinds are gemini")), lines.join("\n"));
    assert.equal(await run("gemini"), 0, lines.join("\n"));
  }));

  await test("fresh install restores sign-in files from uninstall under a new service name", () => oldInstall(async old => {
    const gateway = await keptHost(old);
    const accounts = await readFile(gateway.logins.saved, "utf8");
    const key = `fixture-${randomUUID()}`;
    const keys = JSON.stringify({ version: 1, keys: [{ nodeId: "old", key, fingerprint: createHash("sha256").update(key).digest("hex") }] });
    await writeFile(gateway.keys, keys);
    const keeping = { ...gateway.docker, run: async (args: readonly string[]) => {
      const reply = await gateway.docker.run(args);
      return args[3]?.includes("RestartPolicy") === true ? { ...reply, stdout: reply.stdout.replace(`sha256:${args.at(-1)}`, IMAGE_ID) } : reply;
    } };
    assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(old), docker: keeping }), 0, old.output.join("\n"));
    const folder = join(old.paths.home, ".kept-model-gateways");
    let replaced = false, checks = 0;
    const adapter = { ...gateway.docker, run: (args: readonly string[]) => {
      const name = args.at(-1)!;
      if (args[0] === "context") { checks++; return docker.run(args); }
      assert.deepEqual(args.slice(0, 2), ["--host", "unix:///run/docker-fixture"]);
      assert.ok(args[2] === "info" || args[3] === "inspect", "takeover Docker calls must be read-only");
      if (args[2] === "volume") return Promise.resolve({ exitCode: 0, stdout: "1" });
      if (args[2] !== "container") return gateway.docker.run(args.slice(2));
      const mount = name === MODEL_GATEWAY_CONTAINER_NAMES.codex ? "codex-lb-data" : "teamclaude-data";
      const id = fakeContainerId(replaced && checks > 1 ? "replacement" : name);
      return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ id, imageId: IMAGE_ID, running: !name.endsWith("-login"), mounts: [{ Type: "volume", Name: mount }], label: "1" }) });
    } };
    const { context, paths } = await freshHost(old.root, { ...old.context.environment, XDG_CONFIG_HOME: join(old.root, "new-config") });
    const credentials = join(context.repositoryRoot, "tunnel.json");
    await writeFile(credentials, "{}");
    const lines: string[] = [];
    let complete = false;
    const keptText = await readFile(join(folder, "kept.json"), "utf8");
    const retired = `${folder}.retiring-${createHash("sha256").update(keptText).digest("hex")}`;
    const installation = {
      ...context, docker: adapter, print: line => lines.push(line), sweepKeptKeys: async ({ keyRecords }) => {
        assert.ok(lines.some(line => line.startsWith("Taking over kept gateways")));
        assert.equal(await readFile(keyRecords.path, "utf8"), keys);
        return { complete, gateways: { claude: { state: "absent" }, codex: { state: "absent" }, gemini: { state: "absent" } } };
      },
    } satisfies Parameters<typeof runInstall>[1];
    const attempt = (modelGatewayKinds?: HostInstallRequest["modelGatewayKinds"]) => runInstall({ ...request, nodeIdDefaulted: true, allowBypass: false, launchDaemon: false, sidecarPort: 18585, uplinkPort: 18586, relayPort: 18587,
      modelGatewayMachine: request.nodeId, ...(modelGatewayKinds === undefined ? {} : { modelGatewayKinds }),
      relayHostname: `relay.${domain}`, tunnelId: randomUUID(), tunnelCredentialsFile: credentials }, installation);
    const retry = () => runInstall({ role: "host", nodeId: "different-default", nodeIdDefaulted: true, overwrite: false },
      { ...installation, repointAgentCorpus: () => Promise.reject(new Error("fixture registration failure")) });
    assert.deepEqual(await attempt(["gemini"]), { status: "refused", reason: "Nothing changed. Kept gateway kinds are claude, codex. Select those kinds to take them over." });
    replaced = true;
    checks = 0;
    assert.match(JSON.stringify(await attempt()), /teamclaude changed container ID/u);
    replaced = false;
    await assert.rejects(readFile(paths.configPath), { code: "ENOENT" });
    assert.match(JSON.stringify(await attempt()), /takeover paused/u);
    complete = true;
    await mkdir(retired, { mode: 0o700 });
    await assert.rejects(readFile(paths.configPath), { code: "ENOENT" });
    assert.match(JSON.stringify(await retry()), /retirement conflicts/u);
    const resumed = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
    await rm(retired, { recursive: true });
    const interrupted = JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
    assert.deepEqual([resumed.daemon.nodeId, resumed.connector?.allowBypass, resumed.sidecar.port, resumed.sidecar.fleet?.uplink?.port, resumed.modelRelay?.port, interrupted.keptGatewayRestore?.retry?.launchDaemon], [request.nodeId, false, 18585, 18586, 18587, false]);
    delete interrupted.fleetModelGateway;
    await writeFile(paths.recordPath, JSON.stringify(interrupted));
    await writeFile(join(folder, "kept.json"), keptText + "\n");
    assert.match(JSON.stringify(await retry()), /differs from the recorded takeover/u);
    await writeFile(join(folder, "kept.json"), keptText);
    const result = await retry();
    assert.ok(result.status === "written" && result.claudeRegistrationFailed, JSON.stringify(result));
    assert.equal(await readFile(codexLoginPaths(paths.cairnState).saved, "utf8"), accounts);
    assert.equal(await readFile(join(paths.cairnState, "connector", "gateway-keys", "keys.json"), "utf8"), '{"version":1,"keys":[]}');
    assert.deepEqual([...gateway.containers.keys()], ["teamclaude", "teamclaude-login", "codex-lb"]);
    assert.ok(paths.configPath !== old.paths.configPath && context.host?.servicePrefix !== old.context.host?.servicePrefix);
    await assert.rejects(readFile(join(folder, "kept.json")), { code: "ENOENT" });
    assert.equal((JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord).keptGatewayRestore, undefined);
    await mkdir(retired, { mode: 0o700 });
    await writeFile(join(retired, "remove.txt"), "partially retired");
    await writeFile(paths.recordPath, JSON.stringify({ ...interrupted, fleetModelGateway: "gateway" }));
    const runtime = createSetupHostRuntime({ ...context, answers: { role: "host", hostMode: "local", version: 1, nodeId: request.nodeId,
      agents: ["codex"], gatewayKinds: [], destination: { hostNodeId: request.nodeId, reviewResearchHost: request.nodeId, modelGatewayMachine: null } } },
    () => undefined, { install: retry, hostCheck: () => assert.fail("Setup skipped the unfinished retirement") });
    assert.deepEqual(await runtime.check(request, new AbortController().signal), { state: "absent" });
    await runtime.install(request, () => undefined, new AbortController().signal);
    await assert.rejects(readFile(join(retired, "remove.txt")), { code: "ENOENT" });
    await securePrivateDirectory(folder, { platform: context.platform });
    assert.match(JSON.stringify(await retry()), /copy is incomplete/u);
    await writeFile(join(folder, "kept.json"), JSON.stringify(manifest), { mode: 0o600 });
    assert.match(JSON.stringify(await retry()), /saved gateway record does not match/u);
  }));
});
