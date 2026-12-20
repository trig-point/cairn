#!/usr/bin/env node
import { createModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH, parseServerMessage } from "@cairn/contract";
import { BACKUP_GITHUB_SSH_HOST, loadConfig, readSidecarRuntimeDigest, resolveFleetStatePath, resolveRegistryReloadPaths, type CairnConfig } from "@cairn/contract/config";
import { HOST_INSTALL_BUILT_FILES, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, serviceName, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { decodeSocketText } from "@cairn/contract/fleet";
import { machineSecretHash, readRegistrySnapshot } from "@cairn/sidecar/registry-install";
import { runInstall } from "../src/install.ts";
import { runAdmit } from "../src/admit.ts";
import { parseAdmitArguments, type AdmitRequest } from "../src/admit-arguments.ts";
import { applyRegistryReload, type ReloadReportOutcome } from "../src/admission-reload-client.ts";
import { admissionClock, preflightAdmission, probeAdmission } from "../src/admission-probe.ts";
import { equalDefinitions, inspectOwnedSidecar, type AdmissionCommand, type OwnedSidecar } from "../src/admission-service.ts";
import { digest, readInstallRecord } from "../src/host-install-record.ts";
import type { HostInstallRequest, InstallContext } from "../src/install-types.ts";
import { assertNoListeners, runSmokeTool, SMOKE_HANG_CEILING_MILLISECONDS } from "./install-host-helpers.mts";

const [reportArgument, scratchArgument, ...timerLabels] = process.argv.slice(2);
if (reportArgument === undefined || scratchArgument === undefined || timerLabels.length === 0) throw new Error("usage: member-admit-restart.mts <report directory> <scratch parent> <verified timer labels...>");
if (process.platform !== "darwin" || process.version !== "v22.23.4") throw new Error("restart smoke requires macOS and pinned Node 22.23.4");
const hangCeiling = SMOKE_HANG_CEILING_MILLISECONDS;
const sourceRelease = fileURLToPath(new URL("../../../", import.meta.url));
const root = await realpath(await mkdtemp(join(resolve(scratchArgument), "c2056-r-")));
const release = join(root, "release");
const runId = randomUUID().slice(0, 8);
const prefix = `cairn-smoke-2056-host.${runId}.`;
const hostEnvironment: NodeJS.ProcessEnv = { HOME: join(root, "h"), XDG_CONFIG_HOME: join(root, "h", "c"), XDG_STATE_HOME: join(root, "h", "s"), PATH: process.env.PATH, PROCESS_LAUNCHED_BY_Q: "1" };
const paths = resolveHostInstallPaths(hostEnvironment, "restart-host");
const faultPaths = { add: join(root, "add-fault"), added: join(root, "add-fault-fired"), commit: join(root, "commit-fault"), committed: join(root, "commit-fault-fired") };
const modulePaths = { add: join(release, "packages", "sidecar", "dist", "connector-uplink", "registry-reload.js"), commit: join(release, "packages", "sidecar", "dist", "connector-uplink", "revocation-store.js") };
const originals = new Map<string, string>();
const specs = new Map<string, ServiceSpec>();
const report = resolve(reportArgument);
await mkdir(report, { recursive: true });
const logPath = join(report, "cai-2056-restart-smoke.txt");
let phase = "precheck";
let before: string | undefined;
const userId = process.getuid?.();
if (userId === undefined) throw new Error("current user identity unconfirmed");
const serviceTarget = `gui/${userId}/${prefix}sidecar`;
async function log(line: string): Promise<void> { await appendFile(logPath, `${line}\n`); process.stdout.write(`${line}\n`); }
async function begin(name: string): Promise<void> { phase = name; await log(`PHASE begin=${name}`); }
function contained(path: string): void { const local = relative(root, path); assert.ok(!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`)); }
function safeLabel(label: string): void { assert.ok(label.startsWith(prefix), "service label outside owned scratch prefix"); }
async function waitFor<Result>(probe: (signal: AbortSignal) => Promise<Result | undefined>): Promise<Result> {
  const abort = new AbortController();
  const cancel = admissionClock.schedule(() => abort.abort(), hangCeiling);
  try {
    while (!abort.signal.aborted) {
      const result = await probe(abort.signal);
      if (result !== undefined) return result;
      await admissionClock.wait(100, abort.signal);
    }
    throw new Error("named observable did not arrive before the hang ceiling");
  } finally { abort.abort(); cancel(); }
}
async function inventory(): Promise<string> {
  const result = await runSmokeTool("/bin/launchctl", ["list"]);
  assert.equal(result.exitCode, 0);
  return result.stdout.split("\n").filter((line) => /cairn|herdr/iu.test(line)).sort().join("\n");
}
function inventoryRows(text: string): Map<string, { loaded: true; pid: string }> {
  const rows = new Map<string, { loaded: true; pid: string }>();
  for (const line of text.split("\n").filter((value) => value.trim() !== "")) {
    const fields = line.trim().split(/\s+/u);
    assert.ok(fields.length === 3 && fields[2] !== undefined && fields[0] !== undefined && (fields[0] === "-" || /^\d+$/u.test(fields[0])));
    assert.ok(!rows.has(fields[2]), "duplicate launchctl label");
    rows.set(fields[2], { loaded: true, pid: fields[0] });
  }
  return rows;
}
function inventoriesAgree(original: string, current: string): boolean {
  const previous = inventoryRows(original);
  const latest = inventoryRows(current);
  if (previous.size !== latest.size) return false;
  for (const [label, state] of previous) {
    const next = latest.get(label);
    if (next === undefined || next.loaded !== state.loaded) return false;
    if (!timerLabels.includes(label) && next.pid !== state.pid) return false;
  }
  return true;
}
function verifyInventoryComparison(): void {
  assert.ok(timerLabels.length > 0 && new Set(timerLabels).size === timerLabels.length);
  assert.ok(!timerLabels.some((label) => label.endsWith(".cairn-machine-capture") || label.endsWith(".cairn-crew-relaunch")));
  const timer = timerLabels[0]!;
  const original = `-\t0\t${timer}\n1\t0\tsmoke-always-control`;
  assert.ok(inventoriesAgree(original, `2\t0\t${timer}\n1\t0\tsmoke-always-control`));
  assert.ok(!inventoriesAgree(original, `-\t0\t${timer}\n2\t0\tsmoke-always-control`));
  assert.ok(!inventoriesAgree(original, `-\t0\t${timer}`));
  assert.ok(!inventoriesAgree(original, `${original}\n-\t0\tsmoke-added-control`));
  assert.ok(!inventoriesAgree(`-\t0\t${timer}\n-\t0\tsmoke-one-shot-control`, `-\t0\t${timer}\n2\t0\tsmoke-one-shot-control`));
}
async function initialInventory(): Promise<string> {
  verifyInventoryComparison();
  return await waitFor(async () => {
    const current = await inventory();
    const rows = inventoryRows(current);
    assert.ok(timerLabels.every((label) => rows.has(label)), "verified timer label absent from inventory");
    return timerLabels.every((label) => rows.get(label)!.pid === "-") ? current : undefined;
  });
}
async function cloneRelease(): Promise<void> {
  await begin("copy complete compiled release");
  const copy = async (path: string) => {
    const destination = join(release, path);
    contained(destination);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await cp(join(sourceRelease, path), destination, { recursive: true, dereference: false, verbatimSymlinks: true });
  };
  for (const path of [".nvmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "node_modules", "apps/web/dist"]) await copy(path);
  for (const entry of await readdir(join(sourceRelease, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    await copy(`packages/${entry.name}/package.json`);
    for (const name of ["dist", "node_modules"]) {
      try { await lstat(join(sourceRelease, "packages", entry.name, name)); }
      catch (error: unknown) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      await copy(`packages/${entry.name}/${name}`);
    }
  }
  for (const path of HOST_INSTALL_BUILT_FILES) assert.ok((await stat(join(release, path))).isFile());
  assert.equal(readSidecarRuntimeDigest(release), readSidecarRuntimeDigest(sourceRelease));
  await log("cloned release: built prerequisites present=true actual dependency closure qualified=true digest matches source=true relative workspace links preserved=true");
}
function replaceOnce(source: string, expected: string, replacement: string): string {
  const location = source.indexOf(expected);
  assert.ok(location >= 0 && source.indexOf(expected, location + expected.length) === -1, "copied runtime fixture anchor unqualified");
  return `${source.slice(0, location)}${replacement}${source.slice(location + expected.length)}`;
}
async function installFaultFixtures(): Promise<void> {
  await begin("copied runtime fault fixtures");
  for (const path of Object.values(modulePaths)) { contained(path); originals.set(path, await readFile(path, "utf8")); }
  const imports = 'import { existsSync as scratchExists, unlinkSync as scratchUnlink, writeFileSync as scratchWrite } from "node:fs";\n';
  const addition = `if (nodeId === "effect-member" && scratchExists(${JSON.stringify(faultPaths.add)})) { scratchUnlink(${JSON.stringify(faultPaths.add)}); scratchWrite(${JSON.stringify(faultPaths.added)}, "fired", { mode: 0o600 }); throw new Error("scratch add effect fault"); }\n                this.options.effects.addMachine(nodeId);`;
  const add = replaceOnce(originals.get(modulePaths.add)!, "this.options.effects.addMachine(nodeId);", addition);
  await writeFile(modulePaths.add, imports + add);
  let commit = replaceOnce(originals.get(modulePaths.commit)!, "await this.filesystem.syncDirectory(this.directoryPath);", `if (scratchExists(${JSON.stringify(faultPaths.commit)})) throw new Error("scratch commit confirmation fault");\n            await this.filesystem.syncDirectory(this.directoryPath);`);
  commit = replaceOnce(commit, "if (await this.documentOnDiskMatches(snapshot)) {", `if (scratchExists(${JSON.stringify(faultPaths.commit)})) { scratchUnlink(${JSON.stringify(faultPaths.commit)}); scratchWrite(${JSON.stringify(faultPaths.committed)}, "fired", { mode: 0o600 }); throw new RevocationStateIndeterminateError("scratch commit confirmation unavailable"); }\n            if (await this.documentOnDiskMatches(snapshot)) {`);
  await writeFile(modulePaths.commit, imports + commit);
  assert.notEqual(readSidecarRuntimeDigest(release), readSidecarRuntimeDigest(sourceRelease));
  await log("fault fixtures: copied addMachine and durable commit paths only; scratch sentinels contained=true digest covers actual fixture bytes=true");
}
const actualManager = createLaunchdServiceManager({ agentsDirectory: join(hostEnvironment.HOME!, "Library", "LaunchAgents") });
function checkSpec(spec: ServiceSpec): void {
  safeLabel(serviceName(spec.target));
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) contained(spec.environment[name]!);
  assert.ok(!Object.keys(spec.environment).some((name) => name.startsWith("AIDB_")));
  specs.set(serviceName(spec.target), spec);
}
const manager: ServiceManager = {
  render: (spec) => { checkSpec(spec); return actualManager.render(spec); },
  inspect: (target) => { safeLabel(serviceName(target)); return actualManager.inspect(target); },
  register: (spec) => { checkSpec(spec); return actualManager.register(spec); },
  replace: (spec, beforeStop) => { checkSpec(spec); return actualManager.replace(spec, beforeStop); },
  remove: (target) => { safeLabel(serviceName(target)); return actualManager.remove(target); },
  start: (target, expected) => { safeLabel(serviceName(target)); return actualManager.start(target, expected); },
};
const captured: string[] = [];
const context: InstallContext = { docker: createModelGatewayDockerAdapter(process.platform), environment: hostEnvironment, platform: "darwin", repositoryRoot: release, runningNodeVersion: process.version, stdoutIsTerminal: true, print: (line) => captured.push(line), host: { manager, servicePrefix: prefix }, hostAdmission: { manager } };
const domain = "example.test";
const hostRequest: HostInstallRequest = { role: "host", nodeId: "restart-host", overwrite: false, session: `r${runId}`, browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/restart-smoke.git`, reviewResearchHost: "smoke-research" };
async function sidecar(): Promise<OwnedSidecar> {
  const record = await readInstallRecord(paths.recordPath, []);
  const saved = record.services[`${prefix}sidecar`];
  assert.ok(saved !== undefined && saved.recorded !== null);
  return await inspectOwnedSidecar(manager, { target: saved.target, definitions: saved.recorded }, paths.configPath);
}
function uplinkURL(config: CairnConfig): string {
  const uplink = config.sidecar.fleet?.uplink ?? config.connector?.uplink;
  assert.ok(uplink !== undefined);
  return `ws://${uplink.bindHost.includes(":") ? `[${uplink.bindHost}]` : uplink.bindHost}:${uplink.port}/connector`;
}
async function waitReady(previousPid?: number): Promise<OwnedSidecar> {
  const state = await waitFor(async (signal) => {
    const current = await sidecar();
    if (!current.loaded || !current.running || current.pid === undefined || previousPid !== undefined && current.pid === previousPid) return undefined;
    if (!(await preflightAdmission({ url: uplinkURL(await loadConfig({ configPath: paths.configPath })), signal, ceilingMilliseconds: 5_000 }))) return undefined;
    return current;
  });
  assert.equal(state.programArguments[1], join(release, "packages", "sidecar", "dist", "bin.js"));
  return state;
}
async function hostInstall(name: string): Promise<OwnedSidecar> {
  await begin(name);
  const result = await runInstall(hostRequest, context);
  await log(`host install: status=${result.status}`);
  assert.equal(result.status, "written");
  return await waitReady();
}
async function reload(name: string, command?: AdmissionCommand, controlled = false, stale = false): Promise<ReloadReportOutcome> {
  await begin(name);
  const state = await sidecar();
  const attemptId = randomUUID();
  const configDigest = digest(await readFile(paths.configPath, "utf8"));
  const location = resolveRegistryReloadPaths(state.environment, attemptId);
  contained(location.requestPath); contained(location.resultPath);
  if (stale) {
    await mkdir(location.directory, { recursive: true, mode: 0o700 });
    await writeFile(location.resultPath, `${JSON.stringify({ version: 1, attemptId: randomUUID(), configDigest, pid: state.pid! + 1, releaseDigest: readSidecarRuntimeDigest(release), outcome: "applied" })}\n`, { mode: 0o600 });
  }
  const abort = new AbortController();
  let waitObserved = false;
  const clock = controlled ? { ...admissionClock, wait: () => { waitObserved = true; abort.abort(); return Promise.resolve(); } } : admissionClock;
  const outcome = await applyRegistryReload({ service: state, attemptId, configDigest, repositoryRoot: release, inspect: sidecar, signal: abort.signal, clock, ...(command === undefined ? {} : { command }) });
  await log(`reload reporting: outcome=${outcome}${controlled ? ` receipt-check-observed=${waitObserved}` : ""}`);
  if (controlled) assert.ok(waitObserved);
  return outcome;
}
async function noOpReceiptControls(): Promise<void> {
  const state = await sidecar();
  const config = await loadConfig({ configPath: paths.configPath });
  const storePath = resolveFleetStatePath(config.sidecar.fleet?.statePath, state.environment);
  contained(storePath);
  const document = await readFile(storePath);
  const noop: AdmissionCommand = async (program, args) => {
    assert.equal(program, "launchctl");
    assert.deepEqual(args, ["kill", "SIGHUP", serviceTarget]);
    const result = await runSmokeTool("/usr/bin/true", []);
    assert.equal(result.exitCode, 0);
    return { code: result.exitCode, stdout: result.stdout };
  };
  assert.equal(await reload("actual inert signal control", noop, true), "unconfirmed");
  assert.deepEqual(await readFile(storePath), document);
  assert.equal(await reload("stale receipt with inert signal", noop, true, true), "unconfirmed");
  assert.deepEqual(await readFile(storePath), document);
  assert.equal((await sidecar()).pid, state.pid);
  await log("inert/stale controls: real no-op command exit=0 fresh applied outcome refused=true stale attempt and PID receipt rejected=true durable bytes unchanged=true owned PID unchanged=true");
}
async function rosterContains(nodeId: string): Promise<boolean> {
  const config = await loadConfig({ configPath: paths.configPath });
  const token = Buffer.from(config.sidecar.authToken.reveal(), "utf8").toString("base64url");
  const controller = new AbortController();
  const cancel = admissionClock.schedule(() => controller.abort(), hangCeiling);
  const helloId = randomUUID();
  const barrierId = randomUUID();
  const rows = new Set<string>();
  try {
    return await new Promise<boolean>((settle, reject) => {
      const socket = new WebSocket(`ws://${config.sidecar.bindHost}:${config.sidecar.port}${SIDECAR_WEBSOCKET_PATH}`, [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${token}`], { origin: config.sidecar.allowedOrigins[0] });
      let finished = false;
      function finish(found?: boolean): void {
        if (finished) return;
        finished = true;
        controller.signal.removeEventListener("abort", failed);
        socket.removeAllListeners(); socket.on("error", () => undefined); socket.terminate();
        if (found === undefined) reject(new Error("roster barrier unavailable")); else settle(found);
      }
      function failed(): void { finish(); }
      controller.signal.addEventListener("abort", failed, { once: true });
      socket.on("error", failed); socket.on("close", failed); socket.on("unexpected-response", failed);
      socket.on("open", () => socket.send(JSON.stringify({ type: "hello", requestId: helloId, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] })));
      socket.on("message", (data) => {
        try {
          const message = parseServerMessage(JSON.parse(decodeSocketText(data)));
          if (message.type === "hello.ack" && message.requestId === helloId) {
            socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: randomUUID() }));
            socket.send(JSON.stringify({ type: "corpus.publication", requestId: barrierId, canonicalNodeId: config.daemon.nodeId }));
          } else if (message.type === "agent.feed.status" && typeof message.nodeId === "string") rows.add(message.nodeId);
          else if ("requestId" in message && message.requestId === barrierId && (message.type === "corpus.publication.state" || message.type === "error")) finish(rows.has(config.daemon.nodeId) ? rows.has(nodeId) : undefined);
          else if (message.type === "error") failed();
        } catch { failed(); }
      });
    });
  } finally { controller.abort(); cancel(); }
}
async function hello(request: AdmitRequest): Promise<string> {
  const config = await loadConfig({ configPath: paths.configPath });
  assert.ok(config.connector !== undefined);
  const result = await probeAdmission({ url: uplinkURL(config), nodeId: request.nodeId, secret: request.secret, forkCommit: config.connector.daemon.forkCommit, daemonProtocolVersion: config.connector.daemon.protocolVersion });
  return result.kind;
}
async function attempt(nodeId: string, faultPath: string, witnessPath: string, expected: "failed-effects" | "indeterminate") {
  await begin(`actual ordinary pending ${nodeId}`);
  await writeFile(faultPath, "armed", { mode: 0o600 });
  const request = parseAdmitArguments(["--review-research-host", "smoke-research", "--", nodeId, randomBytes(32).toString("base64url")]);
  const outcome = await runAdmit(request, context);
  await log(`D1 attempt: status=${outcome.status} expected-reload=${expected} typed-reason-matches=${outcome.status === "refused" && outcome.reason.includes(`reload ${expected}`)}`);
  assert.equal(outcome.status, "refused");
  assert.ok(outcome.status === "refused" && outcome.reason.includes(`reload ${expected}`));
  assert.equal(await readFile(witnessPath, "utf8"), "fired");
  const original = (await readInstallRecord(paths.recordPath, [])).admissions?.find((entry) => entry.nodeId === nodeId);
  assert.ok(original !== undefined && original.nodeId === nodeId);
  assert.equal(original.phase, "published");
  assert.equal(original.blocking, false);
  assert.equal(original.refusal, undefined);
  assert.equal(original.resolution, undefined);
  assert.ok(original.secretHash === machineSecretHash(request.secret));
  const snapshot = await readRegistrySnapshot(original.baseline.path);
  assert.equal(snapshot.kind, "present");
  if (snapshot.kind !== "present") throw new Error("committed snapshot unavailable");
  assert.ok(snapshot.snapshot.admitted.some((entry) => entry.nodeId === nodeId && entry.secretHash === machineSecretHash(request.secret)));
  assert.equal(await readFile(original.configPath, "utf8"), await readFile(original.candidatePath, "utf8"));
  assert.ok((await stat(original.credentialPath)).isFile());
  const configBytes = await readFile(original.configPath);
  const credentialBytes = await readFile(original.credentialPath);
  await log(`D1 ordinary pending: phase=published blocking=false fault-crossed=true intended committed admission=true binding candidate credential retained=true`);
  return { request, original, configBytes, credentialBytes };
}
async function restartOwned(name: string): Promise<OwnedSidecar> {
  await begin(name);
  const previous = await sidecar();
  assert.ok(previous.loaded && previous.running && previous.pid !== undefined && previous.target.kind === "launchd");
  safeLabel(previous.target.label);
  const result = await runSmokeTool("/bin/launchctl", ["kickstart", "-k", serviceTarget]);
  await log(`owned deliberate kickstart: exit=${result.exitCode}`);
  assert.equal(result.exitCode, 0);
  const next = await waitReady(previous.pid);
  assert.notEqual(next.pid, previous.pid);
  await log("owned restart: actual qualified changed PID=true cloned entrypoint path retained=true secret-free preflight ready=true");
  return next;
}
async function completePending(candidate: Awaited<ReturnType<typeof attempt>>): Promise<void> {
  const result = await runAdmit(candidate.request, context);
  await log(`D1 completion: status=${result.status}`);
  assert.equal(result.status, "admitted");
  assert.equal(await hello(candidate.request), "admitted");
  assert.equal(await rosterContains(candidate.request.nodeId), true);
  const completed = (await readInstallRecord(paths.recordPath, [])).admissions!.find((entry) => entry.attemptId === candidate.original.attemptId)!;
  assert.equal(completed.phase, "applied");
  assert.equal(completed.blocking, false);
  assert.deepEqual(completed.refusal, candidate.original.refusal);
  assert.equal(completed.resolution, undefined);
  assert.ok(completed.secretHash === candidate.original.secretHash && completed.candidateDigest === candidate.original.candidateDigest);
  assert.deepEqual(await readFile(completed.configPath), candidate.configBytes);
  assert.deepEqual(await readFile(completed.credentialPath), candidate.credentialBytes);
  await log("D1: same-line fresh locked hello/roster completion=admitted phase=applied blocking=false binding config credential retained=true");
}
try {
  before = await initialInventory();
  await log(`CAI-2056 supplementary smoke ${new Date().toISOString()} scratch=${root}\nLAUNCHCTL BEFORE\n${before}`);
  await log("baseline: verified timer jobs currently have no PID; no timer job was touched");
  await log("inventory controls: timer PID changes allowed=true non-timer PID changes refused=true label additions/disappearances refused=true one-shot PID changes refused=true");
  const listeners = await runSmokeTool("/usr/sbin/lsof", ["-nP", "-iTCP:8420", "-iTCP:8422", "-sTCP:LISTEN"]);
  await log(`LSOF BEFORE exit=${listeners.exitCode}\n${listeners.stdout}${listeners.stderr}`);
  assertNoListeners(listeners);
  assert.ok(!before.includes("cairn-smoke-2056-host.") && !before.includes("cairn-smoke-2056-member."));
  await cloneRelease();
  await installFaultFixtures();
  const installed = await hostInstall("initial copied release host install");
  await begin("same-path actual release replacement");
  const oldDigest = readSidecarRuntimeDigest(release);
  const entryPath = join(release, "packages", "sidecar", "dist", "bin.js");
  contained(entryPath);
  await appendFile(entryPath, '\nvoid "cai2056-replacement";\n');
  assert.notEqual(readSidecarRuntimeDigest(release), oldDigest);
  assert.equal((await sidecar()).pid, installed.pid);
  const replaced = await hostInstall("qualified host install changed release restart");
  assert.notEqual(replaced.pid, installed.pid);
  const currentRecord = await readInstallRecord(paths.recordPath, []);
  const planeConfig = JSON.parse(await readFile(paths.configPath, "utf8")) as Record<string, unknown>;
  delete planeConfig.notifications;
  assert.equal(currentRecord.services[`${prefix}sidecar`]!.appliedDigest, digest(JSON.stringify({ config: digest(JSON.stringify(planeConfig)), release: readSidecarRuntimeDigest(release) })));
  await log("R8: same-path actual release bytes changed=true old PID retained before install=true host install qualified changed owned PID=true applied record matches actual closure=true");
  await noOpReceiptControls();

  const effects = await attempt("effect-member", faultPaths.add, faultPaths.added, "failed-effects");
  assert.equal(await hello(effects.request), "admitted");
  assert.equal(await rosterContains(effects.request.nodeId), false);
  assert.equal(await reload("repeated SIGHUP after committed add-effect failure"), "applied");
  assert.equal(await hello(effects.request), "admitted");
  assert.equal(await rosterContains(effects.request.nodeId), false);
  await log("D1 failed effects: actual committed admission and hello exist=true roster absent after positive browser barrier=true repeated SIGHUP cannot reconstruct=true");
  await writeFile(modulePaths.add, originals.get(modulePaths.add)!);
  await restartOwned("restore add-effect fixture and deliberately restart owned sidecar");
  await completePending(effects);
  await hostInstall("host install qualifies restored add-effect release bytes");

  const sealed = await attempt("sealed-member", faultPaths.commit, faultPaths.committed, "indeterminate");
  assert.equal(await hello(sealed.request), "unavailable");
  assert.equal(await reload("repeated SIGHUP after indeterminate commit"), "applied");
  assert.equal(await hello(sealed.request), "unavailable");
  await log("D1 indeterminate: actual post-rename commit ambiguity=true gate unavailable=true repeated SIGHUP does not unseal=true");
  await writeFile(modulePaths.commit, originals.get(modulePaths.commit)!);
  await restartOwned("restore commit fixture and deliberately restart sealed owned sidecar");
  await completePending(sealed);
  const healthy = await hostInstall("host install qualifies restored commit release bytes");
  const rerun = await hostInstall("healthy host install rerun");
  assert.equal(rerun.pid, healthy.pid);
  await log("healthy host rerun: actual qualified owned PID retained=true");
  await log("SUPPLEMENTARY CORE PASSED; public tunnel, real second Mac, GitHub and remote MCP remain UNPROBED");
} catch {
  process.exitCode = 1;
  await log(`SUPPLEMENTARY FAILED phase=${phase}; no raw exceptions, credentials, binding hashes or passphrases copied`);
} finally {
  try {
    await begin("owned cleanup");
    for (const spec of [...specs.values()].reverse()) {
      const state = await manager.inspect(spec.target);
      if (state.status === "absent") continue;
      const rendering = await manager.render(spec);
      assert.ok(state.status === "present" && rendering.status === "rendered" && equalDefinitions(rendering.definitions, state.definitions));
      assert.equal((await manager.remove(spec.target)).outcome, "removed");
      await log(`cleanup removed owned label=${serviceName(spec.target)}`);
    }
    for (const [path, bytes] of originals) await writeFile(path, bytes);
    const after = before === undefined ? await inventory() : await waitFor(async () => { const current = await inventory(); return inventoriesAgree(before!, current) ? current : undefined; });
    await log(`LAUNCHCTL AFTER\n${after}`);
    const listeners = await waitFor(async () => {
      const result = await runSmokeTool("/usr/sbin/lsof", ["-nP", "-iTCP:8420", "-iTCP:8422", "-sTCP:LISTEN"]);
      return result.exitCode === 1 && result.stdout.trim() === "" && result.stderr.trim() === "" ? result : undefined;
    });
    await log(`LSOF AFTER exit=${listeners.exitCode}\n${listeners.stdout}${listeners.stderr}`);
    assertNoListeners(listeners);
    assert.ok(before !== undefined && inventoriesAgree(before, after), "label, loaded-state or non-timer PID equality unconfirmed");
    await log("cleanup: every owned scratch job/plist removed=true label/loaded-state equality=true non-timer PID equality=true timer PIDs informational=true operator timer jobs untouched=true");
  } catch {
    process.exitCode = 1;
    await log("CLEANUP FAILED: owned job cleanup or exact full inventory equality unconfirmed; no raw diagnostics copied");
  }
}
