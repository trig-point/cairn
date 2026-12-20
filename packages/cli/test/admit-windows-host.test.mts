import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, parseExistingConfig, resolveRegistryReloadPaths } from "@cairn/contract/config";
import { nodeConfigWriteOperations, serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, HOST_INSTALL_BUILT_FILES, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { createWindowsConfigWriteOperations, inspectNativeFile, withSharedPowerShell } from "@cairn/host-service";
import type { ServiceDefinition, ServiceInspection, ServiceManager, ServiceSpec, ServiceTarget, TaskJobReading } from "@cairn/host-service";
import { runAdmit } from "../src/admit.ts";
import type { ReloadInputs } from "../src/admission-reload-client.ts";
import type { AdmitContext } from "../src/install-shared-types.ts";
import type { OwnedSidecar } from "../src/admission-service.ts";
import { digest, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { readOptionalText } from "../src/optional-text.ts";
import * as hostInstallServices from "../src/host-install-services.ts";
import { fixtureCliResolver, treeBytes } from "./host-install-fixture.mts";
import { legacyActionLines } from "./support/windows-task-definitions.mts";
import { refusePublication } from "./support/publication-refusal.mts";

const LAUNCHER_PROCESS = { pid: 4100, parentPid: 900, executablePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", commandLine: "" };
const SIDECAR_TASK = { kind: "windows-task" as const, taskName: "cairn-smoke-2533-host.sidecar" };
const CONNECTOR_TASK = { kind: "windows-task" as const, taskName: "cairn-smoke-2533-host.connector" };

type RecordedService = Readonly<{ target: ServiceTarget; definitions: readonly ServiceDefinition[] }>;

// A real private folder and a protected read each start PowerShell on Windows; only the case about access lists asks for both.
type Access = Readonly<{ privateFolder: boolean; protectedReads: boolean }>;
const ACCESS_LISTS: Access = { privateFolder: true, protectedReads: true };
const PRIVATE_FOLDER: Access = { privateFolder: true, protectedReads: false };
const PLAIN: Access = { privateFolder: false, protectedReads: false };

async function windowsHost(platform: NodeJS.Platform, services: readonly RecordedService[], access: Access) {
  const prefix = join(tmpdir(), "admit-windows-");
  const root = await realpath(await (access.privateFolder ? privateTempDirectory(prefix) : mkdtemp(prefix)));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, "member");
  const hostPaths = resolveHostInstallPaths(environment, "host");
  const repositoryRoot = join(root, "release");
  await mkdir(repositoryRoot, { recursive: true });
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  for (const entry of HOST_INSTALL_BUILT_FILES) {
    await mkdir(dirname(join(repositoryRoot, entry)), { recursive: true });
    await writeFile(join(repositoryRoot, entry), "");
  }
  await writeFile(join(repositoryRoot, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }));
  await writeFile(join(repositoryRoot, "packages/connector/package.json"), JSON.stringify({ name: "@cairn/connector" }));
  const secret = randomBytes(32).toString("base64url");
  const hostSecret = randomBytes(32).toString("base64url");
  // What the host install registers for the sidecar, written out by hand, through the stand-in renderer.
  const sidecarSpec: ServiceSpec = {
    target: SIDECAR_TASK, program: process.execPath, arguments: [win32.join(repositoryRoot, "packages", "sidecar", "dist", "bin.js")], workingDirectory: paths.home,
    environment: { HOME: paths.home, XDG_CONFIG_HOME: paths.configHome, XDG_STATE_HOME: paths.stateHome }, agentCommands: [], run: { kind: "always" }, logPath: win32.join(paths.logDirectory, "sidecar.log"),
  };
  const sidecarDefinitions = renderFor(sidecarSpec);
  const recorded = services.map((service) => service.definitions.length === 0 ? { ...service, definitions: sidecarDefinitions } : service);
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "fixture-connector" });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const original = serializeConfig(raw, paths.configPath);
  const record: InstallRecord = {
    version: 1, pendingRestarts: [], tunnelDigest: null,
    services: Object.fromEntries(recorded.map((service) => [serviceKey(service.target), { target: service.target, recorded: service.definitions, pending: null, adopted: false, appliedDigest: digest(original) }])),
  };
  const attemptId = randomUUID();
  const credential = JSON.stringify({ nodeId: "host", secret: hostSecret });
  const writer = process.platform === "win32" && access.privateFolder ? createWindowsConfigWriteOperations() : undefined;
  if (writer === undefined) {
    await mkdir(dirname(paths.configPath), { recursive: true, mode: 0o700 });
    await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
    await writeFile(paths.configPath, original, { mode: 0o600 });
    await writeFile(hostPaths.credentialPath, credential, { mode: 0o600 });
  } else {
    await writer.createPrivateDirectory(dirname(paths.configPath));
    await writer.createPrivateDirectory(dirname(paths.credentialPath));
    await writer.writeNewFile(paths.configPath, original);
    await writer.writeNewFile(hostPaths.credentialPath, credential);
    await writer.createPrivateDirectory(resolveRegistryReloadPaths(environment, attemptId).directory);
  }
  await writeInstallRecord(paths.recordPath, record, writer);
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [{ nodeId: "host", secretHash: machineSecretHash(hostSecret), credentialGeneration: 1 }], revokedHashes: [] };
  const inspected: ServiceTarget[] = [];
  const inspectedServices: ServiceTarget[] = [];
  let managerAnswer: (target: ServiceTarget) => ServiceInspection = (target) => ({ status: "unreadable", name: serviceKey(target), message: "no answer configured" });
  const manager: ServiceManager = {
    render: (spec) => Promise.resolve({ status: "rendered", name: serviceKey(spec.target), definitions: renderFor(spec) }),
    inspect: (target) => { inspected.push(target); return Promise.resolve(managerAnswer(target)); },
    register: () => Promise.reject(new Error("unexpected register")),
    replace: () => Promise.reject(new Error("unexpected replace")),
    remove: () => Promise.reject(new Error("unexpected remove")),
    start: () => Promise.reject(new Error("unexpected start")),
  };
  const owned = (target: ServiceTarget): OwnedSidecar => ({
    target, definitions: recorded.find((service) => serviceKey(service.target) === serviceKey(target))?.definitions ?? [], environment,
    programArguments: [process.execPath, join(repositoryRoot, "packages/sidecar/dist/bin.js")], loaded: true, running: true, processFree: false, pid: 4242,
  } as unknown as OwnedSidecar);
  let reloads = 0;
  const reloadInputs: ReloadInputs[] = [];
  let reloadOutcome: "applied" | "validation" = "applied";
  // The sidecar's pid as the task's job reads it: the launcher's one node child, until a test changes it.
  let sidecarPid = 4242;
  const launcher = { ...LAUNCHER_PROCESS, commandLine: `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\\cairn\\launchers\\${SIDECAR_TASK.taskName}.ps1"` };
  let jobAnswer = (): TaskJobReading => ({ job: "present", processes: [launcher, { pid: sidecarPid, parentPid: launcher.pid, executablePath: process.execPath, commandLine: `"${process.execPath}" ${sidecarSpec.arguments[0]!}` }] });
  const jobReads: string[] = [];
  const admission = {
    manager,
    ...(writer === undefined ? {} : { attemptId: () => attemptId }),
    ...(access.protectedReads ? {} : { readText: readOptionalText }),
    snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }),
    taskProcesses: (taskName: string) => { jobReads.push(taskName); return Promise.resolve(jobAnswer()); },
    reload: (inputs: ReloadInputs) => {
      reloads++;
      reloadInputs.push(inputs);
      if (reloadOutcome === "applied") snapshot = { ...snapshot, generation: snapshot.generation + 1, admitted: [...snapshot.admitted, { nodeId: "member", secretHash: machineSecretHash(secret), credentialGeneration: 3 }] };
      return Promise.resolve(reloadOutcome);
    },
    hello: () => Promise.resolve({ kind: "admitted" as const, nodeId: "member" }),
    roster: () => Promise.resolve({ ready: true }),
  };
  const base = { environment, platform, repositoryRoot, runningNodeVersion: "v22.23.4", host: { resolveCli: fixtureCliResolver },
    ...(process.platform === "win32" ? {} : { writeOperations: nodeConfigWriteOperations }) };
  const context: AdmitContext = { ...base, hostAdmission: { ...admission, inspectService: (service) => { inspectedServices.push(service.target); return Promise.resolve(owned(service.target)); } } };
  // Without an injected inspection, admit reads the sidecar through the fake manager.
  const liveContext: AdmitContext = { ...base, hostAdmission: admission };
  return {
    root, paths, record, original, repositoryRoot, environment, sidecarSpec, context, liveContext, inspected, inspectedServices, sidecarDefinitions, request: { nodeId: "member", secret, reviewResearchHost: "research" },
    reloads: () => reloads, reloadInputs, jobReads,
    refuseReload() { reloadOutcome = "validation"; },
    changeSidecarPid(pid: number) { sidecarPid = pid; },
    answerJob(answer: () => TaskJobReading) { jobAnswer = answer; },
    saved: async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord,
    answerInspect(answer: (target: ServiceTarget) => ServiceInspection) { managerAnswer = answer; },
  };
}

function serviceKey(target: ServiceTarget): string {
  return target.kind === "launchd" ? target.label : target.kind === "windows-task" ? target.taskName : target.unitName;
}

function definitionsFor(target: ServiceTarget, text: string): readonly ServiceDefinition[] {
  const launcherPath = `C:\\cairn\\launchers\\${serviceKey(target)}.ps1`;
  return [{ path: `windows-task:\\${serviceKey(target)}`, text: [`<Task>${text}</Task>`, ...legacyActionLines(launcherPath)].join("\n") }, { path: launcherPath, text: `# ${text}` }];
}

async function assertOwnerOnlyAcl(path: string) {
  const file = await inspectNativeFile(path, "file");
  assert.equal(file.kind, "read", JSON.stringify(file));
  assert.equal(file.owner, file.user);
  assert.deepEqual(file.accessList, {
    present: true, protected: true, entries: [{ type: 0, flags: 0, sid: file.user, mask: 0x1f01ff }],
  }, path);
}

/** Stands in for the host-service renderer: quoted assignments, then the program and its entry. */
function renderFor(spec: ServiceSpec): readonly ServiceDefinition[] {
  const { target, environment, program } = spec;
  const entry = spec.arguments[0]!;
  const quoted = (value: string): string => `'${value.replace(/'/gu, "''")}'`;
  const launcher = [
    `# Launcher for the scheduled task ${serviceKey(target)}, written by @cairn/host-service. Replace rewrites it.`,
    "$ErrorActionPreference = 'Continue'",
    `$env:PATH = ${quoted("C:\\Program Files\\nodejs;")} + $env:PATH`,
    ...Object.entries(environment).map(([name, value]) => `$env:${name} = ${quoted(value)}`),
    `Set-Location -LiteralPath ${quoted(environment.HOME!)}`,
    `$program = ${quoted(program)}`,
    `$programArguments = @(${quoted(entry)})`,
    "while ($true) {",
    "  & $program @programArguments *> $null",
    "}",
    "",
  ].join("\r\n");
  const launcherPath = `C:\\cairn\\launchers\\${serviceKey(target)}.ps1`;
  return [{ path: `windows-task:\\${serviceKey(target)}`, text: [`<Task>${serviceKey(target)}</Task>`, ...legacyActionLines(launcherPath)].join("\n") }, { path: launcherPath, text: launcher }];
}

function sandbox(platform: NodeJS.Platform, services: readonly RecordedService[], access: Access, body: (host: Awaited<ReturnType<typeof windowsHost>>) => Promise<void>) {
  return withSharedPowerShell(async () => {
    const host = await windowsHost(platform, services, access);
    try { await body(host); } finally { await rm(host.root, { recursive: true, force: true }); }
  });
}

const running = (host: Awaited<ReturnType<typeof windowsHost>>) => (target: ServiceTarget): ServiceInspection => ({ status: "present", name: serviceKey(target), definitions: host.sidecarDefinitions, loaded: true, running: true });

void test("Windows host admission preserves the protected ACL on the install record", { skip: process.platform !== "win32" }, () =>
  sandbox("win32", [{ target: SIDECAR_TASK, definitions: [] }], PRIVATE_FOLDER, async (host) => {
    await assertOwnerOnlyAcl(host.paths.recordPath);
    host.answerInspect(running(host));
    assert.deepEqual(await runAdmit(host.request, host.liveContext), { status: "admitted", nodeId: "member" });
    assert.equal((await host.saved()).admissions?.[0]?.phase, "applied");
    await assertOwnerOnlyAcl(host.paths.recordPath);
    await assertOwnerOnlyAcl(host.paths.configPath);
    await assertOwnerOnlyAcl(host.paths.credentialPath);
  }));

void test("a Windows host admits through its sidecar task: the reload is bound to the job's sidecar pid and confirmed", () => sandbox("win32", [
  { target: CONNECTOR_TASK, definitions: definitionsFor(CONNECTOR_TASK, "connector") },
  { target: SIDECAR_TASK, definitions: [] },
], PRIVATE_FOLDER, async (host) => {
  host.answerInspect(running(host));
  const outcome = await runAdmit(host.request, host.liveContext);
  assert.deepEqual(outcome, { status: "admitted", nodeId: "member" });
  assert.ok(host.inspected.length > 0 && host.inspected.every((target) => serviceKey(target) === SIDECAR_TASK.taskName));
  assert.ok(host.jobReads.length > 0 && host.jobReads.every((name) => name === SIDECAR_TASK.taskName));
  assert.equal(host.reloads(), 1);
  assert.equal(host.reloadInputs[0]!.service.pid, 4242);
  assert.equal(host.reloadInputs[0]!.service.target.kind, "windows-task");
  const attempts = (await host.saved()).admissions ?? [];
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.phase, "applied");
  assert.equal(attempts[0]!.reloadProof?.pid, 4242);
  assert.deepEqual(attempts[0]!.service.target, SIDECAR_TASK);
}));

void test("a refused or unconfirmed candidate config write keeps the attempt and stops before reload", async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) await sandbox("win32", [
    { target: SIDECAR_TASK, definitions: [] },
  ], PRIVATE_FOLDER, async (host) => {
    host.answerInspect(running(host));
    const base = process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations;
    const result = await runAdmit(host.request, { ...host.liveContext, writeOperations: refusePublication(host.paths.configPath, outcome, base) });
    const label = outcome === "confirmed-refused" ? "refused" : "unconfirmed";
    assert.deepEqual(result, { status: "refused", reason: `admission-${label}: ${outcome}: move at ${host.paths.configPath}` });
    if (outcome === "confirmed-refused") assert.equal(await readFile(host.paths.configPath, "utf8"), host.original);
    assert.deepEqual((await host.saved()).admissions?.map((attempt) => attempt.phase), ["credential"]);
    assert.equal(host.reloads(), 0);
  });
});

void test("a Windows sidecar whose pid changes during observation refuses as on macOS", () => sandbox("win32", [
  { target: SIDECAR_TASK, definitions: [] },
], PRIVATE_FOLDER, async (host) => {
  host.answerInspect(running(host));
  const reload = host.liveContext.hostAdmission!.reload!;
  const context: AdmitContext = { ...host.liveContext, hostAdmission: { ...host.liveContext.hostAdmission, reload: async (inputs) => {
    const outcome = await reload(inputs);
    host.changeSidecarPid(4343);
    return outcome;
  } } };
  assert.deepEqual(await runAdmit(host.request, context), { status: "refused", reason: "admission-unconfirmed: owned service process changed during observation" });
  assert.equal(host.reloadInputs[0]!.service.pid, 4242);
}));

void test("a foreign task under the sidecar's recorded name refuses before any write", () => sandbox("win32", [
  { target: SIDECAR_TASK, definitions: [] },
], ACCESS_LISTS, async (host) => {
  host.answerInspect((target) => ({ status: "present", name: serviceKey(target), definitions: definitionsFor(target, "someone else's program"), loaded: true, running: true }));
  const before = await treeBytes(host.root);
  const outcome = await runAdmit(host.request, host.liveContext);
  assert.deepEqual(host.inspected, [SIDECAR_TASK]);
  assert.deepEqual(outcome, { status: "refused", reason: "admission-unconfirmed: service definition changed or unreadable" });
  assert.deepEqual(await treeBytes(host.root), before);
  assert.equal(host.reloads(), 0);
}));

void test("a Windows install record whose protected bytes differ from the record read first refuses before inspection", () => sandbox("win32", [
  { target: SIDECAR_TASK, definitions: [] },
], PLAIN, async (host) => {
  host.answerInspect((target) => ({ status: "present", name: serviceKey(target), definitions: host.sidecarDefinitions, loaded: true, running: true }));
  const foreign = JSON.stringify({ ...host.record, services: {} });
  const readText = async (path: string) => path === host.paths.recordPath ? foreign : await readFile(path, "utf8");
  const outcome = await runAdmit(host.request, { ...host.liveContext, hostAdmission: { ...host.liveContext.hostAdmission, readText } });
  assert.deepEqual(outcome, { status: "refused", reason: "install record unprotected or changed" });
  assert.deepEqual(host.inspected, []);
}));

void test("admit expects the sidecar spec the Windows host install registers", () => sandbox("win32", [
  { target: SIDECAR_TASK, definitions: [] },
], PLAIN, async (host) => {
  const context = { docker: ABSENT_DOCKER, resolveCli: fixtureCliResolver, environment: host.environment, platform: "win32" as const, repositoryRoot: host.repositoryRoot, runningNodeVersion: "v22.23.4", servicePrefix: "cairn-smoke-2533-host.", releaseDigest: () => "0".repeat(64) };
  const problems: string[] = [];
  const installed = await hostInstallServices.requiredHostServices(parseExistingConfig(host.original, host.paths.configPath), host.original, undefined, host.paths, context, "cloudflared", "herdr", problems, { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null });
  assert.deepEqual(problems, []);
  const registered = installed.find((service) => serviceKey(service.spec.target) === SIDECAR_TASK.taskName)?.spec;
  assert.deepEqual(registered, host.sidecarSpec);
  assert.deepEqual(hostInstallServices.sidecarServiceSpec({ repositoryRoot: host.repositoryRoot, platform: "win32", environment: {} }, host.paths, SIDECAR_TASK), host.sidecarSpec);
}));
