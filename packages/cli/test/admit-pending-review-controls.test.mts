import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { assertPrivateFixture, privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { BACKUP_GITHUB_SSH_HOST, configSchema, readSidecarRuntimeDigest, type CairnConfigInput } from "@cairn/contract/config";
import { serializeConfig } from "@cairn/contract/config-writer";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { buildHostInstallConfig, HOST_INSTALL_BUILT_FILES, HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { withNativeFileHelper, withSharedPowerShell, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { runAdmit } from "../src/admit.ts";
import type { AdmitRequest } from "../src/admit-arguments.ts";
import type { AdmissionAttempt } from "../src/admission-record.ts";
import { digest, planService, writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import type { InstallContext } from "../src/install-types.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { treeBytes } from "./host-install-fixture.mts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

async function credentialMatches(path: string, request: AdmitRequest): Promise<boolean> {
  try {
    const credential = parseMachineCredential(JSON.parse(await readFile(path, "utf8")));
    return credential.nodeId === request.nodeId && credential.secret === request.secret;
  } catch { return false; }
}

async function fixture() {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "admit-pending-review-")));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const repositoryRoot = join(root, "release");
  await mkdir(repositoryRoot);
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  for (const entry of HOST_INSTALL_BUILT_FILES) {
    await mkdir(dirname(join(repositoryRoot, entry)), { recursive: true });
    await writeFile(join(repositoryRoot, entry), "fixture runtime v1\n");
  }
  await writeFile(join(repositoryRoot, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }));
  const paths = resolveHostInstallPaths(environment, "member-a");
  const request: AdmitRequest = { nodeId: "member-a", secret: randomBytes(32).toString("base64url"), reviewResearchHost: "research" };
  const secondRequest: AdmitRequest = { nodeId: "member-b", secret: randomBytes(32).toString("base64url"), reviewResearchHost: "research" };
  const hostSecret = randomBytes(32).toString("base64url");
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: `${HOST_INSTALL_SERVICE_PREFIX}connector` });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const original = serializeConfig(raw, paths.configPath);
  const target = { kind: "launchd" as const, label: "cairn-smoke-2056-host.sidecar" };
  const definitions = [{ path: join(root, "agents", `${target.label}.plist`), text: "owned-definition" }];
  const releaseDigest = readSidecarRuntimeDigest(repositoryRoot);
  const originalPlaneConfig = JSON.parse(original) as Record<string, unknown>;
  delete originalPlaneConfig.notifications;
  const appliedDigest = digest(JSON.stringify({ config: digest(JSON.stringify(originalPlaneConfig)), release: releaseDigest }));
  const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest } }, pendingRestarts: [], tunnelDigest: null };
  const service = { target, definitions, environment, programArguments: [process.execPath, join(repositoryRoot, "packages/sidecar/dist/bin.js")], loaded: true, running: true, processFree: false, pid: 12345 };
  await mkdir(dirname(paths.configPath), { recursive: true, mode: 0o700 });
  await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(paths.configPath, original, { mode: 0o600 });
  await writeFile(resolveHostInstallPaths(environment, "host").credentialPath, JSON.stringify({ nodeId: "host", secret: hostSecret }), { mode: 0o600 });
  await writeInstallRecord(paths.recordPath, record);
  const manager: ServiceManager = {
    render: () => Promise.reject(new Error("unexpected service render")), inspect: () => Promise.reject(new Error("unexpected service inspect")),
    register: () => Promise.reject(new Error("unexpected service register")), replace: () => Promise.reject(new Error("unexpected service replace")), remove: () => Promise.reject(new Error("unexpected service remove")), start: () => Promise.reject(new Error("unexpected service start")),
  };
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [{ nodeId: "host", secretHash: machineSecretHash(hostSecret), credentialGeneration: 1 }], revokedHashes: [] };
  const readyNodes = new Set<string>();
  const requests = new Map([request, secondRequest].map((entry) => [entry.nodeId, entry]));
  const helloEvents: { nodeId: string; durableCredentialValid: boolean }[] = [];
  const rosterEvents: { nodeId: string; configMatchesCurrent: boolean }[] = [];
  let reloads = 0;
  const output: string[] = [];
  const saved = async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
  const configured = async () => JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  async function assertLocked() {
    const competing = await tryTakeRunLock(paths.lockPath);
    if (competing.kind === "held") competing.lock.release();
    assert.equal(competing.kind, "busy", "registry reload must hold the shared install lock");
  }
  async function commitPublishedRegistry() {
    const config = configSchema.parse(await configured());
    const admitted: RegistrySnapshot["admitted"][number][] = [];
    for (const row of config.sidecar.fleet!.machines) {
      const credential = parseMachineCredential(JSON.parse(await readFile(row.credentialPath, "utf8")));
      assert.equal(credential.nodeId, row.nodeId);
      admitted.push({ nodeId: row.nodeId, secretHash: machineSecretHash(credential.secret), credentialGeneration: snapshot.generation + 1 });
    }
    snapshot = { ...snapshot, generation: snapshot.generation + 1, admitted };
  }
  const clock = new SteppedAdmissionClock();
  const context: InstallContext = { docker: ABSENT_DOCKER, environment, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", print: (line) => output.push(line), hostAdmission: {
    manager, clock, inspectService: () => Promise.resolve(service), snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }),
    reload: async () => { reloads += 1; await assertLocked(); await commitPublishedRegistry(); return "applied"; },
    hello: async (inputs) => {
      const intended = requests.get(inputs.nodeId);
      assert.ok(intended !== undefined);
      assert.equal(inputs.secret === intended.secret, true, "hello must authenticate with the intended bound credential");
      helloEvents.push({ nodeId: inputs.nodeId, durableCredentialValid: await credentialMatches(resolveHostInstallPaths(environment, inputs.nodeId).credentialPath, intended) });
      return readyNodes.has(inputs.nodeId) ? { kind: "admitted", nodeId: inputs.nodeId } : { kind: "unconfirmed", reason: "timeout" };
    },
    roster: async (config, nodeId) => {
      const current = configSchema.parse(await configured());
      rosterEvents.push({ nodeId, configMatchesCurrent: isDeepStrictEqual(config, current) });
      return { ready: true };
    },
  } };
  async function plan(recordToPlan: InstallRecord) {
    const spec: ServiceSpec = { target, program: process.execPath, arguments: service.programArguments.slice(1), workingDirectory: repositoryRoot, environment, agentCommands: [], run: { kind: "always" } };
    const planningManager: ServiceManager = { ...manager,
      render: () => Promise.resolve({ status: "rendered", name: target.label, definitions }),
      inspect: () => Promise.resolve({ status: "present", name: target.label, definitions, loaded: true, running: true }),
    };
    const currentPlaneConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as Record<string, unknown>;
    delete currentPlaneConfig.notifications;
    const config = digest(JSON.stringify(currentPlaneConfig));
    const proposed = digest(JSON.stringify({ config, release: readSidecarRuntimeDigest(repositoryRoot) }));
    const problems: string[] = [];
    const result = await planService(planningManager, spec, proposed, recordToPlan, false, problems);
    assert.deepEqual(problems, []);
    assert.ok(result !== undefined);
    return result;
  }
  return { root, environment, paths, request, secondRequest, context, target, releaseDigest, clock, saved, configured, readyNodes, helloEvents, rosterEvents, output, plan,
    snapshot: () => snapshot, reloads: () => reloads,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const sandbox = (body: (state: Fixture) => Promise<void>): Promise<void> => withNativeFileHelper(() => withSharedPowerShell(() => sandboxOnce(body)));
async function sandboxOnce(body: (state: Fixture) => Promise<void>) {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}

function attemptFor(record: InstallRecord, nodeId: string): AdmissionAttempt {
  const attempt = record.admissions?.find((entry) => entry.nodeId === nodeId);
  assert.ok(attempt !== undefined);
  return attempt;
}

async function ordinaryPending(state: Fixture): Promise<AdmissionAttempt> {
  const options = state.context.hostAdmission!;
  const first = await runAdmit(state.request, { ...state.context, hostAdmission: { ...options, reload: async (inputs) => {
    await options.reload!(inputs);
    return "unconfirmed";
  } } });
  assert.deepEqual(first, { status: "refused", reason: "admission-unconfirmed: reload unconfirmed; candidate and credential retained" });
  const attempt = attemptFor(await state.saved(), state.request.nodeId);
  assert.equal(attempt.phase, "published");
  assert.equal(attempt.blocking, false);
  assert.equal(attempt.refusal, undefined);
  assert.equal(state.snapshot().admitted.some((entry) => entry.nodeId === state.request.nodeId && entry.secretHash === machineSecretHash(state.request.secret)), true, "the damaged-credential control requires committed intended-node admission");
  return attempt;
}

async function damageCredential(state: Fixture, damage: "missing" | "truncated") {
  if (damage === "missing") await rm(state.paths.credentialPath);
  else await writeFile(state.paths.credentialPath, "{", { mode: 0o600 });
  assert.equal(await credentialMatches(state.paths.credentialPath, state.request), false);
}

for (const damage of ["missing", "truncated"] as const) void test(`ordinary pending ${damage} credential already committed is repaired before fresh proof and applied completion`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  await sandbox(async (state) => {
    const originalAttempt = await ordinaryPending(state);
    assert.equal(originalAttempt.createdCredential, true);
    await damageCredential(state, damage);
    const configBefore = await readFile(state.paths.configPath, "utf8");
    state.readyNodes.add(state.request.nodeId);
    const result = await runAdmit(state.request, state.context);
    const retryAttempt = attemptFor(await state.saved(), state.request.nodeId);
    context.diagnostic(`retry status=${result.status} phase=${retryAttempt.phase} durableCredentialValid=${String(await credentialMatches(state.paths.credentialPath, state.request))}`);
    assert.equal(result.status, "admitted", "eligible same-binding ordinary pending retry must complete its committed admission");
    assert.equal(state.helloEvents.at(-1)?.durableCredentialValid, true, "ordinary pending credential repair must precede fresh hello proof for an already committed admission");
    assert.equal(await credentialMatches(state.paths.credentialPath, state.request), true, "admitted completion must leave a valid matching durable credential");
    await assertPrivateFixture(state.paths.credentialPath, "file");
    assert.equal((await readFile(state.paths.configPath, "utf8")) === configBefore, true, "repair must preserve the current config bytes");
    const completed = attemptFor(await state.saved(), state.request.nodeId);
    assert.equal(completed.phase, "applied");
    assert.equal(completed.attemptId, originalAttempt.attemptId);
    assert.equal(completed.secretHash === originalAttempt.secretHash, true, "completion must retain the original credential binding");
    assert.deepEqual(completed.baseline, originalAttempt.baseline);
    assert.equal(state.reloads(), 1, "committed admission needs fresh proof, not another reload");
    assert.equal(state.helloEvents.length, 1);
    assert.equal(state.rosterEvents.length, 1);
    assert.equal(state.clock.pendingTimers(), 0);
    assert.equal(state.output.join("\n").includes(state.request.secret), false);
    assert.equal(state.output.join("\n").includes(originalAttempt.secretHash), false);
  });
});

for (const protectedState of ["ordinary", "applied"] as const) void test(`${protectedState} committed admission with a valid different credential refuses without rewriting it`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  await sandbox(async (state) => {
    if (protectedState === "ordinary") await ordinaryPending(state);
    else {
      state.readyNodes.add(state.request.nodeId);
      assert.equal((await runAdmit(state.request, state.context)).status, "admitted");
    }
    const attempt = attemptFor(await state.saved(), state.request.nodeId);
    assert.equal(attempt.createdCredential, true);
    assert.equal(attempt.phase, protectedState === "applied" ? "applied" : "published");
    assert.equal(attempt.blocking, false);
    assert.equal(state.snapshot().admitted.some((entry) => entry.nodeId === state.request.nodeId && entry.secretHash === attempt.secretHash), true);
    const replacementSecret = randomBytes(32).toString("base64url");
    const replacementText = JSON.stringify({ nodeId: state.request.nodeId, secret: replacementSecret });
    await writeFile(state.paths.credentialPath, replacementText, { mode: 0o600 });
    const parsed = parseMachineCredential(JSON.parse(await readFile(state.paths.credentialPath, "utf8")));
    assert.equal(parsed.nodeId, state.request.nodeId);
    assert.equal(parsed.secret === state.request.secret, false);
    const treeBefore = await treeBytes(state.root);
    const countsBefore = [state.reloads(), state.helloEvents.length, state.rosterEvents.length];
    state.readyNodes.add(state.request.nodeId);
    const result = await runAdmit(state.request, state.context);
    context.diagnostic(`retry status=${result.status}; credential byte-identical=${String((await readFile(state.paths.credentialPath, "utf8")) === replacementText)}`);
    assert.equal(result.status, "refused", "a valid different credential requires manual repair");
    if (result.status === "refused") assert.match(result.reason, /credential-conflict/u);
    assert.equal((await readFile(state.paths.credentialPath, "utf8")) === replacementText, true, "valid different credential bytes must never be rewritten");
    assert.equal(JSON.stringify(await treeBytes(state.root)) === JSON.stringify(treeBefore), true, "credential conflict must leave the complete tree unchanged");
    assert.deepEqual([state.reloads(), state.helloEvents.length, state.rosterEvents.length], countsBefore);
    assert.equal(state.output.join("\n").includes(replacementSecret), false);
  });
});

void test("ordinary pending A completes after B while preserving later config and the restart owed for unapplied settings", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  await sandbox(async (state) => {
    const originalAttempt = await ordinaryPending(state);
    assert.deepEqual(originalAttempt.qualifiedRelease, { repositoryRoot: state.context.repositoryRoot, digest: state.releaseDigest });
    state.readyNodes.add(state.secondRequest.nodeId);
    assert.equal((await runAdmit(state.secondRequest, state.context)).status, "admitted", "member B must complete while member A remains ordinary pending");
    const beforeEdits = await state.configured();
    const laterConfig: CairnConfigInput = { ...beforeEdits, machine: { capacity: { maxConcurrentTasks: 3 } }, corpus: { ...beforeEdits.corpus, canonicalNodeId: "later-canonical" } };
    const configBeforeRetry = serializeConfig(laterConfig, state.paths.configPath);
    await writeFile(state.paths.configPath, configBeforeRetry, { mode: 0o600 });
    assert.notEqual(digest(configBeforeRetry), originalAttempt.candidateDigest, "the control must include setup after A's original candidate");
    const secondCredentialPath = resolveHostInstallPaths(state.environment, state.secondRequest.nodeId).credentialPath;
    const secondCredentialBefore = await readFile(secondCredentialPath, "utf8");
    const recordBeforeRetry = await state.saved();
    const completedSecond = attemptFor(recordBeforeRetry, state.secondRequest.nodeId);
    const originalCopyBefore = await readFile(originalAttempt.repairPath, "utf8");
    const candidateCopyBefore = await readFile(originalAttempt.candidatePath, "utf8");
    const countsBefore = [state.helloEvents.length, state.rosterEvents.length];
    state.readyNodes.add(state.request.nodeId);
    const result = await runAdmit(state.request, state.context);
    if (result.status === "refused") context.diagnostic(`A retry refused: ${result.reason}`);
    assert.equal(result.status, "admitted", "ordinary pending A must complete after B without restoring A's obsolete candidate");
    assert.equal((await readFile(state.paths.configPath, "utf8")) === configBeforeRetry, true, "A completion must preserve B and every later non-owned config field byte for byte");
    const current = configSchema.parse(await state.configured());
    assert.equal(current.sidecar.fleet?.machines.some((row) => row.nodeId === state.secondRequest.nodeId && row.credentialPath === secondCredentialPath), true);
    assert.equal(current.machine?.capacity.maxConcurrentTasks, 3);
    assert.equal(current.corpus.canonicalNodeId, "later-canonical");
    assert.equal((await readFile(secondCredentialPath, "utf8")) === secondCredentialBefore, true, "B's durable credential must remain unchanged");
    const saved = await state.saved();
    const completed = attemptFor(saved, state.request.nodeId);
    assert.equal(completed.phase, "applied");
    assert.equal(completed.attemptId, originalAttempt.attemptId);
    assert.equal(completed.secretHash === originalAttempt.secretHash, true);
    assert.equal(completed.candidateDigest, originalAttempt.candidateDigest, "original attempt evidence must remain intact");
    assert.equal(completed.originalDigest, originalAttempt.originalDigest);
    assert.equal(JSON.stringify(attemptFor(saved, state.secondRequest.nodeId)) === JSON.stringify(completedSecond), true, "B's completed attempt must remain intact");
    assert.equal((await readFile(originalAttempt.repairPath, "utf8")) === originalCopyBefore, true);
    assert.equal((await readFile(originalAttempt.candidatePath, "utf8")) === candidateCopyBefore, true);
    assert.equal((await state.plan(saved)).operation, "replace", "the corpus canonical-node edit must still require an owned sidecar restart");
    assert.equal(saved.services[state.target.label]?.appliedDigest, recordBeforeRetry.services[state.target.label]?.appliedDigest, "fresh admission proof must not credit later startup settings as applied");
    assert.deepEqual([state.helloEvents.length, state.rosterEvents.length], countsBefore.map((count) => count + 1));
    assert.equal(state.rosterEvents.at(-1)?.configMatchesCurrent, true);
    assert.equal(state.reloads(), 2, "A retry must not rewrite or reload B's later config");
    assert.equal(state.clock.pendingTimers(), 0);
  });
});
