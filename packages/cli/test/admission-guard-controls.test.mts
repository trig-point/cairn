import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { buildHostInstallConfig, HOST_INSTALL_BUILT_FILES, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, resolveRegistryReloadPaths } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import type { ServiceManager } from "@cairn/host-service";
import { runAdmit } from "../src/admit.ts";
import { admissionFrontDoor } from "../src/admission-front-door.ts";
import { inspectAdmissionRepair, type RecoveryPorts } from "../src/admission-recovery.ts";
import type { AdmissionAttempt } from "../src/admission-record.ts";
import type { OwnedSidecar } from "../src/admission-service.ts";
import { digest, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import type { InstallContext } from "../src/install-types.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { treeBytes } from "./host-install-fixture.mts";

async function fixture() {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "admission-guard-")));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, "member");
  const release = join(root, "release");
  await mkdir(release, { recursive: true });
  await writeFile(join(release, ".nvmrc"), "22.23.4\n");
  for (const entry of HOST_INSTALL_BUILT_FILES) {
    await mkdir(dirname(join(release, entry)), { recursive: true });
    await writeFile(join(release, entry), "");
  }
  await writeFile(join(release, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }), { mode: 0o600 });
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot: release, nodeProgram: process.execPath, connectorLabel: "fixture-connector" });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const original = serializeConfig(raw, paths.configPath);
  const candidate = serializeConfig({ ...raw, sidecar: { ...raw.sidecar, fleet: { ...raw.sidecar.fleet, machines: [...raw.sidecar.fleet!.machines, { nodeId: "member", credentialPath: paths.credentialPath }] } } }, paths.configPath);
  const secret = randomBytes(32).toString("base64url");
  const attemptPaths = resolveRegistryReloadPaths(environment, randomUUID());
  const target = { kind: "launchd" as const, label: "cairn-smoke-2056-host.sidecar" };
  const definitions = [{ path: join(root, "agents", `${target.label}.plist`), text: "qualified-owned-definition" }];
  const service: OwnedSidecar = { target, definitions, environment, programArguments: [process.execPath, join(release, "packages/sidecar/dist/bin.js")], loaded: false, running: false, processFree: true };
  const attempt: AdmissionAttempt = { attemptId: basename(attemptPaths.directory), nodeId: "member", secretHash: machineSecretHash(secret), createdCredential: true, credentialPath: paths.credentialPath, configPath: paths.configPath,
    repairPath: attemptPaths.repairPath, candidatePath: attemptPaths.candidatePath, originalDigest: digest(original), candidateDigest: digest(candidate), service: { target, definitions },
    baseline: { path: resolveFleetStatePath(undefined, environment), generation: 2, absentFromBoth: true }, phase: "published", blocking: true, refusal: { kind: "validation", reason: "live validation refused" } };
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [], revokedHashes: [] };
  const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: digest(original) } }, pendingRestarts: [], tunnelDigest: null, admissions: [attempt] };
  for (const path of [paths.configPath, paths.credentialPath, attemptPaths.repairPath, attemptPaths.candidatePath]) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(paths.configPath, candidate, { mode: 0o600 });
  await writeFile(paths.credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await writeFile(attemptPaths.repairPath, original, { mode: 0o600 });
  await writeFile(attemptPaths.candidatePath, candidate, { mode: 0o600 });
  await writeInstallRecord(paths.recordPath, record);
  const manager: ServiceManager = { render: () => Promise.reject(new Error("unexpected render")), inspect: () => Promise.reject(new Error("unexpected inspect")), register: () => Promise.reject(new Error("unexpected register")), replace: () => Promise.reject(new Error("unexpected replace")), remove: () => Promise.reject(new Error("unexpected remove")), start: () => Promise.reject(new Error("unexpected start")) };
  const ports: RecoveryPorts = { inspect: () => Promise.resolve(service), snapshot: () => Promise.resolve({ kind: "present", snapshot }) };
  const context: InstallContext = { docker: ABSENT_DOCKER, environment, platform: "darwin", repositoryRoot: release, runningNodeVersion: "v22.23.4", print: () => undefined,
    host: { manager }, hostAdmission: { manager, inspect: ports.inspect, inspectService: () => Promise.resolve(service), snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }), hello: () => Promise.resolve({ kind: "admitted" as const, nodeId: "member" }), roster: () => Promise.resolve({ ready: true }) } };
  return { root, paths, raw, original, candidate, secret, attempt, record, service, manager, context, ports, setSnapshot(value: RegistrySnapshot) { snapshot = value; } };
}

async function sandbox(body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}

void test("R16 a committed hash assigned to another node gives repair-unconfirmed without a verdict", async () => {
  await sandbox(async (state) => {
    state.setSnapshot({ generation: 3, admitted: [{ nodeId: "other", secretHash: state.attempt.secretHash, credentialGeneration: 3 }], revokedHashes: [] });
    const decision = await inspectAdmissionRepair(state.attempt, state.ports);
    assert.equal(decision.kind, "unconfirmed");
    if (decision.kind === "unconfirmed") assert.match(decision.cause, /different node/u);
  });
});

void test("R6 foreign service definition cannot grant repair guidance", async () => {
  await sandbox(async (state) => {
    const options = { ...state.context.hostAdmission, inspect: () => Promise.resolve({ ...state.service, definitions: [{ ...state.service.definitions[0]!, text: "foreign-definition" }] }) };
    const result = await admissionFrontDoor(state.paths.recordPath, state.manager, options);
    assert.equal(result.kind, "refused");
    if (result.kind === "refused") assert.match(result.reason, /ownership/u);
  });
});

void test("R3 host node collision refuses by name before any lock or publication", async () => {
  await sandbox(async (state) => {
    state.record.admissions = [];
    Object.assign(state.service, { loaded: true, running: true, processFree: false, pid: 12345 });
    await writeInstallRecord(state.paths.recordPath, state.record);
    const before = await treeBytes(state.root);
    const result = await runAdmit({ nodeId: "host", secret: state.secret, reviewResearchHost: "research" }, state.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, /host node collision/u);
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true);
  });
});

void test("R6 a foreign credential cannot receive attempt-created removal guidance", async () => {
  await sandbox(async (state) => {
    await writeFile(state.paths.credentialPath, JSON.stringify({ nodeId: "foreign", secret: randomBytes(32).toString("base64url") }), { mode: 0o600 });
    const result = await inspectAdmissionRepair(state.attempt, state.ports);
    assert.equal(result.kind, "unconfirmed");
    if (result.kind === "unconfirmed") assert.match(result.cause, /credential ownership changed/u);
  });
});

void test("R18 completion lock conflict preserves the blocking attempt and every file byte", async () => {
  await sandbox(async (state) => {
    await writeFile(state.paths.configPath, state.original, { mode: 0o600 });
    await rm(state.paths.credentialPath);
    const lock = await tryTakeRunLock(state.paths.lockPath);
    assert.equal(lock.kind, "held");
    if (lock.kind !== "held") throw new Error("fixture lock unavailable");
    try {
      const before = await treeBytes(state.root);
      const result = await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, state.context);
      assert.equal(result.status, "refused");
      if (result.status === "refused") assert.match(result.reason, /install-lock/u);
      assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true);
      assert.equal((JSON.parse(await readFile(state.paths.recordPath, "utf8")) as InstallRecord).admissions?.[0]?.blocking, true);
    } finally { lock.lock.release(); }
  });
});

void test("R3 candidate publication retains every preexisting registry row", async () => {
  await sandbox(async (state) => {
    state.record.admissions = [];
    Object.assign(state.service, { loaded: true, running: true, processFree: false, pid: 12345 });
    await writeInstallRecord(state.paths.recordPath, state.record);
    await writeFile(state.paths.configPath, state.original, { mode: 0o600 });
    await rm(state.paths.credentialPath);
    const hostPaths = resolveHostInstallPaths(state.context.environment, "host");
    const hostSecret = randomBytes(32).toString("base64url");
    await writeFile(hostPaths.credentialPath, JSON.stringify({ nodeId: "host", secret: hostSecret }), { mode: 0o600 });
    const hostAdmission = { nodeId: "host", secretHash: machineSecretHash(hostSecret), credentialGeneration: 1 };
    state.setSnapshot({ generation: 2, admitted: [hostAdmission], revokedHashes: [] });
    const result = await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, {
      ...state.context, hostAdmission: { ...state.context.hostAdmission, reload: () => {
        state.setSnapshot({ generation: 3, admitted: [hostAdmission, { nodeId: "member", secretHash: state.attempt.secretHash, credentialGeneration: 3 }], revokedHashes: [] });
        return Promise.resolve("applied" as const);
      } },
    });
    assert.equal(result.status, "admitted");
    const published = JSON.parse(await readFile(state.paths.configPath, "utf8")) as typeof state.raw;
    assert.deepEqual(published.sidecar.fleet!.machines, [...state.raw.sidecar.fleet!.machines, { nodeId: "member", credentialPath: state.paths.credentialPath }]);
    assert.equal((JSON.parse(await readFile(hostPaths.credentialPath, "utf8")) as { secret: string }).secret === hostSecret, true);
  });
});

for (const outcome of ["validation", "commit"] as const) void test(`R6 ${outcome} refused-live retains the candidate and credential without automatic repair`, async () => {
  await sandbox(async (state) => {
    state.record.admissions = [];
    Object.assign(state.service, { loaded: true, running: true, processFree: false, pid: 12345 });
    await writeInstallRecord(state.paths.recordPath, state.record);
    await writeFile(state.paths.configPath, state.original, { mode: 0o600 });
    await rm(state.paths.credentialPath);
    const hostPaths = resolveHostInstallPaths(state.context.environment, "host");
    const hostSecret = randomBytes(32).toString("base64url");
    await writeFile(hostPaths.credentialPath, JSON.stringify({ nodeId: "host", secret: hostSecret }), { mode: 0o600 });
    state.setSnapshot({ generation: 2, admitted: [{ nodeId: "host", secretHash: machineSecretHash(hostSecret), credentialGeneration: 1 }], revokedHashes: [] });
    const result = await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, {
      ...state.context, hostAdmission: { ...state.context.hostAdmission, reload: () => Promise.resolve(outcome) },
    });
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, /refused-live/u);
    assert.equal(await readFile(state.paths.configPath, "utf8"), state.candidate);
    await assert.doesNotReject(stat(state.paths.credentialPath), "refused-live must retain its credential");
    const saved = JSON.parse(await readFile(state.paths.recordPath, "utf8")) as InstallRecord;
    assert.equal(saved.admissions?.[0]?.blocking, true);
    assert.equal(saved.admissions?.[0]?.refusal?.kind, outcome);
  });
});
