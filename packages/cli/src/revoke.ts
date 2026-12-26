import { withPowerShellScript } from "@cairn/host-service";
import { stripVTControlCharacters } from "node:util";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { liveSidecarRelease } from "./admission-application.ts";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { isMissingOperatorEmailHealth, SIDECAR_HEALTHZ_PATH } from "@cairn/contract";
import { CONNECTOR_SUPERVISOR_EXECUTABLES, parseExistingConfig, resolveConfigFilePath, resolveFleetStatePath, readSidecarRuntimeDigest, type CairnConfig } from "@cairn/contract/config";
import { parseMachineCredential } from "@cairn/contract/fleet";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, createWindowsTaskServiceManager, removeMachineConfigRow, type ServiceManager } from "@cairn/host-service";
import { machineSecretHash, validateMachineRegistry, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { readAdmissionSnapshot, readProtectedText } from "./admission-files.ts";
import { protectInstallLock } from "./admission-front-door.ts";
import { equalDefinitions, inspectOwnedSidecar, ownedSidecarCommands, runAdmissionCommand, type OwnedSidecar } from "./admission-service.ts";
import { admissionClock } from "./admission-probe.ts";
import { applyRegistryReload } from "./admission-reload-client.ts";
import { digest, readInstallRecord, type InstallRecord } from "./host-install-record.ts";
import { sidecarServiceSpec } from "./host-install-services.ts";
import { describeLockRefusal, tryTakeRunLock } from "./backup/run-lock.ts";
import { validInstallerNodeId } from "./admit-arguments.ts";
import { createWindowsConfigWriteOperations } from "./windows-private-publication.ts";
import type { AdmitContext } from "./install-shared-types.ts";
import type { emitHostOutage } from "./command-telemetry.ts";
import { hostOutage } from "./host-outage.ts";
import { waitForRevokeCleanup } from "./revoke-cleanup.ts";

export type RevokeOutcome = {
  nodeId: string; registry: "revoked" | "already-revoked" | "unconfirmed" | "refused";
  teardown: "confirmed" | "unconfirmed"; cleanup: "not-configured" | "unconfirmed" | "confirmed";
  complete: boolean; generation?: number; reason?: string;
};
type RevokeContext = AdmitContext & { revocation?: { health?: (config: CairnConfig, signal: AbortSignal) => Promise<boolean>; recordOutage?: typeof emitHostOutage } };
type Host = { config: CairnConfig; text: string; record: InstallRecord; paths: ReturnType<typeof resolveHostInstallPaths>; service: OwnedSidecar; inspect: () => Promise<OwnedSidecar>;
  release: { root: string; digest: string } | { problem: string } };
type Selection = { state: Host; hash: string; baseline: number; rowless: boolean };
type VerifiedRestart = { pid: number; generation: number };
type Observe = (reason?: string, teardown?: boolean, cleanupConfirmed?: boolean, plainRetry?: boolean) => Promise<RevokeOutcome>;
class RevokeRefusal extends Error {}

export async function revokeMachine(nodeId: string, supplied: RevokeContext, options: { restartSidecar?: boolean } = {}): Promise<RevokeOutcome> {
  let cleanup: RevokeOutcome["cleanup"] = "unconfirmed";
  let selected: Selection | undefined;
  let observable = false;
  const refused = (reason: string): RevokeOutcome => ({ nodeId, registry: "refused", teardown: "unconfirmed", cleanup, complete: false, reason });
  const context = supplied.writeOperations === undefined && supplied.platform === "win32" ? { ...supplied, writeOperations: createWindowsConfigWriteOperations() } : supplied;
  try {
    if (!validInstallerNodeId(nodeId)) return refused("Invalid machine name");
    const initial = await readConfig(nodeId, context);
    cleanup = initial.config.modelRelay === undefined ? "not-configured" : "unconfirmed";
    qualifyEnvironment(nodeId, context, initial.config);
    const lock = await tryTakeRunLock(initial.paths.lockPath, "cairn revoke");
    if (lock.kind !== "held") return refused(describeLockRefusal(lock));
    try {
      await protectInstallLock(initial.paths.lockPath);
      const state = await readHost(nodeId, context);
      cleanup = state.config.modelRelay === undefined ? "not-configured" : "unconfirmed";
      const before = await snapshotFor(context, state);
      const rowless = !state.config.sidecar.fleet!.machines.some((row) => row.nodeId === nodeId);
      const hash = await selectHash(nodeId, context, state, before, rowless);
      if (hash === undefined) return rowless ? observation(nodeId, cleanup, "unconfirmed", "Node absent; restore its credential file or admission record") : refused("Durable machine admission unconfirmed; reconcile committed admission first");
      await qualifyCredential(nodeId, context, state, hash);
      selected = { state, hash, baseline: before.generation, rowless };
      observable = rowless;
      if (rowless && before.admitted.some((entry) => entry.nodeId === nodeId && entry.secretHash !== hash)) return await observed(`Membership changed; restore ${nodeId}'s current credential file or config row, then rerun`);
      if (rowless && !before.revokedHashes.includes(hash) && !before.admitted.some((entry) => entry.secretHash === hash)) return await observed("Credential history missing; restore the committed store");
      if (rowless && revoked(before, nodeId, hash) && options.restartSidecar !== true) return await observeRowless(nodeId, context, state, hash, observed);
      // Checked before the first write, so an unknown release refuses instead of leaving a half-revoked machine.
      if ("problem" in state.release) return refused(state.release.problem);
      if (!rowless) {
        await removeMachineConfigRow({ nodeId, configPath: state.paths.configPath, text: state.text, lock: lock.lock, lockPath: state.paths.lockPath, readText: (path) => readText(context, path), beforeWrite: () => { observable = true; }, writeOperations: context.writeOperations });
      }
      return await finishRevoke(nodeId, context, selected, observed);
    } finally { lock.lock.release(); }
  } catch (error) {
    const reason = errorMessage(error);
    return publicationFailure(nodeId, cleanup, error) ?? (observable ? await observed(`${reason}; rerun cairn revoke ${nodeId} --restart-sidecar`) : refused(reason));
  }
  async function observed(reason?: string, teardown = false, cleanupConfirmed = false, plainRetry = false): Promise<RevokeOutcome> {
    return observeRevocation(nodeId, context, selected!, cleanup, reason, teardown, cleanupConfirmed, plainRetry);
  }
}
// Neither outcome reloads: a refused write kept the old config, and an unconfirmed one may not match the registry.
function publicationFailure(nodeId: string, cleanup: RevokeOutcome["cleanup"], error: unknown): RevokeOutcome | undefined {
  if (!(error instanceof ConfigPublicationError)) return undefined;
  const reason = errorMessage(error);
  return error.outcome === "unconfirmed" ? observation(nodeId, cleanup, "unconfirmed", reason) : { nodeId, registry: "refused", teardown: "unconfirmed", cleanup, complete: false, reason };
}
async function observeRowless(nodeId: string, context: RevokeContext, state: Host, hash: string, observed: Observe): Promise<RevokeOutcome> {
  const cleanup = await readCleanup(nodeId, context, state, hash);
  return observed(cleanup.reason, false, cleanup.confirmed, true);
}
function qualifyEnvironment(nodeId: string, context: RevokeContext, config: CairnConfig): void {
  if (config.daemon.nodeId === nodeId) throw new RevokeRefusal("The host cannot revoke itself");
  if (config.modelRelay?.gatewayNodeId === nodeId) throw new RevokeRefusal("Move the gateway role first");
  if (context.platform !== "darwin" && context.platform !== "win32") throw new RevokeRefusal("Host revocation requires macOS or Windows");
  if (inspectAgentEnvironment({ environment: context.environment, repositoryRoot: context.repositoryRoot, runningNodeVersion: context.runningNodeVersion }).node.status !== "matches") throw new RevokeRefusal("Use the pinned Node version");
  if (Object.entries(context.environment).some(([name, value]) => name.startsWith("AIDB_") && value !== undefined)) throw new RevokeRefusal("Remove AIDB overrides");
}
async function qualifyCredential(nodeId: string, context: RevokeContext, state: Host, hash: string): Promise<void> {
  const row = state.config.sidecar.fleet!.machines.find((entry) => entry.nodeId === nodeId);
  if (row === undefined) return;
  const credential = await readCredential(context, row.credentialPath);
  if (credential.nodeId !== nodeId || machineSecretHash(credential.secret) !== hash) throw new RevokeRefusal("Machine credential changed; reconcile admission first");
}
async function finishRevoke(nodeId: string, context: RevokeContext, selected: Selection, observed: Observe): Promise<RevokeOutcome> {
  const { state, hash } = selected;
  const outcome = await reload(context, state, (await readConfig(nodeId, context)).text);
  if (outcome === "validation" || outcome === "commit") return observed(`Fix registry ${outcome}; run cairn revoke ${nodeId} --restart-sidecar`);
  const current = await readConfig(nodeId, context);
  const committed = await snapshotFor(context, state);
  if (membershipChanged(current.config, committed, nodeId, hash)) return observed("Membership changed");
  if (!revoked(committed, nodeId, hash)) {
    const validation = validateMachineRegistry(await Promise.all(current.config.sidecar.fleet!.machines.map(async (row) => ({ nodeId: row.nodeId, credential: await readCredential(context, row.credentialPath) }))), committed);
    if (typeof validation === "string") return observed(`Fix registry validation: ${validation}; run cairn revoke ${nodeId} --restart-sidecar`);
  }
  const replacement = await restart(context, state, committed.generation, nodeId);
  if (typeof replacement === "string") return observed(replacement);
  if (state.config.modelRelay === undefined) return observed(undefined, true);
  const cleanup = await readCleanup(nodeId, context, state, hash, replacement);
  const result = await observed(cleanup.reason, true, cleanup.confirmed);
  return { ...result, complete: result.complete && cleanup.confirmed };
}
async function readCleanup(nodeId: string, context: RevokeContext, state: Host, hash: string, replacement?: VerifiedRestart) {
  const gateway = state.config.modelRelay;
  if (gateway === undefined) return { confirmed: false };
  try {
    const observed = await snapshotFor(context, state);
    if (!revoked(observed, nodeId, hash)) return { confirmed: false, reason: "Registry revocation unconfirmed" };
    return await waitForRevokeCleanup({ statePath: resolveFleetStatePath(state.config.sidecar.fleet?.statePath, state.service.environment),
      gatewayNodeId: gateway.gatewayNodeId, balancers: gateway.balancers, nodeId,
      generation: Math.max(observed.generation, replacement?.generation ?? observed.generation), admittedCount: observed.admitted.length,
      ...(replacement === undefined ? { waitMilliseconds: 0 } : { restartedPid: replacement.pid }),
      inspect: state.inspect, ...(context.hostAdmission?.clock === undefined ? {} : { clock: context.hostAdmission.clock }),
      ...(context.hostAdmission?.signal === undefined ? {} : { signal: context.hostAdmission.signal }),
    });
  } catch (error) {
    return { confirmed: false, reason: `Cleanup unconfirmed: ${errorMessage(error)}` };
  }
}
function gatewayChanged(before: CairnConfig["modelRelay"], after: CairnConfig["modelRelay"]): boolean {
  if (before === undefined || after === undefined) return before !== after;
  return before.gatewayNodeId !== after.gatewayNodeId || before.balancers.length !== after.balancers.length
    || before.balancers.some((balancer) => !after.balancers.includes(balancer));
}
async function observeRevocation(nodeId: string, context: RevokeContext, selected: Selection, cleanup: RevokeOutcome["cleanup"], reason: string | undefined, teardown: boolean, cleanupConfirmed: boolean, plainRetry: boolean): Promise<RevokeOutcome> {
  const { state, hash, baseline, rowless } = selected;
  const restartAdvice = `run cairn revoke ${nodeId} --restart-sidecar`;
  try {
    const snapshot = await snapshotFor(context, state);
    const current = await readConfig(nodeId, context);
    const gatewayDiffers = gatewayChanged(state.config.modelRelay, current.config.modelRelay);
    cleanup = observedCleanup(current.config.modelRelay, gatewayDiffers, cleanupConfirmed);
    const changed = membershipChanged(current.config, snapshot, nodeId, hash);
    const unchanged = current.text === state.text && snapshot.admitted.some((entry) => entry.nodeId === nodeId && entry.secretHash === hash) && !snapshot.admitted.some((entry) => entry.nodeId === nodeId && entry.secretHash !== hash);
    const confirmed = snapshot.generation >= baseline && revoked(snapshot, nodeId, hash) && !changed;
    if (changed && !unchanged && !reason?.startsWith("Membership changed")) reason = "Membership changed";
    if (!confirmed && reason === undefined) reason = "Registry revocation unconfirmed";
    const gatewayReason = gatewayDiffers ? describeGatewayChange(current.config.modelRelay) : undefined;
    const advice = retryAdvice(nodeId, cleanup, confirmed && !gatewayDiffers, teardown, plainRetry, reason, restartAdvice);
    const registry = confirmed ? (rowless ? "already-revoked" : "revoked") : "unconfirmed";
    const messages = [reason, gatewayReason, advice].filter(Boolean);
    return { ...observation(nodeId, cleanup, registry, messages.length > 0 ? messages.join("; ") : undefined),
      teardown: confirmed && teardown ? "confirmed" : "unconfirmed", complete: confirmed && teardown && cleanup !== "unconfirmed", generation: snapshot.generation };
  } catch (error) { return observation(nodeId, cleanup, "unconfirmed", [errorMessage(error), reason, reason?.includes(restartAdvice) ? undefined : restartAdvice].filter(Boolean).join("; ")); }
}
function observedCleanup(gateway: CairnConfig["modelRelay"], gatewayDiffers: boolean, confirmed: boolean): RevokeOutcome["cleanup"] {
  if (gatewayDiffers) return "unconfirmed";
  if (confirmed) return "confirmed";
  return gateway === undefined ? "not-configured" : "unconfirmed";
}
function describeGatewayChange(gateway: CairnConfig["modelRelay"]): string {
  return gateway === undefined ? "Gateway configuration removed; restore it first" : "Gateway configuration changed";
}
function retryAdvice(nodeId: string, cleanup: RevokeOutcome["cleanup"], registryAndGatewayConfirmed: boolean, teardown: boolean, plainRetry: boolean, reason: string | undefined, restartAdvice: string): string | undefined {
  if (registryAndGatewayConfirmed && teardown) {
    return cleanup === "unconfirmed" ? `Fix the named cause, wait a minute, then run plain cairn revoke ${nodeId}. Balancer cleanup confirmed means done` : undefined;
  }
  if (plainRetry && registryAndGatewayConfirmed) {
    const teardownAdvice = `To verify teardown, ${restartAdvice}`;
    return cleanup === "unconfirmed" ? `For balancer cleanup, run plain cairn revoke ${nodeId}. ${teardownAdvice}` : teardownAdvice;
  }
  return reason?.includes(restartAdvice) ? undefined : restartAdvice;
}
function observation(nodeId: string, cleanup: RevokeOutcome["cleanup"], registry: RevokeOutcome["registry"], reason?: string): RevokeOutcome {
  if (registry === "unconfirmed" && cleanup === "confirmed") cleanup = "unconfirmed";
  return { nodeId, registry, teardown: "unconfirmed", cleanup, complete: false, ...(reason === undefined ? {} : { reason }) };
}
async function readConfig(nodeId: string, context: RevokeContext) {
  const paths = resolveHostInstallPaths(context.environment, nodeId);
  let text: string | undefined;
  try { text = await readText(context, paths.configPath); }
  catch (error) { throw new RevokeRefusal(`Host config unreadable: ${errorMessage(error)}; restore ${paths.configPath}`); }
  if (text === undefined) throw new RevokeRefusal(`Host config missing; restore ${paths.configPath}`);
  try { return { paths, text, config: parseExistingConfig(text, paths.configPath) }; }
  catch { throw new RevokeRefusal(`Host config invalid; repair ${paths.configPath}`); }
}
async function readHost(nodeId: string, context: RevokeContext): Promise<Host> {
  const { paths, text, config } = await readConfig(nodeId, context);
  if (config.daemon.nodeId === nodeId) throw new RevokeRefusal("The host cannot revoke itself");
  if (config.modelRelay?.gatewayNodeId === nodeId) throw new RevokeRefusal("Move the gateway role first");
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0 || JSON.stringify(JSON.parse(await requiredText(context, paths.recordPath))) !== JSON.stringify(record)) throw new RevokeRefusal("Install record unconfirmed");
  if (record.member !== undefined || config.sidecar.fleet === undefined) throw new RevokeRefusal("Run revocation on the host");
  if (config.sidecar.fleet.machines.filter((row) => row.nodeId === nodeId).length > 1) throw new RevokeRefusal(`Duplicate machine rows: ${nodeId}; repair host config`);
  if (!config.sidecar.fleet.machines.some((row) => row.nodeId === nodeId) && !record.admissions?.some((entry) => entry.nodeId === nodeId) && await readText(context, paths.credentialPath) === undefined) throw new RevokeRefusal("Unknown fleet machine");
  if (record.admissions?.some((entry) => entry.blocking || entry.resolution === undefined && entry.phase !== "applied")) throw new RevokeRefusal("Admission pending");
  const manager: ServiceManager = context.hostAdmission?.manager ?? context.host?.manager ?? (context.platform === "win32" ? createWindowsTaskServiceManager({ launcherDirectory: win32.join(paths.cairnState, "launchers") }) : createLaunchdServiceManager());
  const services = Object.values(record.services).filter((entry) => entry.recorded !== null && (entry.target.kind === "launchd" && entry.target.label.endsWith(".sidecar") || entry.target.kind === "windows-task" && entry.target.taskName.endsWith(".sidecar")));
  if (services.length !== 1) throw new RevokeRefusal("Owned sidecar unconfirmed");
  const saved = { target: services[0]!.target, definitions: services[0]!.recorded! };
  const inspect = () => (context.hostAdmission?.inspectService ?? ((owned, configPath) => inspectOwnedSidecar(manager, owned, configPath, context.hostAdmission?.command,
    owned.target.kind === "windows-task" ? sidecarServiceSpec({ ...context.host, repositoryRoot: context.repositoryRoot, platform: context.platform, environment: context.environment }, paths, owned.target) : undefined, context.hostAdmission?.taskProcesses)))(saved, paths.configPath);
  let service: OwnedSidecar;
  try { service = await inspect(); } catch { throw new RevokeRefusal("Owned sidecar unconfirmed"); }
  if (!equalDefinitions(saved.definitions, service.definitions) || resolveConfigFilePath(service.environment) !== paths.configPath) throw new RevokeRefusal("Sidecar ownership changed");
  if (!service.loaded || !service.running || service.pid === undefined) throw new RevokeRefusal(`Start the sidecar: ${ownedSidecarCommands(service.target).start(saved.definitions[0]!.path)}; rerun revocation`);
  if (service.processIds === undefined || !service.processIds.includes(service.pid) || service.target.kind === "launchd" && service.processIds.length !== 1) throw new RevokeRefusal("Owned sidecar inventory unconfirmed");
  return { paths, text, config, record, service, inspect, release: sidecarRelease(service, record) };
}
function sidecarRelease(service: OwnedSidecar, record: InstallRecord): Host["release"] {
  const root = liveSidecarRelease(service, record);
  if (root === undefined) return { problem: "Sidecar release unconfirmed" };
  try { return { root, digest: readSidecarRuntimeDigest(root) }; } catch { return { problem: "Sidecar release unreadable" }; }
}
async function retainedHash(nodeId: string, context: RevokeContext, state: Host): Promise<string | undefined> {
  const credential = await readText(context, state.paths.credentialPath);
  if (credential !== undefined) {
    let parsed;
    try { parsed = parseMachineCredential(JSON.parse(credential)); }
    catch { throw new RevokeRefusal(`Credential invalid: ${state.paths.credentialPath}; repair credential`); }
    if (parsed.nodeId !== nodeId) throw new RevokeRefusal("Retained credential identity changed");
    return machineSecretHash(parsed.secret);
  }
  return state.record.admissions?.findLast((entry) => entry.nodeId === nodeId && (entry.phase === "applied" || entry.resolution?.kind === "admitted"))?.secretHash;
}
async function selectHash(nodeId: string, context: RevokeContext, state: Host, snapshot: RegistrySnapshot, rowless: boolean): Promise<string | undefined> {
  if (rowless) return retainedHash(nodeId, context, state);
  const rows = snapshot.admitted.filter((entry) => entry.nodeId === nodeId);
  return rows.length === 1 ? rows[0]!.secretHash : undefined;
}
function revoked(snapshot: RegistrySnapshot, nodeId: string, hash: string): boolean { return snapshot.revokedHashes.includes(hash) && !snapshot.admitted.some((entry) => entry.nodeId === nodeId || entry.secretHash === hash); }
function membershipChanged(config: CairnConfig, snapshot: RegistrySnapshot, nodeId: string, hash: string): boolean {
  return config.sidecar.fleet?.machines.some((row) => row.nodeId === nodeId) === true || snapshot.admitted.some((entry) => entry.nodeId === nodeId && entry.secretHash !== hash);
}
async function snapshotFor(context: RevokeContext, state: Host): Promise<RegistrySnapshot> {
  const current = await readConfig(state.config.daemon.nodeId, context);
  if (resolveFleetStatePath(current.config.sidecar.fleet?.statePath, state.service.environment) !== resolveFleetStatePath(state.config.sidecar.fleet?.statePath, state.service.environment)) throw new RevokeRefusal("Registry path changed; restore the original registry path");
  try {
    const document = await (context.hostAdmission?.snapshot ?? readAdmissionSnapshot)(resolveFleetStatePath(state.config.sidecar.fleet?.statePath, state.service.environment));
    if (document.kind !== "present") throw new Error(document.kind);
    return document.snapshot;
  } catch (error) { throw new RevokeRefusal(`Durable registry unreadable: ${errorMessage(error)}; restore store access`); }
}
async function reload(context: RevokeContext, state: Host, text: string) {
  return (context.hostAdmission?.reload ?? applyRegistryReload)({ ...context.hostAdmission, service: await state.inspect(), inspect: state.inspect, attemptId: randomUUID(), configDigest: digest(text), repositoryRoot: context.repositoryRoot,
    ...(context.writeOperations === undefined ? {} : { writeOperations: context.writeOperations }) });
}
async function restart(context: RevokeContext, state: Host, generation: number, nodeId: string): Promise<string | VerifiedRestart> {
  // Process replacement closes resources a reload receipt cannot prove closed.
  const commands = ownedSidecarCommands(state.service.target);
  const advice = (running: boolean) => `${running ? commands.restart : commands.start(state.service.definitions[0]!.path)}; run cairn revoke ${nodeId} --restart-sidecar`;
  let running = state.service.running;
  let repair = "restore owned sidecar inspection";
  let lastError = "";
  const outage = hostOutage(context.environment, context.revocation?.recordOutage);
  const command = context.hostAdmission?.command ?? runAdmissionCommand;
  const clock = context.hostAdmission?.clock ?? admissionClock;
  const abort = new AbortController();
  const deadline = clock.now() + 60_000;
  const cancel = clock.schedule(() => abort.abort(), 60_000);
  const interrupted = () => abort.abort();
  context.hostAdmission?.signal?.addEventListener("abort", interrupted, { once: true });
  try {
    const previous = structuredClone(await state.inspect()); running = previous.running;
    repair = "repair sidecar runtime files and arguments";
    if (previous.programArguments[1] === undefined) throw new Error("Sidecar runtime arguments missing");
    if ("problem" in state.release) throw new Error(state.release.problem);
    const { root: releaseRoot, digest: release } = state.release;
    repair = "restore owned sidecar service access";
    outage.stopping(previous.running);
    const execution = state.service.target.kind === "launchd" ? command(CONNECTOR_SUPERVISOR_EXECUTABLES.launchd, ["kickstart", "-k", `gui/${process.getuid?.()}/${state.service.target.label}`])
      : withPowerShellScript(commands.restart, (argumentList) => command("powershell.exe", argumentList));
    const failure = await execution.then(({ code, stdout, stderr }) => code === 0 ? undefined : `Sidecar restart failed (exit ${code}): ${restartDiagnostic(stdout, stderr)}; ${advice(running)}`);
    if (failure !== undefined) return failure;
    while (!abort.signal.aborted && clock.now() < deadline) {
      try {
        const current = await state.inspect(); running = current.running;
        const snapshot = await snapshotFor(context, state);
        if (replacementMatches(previous, current, state.paths.configPath) && release === readSidecarRuntimeDigest(releaseRoot) && snapshot.generation > generation
          && await (context.revocation?.health ?? sidecarReachable)(state.config, abort.signal)) {
          outage.answered();
          await outage.report();
          return { pid: current.pid!, generation: snapshot.generation };
        }
        lastError = "";
      } catch (error) { lastError = `${errorMessage(error)}; `; }
      await clock.wait(100, abort.signal);
    }
    return `Sidecar restart unconfirmed: ${lastError}${advice(running)}`;
  } catch (error) { return `Sidecar restart unconfirmed: ${errorMessage(error)}; ${repair}; ${advice(running)}`; }
  finally { abort.abort(); cancel(); context.hostAdmission?.signal?.removeEventListener("abort", interrupted); }
}
function restartDiagnostic(stdout: string, stderr: string | undefined): string {
  // Bound regex work before redacting, then clip the visible diagnostic.
  const safe = (text: string) => stripVTControlCharacters(text.slice(0, 4096))
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gu, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 [redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, "$1[redacted]@")
    .replace(/((?:[\w-]*(?:token|secret|password|credential|api[_-]?key)[\w-]*)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/giu, "$1[redacted]")
    .replace(/[A-Za-z0-9_+=-]{32,}/gu, "[redacted]")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 512);
  return ([ ["stderr", stderr], ["stdout", stdout] ] as const)
    .map(([stream, text]) => { if (text === undefined) return `${stream} not captured`; const diagnostic = safe(text); return diagnostic === "" ? "" : `${stream}: ${diagnostic}`; })
    .filter(Boolean).join("; ") || "no command output";
}
function replacementMatches(previous: OwnedSidecar, current: OwnedSidecar, configPath: string): boolean {
  const processes = current.processIds;
  return current.loaded && current.running && current.pid !== undefined && previous.pid !== undefined && current.pid !== previous.pid && processes !== undefined && !processes.includes(previous.pid) && processes.includes(current.pid)
    && (current.target.kind !== "launchd" || processes.length === 1) && equalDefinitions(previous.definitions, current.definitions) && resolveConfigFilePath(current.environment) === configPath
    && JSON.stringify(current.programArguments) === JSON.stringify(previous.programArguments);
}
async function sidecarReachable(config: CairnConfig, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`http://${config.sidecar.bindHost}:${config.sidecar.port}${SIDECAR_HEALTHZ_PATH}`, { signal });
    return response.status === 200 || await isMissingOperatorEmailHealth(response);
  } catch { return false; }
}
function readText(context: RevokeContext, path: string): Promise<string | undefined> { return (context.hostAdmission?.readText ?? readProtectedText)(path); }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
async function readCredential(context: RevokeContext, path: string) {
  try { return parseMachineCredential(JSON.parse(await requiredText(context, path))); }
  catch { throw new RevokeRefusal(`Credential unreadable or invalid: ${path}; repair credential`); }
}
async function requiredText(context: RevokeContext, path: string): Promise<string> {
  const text = await readText(context, path);
  if (text === undefined) throw new RevokeRefusal("Protected file missing");
  return text;
}
