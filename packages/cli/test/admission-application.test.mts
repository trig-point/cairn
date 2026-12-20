import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { configSchema, readSidecarRuntimeDigest } from "@cairn/contract/config";
import { nodeConfigWriteOperations, serializeConfig } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, HOST_INSTALL_BUILT_FILES, HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { ServiceManager, ServiceSpec } from "@cairn/host-service";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { runAdmit } from "../src/admit.ts";
import { admissionFrontDoor, completeAdmission } from "../src/admission-front-door.ts";
import type { AdmissionClock } from "../src/admission-probe.ts";
import { digest, planService, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import type { InstallContext } from "../src/install-types.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
function expectedConfigDigest(text: string): string {
  const config = JSON.parse(text) as Record<string, unknown>;
  delete config.notifications;
  return digest(JSON.stringify(config));
}

function steppedClock(): AdmissionClock {
  let current = 0;
  const scheduled = new Map<() => void, number>();
  return {
    now: () => current,
    schedule(callback, milliseconds) { scheduled.set(callback, current + milliseconds); return () => { scheduled.delete(callback); }; },
    wait: (milliseconds) => {
      current += milliseconds;
      for (const [callback, due] of scheduled) if (due <= current) { scheduled.delete(callback); callback(); }
      return Promise.resolve();
    },
  };
}

async function fixture() {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "admission-application-")));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, "member");
  const repositoryRoot = join(root, "release");
  await mkdir(repositoryRoot);
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  for (const entry of HOST_INSTALL_BUILT_FILES) {
    await mkdir(dirname(join(repositoryRoot, entry)), { recursive: true });
    await writeFile(join(repositoryRoot, entry), "fixture runtime v1\n");
  }
  const runtimePath = join(repositoryRoot, "packages/sidecar/dist/bin.js");
  await writeFile(join(repositoryRoot, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }));
  const secret = randomBytes(32).toString("base64url");
  const hostSecret = randomBytes(32).toString("base64url");
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${["browser", "example", "test"].join(".")}`, uplinkHostname: ["uplink", "example", "test"].join("."), tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: `${HOST_INSTALL_SERVICE_PREFIX}connector` });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const original = serializeConfig(raw, paths.configPath);
  const target = { kind: "launchd" as const, label: "cairn-smoke-2056-host.sidecar" };
  const definitions = [{ path: join(root, "agents", `${target.label}.plist`), text: "owned-definition" }];
  const releaseDigest = readSidecarRuntimeDigest(repositoryRoot);
  const previousApplied = digest(JSON.stringify({ config: expectedConfigDigest(original), release: releaseDigest }));
  const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: previousApplied } }, pendingRestarts: [], tunnelDigest: null };
  const service = { target, definitions, environment, programArguments: [process.execPath, runtimePath], loaded: true, running: true, processFree: false, pid: 12345 };
  const spec: ServiceSpec = { target, program: process.execPath, arguments: [runtimePath], workingDirectory: repositoryRoot, environment, agentCommands: [], run: { kind: "always" } };
  await mkdir(dirname(paths.configPath), { recursive: true, mode: 0o700 });
  await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(paths.configPath, original, { mode: 0o600 });
  await writeFile(resolveHostInstallPaths(environment, "host").credentialPath, JSON.stringify({ nodeId: "host", secret: hostSecret }), { mode: 0o600 });
  await writeInstallRecord(paths.recordPath, record);
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "rendered", name: target.label, definitions }),
    inspect: () => Promise.resolve({ status: "present", name: target.label, definitions, loaded: true, running: true }),
    register: () => Promise.reject(new Error("unexpected register")), replace: () => Promise.reject(new Error("unexpected replace")), remove: () => Promise.reject(new Error("unexpected remove")),
    start: () => Promise.reject(new Error("unexpected start")),
  };
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [{ nodeId: "host", secretHash: machineSecretHash(hostSecret), credentialGeneration: 1 }], revokedHashes: [] };
  let hellos = 0;
  let rosters = 0;
  let reloads = 0;
  let refusedReload = false;
  const saved = async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
  async function assertProofState(expectedLock: "busy" | "held") {
    const competing = await tryTakeRunLock(paths.lockPath);
    if (competing.kind === "held") competing.lock.release();
    assert.equal(competing.kind, expectedLock);
    assert.equal((await saved()).admissions?.[0]?.blocking, expectedLock === "busy");
  }
  function admitSnapshot() { snapshot = { ...snapshot, generation: snapshot.generation + 1, admitted: [...snapshot.admitted.filter((entry) => entry.nodeId !== "member"), { nodeId: "member", secretHash: machineSecretHash(secret), credentialGeneration: 3 }] }; }
  const context: InstallContext = { docker: ABSENT_DOCKER, environment, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", hostAdmission: {
    manager, clock: steppedClock(), inspect: () => Promise.resolve(service), inspectService: () => Promise.resolve(service), snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }),
    reload: () => { reloads++; if (!refusedReload) admitSnapshot(); return Promise.resolve(refusedReload ? "validation" as const : "applied" as const); },
    hello: () => { hellos++; return Promise.resolve({ kind: "admitted", nodeId: "member" }); },
    roster: async () => { rosters++; await assertProofState("held"); return { ready: true }; },
  } };
  const request = { nodeId: "member", secret, reviewResearchHost: "research" };
  async function plan(recordToPlan: InstallRecord) {
    const text = await readFile(paths.configPath, "utf8");
    const proposed = digest(JSON.stringify({ config: expectedConfigDigest(text), release: readSidecarRuntimeDigest(repositoryRoot) }));
    const problems: string[] = [];
    const result = await planService(manager, spec, proposed, recordToPlan, false, problems);
    assert.deepEqual(problems, []);
    assert.notEqual(result, undefined);
    return result;
  }
  return { root, paths, repositoryRoot, runtimePath, releaseDigest, previousApplied, target, manager, context, request, saved, plan, admitSnapshot, assertProofState,
    setSnapshot(value: RegistrySnapshot) { snapshot = value; },
    refuseReload() { refusedReload = true; },
    counts: () => ({ hellos, rosters, reloads }),
  };
}

async function sandbox(body: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}

async function publishedRefusal(state: Awaited<ReturnType<typeof fixture>>) {
  state.refuseReload();
  assert.equal((await runAdmit(state.request, state.context)).status, "refused");
  const attempt = (await state.saved()).admissions![0]!;
  assert.equal(attempt.blocking, true);
  assert.deepEqual(attempt.qualifiedRelease, { repositoryRoot: state.repositoryRoot, digest: state.releaseDigest });
  assert.equal((await state.saved()).services[state.target.label]!.appliedDigest, state.previousApplied);
  return attempt;
}

void test("A10 healthy host plans skip after qualified admit and the release binding precedes config publication", async () => {
  await sandbox(async (state) => {
    assert.equal((await state.plan(await state.saved()))?.operation, "skip");
    let publicationObserved = false;
    const operations = { ...nodeConfigWriteOperations, commitReplacing: async (temporary: string, target: string) => {
      if (target === state.paths.configPath) {
        const attempt = (await state.saved()).admissions![0]!;
        assert.deepEqual(attempt.qualifiedRelease, { repositoryRoot: state.repositoryRoot, digest: state.releaseDigest });
        publicationObserved = true;
      }
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
    } };
    assert.deepEqual(await runAdmit(state.request, { ...state.context, writeOperations: operations }), { status: "admitted", nodeId: state.request.nodeId });
    assert.equal(publicationObserved, true);
    const saved = await state.saved();
    assert.equal(saved.admissions![0]!.phase, "applied");
    assert.notEqual(saved.services[state.target.label]!.appliedDigest, state.previousApplied);
    assert.equal((await state.plan(saved))?.operation, "skip");
  });
});

void test("A10 changed release bytes preserve the previous applied record and plan replacement", async () => {
  await sandbox(async (state) => {
    await publishedRefusal(state);
    state.admitSnapshot();
    await writeFile(state.runtimePath, "fixture runtime v2\n");
    assert.notEqual(readSidecarRuntimeDigest(state.repositoryRoot), state.releaseDigest);
    assert.equal((await runAdmit(state.request, state.context)).status, "admitted");
    const saved = await state.saved();
    assert.equal(saved.admissions![0]!.blocking, false);
    assert.equal(saved.services[state.target.label]!.appliedDigest, state.previousApplied);
    assert.equal((await state.plan(saved))?.operation, "replace");
  });
});

void test("A10 interrupted atomic completion preserves disk and in-memory state and rerun obtains fresh proof", async () => {
  await sandbox(async (state) => {
    await publishedRefusal(state);
    state.admitSnapshot();
    const options = state.context.hostAdmission!;
    const front = await admissionFrontDoor(state.paths.recordPath, state.manager, options);
    assert.equal(front.kind, "completion");
    if (front.kind !== "completion") throw new Error("committed admission did not qualify completion");
    const before = await readFile(state.paths.recordPath, "utf8");
    const memoryBefore = JSON.stringify(front.record);
    const lock = await tryTakeRunLock(state.paths.lockPath);
    assert.equal(lock.kind, "held");
    if (lock.kind !== "held") throw new Error("contained completion lock unavailable");
    let intercepted = false;
    try {
      const lockedProof = { ...options, roster: async () => { await state.assertProofState("busy"); return { ready: true }; } };
      await assert.rejects(completeAdmission(front, state.paths.recordPath, configSchema.parse(JSON.parse(await readFile(state.paths.configPath, "utf8"))), lockedProof, {
        ...nodeConfigWriteOperations, commitReplacing: async (temporary, target) => {
          if (target === state.paths.recordPath) {
            const staged = JSON.parse(await readFile(temporary, "utf8")) as InstallRecord;
            assert.equal(staged.admissions![0]!.blocking, false);
            assert.equal(staged.admissions![0]!.resolution?.kind, "admitted");
            assert.notEqual(staged.services[state.target.label]!.appliedDigest, state.previousApplied);
            intercepted = true;
            throw new Error("completion-write-interrupted");
          }
          await nodeConfigWriteOperations.commitReplacing(temporary, target);
        },
      }), /completion-write-interrupted/u);
    } finally { lock.lock.release(); }
    assert.equal(intercepted, true);
    assert.equal(await readFile(state.paths.recordPath, "utf8"), before);
    assert.equal(JSON.stringify(front.record), memoryBefore);
    const counts = state.counts();
    assert.deepEqual(await runAdmit(state.request, state.context), { status: "admitted", nodeId: state.request.nodeId });
    assert.equal(state.counts().hellos, counts.hellos + 1);
    assert.equal(state.counts().rosters, counts.rosters + 1);
    const saved = await state.saved();
    assert.equal(saved.admissions![0]!.resolution?.kind, "admitted");
    assert.equal((await state.plan(saved))?.operation, "skip");
  });
});
