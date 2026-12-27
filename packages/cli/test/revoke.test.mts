import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, resolveRegistryReloadPaths, type CairnConfigInput } from "@cairn/contract/config";
import { gatewayCleanupPaths } from "@cairn/contract/fleet";
import { nodeConfigWriteOperations, serializeConfig, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { machineSecretHash, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { writeInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import { runAdmit } from "../src/admit.ts";
import { readProtectedText } from "../src/admission-files.ts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { revokeMachine } from "../src/revoke.ts";
import { runRevokeCommand } from "../src/revoke-command.ts";
import type { ReloadReportOutcome } from "../src/admission-reload-client.ts";
import { applyRegistryReload, type ReloadInputs } from "../src/admission-reload-client.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { gatewayCleanupStatus, publishGatewayCleanup } from "./gateway-cleanup-fixture.mts";
import { serviceLogCommand, type ServiceDefinition, type ServiceTarget } from "@cairn/host-service";
import { inspectOwnedSidecar } from "../src/admission-service.ts";
import { launchdSidecarHost, runningLaunchdManager } from "./support/launchd-sidecar-host.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { refusePublication } from "./support/publication-refusal.mts";

async function fixture() {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "revoke-c-")));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const repositoryRoot = join(root, "release");
  await mkdir(repositoryRoot); await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const prepared = await prepareHostFixture({ docker: ABSENT_DOCKER, environment, repositoryRoot, platform: "darwin", runningNodeVersion: "v22.23.4" });
  const paths = resolveHostInstallPaths(environment, "member");
  const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`, uplinkHostname: BACKUP_GITHUB_SSH_HOST, tunnelName: "scratch", reviewResearchHostNodeId: "research", environment, repositoryRoot, nodeProgram: process.execPath, connectorLabel: "fixture-connector" });
  raw.sidecar.authToken = randomBytes(32).toString("base64url");
  const credentials = new Map(["host", "member", "other"].map((nodeId) => [nodeId, randomBytes(32).toString("base64url")]));
  raw.sidecar.fleet!.machines = [...credentials].map(([nodeId]) => ({ nodeId, credentialPath: resolveHostInstallPaths(environment, nodeId).credentialPath }));
  for (const [nodeId, secret] of credentials) {
    const credentialPath = resolveHostInstallPaths(environment, nodeId).credentialPath;
    await mkdir(dirname(credentialPath), { recursive: true, mode: 0o700 });
    await writeFile(credentialPath, JSON.stringify({ nodeId, secret }), { mode: 0o600 });
  }
  await mkdir(dirname(paths.configPath), { recursive: true, mode: 0o700 });
  const original = serializeConfig(raw, paths.configPath);
  await writeFile(paths.configPath, original, { mode: 0o600 });
  const target = { kind: "launchd" as const, label: "cairn.sidecar" };
  const definitions = [{ path: prepared.sidecarDefinitionPath, text: "owned" }];
  const service = { target, definitions, environment, programArguments: [process.execPath, prepared.sidecarRuntimeEntry], loaded: true, running: true, processFree: false, pid: 22230, processIds: [22230] };
  const record: InstallRecord = { version: 1, services: { [target.label]: { target, recorded: definitions, pending: null, adopted: false, appliedDigest: null } }, pendingRestarts: [], tunnelDigest: null };
  await writeInstallRecord(paths.recordPath, record);
  let snapshot: RegistrySnapshot = { generation: 2, admitted: [...credentials].map(([nodeId, secret]) => ({ nodeId, secretHash: machineSecretHash(secret), credentialGeneration: 1 })), revokedHashes: [] };
  let outcome: ReloadReportOutcome = "applied";
  let restarts = 0; let restartFailure = ""; let reloads = 0;
  const config = async () => JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  async function reconcile() {
    const nodes = (await config()).sidecar.fleet!.machines.map((row) => row.nodeId);
    snapshot = { generation: snapshot.generation + 1, admitted: snapshot.admitted.filter((entry) => nodes.includes(entry.nodeId)), revokedHashes: [...new Set([...snapshot.revokedHashes, ...snapshot.admitted.filter((entry) => !nodes.includes(entry.nodeId)).map((entry) => entry.secretHash)])] };
  }
  const clock = new SteppedAdmissionClock();
  const context = { ...prepared.context, revocation: { health: () => Promise.resolve(true) }, hostAdmission: { ...prepared.context.hostAdmission,
    ...(process.platform === "win32" ? { readText: (path: string) => readProtectedText(path, { platform: "darwin" }) } : {}),
    inspectService: () => Promise.resolve(service), snapshot: () => Promise.resolve({ kind: "present" as const, snapshot }),
    clock: { now: () => clock.now(), schedule: clock.schedule.bind(clock), wait: (milliseconds: number, signal: AbortSignal) =>
      clock.wait(process.platform === "win32" ? restartFailure !== "" ? 60_000 : Math.max(milliseconds, 30_000) : milliseconds, signal) },
    reload: async () => { reloads++; if (["applied", "failed-effects", "indeterminate"].includes(outcome)) await reconcile(); return outcome; },
    command: async () => {
      restarts++;
      if (restartFailure === "command") return { code: 1, stdout: "" };
      const previous = service.pid;
      if (restartFailure !== "same-pid") service.pid++;
      service.processIds = restartFailure === "survivor" ? [previous, service.pid] : [service.pid];
      if (restartFailure === "stopped") { service.running = false; service.loaded = false; }
      if (restartFailure === "definitions") service.definitions = [{ ...definitions[0]!, text: "changed" }];
      if (restartFailure === "config") service.environment = { ...environment, XDG_CONFIG_HOME: join(root, "different") };
      if (restartFailure === "release") await writeFile(prepared.sidecarRuntimeEntry, "changed runtime\n");
      if (restartFailure !== "generation") await reconcile();
      return { code: 0, stdout: "" };
    },
  } };
  return { root, paths, raw, original, record, service, context, credentials, config, reconcile, prepared, snapshot: () => snapshot,
    saved: async () => JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord,
    setSnapshot(value: RegistrySnapshot) { snapshot = value; }, setOutcome(value: ReloadReportOutcome) { outcome = value; },
    failRestart(value: string) { restartFailure = value; }, restarts: () => restarts, reloads: () => reloads,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function sandbox(body: (state: Fixture) => Promise<void>) {
  const state = await fixture();
  try { await body(state); } finally { await rm(state.root, { recursive: true, force: true }); }
}
const revoke = (state: Fixture, restartSidecar = false) => revokeMachine("member", state.context, { restartSidecar });

void test("foreground host revoke reports elapsed time and preserves committed teardown", async () => sandbox(async state => {
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const lines: string[] = [];
  const code = await runRevokeCommand(["member"], { ...state.context, progress: { isTerminal: true, write: text => progress.push(text) },
    print: line => lines.push(line), hostAdmission: { ...state.context.hostAdmission, clock,
      inspectService: () => { clock.step(2_100); return Promise.resolve(state.service); },
    } });
  assert.equal(code, 0, lines.join("\n"));
  assert.match(progress.join(""), /revoking machine \(2s\)/u);
  assert.equal(clock.pendingTimers(), 0);
  assert.ok(lines.includes("Registry revoked: member"));
  assert.ok(lines.includes("Live teardown confirmed"));
}));

/** Stops answering while the restart command runs, so the revoke sees it go and come back. */
function recording(state: Fixture, recorded: number[][], returned: () => void = () => {}) {
  let down = false, stopped = false;
  const seenDown = Promise.withResolvers<void>(), seenBack = Promise.withResolvers<void>();
  const restart = state.context.hostAdmission.command;
  return { ...state.context,
    revocation: { health: () => { if (down) seenDown.resolve(); else if (stopped) seenBack.resolve(); return Promise.resolve(!down); },
      recordOutage: (startedAtMs: number, durationMs: number) => { recorded.push([startedAtMs, durationMs]); return Promise.resolve(); } },
    hostAdmission: { ...state.context.hostAdmission, command: async () => {
      down = stopped = true;
      await seenDown.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      down = false;
      await seenBack.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      returned();
      return restart();
    } } };
}

void test("a revoke that restarts the running sidecar records one host outage", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => sandbox(async (state) => {
  let now = 2_000;
  context.mock.method(Date, "now", () => now);
  const recorded: number[][] = [];
  // The first answer ends it; the revoke's own later check must not move the end.
  assert.equal((await revokeMachine("member", recording(state, recorded, () => { now = 50_000; }))).complete, true);
  assert.deepEqual(recorded, [[2_000, 0]]);
}));

void test("a revoke whose restart command fails records no host outage", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => sandbox(async (state) => {
  const recorded: number[][] = [];
  state.failRestart("command");
  assert.equal((await revokeMachine("member", recording(state, recorded))).complete, false);
  assert.equal(state.restarts(), 1);
  assert.deepEqual(recorded, []);
}));

void test("every completion restarts and retains the current rows, credentials and real admission history", async () => sandbox(async (state) => {
  const secret = randomBytes(32).toString("base64url");
  const admission = await runAdmit({ nodeId: "new", secret, reviewResearchHost: "research" }, { ...state.context, hostAdmission: { ...state.context.hostAdmission,
    reload: () => { state.setSnapshot({ ...state.snapshot(), admitted: [...state.snapshot().admitted, { nodeId: "new", secretHash: machineSecretHash(secret), credentialGeneration: 2 }] }); return Promise.resolve("applied" as const); },
    hello: () => Promise.resolve({ kind: "admitted" as const, nodeId: "new" }), roster: () => Promise.resolve({ ready: true }),
  } });
  assert.equal(admission.status, "admitted");
  const record = await readFile(state.paths.recordPath); const credential = await readFile(state.paths.credentialPath);
  assert.equal((await state.saved()).admissions?.length, 1);
  const result = await revoke(state);
  assert.equal(result.complete, true); assert.equal(state.restarts(), 1);
  assert.equal(result.registry, "revoked"); assert.equal(result.teardown, "confirmed");
  assert.deepEqual((await state.config()).sidecar.fleet!.machines.map((row) => row.nodeId), ["host", "other", "new"]);
  assert.deepEqual(await readFile(state.paths.recordPath), record); assert.deepEqual(await readFile(state.paths.credentialPath), credential);
}));

for (const nodeId of ["host", "other", "unknown"]) void test(`pre-edit refusal for ${nodeId} prints no effects`, async () => sandbox(async (state) => {
  state.raw.modelRelay = { gatewayNodeId: "other", bindHost: "127.0.0.1", port: 9999 };
  await writeFile(state.paths.configPath, serializeConfig(state.raw, state.paths.configPath));
  const before = await readFile(state.paths.configPath);
  const { runRevokeCommand } = await import("../src/revoke-command.ts");
  const output: string[] = [];
  assert.equal(await runRevokeCommand([nodeId], { ...state.context, platform: nodeId === "host" ? "linux" : "darwin", print: (line) => output.push(line) }), 1);
  assert.equal(output.some((line) => line.startsWith("Live teardown") || line.startsWith("Balancer cleanup")), false);
  assert.match(output.join("\n"), nodeId === "host" ? /host cannot revoke itself/u : nodeId === "other" ? /gateway role/u : /Unknown/u);
  assert.deepEqual(await readFile(state.paths.configPath), before);
}));

void test("stopped or unqualified sidecar refuses before editing and names the start action", async () => sandbox(async (state) => {
  state.service.running = false; state.service.loaded = false;
  assert.match((await revoke(state)).reason!, /launchctl bootstrap/u);
  assert.equal(await readFile(state.paths.configPath, "utf8"), state.original);
  state.context.hostAdmission.inspectService = () => Promise.reject(new Error("inventory unavailable"));
  assert.equal((await revoke(state)).registry, "refused");
}));

void test("an unconfirmed sidecar release refuses before the config row or registry changes", async () => sandbox(async (state) => {
  // The definition names the release link and the record holds no started release, so the release is unknown.
  state.service.programArguments = [process.execPath, join(state.root, "tools", "releases", "current", "packages", "sidecar", "dist", "bin.js")];
  const result = await revoke(state);
  assert.equal(result.registry, "refused");
  assert.equal(result.reason, "Sidecar release unconfirmed");
  assert.equal(await readFile(state.paths.configPath, "utf8"), state.original);
  assert.equal(state.reloads(), 0); assert.equal(state.restarts(), 0);
}));

void test("a refused or unconfirmed config row removal stops before the registry reload", async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) await sandbox(async (state) => {
    const result = await revokeMachine("member", { ...state.context, writeOperations: refusePublication(state.paths.configPath, outcome) });
    assert.equal(result.registry, outcome === "confirmed-refused" ? "refused" : "unconfirmed");
    assert.equal(result.reason, `Config write failed: ${outcome}: move at ${state.paths.configPath}; restore config write access`);
    if (outcome === "confirmed-refused") assert.equal(await readFile(state.paths.configPath, "utf8"), state.original);
    assert.equal(state.reloads(), 0); assert.equal(state.restarts(), 0);
  });
});

void test("an unreadable sidecar release refuses before the config row or registry changes", async () => sandbox(async (state) => {
  state.service.programArguments = [process.execPath, join(state.root, "missing-release", "packages", "sidecar", "dist", "bin.js")];
  const result = await revoke(state);
  assert.equal(result.registry, "refused");
  assert.equal(result.reason, "Sidecar release unreadable");
  assert.equal(await readFile(state.paths.configPath, "utf8"), state.original);
  assert.equal(state.reloads(), 0); assert.equal(state.restarts(), 0);
}));

for (const shape of ["direct launchd job", "log-runner launchd job", "log-runner launchd job beside an unrelated sidecar"] as const) void test(`revocation inspects a ${shape}`, async () => sandbox(async (state) => {
  const runner = (pid: number) => pid + 100_000;
  const sidecarArguments = ["/opt/cairn/node/bin/node", "/opt/cairn/release/packages/sidecar/dist/bin.js"];
  const programArguments = shape === "direct launchd job" ? sidecarArguments : serviceLogCommand(sidecarArguments[0]!, join(state.root, "sidecar.log"), sidecarArguments);
  const extra = shape === "log-runner launchd job beside an unrelated sidecar" ? [7777] : [];
  const host = launchdSidecarHost({ label: state.service.target.label, programArguments, environment: state.service.environment }, () => shape === "direct launchd job"
    ? { job: state.service.pid, inventory: [...state.service.processIds, ...extra], children: [] }
    : { job: runner(state.service.pid), inventory: [runner(state.service.pid), ...state.service.processIds, ...extra], children: [state.service.pid] });
  const inspectService = async (saved: { target: ServiceTarget; definitions: readonly ServiceDefinition[] }, configPath: string) => {
    const owned = await inspectOwnedSidecar(runningLaunchdManager(state.service.target, state.service.definitions), saved, configPath, host);
    return { ...state.service, pid: owned.pid!, processIds: owned.processIds! };
  };
  const result = await revokeMachine("member", { ...state.context, hostAdmission: { ...state.context.hostAdmission, inspectService } }, { restartSidecar: false });
  if (extra.length > 0) {
    assert.partialDeepStrictEqual(result, { registry: "refused", reason: "Owned sidecar inventory unconfirmed" });
    assert.equal(await readFile(state.paths.configPath, "utf8"), state.original);
  } else assert.partialDeepStrictEqual(result, { registry: "revoked", teardown: "confirmed", complete: true });
}));

void test("a rowless rerun reports registry evidence with an unconfirmed release, and its restart still refuses first", async () => sandbox(async (state) => {
  assert.equal((await revoke(state)).registry, "revoked");
  const reloads = state.reloads(), restarts = state.restarts();
  state.service.programArguments = [process.execPath, join(state.root, "tools", "releases", "current", "packages", "sidecar", "dist", "bin.js")];
  const observed = await revoke(state);
  assert.equal(observed.registry, "already-revoked"); assert.equal(observed.teardown, "unconfirmed");
  assert.match(observed.reason!, /cairn revoke member --restart-sidecar/u);
  const restart = await revoke(state, true);
  assert.equal(restart.registry, "refused"); assert.equal(restart.reason, "Sidecar release unconfirmed");
  assert.equal(state.reloads(), reloads); assert.equal(state.restarts(), restarts);
}));

for (const failure of ["command", "same-pid", "survivor", "stopped", "generation"]) void test(`restart proof rejects ${failure} and its advised action progresses`, async () => sandbox(async (state) => {
  state.failRestart(failure);
  const result = await revoke(state);
  assert.equal(result.complete, false); assert.equal(result.registry, "revoked"); assert.equal(result.teardown, "unconfirmed");
  assert.match(result.reason!, failure === "stopped" ? /launchctl bootstrap/u : /launchctl kickstart/u);
  state.failRestart(""); state.service.running = true; state.service.loaded = true;
  await state.context.hostAdmission.command();
  assert.equal((await revoke(state, true)).complete, true);
}));

void test("revoke confirms restart on the missing-operator 503 and rejects an ordinary 503", async (testContext) => sandbox(async (state) => {
  let responseBody = "Unavailable";
  const server = createServer((_request, response) => response.writeHead(503).end(responseBody));
  server.listen(0, "127.0.0.1");
  testContext.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  state.raw.sidecar.port = address.port;
  await writeFile(state.paths.configPath, serializeConfig(state.raw, state.paths.configPath));
  const clock = state.context.hostAdmission.clock;
  const context = { ...state.context, revocation: {}, hostAdmission: { ...state.context.hostAdmission,
    clock: { ...clock, wait: (_milliseconds: number, signal: AbortSignal) => clock.wait(60_000, signal) } } };
  const result = await revokeMachine("member", context);
  assert.partialDeepStrictEqual(result, { complete: false, registry: "revoked", teardown: "unconfirmed" });
  assert.match(result.reason!, /launchctl kickstart/u);
  responseBody = JSON.stringify({ status: "error", accessVerification: "on", error: "Missing sidecar.access.operatorEmail" });
  assert.equal((await revokeMachine("member", context, { restartSidecar: true })).complete, true);
}));

void test("failed restart reports bounded safe command output and preserves committed revocation", async (context) => {
  for (const output of [
    { stderr: "Access is denied", stdout: "Task restart refused" },
    { stderr: "q".repeat(8192), stdout: "q".repeat(8192) },
    { stderr: ["", "Users", "operator", "Library", "LaunchAgents", "cairn.sidecar.plist"].join("/"), stdout: "" },
    { stdout: "" },
    { stderr: "", stdout: "" },
    { stderr: "", stdout: "Task restart refused" },
    { stderr: `Access is denied; token=private-value Authorization: Bearer private-bearer ${"s".repeat(43)}\u001b[31m`, stdout: `Task restart refused ${"x ".repeat(1000)}` },
  ]) await sandbox(async (state) => {
    let largestRegexInput = 0;
    const originalExec = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec")!.value as RegExp["exec"];
    const observer = context.mock.method(RegExp.prototype, "exec", function (this: RegExp, input: string) {
      if (input.startsWith("q".repeat(32))) largestRegexInput = Math.max(largestRegexInput, input.length);
      return originalExec.call(this, input);
    });
    const commandContext = { ...state.context, hostAdmission: { ...state.context.hostAdmission,
      command: () => Promise.resolve({ code: 5, ...output }),
    } };
    const result = await cli(state, ["member"], commandContext);
    observer.mock.restore();
    if (output.stderr?.startsWith("q")) assert.ok(largestRegexInput > 0 && largestRegexInput <= 4096, `regex input size: ${largestRegexInput}`);
    assert.equal(result.code, 1);
    assert.match(result.text, /Registry revoked: member/u);
    assert.match(result.text, /Live teardown unconfirmed/u);
    assert.match(result.text, /Sidecar restart failed \(exit 5\)/u);
    assert.match(result.text, /launchctl kickstart/u);
    assert.match(result.text, /cairn revoke member --restart-sidecar/u);
    assert.equal(state.snapshot().admitted.some((entry) => entry.nodeId === "member"), false);
    assert.ok(state.snapshot().revokedHashes.includes(machineSecretHash(state.credentials.get("member")!)));
    if (output.stderr === "" && output.stdout === "") assert.match(result.text, /no command output/u);
    if (output.stderr === undefined) assert.match(result.text, /stderr not captured/u);
    if (output.stderr?.startsWith("/Users/")) assert.ok(result.text.includes(output.stderr));
    if (output.stderr?.startsWith("Access")) assert.match(result.text, /stderr: Access is denied/u);
    if (output.stdout.startsWith("Task")) assert.match(result.text, /stdout: Task restart refused/u);
    assert.doesNotMatch(result.text, /private-value|private-bearer|s{43}/u);
    assert.equal(result.text.includes("\u001b"), false);
    assert.ok(result.text.length < 1500);
  });
});

void test("rowless reruns require retained identity and an explicit verified restart", async () => sandbox(async (state) => {
  await revoke(state);
  const second = await revoke(state);
  assert.equal(second.registry, "already-revoked"); assert.equal(second.complete, false);
  assert.match(second.reason!, /cairn revoke member --restart-sidecar/u);
  assert.equal((await revoke(state, true)).complete, true);
  await rm(state.paths.credentialPath);
  const absent = await revoke(state, true);
  assert.equal(absent.registry, "refused"); assert.match(absent.reason!, /Unknown/u);
}));

for (const kind of ["missing", "malformed", "unreadable", "reset"]) void test(`${kind} store never authorizes a restart`, async () => sandbox(async (state) => {
  state.context.hostAdmission.snapshot = () => Promise.resolve(kind === "reset" ? { kind: "present", snapshot: { generation: 0, admitted: [], revokedHashes: [] } } : { kind }) as never;
  assert.equal((await revoke(state)).complete, false); assert.equal(state.restarts(), 0);
  assert.equal(await readFile(state.paths.configPath, "utf8"), state.original);
}));

void test("a real unresolved admission, including a nonblocking phase, refuses without publication", async () => sandbox(async (state) => {
  await runAdmit({ nodeId: "new", secret: randomBytes(32).toString("base64url"), reviewResearchHost: "research" }, { ...state.context, hostAdmission: { ...state.context.hostAdmission, reload: () => Promise.resolve("unavailable" as const) } });
  const record = await state.saved(); assert.ok(record.admissions?.length);
  record.admissions[0]!.blocking = false;
  await writeInstallRecord(state.paths.recordPath, record);
  const before = await readFile(state.paths.configPath);
  assert.match((await revoke(state)).reason!, /Admission pending/u);
  assert.deepEqual(await readFile(state.paths.configPath), before);
}));

async function configureGatewayCleanup(state: Fixture, duringWait?: () => Promise<void>) {
  state.raw.modelRelay = { gatewayNodeId: "other", bindHost: "127.0.0.1", port: 9999 };
  await writeFile(state.paths.configPath, serializeConfig(state.raw, state.paths.configPath));
  const statePath = resolveFleetStatePath(undefined, state.service.environment);
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
  const publish = async (incarnation: string) => {
    const identity = { pid: state.service.pid, incarnation };
    await publishGatewayCleanup(statePath, gatewayCleanupStatus({ ...identity, gatewayNodeId: "other", generation: state.snapshot().generation, admitted: ["host", "other"] }), identity);
  };
  await publish("old-sidecar");
  const restart = state.context.hostAdmission.command;
  state.context.hostAdmission.command = async () => {
    const result = await restart();
    await writeFile(gatewayCleanupPaths(statePath).instance, JSON.stringify({ pid: state.service.pid, incarnation: "current-sidecar" }));
    return result;
  };
  const wait = state.context.hostAdmission.clock.wait;
  state.context.hostAdmission.clock.wait = async (milliseconds, signal) => {
    await duringWait?.();
    await publish("current-sidecar");
    await wait(milliseconds, signal);
  };
}
void test("gateway cleanup completes only after a fresh sidecar pass confirms both balancers", async () => sandbox(async (state) => {
  await configureGatewayCleanup(state);
  const result = await cli(state);
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /Balancer cleanup confirmed/u);
  assert.equal(state.reloads(), 1); assert.equal(state.restarts(), 1);
  const rerun = await cli(state);
  assert.equal(rerun.code, 1); assert.match(rerun.text, /Balancer cleanup confirmed/u);
  assert.match(rerun.text, /Live teardown unconfirmed/u);
  assert.match(rerun.text, /To verify teardown, run cairn revoke member --restart-sidecar/u);
  assert.doesNotMatch(rerun.text, /run plain cairn revoke member|means done/u);
  const statePath = resolveFleetStatePath(undefined, state.service.environment);
  await rm(gatewayCleanupPaths(statePath).status);
  const pending = await cli(state);
  assert.equal(pending.code, 1);
  assert.match(pending.text, /Balancer cleanup unconfirmed/u);
  assert.match(pending.text, /For balancer cleanup, run plain cairn revoke member/u);
  assert.match(pending.text, /To verify teardown, run cairn revoke member --restart-sidecar/u);
  assert.doesNotMatch(pending.text, /means done/u);
  assert.equal(state.reloads(), 1); assert.equal(state.restarts(), 1);
  assert.equal((await cli(state, ["member", "--restart-sidecar"])).code, 0);
  assert.equal(state.reloads(), 2); assert.equal(state.restarts(), 2);
}));

void test("gateway removal during the wait leaves cleanup unconfirmed", async () => sandbox(async (state) => {
  await configureGatewayCleanup(state, async () => {
    const config = await state.config(); delete config.modelRelay;
    await writeFile(state.paths.configPath, serializeConfig(config, state.paths.configPath));
  });
  const result = await cli(state);
  assert.equal(result.code, 1); assert.match(result.text, /cairn revoke member --restart-sidecar/u);
  assert.match(result.text, /Gateway configuration removed; restore it first/u);
  assert.match(result.text, /Balancer cleanup unconfirmed/u);
  assert.doesNotMatch(result.text, /run plain cairn revoke member|means done/u);
  assert.match(result.text, /Registry revoked/u); assert.match(result.text, /Live teardown confirmed/u);
}));

void test("failed restart with a gateway advises only the restart retry", async () => sandbox(async (state) => {
  await configureGatewayCleanup(state);
  state.failRestart("command");
  const result = await cli(state);
  assert.equal(result.code, 1);
  assert.match(result.text, /Registry revoked/u);
  assert.match(result.text, /Live teardown unconfirmed/u);
  assert.match(result.text, /run cairn revoke member --restart-sidecar/u);
  assert.doesNotMatch(result.text, /run plain cairn revoke member|means done/u);
}));

for (const boundary of ["request", "commit", "receipt", "empty-removed"]) void test(`actual reload I/O recovers across ${boundary}`, async () => sandbox(async (state) => {
  let inputs: ReloadInputs | undefined; let injected = false;
  const storePath = join(state.root, "committed-store.json");
  let restartGeneration = 0;
  const restartCommand = state.context.hostAdmission.command;
  const operations = { ...nodeConfigWriteOperations,
    commitReplacing: async (temporary: string, target: string) => {
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
      if (inputs === undefined) return;
      const paths = resolveRegistryReloadPaths(state.service.environment, inputs.attemptId);
      if (!injected && (boundary === "request" && target === paths.requestPath || boundary === "commit" && target === storePath || boundary === "receipt" && target === paths.resultPath)) { injected = true; throw new Error("interrupted write"); }
    },
  };
  state.context.hostAdmission.reload = () => Promise.reject(new Error("unreachable"));
  const context = { ...state.context, writeOperations: operations, hostAdmission: { ...state.context.hostAdmission,
    reload: async (request: ReloadInputs) => { inputs = request; return applyRegistryReload(request); },
    command: async (program: string, args: readonly string[]) => {
      if (args[0] !== "kill") { const result = await restartCommand(); restartGeneration = state.snapshot().generation; return result; }
      assert.ok(inputs);
      const paths = resolveRegistryReloadPaths(state.service.environment, inputs.attemptId);
      const request = JSON.parse(await readFile(paths.requestPath, "utf8")) as Record<string, unknown>;
      await state.reconcile();
      await writeConfigFileAtomically(storePath, JSON.stringify(state.snapshot()), { replaceExisting: true }, operations);
      await writeConfigFileAtomically(paths.resultPath, JSON.stringify({ ...request, outcome: "applied", removed: [] }), { replaceExisting: true }, operations);
      return { code: 0, stdout: "" };
    },
  } };
  const result = await revokeMachine("member", context);
  assert.equal(result.complete, true, boundary); assert.equal(state.restarts(), 1);
  assert.ok(restartGeneration > 2);
  assert.equal(injected, boundary !== "empty-removed");
  assert.deepEqual(state.snapshot().revokedHashes, [machineSecretHash(state.credentials.get("member")!)]);
}));

async function cli(state: Fixture, args = ["member"], context: Parameters<typeof revokeMachine>[1] = state.context) {
  const lines: string[] = [];
  const code = await runRevokeCommand(args, { ...context, print: (line) => lines.push(line) });
  return { code, text: lines.join("\n") };
}
void test("CAI-3247: a member revoked, reinstalled with the same node id and admitted is revoked again by its new secret", async () => sandbox(async (state) => {
  const retainedHash = machineSecretHash(state.credentials.get("member")!);
  assert.equal((await revoke(state)).registry, "revoked");
  assert.ok(state.snapshot().revokedHashes.includes(retainedHash));
  assert.ok((await readFile(state.paths.credentialPath)).length > 0, "revoke retains the member credential file");
  const secret = randomBytes(32).toString("base64url"); const hash = machineSecretHash(secret);
  const admission = await runAdmit({ nodeId: "member", secret, reviewResearchHost: "research" }, { ...state.context, hostAdmission: { ...state.context.hostAdmission,
    reload: () => { state.setSnapshot({ ...state.snapshot(), generation: state.snapshot().generation + 1, admitted: [...state.snapshot().admitted, { nodeId: "member", secretHash: hash, credentialGeneration: 4 }] }); return Promise.resolve("applied" as const); },
    hello: () => Promise.resolve({ kind: "admitted" as const, nodeId: "member" }), roster: () => Promise.resolve({ ready: true }),
  } });
  assert.deepEqual(admission, { status: "admitted", nodeId: "member" });
  assert.equal((JSON.parse(await readFile(state.paths.credentialPath, "utf8")) as { secret: string }).secret === secret, true);
  const again = await revoke(state);
  assert.equal(again.registry, "revoked", again.reason);
  assert.ok(state.snapshot().revokedHashes.includes(retainedHash) && state.snapshot().revokedHashes.includes(hash));
  assert.equal(state.snapshot().admitted.some((entry) => entry.nodeId === "member"), false);
}));
