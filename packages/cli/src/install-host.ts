import { gatewayClientPorts } from "./fleet-model-gateway.ts";
import { readVerifiedKeptGateways } from "./kept-gateways.ts";
import { finishKeptGateway, planKeptGatewayRestore, restoreKeptGateway } from "./kept-gateway-restore.ts";
import { assertGatewayClientPorts, GatewayPortFailure, managedGatewayOwners } from "./gateway-client-preflight.ts";
import type { RunLock } from "@cairn/host-service";
import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import { isNotificationService } from "./notification-service.ts";
import { loadSpawnRelayKey, requestSpawnReadiness, type SpawnReadiness } from "@cairn/connector";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { CorpusHomePolicyError, preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { randomBytes } from "node:crypto";
import { access, chmod, mkdir, realpath, stat, unlink } from "node:fs/promises";
import { readHerdrSocket } from "./herdr-socket.ts";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { ownershipBefore, type Ownership } from "@cairn/contract/install-receipt";
import { folderBefore, markInstallReceipt, recordInstallWrite, receiptLocation, receiptSite, recordServicePlan } from "./install-receipt-writes.ts";
import { configSchema, MODEL_BALANCER_IDS, readReleaseDigests, readSidecarRuntimeDigest, RETIRED_AGENT_CREDENTIALS_KEY, releaseReadsRegistryV2, resolveFleetStatePath, resolveSpawnRelaySocketPath, SecretValue, type CairnConfig, type ConfigEnvironment, type ReleaseDigests } from "@cairn/contract/config";
import { checkMoveRefusal, installMoveRefusal } from "./install-move-refusal.ts";
import { gatewaysRunOn, HOST_RECORD_FILE_NAME, readGatewayMoveRefusal, readGatewayStanding, readHostStanding, recordFirstHost, hostStandingProblem } from "@cairn/contract/host-record";
import { ConfigPublicationError, inspectExistingConfigFile, readConfigFileSnapshot, serializeConfig, writeConfigFileAtomically, type ConfigFileBaseline, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import {
  expectedHostCompletion, HOST_INSTALL_BUILT_FILES, HOST_INSTALL_SERVICE_PREFIX, hostInstallMode, resolveHostInstallPaths, resolveInstallLockPath, type HostInstallMode,
} from "@cairn/contract/install-config";
import { CONNECTOR_UPLINK_PATH } from "@cairn/contract";
import { fleetModeRecordPath, installFleetModeRecord } from "@cairn/sidecar/registry-install";
import { createWindowsAgentCliResolver, createWindowsTaskServiceManager, readTaskJobProcesses, recordedProgramArguments, resolveAgentCliInLoginShell, serviceName, sweepTunnelStrays, sweepWindowsPublicationTemps, windowsTaskAssetHealthy, type ServiceInspection, type ServiceManager, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import { checkLaunchdServiceChanges, createCairnLaunchdManager } from "./install-launchd.ts";
import { pathRulesFor, restoredRelease } from "./release-paths.ts";
import { definitionRoot, releaseLinkRefusal, type ReleaseLinkPaths } from "./definition-root.ts";
import { LinkedInstall, servedRevisionProblem } from "./install-release-link.ts";
import { installRecordPath, readReleaseLink, type RetentionInputs } from "./release-link.ts";

type OldestLiveStart = RetentionInputs["oldestLiveStart"];
import { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { windowsHostPathProblem } from "./windows-host-config.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { LEGACY_CORPUS_CHANGED } from "./corpus-older-install.ts";
import { preflightLegacyCorpus } from "./corpus-preflight.ts";
import {
  checkCutoverDirectories, checkSecretDirectories, plannedHostMode, planHostConfig, readOptionalText, resolveHostInstallRequest, sweepWriterTemps, validateHostFlags, validateSavedHostValues, verifyCommittedHostConfigs, verifyLegacyHostPlan,
  type ConfigPlan, type HostPaths,
} from "./host-install-config.ts";
import { inspectHostCredential, publishHostCredential } from "./host-install-materials.ts";
import { HostCutoverError, hostCutoverPath, hostCutoverPending, isCutoverService, prepareHostConfigBackup, restoreCutoverConfig, retireLocalHostSignIns, rollbackHostCutover } from "./host-install-cutover.ts";
import { createWindowsConfigWriteOperations, secureWindowsPrivateDirectories, WindowsPrivatePublicationError } from "./windows-private-publication.ts";
import {
  applyServicePlan, digest, HERDR_ADDITION_KEPT, HostServiceFailure, isHerdrService, markApplicationPending, planService, readInstallRecord, savedServiceOwnsDefinitions, serviceOperationLabel, ServiceReplacementBlocked, verifyPlannedAntigravity, waitForServiceRestart, writeInstallRecord,
  ROLLBACK_INPUTS_UNVERIFIED, ROLLBACK_TARGET_INCOMPATIBLE,
  type InstallRecord, type ServicePlan,
} from "./host-install-record.ts";
import { checkHostReadiness, observeMemberRoster } from "./host-install-readiness.ts";
import { hostServiceTarget, notificationHostService, planeConfigDigest, requiredHostServices } from "./host-install-services.ts";
import { keepRunningServices, saveCheckHostState, verifyExpectedHostStateSnapshot } from "./host-state-snapshot.ts";
import { retireNotificationService } from "./host-install-notifications.ts";
import { hostOutage, type HostOutage } from "./host-outage.ts";
import { sidecarReachable } from "./sidecar-reachable.ts";
import { retireHostCorpusSync } from "./host-install-corpus-sync.ts";
import { admissionFrontDoor, completeAdmission, hostAdmissionOptions, withAdmissionBudget, type AdmissionFrontDoor } from "./admission-front-door.ts";
import { inspectOwnedSidecar, ServiceProcessStarting, type TaskProcessReader } from "./admission-service.ts";
import { checkWindowsHerdrPrincipal, checkWindowsInstallerToken } from "./windows-host-principal.ts";
import type { InstallContext, InstallOutcome } from "./install-types.ts";
import { classifyKeptTakeover, keptRetryFields, type CheckedHostInstall, type HerdrResumeIssue } from "./install-shared-types.ts";
import { checkAddedGatewayResources } from "./host-gateway-add-check.ts";
import { chooseGatewayKinds } from "./gateway-kind-selection.ts";
import { readFleetModelGatewayMode } from "@cairn/sidecar/registry-install";
import { cancelGeminiRemoval } from "./model-gateway-record.ts";
import { recordAntigravityRegistration } from "./install-antigravity.ts";
import { AGENT_COMMANDS, NO_AGENT_CLI } from "./installed-agent-commands.ts";
import { addGeminiPage, earlierGatewayPinLines, installModelGateway, stageHostMuseHelper } from "./model-gateway-install.ts";
import { hostGatewayRerunCommand, hostTunnelRerunCommand } from "./install-command.ts";
import { applyThenClearTunnelStrays, TunnelStrayRefusal } from "./tunnel-strays.ts";
import { plannedHerdrUserVariables, reconcileUserVariables } from "./windows-user-environment.ts";
import { checkPlannedHerdrRestart, herdrConsentRefusal, HerdrConsentRequired, herdrRerunHint, herdrRestartCheck, herdrResumeLines, startsHerdr, requireHerdrConsent, serviceRestartProgress, withHerdrResume } from "./install-herdr-lanes.ts";
import { MemberHerdrConfigRecoveryError, memberHerdrRestore, recoverMemberHerdrConfig } from "./member-herdr-restore.ts";
import { connectorWatch, putRestartPairBack, setRestartResume, settleRestartPair } from "./herdr-restart-switch.ts";

import type { HostInstallRequest, ParsedHostInstallRequest, HostInstallContext } from "./install-types.ts";
import { installStep, installWait, timeInstallOperation, type ProgressContext } from "./install-progress.ts";
import { keptHerdrLine, recordedHerdr, savedHerdrProgram } from "./recorded-herdr.ts";
import { refreshWindowsHostLauncher, windowsHostLauncherCurrent } from "./windows-host-launcher.ts";
import { launcherKey, withLauncherLock } from "./launcher-source.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
export type { HostInstallRequest } from "./install-types.ts";

export function hostServiceManager(context: HostInstallContext, paths: HostPaths, resolver: NonNullable<HostInstallContext["resolveCli"]>, launchDaemon?: boolean): ServiceManager {
  if (context.manager !== undefined) return context.manager;
  const commandOptions = context.runTool === undefined ? {} : { runTool: context.runTool };
  return context.platform === "win32"
    ? createWindowsTaskServiceManager({ launcherDirectory: win32.join(paths.cairnState, "launchers"), resolveAgentCli: resolver, clock: context.clock ?? admissionClock, ...commandOptions })
    : createCairnLaunchdManager({ resolveAgentCli: resolver, ...commandOptions }, context.servicePrefix, launchDaemon === true ? "machine" : undefined);
}

type WriteStage = "configuration" | "services";
type PlanStage = WriteStage | "check";
type InstallRefusal = Extract<InstallOutcome, { status: "refused" }>;
type HostInstallAttempt = { install?: LinkedInstall; resumeIssues: HerdrResumeIssue[]; additionKeptBack?: boolean; finishKept?: (() => Promise<void>) | undefined };
type FinishInstall = (outcome: InstallOutcome, lock: RunLock) => Promise<InstallOutcome>;

export function runHostInstall(parsed: "finalize-launcher", supplied: InstallContext): Promise<void>;
export function runHostInstall(parsed: ParsedHostInstallRequest, supplied: InstallContext, stage: "check"): Promise<CheckedHostInstall | InstallRefusal>;
export function runHostInstall(parsed: ParsedHostInstallRequest, supplied: InstallContext, stage?: WriteStage, finish?: FinishInstall): Promise<InstallOutcome>;
export async function runHostInstall(parsed: ParsedHostInstallRequest | "finalize-launcher", supplied: InstallContext, stage: PlanStage = "services", finish?: FinishInstall): Promise<InstallOutcome | CheckedHostInstall | void> {
  if (parsed === "finalize-launcher") return recordLauncherPin({ ...supplied, ...supplied.host });
  const platformRefusal = await hostPlatformRefusal(parsed, supplied);
  if (platformRefusal !== undefined) return platformRefusal;
  try {
    await requireNoMemberHandoff(supplied.environment);
    await preflightCorpusHome(supplied.environment, supplied.platform);
  }
  catch (error) {
    if (error instanceof CorpusHomePolicyError || error instanceof MemberHandoffPending) return { status: "refused", reason: error.message };
    throw error;
  }
  if (!["darwin", "win32"].includes(supplied.platform)) {
    return { status: "refused", reason: "Linux host install refuses before writing: no systemd user smoke of this install through readiness, rerun and foreign-definition refusal was run" };
  }
  const selectedIdentity = await resolveHostInstallRequest(parsed, supplied.environment);
  if ("refused" in selectedIdentity) return { status: "refused", reason: selectedIdentity.refused };
  const request = selectedIdentity.request;
  validateHostFlags(request);
  const servicePrefix = supplied.host?.servicePrefix ?? HOST_INSTALL_SERVICE_PREFIX;
  const environmentProblem = hostEnvironmentProblem(supplied.environment, servicePrefix);
  if (environmentProblem !== undefined) return { status: "refused", reason: environmentProblem };
  const preliminary: HostInstallContext = { ...supplied, ...supplied.host, servicePrefix, checkStagedRelease: stage === "check" };
  const linkRefusal = releaseLinkRefusal(preliminary);
  if (linkRefusal !== undefined) return { status: "refused", reason: `${linkRefusal}; nothing was written` };
  const legacyRefusal = await legacyHostInstallRefusal(preliminary);
  if (legacyRefusal !== undefined) return legacyRefusal;
  const resolver = preliminary.resolveCli ?? (preliminary.platform === "win32" ? createWindowsAgentCliResolver() : resolveAgentCliInLoginShell);
  const paths = resolveHostInstallPaths(preliminary.environment, request.nodeId);
  const writeOperations = hostWriteOperations(preliminary);
  const recordRefusal = (stage === "check" ? await unlessUnsafe(preliminary, request.nodeId, () => checkMoveRefusal(preliminary.environment)) : undefined)
    ?? await hostRecordRefusal(preliminary.environment, preliminary.platform, request.nodeId)
    ?? await hostGatewayRefusal(preliminary.environment, request);
  if (recordRefusal !== undefined) return { status: "refused", reason: recordRefusal };
  const existing = await inspectExistingConfigFile(paths.configPath, writeOperations).catch(catchHostConfigFailure);
  if (existing.status === "refused") return existing;
  if (existing.status === "present" && existing.namesRetiredAgentCredentials) return { status: "refused", reason: `config ${paths.configPath} names ${RETIRED_AGENT_CREDENTIALS_KEY}` };
  const manager = hostServiceManager(preliminary, paths, resolver, request.launchDaemon);
  const context: HostInstallContext = { ...preliminary, resolveCli: resolver, manager,
    ...installAdmissionOptions(preliminary, paths, manager),
    ...(writeOperations === undefined ? {} : { writeOperations }),
  };
  return planOrInstallHost(request, context, paths, manager, stage, finish);
}

async function planOrInstallHost(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, manager: ServiceManager,
  stage: PlanStage, finish?: FinishInstall): Promise<InstallOutcome | CheckedHostInstall> {
  const wait = { progress: context.progress, phases: context.phases, signal: context.signal, print: (line: string) => context.print?.(line) };
  const front = await installWait(wait, "checking admission records", context.clock ?? admissionClock, () => timedHostAdmission(context, paths, manager, "before-lock"), result => result.kind !== "refused");
  if (front.kind === "refused") return { status: "refused", reason: front.reason };
  const preflight = await installWait(wait, "checking release and programs", context.clock ?? admissionClock, () => preflightHost(request, context, paths), result => !("status" in result));
  if ("status" in preflight) return preflight;
  const pureProblems = preflight.programs;
  context = { ...context, ...(preflight.release === undefined ? {} : { release: preflight.release }) };
  const selected = await selectHostGatewayKinds(request, paths);
  if ("reason" in selected) return selected;
  request = selected.request;
  const savedRefusal = await savedHostValuesRefusal(request, paths, context.writeOperations);
  if (savedRefusal !== undefined) return savedRefusal;
  const resourceProblem = await checkAddedGatewayResources(await gatewayResourceRequest(request, context, paths), context, paths);
  if (resourceProblem !== undefined) return { status: "refused", reason: `${resourceProblem} Nothing was written.` };
  if (stage === "check") {
    if (await hostCutoverPending(paths)) return { status: "refused", reason: "Finish the pending web address upgrade first." };
    if (front.kind === "completion") return { status: "refused", reason: "Finish the pending host admission first." };
    const planned = await planHostApplication(request, context, paths, pureProblems, manager, stage)
      .catch((error: unknown) => ({ refusal: catchHostConfigFailure(error) }));
    if (planned.refusal !== undefined) return planned.refusal;
    if (planned.notificationPlanningFailed) return { status: "refused", reason: "Notification service planning failed" };
    if (planned.configPlan.codexUsageAdded !== undefined) context.print?.(`Would add ${planned.configPlan.codexUsageAdded}`);
    const saveRefusal = await saveCheckHostState(request.writeHostStateFile, {
      paths,
      context: { environment: context.environment, platform: context.platform, repositoryRoot: context.repositoryRoot, servicePrefix: context.servicePrefix, checkStagedRelease: context.checkStagedRelease },
      manager, record: planned.record,
      tunnelCredentialsFile: request.tunnelCredentialsFile,
      suppliedInspections: planned.inspections,
      wait: { progress: context.progress, phases: context.phases, clock: context.clock },
    }, context.writeOperations);
    return saveRefusal ?? {
      status: "checked",
      ...(request.writeHostStateFile === undefined ? {} : { keepRunning: keepRunningServices(planned.plans, { platform: context.platform, servicePrefix: context.servicePrefix }) }),
    };
  }
  // On Windows the lock check below creates the state folder, and the lock file does elsewhere, so both folders are looked at
  // first; they are recorded once the install is past its refusals.
  const folders = await Promise.all([dirname(paths.configPath), paths.cairnState].map(async (folder) => [folder, await ownershipBefore(folder)] as const));
  const refusal = await windowsBeforeLock(request, context, paths, pureProblems, manager, stage);
  if (refusal !== undefined) return refusal;
  return installWithLock(request, context, paths, pureProblems, manager, folders, stage, finish);
}

async function gatewayResourceRequest(request: HostInstallRequest, { restoreKeptGateway, keptGatewayDigest }: HostInstallContext, { recordPath }: HostPaths): Promise<HostInstallRequest> {
  if (!restoreKeptGateway && (keptGatewayDigest !== null || classifyKeptTakeover(null, await readInstallRecord(recordPath, [])).kind !== "retiring")) return request;
  const rest = { ...request };
  delete rest.modelGatewayMachine;
  return rest;
}

type HostPrograms = Readonly<{ herdr: string; cloudflared?: string; herdrFromRecord?: true }>;

async function keptHostPrograms(request: HostInstallRequest, context: HostInstallContext, programs: HostPrograms, tell: boolean): Promise<HostPrograms | Readonly<{ reason: string }>> {
  const recorded = request.herdr === undefined && request.restartHerdr !== true && context.manager !== undefined
    ? await recordedHerdr(context, () => context.manager!) : undefined;
  if (recorded === undefined) return programs.herdrFromRecord === true ? pathHerdr(request, context, programs) : programs;
  if (recorded.state === "broken") return { reason: `${recorded.reason}; nothing was written` };
  const line = keptHerdrLine(recorded.version);
  if (line !== undefined && tell && context.guidedSetup !== true) context.print?.(line);
  return { ...programs, herdr: recorded.program };
}

async function pathHerdr(request: HostInstallRequest, context: HostInstallContext, programs: HostPrograms): Promise<HostPrograms | Readonly<{ reason: string }>> {
  const problems: string[] = [];
  const herdr = await resolveHostProgram("herdr", request, context, problems);
  return herdr === undefined ? { reason: `${problems.join("; ")}; nothing was written` } : { ...programs, herdr };
}

async function savedHostValuesRefusal(request: HostInstallRequest, paths: HostPaths, operations: HostInstallContext["writeOperations"]): Promise<InstallOutcome | undefined> {
  try {
    const problems = await validateSavedHostValues(request, paths, operations);
    return problems.length === 0 ? undefined : { status: "refused", reason: `${problems.join("; ")}; nothing was written` };
  } catch (error) {
    if (!(error instanceof ConfigPublicationError)) throw error;
    return checkingHostConfigFailure(error);
  }
}

async function hostPlatformRefusal(parsed: ParsedHostInstallRequest, context: InstallContext): Promise<InstallOutcome | undefined> {
  if (parsed.launchDaemon === true && context.platform !== "darwin") return { status: "refused", reason: "--launch-daemon requires macOS.", usage: true };
  const problem = await hostTokenProblem(context);
  return problem === undefined ? undefined : { status: "refused", reason: problem };
}

async function hostTokenProblem(context: InstallContext): Promise<string | undefined> {
  if (context.platform !== "win32") return undefined;
  return installWait(context, "checking windows permissions", context.host?.clock ?? admissionClock,
    () => checkWindowsInstallerToken(context.host?.windowsTokenRunner), result => result === undefined);
}

function hostEnvironmentProblem(environment: NodeJS.ProcessEnv, servicePrefix: string): string | undefined {
  if (Object.keys(environment).some((key) => key.startsWith("AIDB_") && environment[key] !== undefined)) return "AIDB_* overrides are refused: supervised readers do not receive them; nothing was written";
  return /^[A-Za-z0-9_.-]+\.$/u.test(servicePrefix) ? undefined : "invalid service prefix; nothing was written";
}

async function selectHostGatewayKinds(request: HostInstallRequest, paths: HostPaths): Promise<{ request: HostInstallRequest } | { status: "refused"; reason: string }> {
  if (request.modelGatewayMachine === undefined) return { request };
  try {
    const text = await readOptionalText(paths.configPath);
    let savedConfig: CairnConfig | undefined;
    if (text !== undefined) {
      try { savedConfig = configSchema.parse(JSON.parse(text)); }
      catch { return { status: "refused", reason: `invalid config ${paths.configPath}` }; }
    }
    // A half-finished conversion saved no kinds and is refused without the flag, so don't ask for them first.
    if (request.modelGatewayKinds === undefined && savedConfig?.modelRelay === undefined && readFleetModelGatewayMode(paths.recordPath) === "gateway") return { request };
    const kinds = await chooseGatewayKinds(savedConfig?.modelRelay?.balancers ?? MODEL_BALANCER_IDS, request.modelGatewayKinds);
    // The kinds in the flag, not the recorded ones: --overwrite alone deletes nothing.
    const removeGemini = request.overwrite && request.modelGatewayKinds?.includes("gemini") === false;
    return { request: { ...request, modelGatewayKinds: kinds, gatewayKindsNamed: request.modelGatewayKinds !== undefined, removeGemini } };
  } catch (error) {
    return { status: "refused", reason: error instanceof Error ? error.message : "Gateway agent kinds were not selected." };
  }
}

async function installWithLock(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, programs: HostPrograms, manager: ServiceManager,
  ownerships: readonly (readonly [string, Ownership])[], stage: "configuration" | "services", finish?: (outcome: InstallOutcome, lock: RunLock) => Promise<InstallOutcome>): Promise<InstallOutcome> {
  const lock = await tryTakeRunLock(paths.lockPath, `cairn install --role host ${stage}`);
  if (lock.kind !== "held") return { status: "refused", reason: lock.kind === "busy" ? "install-running" : `cannot take install lock ${paths.lockPath}` };
  const attempt: HostInstallAttempt = { resumeIssues: [] };
  const tunnel = hostServiceTarget({ platform: context.platform, servicePrefix: context.servicePrefix }, "tunnel");
  const rollbackCutover = () => rollbackHostCutover(paths, context.writeOperations, manager, tunnel, (config, text, record) =>
    installWait({ progress: context.progress, phases: context.phases, elapsed: true }, "restoring local host services", context.clock ?? admissionClock,
      () => restartLocalPlane(config, text, record, paths, context, programs.herdr, manager)))
    .then(() => undefined, (error: unknown) => cutoverRollbackRefusal(paths, error));
  try {
    const moving = await unlessUnsafe(context, request.nodeId, () => installMoveRefusal(context.environment, lock.lock, paths.lockPath));
    if (moving !== undefined) return { status: "refused", reason: moving };
    const kept = await checkLockedKeptGateways(context);
    if (typeof kept === "string") return { status: "refused", reason: kept };
    const verified = await verifyExpectedHostStateSnapshot(request.expectHostStateFile, {
      paths,
      context: { environment: context.environment, platform: context.platform, repositoryRoot: context.repositoryRoot, servicePrefix: context.servicePrefix, checkStagedRelease: context.checkStagedRelease },
      manager, tunnelCredentialsFile: request.tunnelCredentialsFile,
      wait: { progress: context.progress, phases: context.phases, clock: context.clock },
    });
    if (verified !== undefined && "refusal" in verified) return verified.refusal;
    const suppliedInspections = verified?.inspections;
    const legacyRefusal = await legacyHostInstallRefusal(context);
    if (legacyRefusal !== undefined) return legacyRefusal;
    await requireNoMemberHandoff(context.environment);
    await chmod(paths.lockPath, 0o600);
    const rollbackRefusal = await recoverCutoverAtStart(paths, context, request, () => sweepWindowsHostStages(paths, context), rollbackCutover);
    if (rollbackRefusal !== undefined) return rollbackRefusal;
    const lockedFront = await installWait({ progress: context.progress, phases: context.phases, signal: context.signal, print: line => context.print?.(line) },
      "checking admission records", context.clock ?? admissionClock, () => timedHostAdmission(context, paths, manager, "locked"), result => result.kind !== "refused");
    if (lockedFront.kind === "refused") return { status: "refused", reason: lockedFront.reason };
    // Completing an admission writes the record, so the Herdr question is asked on a plan that writes nothing first.
    if (lockedFront.kind === "completion" && lockedFront.decision.resolution === "admitted" && request.restartHerdr !== true) {
      const preview = await planHostApplication(request, context, paths, programs, manager, "check");
      if (preview.refusal?.reasonCode !== undefined) return preview.refusal;
    }
    const completion = lockedFront.kind === "completion" ? await completeHostAdmission(lockedFront, context, paths, manager) : undefined;
    const outcome = completion ?? await installUnderLock(request, context, paths, programs, manager, ownerships, stage, attempt, inspectionsForInstall(lockedFront.kind, suppliedInspections), kept).then<InstallOutcome, InstallOutcome>(
      async applied => applied.status === "written" ? applied : await rollbackCutover() ?? applied,
      async (error: unknown) => {
        const refusal = await rollbackCutover();
        if (refusal !== undefined) return refusal;
        throw error;
      });
    const finished = stage === "services" ? await (finish?.(outcome, lock.lock) ?? outcome) : outcome;
    return await finishLockedHost(context, paths, attempt, stage, finished);
  } catch (error) {
    const handled = lockedInstallCatch(error, attempt, context);
    if (handled !== undefined) return handled;
    throw error;
  } finally {
    context.herdrResume?.push(...attempt.resumeIssues);
    lock.lock.release();
  }
}

async function finishLockedHost(context: HostInstallContext, paths: HostPaths, attempt: HostInstallAttempt, stage: WriteStage, finished: InstallOutcome): Promise<InstallOutcome> {
  if (stage === "services" && finished.status === "written") {
    if (context.platform === "win32" && !context.deferLauncher) {
      await installWait({ progress: context.progress, phases: context.phases }, "Updating the Cairn launcher", admissionClock,
        () => refreshWindowsHostLauncher(context.environment, context.repositoryRoot));
      await recordLauncherPin(context, { path: paths.recordPath, install: attempt.install, required: attempt.finishKept !== undefined });
    }
    if (attempt.finishKept !== undefined) {
      try { await installWait({ progress: context.progress, phases: context.phases }, "finishing gateway takeover", context.clock ?? admissionClock, attempt.finishKept); }
      catch (error) { finished = { status: "refused", reason: `Gateway takeover paused while retiring the kept backup. ${error instanceof Error ? error.message : "Removal unconfirmed."} Retry install.` }; }
    }
  }
  printKeptHerdrAddition(finished, attempt, context);
  return withHerdrResume(finished, attempt.resumeIssues);
}

function inspectionsForInstall(frontKind: string, inspections: ReadonlyMap<string, ServiceInspection> | undefined): ReadonlyMap<string, ServiceInspection> | undefined {
  return frontKind === "completion" ? undefined : inspections;
}

function lockedInstallCatch(error: unknown, attempt: HostInstallAttempt, context: HostInstallContext): InstallOutcome | undefined {
  if (error instanceof MemberHandoffPending || error instanceof MemberHerdrConfigRecoveryError) {
    return withHerdrResume({ status: "refused", reason: error.message }, attempt.resumeIssues);
  }
  if (error instanceof ConfigPublicationError) return withHerdrResume(checkingHostConfigFailure(error), attempt.resumeIssues);
  herdrResumeLines(attempt.resumeIssues).forEach(line => (context.warn ?? context.print)?.(line));
  return undefined;
}

function printKeptHerdrAddition(outcome: InstallOutcome, attempt: HostInstallAttempt, context: HostInstallContext): void {
  if (outcome.status === "written" && attempt.additionKeptBack === true) context.print?.(HERDR_ADDITION_KEPT);
}

async function readRecordOrUndefined(path: string): Promise<InstallRecord | undefined> {
  const problems: string[] = [];
  const record = await readInstallRecord(path, problems);
  return problems.length === 0 ? record : undefined;
}

type LauncherContext = Pick<HostInstallContext, "platform" | "environment" | "repositoryRoot" | "print" | "warn" | "writeOperations" | "releaseProcesses">;

/** Records the real launcher path under the host install lock before pruning. */
async function recordLauncherPin(context: LauncherContext, active?: { path: string; install: LinkedInstall | undefined; required: boolean }): Promise<void> {
  if (context.platform !== "win32") return;
  const link = definitionRoot(context).link;
  if (link === undefined) return;
  const path = active?.path ?? installRecordPath(context.environment, undefined);
  const save = async () => {
    const problems: string[] = [];
    const record = await readInstallRecord(path, problems);
    if (record.member !== undefined) return;
    const saved = record.releaseLink;
    if (problems.length > 0 || saved === undefined) {
      const message = `Launcher release not recorded: ${problems.join("; ") || "no release link record"}`;
      if (active === undefined || active.required) throw new Error(message);
      context.warn?.(message);
      return;
    }
    if (active === undefined) await verifyPublishedLauncher(context, link, saved);
    const operations = hostWriteOperations(context);
    const write = (next: InstallRecord) => writeInstallRecord(path, next, operations);
    record.releaseLink = { ...saved, launcherPin: link.release };
    await write(record);
    const linked = active === undefined ? new LinkedInstall(link, record, () => write(record), { print: context.print }) : active.install;
    const previous = saved.flips.at(-1)?.from;
    await linked?.prune({ read: () => readRecordOrUndefined(path), write }, {
      oldestStart: () => oldestLiveStart(record, context.releaseProcesses),
      ...(active === undefined && previous != null ? { rollbackTarget: previous } : {}),
    });
  };
  if (active !== undefined) return save();
  const lockPath = resolveInstallLockPath(context.environment);
  const lock = await tryTakeRunLock(lockPath, "finalize Cairn launcher");
  if (lock.kind !== "held") throw new Error("Cannot lock the install record. Rerun the installer.");
  try {
    const moving = await installMoveRefusal(context.environment, lock.lock, lockPath);
    if (moving !== undefined) throw new Error(moving);
    await withLauncherLock(dirname(link.releases), save);
  } finally { lock.lock.release(); }
}

async function verifyPublishedLauncher(context: LauncherContext, link: ReleaseLinkPaths, saved: NonNullable<InstallRecord["releaseLink"]>): Promise<void> {
  const reading = readReleaseLink(link.releases);
  const matches = (candidate: string | null) => candidate !== null && launcherKey("win32", candidate) === launcherKey("win32", link.release);
  if (reading.kind !== "link" || !reading.canonical || !matches(reading.target) || !matches(saved.lastGood) || saved.intended !== null) {
    throw new Error("The host release changed during setup. Rerun the installer.");
  }
  if (!await windowsHostLauncherCurrent(context.environment, link.release, true)) throw new Error("The launcher names a different release. Rerun the installer.");
}

async function legacyHostInstallRefusal(context: HostInstallContext): Promise<Extract<InstallOutcome, { status: "refused" }> | undefined> {
  if (context.legacySetup === undefined) return undefined;
  try { await preflightLegacyCorpus(context, context.legacySetup); }
  catch (error) { return { status: "refused", reason: error instanceof Error ? error.message : LEGACY_CORPUS_CHANGED }; }
  return undefined;
}

async function windowsBeforeLock(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, found: HostPrograms, manager: ServiceManager, stage: WriteStage): Promise<InstallOutcome | undefined> {
  if (context.platform !== "win32") return undefined;
  const programs = await keptHostPrograms(request, context, found, false);
  if ("reason" in programs) return { status: "refused", reason: programs.reason };
  const checkServices = async () => {
    const problems: string[] = [];
    const configPlan = await planHostConfig(request, context, paths, problems, stage === "services" ? "services" : "check");
    const record = await readInstallRecord(paths.recordPath, problems);
    if (configPlan === undefined || problems.length > 0) return problems.join("; ") || "Windows host config is unavailable before writes";
    const config = configSchema.parse(configPlan.config);
    const tunnel = hostTunnelService(configPlan.tunnelText, programs.cloudflared, problems);
    if (problems.length > 0) return problems.join("; ");
    const services = await requiredHostServices(config, serializeConfig(configPlan.config, paths.configPath), tunnel, paths, context, programs.herdr, problems, record);
    if (problems.length > 0) return problems.join("; ");
    const herdr = services.find((service) => serviceName(service.spec.target).endsWith(".herdr"));
    if (herdr === undefined) return "herdr-principal-refused: proposed herdr task is missing";
    const rendered = await manager.render(herdr.spec);
    if (rendered.status !== "rendered") return `herdr-principal-refused: ${rendered.message}`;
    const saved = record.services[rendered.name];
    problems.push(...await checkWindowsHerdrPrincipal({ manager, herdrPlan: { spec: herdr.spec, definitions: rendered.definitions }, recordedService: saved ?? null, feedUrl: config.daemon.stateFeedUrl, clientUrl: config.connector?.daemon.clientSocketUrl ?? "" }));
    if (problems.length > 0) return problems.join("; ");
    const legacyRefusal = await legacyHostInstallRefusal(context);
    if (legacyRefusal !== undefined) return legacyRefusal.reason;
    return undefined;
  };
  return installWait({ progress: context.progress, phases: context.phases }, "checking windows services", context.clock ?? admissionClock, async () => {
    const pending = await hostCutoverPending(paths);
    if (pending && request.expectHostStateFile !== undefined) return undefined;
    const problem = pending ? undefined : await checkServices();
    if (problem !== undefined) return problem;
    try {
      if (context.privatePublication !== undefined) await context.privatePublication(paths, "lock");
      else await secureWindowsPrivateDirectories(paths, undefined, "lock");
    } catch (error) { return `Windows private lock parent refused: ${error instanceof Error ? error.message : String(error)}`; }
    return undefined;
  }, result => result === undefined).then(reason => reason === undefined ? undefined : { status: "refused" as const, reason }).catch((error: unknown) => {
    if (!(error instanceof ConfigPublicationError)) throw error;
    return checkingHostConfigFailure(error);
  });
}

async function timedHostAdmission(context: HostInstallContext, paths: HostPaths, manager: ServiceManager, stage: "before-lock" | "locked"): Promise<AdmissionFrontDoor> {
  let path = "record";
  let result = "error";
  return timeInstallOperation(context, "admission front door", async () => {
    const front = await admissionFrontDoor(paths.recordPath, manager, context.hostAdmission, context.print, undefined, (reading) => { path = reading; });
    result = front.kind;
    return front;
  }, () => ` stage=${stage} path=${path} result=${result}`);
}

export function installAdmissionOptions(context: HostInstallContext, paths: HostPaths, manager: ServiceManager): Pick<HostInstallContext, "hostAdmission"> {
  return context.platform === "win32" ? { hostAdmission: hostAdmissionOptions(context, paths, manager) } : {};
}

/** Why the asked gateway machine is refused. The record names the machine that runs the gateways. */
async function hostGatewayRefusal(environment: ConfigEnvironment, request: HostInstallRequest): Promise<string | undefined> {
  if (request.modelGatewayMachine === undefined) return undefined;
  const standing = await readGatewayStanding(environment, request.modelGatewayMachine);
  const refusal = standing.kind === "closed" ? gatewaysRunOn(standing.machine)
    : request.modelGateway === true ? await readGatewayMoveRefusal(environment, request.nodeId) : undefined;
  return refusal === undefined ? undefined : `${refusal} Nothing was written.`;
}

/** An unsafe state folder makes the record unreadable too; planning then reports its mode and the fix, and refuses. */
async function hasUnsafeFolder(environment: ConfigEnvironment, platform: NodeJS.Platform, nodeId: string): Promise<boolean> {
  const unsafeFolders: string[] = [];
  if (platform !== "win32") await checkSecretDirectories(resolveHostInstallPaths(environment, nodeId), unsafeFolders);
  return unsafeFolders.length > 0;
}

const unlessUnsafe = async ({ environment, platform }: Readonly<{ environment: ConfigEnvironment; platform: NodeJS.Platform }>, nodeId: string,
  look: () => Promise<string | undefined>): Promise<string | undefined> => await hasUnsafeFolder(environment, platform, nodeId) ? undefined : look();

/** Why this machine's host record or a fault refuses a host install, asked before anything is written. A running move is seen under the lock. */
export async function hostRecordRefusal(environment: ConfigEnvironment, platform: NodeJS.Platform, nodeId: string): Promise<string | undefined> {
  return unlessUnsafe({ environment, platform }, nodeId, async () => {
    const standing = await readHostStanding(environment, nodeId);
    if (standing.kind === "host" || standing.kind === "no-entry" || standing.kind === "moving") return undefined;
    return `${hostStandingProblem(standing)}; nothing was written`;
  });
}

export function hostWriteOperations(context: Pick<HostInstallContext, "platform" | "writeOperations">): HostInstallContext["writeOperations"] {
  return context.writeOperations ?? (context.platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
}

async function completeHostAdmission(front: Extract<AdmissionFrontDoor, { kind: "completion" }>, context: HostInstallContext, paths: HostPaths, manager: ServiceManager): Promise<InstallOutcome | undefined> {
  const text = await readOptionalText(paths.configPath);
  if (text === undefined) return { status: "refused", reason: front.decision.resolution === "repaired" ? "repair-unconfirmed: config bytes missing; do not bootstrap" : "admission-unconfirmed: config missing for fresh hello and roster" };
  const config = front.decision.resolution === "admitted" ? configSchema.parse(JSON.parse(text)) : undefined;
  const clock = context.hostAdmission?.clock ?? context.clock ?? admissionClock;
  const completion = await installWait(context, "waiting for admission", clock, (endLine) => {
    const print = (line: string) => {
      endLine();
      if (context.print === undefined) process.stdout.write(`${line}\n`); else context.print(line);
    };
    const roster = context.hostAdmission?.roster ?? ((configuration, nodeId, signal) => observeMemberRoster(configuration, nodeId, signal, print));
    return withAdmissionBudget({ ...context.hostAdmission, clock, manager, roster }, (bounded) => completeAdmission(front, paths.recordPath, config, bounded, context.writeOperations));
  }, (result) => result.completed);
  if (!completion.completed) return { status: "refused", reason: completion.reason };
  if (front.decision.resolution === "admitted") return undefined;
  const definition = front.attempt.service.definitions[0]!;
  if (context.platform === "win32") {
    return { status: "refused", reason: `host install unfinished: repair completed while unloaded for ${definition.path}; rerun the same host install command` };
  }
  return { status: "refused", reason: `host install unfinished: repair completed while unloaded; launchctl bootstrap gui/${process.getuid?.()} '${definition.path.replace(/'/gu, "'\\''")}'; then rerun the same host install command` };
}

async function savedHostMode(configPath: string, operations?: ConfigWriteOperations): Promise<Readonly<{ mode: HostInstallMode | undefined; cause?: unknown }> | Readonly<{ refusal: InstallRefusal; cause?: unknown }>> {
  let text: string | undefined;
  try {
    text = operations?.readSnapshot === undefined
      ? await readOptionalText(configPath)
      : (await readConfigFileSnapshot(configPath, undefined, operations)).text;
  } catch (error) {
    if (error instanceof ConfigPublicationError) return { refusal: checkingHostConfigFailure(error), cause: error };
    return { mode: undefined, cause: error };
  }
  if (text === undefined) return { mode: undefined };
  try {
    const parsed = configSchema.safeParse(JSON.parse(text));
    return { mode: parsed.success ? hostInstallMode(parsed.data) : undefined };
  } catch (error) {
    return { mode: undefined, cause: error };
  }
}

function hostTunnelService(text: string | undefined, program: string | undefined, problems: string[]): Readonly<{ text: string; program: string }> | undefined {
  if (text === undefined) return undefined;
  if (program === undefined) {
    problems.push("cannot register tunnel service without cloudflared");
    return undefined;
  }
  return { text, program };
}

async function preflightHost(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths): Promise<Readonly<{ programs: HostPrograms; release: ReleaseDigests | undefined }> | InstallRefusal> {
  if (context.platform === "win32") {
    const pathProblems = [
      windowsHostPathProblem(context.environment.HOME, "HOME"),
      windowsHostPathProblem(context.repositoryRoot, "release checkout"),
      windowsHostPathProblem(context.nodeProgram ?? process.execPath, "pinned node executable"),
      ...["XDG_CONFIG_HOME", "XDG_STATE_HOME"].map((name) => context.environment[name] === undefined ? undefined : windowsHostPathProblem(context.environment[name], name)),
      request.session !== undefined && request.session !== "default" ? "Windows host install supports only herdr's default session" : undefined,
    ].filter((problem) => problem !== undefined);
    if (pathProblems.length > 0) return { status: "refused", reason: `${pathProblems.join("; ")}; nothing was written` };
  }
  context.phases?.mark("checking release files");
  let releaseResult = "error";
  let releaseTimings = " measurements=unavailable";
  const { problems, release } = await timeInstallOperation(context, "release files", async () => {
    const reading = await readRelease(context, (details) => { releaseTimings = details; });
    const unreadable = reading.release?.unreadable ?? [];
    releaseResult = unreadable.length > 0 ? `invalid unreadable=${unreadable.join(",")}` : reading.problems.length === 0 ? "valid" : "invalid";
    return reading;
  }, () => ` path=built-targets-and-service-closures result=${releaseResult}${releaseTimings}`);
  const nodeProgram = context.nodeProgram ?? process.execPath;
  if (!(await regularFile(nodeProgram))) problems.push(`invalid pinned node executable at ${nodeProgram}`);
  const existingMode = await hostCutoverPending(paths) ? { mode: "local" as const } : await savedHostMode(paths.configPath, context.writeOperations);
  if ("refusal" in existingMode) return existingMode.refusal;
  const requiresCloudflared = expectedHostCompletion(plannedHostMode(request, existingMode.mode)).requiresCloudflared;
  const programs = new Map<string, string>();
  const saved = await lookUpHostPrograms(request, context, requiresCloudflared, programs, problems, existingMode.mode === undefined);
  const herdr = programs.get("herdr");
  const cloudflared = programs.get("cloudflared");
  if (!AGENT_COMMANDS.some((command) => programs.has(command))) problems.push(NO_AGENT_CLI);
  if (problems.length > 0 || herdr === undefined || (requiresCloudflared && cloudflared === undefined)) return { status: "refused", reason: `${problems.join("; ")}; nothing was written` };
  return { programs: { herdr, ...(cloudflared === undefined ? {} : { cloudflared }), ...(saved === undefined ? {} : { herdrFromRecord: true as const }) }, release };
}

// A recorded job is asked before PATH; keptHostPrograms checks it against the live service.
async function lookUpHostPrograms(request: HostInstallRequest, context: HostInstallContext, requiresCloudflared: boolean, programs: Map<string, string>, problems: string[], firstInstall: boolean): Promise<string | undefined> {
  const saved = request.herdr === undefined && request.restartHerdr !== true ? await savedHerdrProgram(context) : undefined;
  if (saved !== undefined) programs.set("herdr", saved);
  const commands = ["herdr", ...(requiresCloudflared ? ["cloudflared"] : []), ...AGENT_COMMANDS];
  for (const command of commands) {
    if (command === "herdr" && saved !== undefined) continue;
    const agent = AGENT_COMMANDS.includes(command);
    if (agent && AGENT_COMMANDS.some((other) => programs.has(other))) break;
    const path = await resolveHostProgram(command, request, context, agent ? [] : problems, firstInstall);
    if (path !== undefined) programs.set(command, path);
  }
  return saved;
}

async function resolveHostProgram(command: string, request: HostInstallRequest, context: HostInstallContext, problems: string[], firstInstall = false): Promise<string | undefined> {
  const override = command === "herdr" ? request.herdr : command === "cloudflared" ? request.cloudflared : undefined;
  if (override !== undefined) {
    if (isAbsolute(override) && await regularFile(override)) return override;
    problems.push(`invalid --${command} executable at ${override}`);
    return undefined;
  }
  const lookup = await (context.resolveCli ?? resolveAgentCliInLoginShell)(command);
  if (!lookup.found) {
    const hint = command === "cloudflared" && firstInstall ? ". Use --local for setup on this computer only." : "";
    problems.push(`cannot resolve ${command}; CLI status is present only, never logged in${hint}`);
    return undefined;
  }
  const path = context.platform === "win32" ? win32.join(lookup.directory, `${command}.exe`) : join(lookup.directory, command);
  if (context.platform === "win32" && (command === "herdr" || command === "cloudflared") && !(await regularFile(path))) {
    problems.push(`cannot resolve ${command} executable at ${path}`);
    return undefined;
  }
  return path;
}

async function readRelease(context: HostInstallContext, measured: (details: string) => void): Promise<{ problems: string[]; release: ReleaseDigests | undefined }> {
  const problems: string[] = [];
  const started = performance.now();
  for (const entry of HOST_INSTALL_BUILT_FILES) {
    const path = join(context.repositoryRoot, entry);
    if (!(await builtFileInsideRelease(path, context.repositoryRoot))) problems.push(`missing built file or target outside release checkout: ${path}`);
  }
  const builtPathMs = performance.now() - started;
  let release: ReleaseDigests | undefined;
  try {
    if (context.releaseDigest !== undefined) context.releaseDigest(context.repositoryRoot);
    else {
      release = await readReleaseDigests(context.repositoryRoot, context.platform === "win32", (reading) => {
        measured(` path-ms=${Math.round(builtPathMs + reading.pathMs)} read-ms=${Math.round(reading.readMs)} hash-ms=${Math.round(reading.hashMs)} files=${reading.files} bytes=${reading.bytes} skipped-files=${reading.skippedFiles} skipped-bytes=${reading.skippedBytes}`);
      });
      release.sidecar();
    }
  }
  catch { problems.push("sidecar runtime release closure unreadable or invalid"); }
  return { problems, release };
}

async function regularFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch { return false; }
}

async function builtFileInsideRelease(path: string, releaseRoot: string): Promise<boolean> {
  try {
    const target = await realpath(path);
    const root = await realpath(releaseRoot);
    const within = relative(root, target);
    return within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within) && (await stat(target)).isFile();
  } catch { return false; }
}

async function hostServiceChangeRefusal(context: ProgressContext & { guidedSetup: boolean; clock: AdmissionClock }, manager: ServiceManager, record: InstallRecord,
  config: CairnConfig, connectorTarget: ServiceTarget, plans: readonly ServicePlan[], checkHerdrRestart: ReturnType<typeof herdrRestartCheck> | undefined): Promise<string | undefined> {
  if (context.guidedSetup === true) {
    try {
      await installWait(context, "checking gateway client ports", context.clock,
        () => assertGatewayClientPorts({ ports: gatewayClientPorts(config.connector?.modelGateway), owned: () => managedGatewayOwners(manager, connectorTarget, config, record) }));
    } catch (error) {
      if (error instanceof GatewayPortFailure) return error.message;
      throw error;
    }
  }
  return checkHerdrRestart === undefined ? undefined : checkPlannedHerdrRestart(context, plans, checkHerdrRestart);
}

function hostHerdrRestore(plan: Parameters<typeof memberHerdrRestore>[0], config: CairnConfig, context: HostInstallContext,
  stage: PlanStage, consent: boolean) {
  if (stage === "configuration" || !consent) return undefined;
  return memberHerdrRestore(plan, config, context);
}

async function hostServicePlanRefusal(manager: ServiceManager, plans: readonly ServicePlan[], stage: PlanStage, consent: boolean): Promise<InstallRefusal | undefined> {
  const refusal = herdrConsentRefusal(plans, [], consent);
  if (refusal !== undefined || stage === "configuration") return refusal;
  const privilege = await checkLaunchdServiceChanges(manager, plans);
  return privilege === undefined ? undefined : { status: "refused", reason: privilege };
}

async function repairPlannedHostLink(linked: LinkedInstall, stage: PlanStage, herdrPlan: ServicePlan | undefined,
  afterHerdrCheck: boolean): Promise<InstallRefusal | undefined> {
  if (stage === "check" || herdrPlan === undefined || (herdrPlan.operation === "replace") !== afterHerdrCheck) return undefined;
  const reason = await linked.reconcile();
  return reason === undefined ? undefined : { status: "refused", reason };
}

async function planHostApplication(request: HostInstallRequest, supplied: HostInstallContext, paths: HostPaths, found: HostPrograms,
  manager: ServiceManager, stage: PlanStage, suppliedInspections?: ReadonlyMap<string, ServiceInspection>, kept?: VerifiedKept) {
  const programs = await keptHostPrograms(request, supplied, found, true);
  if ("reason" in programs) return { refusal: { status: "refused" as const, reason: programs.reason } };
  const problems: string[] = [];
  const recordSnapshot = await savedInstallSnapshot(paths.recordPath, supplied);
  const context = recordSnapshot === undefined ? supplied : { ...supplied, writeOperations: pinInstallRecordWrites(paths.recordPath, recordSnapshot.baseline, supplied.writeOperations!) };
  const directoryRefusal = await installWait(context, "checking private directories", context.clock ?? admissionClock, () => directoriesAtStage(paths, context, problems, "before-planning"), result => result === undefined && problems.length === 0);
  if (directoryRefusal !== undefined) return { refusal: { status: "refused" as const, reason: directoryRefusal } };
  const configPlan = await installWait(context, "checking configuration", context.clock ?? admissionClock, () => planHostConfig(request, context, paths, problems, stage === "services" ? "services" : "check"), result => result !== undefined && problems.length === 0);
  const materials = await installWait(context, "checking keys", context.clock ?? admissionClock, () => checkedHostMaterials(paths, request.nodeId, context, problems), () => problems.length === 0);
  const record = await readInstallRecord(paths.recordPath, problems, recordSnapshot);
  if (configPlan === undefined) return { refusal: refusedProblems(problems, stage) };
  await checkCutoverDirectories(paths, problems, context.platform, configPlan.localToWeb);
  const keptRestore = await installWait(context, "checking kept gateway restore", context.clock ?? admissionClock,
    () => configPlan.localToWeb && stage === "configuration" ? Promise.resolve("Run host install to add a web address and start its services together.") : readHostKeptRestore(context, configPlan.config, paths, record, kept));
  if (typeof keptRestore === "string") return { refusal: { status: "refused" as const, reason: keptRestore } };
  const linked = new LinkedInstall(problems.length === 0 ? definitionRoot(context).link : undefined, record,
    () => writeInstallRecord(paths.recordPath, record, context.writeOperations), { clock: context.clock, print: context.print, progress: context.progress, phases: context.phases, updateHold: request.updateHold === true });
  const linkRefusal = await linked.reconcile(true);
  if (linkRefusal !== undefined) return { refusal: { status: "refused" as const, reason: linkRefusal } };
  const currentTunnel = await checkSavedTunnel(paths, configPlan.tunnelText, record.tunnelDigest, request.overwrite, problems, context);
  await setRestartResume(configPlan.config, paths, programs.herdr, context.print);
  const { plannedConfig, passphrase, minting } = planSidecarPassphrase(configPlan.config);
  const text = serializeConfig(plannedConfig, paths.configPath);
  const config = configSchema.parse(plannedConfig);
  const { plans, notificationPlanningFailed, inspections } = await installWait(context, "checking services", context.clock ?? admissionClock, () => checkedHostServicePlans(request, context, paths, programs, manager, record, config, text, configPlan.tunnelText, problems, suppliedInspections), result => problems.length === 0 && !result.notificationPlanningFailed);
  const tunnelPlan = plans.find(plan => serviceName(plan.spec.target).endsWith(".tunnel"));
  if (configPlan.localToWeb && tunnelPlan !== undefined && tunnelPlan.operation !== "register") problems.push("A local host upgrade requires a new tunnel service.");
  const herdrPlan = plans.find(plan => isHerdrService(serviceName(plan.spec.target)));
  const earlyRepairRefusal = await repairPlannedHostLink(linked, stage, herdrPlan, false);
  if (earlyRepairRefusal !== undefined) return { refusal: earlyRepairRefusal };
  if (problems.length > 0) return { refusal: refusedProblems(problems, stage) };
  const consent = request.restartHerdr === true;
  const serviceRefusal = await hostServicePlanRefusal(manager, plans, stage, consent);
  if (serviceRefusal !== undefined) return { refusal: serviceRefusal };
  // An interrupted Herdr restore is put back only once the Herdr question is past, and before prepare reads its config.
  if (stage !== "check") await recoverMemberHerdrConfig(paths, context.platform, context.writeOperations);
  const restoreHerdr = hostHerdrRestore({ paths, priorText: configPlan.priorConfigText }, config, context, stage, consent);
  const checkHerdrRestart = herdrRestartCheck(manager, consent, restoreHerdr?.prepare);
  const blocked = await hostServiceChangeRefusal({ guidedSetup: context.guidedSetup === true, clock: context.clock ?? admissionClock,
    progress: context.progress, phases: context.phases }, manager, record, config, hostServiceTarget(context, "connector"), plans, stage === "configuration" ? undefined : checkHerdrRestart);
  if (blocked !== undefined) return { refusal: { status: "refused" as const, reason: blocked } };
  const lateRepairRefusal = await repairPlannedHostLink(linked, stage, herdrPlan, true);
  if (lateRepairRefusal !== undefined) return { refusal: lateRepairRefusal };
  try { await verifyLegacyHostPlan(context, configPlan); }
  catch (error) { return { refusal: { status: "refused" as const, reason: error instanceof Error ? error.message : LEGACY_CORPUS_CHANGED } }; }
  return { context, configPlan, materials, record, linked, currentTunnel, plannedConfig, passphrase, minting, text, config, plans, notificationPlanningFailed, inspections,
    consent, restoreHerdr, checkHerdrRestart, keptRestore };
}

type VerifiedKept = Exclude<Awaited<ReturnType<typeof readVerifiedKeptGateways>>, string | undefined>;

async function checkLockedKeptGateways(context: HostInstallContext) {
  if (context.keptGatewayDigest === undefined) return undefined;
  const kept = await installWait(context, "rechecking kept gateways", context.clock ?? admissionClock,
    () => readVerifiedKeptGateways(context.environment, context.platform, context.docker, true));
  return typeof kept !== "string" && (kept?.digest ?? null) !== context.keptGatewayDigest ? "Nothing changed. The kept gateway folder changed. Retry install." : kept;
}

async function readHostKeptRestore(context: HostInstallContext, config: ConfigPlan["config"], paths: HostPaths, record: InstallRecord, locked?: VerifiedKept) {
  const kept = locked ?? (context.restoreKeptGateway === true ? await readVerifiedKeptGateways(context.environment, context.platform, context.docker) : undefined);
  if (typeof kept === "string") return kept;
  const state = classifyKeptTakeover(kept?.digest ?? context.keptGatewayDigest, record);
  if (state.kind === "conflict") return state.reason;
  if (state.kind === "in-progress" && context.restoreKeptGateway !== true) return "Gateway takeover is pending.";
  return kept === undefined || context.restoreKeptGateway !== true ? undefined : planKeptGatewayRestore(kept, config, paths.cairnState, record);
}

async function installUnderLock(request: HostInstallRequest, supplied: HostInstallContext, paths: HostPaths, programs: HostPrograms, manager: ServiceManager,
  folders: readonly (readonly [string, Ownership])[], stage: WriteStage, attempt: HostInstallAttempt, suppliedInspections?: ReadonlyMap<string, ServiceInspection>, kept?: VerifiedKept): Promise<InstallOutcome> {
  const planned = await planHostApplication(request, supplied, paths, programs, manager, stage, suppliedInspections, kept);
  if (planned.refusal !== undefined) return planned.refusal;
  const { context, configPlan, materials, record, linked, currentTunnel, plannedConfig, passphrase, minting, text, config, plans, notificationPlanningFailed,
    consent, restoreHerdr, checkHerdrRestart, keptRestore, inspections } = planned;
  attempt.install = linked;
  const publisherFolders = await folderBefore(dirname(paths.publisherConfigPath), configPlan.priorPublisherText !== configPlan.publisherText);
  const problems: string[] = [];
  const privateRefusal = await installWait(context, "securing private directories", context.clock ?? admissionClock, () => directoriesAtStage(paths, context, problems, "after-planning"), result => result === undefined && problems.length === 0);
  if (privateRefusal !== undefined) return { status: "refused", reason: privateRefusal };
  // Both phases retain the receipt opened under the install lock.
  const site = receiptSite(context.environment, context.platform, "install-host");
  await recordHostFolders(site, [...folders, ...publisherFolders]);
  record.receiptPath = receiptLocation(site);
  let step = "secret material publication";
  let configWritten = false;
  let connectorRun: ReturnType<typeof connectorWatch> | undefined;
  const backupPath = `${paths.configPath}.pre-upgrade`;
  const outage = hostOutage(context.environment, context.recordOutage);
  try {
    step = "kept gateway restoration";
    const problem = await restoreBeforeHostServices(keptRestore, context, paths, record, site, inspections, request);
    if (problem !== undefined) return { status: "refused", reason: problem };
    step = "secret material publication";
    await sweepPosixHostStages(paths, backupPath, context.platform);
    await installWait(context, "preparing keys", context.clock ?? admissionClock, () => publishHostCredential(paths, request.nodeId, materials, context.platform === "win32" ? context.writeOperations : undefined));
    step = "config commit";
    installStep(context, "saving configuration");
    const saveRestartMarks = () => {
      recordNotificationPlanning(record, notificationPlanningFailed && request.updateHold !== true);
      markApplicationPending(record, plans, request.updateHold === true
        ? plans.filter((plan) => isNotificationService(plan.spec)).map((plan) => serviceName(plan.spec.target)) : []);
      linked.intend(stage);
    };
    // Before the config: once Gemini is chosen there, no earlier order may delete it.
    if (request.modelGatewayKinds?.includes("gemini") === true && cancelGeminiRemoval(record)) await writeInstallRecord(paths.recordPath, record, context.writeOperations);
    const backupTarget = await prepareHostConfigBackup(paths, context.writeOperations, configPlan, text, currentTunnel.text, record, backupPath);
    configWritten = true;
    const backup = await saveHostConfigs(paths, text, configPlan, context, backupTarget, () => {
      saveRestartMarks();
      return writeInstallRecord(paths.recordPath, record, context.writeOperations);
    }, nextStep => { step = nextStep; });
    step = "host record write";
    await saveFirstHost(request.nodeId, context);
    await finishWindowsHostPublication(paths, configPlan, currentTunnel, context, record, saveRestartMarks, nextStep => { step = nextStep; });
    linked.setReleaseRoot(configPlan.releaseRoot);
    configPlan.movedLines.forEach(context.print ?? (() => undefined));
    printSavedPassphrase(context, paths, minting ? passphrase : undefined);
    printHostChecklist(plannedConfig, paths, context.print ?? (() => undefined), context.platform, context.guidedSetup);
    await saveVerifiedHostRecord(paths, configPlan, currentTunnel, context, record, nextStep => { step = nextStep; });
    if (stage === "configuration") return { status: "written", configPath: paths.configPath, role: "host", nodeId: request.nodeId };
    step = "release link switch";
    await linked.flip();
    step = "connector fleet mode publication";
    requireHostFleetMode(config, configPlan.fleetModelGateway);
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    await mkdir(paths.logDirectory, { recursive: true, mode: 0o700 });
    step = "service registration";
    const held = plans.some(startsHerdr) ? await restoreHerdr?.prepare(false, true) : undefined;
    if (held !== undefined) {
      if (configPlan.localToWeb) await linked.failed();
      return { status: "refused", reason: held };
    }
    // Herdr reads its setting only when it starts, so this is the last step before services are applied.
    await settleRestartPair(paths, context);
    const watch = connectorRun = connectorWatch(paths, context);
    const restoreGuard = linked.restoreGuards((linkTarget) => hostRestoreGuard(config, paths, context, backup, record, linkTarget, configPlan, text),
      linkRollbackCheck(config, context.environment, context.platform), configPlan.localToWeb);
    await applyThenClearTunnelStrays(() => applyHostServices(manager, plans, record, paths, context, notificationPlanningFailed, checkHerdrRestart, restoreGuard, consent,
      { planned: (plan) => linked.planned(plan), started: (plan) => { linked.started(plan); watch.applied(plan); } }, outage, config, request.updateHold === true), {
      platform: context.platform, config, tunnelConfigPath: paths.tunnelConfigPath, programs: programs.cloudflared === undefined ? [] : [programs.cloudflared],
      targets: () => [...plans.map((plan) => plan.spec.target), ...Object.values(record.services).map((saved) => saved.target)],
      record, persist: () => writeInstallRecord(paths.recordPath, record, context.writeOperations),
      sweep: input => installWait(context, "checking stray tunnel processes", context.clock ?? admissionClock, () => (context.tunnelStrays ?? sweepTunnelStrays)(input), result => result.refusal === undefined), print: context.print ?? (() => undefined),
      checking: () => { step = "stray tunnel check"; },
    });
    await installWait(context, "checking Herdr's user environment variables", context.clock ?? admissionClock, () => reconcileUserVariables({
      site, variables: plannedHerdrUserVariables(plans, context.platform), registry: context.userEnvironment, print: context.print ?? (() => undefined) }));
    await markInstallReceipt(site, "end");
    step = "readiness";
    await restoreHerdr?.restored();
    let readiness = await finishHostReadiness(request, context, paths, manager, config, plans, record, configPlan.tunnelText, outage);
    readiness = await linked.settle(readiness, (link) => servedRevisionProblem(config, link, context.servedRevision),
      (reason) => ({ status: "refused", reason, ...notificationRetryOutcome(record, paths.recordPath) }));
    const issues = readiness.status === "written" ? await restoreHerdr?.finish() : await restoreHerdr?.interrupted("Host services did not start");
    attempt.resumeIssues.push(...issues ?? []);
    attempt.additionKeptBack = plans.some((plan) => plan.keptBack === true);
    if (readiness.status === "written") {
      watch.finished();
      await completeVerifiedUpgrade(backupPath, backup, paths, configPlan.localToWeb);
      await retireLocalHostSignIns(config, paths, context.warn ?? context.print ?? console.warn, context.writeOperations);
      await context.onHostReady?.();
      step = "retired corpus sync cleanup";
      await retireHostCorpusSync(record, paths, context, manager, config);
      attempt.finishKept = keptCleanup(keptRestore, context.keptGatewayDigest, record, () => finishKeptGateway(keptRestore, paths.home, site, paths.recordPath, supplied.writeOperations));
    }
    if (request.modelGateway === true) step = "model gateway";
    return attempt.finishKept === undefined && keptRestore === undefined ? await installGatewayAfterHostReadiness(request, context, readiness, paths, record, config) : readiness;
  } catch (error) {
    await linked.failed();
    attempt.resumeIssues.push(...await restoreHerdr?.interrupted() ?? []);
    return hostInstallFailure(error, step, paths, record, plans);
  } finally {
    await outage.report();
    if (stage === "services") await recoverMemberHerdrConfig(paths, context.platform, context.writeOperations);
    // A rollback may have written the earlier config since.
    if (configWritten) await putRestartPairBack(paths, context);
    await connectorRun?.settle();
  }
}

const keptCleanup = (restored: unknown, digest: string | null | undefined, record: InstallRecord, finish: () => Promise<void>) =>
  digest !== undefined && (restored !== undefined || classifyKeptTakeover(digest, record).kind === "retiring") ? finish : undefined;

function cutoverRollbackRefusal(paths: HostPaths, error: unknown): InstallRefusal {
  const detail = error instanceof HostCutoverError ? error.message : hostInstallFailureCause(error).replace(/^[:;] /u, "");
  return { status: "refused", reason: `Host upgrade rollback could not finish. ${detail} Rerun install to recover from ${hostCutoverPath(paths)}.` };
}
async function restartLocalPlane(config: CairnConfig, text: string, record: InstallRecord, paths: HostPaths, context: HostInstallContext, herdr: string, manager: ServiceManager): Promise<void> {
  await settleRestartPair(paths, { platform: context.platform, writeOperations: context.writeOperations, print: context.print });
  const problems: string[] = [];
  const services = await requiredHostServices(config, text, undefined, paths, context, herdr, problems, record);
  for (const { spec, digest } of services.filter(({ spec }) => isCutoverService(serviceName(spec.target)))) {
    const plan = await planService(manager, spec, digest, record, false, problems);
    if (plan === undefined || problems.length > 0) throw new HostCutoverError(`Cannot restore service ${serviceName(spec.target)}. ${problems.join("; ")}`);
    markApplicationPending(record, [plan]);
    const confirm = await confirmSidecarRestart(manager, plan, record, paths.configPath, context);
    await applyServicePlan(manager, plan, record, paths.recordPath, context.writeOperations, confirm, { installRole: "host" });
  }
  if (services.length === 0) throw new HostCutoverError(`Cannot plan local host services. ${problems.join("; ")}`);
}

async function restoreBeforeHostServices(restore: Exclude<Awaited<ReturnType<typeof readHostKeptRestore>>, string>, context: HostInstallContext,
  paths: HostPaths, record: InstallRecord, site: ReturnType<typeof receiptSite>, inspections: ReadonlyMap<string, ServiceInspection>, request: HostInstallRequest): Promise<string | undefined> {
  if (restore === undefined) return undefined;
  const connector = inspections.get(serviceName(hostServiceTarget(context, "connector")));
  if (record.keptGatewayRestore?.phase !== "swept" && connector?.status !== "absent") {
    return connector?.status === "present" ? "Uninstall the existing connector service before taking over kept gateways."
      : "Cannot verify that the connector service is absent.";
  }
  return installWait(context, "restoring kept gateways", context.clock ?? admissionClock, () => restoreKeptGateway(restore, {
    state: paths.cairnState, recordPath: paths.recordPath, record, site, platform: context.platform,
    retry: Object.fromEntries(keptRetryFields.flatMap(field => request[field] === undefined ? [] : [[field, request[field]]])),
    operations: context.writeOperations, print: context.print, signal: context.signal,
    ...(context.sweepKeptKeys === undefined ? {} : { sweep: context.sweepKeptKeys }),
    sweepStages: targets => context.platform === "win32" ? sweepWindowsHostStages(paths, context, targets) : sweepWriterTemps(targets),
    persist: () => writeInstallRecord(paths.recordPath, record, context.writeOperations, true),
  }), result => result === undefined);
}

function hostInstallFailure(error: unknown, step: string, paths: HostPaths, record: InstallRecord, plans: readonly ServicePlan[]): InstallOutcome {
  if (error instanceof Error && error.message === LEGACY_CORPUS_CHANGED) return { status: "refused", reason: LEGACY_CORPUS_CHANGED };
  if (error instanceof HerdrConsentRequired) return error.outcome;
  const cause = hostInstallFailureCause(error);
  return { status: "refused", reason: `host install failed during ${step}${cause}; rerun${herdrRerunHint(plans, record)} to recover from ${paths.configPath} and ${paths.recordPath}`,
    ...(error instanceof ConfigPublicationError ? { publicationOutcome: error.outcome } : {}),
    ...notificationRetryOutcome(record, paths.recordPath) };
}

function checkingHostConfigFailure(error: ConfigPublicationError): Extract<InstallOutcome, { status: "refused" }> {
  return { status: "refused", publicationOutcome: error.outcome, reason: "host install failed while checking configuration" + hostInstallFailureCause(error) };
}

function catchHostConfigFailure(error: unknown): Extract<InstallOutcome, { status: "refused" }> {
  if (!(error instanceof ConfigPublicationError)) throw error;
  return checkingHostConfigFailure(error);
}

function planSidecarPassphrase(config: import("./host-install-config.ts").ConfigPlan["config"]) {
  const token = config.sidecar.authToken;
  const minting = token === null || token === undefined;
  const passphrase = new SecretValue(minting ? randomBytes(32).toString("base64url") : token);
  const plannedConfig = minting ? { ...config, sidecar: { ...config.sidecar, authToken: passphrase.reveal() } } : config;
  return { plannedConfig, passphrase, minting };
}

function savedInstallSnapshot(path: string, context: HostInstallContext) {
  return context.platform === "win32" && context.writeOperations?.readSnapshot !== undefined
    ? readConfigFileSnapshot(path, undefined, context.writeOperations) : Promise.resolve(undefined);
}

async function checkSavedTunnel(paths: HostPaths, proposed: string | undefined, recordedDigest: string | null, overwrite: boolean, problems: string[], context: HostInstallContext) {
  const snapshot = proposed === undefined ? undefined : await savedInstallSnapshot(paths.tunnelConfigPath, context);
  const current = snapshot === undefined ? await readOptionalText(paths.tunnelConfigPath) : snapshot.text;
  if (current !== undefined && current !== proposed && digest(current) !== recordedDigest && !overwrite) problems.push(`${paths.tunnelConfigPath}: modified tunnel config requires --overwrite`);
  return { text: current, baseline: snapshot?.baseline };
}

async function publishHostTunnel(paths: HostPaths, planned: string | undefined, prior: Awaited<ReturnType<typeof checkSavedTunnel>>, context: HostInstallContext, record: InstallRecord): Promise<void> {
  if (planned === undefined) return;
  await commitIfChanged(paths.tunnelConfigPath, prior.text, planned, context, prior.baseline);
  record.tunnelDigest = digest(planned);
}

function printSavedPassphrase(context: HostInstallContext, paths: HostPaths, passphrase: SecretValue | undefined): void {
  if (passphrase === undefined) {
    context.print?.(`Sidecar passphrase was set earlier; stored in ${paths.configPath} (owner only).`);
    return;
  }
  context.print?.(`Sidecar passphrase: ${passphrase.reveal()}`);
  if (!(context.stdoutIsTerminal ?? process.stdout.isTTY)) context.warn?.(`stdout is not a terminal; the sidecar passphrase was written there. Recover it from ${paths.configPath} (owner only).`);
}

async function recordHostFolders(site: ReturnType<typeof receiptSite>, folders: readonly (readonly [string, Ownership])[]): Promise<void> {
  for (const [folder, ownership] of folders) await recordInstallWrite(site, { kind: "folder", path: folder }, ownership);
}

function hostInstallFailureCause(error: unknown): string {
  return error instanceof HostServiceFailure || error instanceof ConfigPublicationError || error instanceof FleetModePublicationError || error instanceof HostRecordFailure || error instanceof TunnelStrayRefusal || error instanceof ServiceReplacementBlocked
    ? `: ${error.message}` : "; details redacted";
}

class FleetModePublicationError extends Error {}
class HostRecordFailure extends Error {}

/** The record holds no secret, so its failure is reported in full: this step decides whether the host starts. */
async function saveFirstHost(nodeId: string, context: HostInstallContext): Promise<void> {
  try { await recordFirstHost(nodeId, context.environment, context.writeOperations); }
  catch (error) {
    if (error instanceof ConfigPublicationError) throw error;
    throw new HostRecordFailure(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

function requireHostFleetMode(config: CairnConfig, mode: InstallRecord["fleetModelGateway"]): void {
  const problem = saveHostFleetMode(config, mode);
  if (problem !== undefined) throw new FleetModePublicationError(problem);
}

function saveHostFleetMode(config: CairnConfig, mode: InstallRecord["fleetModelGateway"]): string | undefined {
  if (mode === undefined) return undefined;
  if (config.connector === undefined) return "The fleet mode record has no connector state root.";
  const applied = mode === "own-logins" ? { mode: "own-logins" as const }
    : { mode: "gateway" as const, gatewayNodeId: config.modelRelay!.gatewayNodeId, relayUrl: `wss://${config.tunnel.relayHostname}` };
  const written = installFleetModeRecord(fleetModeRecordPath(config.connector.paths.stateRoot), applied);
  return written.written ? undefined : `The fleet mode record could not be saved: ${written.error}; the connector was not restarted.`;
}

async function installGatewayAfterHostReadiness(request: HostInstallRequest, context: HostInstallContext, readiness: InstallOutcome,
  paths: HostPaths, record: InstallRecord, config: CairnConfig): Promise<InstallOutcome> {
  if (readiness.status !== "written") return readiness;
  if (request.modelGateway !== true) {
    await stageHostMuseHelper({ adapter: context.docker, record, environment: context.environment, platform: context.platform,
      print: context.print, signal: context.signal });
    const clock = context.clock ?? admissionClock;
    const lines = await installWait({ progress: context.progress }, "checking gateway versions", clock, () => earlierGatewayPinLines(context.docker, record, clock, context.signal));
    for (const line of lines) context.print?.(line);
    await addHostGeminiPage(context, record);
    return readiness;
  }
  // Flag validation pairs --model-gateway with --model-gateway-machine, which needs --relay-hostname.
  if (request.relayHostname === undefined) return { status: "refused", reason: "--model-gateway on a host needs --relay-hostname", ...notificationRetryOutcome(record, paths.recordPath) };
  installStep(context, "installing model gateway");
  const gatewayProblem = await installModelGateway({
    adapter: context.docker,
    codexGatewayImage: config.connector?.codexGatewayImage,
    askForSignIn: false,
    sidecarPort: config.sidecar.port,
    ...(context.modelGatewayRuntime?.signal === undefined ? {} : { signal: context.modelGatewayRuntime.signal }),
    stateDirectory: paths.cairnState,
    rerunCommand: hostGatewayRerunCommand(request.nodeId, request.relayHostname),
    platform: context.platform,
    receipt: receiptSite(context.environment, context.platform, "model-gateway"),
    writeOperations: context.writeOperations,
    record,
    ...(request.modelGatewayKinds === undefined ? {} : { balancers: request.modelGatewayKinds }),
    removeGemini: request.removeGemini === true,
    persist: () => writeInstallRecord(paths.recordPath, record, context.writeOperations).catch((cause: unknown) => {
      if (!(cause instanceof ConfigPublicationError)) throw cause;
      const message = cause.outcome === "confirmed-refused" ? "Model gateway setup incomplete (confirmed-refused), prior record kept at "
        : "Model gateway record unconfirmed at ";
      throw new ConfigPublicationError(cause.outcome, message + paths.recordPath, { cause });
    }),
    print: context.print ?? (() => undefined),
    clock: context.clock ?? admissionClock,
    ...(context.progress === undefined ? {} : { progress: context.progress }),
    ...(context.modelGatewayRuntime?.telemetry === undefined ? {} : { telemetry: context.modelGatewayRuntime.telemetry }),
    ...(context.modelGatewayRuntime?.plan === undefined ? {} : { planOverride: context.modelGatewayRuntime.plan }),
    ...(context.modelGatewayRuntime?.createPrivateDirectories === undefined ? {} : { createPrivateDirectories: context.modelGatewayRuntime.createPrivateDirectories }),
  });
  if (gatewayProblem !== undefined) return { status: "refused", reason: gatewayProblem, ...notificationRetryOutcome(record, paths.recordPath) };
  await addHostGeminiPage(context, record);
  return readiness;
}

function addHostGeminiPage(context: HostInstallContext, record: InstallRecord): Promise<void> {
  const { signal, plan, proveGeminiFilter } = context.modelGatewayRuntime ?? {};
  return addGeminiPage({ adapter: context.docker, record, environment: context.environment, print: context.print, progress: context.progress, signal,
    name: plan?.cliproxyName, prove: proveGeminiFilter });
}

async function applyHostServices(manager: ServiceManager, plans: readonly ServicePlan[], record: import("./host-install-record.ts").InstallRecord,
  paths: HostPaths, context: HostInstallContext, notificationPlanningFailed: boolean, checkHerdrRestart: ReturnType<typeof herdrRestartCheck>,
  restoreGuard: ReturnType<typeof hostRestoreGuard>, consent: boolean, linked: Pick<LinkedInstall, "planned" | "started">, outage: HostOutage, config: CairnConfig, updateHold: boolean): Promise<void> {
  if (notificationRetirementOwed(updateHold, notificationPlanningFailed, plans)) {
    const target = context.platform === "win32"
      ? { kind: "windows-task" as const, taskName: `${context.servicePrefix}notify`.toLowerCase() }
      : { kind: "launchd" as const, label: `${context.servicePrefix}notify` };
    try { await installWait(context, "checking notification service", context.clock ?? admissionClock, () => retireNotificationService(manager, target, record, paths.recordPath, context.writeOperations)); }
    catch (error) {
      if (error instanceof ConfigPublicationError) throw error;
      record.notificationRetry = { operation: "retirement" };
      await writeInstallRecord(paths.recordPath, record, context.writeOperations);
    }
  }
  const clock = context.clock ?? admissionClock;
  for (const plan of plans) {
    // Held for an update: notify is recorded with its definitions but never started or restarted,
    // even when its definitions are unchanged and the plan would otherwise skip.
    if (isHeldNotification(updateHold, plan)) {
      await recordHeldNotification(manager, plan, record, paths, context);
      continue;
    }
    if (plan.operation === "skip") continue;
    if (isHerdrService(serviceName(plan.spec.target))) requireHerdrConsent(plan, consent);
    const confirm = await confirmSidecarRestart(manager, plan, record, paths.configPath, context);
    const { beforeStop, outer, inner } = serviceRestartProgress(context, plan, checkHerdrRestart);
    const confirmOutage = await watchSidecarRestart(plan, context, config, outage);
    try { await installWait(outer, `${serviceOperationLabel(plan.operation)} ${serviceName(plan.spec.target).split(".").at(-1)}`, clock, () => applyServicePlan(manager, linked.planned(plan), record, paths.recordPath, context.writeOperations, confirm, { ...inner, clock, installRole: "host", restartHerdr: consent },
      (applied) => recordServicePlan(receiptSite(context.environment, context.platform, "install-host"), applied), beforeStop, restoreGuard(plan)));
      linked.started(plan);
      confirmOutage(); }
    catch (error) {
      if (!isNotificationService(plan.spec) || error instanceof ConfigPublicationError) throw error;
      record.notificationRetry = { operation: "application" };
      await writeInstallRecord(paths.recordPath, record, context.writeOperations);
    }
  }
}

function notificationRetirementOwed(updateHold: boolean, planningFailed: boolean, plans: readonly ServicePlan[]): boolean {
  return !updateHold && !planningFailed && !plans.some((plan) => isNotificationService(plan.spec));
}

function isHeldNotification(updateHold: boolean, plan: ServicePlan): boolean {
  return updateHold && isNotificationService(plan.spec);
}

/** Records a held notify plan's definitions without applying them, stops a copy that is already running, and owes no restart. */
async function recordHeldNotification(manager: ServiceManager, plan: ServicePlan, record: InstallRecord, paths: HostPaths, context: HostInstallContext): Promise<void> {
  const name = serviceName(plan.spec.target);
  const saved = record.services[name] ?? (record.services[name] = { target: plan.spec.target, recorded: null, pending: null, adopted: plan.adopted, appliedDigest: null });
  const inspection = await manager.inspect(plan.spec.target);
  if (inspection.status === "present") {
    if (!savedServiceOwnsDefinitions(saved, inspection.definitions)) throw new Error("held notification service is not owned; refusing to stop it");
    const removed = await manager.remove(plan.spec.target);
    if (removed.outcome !== "removed") throw new Error(`held notification service could not be stopped (${removed.outcome})`);
    saved.recorded = null;
    saved.appliedDigest = null;
  }
  saved.pending = plan.definitions;
  saved.adopted = plan.adopted;
  record.pendingRestarts = record.pendingRestarts.filter((pending) => pending !== name);
  await writeInstallRecord(paths.recordPath, record, context.writeOperations);
}

/** Starts the look for the replace that restarts the sidecar; the result confirms that replace, and does nothing for the others. */
async function watchSidecarRestart(plan: ServicePlan, context: HostInstallContext, config: CairnConfig, outage: HostOutage): Promise<() => void> {
  if (plan.operation !== "replace" || !serviceName(plan.spec.target).endsWith(".sidecar")) return () => undefined;
  await outage.watch((signal) => (context.sidecarHealth ?? sidecarReachable)(config, signal), (milliseconds, signal) => admissionClock.wait(milliseconds, signal));
  return () => outage.confirm();
}

async function retainPreUpgradeConfig(path: string | undefined, prior: string | undefined, next: string, operations: HostInstallContext["writeOperations"]): Promise<{ text: string | undefined; created: boolean }> {
  if (path === undefined) return { text: undefined, created: false };
  const saved = await readOptionalText(path);
  if (saved !== undefined || prior === undefined || prior === next) return { text: saved, created: false };
  // A crash after the Cairn move still needs the prior bytes on disk.
  await writeConfigFileAtomically(path, prior, { replaceExisting: false }, operations);
  return { text: prior, created: true };
}

async function completeVerifiedUpgrade(path: string, backup: string | undefined, paths: HostPaths, cutover: boolean): Promise<void> {
  if ((cutover ? await readOptionalText(path) : backup) !== undefined) await unlink(path);
  if (cutover) await unlink(hostCutoverPath(paths));
}

/** The earliest start among the processes in every recorded task's job; one unreadable job or start makes it unknown. */
async function oldestLiveStart(record: InstallRecord, processes: TaskProcessReader | undefined): Promise<OldestLiveStart> {
  let oldest = Number.POSITIVE_INFINITY;
  for (const service of Object.values(record.services)) {
    if (service.target.kind !== "windows-task") continue;
    const reading = await (processes ?? readTaskJobProcesses)(service.target.taskName);
    if ("failure" in reading) return { kind: "unknown" };
    for (const process of reading.job === "present" ? reading.processes : []) {
      const started = Date.parse(process.createdAt ?? "");
      if (Number.isNaN(started)) return { kind: "unknown" };
      oldest = Math.min(oldest, started);
    }
  }
  return oldest === Number.POSITIVE_INFINITY ? { kind: "none" } : { kind: "at", time: new Date(oldest).toISOString() };
}

/** `linkTarget` is the release a flip-back points `current` at, which a restored definition naming the link launches. */
function hostRestoreGuard(config: CairnConfig, paths: HostPaths, context: HostInstallContext, backup: string | undefined, record: InstallRecord, linkTarget: string | undefined, configPlan: ConfigPlan, text: string) {
  return (plan: ServicePlan): Parameters<ServiceManager["replace"]>[3] => {
    const target = plan.spec.target;
    const component = serviceName(target).split(".").at(-1);
    const cutover = configPlan.localToWeb && isCutoverService(serviceName(target));
    if (!cutover && component !== "relay" && component !== "sidecar") return undefined;
    return async (previous) => {
      try {
        if (cutover) await restoreCutoverConfig(paths.configPath, configPlan.priorConfigText!, text, context.writeOperations);
        if (component !== "relay" && component !== "sidecar") return undefined;
        const version = await fleetStoreVersion(config, context.environment, context.platform);
        if (version === undefined) return ROLLBACK_INPUTS_UNVERIFIED;
        if (version === 2) {
          const suffix = ["packages", component === "relay" ? "model-relay" : "sidecar", "dist", "bin.js"];
          const rules = pathRulesFor(context.platform);
          const launched = restoredRelease(recordedProgramArguments(previous, target.kind), suffix, linkTarget ?? record.services[serviceName(target)]?.startedRelease, rules);
          if (launched === undefined) return ROLLBACK_INPUTS_UNVERIFIED;
          return launched !== null && releaseReadsRegistryV2(launched, component === "relay" ? "relay" : "host") ? undefined : ROLLBACK_TARGET_INCOMPATIBLE;
        }
        if (backup !== undefined) {
          await writeConfigFileAtomically(paths.configPath, backup, { replaceExisting: true }, context.writeOperations);
          // Before the old services start: a rollback to a config without the switch has nobody else to restore.
          await putRestartPairBack(paths, context);
        }
        return undefined;
      } catch { return ROLLBACK_INPUTS_UNVERIFIED; }
    };
  };
}

/** The fleet store's declared version, or undefined when the store cannot be read. */
async function fleetStoreVersion(config: CairnConfig, environment: HostInstallContext["environment"], platform: HostInstallContext["platform"]): Promise<number | undefined> {
  let version = 0;
  const state = await readRegistrySnapshot(resolveFleetStatePath(config.sidecar.fleet?.statePath, environment), platform, undefined, (declared) => { version = declared; });
  return state.kind === "present" || state.kind === "missing" ? version : undefined;
}

/** The restore guard's v2 check for a flip-back that restores no definition: each applied relay or sidecar must read the store. */
function linkRollbackCheck(config: CairnConfig, environment: HostInstallContext["environment"], platform: HostInstallContext["platform"]) {
  return async (release: string, applied: readonly string[]): Promise<string | undefined> => {
    const scopes = applied.map((name) => name.split(".").at(-1)).flatMap((component) => component === "relay" ? ["relay" as const] : component === "sidecar" ? ["host" as const] : []);
    if (scopes.length === 0) return undefined;
    try {
      const version = await fleetStoreVersion(config, environment, platform);
      if (version === undefined) return ROLLBACK_INPUTS_UNVERIFIED;
      return version !== 2 || scopes.every((scope) => releaseReadsRegistryV2(release, scope)) ? undefined : ROLLBACK_TARGET_INCOMPATIBLE;
    } catch { return ROLLBACK_INPUTS_UNVERIFIED; }
  };
}

async function directoriesAtStage(paths: HostPaths, context: HostInstallContext, problems: string[], stage: "before-planning" | "after-planning"): Promise<string | undefined> {
  const windows = context.platform === "win32";
  if (windows !== (stage === "after-planning")) return undefined;
  return checkedHostDirectories(paths, context, problems);
}

async function checkedHostDirectories(paths: HostPaths, context: HostInstallContext, problems: string[]): Promise<string | undefined> {
  if (context.platform !== "win32") { await checkSecretDirectories(paths, problems); return undefined; }
  try { await (context.privatePublication ?? secureWindowsPrivateDirectories)(paths); }
  catch (error) { return `Windows private publication refused before secret bytes: ${error instanceof Error ? error.message : String(error)}`; }
  return undefined;
}

/** Whether the host's services came up: the sidecar answers and its feed reads, and the connector can spawn. */
export async function waitForHostServices(context: HostInstallContext, config: ReturnType<typeof configSchema.parse>, manager: ServiceManager,
  agentKinds: NonNullable<InstallRecord["agentKinds"]>, services: readonly ServiceSpec[], paths: HostPaths, relayMustResolve = false, onHttpReady: () => void = () => undefined, updateHold = false) {
  const clock = context.clock ?? admissionClock;
  let ready = await installWait(context, "waiting for services to start", clock, (endLine) => (context.readiness ?? checkHostReadiness)({ config, agentKinds, manager, services, logDirectory: paths.logDirectory, clock, updateHold,
    relayMustResolve, onHttpReady, print: (line) => { endLine(); context.print?.(line); } }), (result) => result.ready);
  if (ready.ready && context.readiness === undefined) {
    ready = await installWait(context, "checking connector spawn readiness", clock, async (): Promise<SpawnReadiness> => {
      const connector = config.connector;
      if (connector === undefined) return { ready: false, reason: "Spawn relay unavailable" };
      try {
        const stateRoot = connector.paths.stateRoot;
        const key = await loadSpawnRelayKey(connector.uplink.credentialPath, stateRoot);
        return await requestSpawnReadiness(resolveSpawnRelaySocketPath(stateRoot), key, AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS));
      } catch (error) {
        return { ready: false, reason: `Spawn relay unavailable (${error instanceof Error ? error.message : "check failed"})` };
      }
    }, (result) => result.ready);
  }
  return ready;
}

async function finishHostReadiness(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, manager: ServiceManager, config: ReturnType<typeof configSchema.parse>, plans: ServicePlan[], record: import("./host-install-record.ts").InstallRecord, tunnelText: string | undefined, outage: HostOutage): Promise<InstallOutcome> {
  const agentKinds = record.agentKinds;
  if (agentKinds === undefined || agentKinds.length === 0) return { status: "refused", reason: "installed agent kinds are missing" };
  const clock = context.clock ?? admissionClock;
  const ready = await waitForHostServices(context, config, manager, agentKinds, plans.map((plan) => plan.spec).filter((spec) => !isNotificationService(spec)), paths,
    context.guidedSetup === true && request.tunnelId !== undefined, () => outage.answered(), request.updateHold === true);
  const notificationName = context.platform === "win32" ? `${context.servicePrefix}notify`.toLowerCase() : `${context.servicePrefix}notify`;
  if (ready.ready) {
    await verifyPlannedAntigravity(manager, plans, record, { clock, progress: context.progress, phases: context.phases, print: line => context.print?.(line) });
    record.pendingRestarts = request.updateHold === true ? [] : record.pendingRestarts.filter((name) => name === notificationName);
    recordAntigravityRegistration(record, plans);
  }
  if (record.pendingRestarts.includes(notificationName)) record.notificationRetry ??= { operation: "application" };
  await writeInstallRecord(paths.recordPath, record, context.writeOperations);
  const retry = notificationRetryOutcome(record, paths.recordPath);
  if (record.notificationRetry !== undefined) context.print?.(`notifications: service ${record.notificationRetry.operation} unconfirmed; rerun install to retry`);
  if (!ready.ready) return { status: "refused", reason: ready.reason, ...retry };
  context.print?.(!expectedHostCompletion(hostInstallMode(config)).requiresCloudflared
    ? "access: local only (this computer)"
    : tunnelText === undefined ? "tunnel: run cairn setup connect" : "tunnel: registered; public hostnames have not been checked");
  return { status: "written", configPath: paths.configPath, role: "host", nodeId: request.nodeId, ...retry };
}

async function checkedHostMaterials(paths: HostPaths, nodeId: string, context: HostInstallContext, problems: string[]) {
  return inspectHostCredential(paths, nodeId, problems);
}

async function checkedHostServicePlans(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths, programs: HostPrograms, manager: ServiceManager, record: import("./host-install-record.ts").InstallRecord, config: ReturnType<typeof configSchema.parse>, text: string, tunnelText: string | undefined, problems: string[], suppliedInspections?: ReadonlyMap<string, ServiceInspection>): Promise<Readonly<{ plans: ServicePlan[]; notificationPlanningFailed: boolean; inspections: Map<string, ServiceInspection> }>> {
  const inspections = new Map<string, ServiceInspection>(suppliedInspections);
  const inspectingManager: ServiceManager = {
    ...manager,
    async inspect(target, options) {
      const name = serviceName(target);
      if (options === undefined) {
        const cached = inspections.get(name);
        if (cached !== undefined) return cached;
      }
      const reading = await manager.inspect(target, options);
      if (options === undefined) inspections.set(name, reading);
      return reading;
    },
  };
  const problemsBeforeTunnel = problems.length;
  const tunnel = hostTunnelService(tunnelText, programs.cloudflared, problems);
  const required = problems.length > problemsBeforeTunnel ? [] : await requiredHostServices(config, text, tunnel, paths, context, programs.herdr, problems, record);
  const plans: ServicePlan[] = [];
  for (const service of required) {
    const plan = await timeInstallOperation(context, `planning ${serviceName(service.spec.target)}`, () =>
      planService(inspectingManager, service.spec, service.digest, record, request.overwrite, problems, undefined, request.restartHerdr === true));
    if (plan !== undefined) plans.push(plan);
  }
  if (context.platform !== "win32") await checkHerdrSocket(inspectingManager, plans, config.daemon.stateFeedUrl, problems);
  else {
    const herdrPlan = plans.find((plan) => serviceName(plan.spec.target).endsWith(".herdr"));
    if (herdrPlan !== undefined) problems.push(...await checkWindowsHerdrPrincipal({
      manager: inspectingManager, herdrPlan, recordedService: record.services[serviceName(herdrPlan.spec.target)] ?? null,
      feedUrl: config.daemon.stateFeedUrl, clientUrl: config.connector?.daemon.clientSocketUrl ?? "",
    }));
  }
  let notificationPlanningFailed = false;
  try {
    const notification = notificationHostService(config, text, paths, context);
    if (notification !== undefined) {
      const notificationProblems: string[] = [];
      const plan = await timeInstallOperation(context, `planning ${serviceName(notification.spec.target)}`, () =>
        planService(inspectingManager, notification.spec, notification.digest, record, request.overwrite, notificationProblems));
      if (plan === undefined || notificationProblems.length > 0) notificationPlanningFailed = true;
      else plans.push(plan);
    }
  } catch { notificationPlanningFailed = true; }
  return { plans, notificationPlanningFailed, inspections };
}

export async function confirmSidecarRestart(manager: ServiceManager, plan: ServicePlan, record: import("./host-install-record.ts").InstallRecord, configPath: string, context: HostInstallContext): Promise<(() => Promise<boolean>) | undefined> {
  const name = serviceName(plan.spec.target);
  const saved = record.services[name];
  if (!name.endsWith(".sidecar") || plan.operation !== "replace" || saved?.recorded === null || saved?.recorded === undefined) return undefined;
  const recorded = saved.recorded;
  return installWait(context, "checking sidecar process", context.clock ?? admissionClock, async () => {
    if (context.platform === "win32") {
      return () => waitForServiceRestart(context.clock ?? admissionClock, async () => {
        const current = await manager.inspect(plan.spec.target);
        return current.status === "present" && current.loaded && current.running && windowsTaskAssetHealthy(current.definitions, current.assetHealth);
      });
    }
    const inspect = context.hostAdmission?.inspectService ?? ((service, path) => inspectOwnedSidecar(manager, service, path, context.hostAdmission?.command));
    const previous = await inspect({ target: plan.spec.target, definitions: recorded }, configPath);
    const runtimeDigest = (context.releaseDigest ?? readSidecarRuntimeDigest)(context.repositoryRoot);
    const configText = await readOptionalText(configPath);
    if (configText === undefined || digest(JSON.stringify({ config: planeConfigDigest(configText), release: runtimeDigest })) !== plan.digest) throw new Error("runtime inputs changed before application");
    return () => waitForServiceRestart(context.clock ?? admissionClock, async () => {
      const current = await inspect({ target: plan.spec.target, definitions: plan.definitions }, configPath).catch((error: unknown) => {
        if (error instanceof ServiceProcessStarting) return undefined;
        throw error;
      });
      if (current === undefined) return false;
      return (context.releaseDigest ?? readSidecarRuntimeDigest)(context.repositoryRoot) === runtimeDigest && current.running && current.loaded && current.pid !== undefined && (!previous.running || previous.pid !== current.pid);
    });
  });
}

async function commitIfChanged(path: string, previous: string | undefined, text: string, context: InstallContext, baseline?: ConfigFileBaseline): Promise<void> {
  if (previous !== text) await writeConfigFileAtomically(path, text, {
    replaceExisting: previous !== undefined, ...(baseline === undefined ? {} : { baseline }),
  }, context.writeOperations);
}

async function saveHostConfigs(paths: HostPaths, text: string, plan: ConfigPlan, context: HostInstallContext, backupPath: string | undefined,
  savePosixMarks: () => Promise<void>, step: (label: string) => void): Promise<string | undefined> {
  if (context.platform !== "win32") await savePosixMarks();
  await verifyLegacyHostPlan(context, plan);
  if (context.platform === "win32") return publishWindowsHostConfigs(paths, text, plan, context, backupPath);
  const clock = context.clock ?? admissionClock;
  await installWait(context, "saving publisher configuration", clock, () => commitIfChanged(paths.publisherConfigPath, plan.priorPublisherText, plan.publisherText, context));
  step(`Cairn config commit (publisher committed at ${paths.publisherConfigPath}; Cairn config not yet confirmed)`);
  const backup = await retainPreUpgradeConfig(backupPath, plan.priorConfigText, text, context.writeOperations);
  await installWait(context, "saving Cairn configuration", clock, () => commitIfChanged(paths.configPath, plan.priorConfigText, text, context));
  step(`committed config verification (${paths.publisherConfigPath} and ${paths.configPath}; coherence not yet confirmed)`);
  await installWait(context, "checking saved configuration", clock, () => verifyCommittedHostConfigs(paths, text, plan.publisherText));
  return backup.text;
}

async function finishWindowsHostPublication(paths: HostPaths, plan: ConfigPlan, tunnel: Awaited<ReturnType<typeof checkSavedTunnel>>,
  context: HostInstallContext, record: InstallRecord, saveRestartMarks: () => void, step: (label: string) => void): Promise<void> {
  if (context.platform !== "win32") return;
  step("tunnel configuration write");
  await publishHostTunnel(paths, plan.tunnelText, tunnel, context, record);
  saveRestartMarks();
}

async function saveVerifiedHostRecord(paths: HostPaths, plan: ConfigPlan, tunnel: Awaited<ReturnType<typeof checkSavedTunnel>>,
  context: HostInstallContext, record: InstallRecord, step: (label: string) => void): Promise<void> {
  if (context.platform !== "win32") await publishHostTunnel(paths, plan.tunnelText, tunnel, context, record);
  // Recorded only after the config holds the matching relay, so a recorded gateway always has one.
  if (plan.fleetModelGateway !== undefined) record.fleetModelGateway = plan.fleetModelGateway;
  if (context.platform === "win32") step("pending restart record write");
  await writeInstallRecord(paths.recordPath, record, context.writeOperations);
}

async function recoverCutoverAtStart(paths: HostPaths, context: HostInstallContext, request: HostInstallRequest,
  sweepWindowsStages: () => Promise<void>, recover: () => Promise<InstallRefusal | undefined>): Promise<InstallRefusal | undefined> {
  const pending = await hostCutoverPending(paths);
  if (pending && request.expectHostStateFile !== undefined) return { status: "refused", reason: "Finish the pending web address upgrade before using --expect-host-state." };
  await sweepWindowsStages();
  if (!pending) return undefined;
  const problems: string[] = [];
  await checkCutoverDirectories(paths, problems, context.platform);
  if (problems.length > 0) return cutoverRollbackRefusal(paths, new HostCutoverError(problems.join("; ")));
  await sweepPosixHostStages(paths, `${paths.configPath}.pre-upgrade`, context.platform);
  return recover();
}
async function sweepPosixHostStages(paths: HostPaths, backupPath: string, platform: NodeJS.Platform): Promise<void> {
  if (platform !== "win32") await sweepWriterTemps([paths.configPath, backupPath, hostCutoverPath(paths), paths.publisherConfigPath, paths.credentialPath, paths.tunnelConfigPath, paths.recordPath, join(paths.cairnState, HOST_RECORD_FILE_NAME)]);
}

async function sweepWindowsHostStages(paths: HostPaths, context: HostInstallContext, restoreTargets?: readonly string[]): Promise<void> {
  if (context.platform !== "win32" || context.writeOperations?.readSnapshot === undefined) return;
  const clock = context.clock ?? admissionClock;
  const sweep = () => sweepWindowsPublicationTemps(restoreTargets ?? [
    paths.configPath, `${paths.configPath}.pre-upgrade`, hostCutoverPath(paths), paths.publisherConfigPath, paths.recordPath,
    paths.credentialPath, paths.keyPath, `${paths.keyPath}.pub`, paths.tunnelConfigPath, join(paths.cairnState, HOST_RECORD_FILE_NAME),
  ], context.warn ?? context.print ?? console.warn, { now: () => clock.now(), after: delay => clock.wait(delay, new AbortController().signal) });
  if (restoreTargets === undefined) await installWait(context, "checking staged configuration", clock, sweep);
  else await sweep();
}

type VerifiedBaseline = NonNullable<ConfigFileBaseline>;

async function stagedHostBaseline(path: string, operations: ConfigWriteOperations): Promise<VerifiedBaseline> {
  const { baseline } = await readConfigFileSnapshot(path, () => undefined, operations);
  if (baseline === null) throw new WindowsPrivatePublicationError("Staging absent at " + path);
  return baseline;
}

export function pinInstallRecordWrites(path: string, expected: ConfigFileBaseline, operations: ConfigWriteOperations): ConfigWriteOperations {
  return {
    ...operations,
    async commitReplacing(source, target, baseline) {
      if (target !== path) return operations.commitReplacing(source, target, baseline);
      const staged = await stagedHostBaseline(source, operations);
      try {
        if (expected === null) await operations.commitWithoutReplacing(source, target, expected);
        else await operations.commitReplacing(source, target, expected);
      } catch (error) {
        // A write can land and still throw; the next save has to replace what is there now.
        const found = await stagedHostBaseline(target, operations).catch((unread: unknown) => unread instanceof Error ? unread : new Error(String(unread)));
        if (!(found instanceof Error)) { if (found.identity === staged.identity && found.digest === staged.digest) expected = found; }
        else if (error instanceof Error) error.message += `. The record could not be read back: ${found.message}`;
        throw error;
      }
      expected = staged;
    },
  };
}

async function publishWindowsHostConfigs(paths: HostPaths, text: string, plan: ConfigPlan, context: HostInstallContext, backupPath: string | undefined): Promise<string | undefined> {
  const clock = context.clock ?? admissionClock;
  try {
    const backup = await retainPreUpgradeConfig(backupPath, plan.priorConfigText, text, context.writeOperations);
    const config = await installWait(context, "saving Cairn configuration", clock,
      () => publishWindowsHostFile(paths.configPath, text, plan.priorConfigText, context, plan.windowsPrior?.config?.baseline))
      .catch(async (error: unknown) => {
        if (backupPath !== undefined && backup.created && error instanceof ConfigPublicationError && error.outcome === "confirmed-refused") {
          try { await context.writeOperations!.removeFile(backupPath); }
          catch { (context.warn ?? context.print ?? console.warn)("Pre-upgrade copy left at " + backupPath); }
        }
        throw error;
      });
    const publisher = await installWait(context, "saving publisher configuration", clock,
      () => publishWindowsHostFile(paths.publisherConfigPath, plan.publisherText, plan.priorPublisherText, context, plan.windowsPrior?.publisher?.baseline));
    await installWait(context, "checking saved configuration", clock, async () => {
      await verifyWindowsHostFile(paths.configPath, config, context.writeOperations);
      await verifyWindowsHostFile(paths.publisherConfigPath, publisher, context.writeOperations);
      await verifyCommittedHostConfigs(paths, text, plan.publisherText);
    });
    return backup.text;
  } catch (error) {
    const states = await Promise.all([
      observedConfigState(paths.configPath, text, plan.priorConfigText, context),
      observedConfigState(paths.publisherConfigPath, plan.publisherText, plan.priorPublisherText, context),
    ]);
    throw new WindowsPrivatePublicationError(hostInstallFailureCause(error).replace(/^: /u, "") + ". " + states.join(", "),
      error instanceof ConfigPublicationError ? error.outcome : "unconfirmed", { cause: error });
  }
}

async function publishWindowsHostFile(path: string, text: string, priorText: string | undefined, context: HostInstallContext, baseline: ConfigFileBaseline | undefined): Promise<VerifiedBaseline | undefined> {
  if (baseline === undefined) {
    await commitIfChanged(path, priorText, text, context);
    return undefined;
  }
  const operations = context.writeOperations!;
  if (baseline !== null && baseline.digest === digest(text)) {
    const current = await operations.inspectPublishedFile!(path, baseline);
    if (current.strict && current.links === 1) return baseline;
  }
  let staged: VerifiedBaseline | undefined;
  await writeConfigFileAtomically(path, text, { replaceExisting: baseline !== null, baseline }, {
    ...operations,
    async writeNewFile(source, content) {
      await operations.writeNewFile(source, content);
      staged = await stagedHostBaseline(source, operations);
    },
  });
  if (staged === undefined) throw new WindowsPrivatePublicationError("Published identity unavailable at " + path, "unconfirmed");
  return staged;
}

async function verifyWindowsHostFile(path: string, expected: VerifiedBaseline | undefined, operations: HostInstallContext["writeOperations"]): Promise<void> {
  if (expected === undefined) return;
  const verified = await operations!.inspectPublishedFile!(path, expected);
  if (!verified.strict || verified.links !== 1) throw new WindowsPrivatePublicationError("Unconfirmed config ACL or link count at " + path, "unconfirmed");
}

async function observedConfigState(path: string, planned: string, prior: string | undefined, context: HostInstallContext): Promise<string> {
  try {
    const current = await savedInstallSnapshot(path, context);
    const text = current === undefined ? await readOptionalText(path) : current.text;
    if (text === undefined) return path + " is absent";
    if (text === planned) return path + " matches planned bytes";
    return path + (text === prior ? " has prior bytes" : " has different bytes");
  } catch { return path + " is unreadable"; }
}

function refusedProblems(problems: readonly string[], stage: PlanStage): InstallRefusal {
  const lockNote = stage === "check" ? "" : ". Only the install lock directory and database may have been created.";
  return { status: "refused", reason: `host install conflicts: ${problems.join("; ")}${lockNote}` };
}

async function checkHerdrSocket(manager: ServiceManager, plans: readonly ServicePlan[], socketUrl: string, problems: string[]): Promise<void> {
  const herdr = plans.find((plan) => serviceName(plan.spec.target).endsWith(".herdr"));
  if (herdr === undefined) return;
  const state = await manager.inspect(herdr.spec.target);
  // A stopped owned job can leave a stale socket even after its pending marker was cleared.
  if (state.status === "present" && state.running) return;
  const socket = decodeURIComponent(new URL(socketUrl).pathname);
  const found = await readHerdrSocket(socket);
  if (found === "live" || found === "other") problems.push(`herdr socket already exists at ${socket} and is in use or not a socket; --overwrite does not bypass this`);
  if (found === "unreadable") problems.push(`cannot inspect herdr socket ${socket}`);
}

export function printHostChecklist(config: ReturnType<typeof import("@cairn/contract/install-config").buildHostInstallConfig>, paths: HostPaths, print: (line: string) => void, platform: NodeJS.Platform, guidedSetup?: boolean): void {
  if (guidedSetup === true) {
    if (platform === "win32") print("Stay signed in to Windows.");
    return;
  }
  if (!expectedHostCompletion(hostInstallMode(config)).requiresCloudflared) {
    const steps = [
      "Run cairn corpus init.",
      "Rerun cairn install --role host after corpus init.",
      "Run cairn open to open Cairn on this computer.",
      ...(platform === "win32" ? ["Keep the installing Windows user logged on; the Task Scheduler services run as that user's Interactive, Limited token."] : []),
      `Review and research MCP host: ${config.fleet?.reviewResearchHostNodeId}.`,
    ];
    [
      ...steps.map((step, index) => `${String(index + 1)}. ${step}`),
      `Recovery: config ${paths.configPath}; corpus folder ${config.corpus?.authoringRoot}.`,
    ].forEach(print);
    return;
  }
  const tunnel = config.tunnel;
  const tunnelSelector = tunnel.id ?? "<tunnel-id>";
  [
    `1. Run cloudflared tunnel login on your own Cloudflare account.`,
    `2. Run cloudflared tunnel create ${tunnel.name}; keep the printed tunnel id and credentials path.`,
    `3. Rerun ${hostTunnelRerunCommand()}.`,
    `4. Run cloudflared tunnel route dns ${tunnelSelector} ${tunnel.browserHostname} and cloudflared tunnel route dns ${tunnelSelector} ${tunnel.uplinkHostname}.`,
    `5. Create one Access application on ${tunnel.browserHostname} only, with one Allow policy for only your own email address. Do not allow a domain, group or everyone. Create no Access application on ${tunnel.uplinkHostname}. Every admitted identity can control every fleet agent. Optionally rerun with --access-team-domain and --access-audience-tag.`,
    `7. Members join using --uplink-url wss://${tunnel.uplinkHostname}${CONNECTOR_UPLINK_PATH}.`,
    ...(tunnel.relayHostname === undefined ? [] : [`7a. Run cloudflared tunnel route dns ${tunnelSelector} ${tunnel.relayHostname} for the model relay. Create no Access application on it.`]),
    "8. Run cairn corpus init.",
    "8b. Rerun cairn install --role host after corpus init.",
    ...(platform === "win32" ? ["9. Keep the installing Windows user logged on; the Task Scheduler services run as that user's Interactive, Limited token."] : []),
    `10. Review and research MCP host: ${config.fleet?.reviewResearchHostNodeId}.`,
    `Recovery: config ${paths.configPath}; corpus folder ${config.corpus?.authoringRoot}.`,
  ].forEach(print);
}

function notificationRetryOutcome(record: import("./host-install-record.ts").InstallRecord, recordPath: string): Pick<InstallOutcome, "notificationRetry"> {
  return record.notificationRetry === undefined ? {} : { notificationRetry: { ...record.notificationRetry, recordPath } };
}

function recordNotificationPlanning(record: import("./host-install-record.ts").InstallRecord, failed: boolean): void {
  if (failed) record.notificationRetry = { operation: "application" };
  else delete record.notificationRetry;
}
