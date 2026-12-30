import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { configSchema, namesRetiredAgentCredentials, parseExistingConfig, RETIRED_AGENT_CREDENTIALS_KEY, resolveFleetStatePath, resolveRegistryReloadPaths, readSidecarRuntimeDigest, type CairnConfig, type CairnConfigInput } from "@cairn/contract/config";
import { ConfigPublicationError, serializeConfig, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { HOST_INSTALL_BUILT_FILES, hostInstallMode, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { memberAdmissionRefusal, parseMachineCredential, sameFleetAssignment, type MachineCredential } from "@cairn/contract/fleet";
import { createLaunchdServiceManager, createWindowsTaskServiceManager, withWindowsScriptSignal, type ServiceManager, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import { machineSecretHash, validateMachineRegistry, type RegistrySnapshot } from "@cairn/sidecar/registry-install";
import { AdmissionRefusal, ProtectedFileError, readAdmissionSnapshot, readProtectedText, qualifyProtectedDirectory, type AdmissionRefusalReason, type AdmissionSnapshotRead } from "./admission-files.ts";
import { ADMISSION_PROOF_BUDGET_MILLISECONDS, ADMISSION_RUN_BUDGET_MILLISECONDS, ADMISSION_SETTLEMENT_BUDGET_MILLISECONDS, admissionFrontDoor, completeAdmission, hostAdmissionOptions, protectInstallLock, proveAdmission, withAdmissionBudget } from "./admission-front-door.ts";
import { admissionClock } from "./admission-probe.ts";
import { inspectOwnedSidecar, ownedSidecarCommands, type OwnedSidecar } from "./admission-service.ts";
import { applyRegistryReload, reloadPublicationFailure, type AdmissionReloadInputs } from "./admission-reload-client.ts";
import { matchingAdmission } from "./admission-recovery.ts";
import { digest, writeInstallRecord, type InstallRecord } from "./host-install-record.ts";
import { sidecarServiceSpec } from "./host-install-services.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { validInstallerNodeId, type AdmitRequest } from "./admit-arguments.ts";
import type { AdmissionAttempt } from "./admission-record.ts";
import { qualifyAdmissionRelease, recordAdmissionApplication } from "./admission-application.ts";

import { installWait } from "./install-progress.ts";
import type { AdmitContext } from "./install-shared-types.ts";
import { createWindowsConfigWriteOperations } from "./windows-private-publication.ts";
type AdmissionFailure = { status: "refused"; reason: string; refusal?: AdmissionRefusalReason; completionRecorded?: true };
export type AdmitOutcome = { status: "admitted" | "repaired"; nodeId: string } | AdmissionFailure;
type HostState = { config: CairnConfig; raw: CairnConfigInput; text: string; record: InstallRecord; service: OwnedSidecar; rows: NonNullable<CairnConfig["sidecar"]["fleet"]>["machines"] };

type AdmitPlan = AdmitOutcome | ((releaseLock: () => void) => Promise<AdmitOutcome>);

export async function runAdmit(request: AdmitRequest, supplied: AdmitContext, { includeRefusal = false } = {}): Promise<AdmitOutcome> {
  const reason = memberAdmissionRefusal(request);
  if (reason !== undefined) return refused(reason);
  const context = supplied.platform === "win32" && supplied.writeOperations === undefined
    ? { ...supplied, writeOperations: createWindowsConfigWriteOperations() } : supplied;
  const original = context.hostAdmission ?? {};
  const clock = original.clock ?? admissionClock;
  let release: (() => void) | undefined;
  const releaseLock = () => {
    release?.();
    release = undefined;
  };
  let lockStarted: number | undefined;
  let outcome: AdmitOutcome;
  try {
    outcome = await withAdmissionBudget({ ...original, clock }, (overall) => withWindowsScriptSignal(overall.signal!, async () => {
      const publicationDeadline = overall.deadline! - ADMISSION_SETTLEMENT_BUDGET_MILLISECONDS;
      const plan = await withAdmissionBudget({ ...overall, deadline: publicationDeadline }, (preparation) =>
        withWindowsScriptSignal(preparation.signal!, () => admitWait(context, "Checking host admission", async () => {
          const checkBudget = () => {
            if (!preparation.signal!.aborted && clock.now() < publicationDeadline) return;
            const reason = lockStarted === undefined ? "admission budget exhausted; nothing was written"
              : reloadPublicationFailure("time already spent", clock.now() - lockStarted);
            throw new AdmissionRefusal(`admission-unconfirmed: ${reason}`);
          };
          try {
            const refusal = await preflightAdmit(request, context);
            if (refusal !== undefined) return refused(refusal);
            checkBudget();
            const paths = resolveHostInstallPaths(context.environment, request.nodeId);
            const manager = original.manager ?? context.host?.manager ?? platformManager(context, request.nodeId);
            const front = await admissionFrontDoor(paths.recordPath, manager, hostAdmissionOptions(context, paths, manager), context.print,
              { nodeId: request.nodeId, secretHash: machineSecretHash(request.secret) });
            checkBudget();
            if (front.kind === "refused") return refused(front.reason, front.refusal);
            if (front.kind === "completion" && !matchesRequest(front.attempt, request)) return refused("credential-conflict; pending attempt is bound to its original input", "Member credential conflict");
            if (front.kind === "ordinary") {
              const state = await readHostState(request, context, manager, front.record);
              checkBudget();
              await validateBeforePublication(request, context, state);
            }
            checkBudget();
            const lock = await tryTakeRunLock(paths.lockPath, "cairn admit");
            if (lock.kind !== "held") return refused("install-lock: another install or admit is running, or the lock is unavailable", "Host install or admission busy");
            lockStarted = clock.now();
            release = lock.lock.release;
            checkBudget();
            await protectInstallLock(paths.lockPath);
            checkBudget();
            const active = { ...context, hostAdmission: { ...original, ...overall, manager } };
            const result = await prepareUnderLock(request, active, manager, checkBudget, publicationDeadline, lockStarted);
            checkBudget();
            return result;
          } catch (error) {
            checkBudget();
            throw error;
          }
        })), ADMISSION_RUN_BUDGET_MILLISECONDS);
      return typeof plan === "function" ? await plan(releaseLock) : plan;
    }, windowsAdmissionTiming(context.platform, context.progress)), Math.min(request.runBudgetMilliseconds ?? ADMISSION_RUN_BUDGET_MILLISECONDS, ADMISSION_RUN_BUDGET_MILLISECONDS));
  } catch (error) {
    const verdict = error instanceof ConfigPublicationError && error.outcome === "confirmed-refused" ? "refused" : "unconfirmed";
    const reason = error instanceof AdmissionRefusal ? error.message : `admission-${verdict}: ${error instanceof Error ? error.message || "unexpected error" : "unexpected error"}`;
    const refusal = error instanceof AdmissionRefusal || error instanceof ProtectedFileError ? error.refusal : undefined;
    outcome = refused(request.secret.length === 0 ? reason : reason.replaceAll(request.secret, "[redacted]"), refusal);
  } finally { releaseLock(); }
  return outcome.status === "refused" && !includeRefusal ? refused(outcome.reason) : outcome;
}

function windowsAdmissionTiming(platform: AdmitContext["platform"], progress: AdmitContext["progress"]) {
  if (platform === "win32" && progress?.isTerminal === false) {
    return (operation: string, milliseconds: number) => progress.write(`cairn: Windows ${operation} (${(milliseconds / 1_000).toFixed(1)}s)\n`);
  }
  return undefined;
}

function admitWait<Result>(context: AdmitContext, label: string, operation: () => Promise<Result>): Promise<Result> {
  if (context.progress === undefined) {
    context.print?.(label);
    return operation();
  }
  return installWait({ ...context, elapsed: true }, label, context.hostAdmission?.clock ?? admissionClock, operation);
}

async function readAdmitText(context: AdmitContext, path: string): Promise<string | undefined> {
  try { return await (context.hostAdmission?.readText ?? readProtectedText)(path); }
  catch (error) {
    if (error instanceof ProtectedFileError) throw new AdmissionRefusal(`admission-unconfirmed: ${path}: ${error.message}`, error.refusal);
    throw new AdmissionRefusal(`admission-unconfirmed: ${path}: protected read failed`, "Protected read failed");
  }
}

function requireReadableSnapshot(snapshot: AdmissionSnapshotRead, path: string): AdmissionSnapshotRead {
  if (snapshot.protectedError !== undefined) {
    const { message, refusal } = snapshot.protectedError;
    throw new AdmissionRefusal(`admission-unconfirmed: ${path}: ${message}`, refusal);
  }
  return snapshot;
}

function parseAdmissionJson(text: string, path: string): unknown {
  try { return JSON.parse(text) as unknown; }
  catch { throw new AdmissionRefusal(`admission-unconfirmed: ${path}: invalid JSON`, "Invalid protected JSON"); }
}

function parseAdmissionConfig(text: string, path: string): CairnConfig {
  try { return parseExistingConfig(text, path); }
  catch { throw new AdmissionRefusal(`admission-unconfirmed: ${path}: invalid config`, "Invalid host config"); }
}

async function preflightAdmit(request: AdmitRequest, context: AdmitContext): Promise<string | undefined> {
  if (context.platform !== "darwin" && context.platform !== "win32") return "host admission is qualified only on macOS and Windows; nothing was written";
  if (!validInstallerNodeId(request.nodeId) || !validInstallerNodeId(request.reviewResearchHost) || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(request.secret)) return "invalid admission input; nothing was written";
  parseMachineCredential({ nodeId: request.nodeId, secret: request.secret });
  if (inspectAgentEnvironment({ environment: context.environment, repositoryRoot: context.repositoryRoot, runningNodeVersion: context.runningNodeVersion }).node.status !== "matches") return "node-version-unconfirmed; use the repository's pinned Node release; nothing was written";
  if (Object.entries(context.environment).some(([name, value]) => name.startsWith("AIDB_") && value !== undefined)) return "AIDB_* overrides refused; nothing was written";
  resolveHostInstallPaths(context.environment, request.nodeId);
  for (const entry of HOST_INSTALL_BUILT_FILES) if (!(await stat(join(context.repositoryRoot, entry))).isFile()) return "host release prerequisites missing; nothing was written";
  return undefined;
}

async function prepareUnderLock(request: AdmitRequest, context: AdmitContext, manager: ServiceManager, checkBudget: () => void, publicationDeadline: number, lockStarted: number): Promise<AdmitPlan> {
  const paths = resolveHostInstallPaths(context.environment, request.nodeId);
  const options = { ...hostAdmissionOptions(context, paths, manager), readText: (path: string) => readAdmitText(context, path) };
  const front = await admissionFrontDoor(paths.recordPath, manager, options, context.print, { nodeId: request.nodeId, secretHash: machineSecretHash(request.secret) });
  checkBudget();
  if (front.kind === "refused") return refused(front.reason, front.refusal);
  if (front.kind === "completion") {
    if (!matchesRequest(front.attempt, request)) return refused("credential-conflict; pending attempt input changed", "Member credential conflict");
    const text = await readAdmitText(context, paths.configPath);
    if (text === undefined) return refused("repair-unconfirmed: config bytes missing; do not bootstrap", "Host repair required");
    const config = front.decision.resolution === "admitted" ? parseAdmissionConfig(text, paths.configPath) : undefined;
    return (releaseLock) => admitWait(context, "Confirming host admission", async () => {
      const completion = await completeAdmission(front, paths.recordPath, config, options, context.writeOperations, context.print, releaseLock);
      if (!completion.completed) return refused(completion.reason, completion.refusal);
      context.print?.(front.decision.resolution === "repaired" ? "repair completed while unloaded; bootstrap the recorded sidecar, then rerun for new admission" : "admitted; refusal history retained");
      return { status: front.decision.resolution === "repaired" ? "repaired" : "admitted", nodeId: request.nodeId };
    });
  }
  const state = await readHostState(request, context, manager, front.record);
  checkBudget();
  return await prepareCandidate(request, context, state, checkBudget, publicationDeadline, lockStarted);
}

async function readHostState(request: AdmitRequest, context: AdmitContext, manager: ServiceManager, record: InstallRecord): Promise<HostState> {
  const options = context.hostAdmission ?? {};
  const paths = resolveHostInstallPaths(context.environment, request.nodeId);
  const text = await readAdmitText(context, paths.configPath);
  if (text === undefined) throw new AdmissionRefusal("host config missing", "Host config missing");
  const raw = parseAdmissionJson(text, paths.configPath) as CairnConfigInput;
  const config = parseAdmissionConfig(text, paths.configPath);
  if (record.member === undefined && hostInstallMode(config) === "local") throw new AdmissionRefusal("a local-only host accepts no other machines");
  if (record.member !== undefined || config.sidecar.webBuildDirectory === undefined || config.tunnel.uplinkHostname === undefined) throw new AdmissionRefusal("installed host role required");
  if (config.daemon.nodeId === request.nodeId) throw new AdmissionRefusal("host node collision", "Node already in use");
  if (config.fleet?.reviewResearchHostNodeId === undefined) throw new AdmissionRefusal("review-research-host-unset");
  if (config.fleet.reviewResearchHostNodeId !== request.reviewResearchHost) throw new AdmissionRefusal("review-research-host-conflict");
  if (namesRetiredAgentCredentials(raw)) {
    const row = config.sidecar.fleet?.machines.find((entry) => entry.nodeId === request.nodeId);
    const refusal = `config ${paths.configPath} names ${RETIRED_AGENT_CREDENTIALS_KEY}`;
    if (row?.credentialPath !== paths.credentialPath || !sameCredential(await readAdmitText(context, paths.credentialPath), request)) throw new AdmissionRefusal(refusal);
    const snapshotPath = resolveFleetStatePath(config.sidecar.fleet?.statePath, context.environment);
    const document = requireReadableSnapshot(await (options.snapshot ?? readAdmissionSnapshot)(snapshotPath), snapshotPath);
    if (document.kind !== "present" || !matchingAdmission(document.snapshot, { ...request, secretHash: machineSecretHash(request.secret) })) throw new AdmissionRefusal(refusal);
  }
  // The record's service definitions are ownership evidence, so the bytes they came from must pass the same protected read.
  const protectedRecord = await readAdmitText(context, paths.recordPath);
  if (protectedRecord === undefined || JSON.stringify(parseAdmissionJson(protectedRecord, paths.recordPath)) !== JSON.stringify(record)) throw new AdmissionRefusal("install record unprotected or changed", "Install record changed");
  const candidates = Object.values(record.services).filter((entry) => entry.recorded !== null && (context.platform === "win32"
    ? entry.target.kind === "windows-task" && entry.target.taskName.endsWith(".sidecar")
    : entry.target.kind === "launchd" && entry.target.label.endsWith(".sidecar")));
  if (candidates.length !== 1 || candidates[0]!.recorded === null) throw new AdmissionRefusal("owned sidecar unconfirmed", "Host service unavailable");
  const serviceRecord = { target: candidates[0]!.target, definitions: candidates[0]!.recorded };
  const service = await (options.inspectService ?? ((saved, path) => inspectOwnedSidecar(manager, saved, path, options.command, expectedSidecar(context, request.nodeId, saved.target), options.taskProcesses)))(serviceRecord, paths.configPath);
  if (!service.loaded || !service.running || service.pid === undefined) throw new AdmissionRefusal("owned sidecar must be running", "Host service unavailable");
  const rows = config.sidecar.fleet?.machines;
  if (rows === undefined) throw new AdmissionRefusal("host registry missing", "Host registry unavailable");
  return { config, raw, text, record, service, rows };
}

async function validateBeforePublication(request: AdmitRequest, context: AdmitContext, state: HostState): Promise<void> {
  await qualifyProtectedDirectory(resolveRegistryReloadPaths(state.service.environment, randomUUID()).root);
  const path = resolveHostInstallPaths(context.environment, request.nodeId).credentialPath;
  const pending = state.record.admissions?.findLast((entry) => entry.nodeId === request.nodeId && entry.resolution === undefined && entry.phase !== "applied");
  if (pending !== undefined && !matchesRequest(pending, request)) throw new AdmissionRefusal("credential-conflict: original attempt binding retained", "Member credential conflict");
  const snapshotPath = resolveFleetStatePath(state.config.sidecar.fleet?.statePath, state.service.environment);
  const document = requireReadableSnapshot(await (context.hostAdmission?.snapshot ?? readAdmissionSnapshot)(snapshotPath), snapshotPath);
  if (document.kind !== "present") throw new AdmissionRefusal(`admission-unconfirmed: durable snapshot ${document.kind}`, "Host registry unavailable");
  requireMatchingAssignment(state, document.snapshot, request);
  const credential = await readAdmitText(context, path);
  if (retainedCredentialConflict(credential, request, pending, replaceableRevokedCredential(credential, request, document.snapshot, state.rows, pending))) throw new AdmissionRefusal("credential-conflict: pre-existing credential differs", "Member credential conflict");
  const existing = state.rows.find((row) => row.nodeId === request.nodeId);
  if (existing !== undefined && existing.credentialPath !== path) throw new AdmissionRefusal("node-collision: existing credential path differs", "Node already in use");
  if (existing !== undefined && credential === undefined && (pending === undefined || !pending.createdCredential)) throw new AdmissionRefusal("credential-missing: applied or adopted credential requires manual repair", "Member credential missing");
  const preview = validateMachineRegistry(await previewRows(state, request, path, context), document.snapshot);
  if (typeof preview === "string") throw new AdmissionRefusal("registry-validation-refused: duplicate, revoked or conflicting identity", "Host registry rejected admission");
}

async function prepareCandidate(request: AdmitRequest, context: AdmitContext, state: HostState, checkBudget: () => void, publicationDeadline: number, lockStarted: number): Promise<AdmitPlan> {
  const paths = resolveHostInstallPaths(context.environment, request.nodeId);
  const secretHash = machineSecretHash(request.secret);
  const snapshotPath = resolveFleetStatePath(state.config.sidecar.fleet?.statePath, state.service.environment);
  const document = requireReadableSnapshot(await (context.hostAdmission?.snapshot ?? readAdmissionSnapshot)(snapshotPath), snapshotPath);
  if (document.kind !== "present") return refused(`admission-unconfirmed: durable snapshot ${document.kind}`, "Host registry unavailable");
  const snapshot = document.snapshot;
  requireMatchingAssignment(state, snapshot, request);
  const existing = state.rows.find((row) => row.nodeId === request.nodeId);
  const pending = state.record.admissions?.findLast((entry) => entry.nodeId === request.nodeId && entry.resolution === undefined && entry.phase !== "applied");
  if (pending !== undefined && !matchesRequest(pending, request)) return refused("credential-conflict; original pending binding retained", "Member credential conflict");
  const credentialText = await readAdmitText(context, paths.credentialPath);
  if (existing !== undefined && (existing.credentialPath !== paths.credentialPath || !sameCredential(credentialText, request))) {
    if (pending === undefined || pending.phase === "applied" || !pending.createdCredential || credentialText !== undefined && validCredential(credentialText) !== undefined) return refused("credential-conflict: existing, applied or adopted credential needs manual repair", "Member credential conflict");
  }
  const rows = await previewRows(state, request, paths.credentialPath, context);
  const preview = validateMachineRegistry(rows, snapshot);
  if (typeof preview === "string") return refused("registry-validation-refused: duplicate, revoked or conflicting identity; nothing was published", "Host registry rejected admission");
  if (existing !== undefined && matchingAdmission(snapshot, { ...request, secretHash })) return (releaseLock) => finishCommittedAdmission(request, context, state, pending, credentialText, releaseLock);
  if (snapshot.admitted.some((entry) => entry.secretHash === secretHash) || snapshot.revokedHashes.includes(secretHash)) return refused("credential-conflict: fresh-secret baseline is not absent from both durable lists", "Member credential conflict");
  const replacingRevoked = replaceableRevokedCredential(credentialText, request, snapshot, state.rows, pending);
  if (retainedCredentialConflict(credentialText, request, pending, replacingRevoked)) return refused("credential-conflict: existing credential retained; nothing was published", "Member credential conflict");
  const candidate = candidateConfig(state, request.nodeId, paths.credentialPath);
  const candidateText = pending?.candidateDigest === digest(state.text) ? state.text : serializeConfig(candidate, paths.configPath);
  if (resolveFleetStatePath(configSchema.parse(candidate).sidecar.fleet?.statePath, state.service.environment) !== snapshotPath) return refused("repair-unconfirmed: candidate store path differs", "Host repair required");
  // createdCredential means this attempt owns or will own the file; setting it false for a replaced revoked file would refuse the same rerun after a crash.
  checkBudget();
  const attempt = pending ?? await beginAttempt(request, context, state, candidateText, snapshotPath, snapshot.generation, credentialText !== undefined && !replacingRevoked, checkBudget);
  if (pending !== undefined && attempt.candidateDigest !== digest(candidateText)) return refused("credential-conflict: pending candidate changed", "Member credential conflict");
  if (credentialText !== undefined && !sameCredential(credentialText, request) && validCredential(credentialText) !== undefined && !replacingRevoked) return refused("credential-conflict: valid different credential retained", "Member credential conflict");
  checkBudget();
  await publishAdmissionFiles(request, context, state, attempt, candidateText, credentialText, checkBudget);
  attempt.executionId = randomUUID();
  attempt.reloadProof = { pid: state.service.pid!, releaseDigest: readSidecarRuntimeDigest(context.repositoryRoot), resultPath: resolveRegistryReloadPaths(state.service.environment, attempt.executionId).resultPath };
  checkBudget();
  await writeInstallRecord(paths.recordPath, state.record, context.writeOperations);
  return (releaseLock) => reloadAttempt(request, context, { ...state, text: candidateText, raw: candidate, config: configSchema.parse(candidate) }, attempt, publicationDeadline, lockStarted, releaseLock);
}

async function finishCommittedAdmission(request: AdmitRequest, context: AdmitContext, state: HostState, pending: AdmissionAttempt | undefined, credentialText: string | undefined, releaseLock: () => void): Promise<AdmitOutcome> {
  const path = resolveHostInstallPaths(context.environment, request.nodeId).credentialPath;
  if (!sameCredential(credentialText, request)) {
    await qualifyProtectedDirectory(dirname(path), true);
    await writeConfigFileAtomically(path, `${JSON.stringify({ nodeId: request.nodeId, secret: request.secret })}\n`, { replaceExisting: credentialText !== undefined }, context.writeOperations);
  }
  if (!sameCredential(await readAdmitText(context, path), request)) return refused("credential-missing: matching durable credential requires manual repair", "Member credential missing");
  return confirmPublishedAdmission(request, context, state, pending, releaseLock);
}

async function publishAdmissionFiles(request: AdmitRequest, context: AdmitContext, state: HostState, attempt: AdmissionAttempt, candidateText: string, credentialText: string | undefined, checkBudget: () => void): Promise<void> {
  const paths = resolveHostInstallPaths(context.environment, request.nodeId);
  await mkdir(dirname(paths.credentialPath), { recursive: true, mode: 0o700 });
  checkBudget();
  if (!sameCredential(credentialText, request)) await writeConfigFileAtomically(paths.credentialPath, `${JSON.stringify({ nodeId: request.nodeId, secret: request.secret })}\n`, { replaceExisting: credentialText !== undefined }, context.writeOperations);
  checkBudget();
  attempt.phase = "credential";
  await writeInstallRecord(paths.recordPath, state.record, context.writeOperations);
  checkBudget();
  if (state.text !== candidateText) await writeConfigFileAtomically(paths.configPath, candidateText, { replaceExisting: true }, context.writeOperations);
  checkBudget();
  attempt.phase = "published";
  await writeInstallRecord(paths.recordPath, state.record, context.writeOperations);
}

async function previewRows(state: HostState, request: AdmitRequest, credentialPath: string, context: AdmitContext) {
  const root = dirname(resolveHostInstallPaths(state.service.environment, request.nodeId).credentialPath);
  const rows: (Pick<AdmitRequest, "nodeId" | "role" | "crew"> & { credential: MachineCredential })[] = [];
  for (const row of state.rows) {
    if (!isAbsolute(row.credentialPath) || relative(root, row.credentialPath).startsWith(`..${sep}`) || relative(root, row.credentialPath) === "..") throw new AdmissionRefusal("credential path outside owned root", "Member credential conflict");
    const credential = row.nodeId === request.nodeId ? { nodeId: request.nodeId, secret: request.secret } : validCredential(await readAdmitText(context, row.credentialPath));
    if (credential === undefined) throw new AdmissionRefusal("registry credential unavailable", "Member credential missing");
    if (credential.nodeId !== row.nodeId) throw new AdmissionRefusal("registry credential identity mismatch", "Member credential conflict");
    rows.push({ nodeId: row.nodeId, credential, ...assignmentFields(row) });
  }
  if (!state.rows.some((row) => row.nodeId === request.nodeId)) rows.push({ nodeId: request.nodeId, ...assignmentFields(request), credential: { nodeId: request.nodeId, secret: request.secret } });
  if (credentialPath !== resolveHostInstallPaths(state.service.environment, request.nodeId).credentialPath) throw new AdmissionRefusal("service credential path disagrees", "Member credential conflict");
  return rows;
}
function candidateConfig(state: HostState, nodeId: string, credentialPath: string): CairnConfigInput {
  if (state.rows.some((row) => row.nodeId === nodeId)) return state.raw;
  // An omitted role is member and keeps the row readable by older releases.
  const machines = [...state.rows, { nodeId, credentialPath }];
  return { ...state.raw, sidecar: { ...state.raw.sidecar, fleet: { ...state.raw.sidecar.fleet, machines } } };
}
async function beginAttempt(request: AdmitRequest, context: AdmitContext, state: HostState, candidateText: string, snapshotPath: string, generation: number, preexisting: boolean, checkBudget: () => void): Promise<AdmissionAttempt> {
  const paths = resolveHostInstallPaths(context.environment, request.nodeId);
  const attemptId = (context.hostAdmission?.attemptId ?? randomUUID)();
  const attemptPaths = resolveRegistryReloadPaths(state.service.environment, attemptId);
  await qualifyProtectedDirectory(attemptPaths.root, true);
  checkBudget();
  await qualifyProtectedDirectory(attemptPaths.directory, true);
  checkBudget();
  await writeConfigFileAtomically(attemptPaths.repairPath, state.text, { replaceExisting: false }, context.writeOperations);
  checkBudget();
  await writeConfigFileAtomically(attemptPaths.candidatePath, candidateText, { replaceExisting: false }, context.writeOperations);
  const attempt: AdmissionAttempt = {
    attemptId, nodeId: request.nodeId, secretHash: machineSecretHash(request.secret), credentialPath: paths.credentialPath,
    ...assignmentFields(request),
    createdCredential: !preexisting, configPath: paths.configPath, repairPath: attemptPaths.repairPath, candidatePath: attemptPaths.candidatePath,
    originalDigest: digest(state.text), candidateDigest: digest(candidateText), service: { target: state.service.target, definitions: state.service.definitions },
    baseline: { path: snapshotPath, generation, absentFromBoth: true }, phase: "intent", blocking: false,
  };
  const qualifiedRelease = qualifyAdmissionRelease(state.service, state.text, state.record);
  if (qualifiedRelease !== undefined) attempt.qualifiedRelease = qualifiedRelease;
  checkBudget();
  state.record.admissions ??= [];
  state.record.admissions.push(attempt);
  await writeInstallRecord(paths.recordPath, state.record, context.writeOperations);
  return attempt;
}
async function reloadAttempt(request: AdmitRequest, context: AdmitContext, state: HostState, attempt: AdmissionAttempt, publicationDeadline: number, lockStarted: number, releaseLock: () => void): Promise<AdmitOutcome> {
  const options = context.hostAdmission ?? {};
  const manager = options.manager ?? context.host?.manager ?? platformManager(context, request.nodeId);
  const inspect = options.inspectService ?? ((service: AdmissionAttempt["service"], path: string) => inspectOwnedSidecar(manager, service, path, options.command, expectedSidecar(context, request.nodeId, service.target), options.taskProcesses));
  const inputs: AdmissionReloadInputs = {
    service: state.service, attemptId: attempt.executionId!, configDigest: attempt.candidateDigest, repositoryRoot: context.repositoryRoot,
    publicationDeadline, lockStarted, deadline: options.deadline! - ADMISSION_PROOF_BUDGET_MILLISECONDS, signal: options.signal!,
    inspect: () => inspect(attempt.service, attempt.configPath), ...(options.command === undefined ? {} : { command: options.command }), ...(options.clock === undefined ? {} : { clock: options.clock }), ...(context.writeOperations === undefined ? {} : { writeOperations: context.writeOperations }) };
  const outcome = await admitWait(context, "Reloading host registry", () =>
    options.reload === undefined ? applyRegistryReload(inputs) : options.reload(inputs));
  if (typeof outcome !== "string") return refused(`admission-${outcome.publication === "confirmed-refused" ? "refused" : "unconfirmed"}: ${outcome.reason}`);
  if (outcome === "validation" || outcome === "commit") {
    attempt.refusal = { kind: outcome, reason: "serialized live registry reload refused" };
    attempt.blocking = true;
    await writeInstallRecord(resolveHostInstallPaths(context.environment, request.nodeId).recordPath, state.record, context.writeOperations);
    context.print?.(`refused-live: retain candidate, credential and protected repair copy; ${ownedSidecarCommands(state.service.target).stop}; rerun for read-only classification`);
    return refused("refused-live: original refusal retained; no automatic restore or removal", "Host repair required");
  }
  if (outcome !== "applied") {
    context.print?.(outcome === "failed-effects" || outcome === "indeterminate"
      ? `registry-effects-unconfirmed: repair the cause, then deliberately restart only the owned sidecar with ${ownedSidecarCommands(state.service.target).restart}; this interrupts the fleet; rerun the same command`
      : `admission-unconfirmed: reload ${outcome}; rerun the same command; candidate and credential retained`);
    return refused(`admission-unconfirmed: reload ${outcome}; candidate and credential retained`);
  }
  return confirmPublishedAdmission(request, context, state, attempt, releaseLock, outcome);
}
async function recordCompletedAdmission(request: AdmitRequest, context: AdmitContext, state: HostState, attempt: AdmissionAttempt): Promise<void> {
  const paths = resolveHostInstallPaths(context.environment, request.nodeId);
  const text = await readAdmitText(context, paths.configPath);
  if (text === undefined || text !== state.text) throw new AdmissionRefusal("admission-unconfirmed: config changed during completion");
  const rows = parseAdmissionConfig(text, paths.configPath).sidecar.fleet?.machines.filter((row) => row.nodeId === request.nodeId);
  const credential = await readAdmitText(context, paths.credentialPath);
  if (rows?.length !== 1 || rows[0]!.credentialPath !== attempt.credentialPath || !sameFleetAssignment(rows[0]!, attempt) || !sameCredential(credential, request)) throw new AdmissionRefusal("admission-unconfirmed: credential binding changed during completion");
  const completed: AdmissionAttempt = { ...attempt, phase: "applied" };
  const record = { ...state.record, admissions: state.record.admissions!.map((entry) => entry.attemptId === completed.attemptId ? completed : entry) };
  await writeInstallRecord(paths.recordPath, recordAdmissionApplication(record, completed, text), context.writeOperations);
}
async function confirmPublishedAdmission(request: AdmitRequest, context: AdmitContext, state: HostState, attempt: AdmissionAttempt | undefined,
  releaseLock: () => void, reloadOutcome?: "applied"): Promise<AdmitOutcome> {
  const result = await admitWait<AdmitOutcome>(context, "Confirming host admission", async () => {
    const options = context.hostAdmission ?? {};
    const snapshotPath = resolveFleetStatePath(state.config.sidecar.fleet?.statePath, state.service.environment);
    const document = requireReadableSnapshot(await (options.snapshot ?? readAdmissionSnapshot)(snapshotPath), snapshotPath);
    const binding = { ...request, secretHash: machineSecretHash(request.secret) };
    if (document.kind !== "present" || !matchingAdmission(document.snapshot, binding)) return refused("admission-unconfirmed: committed intended-node admission missing");
    // Revoke needs the applied record before it can act on the published admission.
    if (attempt !== undefined) await recordCompletedAdmission(request, context, state, attempt);
    releaseLock();
    if (!(await proveAdmission(state.config, request.nodeId, request.secret, options, context.print))) {
      const failure = refused("admission-unconfirmed: fresh matching hello and newly subscribed roster were not both observed");
      return reloadOutcome === "applied" && attempt !== undefined ? { ...failure, completionRecorded: true } : failure;
    }
    const manager = options.manager ?? context.host?.manager ?? platformManager(context, request.nodeId);
    const owned = await (options.inspectService ?? ((service, path) => inspectOwnedSidecar(manager, service, path, options.command, expectedSidecar(context, request.nodeId, service.target), options.taskProcesses)))({ target: state.service.target, definitions: state.service.definitions }, resolveHostInstallPaths(context.environment, request.nodeId).configPath);
    const current = requireReadableSnapshot(await (options.snapshot ?? readAdmissionSnapshot)(snapshotPath), snapshotPath);
    if (current.kind !== "present" || !matchingAdmission(current.snapshot, binding)) return refused("admission-unconfirmed: committed admission changed during observation");
    if (!owned.loaded || !owned.running || owned.pid !== state.service.pid) return refused("admission-unconfirmed: owned service process changed during observation");
    return { status: "admitted", nodeId: request.nodeId };
  });
  if (result.status === "admitted") context.print?.(`admitted: ${request.nodeId}`);
  return result;
}
function expectedSidecar(context: AdmitContext, nodeId: string, target: ServiceTarget): ServiceSpec | undefined {
  return target.kind === "windows-task" ? sidecarServiceSpec({ ...context.host, repositoryRoot: context.repositoryRoot, platform: context.platform, environment: context.environment }, resolveHostInstallPaths(context.environment, nodeId), target) : undefined;
}
function platformManager(context: AdmitContext, nodeId: string): ServiceManager {
  if (context.platform !== "win32") return createLaunchdServiceManager();
  return createWindowsTaskServiceManager({ launcherDirectory: win32.join(resolveHostInstallPaths(context.environment, nodeId).cairnState, "launchers") });
}
function retainedCredentialConflict(text: string | undefined, request: AdmitRequest, pending: AdmissionAttempt | undefined, replacingRevoked: boolean): boolean {
  return text !== undefined && !sameCredential(text, request) && !replacingRevoked && (pending === undefined || !pending.createdCredential || validCredential(text) !== undefined);
}
// Revoke keeps a rowless member file only to find its hash; once that hash is revoked and admitted nowhere, a new secret may replace it.
// Callers refuse a mismatched pending attempt first; the binding check repeats it so this rule stands alone.
function replaceableRevokedCredential(text: string | undefined, request: AdmitRequest, snapshot: RegistrySnapshot, rows: HostState["rows"], pending: AdmissionAttempt | undefined): boolean {
  const credential = validCredential(text);
  if (credential?.nodeId !== request.nodeId || credential.secret === request.secret || rows.some((row) => row.nodeId === request.nodeId)) return false;
  if (pending !== undefined && (!matchesRequest(pending, request) || !pending.createdCredential)) return false;
  const hash = machineSecretHash(credential.secret);
  return snapshot.revokedHashes.includes(hash) && !snapshot.admitted.some((entry) => entry.nodeId === request.nodeId || entry.secretHash === hash);
}
function validCredential(text: string | undefined): MachineCredential | undefined { if (text === undefined) return undefined; try { return parseMachineCredential(JSON.parse(text)); } catch { return undefined; } }
function sameCredential(text: string | undefined, request: AdmitRequest): boolean { const credential = validCredential(text); return credential?.nodeId === request.nodeId && credential.secret === request.secret; }
function matchesRequest(attempt: AdmissionAttempt, request: AdmitRequest): boolean {
  return attempt.nodeId === request.nodeId && attempt.secretHash === machineSecretHash(request.secret) && sameFleetAssignment(attempt, request);
}
function assignmentFields({ role, crew }: { role?: AdmitRequest["role"]; crew?: string | undefined }): Pick<AdmitRequest, "role" | "crew"> {
  return { ...(role === undefined ? {} : { role }), ...(crew === undefined ? {} : { crew }) };
}
function requireMatchingAssignment(state: HostState, snapshot: RegistrySnapshot, request: AdmitRequest): void {
  const configured = state.rows.find((row) => row.nodeId === request.nodeId);
  const admitted = snapshot.admitted.find((row) => row.nodeId === request.nodeId);
  if ((configured !== undefined && !sameFleetAssignment(configured, request)) || (admitted !== undefined && !sameFleetAssignment(admitted, request))) {
    throw new AdmissionRefusal("Revoke before changing role or crew", "Member credential conflict");
  }
}
function refused(reason: string, refusal?: AdmissionFailure["refusal"]): AdmissionFailure {
  return { status: "refused", reason, ...(refusal === undefined ? {} : { refusal }) };
}
