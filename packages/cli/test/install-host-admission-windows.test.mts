import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveCorpusSyncPaths, resolveFleetStatePath, resolveRegistryReloadPaths } from "@cairn/contract/config";
import { serializeConfig, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, HOST_INSTALL_BUILT_FILES, HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { serviceName, type AssetHealth, type ServiceDefinition, type ServiceManager, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import { machineSecretHash } from "@cairn/sidecar/registry-install";
import { digest, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { treeBytes } from "./host-install-fixture.mts";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { unrecorded } from "./support/receipt-footprint.mts";
import { fakeUserEnvironment } from "./support/fake-user-environment.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import type { AdmissionAttempt } from "../src/admission-record.ts";
import type { InstallContext } from "../src/install-types.ts";
import { windowsHostConfig } from "../src/windows-host-config.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { fixtureLauncherText, legacyActionLines } from "./support/windows-task-definitions.mts";
import { spawnCairnBin } from "./support/installation-home-guard.mts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

const sidecarName = `${HOST_INSTALL_SERVICE_PREFIX}sidecar`;
const connectorName = `${HOST_INSTALL_SERVICE_PREFIX}connector`;

// A POSIX fixture cannot satisfy the Windows drive-path guard; task ownership still uses the real inspector.
const pathModule = new URL("../src/windows-host-config.ts", import.meta.url).href;
const sourceDirectory = new URL("../src/", import.meta.url).href;
const hooks = process.platform === "win32" ? undefined : registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  return resolved.url.startsWith(sourceDirectory) && !resolved.url.includes("?") ? { ...resolved, url: `${resolved.url}?windows-fixture` } : resolved;
}, load(url, context, nextLoad) {
  return url === `${pathModule}?windows-fixture` ? { format: "module", shortCircuit: true,
    source: `export { windowsHostConfig } from ${JSON.stringify(`${pathModule}?original`)}; export function windowsHostPathProblem() { return undefined; }` } : nextLoad(url, context);
} });
const { runHostInstall, runInstall } = await import("./support/isolated-install-commands.mts");
hooks?.deregister();

function definitions(spec: ServiceSpec): readonly ServiceDefinition[] {
  const name = serviceName(spec.target);
  const principal = Object.entries({ UserId: "S-1-5-21-2541", RunLevel: "LeastPrivilege", LogonType: "InteractiveToken" })
    .map(([key, value]) => `Task/Principals/Principal/${key}=${Buffer.from(value).toString("base64")}`).join("\n");
  const launcherPath = `C:\\launchers\\${name}.ps1`;
  return [{ path: `windows-task:\\${name}`, text: [principal, ...legacyActionLines(launcherPath)].join("\n") }, { path: launcherPath, text: fixtureLauncherText(spec) }];
}

async function sandbox(body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "install-windows-repair-")));
  try { await body(await fixture(root)); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function fixture(root: string) {
  const drive = root;
  const environment = { HOME: `${drive}/home`, XDG_CONFIG_HOME: `${drive}/config`, XDG_STATE_HOME: `${drive}/state` };
  const repositoryRoot = `${drive}/release`;
  const nodeProgram = `${drive}/bin/node.exe`;
  const paths = resolveHostInstallPaths(environment, "member");
  await mkdir(environment.HOME, { recursive: true });
  for (const entry of [...HOST_INSTALL_BUILT_FILES, ".nvmrc"]) {
    const path = join(repositoryRoot, entry);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, entry === ".nvmrc" ? "22.23.4\n" : "");
  }
  await mkdir(dirname(nodeProgram), { recursive: true });
  await writeFile(nodeProgram, "", { mode: 0o700 });
  const raw = windowsHostConfig(buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST,
    tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot, nodeProgram, connectorLabel: connectorName }), paths.herdr, connectorName);
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const original = serializeConfig(raw, paths.configPath);
  const candidate = serializeConfig({ ...raw, sidecar: { ...raw.sidecar, fleet: { ...raw.sidecar.fleet,
    machines: [...raw.sidecar.fleet!.machines, { nodeId: "member", credentialPath: paths.credentialPath }] } } }, paths.configPath);
  const sidecarSpec: ServiceSpec = {
    target: { kind: "windows-task", taskName: sidecarName }, program: nodeProgram,
    arguments: [win32.join(repositoryRoot, "packages", "sidecar", "dist", "bin.js")], workingDirectory: paths.home,
    environment: { HOME: paths.home, XDG_CONFIG_HOME: paths.configHome, XDG_STATE_HOME: paths.stateHome }, agentCommands: [], run: { kind: "always" },
    logPath: win32.join(paths.logDirectory, "sidecar.log"),
  };
  const recorded = definitions(sidecarSpec);
  const attemptId = randomUUID();
  const attemptPaths = resolveRegistryReloadPaths(environment, attemptId);
  const secret = randomBytes(32).toString("base64url");
  const attempt: AdmissionAttempt = {
    attemptId, nodeId: "member", secretHash: machineSecretHash(secret), createdCredential: true, credentialPath: paths.credentialPath,
    configPath: paths.configPath, repairPath: attemptPaths.repairPath, candidatePath: attemptPaths.candidatePath,
    originalDigest: digest(original), candidateDigest: digest(candidate), service: { target: sidecarSpec.target, definitions: recorded },
    baseline: { path: resolveFleetStatePath(undefined, environment), generation: 2, absentFromBoth: true }, phase: "published", blocking: true,
    refusal: { kind: "validation", reason: "serialized live registry reload refused" },
  };
  const record: InstallRecord = { version: 1, services: { [sidecarName]: { target: sidecarSpec.target, recorded, pending: null, adopted: false, appliedDigest: digest(original) } },
    pendingRestarts: [], tunnelDigest: null, admissions: [attempt] };
  for (const [path, text] of [[paths.configPath, original], [attemptPaths.repairPath, original], [attemptPaths.candidatePath, candidate]]) {
    await mkdir(dirname(path!), { recursive: true, mode: 0o700 });
    await writeFile(path!, text!, { mode: 0o600 });
  }
  await writeInstallRecord(paths.recordPath, record);
  const rendered: ServiceSpec[] = [];
  let foreign = false;
  let processHeld = false;
  const installed = new Map<string, ServiceSpec>();
  const clock = new SteppedAdmissionClock();
  let delayedStart = false;
  let healthOnceRunning: AssetHealth | undefined;
  const manager: ServiceManager = {
    render: (spec) => { rendered.push(spec); return Promise.resolve({ status: "rendered", name: serviceName(spec.target), definitions: definitions(spec) }); },
    inspect: (target) => Promise.resolve(installed.has(serviceName(target))
      ? { status: "present", name: serviceName(target), loaded: true, running: !delayedStart || clock.now() > 0, definitions: definitions(installed.get(serviceName(target))!),
        ...(healthOnceRunning !== undefined && clock.now() > 0 ? { assetHealth: healthOnceRunning } : {}) }
      : serviceName(target) === sidecarName
      ? { status: "present", name: sidecarName, loaded: false, running: false, definitions: foreign ? definitions({ ...sidecarSpec, program: "C:\\foreign.exe" }) : recorded }
      : { status: "absent", name: serviceName(target) }),
    register: (spec) => { installed.set(serviceName(spec.target), spec); return Promise.resolve({ outcome: "registered", name: serviceName(spec.target), definitionPath: definitions(spec)[0]!.path, path: "fixture" }); },
    replace: (spec) => { installed.set(serviceName(spec.target), spec); return Promise.resolve({ outcome: "replaced", name: serviceName(spec.target), definitionPath: definitions(spec)[0]!.path, path: "fixture" }); },
    remove: () => Promise.reject(new Error("unexpected remove")),
    start: () => Promise.reject(new Error("unexpected start")),
  };
  const context: InstallContext = { docker: ABSENT_DOCKER, environment, platform: "win32", repositoryRoot, runningNodeVersion: "v22.23.4", print: () => {},
    writeOperations: nodeConfigWriteOperations,
    host: { manager, nodeProgram, releaseDigest: () => "a".repeat(64), connectorDigest: () => "b".repeat(64), privatePublication: () => Promise.resolve(),
      windowsTokenRunner: () => Promise.resolve({ exitCode: 0, stdout: "False\r\n", stderr: "" }),
      resolveCli: (command) => Promise.resolve({ found: true, command, directory: dirname(nodeProgram) }) },
    hostAdmission: { snapshot: () => Promise.resolve({ kind: "present", snapshot: { generation: 7, admitted: [], revokedHashes: [] } }),
      taskProcesses: () => Promise.resolve(processHeld ? { job: "present", processes: [] } : { job: "absent" }) },
  };
  return { root, paths, original, record, rendered, sidecarSpec, context, request: { ...request, herdr: nodeProgram, cloudflared: nodeProgram },
    clock, setDelayedStart() { delayedStart = true; }, setHealthOnceRunning(health: AssetHealth) { healthOnceRunning = health; },
    setForeign() { foreign = true; }, setProcessHeld() { processHeld = true; },
    saved: async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord };
}

const request = { role: "host" as const, nodeId: "host", overwrite: false, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git` };

void test("Windows host upgrade retires an owned disabled corpus sync task", () => sandbox(async (state) => {
  const taskName = "cairn-corpus-sync-host";
  const target = { kind: "windows-task" as const, taskName };
  const { stateDirectory, statusPath } = resolveCorpusSyncPaths(state.context.environment);
  const services = join(stateDirectory, "services");
  const launcher = join(services, `${taskName}.ps1`);
  const hostBytes = "task host";
  const taskHost = join(services, `cairn-task-host-${digest(hostBytes)}.exe`);
  const saved = [{ path: `windows-task:\\${taskName}`, text: [...legacyActionLines(launcher), "Task/Settings/Enabled=dHJ1ZQ=="].join("\n") },
    { path: launcher, text: "run retired corpus sync" }];
  const live = saved.map(definition => ({ ...definition, text: definition.text.replace("Enabled=dHJ1ZQ==", "Enabled=ZmFsc2U=") }));
  await mkdir(services, { recursive: true });
  await Promise.all([writeFile(launcher, saved[1]!.text), writeFile(taskHost, hostBytes), writeFile(statusPath, "{}")]);
  state.record.admissions = [];
  state.record.corpusSyncService = { target, recorded: saved, pending: null, adopted: false, appliedDigest: null };
  await writeInstallRecord(state.paths.recordPath, state.record);
  const output: string[] = [];
  const manager = state.context.host!.manager!;
  const tasks = new Map([[taskName, live]]);
  const inspect = (service: ServiceTarget) => {
    const task = tasks.get(taskName);
    return serviceName(service) !== taskName ? manager.inspect(service) : Promise.resolve(task === undefined
      ? { status: "absent" as const, name: taskName }
      : { status: "present" as const, name: taskName, definitions: task, loaded: false, running: false });
  };
  const remove = async (service: ServiceTarget, expected?: readonly ServiceDefinition[]) => {
    assert.deepEqual({ service, expected }, { service: target, expected: live });
    tasks.delete(taskName);
    await rm(launcher);
    await rm(taskHost);
    return { outcome: "removed" as const, name: taskName, definitionPath: launcher, hostCleanup: { removed: [taskHost], kept: [] } };
  };
  const outcome = await runInstall(state.request, { ...state.context, print: line => output.push(line), host: { ...state.context.host,
    manager: { ...manager, inspect, remove }, windowsKeyCheck: () => Promise.resolve(undefined), readiness: () => Promise.resolve({ ready: true }),
  } });
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal(tasks.has(taskName), false, "owned Windows task remains registered");
  await assert.rejects(stat(stateDirectory), { code: "ENOENT" });
  assert.ok(output.includes(`Removed retired corpus sync job ${taskName}.`));
  assert.ok(output.includes(`Removed task host ${taskHost}.`));
}));

void test("Windows host upgrade repoints the PATH launcher even when Claude registration fails", () => sandbox(async (state) => {
  state.record.admissions = [];
  await writeInstallRecord(state.paths.recordPath, state.record);
  const local = join(state.root, "local"), bin = join(local, "Cairn", "bin"), tools = join(local, "Cairn", "tools");
  const shim = join(bin, "cairn.cmd"), script = join(bin, "cairn.mjs");
  const old = "console.log('cairn old release');\n";
  const command = `@echo off\r\n"${process.execPath}" "%~dp0cairn.mjs" %*\r\n`;
  const binary = join(state.context.repositoryRoot, "packages", "cli", "dist", "bin.js");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(binary, "console.log('cairn new release');\n");
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(tools, { recursive: true })]);
  await writeFile(shim, command);
  await writeFile(script, old);
  await writeFile(join(tools, "launcher.json"), JSON.stringify({ [shim]: [digest(command)], [script]: [digest(old)] }));
  const outcome = await runInstall({ ...state.request, registerClaudeCorpus: true }, { ...state.context, environment: { ...state.context.environment, LOCALAPPDATA: local },
    claudeCorpus: { read: () => Promise.resolve(undefined), run: () => Promise.resolve(1) }, host: { ...state.context.host,
      windowsKeyCheck: () => Promise.resolve(undefined), readiness: () => Promise.resolve({ ready: true }) } });
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal(outcome.claudeRegistrationFailed, true);
  const options = { cwd: state.root, encoding: "utf8" as const, env: { ...state.context.environment, ...windowsChildVariables(process.env), PATH: bin, PATHEXT: ".CMD" } };
  const version = process.platform === "win32"
    ? spawnCairnBin(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "cairn --version"], options)
    : spawnCairnBin(process.execPath, [script, "--version"], options);
  assert.deepEqual({ status: version.status, output: version.stdout.trim() }, { status: 0, output: "cairn new release" }, version.error?.message ?? version.stderr);
}));

for (const present of ["claude", "codex", "agy", "neither"]) void test(`Windows host installs with ${present} agent CLI`, () => sandbox(async (state) => {
  const kind = present === "agy" ? "gemini" : present;
  state.record.admissions = [];
  await writeInstallRecord(state.paths.recordPath, state.record);
  const credentials = join(state.root, "tunnel.json");
  await writeFile(credentials, "{}");
  const gateway = { ...state.request, tunnelId: randomUUID(), tunnelCredentialsFile: credentials,
    modelGatewayMachine: "gateway-node", relayHostname: ["relay", "example", "test"].join("."), modelGatewayKinds: ["claude", "codex"] as const };
  const host = { ...state.context.host, modelRelayDigest: () => "a".repeat(64),
    readiness: () => Promise.resolve({ ready: true as const }), windowsKeyCheck: () => Promise.resolve(undefined),
    tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }),
    herdrRead: () => Promise.resolve({ type: "agent_list", agents: [] }) };
  const before = await treeBytes(state.root);
  const outcome = await runHostInstall(present === "neither" ? state.request : gateway, { ...state.context, host: { ...host,
    resolveCli: (command) => Promise.resolve(["claude", "codex", "agy"].includes(command) && command !== present
      ? { found: false, command, detail: "not installed" }
      : { found: true, command, directory: dirname(process.execPath) }),
  } });
  if (present === "neither") {
    assert.equal(outcome.status, "refused");
    if (outcome.status === "refused") assert.match(outcome.reason, /Claude Code, Codex or Gemini is required/u);
    assert.deepEqual(await treeBytes(state.root), before);
  } else {
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    for (const spec of state.rendered.filter((spec) => /\.(herdr|connector)$/u.test(serviceName(spec.target)))) {
      assert.deepEqual(spec.agentCommands, [present]);
      if (serviceName(spec.target).endsWith(".connector")) assert.equal(spec.environment.CAIRN_INSTALLED_AGENT_KINDS, kind);
    }
    assert.deepEqual((JSON.parse(await readFile(state.paths.recordPath, "utf8")) as InstallRecord).agentKinds, [kind]);
    state.rendered.length = 0;
    // Test contract corrected because: a new agent CLI changes Herdr's definition, which now needs --restart-herdr consent (CAI-5864).
    const rerun = await runHostInstall({ ...state.request, restartHerdr: true }, { ...state.context, host: { ...host,
      resolveCli: (command) => Promise.resolve(command === "agy" && present !== "agy" ? { found: false, command, absent: true, detail: "not installed" }
        : { found: true, command, directory: dirname(process.execPath) }),
    } });
    assert.equal(rerun.status, "written", rerun.status === "refused" ? rerun.reason : "");
    assert.deepEqual((JSON.parse(await readFile(state.paths.recordPath, "utf8")) as InstallRecord).agentKinds, ["claude", "codex", ...(present === "agy" ? ["gemini"] : [])]);
    for (const spec of state.rendered.filter((spec) => /\.(herdr|connector)$/u.test(serviceName(spec.target)))) assert.deepEqual(spec.agentCommands, ["codex", "claude"]);
  }
}));

void test("CAI-5773, CAI-5775: a Windows host install sets HERDR_SOCKET_PATH and HERDR_CONFIG_PATH to the Herdr task's socket and config file once, and a registry failure still installs", () => sandbox(async (state) => {
  state.record.admissions = [];
  await writeInstallRecord(state.paths.recordPath, state.record);
  const lines: string[] = [];
  const install = (registry: ReturnType<typeof fakeUserEnvironment>) => runHostInstall(state.request, { ...state.context, userEnvironment: registry.change, print: (line) => lines.push(line),
    host: { ...state.context.host, windowsKeyCheck: () => Promise.resolve(undefined), readiness: () => Promise.resolve({ ready: true }) } });
  const registry = fakeUserEnvironment();
  const first = await install(registry);
  assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
  const herdrSpec = state.rendered.find((spec) => serviceName(spec.target).endsWith(".herdr"))!;
  assert.deepEqual(registry.calls, ["read", `set ${herdrSpec.environment.HERDR_SOCKET_PATH!}`, "read", `set ${win32.join(herdrSpec.environment.XDG_CONFIG_HOME!, "herdr", "config.toml")}`]);
  const receipt = receiptPath(state.context.environment, "win32")!;
  const recorded = await readFile(receipt, "utf8");
  const empty = { paths: new Set<string>(), lines: new Set<string>() };
  assert.deepEqual(unrecorded(empty, empty, await readReceipt(receipt), receipt, [], registry.values), [], "the receipt names every User value install set");
  registry.calls.splice(0);
  assert.equal((await install(registry)).status, "written");
  assert.deepEqual(registry.calls, ["read", "read"]);
  assert.equal(await readFile(receipt, "utf8"), recorded, "a rerun records no second line");
  lines.splice(0);
  assert.equal((await install(fakeUserEnvironment({}, "read"))).status, "written");
  assert.deepEqual(lines.filter((line) => line.includes("HERDR_SOCKET_PATH")), ["HERDR_SOCKET_PATH not set: read: read: registry refused"]);
}));

void test("Windows host replacement waits for the loaded sidecar task to run", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, () => sandbox(async (state) => {
  state.record.admissions = [];
  await writeInstallRecord(state.paths.recordPath, state.record);
  state.setDelayedStart();
  const outcome = await runHostInstall(state.request, { ...state.context, host: { ...state.context.host,
    clock: state.clock, windowsKeyCheck: () => Promise.resolve(undefined), readiness: () => Promise.resolve({ ready: true }),
  } });
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.ok(state.clock.now() > 0, "confirmation must wait for the task to run");
  const saved = await state.saved();
  assert.equal(saved.services[sidecarName]?.pending, null);
  assert.deepEqual(saved.pendingRestarts, []);
}));
