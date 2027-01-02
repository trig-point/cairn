import { requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { installWait } from "./install-progress.ts";
import { ADMISSION_RUN_BUDGET_MILLISECONDS, withAdmissionBudget } from "./admission-front-door.ts";
import { admissionClock, probeAdmission } from "./admission-probe.ts";
import { resolveCorpusSyncPaths, routeWindowsUninstallServices, createCorpusSyncWindowsServiceManager, removeProducerKeyLink, deleteDeployKeys, previewKnownHosts, releaseStoppedRunIndexLock, removeKnownHostsLine, printHostCleanup } from "./uninstall-legacy-corpus.ts";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { installLockDiagnosticPaths, resolveHostInstallPaths, resolveSetupLockPath } from "@cairn/contract/install-config";
import { LAUNCH_DAEMONS_DIRECTORY, parseWindowsTaskName, createWindowsTaskServiceManager, serviceName, protectInstallLock, type ServiceDefinition, type ServiceTarget, type ServiceManager } from "@cairn/host-service";
import { createCairnLaunchdManager } from "./install-launchd.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";
import { removeMemberCodexDefault } from "./member-codex-default.ts";
import { cacheKind, checkArtifactKind, entryAt, qualifyFile, removeArtifact, treeBytes, type ArtifactKind } from "./uninstall-files.ts";
import { bootstrapPaths, cacheFolder, ownedLaunchers } from "./uninstall-layout.ts";
import { loginRoots, planReceiptOnlyUninstall, planUninstall, saveRetainedMember, type UninstallContext, type UninstallPlan } from "./uninstall-plan.ts";
import { sameOwnedDefinitions } from "./uninstall-services.ts";
import { clearTunnelStrays, recordedTunnelLaunchers } from "./tunnel-strays.ts";
import { installedMember, printMemberRevoke, requestMemberRevoke } from "./member-revoke.ts";
import { keptAndLostLines, personalPaths, writeNote } from "./uninstall-lost.ts";
import { BALANCER_SIGN_OUT, codexLoginDockers, GATEWAY_KEY_NOTICE, heldCodexLogins, ownAddress, previewGateway, removeGateway } from "./uninstall-gateway.ts";
import { codexLoginPaths } from "./codex-lb-logins.ts";
import { MODEL_GATEWAY_CONTAINER_NAMES } from "@cairn/contract/fleet";
import { decideKeeping, KEEP_OPTION, keptRetirementPath, orphanedKeptRetirement, removeKeptRetirement, staying, unreadableGateways, type Keeping } from "./kept-gateways.ts";
import { classifyKeptTakeover } from "./install-shared-types.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { eraseVaults } from "./uninstall-vaults.ts";
import { applyState, keptLine, removalGuard, splitAtLock, type KeptPath, type StatePlan } from "./uninstall-state.ts";
import { LAUNCHER_IMAGE, afterExitScript, launcherParent } from "./uninstall-after-exit.ts";
import { HELPER_RECORD, applyBootstrap, previewBootstrap } from "./uninstall-bootstrap.ts";
import { mcpSafeState, previewMcp, removeMcp, reportMcp } from "./uninstall-mcp.ts";
import { stopUninstallMux } from "./uninstall-mux.ts";
import { applyHerdrSigning, previewHerdrSigning, reportHerdrSigning } from "./uninstall-herdr-signing.ts";
import { putKeptBack } from "./herdr-restart-switch.ts";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { herdrSocketEntry, removeStaleHerdrSocket, type HerdrSocketState } from "./herdr-socket.ts";
import { bootstrapRoot, CLI_ONLY_RECEIPT_WRITER } from "@cairn/contract/install-receipt";
import { applyReplay, loadReceipt, planReplay, previewReplay, removeReceipt, removeReceiptContainers, removeRecordedWindowsHolder, replayRoots, replayWork, type LoadedReceipt, type ReplayBase, type ReplayContext, type ReplayPlan } from "./uninstall-receipt.ts";
import { recordedGeminiImage } from "./uninstall-gateway-warnings.ts";
import { createWslHolderManager, wslHolderSpec } from "./setup-readiness-runtime.ts";
import { withOutsideCommands } from "./outside-command.ts";
import { createSetupCommandRunner, withLoggedServiceCommands } from "./setup-command-runner.ts";
import { runUninstallTool, uninstallCommandContext, withUninstallCommandContext } from "./uninstall-command.ts";
export type { UninstallContext } from "./uninstall-plan.ts";

export const UNINSTALL_USAGE = "  cairn uninstall [--yes] [--remove-agent-clis] [--keep-gateways]";

function removablePaths(plan: UninstallPlan): string[] {
  return [...plan.cache, ...plan.keys.flatMap((key) => [key, `${key}.pub`]), ...plan.files];
}

function artifactKind(plan: UninstallPlan, path: string): ArtifactKind {
  if (!plan.cache.includes(path)) return "file";
  return cacheKind(plan.paths.corpusHome, path);
}

function afterExitKept(state: StatePlan, kept: KeptPath): boolean {
  return state.afterExit !== undefined && [state.afterExit.tools, state.afterExit.bin].includes(kept.path);
}

/** The kept lines; the bootstrap folders that go after exit print apart, only when their removal cannot start. A file held for a volume prints once the volume's end is known. */
function printKept(state: StatePlan, context: UninstallContext, afterExit = false): void {
  for (const kept of state.kept) if (kept.volume === undefined && !kept.listed && afterExitKept(state, kept) === afterExit) context.print(keptLine(kept, context.platform));
}

function previewHeld(state: StatePlan, print: (line: string) => void): void {
  for (const { path, volume } of state.kept) if (volume !== undefined) print(`Would remove ${path} once Docker volume ${volume} is gone.`);
}

/** The plan in use once the removal has begun; until then uninstall has changed nothing. */
type Removal = { plan?: UninstallPlan; keeping?: Keeping };

/**
 * The one place that accounts for codex-lb's saved logins, however a begun removal ended: they go once the volume is gone,
 * and are named while it may be there. False when that failed, which is printed here so the run's own error stays.
 */
async function settleCodexLogins({ plan, keeping }: Removal, context: UninstallContext): Promise<boolean> {
  if (plan === undefined || staying(keeping, "container", MODEL_GATEWAY_CONTAINER_NAMES.codex)) return true;
  const { saved } = codexLoginPaths(plan.paths.cairnState);
  try {
    if (await entryAt(saved) === undefined || await plan.retained?.protects(saved) === true) return true;
    const held = await heldCodexLogins(plan.paths.cairnState, codexLoginDockers({ gateway: plan.gateway, keptGateways: plan.keptGateways ?? [] }, context.docker));
    held.forEach((kept) => context.print(keptLine(kept, context.platform)));
    if (held.length > 0) return true;
    const remove = (path: string, folders: readonly string[] = []) => applyState([path], plan.protectedRoots, context.print, folders, plan.retained);
    await remove(saved);
    for (const folder of [dirname(saved), plan.paths.cairnState]) if ((await readdir(folder)).length > 0) break; else await remove(folder, [folder]);
    return true;
  } catch (error) {
    context.print(`Could not remove ${saved}: ${error instanceof Error ? error.message : String(error)}.`);
    return false;
  }
}

async function afterExitNames(state: StatePlan): Promise<string> {
  const present: string[] = [];
  for (const kept of state.kept) if (afterExitKept(state, kept) && await entryAt(kept.path) !== undefined) present.push(kept.path);
  return present.join(" and ");
}

/** Starts the removal of the bootstrap folders after this process exits; a start that fails names them and fails the run. */
async function removeAfterExit(plan: UninstallPlan, context: UninstallContext): Promise<void> {
  const removal = plan.state.afterExit;
  if (removal === undefined) return;
  const names = await afterExitNames(plan.state);
  try {
    if (context.removeAfterExit === undefined) throw new Error("this command cannot start a removal after it exits");
    await (await removalGuard(plan.protectedRoots, plan.retained))(removal.tools);
    const running = context.runningProcess ?? { pid: process.pid, parent: process.ppid };
    const parent = launcherParent(context.environment, removal.launchers, running.parent);
    await context.removeAfterExit(afterExitScript(removal, [{ pid: running.pid, image: win32.basename(context.runningProgram ?? process.execPath) },
      ...parent === undefined ? [] : [{ pid: parent, image: LAUNCHER_IMAGE }]]));
  } catch (error) {
    printKept(plan.state, context, true);
    throw new Error(`cannot remove ${names} after exit: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  context.print(`Removing ${names} after this uninstall exits.`);
}

async function printAfterExitPreview(plan: UninstallPlan, print: (line: string) => void): Promise<void> {
  const names = await afterExitNames(plan.state);
  if (names !== "") print(`Would remove ${names} after this uninstall exits.`);
}

/** The cache folder's line carries its size, so the embedding model leaving is visible. */
async function previewLine(plan: UninstallPlan, path: string): Promise<string> {
  if (path !== cacheFolder(plan.paths.home)) return `Would remove ${path}.`;
  const bytes = await treeBytes(path);
  return `Would remove ${path} (${bytes < 1_000_000 ? `${String(Math.ceil(bytes / 1000))} KB` : `${String(Math.round(bytes / 1_000_000))} MB`} of search caches).`;
}

async function previewHerdrSockets(paths: readonly string[]): Promise<string[]> {
  const lines: string[] = [];
  for (const path of paths) {
    const entry = await herdrSocketEntry(path);
    if (typeof entry !== "string") lines.push(`Would remove Herdr socket ${path} if no server answers on it.`);
    else if (entry !== "absent") lines.push(`Would keep ${path}: ${entry === "other" ? "not a Herdr socket" : "could not check it"}.`);
  }
  return lines;
}

async function printPreview(plan: UninstallPlan, context: UninstallContext, replay: ReplayPlan, replayLines: readonly string[] = [], footer = true): Promise<void> {
  const seen = new Set<string>();
  const print = (line: string) => {
    if (seen.has(line)) return;
    seen.add(line);
    context.print(line);
  };
  for (const line of plan.left) {
    const keys = plan.problems.length === 0 ? plan.deployKeys.filter((deletion) => deletion.line === line) : [];
    if (keys.length === 0) print(line);
    for (const key of keys) print(`Would delete GitHub deploy key ${key.title} (id ${String(key.id)}) from ${key.repository}.`);
  }
  plan.cloudflare.forEach(print);
  printKept(plan.state, context);
  previewHeld(plan.state, print);
  for (const { target } of plan.services) print(`Would remove service ${serviceName(target)}.`);
  (await previewHerdrSockets(plan.herdrSockets ?? [])).forEach(print);
  previewMcp(plan.mcp).forEach(print);
  previewHerdrSigning(plan.herdrSigning).forEach(print);
  for (const { gateway, docker, named } of gatewaysOf(plan, context)) (await previewGateway(gateway, docker)).filter((line) => line !== BALANCER_SIGN_OUT).map(named).forEach(print);
  previewBootstrap(plan.bootstrap).forEach(print);
  previewKnownHosts(plan.knownHosts).forEach(print);
  const recorded = [...plan.producerKeys.map((link) => link.path), ...removablePaths(plan)];
  for (const path of recorded) print(`Would remove ${path}.`);
  if (plan.recordValid && plan.problems.length === 0) print(`Would remove ${plan.paths.recordPath}.`);
  const named = new Set([...recorded, plan.paths.recordPath, ...plan.services.flatMap(({ definitions }) => definitions.map(({ path }) => path))]);
  for (const path of plan.state.remove) if (!named.has(path)) print(await previewLine(plan, path));
  await printAfterExitPreview(plan, print);
  replayLines.forEach(print);
  plan.problems.forEach(print);
  await printKeptAndLost(plan, context, replay);
  if (footer) print("Uninstall requires --yes; no changes made.");
}

/** Printed past the preview's de-duplication, so no line of the two lists drops out. */
async function printKeptAndLost(plan: UninstallPlan, context: UninstallContext, replay: ReplayPlan): Promise<void> {
  if (plan.personal === undefined) return;
  const keep = { stays: context.keeping?.stays ?? [], option: context.keeping === undefined && plan.record.member === undefined && plan.record.modelGateway !== undefined };
  (await keptAndLostLines(plan.personal, plan.state, replay, gatewaysOf(plan, context), plan.paths.cairnState, context.platform, keep)).forEach(context.print);
}

async function checkWindowsOwnership(manager: ServiceManager, target: ServiceTarget, definitions: readonly ServiceDefinition[]): Promise<void> {
  if (target.kind !== "windows-task") return;
  const name = parseWindowsTaskName(target.taskName);
  if (typeof name !== "string") throw new Error(name.message);
  const before = await manager.inspect(target);
  if (before.status !== "present" || !sameOwnedDefinitions(name, definitions, before.definitions)) throw new Error(`service ${serviceName(target)}: definition ownership unverified`);
}

const MEMBER_REVOKE_RETRY_INTERVAL_MILLISECONDS = 1_000;
type MemberRevokeResult = Awaited<ReturnType<typeof requestMemberRevoke>>;

function hostLockBusy(result: MemberRevokeResult): boolean {
  return result.kind === "refused" && result.source === "host" && result.reason === "lock-busy";
}

function completeClock(clock: NonNullable<UninstallContext["clock"]>) {
  return { now: () => clock.now(), schedule: clock.schedule.bind(clock), wait: clock.wait?.bind(clock) ?? admissionClock.wait.bind(admissionClock) };
}

async function revokeMemberWithRetry(member: Parameters<typeof requestMemberRevoke>[0], context: UninstallContext): Promise<MemberRevokeResult> {
  const progressClock = context.clock ?? admissionClock;
  const first = await installWait({ ...context, elapsed: true }, "Revoking member", progressClock, () => requestMemberRevoke(member),
    outcome => outcome.kind === "committed");
  if (!hostLockBusy(first) || context.signal?.aborted === true) return first;
  const clock = completeClock(progressClock);
  // Admit can hold the install lock before settlement starts.
  return withAdmissionBudget({ clock, ...(context.signal === undefined ? {} : { signal: context.signal }) },
    ({ deadline, signal }) => installWait({ ...context, signal, elapsed: true }, "Waiting for host lock", clock, async () => {
      let lastResult = first;
      let sawUnconfirmed = false;
      let remaining = deadline! - clock.now();
      while (!signal!.aborted && remaining > 0) {
        await clock.wait(Math.min(MEMBER_REVOKE_RETRY_INTERVAL_MILLISECONDS, remaining), signal!);
        if (signal!.aborted || clock.now() >= deadline!) break;
        lastResult = await requestMemberRevoke(member, undefined, signal);
        // A missing reply leaves the host registry state unknown.
        if (lastResult.kind === "unconfirmed") sawUnconfirmed = true;
        else if (sawUnconfirmed && lastResult.kind === "refused" && lastResult.reason === "duplicate-request") lastResult = { kind: "unconfirmed" };
        else if (!hostLockBusy(lastResult)) return lastResult;
        remaining = deadline! - clock.now();
      }
      return lastResult;
    }, outcome => outcome.kind === "committed"), ADMISSION_RUN_BUDGET_MILLISECONDS);
}

/** A join the host never approved cannot self-revoke; only a definite denial of the credential lets the uninstall finish (CAI-4508). */
async function hostDeniesCredential(member: NonNullable<Awaited<ReturnType<typeof installedMember>>>, context: UninstallContext): Promise<boolean> {
  const clock = completeClock(context.clock ?? admissionClock);
  const answer = await installWait({ ...context, elapsed: true }, "Checking host admission", clock, () => (context.admission ?? probeAdmission)({
    url: member.uplinkUrl, nodeId: member.nodeId, secret: member.secret, forkCommit: member.forkCommit,
    daemonProtocolVersion: member.daemonProtocolVersion, clock, ...(context.signal === undefined ? {} : { signal: context.signal }),
  }), outcome => outcome.kind === "denied");
  return answer.kind === "denied";
}

async function revokeBeforeUninstall(plan: UninstallPlan, context: UninstallContext): Promise<boolean> {
  if (plan.record.member === undefined || plan.record.member.retainedAdmission !== undefined) return true;
  let result: MemberRevokeResult = { kind: "unconfirmed" };
  try {
    const member = await installedMember(context.environment, plan.record.member);
    if (member !== undefined) {
      result = await revokeMemberWithRetry(member, context);
      if (result.kind === "unconfirmed" && await hostDeniesCredential(member, context)) {
        context.print(`Host does not recognize this credential. If it lists ${member.nodeId}, run there: cairn revoke ${member.nodeId}`);
        printHostCleanupUnconfirmed(plan, context.print);
        return true;
      }
    }
  } catch { result = { kind: "unconfirmed" }; }
  printMemberRevoke(plan.record.member.nodeId, result, context.print);
  if (result.kind !== "committed") printHostCleanupUnconfirmed(plan, context.print);
  return result.kind === "committed";
}

/** Every file removal passes one identity guard: here, before anything changes, and again just before it goes. */
async function guardEveryRemoval(plan: UninstallPlan): Promise<(path: string) => Promise<void>> {
  const check = await removalGuard(plan.protectedRoots, plan.retained);
  const definitionPaths = plan.services.flatMap(({ definitions }) => definitions.map(({ path }) => path));
  for (const path of [...removablePaths(plan), plan.paths.recordPath, ...plan.producerKeys.map((link) => link.path), ...definitionPaths]) await check(path);
  for (const path of plan.herdrSockets ?? []) if (typeof await herdrSocketEntry(path) !== "string") await check(path);
  return check;
}

/** A member's gateway-key line waits for the revoke result; a run that stops before the revoke still prints it. */
function memberKeyNotice(plan: UninstallPlan): boolean {
  return plan.record.member !== undefined && plan.left.includes(GATEWAY_KEY_NOTICE);
}

function printHostCleanupUnconfirmed(plan: UninstallPlan, print: (line: string) => void): void {
  if (memberKeyNotice(plan)) print("The host's balancers may still list this machine's gateway key: host cleanup unconfirmed.");
}

/** A deploy key's line prints once, after the deletion, as deleted or as its fallback; a member's gateway-key line after its revoke. */
function printLeft(plan: UninstallPlan, print: (line: string) => void): void {
  for (const line of plan.left) if (!plan.deployKeys.some((key) => key.line === line) && !(memberKeyNotice(plan) && line === GATEWAY_KEY_NOTICE)) print(line);
}

/** A plan with a problem deletes nothing on GitHub; each key is named instead. */
function githubWithoutProblems(plan: UninstallPlan, context: UninstallContext) {
  return plan.problems.length === 0 ? context.github : undefined;
}

async function checkBeforeChanges(plan: UninstallPlan): Promise<(path: string) => Promise<void>> {
  if (!plan.recordValid) throw new Error("install record ownership is unverified; no removals made");
  for (const path of [...removablePaths(plan), plan.paths.recordPath]) await checkArtifactKind(path, artifactKind(plan, path));
  return guardEveryRemoval(plan);
}

const restoreHerdrSetting = (plan: UninstallPlan, context: UninstallContext) =>
  putKeptBack(plan.paths, { platform: context.platform, writeOperations: nodeConfigWriteOperations, print: context.print });

async function applyPlan(plan: UninstallPlan, manager: ServiceManager, context: UninstallContext, reportedDockerLeftovers: Set<string> | undefined): Promise<boolean> {
  const print = context.print;
  printLeft(plan, print);
  printKept(plan.state, context);
  // A refusal here changes nothing, so each deploy key is still named for deletion by hand.
  const check = await checkBeforeChanges(plan).catch((error: unknown) => {
    new Set(plan.deployKeys.map((key) => key.fallback)).forEach((fallback) => print(fallback));
    printHostCleanupUnconfirmed(plan, print);
    throw error;
  });
  // Before the first change: an uninstall that breaks off then leaves Herdr restoring its own agents.
  await restoreHerdrSetting(plan, context);
  if (keepOwnershipThroughReplay(plan.record.member)) await saveRetainedMember(plan);
  // Before any key file goes, and a DELETE GitHub did not confirm stops here, so the rerun still has the record and the .pub (CAI-3202).
  const unconfirmed = await deleteDeployKeys(plan.deployKeys, githubWithoutProblems(plan, context), print);
  if (unconfirmed.length > 0) { plan.problems.push(...unconfirmed); printHostCleanupUnconfirmed(plan, print); stopOnProblems(plan, print); }
  const registryConfirmed = await revokeBeforeUninstall(plan, context);
  await installWait(plan.record.member === undefined ? {} : context, "Removing Cairn artifacts", context.clock ?? admissionClock, async () => {
    for (const { target, definitions } of plan.services) {
      for (const { path } of definitions) await check(path);
      await checkWindowsOwnership(manager, target, definitions);
      const guarded = target.kind === "windows-task" || definitions.some(({ path }) => dirname(path) === LAUNCH_DAEMONS_DIRECTORY);
      const removed = await manager.remove(target, guarded ? definitions : undefined);
      const actual = await manager.inspect(target);
      if (removed.outcome !== "removed" || actual.status !== "absent") {
        const detail = removed.outcome === "failed" || removed.outcome === "refused" ? `: ${removed.message}` : "";
        throw new Error(`service removal unconfirmed: ${serviceName(target)} (${removed.outcome})${detail}`);
      }
      print(`Removed service ${serviceName(target)}.`);
      if (removed.gracefulStop !== undefined) print(`Warning: ${serviceName(target)}: ${removed.gracefulStop}`);
      printHostCleanup(removed.hostCleanup, print);
    }
    await removeHerdrSockets(plan.herdrSockets ?? [], check, print);
    await clearTunnelStrays({ platform: context.platform, config: plan.tunnelConfig, tunnelConfigPath: plan.paths.tunnelConfigPath, programs: [], launchers: recordedTunnelLaunchers(plan.record),
      targets: [...plan.services.map((service) => service.target), ...Object.values(plan.record.services).map((saved) => saved.target)],
      ...(context.tunnelStrays === undefined ? {} : { sweep: context.tunnelStrays }), print });
    for (const link of plan.producerKeys) {
      await check(link.path);
      if (!await removeProducerKeyLink(link, print)) plan.problems.push(`producer deploy key changed: ${link.path}`);
    }
    // After the connector stopped, so its key record no longer changes; before any gateway object or state file goes.
    await context.keeping?.save();
    const beforeGateway = plan.problems.length;
    await removeBalancers(plan, context, reportedDockerLeftovers);
    // Stop before any file goes, so the rerun that finishes the balancers can still read config and keys.
    if (plan.problems.length > beforeGateway) stopOnProblems(plan, print);
    await eraseVaults(plan.state, plan.paths.cairnState, context.platform, context.eraseVaultEntries, print);
    for (const path of removablePaths(plan)) { await check(path); await removeArtifact(path, print, artifactKind(plan, path)); }
    stopOnProblems(plan, print);
    if (plan.recordValid && !keepOwnershipThroughReplay(plan.record.member) && await entryAt(plan.paths.recordPath) !== undefined) {
      await check(plan.paths.recordPath);
      await removeArtifact(plan.paths.recordPath, print, "file");
    }
    // The agent CLIs' entries go before the bootstrap tools, whose Node an npm-installed CLI may run on.
    await removeMcp(plan.mcp, print, plan.retained);
    await applyHerdrSigning(plan.herdrSigning, print);
    await removeKnownHostsLine(plan.knownHosts, print, plan.retained);
    await applyBootstrap(plan.bootstrap, bootstrapAdapters(plan, context), print);
    await applyNamedState(plan, context);
  });
  return registryConfirmed;
}

/** The present gateway and the moved ones; a moved one's lines name its Docker, or two volumes of one name look alike. */
function gatewaysOf(plan: UninstallPlan, context: UninstallContext) {
  const unnamed = (line: string) => line;
  return [{ gateway: plan.gateway, docker: context.docker, named: unnamed }, ...(plan.keptGateways ?? []).map((kept) => {
    const address = ownAddress(kept.docker) ?? (ownAddress(context.docker) === undefined ? undefined : "this machine's Docker");
    const named = address === undefined ? unnamed : (line: string) => line.includes(address) ? line : `${line.replace(/\.$/u, "")} on ${address}.`;
    return { ...kept, named };
  })];
}

// An unrecorded container still holds its volume, so it goes before the recorded balancers.
async function removeBalancers(plan: UninstallPlan, context: UninstallContext, reportedDockerLeftovers: Set<string> | undefined): Promise<void> {
  const gateways = gatewaysOf(plan, context);
  const resources = gateways.flatMap(({ gateway }) => gateway?.resources ?? []);
  if (resources.some((resource) => resource.created)) {
    const loaded = await loadReceipt(context.environment, context.platform, plan.record.receiptPath, plan.record.retainedReplayComplete);
    const recorded = new Set(resources.flatMap((resource) => resource.kind === "container" && (resource.containerId !== undefined || !resource.created) ? [resource.name] : []));
    for (const entry of loaded.receipt?.entries ?? []) if (entry.kind === "docker" && staying(context.keeping, entry.object, entry.name)) recorded.add(entry.name);
    await removeReceiptContainers(loaded, recorded, context.docker, context.print, (line) => plan.problems.push(line));
  }
  for (const { gateway, docker, named } of gateways) {
    const problems: string[] = [];
    await removeGateway(gateway, docker, (line) => context.print(named(line)), problems, reportedDockerLeftovers, plan.paths.recordPath);
    plan.problems.push(...problems.map(named));
  }
}

// A stopped Herdr leaves both sockets behind, and the next install's socket check reads them.
async function removeHerdrSockets(paths: readonly string[], check: (path: string) => Promise<void>, print: (line: string) => void): Promise<void> {
  for (const path of paths) {
    const state = await removeOwnedSocket(path, check);
    if (state === "stale") print(`Removed stale Herdr socket ${path}.`);
    else if (state !== "absent") print(`Left ${path}: ${state === "live" ? "a server still answers on it" : state === "other" ? "not a Herdr socket" : "could not check it"}.`);
  }
}

/** Only a socket entry of this user reaches the removal guard; an entry that turned absent, foreign or unreadable since preflight is kept. */
async function removeOwnedSocket(path: string, check: (path: string) => Promise<void>): Promise<HerdrSocketState> {
  const entry = await herdrSocketEntry(path);
  if (typeof entry === "string") return entry;
  await check(path);
  return removeStaleHerdrSocket(path);
}

/** Keep unresolved helper records and MCP state a Claude entry may still use. */
async function applyNamedState(plan: UninstallPlan, context: UninstallContext): Promise<void> {
  const state = mcpSafeState(plan.state, plan.mcp, context.platform, plan.paths.cairnState, plan.paths.home);
  const root = bootstrapRoot(context.environment, context.platform);
  if (root !== undefined && (plan.bootstrap?.unresolvedHelpers.length ?? 0) > 0) state.remove.splice(0, state.remove.length, ...state.remove.filter((path) => path !== join(root, HELPER_RECORD)));
  const released = await releaseStoppedRunIndexLock(resolveCorpusSyncPaths(context.environment), plan.retained);
  if (released !== undefined) context.print(released);
  await applyState(splitAtLock(state, plan.paths.lockPath)[0], plan.protectedRoots, context.print, state.folders, plan.retained);
}

function bootstrapAdapters(plan: UninstallPlan, context: UninstallContext) {
  return { git: context.git, userPath: context.userPath, protectedRoots: plan.protectedRoots, retained: plan.retained };
}

function stopOnProblems(plan: UninstallPlan, print: (line: string) => void): void {
  if (plan.problems.length === 0) return;
  plan.problems.forEach(print);
  print(`Left ${plan.paths.recordPath}: uninstall is incomplete.`);
  throw new Error("some artifacts or ownership could not be accounted for");
}

function keepOwnershipThroughReplay(member: UninstallPlan["record"]["member"]): boolean {
  return member?.retainedAdmission !== undefined || member?.externalHerdr !== undefined;
}

async function authorizeServiceRemoval(manager: ServiceManager, services: UninstallPlan["services"]): Promise<void> {
  if (manager.preflight === undefined) return;
  for (const { target, definitions } of services) {
    const problem = await manager.preflight(target, definitions);
    if (problem !== undefined) throw new Error(problem);
  }
}

/** Windows retires its install lock after local cleanup. On macOS the caller holds both locks through replay. */
async function underInstallLock(initial: UninstallPlan, context: UninstallContext, manager: ServiceManager, receiptPaths: readonly string[],
  prepare: (plan: UninstallPlan) => Promise<ReplayContext | undefined>, lockedReplay?: PlannedReplay): Promise<{
    confirmed: boolean; plan: UninstallPlan; replay: ReplayContext; receipt?: { code: number; kept: boolean };
  } | undefined> {
  const attempt = lockedReplay !== undefined ? undefined : await tryTakeRunLock(initial.paths.lockPath, "cairn uninstall");
  if (attempt !== undefined && attempt.kind !== "held") throw new Error(`cannot take install lock: ${attempt.kind}`);
  let plan: UninstallPlan;
  let replay: ReplayContext;
  let registryConfirmed = true;
  let receipt: { code: number; kept: boolean } | undefined;
  try {
    await requireNoMemberHandoff(context.environment);
    plan = lockedReplay !== undefined ? initial : await planUninstall(context, manager, receiptPaths);
    await authorizeServiceRemoval(manager, plan.services);
    const prepared = await prepare(plan);
    if (prepared === undefined) return undefined;
    replay = prepared;
    if (plan.stateOnly) {
      plan.left.forEach(context.print);
      printKept(plan.state, context);
      await context.keeping?.save();
      await removeBalancers(plan, context, replay.reportedDockerLeftovers);
      if (plan.problems.length > 0) { plan.problems.forEach(context.print); throw new Error("balancer removal unconfirmed; nothing else removed"); }
      await eraseVaults(plan.state, plan.paths.cairnState, context.platform, context.eraseVaultEntries, context.print);
      await removeMcp(plan.mcp, context.print, plan.retained);
      await applyHerdrSigning(plan.herdrSigning, context.print);
      await removeKnownHostsLine(plan.knownHosts, context.print, plan.retained);
      await applyBootstrap(plan.bootstrap, bootstrapAdapters(plan, context), context.print);
      await applyNamedState(plan, context);
    } else {
      registryConfirmed = await applyPlan(plan, manager, context, replay.reportedDockerLeftovers);
      if (plan.record.member !== undefined) context.print("Local uninstall completed.");
      if (registryConfirmed && plan.mcp.unconfirmed.length === 0 && keepOwnershipThroughReplay(plan.record.member)) {
        // A retry still needs the record until the receipt has finished removing its artifacts.
        const currentReceipt = await loadReceipt(context.environment, context.platform, plan.record.receiptPath, plan.record.retainedReplayComplete);
        receipt = await finishReceipt(currentReceipt, plan, context, replay, async () => {
          if (plan.record.retainedReplayComplete !== true) await writeInstallRecord(plan.paths.recordPath, { ...plan.record, retainedReplayComplete: true });
        }, lockedReplay);
        if (receipt.code === 0) {
          await (await removalGuard(plan.protectedRoots, plan.retained))(plan.paths.recordPath);
          await removeArtifact(plan.paths.recordPath, context.print, "file");
        }
      }
    }
  } finally { attempt?.lock.release(); }
  await applyState(splitAtLock(plan.state, plan.paths.lockPath)[1], plan.protectedRoots, context.print, plan.state.folders, plan.retained);
  return { confirmed: [reportMcp(plan.mcp, context.print), reportHerdrSigning(plan.herdrSigning, context.print), registryConfirmed].every(Boolean),
    plan, replay, ...(receipt === undefined ? {} : { receipt }) };
}

/** Nothing to remove, or only things to remove by hand; 1 when an agent CLI could not be accounted for. */
function printNothingLeft(plan: UninstallPlan, context: UninstallContext, confirmed: boolean): number {
  if (plan.nothingToRemove) context.print("Nothing to remove.");
  plan.left.forEach(context.print);
  plan.cloudflare.forEach(context.print);
  for (const kept of plan.state.kept) if (!kept.listed && (confirmed || kept.volume === undefined)) context.print(keptLine(kept, context.platform));
  if (!confirmed) previewHeld(plan.state, context.print);
  if (plan.namedOnly) context.print("Nothing else to remove; remove the items above by hand.");
  return [reportMcp(plan.mcp, context.print), reportHerdrSigning(plan.herdrSigning, context.print)].every(Boolean) ? 0 : 1;
}

/** After the locked apply: start the after-exit removal, or name the bootstrap folders when the registry or an agent CLI is unconfirmed. */
async function finishApplied(plan: UninstallPlan, registryConfirmed: boolean, context: UninstallContext): Promise<number> {
  if (!registryConfirmed) { printKept(plan.state, context, true); return 1; }
  await removeAfterExit(plan, context);
  context.print("Cairn uninstall completed.");
  return 0;
}

/** A rerun whose only work left is the bootstrap folders this uninstall runs from: preview them, or start their removal. */
async function onlyAfterExit(plan: UninstallPlan, confirmed: boolean, context: UninstallContext, removal: Removal): Promise<number> {
  plan.left.forEach(context.print);
  printKept(plan.state, context);
  if (confirmed) removal.plan = plan;
  else {
    previewHeld(plan.state, context.print);
    plan.cloudflare.forEach(context.print);
  }
  // A rerun must still find the bootstrap's Node while an agent CLI's MCP entry is unaccounted for.
  if (!reportMcp(plan.mcp, context.print)) { printKept(plan.state, context, true); return 1; }
  if (!confirmed) {
    await printAfterExitPreview(plan, context.print);
    context.print("Uninstall requires --yes; no changes made.");
    return 1;
  }
  await removeAfterExit(plan, context);
  context.print("Cairn uninstall completed.");
  return 0;
}

/** What today's plan already covers, so the receipt replay neither repeats nor undoes it. */
async function replayBase(plan: UninstallPlan, context: UninstallContext): Promise<ReplayBase> {
  const bootstrap = bootstrapPaths(context.environment, context.platform, plan.paths.home);
  const protectedRoots = keepOwnershipThroughReplay(plan.record.member)
    ? [...plan.protectedRoots, plan.paths.recordPath, plan.paths.lockPath, ...Object.values(installLockDiagnosticPaths(plan.paths.lockPath)),
      ...splitAtLock(plan.state, plan.paths.lockPath)[1].filter(path => path.startsWith(plan.paths.lockPath))]
    : plan.protectedRoots;
  const gateways = [plan.gateway, ...plan.keptGateways?.map(({ gateway }) => gateway) ?? []];
  const geminiImage = gateways.map((gateway) => recordedGeminiImage(gateway)).find((image) => image !== undefined);
  return { ...(plan.receiptOnly ? { receiptOnly: true } : {}), protectedRoots, retained: plan.retained, personal: plan.personal === undefined ? undefined : personalPaths(plan.personal, plan.state.kept), kept: plan.state.kept, planned: [...plan.state.remove, ...removablePaths(plan), plan.paths.recordPath],
    roots: replayRoots(plan.paths.home, plan.paths.configHome, plan.paths.stateHome, bootstrapRoot(context.environment, context.platform)),
    deletedKeyIds: plan.deployKeys.map((key) => key.id), retainedDeployKeyIds: plan.retainedDeployKeyIds, corpusRemote: plan.corpusRemote,
    host: plan.record.member === undefined, knownHostsLine: plan.knownHosts === undefined ? undefined : { path: plan.knownHosts.path, line: plan.knownHosts.line },
    recordedDocker: gateways.flatMap((gateway) => gateway?.resources ?? []),
    ...(geminiImage === undefined ? {} : { recordedGeminiImage: geminiImage }),
    knownServices: [...Object.keys(plan.record.services), ...plan.record.corpusSyncService === undefined ? [] : [serviceName(plan.record.corpusSyncService.target)]],
    bootstrapRoot: bootstrapRoot(context.environment, context.platform),
    launchers: bootstrap === undefined ? undefined : { folder: bootstrap.bin, owned: await ownedLaunchers(bootstrap.tools, context.platform) } };
}

function windowsWslHolder(context: UninstallContext) {
  const holder = { environment: context.environment, platform: context.platform, architecture: process.arch };
  const taskRunner = createSetupCommandRunner(uninstallCommandContext());
  return { spec: () => wslHolderSpec(holder), manager: (folder?: string) => createWslHolderManager(holder, taskRunner, undefined, folder),
    run: (program: string, args: readonly string[], signal?: AbortSignal) => runUninstallTool(program, args, undefined, { closeStdin: true }, "local", signal) };
}

function replayContext(context: UninstallContext, removeAgentClis: boolean, interactive: boolean): ReplayContext {
  const launchd = context.platform !== "darwin" ? undefined
    : context.manager ?? createCairnLaunchdManager({ agentsDirectory: context.agentsDirectory ?? `${context.environment.HOME}/Library/LaunchAgents`, runTool: createSetupCommandRunner(uninstallCommandContext()) });
  return { environment: context.environment, platform: context.platform, print: context.print, launchd, docker: context.docker,
    ...(context.platform !== "win32" ? {} : { windowsHolder: () => {
      const holder = windowsWslHolder(context);
      return { manager: context.manager ?? holder.manager(), spec: holder.spec() };
    } }),
    reportedDockerLeftovers: new Set(), keeping: context.keeping,
    git: context.git, userPath: context.userPath, userEnvironment: context.userEnvironment, progress: context.progress, phases: context.phases, signal: context.signal,
    ...(context.clock === undefined ? {} : { clock: context.clock }),
    github: context.github, removeAgentClis, ask: interactive ? context.ask : undefined };
}

/**
 * Runs the receipt's phases after today's uninstall and reports the whole run; the receipt goes last, and only when every phase
 * finished. `kept` is true when the receipt stays for a rerun, which then still needs the bootstrap's tools.
 */
type PlannedReplay = { base: ReplayBase; planned: ReplayPlan };
function planReceipt(loaded: LoadedReceipt, plan: UninstallPlan, context: UninstallContext, replay: ReplayContext): Promise<PlannedReplay> {
  return installWait(context, "Planning receipt replay", context.clock ?? admissionClock, async () => {
    const base = await replayBase(plan, context);
    return { base, planned: await planReplay(loaded, base, replay) };
  });
}

async function finishReceipt(loaded: LoadedReceipt, plan: UninstallPlan, context: UninstallContext, replay: ReplayContext, beforeRemoval?: () => Promise<void>,
  lockedReplay?: PlannedReplay): Promise<{ code: number; kept: boolean }> {
  const { base, planned } = lockedReplay ?? await planReceipt(loaded, plan, context, replay);
  const finished = loaded.receipt === undefined ? true : await applyReplay(planned, base, replay);
  if (finished && loaded.problems.length === 0) await beforeRemoval?.();
  const removed = finished && (beforeRemoval === undefined || loaded.problems.length === 0) ? await installWait(context, "Removing uninstall receipt", context.clock ?? admissionClock,
    () => removeReceipt(loaded, base.protectedRoots, context.print, base.retained), removed => removed) : false;
  if (!finished && loaded.path !== undefined) context.print(`Kept ${loaded.path}: uninstall is incomplete; rerun it.`);
  loaded.problems.forEach(context.print);
  if (!removed || loaded.problems.length > 0) context.print("Cairn uninstall finished with problems; see the lines above.");
  return { code: !removed || loaded.problems.length > 0 ? 1 : 0, kept: !removed };
}

/** libuv's Windows UV_FS_O_EXLOCK (uv/win.h), which Node does not export: open with no sharing. */
const WINDOWS_EXCLUSIVE_OPEN = 0x10000000;

/** On Windows an exclusive open fails with EBUSY while any other process has the file open. */
async function heldOpen(path: string): Promise<boolean> {
  try { await (await open(path, constants.O_RDONLY | WINDOWS_EXCLUSIVE_OPEN)).close(); return false; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EBUSY") return true;
    if (code === "ENOENT") return false;
    throw error;
  }
}

/** A missing cache folder holds nothing; any other read failure stops the uninstall before it changes anything. */
async function cacheEntries(folder: string) {
  try { return await readdir(folder, { recursive: true, withFileTypes: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** The cache files an agent app's running cairn-corpus server holds open, which Windows cannot delete (CAI-3724). */
async function heldCacheFiles(plan: UninstallPlan, context: UninstallContext): Promise<string[]> {
  if (context.platform !== "win32") return [];
  const entries = await cacheEntries(cacheFolder(plan.paths.home));
  const held: string[] = [];
  for (const entry of entries) if (entry.isFile() && await (context.heldOpen ?? heldOpen)(join(entry.parentPath, entry.name))) held.push(join(entry.parentPath, entry.name));
  return held;
}

const UNINSTALL_FLAGS: ReadonlySet<string> = new Set(["--yes", "--remove-agent-clis", KEEP_OPTION]);

// The connector's reader can hold the cache open until its Windows task job exits.
async function stopWindowsServices(plan: UninstallPlan, manager: ServiceManager, context: UninstallContext): Promise<void> {
  if (context.platform !== "win32") return;
  const windows = manager as ReturnType<typeof createWindowsTaskServiceManager>;
  for (const { target, definitions } of plan.services) {
    const name = serviceName(target);
    try {
      await checkWindowsOwnership(manager, target, definitions);
      if (typeof windows.stop !== "function") throw new Error("stop unavailable");
      const stopped = await windows.stop(target, definitions);
      if (stopped.outcome !== "stopped") throw new Error(stopped.message);
      if (stopped.gracefulStop !== undefined) context.print(`Warning: ${name}: ${stopped.gracefulStop}`);
      const actual = await manager.inspect(target);
      if (actual.status !== "present" || actual.loaded || actual.running) throw new Error("stop unconfirmed");
    } catch (cause) {
      throw new Error(`Could not stop service ${name}`, { cause });
    }
  }
}

/** An unreadable authority admits no panel, so only a readable one with a live owner holds the uninstall. */
async function reviewPanelsRunning(home: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform === "win32") return false;
  let admission;
  try {
    const { installedAdmissionDirectory, ReviewAdmission } = await import("@cairn/critic-harness");
    admission = await ReviewAdmission.open(installedAdmissionDirectory(home));
  }
  catch { return false; }
  // A held launch lock means a start is in progress, so it counts as running.
  try { return admission.hasLivePanels(); } catch { return true; } finally { admission.close(); }
}

async function prepareUninstall(plan: UninstallPlan, manager: ServiceManager, context: UninstallContext, loaded: LoadedReceipt,
  removeAgentClis: boolean, interactive: boolean, removal: Removal): Promise<ReplayContext | undefined> {
  const takeover = classifyKeptTakeover(null, plan.record);
  if (takeover.kind === "retiring") await removeKeptRetirement(keptRetirementPath(plan.paths.home, takeover.marker.digest), context.platform);
  if (plan.receiptOnly) return replayContext(context, false, interactive);
  if (keepOwnershipThroughReplay(plan.record.member)) {
    const current = await loadReceipt(context.environment, context.platform, plan.record.receiptPath, plan.record.retainedReplayComplete);
    if (current.problems.length > 0 || current.receipt === undefined && !plan.record.retainedReplayComplete) {
      current.problems.forEach(context.print);
      context.print("Cannot verify the adopted member receipt.");
      return undefined;
    }
  }
  const preStopped = context.platform === "win32" && plan.record.member === undefined;
  if (preStopped) {
    await restoreHerdrSetting(plan, context);
    await stopWindowsServices(plan, manager, context);
  }
  const held = await heldCacheFiles(plan, context);
  if (held.length > 0) {
    held.forEach((path) => context.print(`In use by another program: ${path}`));
    context.print("Cairn was not removed. Close Claude, Codex, Gemini and the ChatGPT app, then rerun.");
    if (preStopped) context.print("Cairn is stopped.");
    return undefined;
  }
  if (await reviewPanelsRunning(plan.paths.home, context.platform)) {
    context.print("Nothing removed. A review panel is running; rerun when it finishes.");
    return undefined;
  }
  await plan.verifyPublisher?.();
  removal.plan = plan;
  await stopUninstallMux(context.environment, context.platform, context.print, context.muxTools, context.muxNow);
  const replay = replayContext(context, removeAgentClis, interactive);
  await removeRecordedWindowsHolder(loaded, replay, plan.retained);
  return replay;
}

/** Only the known flags, each at most once. */
const usageValid = (argumentsList: readonly string[]) => argumentsList.every((argument) => UNINSTALL_FLAGS.has(argument)) && new Set(argumentsList).size === argumentsList.length;

/** Nothing for today's uninstall or the receipt to do: the idle preview or after-exit start, then the receipt's own lines. */
async function idleWithoutReplay(initial: UninstallPlan, loaded: LoadedReceipt, preview: ReplayPlan, confirmed: boolean, removeAgentClis: boolean,
  context: UninstallContext, removal: Removal): Promise<number> {
  const code = initial.state.afterExit === undefined ? printNothingLeft(initial, context, removal.plan !== undefined) : await (confirmed ? onlyAfterExit(initial, confirmed, context, removal)
    : installWait(context, "Previewing uninstall", context.clock ?? admissionClock, () => onlyAfterExit(initial, confirmed, context, removal), code => code === 0));
  if (!confirmed) {
    [...previewReplay(preview, removeAgentClis), ...loaded.problems].forEach(context.print);
    return loaded.problems.length > 0 ? 1 : code;
  }
  return Math.max(code, (await finishReceipt(loaded, initial, context, replayContext(context, removeAgentClis, false))).code);
}

/** Only the receipt has work: replay it, report agent CLIs and signing, then start the after-exit removal unless the receipt was kept. */
async function idleReplay(initial: UninstallPlan, loaded: LoadedReceipt, context: UninstallContext, replay: ReplayContext, lockedReplay?: PlannedReplay): Promise<number> {
  initial.left.forEach(context.print);
  printKept(initial.state, context);
  const { code, kept } = await finishReceipt(loaded, initial, context, replay, undefined, lockedReplay);
  // As on the full path, an agent CLI or keychain left unchecked keeps the bootstrap tools for the rerun.
  if (![reportMcp(initial.mcp, context.print), reportHerdrSigning(initial.herdrSigning, context.print)].every(Boolean)) { printKept(initial.state, context, true); return 1; }
  if (initial.state.afterExit !== undefined && !kept) await removeAfterExit(initial, context);
  if (initial.namedOnly) context.print("Nothing else to remove; remove the items above by hand.");
  else if (code === 0) context.print("Cairn uninstall completed.");
  return code;
}

/** The preview, then the terminal question; false when the answer is not yes, or there is no terminal to ask. */
async function askToUninstall(initial: UninstallPlan, preview: ReplayPlan, loaded: LoadedReceipt, removeAgentClis: boolean, context: UninstallContext): Promise<boolean> {
  await installWait(context, "Previewing uninstall", context.clock ?? admissionClock,
    () => printPreview(initial, context, preview, [...previewReplay(preview, removeAgentClis), ...loaded.problems], context.ask === undefined));
  if (context.ask === undefined) return false;
  if (await context.ask("Uninstall now? [y/N] ")) return true;
  context.print("No changes made.");
  return false;
}

export async function runUninstallCommand(argumentsList: readonly string[], context: UninstallContext): Promise<number> {
  context = { ...context, removeAgentClis: argumentsList.includes("--remove-agent-clis") };
  const path = join(tmpdir(), `cairn-uninstall-${randomUUID()}.jsonl`);
  let attempted = false;
  try {
    return await withOutsideCommands(context, () => withUninstallCommandContext(context,
      () => withLoggedServiceCommands(uninstallCommandContext(), () => settled(context, (removal, locks) => uninstallWithCommands(argumentsList, context, removal, locks)))),
      { path, recordReceipt: false, report: message => { attempted = true; context.print(message); } });
  } finally {
    const written = await lstat(path).then(entry => entry.isFile(), () => false);
    context.print(written ? `Command log: ${path}` : `Command log: none (${attempted ? "log could not be written" : "no commands ran"})`);
  }
}

function allowedUninstall(plan: UninstallPlan, context: UninstallContext): boolean {
  if (plan.nothingToRemove || plan.namedOnly || plan.recordValid || plan.stateOnly) return true;
  plan.left.forEach(context.print);
  plan.cloudflare.forEach(context.print);
  plan.problems.forEach(context.print);
  return false;
}

async function confirmUninstall({ initial, loaded, preview }: { initial: UninstallPlan; loaded: LoadedReceipt; preview: ReplayPlan }, context: UninstallContext,
  confirmed: boolean, removeAgentClis: boolean): Promise<number | undefined> {
  const idle = (initial.nothingToRemove || initial.namedOnly) && !replayWork(preview) && classifyKeptTakeover(null, initial.record).kind !== "retiring";
  if (idle && (!confirmed || loaded.receipt === undefined && initial.state.afterExit === undefined)) {
    const code = await idleWithoutReplay(initial, loaded, preview, false, removeAgentClis, context, confirmed ? { plan: initial } : {});
    await printKeptAndLost(initial, context, preview);
    return code;
  }
  if (!confirmed && !await askToUninstall(initial, preview, loaded, removeAgentClis, context)) return 1;
  if (!allowedUninstall(initial, context)) return 1;
  return undefined;
}

async function takeMacUninstallLocks(context: UninstallContext): Promise<(() => void) | undefined> {
  if (context.platform !== "darwin") return undefined;
  const paths = resolveHostInstallPaths(context.environment, "");
  const setupPath = resolveSetupLockPath(context.environment);
  const { protectedRoots } = loginRoots(context.environment, paths);
  await qualifyFile(setupPath, protectedRoots);
  await qualifyFile(paths.lockPath, protectedRoots);
  const setup = await tryTakeRunLock(setupPath);
  if (setup.kind !== "held") throw new Error(`${setup.kind === "busy" ? "install-running" : `cannot take setup lock: ${setup.kind}`}`);
  try {
    await protectInstallLock(setupPath);
    const install = await tryTakeRunLock(paths.lockPath, "cairn uninstall");
    if (install.kind !== "held") throw new Error(`${install.kind === "busy" ? "install-running" : `cannot take install lock: ${install.kind}`}`);
    try { await protectInstallLock(paths.lockPath); }
    catch (error) { install.lock.release(); throw error; }
    return () => { try { install.lock.release(); } finally { setup.lock.release(); } };
  } catch (error) {
    setup.lock.release();
    throw error;
  }
}

type UninstallLocks = { release?: (() => void) | undefined };

/** Settles what a begun removal left before `run`'s own locks, taken only on macOS, are released; `run` prints its own failure and returns the exit code. */
async function settled(context: UninstallContext, run: (removal: Removal, locks: UninstallLocks) => Promise<number>): Promise<number> {
  const removal: Removal = {}, locks: UninstallLocks = {};
  try {
    const code = await run(removal, locks);
    const settledCode = await settleCodexLogins(removal, context) ? code : 1;
    removal.keeping?.closing().forEach(context.print);
    return settledCode;
  } finally {
    try { removal.plan?.cloudflare.forEach(context.print); }
    finally { locks.release?.(); }
  }
}

/** Everything read before the first change, and what stays of the gateways. */
async function discoverUninstall(argumentsList: readonly string[], context: UninstallContext) {
  const paths = resolveHostInstallPaths(context.environment, "");
  const record = await readInstallRecord(paths.recordPath, []);
  const orphan = await orphanedKeptRetirement(paths.home, record);
  if (orphan !== undefined) return { refusal: `Nothing removed. ${orphan}` };
  // Read in full before anything changes; today's uninstall then runs as before, and the replay follows it.
  const defaultReceipt = await loadReceipt(context.environment, context.platform, undefined);
  // A CLI-only receipt cannot see what setup or a host install recorded, so any other run or a recorded service needs the full uninstall (CAI-6375).
  const runs = defaultReceipt.receipt?.runs ?? [];
  const receiptOnly = runs.length > 0 && runs.every(({ writer }) => writer === CLI_ONLY_RECEIPT_WRITER) && Object.keys(record.services).length === 0
    && classifyKeptTakeover(null, record).kind !== "retiring";
  const loaded = receiptOnly && defaultReceipt.receipt !== undefined
    ? { ...defaultReceipt, receipt: { ...defaultReceipt.receipt, entries: defaultReceipt.receipt.entries.filter(entry => entry.writer === CLI_ONLY_RECEIPT_WRITER && ["file", "folder", "line"].includes(entry.kind)) } }
    : record.receiptPath === undefined ? defaultReceipt : await loadReceipt(context.environment, context.platform, record.receiptPath, record.retainedReplayComplete);
  const runTool = createSetupCommandRunner(uninstallCommandContext());
  const manager = context.manager ?? (context.platform === "win32"
    ? routeWindowsUninstallServices(record.corpusSyncService,
      createWindowsTaskServiceManager({ launcherDirectory: win32.join(paths.cairnState, "launchers"), runTool }),
      createCorpusSyncWindowsServiceManager(context.environment, { runTool }))
    : createCairnLaunchdManager({ agentsDirectory: context.agentsDirectory ?? `${context.environment.HOME}/Library/LaunchAgents`, runTool }));
  const receiptPaths = (loaded.receipt?.entries ?? []).flatMap((entry) =>
    (entry.kind === "file" || entry.kind === "folder") && entry.ownership === "created" ? [entry.path] : []);
  const wsl = context.platform === "win32" ? windowsWslHolder(context) : undefined;
  const decided = await decideKeeping({ requested: argumentsList.includes(KEEP_OPTION), home: paths.home, cairnState: paths.cairnState, configPath: paths.configPath,
    platform: context.platform, record, receipt: loaded.receipt?.entries ?? [], docker: context.docker, address: ownAddress(context.docker), environment: context.environment,
    wsl: wsl === undefined ? undefined : { ...wsl, program: () => wsl.spec().program } });
  if ("refusal" in decided) return decided;
  context = { ...context, keeping: decided.keeping };
  const initial = receiptOnly ? planReceiptOnlyUninstall(context) : await planUninstall(context, manager, receiptPaths);
  return { loaded, manager, receiptPaths, initial, record, paths, keeping: decided.keeping };
}

/** The Docker engines that hold a gateway of this machine, by its record, or by its state when there is no record. */
async function gatewayEvidence(record: Awaited<ReturnType<typeof readInstallRecord>>, cairnState: string, plan: UninstallPlan, context: UninstallContext) {
  const moved = (plan.keptGateways ?? []).map(({ gateway, docker }) => {
    const address = ownAddress(docker);
    return { resources: gateway.resources, docker, address, entries: [`the "movedGateways" entry ${address === undefined ? "without an address" : `for ${address}`}`] };
  });
  const recordless = record.modelGateway === undefined && record.movedGateways === undefined && !plan.recordValid;
  const state: string[] = [];
  if (recordless) for (const path of [teamClaudeCaPath(cairnState), join(cairnState, "connector", "gateway-keys")]) if (await entryAt(path) !== undefined) state.push(path);
  const address = ownAddress(context.docker);
  // A moved entry at the present Docker's address is read as part of the present gateway.
  const here = record.movedGateways?.some((entry) => entry.dockerHost === address) === true;
  const entries = [...record.modelGateway === undefined ? [] : ['"modelGateway"'],
    ...record.modelGateway !== undefined && here ? [`the "movedGateways" entry ${address === undefined ? "without an address" : `for ${address}`}`] : []];
  const present = record.modelGateway?.resources ?? (state.length > 0 ? [] : undefined);
  return { state, engines: [{ resources: present, docker: context.docker, address, entries }, ...moved] };
}

type Discovered = Exclude<Awaited<ReturnType<typeof discoverUninstall>>, { refusal: string }>;
type Confirmed = Readonly<Pick<Discovered, "initial" | "loaded" | "manager" | "receiptPaths"> & { receiptPlan: Awaited<ReturnType<typeof planReceipt>>; locked: boolean; confirmed: boolean; removeAgentClis: boolean }>;

/** Every change, once the person said yes and every Docker answered. */
async function removeInstalled(args: Confirmed, context: UninstallContext, removal: Removal): Promise<number> {
  const { initial, loaded, manager, receiptPaths, receiptPlan, locked, removeAgentClis } = args;
  const preview = receiptPlan.planned;
  const lockedReplay = locked ? receiptPlan : undefined;
  const interactive = !args.confirmed;
  const nowIdle = classifyKeptTakeover(null, initial.record).kind !== "retiring" && (initial.receiptOnly ?? (initial.nothingToRemove || initial.namedOnly));
  if (nowIdle && loaded.receipt === undefined && !replayWork(preview)) return await idleWithoutReplay(initial, loaded, preview, true, removeAgentClis, context, removal);
  const prepare = (plan: UninstallPlan) => installWait(context, "Preparing uninstall", context.clock ?? admissionClock,
    () => prepareUninstall(plan, manager, context, loaded, removeAgentClis, interactive, removal), replay => replay !== undefined);
  if (nowIdle) {
    const replay = await prepare(initial);
    return replay === undefined ? 1 : await idleReplay(initial, loaded, context, replay, lockedReplay);
  }
  const apply = () => underInstallLock(initial, context, manager, receiptPaths,
    plan => prepareUninstall(plan, manager, context, loaded, removeAgentClis, interactive, removal), lockedReplay);
  const applied = initial.record.member === undefined
    ? await installWait(context, "Removing Cairn artifacts", context.clock ?? admissionClock, apply, result => result?.confirmed === true)
    : await apply();
  if (applied === undefined) return 1;
  const { confirmed: registryConfirmed, plan, replay } = applied;
  if (!registryConfirmed) { printKept(plan.state, context, true); return 1; }
  const { code, kept } = applied.receipt ?? await finishReceipt(loaded, plan, context, replay, undefined, lockedReplay);
  if (code === 0) return await finishApplied(plan, registryConfirmed, context);
  if (!kept) await removeAfterExit(plan, context);
  return code;
}

async function uninstallWithCommands(argumentsList: readonly string[], context: UninstallContext, removal: Removal, locks: UninstallLocks): Promise<number> {
  if (!usageValid(argumentsList)) { context.print(UNINSTALL_USAGE); return 2; }
  const confirmed = argumentsList.includes("--yes");
  const removeAgentClis = context.removeAgentClis === true;
  if (!["darwin", "win32"].includes(context.platform)) {
    context.print("Linux uninstall refuses before changing anything; host installation is unqualified.");
    return 1;
  }
  try {
    await requireNoMemberHandoff(context.environment);
    if (confirmed || context.ask !== undefined) locks.release = await takeMacUninstallLocks(context);
    if (locks.release !== undefined) await requireNoMemberHandoff(context.environment);
    const discovered = await installWait(context, "Discovering uninstall artifacts", context.clock ?? admissionClock, () => discoverUninstall(argumentsList, context));
    if ("refusal" in discovered) { context.print(discovered.refusal); return 1; }
    const { loaded, manager, receiptPaths, initial, record, paths } = discovered;
    context = { ...context, keeping: discovered.keeping };
    if (discovered.keeping !== undefined) removal.keeping = discovered.keeping;
    const receiptPlan = await planReceipt(loaded, initial, context, replayContext(context, removeAgentClis, false));
    const preview = receiptPlan.planned;
    const refused = await confirmUninstall({ initial, loaded, preview }, context, confirmed, removeAgentClis);
    if (refused !== undefined) return refused;
    if (confirmed) {
      initial.cloudflare.forEach(context.print);
      await installWait(context, "Checking what stays", context.clock ?? admissionClock, () => printKeptAndLost(initial, context, preview));
    }
    const unreadable = await installWait(context, "Checking Docker", context.clock ?? admissionClock, async () => {
      const { engines, state } = await gatewayEvidence(record, paths.cairnState, initial, context);
      return unreadableGateways(engines, { record: paths.recordPath, receipt: loaded.receipt?.entries.some((entry) => entry.kind === "docker") === true ? loaded.path : undefined, state,
        receiptAddress: ownAddress(context.docker), config: paths.configPath, environment: context.environment },
        argumentsList.includes(KEEP_OPTION) ? `cairn uninstall ${KEEP_OPTION}` : "cairn uninstall");
    });
    if (unreadable.length > 0) { unreadable.forEach(context.print); return 1; }
    await writeNote(initial.personal, initial.state);
    await removeMemberCodexDefault(paths.recordPath, context.print);
    return await removeInstalled({ initial, loaded, manager, receiptPaths, receiptPlan, locked: locks.release !== undefined, confirmed, removeAgentClis }, context, removal);
  } catch (error) {
    context.print(`Cairn uninstall incomplete: ${error instanceof Error ? error.message : "operation failed"}.`);
    return 1;
  }
}
