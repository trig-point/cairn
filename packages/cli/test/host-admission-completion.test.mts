import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, readSidecarRuntimeDigest, resolveFleetStatePath, resolveRegistryReloadPaths, type CairnConfigInput } from "@cairn/contract/config";
import { ConfigPublicationError, nodeConfigWriteOperations, serializeConfig } from "@cairn/contract/config-writer";
import { HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { withNativeFileHelper, withSharedPowerShell } from "@cairn/host-service";
import { runHostInstall } from "./support/isolated-install-commands.mts";
import { checkSetupHostConfig } from "../src/setup-host-runtime.ts";
import { runAdmit } from "../src/admit.ts";
import { admissionFrontDoor } from "../src/admission-front-door.ts";
import { readProtectedText } from "../src/admission-files.ts";
import { digest, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import type { InstallContext } from "../src/install-types.ts";
import type { AdmissionAttempt } from "../src/admission-record.ts";
import type { OwnedSidecar } from "../src/admission-service.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { fixtureNodeProgram, prepareHostFixture, treeBytes } from "./host-install-fixture.mts";

async function fixture() {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "host-admission-entry-")));
  const repositoryRoot = join(root, "release");
  await mkdir(repositoryRoot);
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const publicKey = `ssh-ed25519 ${randomBytes(32).toString("base64")}`;
  const prepared = await prepareHostFixture({ docker: ABSENT_DOCKER, environment, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", host: {
    keyRunner: async (args) => {
      if (args.includes("-y")) return { exitCode: 0, stdout: publicKey };
      const path = args[args.indexOf("-f") + 1]!;
      await writeFile(path, "fixture-private-key", { mode: 0o600 });
      await writeFile(`${path}.pub`, `${publicKey} cairn-host-corpus\n`, { mode: 0o600 });
      return { exitCode: 0, stdout: "" };
    },
  } });
  await writeFile(join(repositoryRoot, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }));
  const initial = await runHostInstall({ role: "host", nodeId: "host", overwrite: false, browserOrigin: `https://${["browser", "example", "test"].join(".")}`, uplinkHostname: ["uplink", "example", "test"].join("."), corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research" }, prepared.context);
  assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
  const paths = resolveHostInstallPaths(environment, "member");
  const original = await readFile(paths.configPath, "utf8");
  const raw = JSON.parse(original) as CairnConfigInput;
  const candidate = serializeConfig({ ...raw, sidecar: { ...raw.sidecar, fleet: { ...raw.sidecar.fleet, machines: [...raw.sidecar.fleet!.machines, { nodeId: "member", credentialPath: paths.credentialPath }] } } }, paths.configPath);
  const secret = randomBytes(32).toString("base64url");
  const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
  const sidecarRecord = record.services["cairn.sidecar"]!;
  assert.notEqual(sidecarRecord.recorded, null);
  const attemptPaths = resolveRegistryReloadPaths(environment, randomUUID());
  const attempt: AdmissionAttempt = {
    attemptId: basename(attemptPaths.directory), nodeId: "member", secretHash: machineSecretHash(secret), createdCredential: true,
    credentialPath: paths.credentialPath, configPath: paths.configPath, repairPath: attemptPaths.repairPath, candidatePath: attemptPaths.candidatePath,
    originalDigest: digest(original), candidateDigest: digest(candidate), service: { target: sidecarRecord.target, definitions: sidecarRecord.recorded! },
    baseline: { path: resolveFleetStatePath(undefined, environment), generation: 2, absentFromBoth: true }, phase: "published", blocking: true,
    refusal: { kind: "validation", reason: "serialized live registry reload refused" },
  };
  record.admissions = [attempt];
  await mkdir(attemptPaths.directory, { recursive: true, mode: 0o700 });
  await writeFile(attemptPaths.repairPath, original, { mode: 0o600 });
  await writeFile(attemptPaths.candidatePath, candidate, { mode: 0o600 });
  await writeFile(paths.credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await writeFile(paths.configPath, candidate, { mode: 0o600 });
  await writeInstallRecord(paths.recordPath, record);
  await rm(paths.lockPath);
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [], revokedHashes: [] };
  let hellos = 0;
  let rosters = 0;
  const loadedService = (): OwnedSidecar => {
    const loaded = prepared.launchctl.loaded.has("cairn.sidecar");
    const replacements = prepared.launchctl.calls.filter((call) => call[1] === "bootstrap" && call[3] !== undefined && basename(call[3]) === "cairn.sidecar.plist").length;
    return { target: { kind: "launchd", label: "cairn.sidecar" }, definitions: sidecarRecord.recorded!, environment,
      programArguments: [fixtureNodeProgram, join(repositoryRoot, "packages/sidecar/dist/bin.js").replaceAll("\\", "/")], loaded, running: loaded, processFree: !loaded,
      ...(loaded ? { pid: 12345 + replacements } : {}),
    };
  };
  const context: InstallContext = { ...prepared.context, hostAdmission: {
    manager: prepared.launchctl.manager, inspect: () => Promise.resolve(loadedService()), inspectService: () => Promise.resolve(loadedService()),
    snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }),
    hello: () => { hellos++; return Promise.resolve({ kind: "admitted" as const, nodeId: "member" }); },
    roster: () => { rosters++; return Promise.resolve({ ready: true }); },
  } };
  prepared.output.length = 0;
  prepared.warnings.length = 0;
  return { ...prepared, context, root, environment, paths, original, candidate, attempt, secret,
    stopped: () => { prepared.launchctl.loaded.delete("cairn.sidecar"); },
    admitted: () => { snapshot = { generation: 3, admitted: [{ nodeId: "member", secretHash: attempt.secretHash, credentialGeneration: 3 }], revokedHashes: [] }; },
    setSnapshot(value: RegistrySnapshot) { snapshot = value; },
    counts: () => ({ hellos, rosters }),
    saved: async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord,
    repair: async () => { await writeFile(paths.configPath, original, { mode: 0o600 }); await rm(paths.credentialPath); },
  };
}

const sandbox = (body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>): Promise<void> => withNativeFileHelper(() => withSharedPowerShell(() => sandboxOnce(body)));
async function sandboxOnce(body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}

const rerun = { role: "host" as const, nodeId: "host", overwrite: false };

void test("qualified admission followed by a notification-only install keeps the healthy sidecar", async () => sandbox(async (state) => {
  const record = await state.saved();
  record.admissions![0]!.qualifiedRelease = { repositoryRoot: state.context.repositoryRoot, digest: readSidecarRuntimeDigest(state.context.repositoryRoot) };
  await writeInstallRecord(state.paths.recordPath, record);
  state.admitted();
  assert.equal((await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, state.context)).status, "admitted");
  const notifyRoot = join(state.context.repositoryRoot, "packages", "notify");
  await mkdir(join(notifyRoot, "dist"), { recursive: true });
  await writeFile(join(notifyRoot, "package.json"), JSON.stringify({ name: "@cairn/notify", bin: { "cairn-notify": "dist/bin.js" } }));
  await writeFile(join(notifyRoot, "dist", "bin.js"), "notification fixture\n");
  const raw = JSON.parse(await readFile(state.paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = { hostNodeId: "host", bindHost: "10.0.0.208", port: 8791, stateDirectory: join(state.root, "notifications"),
    ntfy: { serverUrl: "https://ntfy.example.test", topic: "glasses", token: randomBytes(32).toString("hex") }, sources: { email: randomBytes(32).toString("hex") } };
  await writeFile(state.paths.configPath, JSON.stringify(raw));
  const start = state.launchctl.calls.length;
  const installed = await runHostInstall(rerun, state.context);
  assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
  assert.ok(state.launchctl.loaded.has("cairn.sidecar"));
  assert.ok(!state.launchctl.calls.slice(start).some((call) => ["bootstrap", "bootout"].includes(call[1]!)
    && call.some((argument) => basename(argument) === "cairn.sidecar" || basename(argument) === "cairn.sidecar.plist")));
}));

for (const receipt of ["truncated"] as const) for (const caller of ["admit"] as const) for (const committed of [false, true]) void test(`${caller} recovers ordinary ${committed ? "committed" : "pending"} admission with ${receipt} receipt`, async () => {
  await sandbox(async (state) => {
    const saved = await state.saved();
    const attempt = saved.admissions![0]!;
    attempt.blocking = false;
    delete attempt.refusal;
    attempt.executionId = randomUUID();
    const paths = resolveRegistryReloadPaths(state.environment, attempt.executionId);
    attempt.reloadProof = { pid: 12346, releaseDigest: readSidecarRuntimeDigest(state.context.repositoryRoot), resultPath: paths.resultPath };
    await writeInstallRecord(state.paths.recordPath, saved);
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    await writeFile(paths.resultPath, "{", { mode: 0o600 });
    if (committed) state.admitted();
    const before = await treeBytes(state.root);
    const front = await admissionFrontDoor(state.paths.recordPath, state.launchctl.manager, state.context.hostAdmission);
    assert.equal(front.kind, "ordinary", "malformed reporting bytes cannot establish a definite refusal");
    assert.deepEqual(await treeBytes(state.root), before, "receipt classification remains read-only");
    assert.equal((await state.saved()).admissions![0]!.blocking, false);
    assert.deepEqual(state.counts(), { hellos: 0, rosters: 0 });
    const admitted = await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, {
      ...state.context, hostAdmission: { ...state.context.hostAdmission, reload: () => { state.admitted(); return Promise.resolve("applied" as const); } },
    });
    assert.equal(admitted.status, "admitted", admitted.status === "refused" ? admitted.reason : "");
    assert.deepEqual(state.counts(), { hellos: 1, rosters: 1 });
    const completed = (await state.saved()).admissions![0]!;
    assert.equal(completed.phase, "applied");
    assert.equal(completed.blocking, false);
    assert.equal(completed.refusal, undefined);
    assert.equal(completed.executionId === attempt.executionId, committed, "committed admission completes without another reload");
    assert.equal(state.output.join("\n").includes(state.secret), false);
  });
});

for (const caller of ["admit", "host"] as const) for (const changed of (["config bytes", "credential absence", "store path", "generation", "stopped state"] as const).filter((item) => caller === "admit" || item === "config bytes")) void test(`${caller} repaired completion names changed ${changed} and forbids bootstrap`, async () => {
  await sandbox(async (state) => {
    state.stopped();
    await state.repair();
    let inspections = 0;
    const options = { ...state.context.hostAdmission,
      inspect: async () => {
        inspections++;
        const service = await state.context.hostAdmission!.inspect!(state.attempt);
        return inspections >= 3 && changed === "stopped state" ? { ...service, loaded: true, running: false, processFree: false } : service;
      },
      readText: (path: string) => {
        if (inspections >= 3 && changed === "config bytes" && path === state.paths.configPath) return Promise.resolve(state.candidate);
        if (inspections >= 3 && changed === "credential absence" && path === state.paths.credentialPath) return Promise.resolve(JSON.stringify({ nodeId: "member", secret: state.secret }));
        if (inspections >= 3 && changed === "store path" && path === state.paths.configPath) {
          const raw = JSON.parse(state.original) as CairnConfigInput;
          return Promise.resolve(serializeConfig({ ...raw, sidecar: { ...raw.sidecar, fleet: { ...raw.sidecar.fleet!, statePath: join(state.root, "different-store.json") } } }, state.paths.configPath));
        }
        return readProtectedText(path);
      },
      snapshot: (path: string) => inspections >= 3 && changed === "generation"
        ? Promise.resolve({ kind: "present" as const, snapshot: { generation: 1, admitted: [], revokedHashes: [] } })
        : state.context.hostAdmission!.snapshot!(path),
    };
    const context = { ...state.context, hostAdmission: options };
    const before = await treeBytes(state.root);
    const serviceCalls = state.launchctl.calls.length;
    const result = caller === "host" ? await runHostInstall(rerun, context)
      : await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") {
      assert.match(result.reason, /repair-unconfirmed/u);
      assert.match(result.reason, new RegExp(changed, "u"));
      assert.match(result.reason, /do not bootstrap/u);
      assert.doesNotMatch(result.reason, /hello|roster/u);
    }
    assert.equal((await state.saved()).admissions![0]!.blocking, true);
    assert.equal((await state.saved()).admissions![0]!.resolution, undefined);
    const after = await treeBytes(state.root);
    for (const path of Object.keys(before)) assert.equal(after[path] === before[path], true);
    assert.equal(state.launchctl.calls.length, serviceCalls);
    assert.deepEqual(state.counts(), { hellos: 0, rosters: 0 });
  });
});

for (const verdict of ["never-admitted", "admitted"] as const) void test(`host entry point performs read-only ${verdict} classification before any lock or service mutation`, async () => {
  await sandbox(async (state) => {
    state.stopped();
    if (verdict === "admitted") state.admitted();
    const before = await treeBytes(state.root);
    const serviceCalls = state.launchctl.calls.length;
    const result = await runHostInstall(rerun, state.context);
    assert.equal(result.status, "refused");
    if (result.status === "refused") assert.match(result.reason, new RegExp(`read-only verdict ${verdict}`, "u"));
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(before), true, "classification must preserve the complete tree");
    await assert.rejects(stat(state.paths.lockPath), { code: "ENOENT" });
    assert.equal(state.launchctl.calls.length, serviceCalls);
    assert.deepEqual(state.counts(), { hellos: 0, rosters: 0 });
    assert.equal((await state.saved()).admissions?.[0]?.blocking, true);
    const output = state.output.join("\n");
    assert.equal(output.includes(state.secret), false);
    assert.equal(output.includes(state.attempt.secretHash), false);
    if (verdict === "admitted") assert.match(output, /do not restore.*remove/u);
    else assert.ok(output.indexOf("while unloaded, before bootstrap") > output.indexOf("manually restore"));
  });
});

for (const caller of ["admit", "host"] as const) void test(`${caller} repaired completion reports a refused or unconfirmed record write by outcome and path`, async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) await sandbox(async (state) => {
    state.stopped();
    await state.repair();
    const recordPath = state.paths.recordPath;
    const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: (source: string, target: string) => target === recordPath
      ? Promise.reject(new ConfigPublicationError(outcome, `${outcome}: move at ${target}`)) : nodeConfigWriteOperations.commitReplacing(source, target) };
    const context = { ...state.context, writeOperations };
    const result = caller === "host" ? await runHostInstall(rerun, context)
      : await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, context);
    const verdict = outcome === "confirmed-refused" ? "refused" : "unconfirmed";
    assert.deepEqual(result, { status: "refused", reason: `repair-${verdict}: ${outcome}: move at ${recordPath}; do not bootstrap; rerun the same command while unloaded` });
    assert.equal((await state.saved()).admissions![0]!.resolution, undefined);
    assert.equal((await state.saved()).admissions![0]!.blocking, true);
  });
});

for (const outcome of ["unconfirmed", "confirmed-refused"] as const) void test(`admit rerun after a ${outcome} repaired completion write finishes with the repaired result`, async () => {
  await sandbox(async (state) => {
    state.stopped();
    await state.repair();
    state.setSnapshot({ generation: 7, admitted: [], revokedHashes: [] });
    const recordPath = state.paths.recordPath;
    const request = { nodeId: "member", secret: state.secret, reviewResearchHost: "research" };
    const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (source: string, target: string) => {
      if (target !== recordPath) return nodeConfigWriteOperations.commitReplacing(source, target);
      if (outcome === "unconfirmed") await nodeConfigWriteOperations.commitReplacing(source, target);
      throw new ConfigPublicationError(outcome, `${outcome}: move at ${target}`);
    } };
    const first = await runAdmit(request, { ...state.context, writeOperations });
    assert.equal(first.status, "refused");
    if (first.status === "refused") assert.match(first.reason, /rerun the same command while unloaded/u);
    assert.equal((await state.saved()).admissions![0]!.blocking, outcome === "confirmed-refused");
    state.output.length = 0;
    const rerunResult = await runAdmit(request, state.context);
    assert.deepEqual(rerunResult, { status: "repaired", nodeId: "member" });
    assert.ok(state.output.includes("repair completed while unloaded; bootstrap the recorded sidecar, then rerun for new admission"));
    const saved = (await state.saved()).admissions![0]!;
    assert.deepEqual(saved.resolution, { kind: "repaired", generation: 7 });
    assert.equal(saved.blocking, false);
    assert.deepEqual(state.counts(), { hellos: 0, rosters: 0 });
  });
});

void test("admit after a finished repair whose sidecar was bootstrapped stays ordinary", async () => {
  await sandbox(async (state) => {
    state.stopped();
    await state.repair();
    state.setSnapshot({ generation: 7, admitted: [], revokedHashes: [] });
    assert.deepEqual(await runAdmit({ nodeId: "member", secret: state.secret, reviewResearchHost: "research" }, state.context), { status: "repaired", nodeId: "member" });
    const expected = { nodeId: "member", secretHash: state.attempt.secretHash };
    const stopped = await admissionFrontDoor(state.paths.recordPath, state.launchctl.manager, state.context.hostAdmission, undefined, expected);
    assert.equal(stopped.kind, "completion", "a still-stopped repair at its recorded generation repeats the repaired result");
    state.launchctl.loaded.add("cairn.sidecar");
    const front = await admissionFrontDoor(state.paths.recordPath, state.launchctl.manager, state.context.hostAdmission, undefined, expected);
    assert.equal(front.kind, "ordinary");
    state.stopped();
    state.setSnapshot({ generation: 8, admitted: [], revokedHashes: [] });
    const restopped = await admissionFrontDoor(state.paths.recordPath, state.launchctl.manager, state.context.hostAdmission, undefined, expected);
    assert.equal(restopped.kind, "ordinary", "sidecar startup moved the generation past the recorded repair");
  });
});

void test("host entry point completes repaired evidence while unloaded and changes only record and lock", async () => {
  await sandbox(async (state) => {
    state.stopped();
    await state.repair();
    state.setSnapshot({ generation: 7, admitted: [], revokedHashes: [] });
    const before = await treeBytes(state.root);
    const serviceCalls = state.launchctl.calls.length;
    let continuationObserved = false;
    const result = await runHostInstall(rerun, { ...state.context, host: { ...state.context.host,
      readiness: async () => {
        const saved = (await state.saved()).admissions![0]!;
        assert.equal(saved.blocking, false, "completion must precede the normal host plan");
        assert.equal(saved.resolution?.kind, "repaired");
        assert.equal(saved.refusal?.kind, "validation");
        continuationObserved = true;
        return { ready: true };
      },
    } });
    assert.equal(result.status, "refused", "unloaded repair completion leaves host install unfinished");
    if (result.status === "refused") assert.match(result.reason, /launchctl bootstrap.*rerun the same host install command/u);
    assert.equal(continuationObserved, false);
    assert.equal(state.launchctl.calls.length, serviceCalls);
    const after = await treeBytes(state.root);
    const allowed = new Set([state.paths.recordPath.slice(state.root.length), state.paths.lockPath.slice(state.root.length)]);
    const changed = new Set([...Object.keys(before), ...Object.keys(after)].filter((path) => before[path] !== after[path]));
    assert.deepEqual([...changed].sort(), [...allowed].sort());
    assert.equal(state.output.some((line) => line.includes("wrote the host config")), false);
    const saved = (await state.saved()).admissions![0]!;
    assert.deepEqual(saved.resolution, { kind: "repaired", generation: 7 });
    assert.equal(saved.refusal?.kind, "validation");
    assert.equal(saved.blocking, false);
    assert.equal((await readFile(state.paths.configPath, "utf8")) === state.original, true);
    await assert.rejects(stat(state.paths.credentialPath), { code: "ENOENT" });
    assert.deepEqual(state.counts(), { hellos: 0, rosters: 0 });
    assert.equal((await runHostInstall(rerun, state.context)).status, "written", "resolved history must permit a normal host rerun");
  });
});

void test("host entry point completes committed admission only after both fresh locked observations", async () => {
  for (const stage of ["configuration", "services"] as const) await sandbox(async (state) => {
    state.admitted();
    assert.equal((await checkSetupHostConfig(rerun, { ...state.context, servicePrefix: HOST_INSTALL_SERVICE_PREFIX }, new AbortController().signal)).state, "absent");
    const proofOrder: string[] = [];
    let continued = false;
    const locked = async (phase: string) => {
      const attempt = await tryTakeRunLock(state.paths.lockPath);
      if (attempt.kind === "held") attempt.lock.release();
      assert.equal(attempt.kind, "busy", "host completion must retain the shared host lock");
      assert.equal((await state.saved()).admissions?.[0]?.blocking, true, "observations must precede resolution");
      proofOrder.push(phase);
    };
    const result = await runHostInstall(rerun, { ...state.context, host: { ...state.context.host, readiness: () => { continued = true; return Promise.resolve({ ready: true }); } }, hostAdmission: { ...state.context.hostAdmission,
      hello: async () => { await locked("hello"); return { kind: "admitted", nodeId: "member" }; },
      roster: async () => { await locked("roster"); return { ready: true }; },
    } }, stage);
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.equal(continued, stage === "services", "only the service phase waits for readiness");
    assert.deepEqual(proofOrder.sort(), ["hello", "roster"]);
    const saved = (await state.saved()).admissions![0]!;
    assert.equal(saved.blocking, false);
    assert.equal(saved.resolution?.kind, "admitted");
    assert.equal(saved.refusal?.kind, "validation");
    assert.equal((JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { secret: string }).secret === state.secret, true);
    const config = JSON.parse(await readFile(state.paths.configPath, "utf8")) as CairnConfigInput;
    assert.equal(config.sidecar.fleet?.machines.filter((row) => row.nodeId === "member").length, 1);
    assert.equal(state.output.join("\n").includes(state.secret), false);
    assert.equal(state.output.join("\n").includes(state.attempt.secretHash), false);
  });
});

void test("a host install refused at the Herdr question leaves a committed admission uncompleted", async () => {
  await sandbox(async (state) => {
    state.admitted();
    const record = await state.saved();
    await writeInstallRecord(state.paths.recordPath, { ...record, pendingRestarts: [...record.pendingRestarts, "cairn.herdr"] });
    const before = await readFile(state.paths.recordPath, "utf8");
    const refused = await runHostInstall(rerun, state.context);
    assert.equal(refused.status === "refused" ? refused.reasonCode?.cause : refused.status, "pending-restart");
    assert.equal(await readFile(state.paths.recordPath, "utf8"), before);
    await writeInstallRecord(state.paths.recordPath, record);
    const completed = await runHostInstall(rerun, state.context);
    assert.equal(completed.status, "written", completed.status === "refused" ? completed.reason : "");
    assert.equal((await state.saved()).admissions![0]!.resolution?.kind, "admitted");
  });
});

for (const missing of ["hello", "roster", "revoked-history"] as const) void test(`host completion cannot bypass missing ${missing} evidence`, async () => {
  await sandbox(async (state) => {
    if (missing === "revoked-history") {
      state.stopped(); await state.repair();
      state.setSnapshot({ generation: 4, admitted: [], revokedHashes: [state.attempt.secretHash] });
    } else state.admitted();
    const before = await treeBytes(state.root);
    const result = await runHostInstall(rerun, { ...state.context, hostAdmission: { ...state.context.hostAdmission,
      ...(missing === "hello" ? { hello: () => Promise.resolve({ kind: "denied" as const }) } : {}),
      ...(missing === "roster" ? { roster: () => Promise.resolve({ ready: false }) } : {}),
    } });
    assert.equal(result.status, "refused");
    const saved = (await state.saved()).admissions![0]!;
    assert.equal(saved.blocking, true);
    assert.equal(saved.resolution, undefined);
    assert.equal(saved.refusal?.kind, "validation");
    const after = await treeBytes(state.root);
    for (const path of Object.keys(before)) assert.equal(after[path] === before[path], true, "failed proof must preserve every prior file");
    if (missing === "revoked-history") await assert.rejects(stat(state.paths.lockPath), { code: "ENOENT" });
  });
});
