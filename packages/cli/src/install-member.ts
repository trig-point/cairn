import type { RunLock, ServiceManager } from "@cairn/host-service";
import { MemberHandoffPending, requireNoMemberHandoff, takeSetupAdmissionWait, waitForAdmissionLock } from "./member-handoff-guard.ts";
import { installMoveRefusal } from "./install-move-refusal.ts";
import { chmod, lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { configSchema, MODEL_BALANCER_IDS, readMachineName, readReleaseBuild, type CairnConfig, type ModelBalancerId } from "@cairn/contract/config";
import { ConfigPublicationError, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { effectiveMemberConfigText, parseEffectiveMemberConfigText, renderMemberConfig } from "./member-config-render.ts";
import { MEMBER_INSTALL_SERVICE_PREFIX, MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS, InstallInputError, resolveMemberInstallPaths } from "@cairn/contract/install-config";
import { createSystemdUserServiceManager, createWindowsAgentCliResolver, createWindowsTaskServiceManager, protectPrivateDirectory, readSystemdUserLinger, resolveAgentCliInLoginShell, securePrivateDirectory, serviceName } from "@cairn/host-service";
import { checkLaunchdServiceChanges, createCairnLaunchdManager } from "./install-launchd.ts";
import { ownershipBefore, type Ownership } from "@cairn/contract/install-receipt";
import { markInstallReceipt, openInstallReceipt, receiptLocation, receiptSite, recordServicePlan } from "./install-receipt-writes.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { applyServicePlan, ConnectorStartupFailure, digest, isHerdrService, markApplicationPending, PosixReplacementFailure, readInstallRecord, serviceOperationLabel, ServiceReplacementBlocked, verifyPlannedAntigravity, writeInstallRecord, HERDR_ADDITION_KEPT } from "./host-install-record.ts";
import { antigravityRecordMatches, plannedAntigravity, recordAntigravityRegistration } from "./install-antigravity.ts";
import { windowsHostPathProblem } from "./windows-host-config.ts";
import { checkWindowsInstallerToken } from "./windows-host-principal.ts";
import { createWindowsConfigWriteOperations, secureWindowsPrivateDirectories, WindowsPrivatePublicationError } from "./windows-private-publication.ts";
import { admissionClock, checkAdmission, preflightAdmission, probeAdmission, type AdmissionResult, type AdmissionProbeInputs, type AdmissionUnconfirmedReason } from "./admission-probe.ts";
import { planMemberConfig, preflightMemberPrograms, validMemberId, MemberFirstRunUsageError, MemberEndpointError, type MemberConfigPlan } from "./member-install-config.ts";
import { checkMemberPaths, inspectMemberMaterials, memberFinalFiles, publishMemberMaterials, type MemberMaterials, type MemberPaths } from "./member-install-materials.ts";
import { judgeKeyDescriptor } from "./backup/key-acl.ts";
import { readWindowsFileDescriptor } from "@cairn/host-service";
import { INTERRUPTED_TAKE_OVER, captureMemberServiceTimeouts, checkMemberReadiness, externalMemberHerdrRunning, memberServiceTarget, planMemberServices, checkPreviousMemberServices, memberSnapshotServiceName, removePreviousMemberServices } from "./member-install-services.ts";
import { reconcileYoAdapter, yoAdapterServiceName } from "./member-yo-adapter.ts";
import { assertGatewayClientPorts, GatewayPortFailure, managedGatewayOwners } from "./gateway-client-preflight.ts";
import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { addGeminiPage, installModelGateway, privateFolderProblem } from "./model-gateway-install.ts";
import { addMemberCodexReader } from "./codex-usage-settings.ts";
import { decideMemberGateway, decideRecordedGateway, fleetModeFor, staleGatewayProblem, gatewayClientPorts, memberGatewayBlock, withGatewayClientPorts, type MemberGatewayDecision } from "./fleet-model-gateway.ts";
import { fleetGatewayCaPath, fleetModeRecordPath, installFleetModeRecord, readFleetModeRecord, readGatewayCaFile, removeFleetModeRecord, writeGatewayCaFile, type FleetModeRecord } from "@cairn/sidecar/registry-install";
import type { InstallOutcome } from "./install-types.ts";
import type { HerdrResumeIssue } from "./install-shared-types.ts";
import type { MemberInstallContext, MemberInstallMetadata, MemberInstallRequest, ResolvedMemberContext } from "./member-install-types.ts";
import type { ServicePlan } from "./host-install-record.ts";
import { installStep, installWait } from "./install-progress.ts";
import { checkPlannedHerdrRestart, herdrConsentRefusal, HerdrConsentRequired, herdrRerunHint, herdrRestartCheck, requireHerdrConsent, serviceRestartProgress, startsHerdr, withHerdrResume, type LegacyService } from "./install-herdr-lanes.ts";
import { insideTakeOverHerdr, recoverInterruptedTakeOver, takeOverMemberHerdr, withOwnCommandGroup, withTakeOverSignal } from "./member-herdr-take-over.ts";
import { MemberHerdrConfigRecoveryError, memberHerdrRestore, recoverMemberHerdrConfig } from "./member-herdr-restore.ts";
import { connectorWatch, putRestartPairBack, setRestartResume, settleRestartPair } from "./herdr-restart-switch.ts";
import { plannedHerdrUserVariables, reconcileUserVariables } from "./windows-user-environment.ts";
import { requestMemberJoin } from "./member-join.ts";
import { decodeConfigBytes, MemberConfigCopyError, readOptionalBytes, saveMemberConfigCopy } from "./member-config-copy.ts";
import { memberGatewayRerunCommand, memberStatusRerunCommand } from "./install-command.ts";
import { probeMemberQualification } from "./member-handoff-readiness.ts";
import { setupBrowserOrigin } from "./setup-answer-schema.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import { applyMemberCodexDefault } from "./member-codex-default.ts";
import { outsideCommandLogReason, withOutsideCommands } from "./outside-command.ts";
import { publicSetupFailureReason } from "./setup-types.ts";
export type { MemberInstallRequest, MemberInstallContext } from "./member-install-types.ts";

type PreparedMember = Readonly<{ plan: MemberConfigPlan; secret: string; ownership: readonly (Buffer | undefined)[] }>;
type MemberNotes = { resumeIssues: HerdrResumeIssue[]; additionKeptBack: boolean };
type MemberInstallAttempt = ResolvedMemberContext & { notes: MemberNotes; resumeIssues: HerdrResumeIssue[] };
/** A route the host's acknowledgment decided; absent on the first pass, which leaves the config's route as it is. */
type GatewayPass = Extract<MemberGatewayDecision, { kind: "own-logins" | "gateway-machine" | "client" }>;

export async function resolveMemberRegistryHelper(home: string, inspect: (path: string) => Promise<unknown> = lstat): Promise<string | undefined> {
  const helper = join(home, ".claude", "bin", "install-models-env.mts");
  try { await inspect(helper); return helper; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

type RegistryInstallContext = Pick<ResolvedMemberContext, "codexPort" | "environment" | "platform" | "warn" | "print" |
  "progress" | "phases" | "signal" | "clock" | "runTool" | "nodeProgram" | "guidedSetup" | "writeOperations" | "docker" | "modelGatewayRuntime">;

async function applyMemberModelRegistry(plan: MemberConfigPlan, context: RegistryInstallContext): Promise<InstallOutcome> {
  const { paths, record, nodeId } = plan;
  const { environment, platform, warn, print, progress, phases, signal, clock, runTool, nodeProgram, guidedSetup, writeOperations, codexPort } = context;
  // Codex's gateway default and the Gemini page go with every successful end of this step, the early ones too.
  const finished = async (modelRegistry: "installed" | "skipped"): Promise<InstallOutcome> => {
    const reason = await applyMemberCodexDefault(plan, { codexPort, environment, platform, print, progress, phases, signal, clock, nodeProgram, writeOperations });
    if (reason !== undefined) return { status: "refused", reason };
    const { plan: names, proveGeminiFilter } = context.modelGatewayRuntime ?? {};
    await addGeminiPage({ adapter: context.docker, record, environment, print, progress, signal, name: names?.cliproxyName, prove: proveGeminiFilter });
    return { status: "written", configPath: paths.configPath, role: "member", nodeId, modelRegistry };
  };
  if (guidedSetup === true && record.modelRegistry === "installed") return await finished("installed");
  let helper: string | undefined;
  try {
    helper = await resolveMemberRegistryHelper(paths.home);
  } catch (error) {
    return { status: "refused", reason: publicSetupFailureReason(error, "Cannot inspect the model registry helper.") };
  }
  if (helper === undefined) {
    if (record.modelRegistry !== "skipped") {
      await writeInstallRecord(paths.recordPath, { ...record, modelRegistry: "skipped" }, writeOperations);
    }
    (warn ?? print)?.("Model registry not installed: agent-config helper is missing");
    return await finished("skipped");
  }
  await writeInstallRecord(paths.recordPath, { ...record, modelRegistry: "pending" }, writeOperations);
  const program = nodeProgram ?? process.execPath;
  const args = [helper];
  const toolContext = { environment, platform, architecture: process.arch, signal: signal ?? new AbortController().signal };
  const refused = await withOutsideCommands(toolContext, async () => {
    try {
      const result = await installWait({ progress, phases, signal, ...(print === undefined ? {} : { print }) },
        "installing model registry", clock ?? admissionClock,
        () => runTool === undefined ? captureLoggedToolProcess(toolContext, program, args, environment) : runTool(program, args),
        result => result.exitCode === 0);
      if (result.exitCode === 0) return undefined;
      return outsideCommandLogReason(`Model registry install failed: install-models-env.mts exited ${result.exitCode}.`);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number" ? error.code : undefined;
      const reason = code === undefined ? "Model registry helper failed." : `Model registry install failed: install-models-env.mts exited ${code}.`;
      return publicSetupFailureReason(error, reason);
    }
  }, { recordReceipt: false });
  if (refused !== undefined) return { status: "refused", reason: refused };
  await writeInstallRecord(paths.recordPath, { ...record, modelRegistry: "installed" }, writeOperations);
  return await finished("installed");
}

export async function runMemberInstall(request: MemberInstallRequest, supplied: MemberInstallContext, finish?: (outcome: InstallOutcome, lock: RunLock) => Promise<InstallOutcome>): Promise<InstallOutcome> {
  const copies: string[] = [];
  const notes: MemberNotes = { resumeIssues: [], additionKeptBack: false };
  const outcome = withHerdrResume(await installMember(request, withOwnCommandGroup(request, supplied), copies, notes, finish), notes.resumeIssues);
  // A follow-up pass plans again and can still refuse, so the line waits for the whole install.
  if (outcome.status === "written" && notes.additionKeptBack) supplied.print?.(HERDR_ADDITION_KEPT);
  return outcome.status === "refused" && copies.length > 0 ? { ...outcome, reason: `${outcome.reason} (previous config saved: ${copies.join(", ")})` } : outcome;
}

async function memberInputRefusal(request: MemberInstallRequest, supplied: MemberInstallContext): Promise<InstallOutcome | undefined> {
  if (request.browserOrigin !== undefined && !setupBrowserOrigin(request.browserOrigin)) return { status: "refused", reason: "Invalid browser address." };
  if (!["darwin", "win32", "linux"].includes(supplied.platform)) return { status: "refused", reason: `${supplied.platform} member installation is unqualified; refused before writing` };
  if (supplied.print === undefined) return { status: "refused", reason: "member-output-unavailable: an explicit output writer is required for the host transfer command; nothing was written" };
  const windowsRefusal = supplied.platform === "win32" ? await windowsPreflight(supplied) : undefined;
  if (windowsRefusal !== undefined) return { status: "refused", reason: windowsRefusal };
  if (request.launchDaemon === true && supplied.platform !== "darwin") return { status: "refused", reason: "--launch-daemon requires macOS.", usage: true };
  return undefined;
}

async function installMember(request: MemberInstallRequest, supplied: MemberInstallContext, copies: string[], notes: MemberNotes,
  finish?: (outcome: InstallOutcome, lock: RunLock) => Promise<InstallOutcome>): Promise<InstallOutcome> {
  const preflight = await memberInputRefusal(request, supplied);
  if (preflight !== undefined) return preflight;
  let toolTimeout: DOMException | undefined;
  const resolved = resolveMemberContext(supplied, request.launchDaemon);
  const context: MemberInstallAttempt = { ...resolved, notes, resumeIssues: notes.resumeIssues, manager: resolved.platform === "linux"
    ? captureMemberServiceTimeouts(resolved.manager, (error) => { toolTimeout ??= error; }) : resolved.manager };
  const { progress, phases, signal, print } = context;
  const progressContext = { progress, phases, signal, ...(print === undefined ? {} : { print }) };
  validateRequest(request, context);
  if (Object.keys(context.environment).some((key) => key.startsWith("AIDB_") && context.environment[key] !== undefined)) return { status: "refused", reason: "AIDB_* overrides are refused before any member writes" };
  const problems: string[] = [];
  let writesStarted = false;
  try {
    await requireNoMemberHandoff(context.environment);
    // Missing first-run choices must survive unrelated tool failures.
    const planned = await installWait(progressContext, "checking configuration", context.clock ?? admissionClock, () => planMemberConfig(request, context, problems), result => result !== undefined && problems.length === 0);
    if (planned === undefined || problems.length > 0) return conflicts(problems);
    const externalHerdr = planned.record.member?.externalHerdr;
    // Before the service checks, which refuse an old Herdr that a killed take-over left stopped.
    const unrecovered = await recoverTakeOverUnderLock(request, context, planned);
    if (unrecovered !== undefined) return unrecovered;
    if (request.launchDaemon === true && externalHerdr !== undefined) return { status: "refused", reason: `LaunchDaemon mode requires Cairn-managed Herdr. This member uses ${externalHerdr.label}.` };
    const herdr = await installWait(progressContext, "checking member programs", context.clock ?? admissionClock,
      () => preflightMemberPrograms(externalHerdr === undefined ? request : { ...request, herdr: externalHerdr.programPath }, context, problems),
      result => result !== undefined && problems.length === 0);
    if (herdr === undefined || problems.length > 0) return conflicts(problems);
    const materials = await installWait(progressContext, "checking keys", context.clock ?? admissionClock, () => inspectCheckedMaterials(planned.paths, planned.nodeId, context, problems), () => problems.length === 0);
    if (planned.record.member !== undefined && materials.credential === undefined) problems.push("credential-missing: a recorded member credential is never reminted or rotated; manually repair or reprovision with the original host");
    const lingerRefusal = context.platform === "linux" ? await installWait(progressContext, "checking systemd linger", context.clock ?? admissionClock, () => linuxLingerPreflight(context), result => result === undefined) : undefined;
    if (lingerRefusal !== undefined) return { status: "refused", reason: lingerRefusal };
    await installWait(progressContext, "checking services", context.clock ?? admissionClock, () => planMemberServices(planned.config, planned.paths, context, context.manager, planned.record, herdr, request.overwrite, problems), () => problems.length === 0);
    if (problems.length > 0) return serviceRefusal(problems);
    if (planned.record.member?.retainedAdmission === undefined
      && !(await installWait(context, "checking host connection", context.clock ?? admissionClock, () => (context.preflight ?? preflightAdmission)({ url: planned.uplinkUrl, ...(context.clock === undefined ? {} : { clock: context.clock }), ...(context.socket === undefined ? {} : { socket: context.socket }) }), result => result === true))) return { status: "refused", reason: "host-endpoint-unusable: public-auth-only WebSocket did not confirm available admission; nothing was written" };
    writesStarted = true;
    const apply = async (ownerships: readonly (readonly [string, Ownership])[], lock: RunLock) => {
      const prepared = await installMemberUnderLock(request, context, herdr, copies, undefined, undefined, ownerships);
      if (!("secret" in prepared)) {
        const takeOver = request.takeOverHerdr === true && prepared.status === "written";
        const outcome = (takeOver ? await withTakeOverSignal(context, own => takeOverMemberHerdr(request, own, notes.resumeIssues)) : undefined) ?? prepared;
        return finish ? finish(outcome, lock) : outcome;
      }
      if (context.guidedSetup === true) return prepared;
      const outcome = await completeMemberAdmission(prepared, context, request, herdr, copies);
      return finish ? finish(outcome, lock) : outcome;
    };
    const prepared = await withMemberInstallLock(context, planned.paths, apply);
    if (!("secret" in prepared)) return prepared;
    return await settleGuidedAdmission(prepared, context, request, herdr, copies, finish);
  } catch (error) {
    return memberFailure(error, writesStarted, toolTimeout);
  }
}

/** The half-done take-over is said on its own line, without the planner's wrapping. */
function serviceRefusal(problems: readonly string[]): InstallOutcome {
  return problems.includes(INTERRUPTED_TAKE_OVER) ? { status: "refused", reason: INTERRUPTED_TAKE_OVER } : conflicts(problems);
}

/** Restores an interrupted takeover from the installed member's state before setup refuses new writes. */
export async function recoverSetupHerdr(supplied: MemberInstallContext): Promise<InstallOutcome | undefined> {
  if (supplied.platform !== "darwin") return undefined;
  const request: MemberInstallRequest = { role: "member", overwrite: false, takeOverHerdr: true };
  const paths = resolveMemberInstallPaths(supplied.environment, "pending");
  const problems: string[] = [];
  await checkMemberPaths(paths, supplied.platform, problems);
  if (problems.length > 0) return conflicts(problems);
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0) return conflicts(problems);
  if (record.member?.externalHerdr === undefined) return undefined;
  const context = resolveMemberContext(withOwnCommandGroup(request, supplied));
  const planned = await planMemberConfig(request, context, problems);
  if (planned === undefined || problems.length > 0) return conflicts(problems);
  return recoverTakeOverUnderLock(request, context, planned);
}

async function recoverTakeOverUnderLock(request: MemberInstallRequest, context: ResolvedMemberContext, planned: MemberConfigPlan): Promise<InstallOutcome | undefined> {
  const external = planned.record.member?.externalHerdr;
  if (external === undefined) return;
  if (request.takeOverHerdr !== true) return;
  // Refused before the recovery changes anything.
  if (insideTakeOverHerdr(context, external)) return { status: "refused", reason: "Run the take-over from a terminal outside this Herdr session." };
  return withTakeOverSignal(context, async own => {
    const refusal = await withMemberInstallLock(own, planned.paths, () => recoverInterruptedTakeOver(request, own), { recovery: true });
    return refusal ?? (own.signal?.aborted === true ? { status: "refused", reason: "Cancelled. The old Herdr is running again." } : undefined);
  });
}

async function settleGuidedAdmission(prepared: PreparedMember, context: MemberInstallAttempt, request: MemberInstallRequest,
  herdr: string, copies: string[], finish?: (outcome: InstallOutcome, lock: RunLock) => Promise<InstallOutcome>): Promise<InstallOutcome> {
  const { plan, secret } = prepared;
  let marker: RunLock | undefined;
  try {
    const admitted = await reportMemberAdmission(prepared, context, request, async () => {
      marker = await takeSetupAdmissionWait(context.environment, [plan.nodeId, plan.uplinkUrl, plan.reviewResearchHost, secret]);
    });
    if (admitted.kind === "outcome" && marker === undefined) return admitted.outcome;
    return await withMemberInstallLock(context, plan.paths, async (_ownerships, lock) => {
      marker?.release();
      if (admitted.kind === "outcome") return admitted.outcome;
      const outcome = await applyFleetGateway(request, context, herdr, copies, prepared, admitted.result);
      return finish ? finish(outcome, lock) : outcome;
    }, { settle: marker !== undefined });
  } finally { marker?.release(); }
}

async function completeMemberAdmission(prepared: PreparedMember, context: MemberInstallAttempt, request: MemberInstallRequest, herdr: string, copies: string[]): Promise<InstallOutcome> {
  const admitted = await reportMemberAdmission(prepared, context, request);
  return admitted.kind === "outcome" ? admitted.outcome : applyFleetGateway(request, context, herdr, copies, prepared, admitted.result);
}

/** The follow-up applies only to the installation that requested admission. */
async function applyFleetGateway(request: MemberInstallRequest, context: MemberInstallAttempt, herdr: string, copies: string[],
  prepared: PreparedMember, admitted: Extract<AdmissionResult, { kind: "admitted" }>): Promise<InstallOutcome> {
  const { plan } = prepared;
  const { nodeId, paths } = plan;
  const current = await memberOwnership(plan);
  if (admitted.nodeId !== nodeId || !current.every((bytes, index) => bytes === undefined
    ? prepared.ownership[index] === undefined : prepared.ownership[index]?.equals(bytes) === true)) {
    return { status: "refused", reason: "Member installation changed during admission." };
  }
  const config = configSchema.parse(plan.config);
  const connectorStateRoot = config.connector?.paths.stateRoot;
  const configuredCorpusNode = config.corpus.canonicalNodeId;
  const folders = [[dirname(paths.configPath), "pre-existing"], [paths.cairnState, "pre-existing"]] as const;
  warnDroppedAckFields(admitted.droppedFields, context);
  const corpusNode = hostCorpusNode(admitted, context);
  const recordPath = connectorStateRoot === undefined ? undefined : fleetModeRecordPath(connectorStateRoot);
  // Refused without a hold: the route this machine already took from a newer yes stays.
  const stale = recordPath === undefined ? undefined : staleGatewayProblem(admitted.modelGateway, readFleetModeRecord(recordPath));
  if (stale !== undefined) return { status: "refused", reason: stale };
  const decision = decideMemberGateway(admitted.modelGateway, request.modelGateway === true, nodeId);
  if (decision.kind === "refuse") return { status: "refused", reason: refusalWithRecord(decision.reason, admitted.modelGateway, recordPath) };
  const gateway = decision.kind === "keep" ? undefined : decision;
  // Asked again: the wait for the host's approval can be long, and only one machine may start the gateways.
  const elsewhere = decision.kind === "gateway-machine" ? await readGatewayMoveRefusal(context.environment, nodeId) : undefined;
  if (elsewhere !== undefined) return { status: "refused", reason: refusalWithRecord(elsewhere, admitted.modelGateway, recordPath) };
  // Refused here, before the pass below settles the fleet-mode record, so a wrong list leaves a working route alone.
  const kindsProblem = namedKindsProblem(request, gateway);
  if (kindsProblem !== undefined) return { status: "refused", reason: refusalWithRecord(kindsProblem, admitted.modelGateway, recordPath) };
  const followUp = gateway !== undefined || (corpusNode !== undefined && corpusNode !== configuredCorpusNode);
  const pending: FleetModeRecord | undefined = gateway !== undefined && context.guidedSetup !== true && admitted.modelGateway?.mode === "gateway"
    ? { mode: "pending", gatewayNodeId: admitted.modelGateway.gatewayNodeId } : undefined;
  const settleFleetMode = () => gateway === undefined ? forgetUndecidedRecord(recordPath) : pending === undefined ? undefined : saveFleetModeRecord(connectorStateRoot, pending);
  if (!followUp) {
    const problem = settleFleetMode();
    if (problem !== undefined) return { status: "refused", reason: problem };
  }
  // The pass settles the fleet-mode record only after its Herdr consent check passes.
  const applied = followUp ? await installMemberUnderLock(request, context, herdr, copies, gateway, corpusNode, folders, settleFleetMode) : prepared;
  if (!("secret" in applied)) return afterFirstPass(applied, copies);
  context.print?.("admitted: the sidecar acknowledged this member; feed and spawn readiness are separate checks");
  return applyMemberModelRegistry(applied.plan, context);
}

/** Once the run holds a verified copy, a follow-up refusal says the first pass applied its config and services, which stay; a run without one keeps its reason. */
function afterFirstPass(outcome: InstallOutcome, copies: readonly string[]): InstallOutcome {
  return outcome.status === "refused" && copies.length > 0 ? { ...outcome, reason: `follow-up pass refused after the first pass applied its config and services, which stay: ${outcome.reason}` } : outcome;
}

function warnDroppedAckFields(droppedFields: readonly string[] | undefined, context: ResolvedMemberContext): void {
  for (const dropped of droppedFields ?? []) {
    context.warn?.(`${dropped.startsWith("canonicalCorpusNodeId:") ? "host corpus machine" : "host gateway choice"} ignored: ${dropped}`);
  }
}

/** The host's corpus node, unless it names this member: a member forwards reads and is never canonical (CAI-2771). */
function hostCorpusNode(admitted: Extract<AdmissionResult, { kind: "admitted" }>, context: ResolvedMemberContext): string | undefined {
  if (admitted.canonicalCorpusNodeId !== admitted.nodeId) return admitted.canonicalCorpusNodeId;
  context.warn?.("host named this member as the corpus machine; ignored");
  return undefined;
}

/** In a gateway fleet a refused member records that it has no route, so its running connector refuses spawns. */
function refusalWithRecord(reason: string, fleet: Extract<AdmissionResult, { kind: "admitted" }>["modelGateway"], recordPath: string | undefined): string {
  if (fleet?.mode !== "gateway") return reason;
  if (recordPath === undefined) return `${reason} Spawns were not blocked: the config names no connector state root.`;
  const current = readFleetModeRecord(recordPath);
  // A route this fleet already applied stays; the refusal is about this run's flags or a missing CA.
  if (current.kind === "record" && current.record.mode === "gateway" && current.record.gatewayNodeId === fleet.gatewayNodeId && current.record.relayUrl === fleet.relayUrl) return reason;
  const written = installFleetModeRecord(recordPath, { mode: "pending", gatewayNodeId: fleet.gatewayNodeId });
  return written.written ? reason : `${reason} Spawns were not blocked: ${written.error}.`;
}

/** A host that states no choice leaves the member as it was, apart from the hold a first install placed. */
function forgetUndecidedRecord(recordPath: string | undefined): string | undefined {
  if (recordPath === undefined) return undefined;
  const current = readFleetModeRecord(recordPath);
  if (current.kind !== "record" || current.record.mode !== "pending" || current.record.gatewayNodeId !== undefined) return undefined;
  const removed = removeFleetModeRecord(recordPath);
  return removed.written ? undefined : `The fleet mode record at ${recordPath} could not be removed: ${removed.error}.`;
}

/** A first install holds spawns until the host's acknowledgment says how this fleet reaches models. */
function holdSpawnsUntilDecided(plan: MemberConfigPlan, connectorStateRoot: string | undefined): string | undefined {
  if (plan.record.member !== undefined || connectorStateRoot === undefined) return undefined;
  const path = fleetModeRecordPath(connectorStateRoot);
  if (readFleetModeRecord(path).kind !== "absent") return undefined;
  const written = installFleetModeRecord(path, { mode: "pending" });
  return written.written ? undefined : `The fleet mode record could not be saved to ${path}: ${written.error}; nothing was started.`;
}

async function withMemberInstallLock<Result>(context: ResolvedMemberContext, paths: MemberPaths,
  apply: (ownerships: readonly (readonly [string, Ownership])[], lock: RunLock) => Promise<Result>, options: { settle?: boolean; recovery?: boolean } = {}): Promise<Result | Extract<InstallOutcome, { status: "refused" }>> {
  // Securing the lock folder creates the state folder, so both folders are looked at first; they are recorded once the install is past its refusals.
  const folders = [dirname(paths.configPath), paths.cairnState];
  const ownerships = await Promise.all(folders.map(async (folder) => [folder, await ownershipBefore(folder)] as const));
  const lockRefusal = await installWait(context, "securing install lock", context.clock ?? admissionClock, () => securePrivateDirectories(paths, context, "lock"), result => result === undefined);
  if (lockRefusal !== undefined) return { status: "refused", reason: lockRefusal };
  const lock = options.settle ? await waitForAdmissionLock(paths.lockPath, context) : await tryTakeRunLock(paths.lockPath, "cairn install --role member");
  if (lock.kind !== "held") return { status: "refused", reason: "install-lock: member installation could not take the shared lock" };
  try {
    await requireNoMemberHandoff(context.environment);
    const moving = options.recovery ? undefined : await installMoveRefusal(context.environment, lock.lock, paths.lockPath);
    if (moving !== undefined) return { status: "refused", reason: moving };
    if (context.platform === "win32") {
      const folderRefusal = await installWait(context, "checking Cairn folder access", context.clock ?? admissionClock,
        (endLine) => protectCairnFolder(context, endLine), result => result === undefined);
      if (folderRefusal !== undefined) return { status: "refused", reason: folderRefusal };
    }
    await chmod(paths.lockPath, 0o600);
    return await apply(ownerships, lock.lock);
  }
  finally { lock.lock.release(); }
}

/** Failures thrown when the rerun would replace Herdr, with the hint in their rerun text. */
const herdrReplaceInterrupted = new WeakMap<object, string>();

function noteHerdrReplaceInterrupted(error: unknown, services: readonly ServicePlan[], record: Parameters<typeof herdrRerunHint>[1]): void {
  const hint = herdrRerunHint(services, record);
  if (typeof error === "object" && error !== null && hint !== "") herdrReplaceInterrupted.set(error, hint);
}

function interruptedRerunHint(failure: unknown): string {
  return typeof failure === "object" && failure !== null ? herdrReplaceInterrupted.get(failure) ?? "" : "";
}

/** Planning problems, then the pass's Herdr consent check, then a follow-up pass's fleet-mode settlement, all before any write. */
async function passGate(manager: ServiceManager, problems: readonly string[], services: readonly ServicePlan[], legacy: readonly LegacyService[], consent: boolean,
  settleFleetMode: (() => string | undefined) | undefined): Promise<InstallOutcome | undefined> {
  if (problems.length > 0) return settledRefusal(conflicts(problems), settleFleetMode);
  const refusal = herdrConsentRefusal(services, legacy, consent);
  if (refusal !== undefined) return refusal;
  const problem = settleFleetMode?.() ?? await checkLaunchdServiceChanges(manager, services);
  return problem === undefined ? undefined : { status: "refused", reason: problem };
}

/** A follow-up pass settles the fleet-mode record before any other refusal, as it did before the pass, but never before a consent refusal. */
function settledRefusal(outcome: InstallOutcome, settleFleetMode: (() => string | undefined) | undefined): InstallOutcome {
  const problem = settleFleetMode?.();
  return problem === undefined ? outcome : { status: "refused", reason: problem };
}

function memberFailure(failure: unknown, writesStarted: boolean, toolTimeout: DOMException | undefined): InstallOutcome {
  if (failure instanceof MemberHerdrConfigRecoveryError) return { status: "refused", reason: failure.message };
  if (failure instanceof HerdrConsentRequired) return failure.outcome;
  if (failure instanceof ConfigPublicationError) return { status: "refused",
    reason: `member-install-${failure.outcome}: ${failure.message}; rerun the same member install${interruptedRerunHint(failure)} to recover` };
  const error = toolTimeout ?? failure;
  const hint = interruptedRerunHint(failure);
  if (error instanceof PosixReplacementFailure) {
    // An interrupted Herdr replace stays pending, so the rerun this refusal invites needs the consent flag.
    return { status: "refused", reason: hint === "" ? error.message : `${error.message}; rerun the same member install${hint} to recover` };
  }
  if (error instanceof ConnectorStartupFailure) return { status: "refused",
    reason: `member-services-unconfirmed: ${error.service} did not start (${error.inspection}); ${error.diagnostic}; services remain installed for the same member install rerun${hint}` };
  if (error instanceof DOMException && error.name === "TimeoutError") return { status: "refused",
    reason: `${error.message} ${writesStarted ? "during installation" : "with nothing written"}` };
  // Endpoint errors include installer-owned reasons without the rejected input.
  if (error instanceof ServiceReplacementBlocked) return { status: "refused", reason: `${error.message} Configuration already saved.` };
  if (error instanceof MemberEndpointError || error instanceof MemberHandoffPending || error instanceof GatewayPortFailure) return { status: "refused", reason: error.message };
  if (error instanceof MemberFirstRunUsageError) {
    const usageFailure = { status: "refused" as const, reason: error.message, usage: true };
    return usageFailure;
  }
  if (error instanceof WindowsPrivatePublicationError) return { status: "refused", reason: `member-install-unconfirmed: ${error.message}; rerun the same member install${hint} to recover` };
  return { status: "refused", reason: `member-install-unconfirmed: details redacted; preserve existing credentials and rerun the same member install${hint} to recover` };
}

export function resolveMemberContext(supplied: MemberInstallContext, launchDaemon?: boolean): ResolvedMemberContext;
export function resolveMemberContext(supplied: Omit<MemberInstallContext, "docker">, launchDaemon?: boolean): Omit<ResolvedMemberContext, "docker">;
export function resolveMemberContext(supplied: Omit<MemberInstallContext, "docker">, launchDaemon?: boolean): Omit<ResolvedMemberContext, "docker"> {
  const options = { ...supplied, ...supplied.member, servicePrefix: supplied.member?.servicePrefix ?? MEMBER_INSTALL_SERVICE_PREFIX };
  const commandOptions = options.runTool === undefined ? {} : { runTool: options.runTool };
  if (options.platform === "linux") return { ...options, manager: options.manager ?? createSystemdUserServiceManager({ resolveAgentCli: options.resolveCli ?? resolveAgentCliInLoginShell, ...commandOptions }) };
  if (options.platform !== "win32") {
    const launchd = (runner: typeof commandOptions) => options.manager ?? createCairnLaunchdManager({
      resolveAgentCli: options.resolveCli ?? resolveAgentCliInLoginShell, ...runner,
    }, options.servicePrefix, launchDaemon === true ? "machine" : undefined);
    return { ...options, manager: launchd(commandOptions),
      ...(options.recoveryTool === undefined ? {} : { recoveryManager: launchd({ runTool: options.recoveryTool }) }) };
  }
  const resolveCli = options.resolveCli ?? createWindowsAgentCliResolver();
  const launcherDirectory = win32.join(resolveMemberInstallPaths(options.environment, "pending").cairnState, "launchers");
  return { ...options, resolveCli,
    manager: options.manager ?? createWindowsTaskServiceManager({ launcherDirectory, resolveAgentCli: resolveCli, clock: options.clock ?? admissionClock, ...commandOptions }),
    writeOperations: options.writeOperations ?? createWindowsConfigWriteOperations() };
}

// Registration refuses without linger too, but only after config is written; this refuses before.
async function linuxLingerPreflight(context: ResolvedMemberContext): Promise<string | undefined> {
  const linux = context.linux;
  const lingering = await (linux?.readLinger ?? (() => readSystemdUserLinger(linux?.userName === undefined ? {} : { userName: linux.userName })))();
  if (typeof lingering === "object") return `linger-unread: ${lingering.message}; nothing was written`;
  if (lingering) return undefined;
  const userName = linux?.userName ?? userInfo().username;
  return `linger-disabled: ${userName}'s systemd manager does not linger, so the member's services would stop at logout and not start at boot; run "sudo loginctl enable-linger ${userName}" and rerun; nothing was written`;
}

async function windowsPreflight(supplied: MemberInstallContext): Promise<string | undefined> {
  const tokenProblem = await installWait(supplied, "checking windows permissions", supplied.member?.clock ?? admissionClock, () => checkWindowsInstallerToken(supplied.member?.windows?.tokenRunner), result => result === undefined);
  if (tokenProblem !== undefined) return tokenProblem;
  const pathProblems = windowsMemberPathProblems(supplied);
  return pathProblems.length > 0 ? `${pathProblems.join("; ")}; nothing was written` : undefined;
}

function windowsMemberPathProblems(supplied: MemberInstallContext): string[] {
  const check = supplied.member?.windows?.pathProblem ?? windowsHostPathProblem;
  return [
    check(supplied.environment.HOME, "HOME"),
    check(supplied.repositoryRoot, "release checkout"),
    check(supplied.member?.nodeProgram ?? process.execPath, "pinned node executable"),
    check(supplied.environment.LOCALAPPDATA, "LOCALAPPDATA"),
    ...["XDG_CONFIG_HOME", "XDG_STATE_HOME"].map((name) => supplied.environment[name] === undefined ? undefined : check(supplied.environment[name], name)),
  ].filter((problem) => problem !== undefined);
}

async function inspectCheckedMaterials(paths: MemberPaths, nodeId: string, context: ResolvedMemberContext, problems: string[]): Promise<MemberMaterials> {
  const materials = await inspectMemberMaterials(paths, nodeId, problems);
  if (context.platform !== "win32") return materials;
  await checkWindowsFinalFiles(paths, context, problems);
  return materials;
}

/** Existing final files must be regular files, and the credential must have an owner-only ACL. */
async function checkWindowsFinalFiles(paths: MemberPaths, context: ResolvedMemberContext, problems: string[]): Promise<void> {
  const read = context.windows?.readDescriptor ?? readWindowsFileDescriptor;
  for (const path of memberFinalFiles(paths)) {
    if (!(await exists(path))) continue;
    const reading = await read(path);
    if (reading.kind === "not-regular") problems.push(`member-file-not-regular: ${path} is a ${reading.what}`);
    else if (reading.kind === "unreadable") problems.push(`member-file-unreadable: ${path}: ${reading.message}`);
    else if (path === paths.credentialPath) {
      const refusal = judgeKeyDescriptor(path, reading);
      if (refusal !== undefined) problems.push(`member-credential-acl: ${refusal}`);
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function securePrivateDirectories(paths: MemberPaths, context: ResolvedMemberContext, scope: "lock" | "all"): Promise<string | undefined> {
  if (context.platform !== "win32") return undefined;
  const secure = context.windows?.privatePublication ?? ((target: MemberPaths, chosen: "lock" | "all") => secureWindowsPrivateDirectories(target, undefined, chosen));
  try { await secure(paths, scope); }
  catch (error) { return `Windows private ${scope === "lock" ? "lock parent" : "directories"} refused: ${error instanceof Error ? error.message : String(error)}`; }
  return undefined;
}

async function protectCairnFolder(context: ResolvedMemberContext, endLine: () => void): Promise<string | undefined> {
  const localAppData = context.environment.LOCALAPPDATA;
  if (localAppData === undefined) return "LOCALAPPDATA missing";
  const parent = join(localAppData, ".");
  const folder = join(parent, "Cairn");
  try {
    if ((await realpath(parent)).toLowerCase() !== parent.toLowerCase()) return `${folder}: LOCALAPPDATA is redirected`;
    await mkdir(folder).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const inspect = context.windows?.inspectNative;
    const status = await protectPrivateDirectory(folder, { platform: context.platform, userOnly: true,
      ...(inspect === undefined ? {} : { inspect: (path: string) => inspect(path, "directory") }) });
    if (status === "protected") {
      endLine();
      context.print?.(`Protected Cairn folder: ${folder}`);
    }
  } catch (error) { return `Windows Cairn folder refused: ${error instanceof Error ? error.message : String(error)}`; }
  return undefined;
}

function validateRequest(request: MemberInstallRequest, context: ResolvedMemberContext): void {
  for (const [name, value] of [["member node id", request.nodeId], ["review and research host node id", request.reviewResearchHost], ["member session", request.session]]) {
    if (value !== undefined && !validMemberId(value)) throw new InstallInputError(`${name} must start with an alphanumeric character and contain only letters, digits, dots, underscores or hyphens, at most 64 characters`);
  }
  if (!/^[A-Za-z0-9_.-]+\.$/u.test(context.servicePrefix)) throw new InstallInputError("invalid member service prefix");
}

/** A retained admission keeps its services as they are, whatever the request says. */
const replacesServices = (request: MemberInstallRequest, retainedAdmission: boolean): boolean => request.overwrite && !retainedAdmission;

/** Asked before the first write. A retained admission gets no exception: the flag still asks to run the gateways. */
async function refusedBeforeWriting(request: MemberInstallRequest, environment: NodeJS.ProcessEnv, nodeId: string): Promise<InstallOutcome | undefined> {
  const closed = request.modelGateway === true ? await readGatewayMoveRefusal(environment, nodeId) : undefined;
  return closed === undefined ? undefined : { status: "refused", reason: `${closed} Nothing was written.` };
}

async function installMemberUnderLock(request: MemberInstallRequest, context: MemberInstallAttempt, herdr: string, copies: string[], gateway: GatewayPass | undefined, corpusNode: string | undefined,
  folders: readonly (readonly [string, Ownership])[], settleFleetMode?: () => string | undefined): Promise<PreparedMember | InstallOutcome> {
  const problems: string[] = [];
  const planned = await installWait(context, "checking configuration", context.clock ?? admissionClock, () => planMemberConfig(request, context, problems), result => result !== undefined && problems.length === 0);
  if (planned === undefined || problems.length > 0) return settledRefusal(conflicts(problems), settleFleetMode);
  const closed = await refusedBeforeWriting(request, context.environment, planned.nodeId);
  if (closed !== undefined) return closed;
  const manager = context.manager;
  const materials = await installWait(context, "checking keys", context.clock ?? admissionClock, () => inspectCheckedMaterials(planned.paths, planned.nodeId, context, problems), () => problems.length === 0);
  if (planned.record.member !== undefined && materials.credential === undefined) problems.push("credential-missing: a recorded member credential is never reminted or rotated; manually repair or reprovision with the original host");
  if (problems.length > 0) return settledRefusal(conflicts(problems), settleFleetMode);
  gateway ??= await qualifyGatewayBeforeReplacement(context, request, planned, materials.credential);
  const routed = planGatewayRoute(planned, request, gateway);
  await addMemberCodexReader(routed.config, planned.config, context, planned.paths.cairnState, problems, planned.record);
  const plan = corpusNode === undefined ? routed : withCorpusNode(routed, corpusNode);
  // An external Herdr keeps its recorded program, however a rerun names it.
  await setRestartResume(plan.config, plan.paths, plan.record.member?.externalHerdr?.programPath ?? herdr, context.print);
  const config = configSchema.parse(plan.config);
  const retainedAdmission = plan.record.member?.retainedAdmission !== undefined;
  const text = renderMemberConfig(plan.config, plan.priorText, plan.paths.configPath);
  const effectiveText = effectiveMemberConfigText(plan.config, plan.paths.configPath);
  const priorAgentKinds = JSON.stringify(plan.record.agentKinds);
  const replace = replacesServices(request, retainedAdmission);
  const services = await installWait(context, "checking services", context.clock ?? admissionClock, () => planMemberServices(plan.config, plan.paths, context, manager, plan.record, herdr, replace, problems, undefined, false, request.restartHerdr === true), () => problems.length === 0);
  const legacy = await installWait(context, "checking old services", context.clock ?? admissionClock, () => checkPreviousMemberServices(manager, plan.record, services, request.overwrite, problems, [memberSnapshotServiceName(context), yoAdapterServiceName(context)]), () => problems.length === 0);
  // Every pass refuses here, before the prepare hook and before the receipt, config, record or fleet-mode file is written.
  const consent = request.restartHerdr === true;
  const restoreHerdr = memberHerdrRestore(plan, config, context);
  const gated = await passGate(manager, problems, services, legacy, consent, settleFleetMode);
  if (gated !== undefined) return gated;
  // An interrupted Herdr restore is put back only once the Herdr question is past, and before prepare reads its config.
  await recoverMemberHerdrConfig(plan.paths, context.platform, context.writeOperations);
  const oldNames = legacy.map((service) => service.name);
  // After service planning, so the port check owns the connector by the same rule.
  await checkMemberGatewayPorts(context, plan, config);
  const checkHerdrRestart = herdrRestartCheck(manager, consent, restoreHerdr?.prepare);
  const blocked = await checkPlannedHerdrRestart(context, services, checkHerdrRestart);
  if (blocked !== undefined) return { status: "refused", reason: blocked };
  const steady = steadyRerun(plan, effectiveText, services, oldNames, materials, priorAgentKinds);
  const verifyPair = () => verifyPlannedAntigravity(manager, services, plan.record, {
    clock: context.clock, progress: context.progress, phases: context.phases, print: line => context.print?.(line),
  });
  const settled = await settledRetainedMember(plan, context, request, steady, async () => {
    await settleRestartPair(plan.paths, context);
    await verifyPair();
    await setHerdrUserVariables(context, services);
    reportExternalHerdrRegistration(context, plan, services);
    noteKeptAddition(context, services);
    await reconcileYoAdapter(plan, context, false);
  });
  if (settled !== undefined) return settled;
  warnMissingGatewayKinds(context, plan, gateway);
  const privateRefusal = await installWait(context, "securing private directories", context.clock ?? admissionClock, () => securePrivateDirectories(plan.paths, context, "all"), result => result === undefined);
  if (privateRefusal !== undefined) return { status: "refused", reason: privateRefusal };
  const passProblem = await prepareGatewayPass(context, plan, gateway, request);
  if (passProblem !== undefined) return passProblem;
  // Every refusal that comes before the first write is behind, so the receipt opens here; an install refused earlier writes nothing, the receipt included.
  const site = receiptSite(context.environment, context.platform, "install-member");
  await openInstallReceipt(site, folders);
  const copyRefusal = await installWait(context, "saving previous configuration", context.clock ?? admissionClock, () => saveConfigCopy(plan, text, context, copies), result => result === undefined);
  if (copyRefusal !== undefined) return copyRefusal;
  const holdRefusal = prepareMemberFleetMode(plan, config, context.guidedSetup === true, gateway);
  if (holdRefusal !== undefined) return { status: "refused", reason: holdRefusal };
  // A record from before release roots were saved gets one update, so the next upgrade knows where it came from.
  const writesRecord = !steady || plan.record.releaseRoot !== plan.releaseRoot || plan.record.receiptPath === undefined;
  const published = await installWait(context, "preparing keys", context.clock ?? admissionClock, () => publishMemberMaterials(plan.paths, plan.nodeId, materials, { ...context, random: context.random ?? (() => randomBytes(32)) }));
  installStep(context, "saving configuration");
  plan.record.member = memberMetadata(plan);
  plan.record.receiptPath = receiptLocation(site);
  plan.record.memberApplication = { configDigest: digest(effectiveText), pending: true, pendingCleanup: [...oldNames] };
  markApplicationPending(plan.record, services);
  await saveRecordIf(writesRecord, plan, context);
  const configRefusal = await installWait(context, "saving configuration", context.clock ?? admissionClock, () => writeMemberConfig(plan, text, gateway === undefined ? undefined : fleetModeFor(gateway, plan.nodeId), config.connector?.paths.stateRoot, context), result => result === undefined)
    .finally(() => putRestartPairBack(plan.paths, context));
  if (configRefusal !== undefined) return configRefusal;
  const readback = await readOptionalBytes(plan.paths.configPath);
  if (readback === undefined || decodeConfigBytes(readback) !== text) return { status: "refused", reason: `member-config-readback-failed: ${plan.paths.configPath} does not hold the planned config; rerun the same member install` };
  context.onMemberConfigured?.();
  plan.record.releaseRoot = plan.releaseRoot;
  plan.movedLines.forEach((line) => context.print?.(line));
  await mkdir(plan.paths.logDirectory, { recursive: true, mode: 0o700 });
  let winners: readonly string[] = [];
  const connectorRun = connectorWatch(plan.paths, context);
  try {
    const held = await holdThenTurnRestoreOff(plan.paths, context, services, restoreHerdr);
    if (held !== undefined) return { status: "refused", reason: held };
    winners = await applyMemberServices(context, plan, services, checkHerdrRestart, consent, connectorRun.applied);
    await setHerdrUserVariables(context, services);
    const ready = await installWait(context, "waiting for services to start", context.clock ?? admissionClock, () => context.readiness === undefined
      ? checkMemberReadiness(config, manager, context.clock ?? admissionClock, services.map((service) => service.spec), { ...(context.print === undefined ? {} : { print: context.print }) })
      : context.readiness(config, manager, context.clock ?? admissionClock), result => result === true);
    if (!ready) {
      context.resumeIssues.push(...await restoreHerdr?.interrupted("Member services did not start") ?? []);
      return { status: "refused", reason: `member-services-unconfirmed: herdr and connector must actually run; services remain installed for the same member install rerun${herdrRerunHint(services, plan.record)}` };
    }
    await verifyPair();
    connectorRun.finished();
    context.resumeIssues.push(...await restoreHerdr?.finish() ?? []);
  } catch (error) {
    context.resumeIssues.push(...await restoreHerdr?.interrupted() ?? []);
    noteHerdrReplaceInterrupted(error, services, plan.record);
    throw error;
  } finally {
    await recoverMemberHerdrConfig(plan.paths, context.platform, context.writeOperations);
    await connectorRun.settle();
  }
  if (!await retainedHerdrReady(plan, config, context)) return { status: "refused", reason: "External Herdr ownership changed." };
  const kept = await installWait(context, "removing old services", context.clock ?? admissionClock, () => removePreviousMemberServices(manager, plan.record, consent));
  kept.forEach((name) => context.print?.(`Kept old Herdr service ${name}. Rerun with --restart-herdr to remove it.`));
  // Readiness can confirm startup after the immediate service read-back.
  const readyNames = new Set(services.map((service) => serviceName(service.spec.target)));
  plan.record.pendingRestarts = plan.record.pendingRestarts.filter((name) => !readyNames.has(name));
  plan.record.memberApplication.pending = false;
  plan.record.memberApplication.pendingCleanup = [...kept];
  recordAntigravityRegistration(plan.record, services);
  await saveRecordIf(writesRecord, plan, context);
  reportExternalHerdrRegistration(context, plan, services);
  await reconcileYoAdapter(plan, context, replace);
  winners.forEach((line) => context.print?.(line));
  noteKeptAddition(context, services);
  if (retainedAdmission) return applyMemberModelRegistry(plan, context);
  return { plan, secret: published.credential.secret, ownership: await memberOwnership(plan) };
}

async function saveRecordIf(wanted: boolean, plan: MemberConfigPlan, context: ResolvedMemberContext): Promise<void> {
  if (wanted) await writeInstallRecord(plan.paths.recordPath, plan.record, context.writeOperations);
}

/** The last step before services are applied: Herdr reads its setting only when it starts. */
async function holdThenTurnRestoreOff(paths: MemberConfigPlan["paths"], context: ResolvedMemberContext, services: readonly ServicePlan[],
  restoreHerdr: ReturnType<typeof memberHerdrRestore>): Promise<string | undefined> {
  const held = services.some(startsHerdr) ? await restoreHerdr?.prepare(false, true) : undefined;
  if (held === undefined) await settleRestartPair(paths, context);
  return held;
}

/** Reconciles Herdr's user environment variables, then ends the receipt run; the steady rerun opens no run until this records something. */
async function setHerdrUserVariables(context: ResolvedMemberContext, services: readonly ServicePlan[]): Promise<void> {
  const site = receiptSite(context.environment, context.platform, "install-member");
  await installWait(context, "checking Herdr's user environment variables", context.clock ?? admissionClock, () => reconcileUserVariables({
    site, variables: plannedHerdrUserVariables(services, context.platform), registry: context.userEnvironment, print: context.print ?? (() => undefined) }));
  await markInstallReceipt(site, "end");
}

function reportExternalHerdrRegistration(context: ResolvedMemberContext, plan: MemberConfigPlan, services: readonly ServicePlan[]): void {
  if (plan.record.member?.externalHerdr !== undefined && plannedAntigravity(services) != null) {
    context.print?.("Antigravity registered for the connector only (external Herdr).");
  }
}

function noteKeptAddition(context: MemberInstallAttempt, services: readonly ServicePlan[]): void {
  if (services.some((plan) => plan.keptBack === true)) context.notes.additionKeptBack = true;
}

function memberOwnership(plan: MemberConfigPlan): Promise<(Buffer | undefined)[]> {
  const { configPath, recordPath, credentialPath } = plan.paths;
  const root = plan.config.connector?.paths.stateRoot;
  const mode = root === undefined ? undefined : fleetModeRecordPath(root);
  return Promise.all([configPath, recordPath, credentialPath, ...(mode === undefined ? [] : [mode])].map(readOptionalBytes));
}

async function settledRetainedMember(plan: MemberConfigPlan, context: RegistryInstallContext, request: MemberInstallRequest, steady: boolean,
  confirm: () => Promise<void>): Promise<InstallOutcome | undefined> {
  if (plan.record.member?.retainedAdmission === undefined) return undefined;
  if (request.printAdmitLine === true) return conflicts(["Existing host admission is retained"]);
  if (!steady || plan.record.releaseRoot !== plan.releaseRoot || plan.record.receiptPath === undefined) return undefined;
  await confirm();
  return applyMemberModelRegistry(plan, context);
}

function retainedHerdrReady(plan: MemberConfigPlan, config: ReturnType<typeof configSchema.parse>, context: ResolvedMemberContext): Promise<boolean> {
  const herdr = plan.record.member?.externalHerdr;
  return herdr === undefined ? Promise.resolve(true) : externalMemberHerdrRunning(config, context.manager, herdr, { runTool: context.runTool, runPlist: context.runHerdrPlist });
}

async function applyMemberServices(context: ResolvedMemberContext, plan: MemberConfigPlan, services: readonly ServicePlan[],
  checkHerdrRestart: ReturnType<typeof herdrRestartCheck>, consent: boolean, applied: (service: ServicePlan) => void): Promise<readonly string[]> {
  const manager = context.manager;
  const site = receiptSite(context.environment, context.platform, "install-member");
  const clock = context.clock ?? admissionClock;
  const winners: string[] = [];
  for (const service of services) {
    if (service.operation === "skip") continue;
    const herdr = isHerdrService(serviceName(service.spec.target));
    if (herdr) requireHerdrConsent(service, consent);
    if (plan.priorText !== undefined && herdr && (service.operation === "register" || service.operation === "start")) {
      context.print?.("Herdr was stopped. Its restore setting applies.");
    }
    const { beforeStop, outer, inner } = serviceRestartProgress(context, service, checkHerdrRestart);
    const name = serviceName(service.spec.target).split(".").at(-1);
    const verified = await installWait(outer, `${serviceOperationLabel(service.operation)} ${name}`, clock, () => applyServicePlan(manager, service, plan.record, plan.paths.recordPath, context.writeOperations, undefined, { ...inner, clock, restartHerdr: consent },
      (applied) => recordServicePlan(site, applied), beforeStop));
    applied(service);
    winners.push(...verified.map((winner) => `${name} ${winner.command}: ${winner.executable} (${winner.outcome})`));
  }
  return winners;
}

/** A pass that replaces the config first saves a verified copy of it, and replaces nothing when it cannot. */
async function saveConfigCopy(plan: MemberConfigPlan, text: string, context: ResolvedMemberContext, copies: string[]): Promise<Extract<InstallOutcome, { status: "refused" }> | undefined> {
  if (plan.priorText === undefined || plan.priorText === text) return undefined;
  let copy: string;
  try {
    const problems: string[] = [];
    await checkMemberPaths(plan.paths, context.platform, problems);
    if (problems.length > 0) throw new MemberConfigCopyError(problems.join("; "));
    copy = await saveMemberConfigCopy(plan.paths.configPath, plan.priorText, context.writeOperations);
  } catch (error) {
    if (error instanceof ConfigPublicationError) throw error;
    return { status: "refused", reason: `member-config-copy-failed: ${error instanceof Error ? error.message : String(error)}; this pass replaced no config and changed no service` };
  }
  copies.push(copy);
  context.print?.(`Saved previous config: ${copy}`);
  return undefined;
}

function warnMissingGatewayKinds(context: ResolvedMemberContext, plan: MemberConfigPlan, gateway: GatewayPass | undefined): void {
  if (gateway?.kind !== "client" && gateway?.kind !== "gateway-machine") return;
  for (const kind of plan.record.agentKinds ?? []) {
    if (!gateway.balancers.includes(kind)) context.print?.(`Gateway lacks ${kind}; rerun the gateway install with ${kind}.`);
  }
}

/**
 * A pass that applies the fleet's choice records it before the config changes, so the running
 * connector refuses spawns its old config would route wrongly until the restart.
 */
async function writeMemberConfig(plan: MemberConfigPlan, text: string, applied: FleetModeRecord | undefined, connectorStateRoot: string | undefined,
  context: ResolvedMemberContext): Promise<InstallOutcome | undefined> {
  if (applied !== undefined) {
    const problem = saveFleetModeRecord(connectorStateRoot, applied);
    if (problem !== undefined) return { status: "refused", reason: problem };
  }
  if (plan.priorText !== text) await writeConfigFileAtomically(plan.paths.configPath, text, { replaceExisting: plan.priorText !== undefined }, context.writeOperations);
  return undefined;
}

function saveFleetModeRecord(connectorStateRoot: string | undefined, applied: FleetModeRecord): string | undefined {
  if (connectorStateRoot === undefined) return "The fleet mode record has no place: the config names no connector state root.";
  const path = fleetModeRecordPath(connectorStateRoot);
  const written = installFleetModeRecord(path, applied);
  return written.written ? undefined : `The fleet mode record could not be saved to ${path}: ${written.error}; the connector was not restarted.`;
}

function prepareMemberFleetMode(plan: MemberConfigPlan, config: CairnConfig, guided: boolean, gateway: GatewayPass | undefined): string | undefined {
  const stateRoot = config.connector?.paths.stateRoot;
  if (gateway === undefined) return holdSpawnsUntilDecided(plan, stateRoot);
  if (!guided || gateway.kind === "own-logins" || stateRoot === undefined) return undefined;
  const mode = readFleetModeRecord(fleetModeRecordPath(stateRoot));
  const gatewayNodeId = gateway.kind === "client" ? gateway.gatewayNodeId : plan.nodeId;
  if (mode.kind === "record" && mode.record.mode === "gateway" && mode.record.gatewayNodeId === gatewayNodeId
    && mode.record.relayUrl === gateway.relayUrl) return undefined;
  return saveFleetModeRecord(stateRoot, { mode: "pending", gatewayNodeId });
}

/** The host's kinds count, so a list that names others is a mistake, not a choice. */
function namedKindsProblem({ modelGatewayKinds: named }: MemberInstallRequest, gateway: GatewayPass | undefined): string | undefined {
  if (named === undefined || gateway?.kind !== "gateway-machine") return undefined;
  const agreed = named.length === gateway.balancers.length && named.every((kind) => gateway.balancers.includes(kind));
  return agreed ? undefined : `--model-gateway-kinds must name the host's kinds: ${gateway.balancers.join(",")}`;
}

function planGatewayRoute(plan: MemberConfigPlan, request: MemberInstallRequest, gateway: GatewayPass | undefined): MemberConfigPlan {
  const saved = plan.config.connector?.modelGateway;
  if (gateway !== undefined) {
    return withGatewayRoute(plan, memberGatewayBlock(gateway, plan.paths.cairnState, { ...gatewayClientPorts(saved), ...request.gatewayClientPorts }, saved?.dockerHost));
  }
  return request.gatewayClientPorts === undefined ? plan : withGatewayRoute(plan, withGatewayClientPorts(saved, request.gatewayClientPorts));
}

async function qualifyGatewayBeforeReplacement(context: ResolvedMemberContext, request: MemberInstallRequest,
  plan: MemberConfigPlan, credential: MemberMaterials["credential"]): Promise<GatewayPass | undefined> {
  if (context.guidedSetup !== true || credential === undefined || plan.record.member?.retainedAdmission !== undefined) return undefined;
  const connector = plan.config.connector;
  if (connector === undefined || (request.gatewayClientExpected !== true && connector.modelGateway?.mode !== "client")) return undefined;
  const saved = readFleetModeRecord(fleetModeRecordPath(connector.paths.stateRoot));
  if (connector.modelGateway === undefined && saved.kind === "record" && saved.record.mode === "pending"
    && saved.record.gatewayNodeId === undefined) return undefined;
  const qualify = context.qualifyGateway ?? ((url, key, signal) => probeMemberQualification(url, key, undefined, signal));
  const clock = context.clock ?? admissionClock;
  const host = await installWait({ progress: context.progress, phases: context.phases }, "checking the host gateway plan", clock, async () => {
    const timeout = new AbortController();
    const signal = context.signal === undefined ? timeout.signal : AbortSignal.any([context.signal, timeout.signal]);
    const cancel = clock.schedule(() => timeout.abort(), MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS);
    try { return await qualify(plan.uplinkUrl, credential, signal); }
    catch { return await readGatewayFromAdmission(context, plan, credential); }
    finally { cancel(); }
  });
  if (host === undefined) return undefined;
  if (host.nodeId !== plan.nodeId) throw new GatewayPortFailure("Host gateway plan names another member.");
  const decision = decideRecordedGateway(saved, host.modelGateway, request.modelGateway === true, plan.nodeId);
  if (decision.kind === "refuse") throw new GatewayPortFailure(decision.reason);
  return decision.kind === "keep" ? undefined : decision;
}

async function readGatewayFromAdmission(context: ResolvedMemberContext, plan: MemberConfigPlan, credential: NonNullable<MemberMaterials["credential"]>) {
  context.signal?.throwIfAborted();
  const connector = configSchema.parse(plan.config).connector!;
  const reply = await (context.admission ?? probeAdmission)({
    url: plan.uplinkUrl, nodeId: plan.nodeId, secret: credential.secret, forkCommit: connector.daemon.forkCommit,
    daemonProtocolVersion: connector.daemon.protocolVersion, clock: context.clock ?? admissionClock,
    ...(context.socket === undefined ? {} : { socket: context.socket }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  context.signal?.throwIfAborted();
  if (reply.kind === "denied") return undefined;
  if (reply.kind !== "admitted") throw new GatewayPortFailure("Cannot confirm the host gateway plan.");
  return reply;
}

async function checkMemberGatewayPorts(context: Pick<ResolvedMemberContext, "guidedSetup" | "clock" | "progress" | "phases" | "signal" | "manager" | "platform" | "servicePrefix">,
  plan: MemberConfigPlan, config: CairnConfig): Promise<void> {
  const ports = gatewayClientPorts(config.connector?.modelGateway);
  if (context.guidedSetup === true && Object.keys(ports).length > 0) {
    await installWait({ progress: context.progress, phases: context.phases }, "checking gateway client ports", context.clock ?? admissionClock,
      () => assertGatewayClientPorts({ ports, owned: () => managedGatewayOwners(context.manager, memberServiceTarget(context, "connector"), config, plan.record),
        ...(context.signal === undefined ? {} : { signal: context.signal }) }));
  }
}

async function prepareGatewayPass(context: ResolvedMemberContext, plan: MemberConfigPlan,
  gateway: GatewayPass | undefined, request: MemberInstallRequest): Promise<Extract<InstallOutcome, { status: "refused" }> | undefined> {
  if (gateway?.kind === "gateway-machine") return await installMemberBalancers(context, plan, request);
  const problem = gateway?.kind === "client" && gateway.claudeCa !== undefined
    ? await saveFleetGatewayCa(fleetGatewayCaPath(plan.paths.cairnState), gateway, context) : undefined;
  if (problem !== undefined) return { status: "refused", reason: problem };
  return undefined;
}

function withGatewayRoute(plan: MemberConfigPlan, block: ReturnType<typeof memberGatewayBlock>): MemberConfigPlan {
  const config = structuredClone(plan.config);
  if (config.connector === undefined) return plan;
  if (block === undefined) delete config.connector.modelGateway;
  else config.connector.modelGateway = block;
  return { ...plan, config };
}

function withCorpusNode(plan: MemberConfigPlan, canonicalNodeId: string): MemberConfigPlan {
  const config = structuredClone(plan.config);
  config.corpus = { ...config.corpus, canonicalNodeId };
  return { ...plan, config };
}

/** The balancers come up before the route that serves them, so the restarted connector reports their CA. */
async function installMemberBalancers(context: ResolvedMemberContext, plan: MemberConfigPlan, request: MemberInstallRequest): Promise<Extract<InstallOutcome, { status: "refused" }> | undefined> {
  installStep(context, "installing model gateway");
  const problem = await installModelGateway({
    adapter: context.docker,
    codexGatewayImage: plan.config.connector!.codexGatewayImage,
    askForSignIn: false,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    stateDirectory: plan.paths.cairnState,
    rerunCommand: memberGatewayRerunCommand(plan.nodeId),
    platform: context.platform,
    receipt: receiptSite(context.environment, context.platform, "model-gateway"),
    writeOperations: context.writeOperations,
    record: plan.record,
    balancers: Object.keys(plan.config.connector!.modelGateway!).filter((kind): kind is ModelBalancerId => (MODEL_BALANCER_IDS as readonly string[]).includes(kind)),
    removeGemini: request.overwrite && request.modelGatewayKinds?.includes("gemini") === false,
    persist: () => writeInstallRecord(plan.paths.recordPath, plan.record, context.writeOperations),
    print: context.print ?? (() => undefined),
    clock: context.clock ?? admissionClock,
    ...(context.modelGatewayRuntime?.dashboardSessionTransport === undefined ? {} : { dashboardSessionTransport: context.modelGatewayRuntime.dashboardSessionTransport }),
    ...(context.progress === undefined ? {} : { progress: context.progress }),
    ...(context.modelGatewayRuntime?.telemetry === undefined ? {} : { telemetry: context.modelGatewayRuntime.telemetry }),
    ...(context.modelGatewayRuntime?.plan === undefined ? {} : { planOverride: context.modelGatewayRuntime.plan }),
    ...(context.windows?.createPrivateDirectories === undefined ? {} : { createPrivateDirectories: context.windows.createPrivateDirectories }),
  });
  return problem === undefined ? undefined : { status: "refused", reason: problem };
}

/**
 * The certificate's folder also holds the client key, which the connector stores only in a private folder, so it is
 * made private on every pass, including a rerun over a folder an earlier install left open.
 */
async function saveFleetGatewayCa(path: string, gateway: Extract<GatewayPass, { kind: "client" }>, context: ResolvedMemberContext): Promise<string | undefined> {
  if (gateway.claudeCa === undefined) return undefined;
  const secure = context.windows?.createPrivateDirectories;
  try { await securePrivateDirectory(dirname(path), { platform: context.platform, ...(secure === undefined ? {} : { secure }) }); }
  catch (error) { return privateFolderProblem(dirname(path), error); }
  const prior = readGatewayCaFile(path);
  if (prior?.bundle === gateway.claudeCa && prior.gatewayNodeId === gateway.gatewayNodeId) return undefined;
  installStep(context, "saving gateway certificate");
  const written = writeGatewayCaFile(path, { bundle: gateway.claudeCa, gatewayNodeId: gateway.gatewayNodeId });
  return written.written ? undefined : `The gateway certificate could not be saved to ${path}: ${written.error}.`;
}

function memberMetadata(plan: MemberConfigPlan): MemberInstallMetadata {
  return { ...plan.record.member, nodeId: plan.nodeId, uplinkUrl: plan.uplinkUrl, reviewResearchHostNodeId: plan.reviewResearchHost,
    credentialPath: plan.paths.credentialPath, adopted: plan.record.member?.adopted ?? plan.priorText !== undefined };
}

/** A steady rerun skips config and service writes. The registry helper may still need a retry. */
function steadyRerun(plan: MemberConfigPlan, effectiveText: string, services: readonly ServicePlan[], oldNames: readonly string[], materials: MemberMaterials, priorAgentKinds: string | undefined): boolean {
  if (priorAgentKinds !== JSON.stringify(plan.record.agentKinds) || !antigravityRecordMatches(plan.record, services)) return false;
  if (oldNames.length > 0 || plan.priorText === undefined || materials.credential === undefined) return false;
  if (parseEffectiveMemberConfigText(plan.priorText, plan.paths.configPath) !== effectiveText) return false;
  if (services.some((service) => service.operation !== "skip") || plan.record.pendingRestarts.length > 0) return false;
  const settled = { ...plan.record, member: memberMetadata(plan), memberApplication: { configDigest: digest(effectiveText), pending: false, pendingCleanup: [] } };
  return JSON.stringify(settled) === JSON.stringify(plan.record);
}

type MemberAdmissionResult = AdmissionResult | Readonly<{ kind: "join-stopped" }> | Readonly<{ kind: "approval-pending" }>;
const MEMBER_APPROVAL_WINDOW_MILLISECONDS = 600_000;

type AdmissionReport = Readonly<{ kind: "outcome"; outcome: InstallOutcome }> | Readonly<{ kind: "admitted"; result: Extract<AdmissionResult, { kind: "admitted" }> }>;

async function reportMemberAdmission(prepared: PreparedMember, context: ResolvedMemberContext, request: MemberInstallRequest, onWait?: () => Promise<void>): Promise<AdmissionReport> {
  const { plan } = prepared;
  const connector = configSchema.parse(plan.config).connector;
  if (connector === undefined) return { kind: "outcome", outcome: { status: "refused", reason: "member connector configuration missing" } };
  const clock = context.clock ?? admissionClock;
  const deadline = clock.now() + MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS;
  const probe: AdmissionProbeInputs = { url: plan.uplinkUrl, nodeId: plan.nodeId, secret: prepared.secret,
    forkCommit: connector.daemon.forkCommit, daemonProtocolVersion: connector.daemon.protocolVersion,
    build: readReleaseBuild(join(context.repositoryRoot, "packages", "connector", "dist"), () => undefined),
    clock, ...(context.socket === undefined ? {} : { socket: context.socket }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  };
  let result: MemberAdmissionResult = await installWait(context, "checking admission", clock, () => (context.admission ?? probeAdmission)(probe), result => result.kind === "admitted");
  printMemberAdmissionDetails(prepared, context);
  if (result.kind !== "admitted") {
    if (request.printAdmitLine === true) printTransferLine(prepared, context);
    if (result.kind !== "revoked" && clock.now() < deadline) {
      const wait = () => waitForMemberAdmission({ platform: context.platform, clock,
        print: context.print, progress: context.progress, signal: context.signal, socket: context.socket, admission: context.admission,
        environment: context.environment,
      }, probe, deadline, request);
      await onWait?.();
      result = await (context.waitForApproval ? context.waitForApproval(wait) : wait());
    }
  }
  if (result.kind === "admitted") return { kind: "admitted", result };
  return { kind: "outcome", outcome: admissionFailure(result, plan.nodeId, request) };
}

type MemberAdmissionContext = Readonly<{ [Field in "environment" | "platform" | "clock" | "print" | "progress" | "signal" | "socket" | "admission"]: ResolvedMemberContext[Field] }>;

async function waitForMemberAdmission(context: MemberAdmissionContext, probe: AdmissionProbeInputs, initialDeadline: number, request: MemberInstallRequest): Promise<MemberAdmissionResult> {
  const clock = context.clock ?? admissionClock;
  const abort = new AbortController();
  const signal = context.signal === undefined ? abort.signal : AbortSignal.any([context.signal, abort.signal]);
  const terminal = request.printAdmitLine === true;
  // Joining and polling must share the extended approval window.
  let deadline = initialDeadline;
  let pending = false;
  let stopped = false;
  const output = { ...(context.print === undefined ? {} : { print: context.print }), ...(context.progress === undefined ? {} : { progress: context.progress }) };
  return installWait(output, "waiting for host admission", clock, async (endLine) => {
    const stopJoin = (): void => {
      if (terminal || signal.aborted) return;
      stopped = true;
      endLine();
      context.print?.("Rerun with --print-admit-line for terminal approval.");
      abort.abort();
    };
    let machineLabel: string | undefined;
    try { machineLabel = readMachineName(context.environment); }
    catch { context.print?.("Cannot read machine name."); }
    const joining = requestMemberJoin({ url: probe.url, nodeId: probe.nodeId, secret: probe.secret,
      ...(machineLabel === undefined ? {} : { machineLabel }),
      os: context.platform as "darwin" | "linux" | "win32", clock, deadline, signal,
      approvalWindowMilliseconds: MEMBER_APPROVAL_WINDOW_MILLISECONDS,
      ...(context.socket === undefined ? {} : { socket: context.socket }),
      onPhase: (phase) => {
        if (signal.aborted) return;
        endLine();
        context.print?.(phase === "approved" ? "Host approved this machine"
          : phase === "queued" ? "Waiting for host admission to start"
          : phase === "checking" ? "Host is checking admission"
          : phase === "reloading" ? "Host is reloading its registry" : "Host is confirming admission");
      },
      onPending: (comparisonValue, approvalDeadline) => {
        if (signal.aborted) return;
        pending = true;
        deadline = approvalDeadline;
        if (terminal) return;
        endLine();
        context.print?.(request.browserOrigin === undefined ? "Approve this machine in the host's Cairn web app." : `Approve this machine at ${request.browserOrigin}`);
        context.print?.(`Code: ${comparisonValue}`);
      },
    }).then(joined => {
      if (joined.kind === "stopped") stopJoin();
    }, stopJoin);
    try {
      const result = await (context.admission ?? checkAdmission)({ ...probe, signal, deadline: () => deadline, ceilingMilliseconds: initialDeadline - clock.now() });
      if (result.kind === "unconfirmed" && result.reason === "cancelled" && stopped) return { kind: "join-stopped" };
      if (!terminal && pending && clock.now() >= deadline && (result.kind === "denied" || (result.kind === "unconfirmed" && result.reason === "timeout"))) return { kind: "approval-pending" };
      return result;
    } finally { abort.abort(); await joining; }
  });
}

function printMemberAdmissionDetails(prepared: PreparedMember, context: ResolvedMemberContext): void {
  const { plan } = prepared;
  context.print?.(`Review host: ${plan.reviewResearchHost}`);
  if (plan.config.reviewHistory === undefined && context.guidedSetup !== true) context.print?.("Review history not set up: no --review-data-host given.");
  if (context.platform === "win32") context.print?.("Keep this Windows user signed in; Cairn's tasks run only in that session.");
}

export function memberAdmitLine(reviewHost: string, nodeId: string, secret: string): string {
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(secret)) throw new Error("credential-unprintable");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `cairn admit --review-research-host ${quote(reviewHost)} -- ${quote(nodeId)} ${quote(secret)}`;
}
function printTransferLine(prepared: PreparedMember, context: ResolvedMemberContext): void {
  if (!(context.stdoutIsTerminal ?? process.stdout.isTTY)) context.warn?.("stdout is not a terminal: the next host command exposes the machine credential in output and scrollback");
  context.print?.("The admit line contains a machine credential. Keep it private.");
  context.print?.(memberAdmitLine(prepared.plan.reviewResearchHost, prepared.plan.nodeId, prepared.secret));
}
function admissionFailure(result: Exclude<MemberAdmissionResult, { kind: "admitted" }>, nodeId: string, request: MemberInstallRequest): InstallOutcome {
  const rerun = `services remain installed; rerun ${memberStatusRerunCommand(nodeId, request)} for fresh status`;
  if (result.kind === "join-stopped") return { status: "refused", admissionKind: result.kind, reason: `not admitted: the host refused the join request; ${rerun}` };
  if (result.kind === "denied" || result.kind === "approval-pending") return { status: "refused", admissionKind: result.kind, reason: `not admitted: approval pending; ${rerun}` };
  if (result.kind === "revoked") return { status: "refused", admissionKind: result.kind, reason: `not admitted (revoked): deliberate original-host revocation and reprovision are required; ${rerun}` };
  if (result.kind === "unavailable") return { status: "refused", admissionKind: result.kind, reason: `admission-unconfirmed: host admission unavailable; ${rerun}` };
  return { status: "refused", admissionKind: result.kind, reason: `admission-unconfirmed (${result.reason}): ${admissionFailureDetails[result.reason]}; ${rerun}` };
}
const admissionFailureDetails: Readonly<Record<AdmissionUnconfirmedReason, string>> = {
  "socket-construction": "WebSocket creation failed", "socket-error": "WebSocket connection failed",
  timeout: "admission check timed out", "unexpected-http-response": "unexpected HTTP response",
  "connection-closed": "connection closed before acknowledgment", "invalid-frame": "invalid sidecar response",
  "acknowledgment-mismatch": "sidecar acknowledgment did not match", cancelled: "admission check cancelled",
  "unexpected-upgrade": "unexpected WebSocket upgrade",
};
function conflicts(problems: readonly string[]): InstallOutcome { return { status: "refused", reason: `member install conflicts: ${problems.length === 0 ? "required member inputs unavailable" : problems.join("; ")}; no material or service changes were made` }; }
