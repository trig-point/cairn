export { protectInstallLock } from "@cairn/host-service";
import type { CairnConfig } from "@cairn/contract/config";
import { createLaunchdServiceManager, type ServiceManager } from "@cairn/host-service";
import { machineSecretHash } from "@cairn/sidecar/registry-install";
import { parseMachineCredential, type MachineCredential } from "@cairn/contract/fleet";
import { inspectAdmissionRepair, matchingAdmission, type RepairDecision } from "./admission-recovery.ts";
import { AdmissionRefusal, ProtectedFileError, readAdmissionSnapshot, readProtectedText, type AdmissionRefusalReason } from "./admission-files.ts";
import { inspectOwnedSidecar } from "./admission-service.ts";
import { digest, readInstallRecord, writeInstallRecord, type InstallRecord } from "./host-install-record.ts";
import { probeAdmission, admissionClock } from "./admission-probe.ts";
import { observeMemberRoster } from "./host-install-readiness.ts";
import type { AdmissionAttempt } from "./admission-record.ts";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { recordAdmissionApplication } from "./admission-application.ts";
import { readReloadRefusal } from "./admission-reload-client.ts";
import { resolveRegistryReloadPaths } from "@cairn/contract/config";
import { sidecarServiceSpec } from "./host-install-services.ts";
import type { HostPaths } from "./host-install-config.ts";
import type { InstallContext } from "./install-types.ts";

export type { AdmissionOptions } from "./install-shared-types.ts";
import type { AdmissionOptions } from "./install-shared-types.ts";
export type AdmissionFrontDoor =
  | { kind: "ordinary"; record: InstallRecord }
  | { kind: "refused"; reason: string; refusal?: AdmissionRefusalReason | undefined }
  | { kind: "completion"; record: InstallRecord; attempt: AdmissionAttempt; decision: Extract<RepairDecision, { kind: "completion" }> };

/** Windows recovery must qualify the recorded task against the sidecar spec the host install registers. */
export function hostAdmissionOptions(context: Pick<InstallContext, "hostAdmission" | "host" | "repositoryRoot" | "platform" | "environment">, paths: HostPaths, manager: ServiceManager): NonNullable<InstallContext["hostAdmission"]> {
  const options = context.hostAdmission ?? {};
  return { ...options, inspect: options.inspect ?? ((attempt) => inspectOwnedSidecar(manager, attempt.service, attempt.configPath, options.command,
    attempt.service.target.kind === "windows-task" ? sidecarServiceSpec({ ...context.host, repositoryRoot: context.repositoryRoot, platform: context.platform, environment: context.environment }, paths, attempt.service.target) : undefined,
    options.taskProcesses)) };
}

export async function admissionFrontDoor(recordPath: string, manager: ServiceManager, options: AdmissionOptions = {}, print?: (line: string) => void, expected?: { nodeId: string; secretHash: string }, reportPath?: (path: string) => void): Promise<AdmissionFrontDoor> {
  const problems: string[] = [];
  const path = (value: string) => { try { reportPath?.(value); } catch { /* Timing is advisory. */ } };
  path("record");
  const unreadable = "repair-unconfirmed: attempt record or owned evidence unreadable; do not restore config or remove credentials";
  try {
    const record = await readInstallRecord(recordPath, problems);
    if (problems.length > 0) return { kind: "refused", reason: `repair-unconfirmed: install record invalid ${recordPath}; nothing was written`, refusal: "Invalid protected JSON" };
    const blocking = record.admissions?.find((entry) => entry.blocking);
    path(blocking === undefined ? "reload-history" : "blocking");
    const recovered = blocking ?? await recoverRefusal(record, manager, options);
    const landed = recovered === undefined ? landedRepair(record, expected) : undefined;
    const attempt = recovered ?? landed;
    if (attempt === undefined) { path("ordinary"); return { kind: "ordinary", record }; }
    if (blocking === undefined) path(recoveredPath(landed));
    if (expected !== undefined && (attempt.nodeId !== expected.nodeId || attempt.secretHash !== expected.secretHash)) return { kind: "refused", reason: "credential-conflict: original refused-live binding retained; nothing was written", refusal: "Member credential conflict" };
    const protectedRecord = await (options.readText ?? readProtectedText)(recordPath);
    let protectedValue: unknown;
    try { protectedValue = protectedRecord === undefined ? undefined : JSON.parse(protectedRecord); }
    catch { return { kind: "refused", reason: unreadable, refusal: "Invalid protected JSON" }; }
    if (JSON.stringify(protectedValue) !== JSON.stringify(record)) return { kind: "refused", reason: "repair-unconfirmed: protected attempt record missing or changed", refusal: "Install record changed" };
    const decision = await inspectAdmissionRepair(attempt, {
      inspect: options.inspect ?? ((original) => inspectOwnedSidecar(manager, original.service, original.configPath, options.command)),
      ...(options.readText === undefined ? {} : { readText: options.readText }),
      ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
    });
    if (!stillRepaired(landed, decision)) { path("ordinary"); return { kind: "ordinary", record }; }
    if (decision.kind === "completion") return { kind: "completion", record, attempt, decision };
    if (decision.kind === "classification") {
      decision.guidance.forEach((line) => print?.(line));
      return { kind: "refused", reason: `refused-live: read-only verdict ${decision.verdict}; follow the printed repair order` };
    }
    if (decision.kind === "unconfirmed") return { kind: "refused", reason: decision.cause, refusal: decision.refusal };
    return { kind: "refused", reason: "repair-unconfirmed: blocking evidence incomplete" };
  } catch (error) {
    const refusal = error instanceof AdmissionRefusal || error instanceof ProtectedFileError ? error.refusal : undefined;
    return { kind: "refused", reason: unreadable, refusal };
  }
}

/** An unconfirmed completion write may have landed. Its rerun is keyed on the same credential and stays a completion only while the stopped repair evidence still yields the recorded generation. */
function landedRepair(record: InstallRecord, expected: { nodeId: string; secretHash: string } | undefined): AdmissionAttempt | undefined {
  const landed = expected === undefined ? undefined
    : record.admissions?.findLast((entry) => entry.resolution?.kind === "repaired" && entry.nodeId === expected.nodeId && entry.secretHash === expected.secretHash);
  return landed === undefined ? undefined : { ...landed, blocking: true };
}

function recoveredPath(landed: AdmissionAttempt | undefined): string { return landed === undefined ? "recovered-refusal" : "landed-repair"; }

function stillRepaired(landed: AdmissionAttempt | undefined, decision: RepairDecision): boolean {
  return landed === undefined || (decision.kind === "completion" && decision.resolution === "repaired" && decision.generation === landed.resolution?.generation);
}

async function recoverRefusal(record: InstallRecord, manager: ServiceManager, options: AdmissionOptions): Promise<AdmissionAttempt | undefined> {
  for (const attempt of record.admissions ?? []) {
    if (attempt.phase === "applied" || attempt.resolution !== undefined || attempt.executionId === undefined || attempt.reloadProof === undefined) continue;
    const kind = await readReloadRefusal(attempt);
    if (kind === undefined) continue;
    const service = await (options.inspect ?? ((original) => inspectOwnedSidecar(manager, original.service, original.configPath, options.command)))(attempt);
    if (resolveRegistryReloadPaths(service.environment, attempt.attemptId).repairPath !== attempt.repairPath) throw new Error("reload receipt ownership changed");
    if (resolveRegistryReloadPaths(service.environment, attempt.executionId).resultPath !== attempt.reloadProof.resultPath) throw new Error("reload receipt path changed");
    return { ...attempt, blocking: true, refusal: { kind, reason: "serialized live registry reload refused" } };
  }
  return undefined;
}

export async function completeAdmission(front: Extract<AdmissionFrontDoor, { kind: "completion" }>, recordPath: string, config: CairnConfig | undefined, options: AdmissionOptions, writeOperations?: ConfigWriteOperations, print?: (line: string) => void, releaseBeforeProof?: () => void): Promise<{ completed: true } | { completed: false; reason: string; refusal?: AdmissionRefusalReason | undefined }> {
  const failed = (cause: string, refusal?: AdmissionRefusalReason, verdict = "unconfirmed") => ({ completed: false as const, refusal, reason: front.decision.resolution === "repaired"
    ? `repair-${verdict}: ${cause.replace(/^repair-unconfirmed: /u, "")}; do not bootstrap; rerun the same command while unloaded`
    : "admission-unconfirmed: fresh matching hello and roster and committed admission are required" });
  const admitted = front.decision.resolution === "admitted";
  const credentialText = admitted && config !== undefined ? await (options.readText ?? readProtectedText)(front.attempt.credentialPath) : undefined;
  const credential = committedCredential(credentialText, front.attempt);
  const prove = async (cause: string) => {
    const proof = await proveCommittedCompletion(front.attempt, config, credential, options, print);
    return proof === true ? undefined : failed(cause, proof instanceof ProtectedFileError ? proof.refusal : undefined);
  };
  if (admitted && credential === undefined) return failed("credential binding, committed admission or fresh observation missing");
  const priorProofFailure = admitted && releaseBeforeProof === undefined
    ? await prove("credential binding, committed admission or fresh observation missing") : undefined;
  if (priorProofFailure !== undefined) return priorProofFailure;
  const currentDecision = await inspectAdmissionRepair(front.attempt, {
    ...options,
    inspect: options.inspect ?? ((attempt) => inspectOwnedSidecar(options.manager ?? createLaunchdServiceManager(), attempt.service, attempt.configPath, options.command)),
  }, true);
  if (currentDecision.kind === "unconfirmed") return failed(currentDecision.cause, currentDecision.refusal);
  if (currentDecision.kind !== "completion" || currentDecision.resolution !== front.decision.resolution) return failed("stopped state or admission history changed");
  const text = admitted ? await (options.readText ?? readProtectedText)(front.attempt.configPath) : undefined;
  const problem = await saveAdmissionCompletion(front, currentDecision, recordPath, text, writeOperations);
  if (problem instanceof ConfigPublicationError) return failed(problem.message, undefined, problem.outcome === "confirmed-refused" ? "refused" : "unconfirmed");
  if (problem !== undefined) return failed(problem);
  if (!admitted || releaseBeforeProof === undefined) return { completed: true };
  releaseBeforeProof();
  return await prove("committed admission or fresh observation missing") ?? { completed: true };
}

async function saveAdmissionCompletion(front: Extract<AdmissionFrontDoor, { kind: "completion" }>, decision: typeof front.decision, recordPath: string, text: string | undefined, writeOperations?: ConfigWriteOperations): Promise<string | ConfigPublicationError | undefined> {
  if (decision.resolution === "admitted" && (text === undefined || digest(text) !== front.attempt.candidateDigest)) return "config bytes changed";
  const resolved = { ...front.attempt, blocking: false, resolution: { kind: decision.resolution, generation: decision.generation } };
  const record = { ...front.record, admissions: front.record.admissions!.map((attempt) => attempt.attemptId === resolved.attemptId ? resolved : attempt) };
  try { await writeInstallRecord(recordPath, text === undefined ? record : recordAdmissionApplication(record, resolved, text), writeOperations); }
  catch (error) {
    if (decision.resolution !== "repaired") throw error;
    return error instanceof ConfigPublicationError ? error : "completion record write failed";
  }
  return undefined;
}

function committedCredential(text: string | undefined, attempt: AdmissionAttempt): MachineCredential | undefined {
  if (text === undefined) return undefined;
  try {
    const credential = parseMachineCredential(JSON.parse(text));
    return credential.nodeId === attempt.nodeId && machineSecretHash(credential.secret) === attempt.secretHash ? credential : undefined;
  } catch { return undefined; }
}

async function proveCommittedCompletion(attempt: AdmissionAttempt, config: CairnConfig | undefined, credential: MachineCredential | undefined, options: AdmissionOptions, print?: (line: string) => void): Promise<boolean | ProtectedFileError> {
  if (config === undefined || credential === undefined || !(await proveAdmission(config, credential.nodeId, credential.secret, options, print))) return false;
  const current = await (options.snapshot ?? readAdmissionSnapshot)(attempt.baseline.path);
  return current.protectedError ?? (current.kind === "present" && matchingAdmission(current.snapshot, attempt));
}

export async function proveAdmission(config: CairnConfig, nodeId: string, secret: string, options: AdmissionOptions, print: (line: string) => void = () => undefined): Promise<boolean> {
  if (config.connector === undefined || config.sidecar.authToken.reveal().length < 16) return false;
  const clock = options.clock ?? admissionClock;
  const remaining = Math.min(ADMISSION_PROOF_BUDGET_MILLISECONDS, Math.max(0, (options.deadline ?? clock.now() + ADMISSION_PROOF_BUDGET_MILLISECONDS) - clock.now()));
  if (remaining === 0 || options.signal?.aborted) return false;
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const cancel = clock.schedule(onAbort, remaining);
  try {
    const uplink = config.sidecar.fleet?.uplink ?? config.connector.uplink;
    if (uplink === undefined) return false;
    const host = uplink.bindHost;
    if (!["127.0.0.1", "::1"].includes(host)) return false;
    const url = `ws://${host === "::1" ? `[${host}]` : host}:${uplink.port}/connector`;
    const [hello, roster] = await Promise.all([
      (options.hello ?? probeAdmission)({ url, nodeId, secret, forkCommit: config.connector.daemon.forkCommit, daemonProtocolVersion: config.connector.daemon.protocolVersion, clock, signal: abort.signal, ceilingMilliseconds: Math.min(5_000, remaining) }),
      // The browser parses admit stdout as one JSON result.
      (options.roster ?? ((configuration, member, signal) => observeMemberRoster(configuration, member, signal, print)))(config, nodeId, abort.signal),
    ]);
    return !abort.signal.aborted && hello.kind === "admitted" && hello.nodeId === nodeId && roster.ready;
  } finally { abort.abort(); cancel(); options.signal?.removeEventListener("abort", onAbort); }
}

export const ADMISSION_PROOF_BUDGET_MILLISECONDS = 60_000;
export const ADMISSION_SETTLEMENT_BUDGET_MILLISECONDS = 2 * ADMISSION_PROOF_BUDGET_MILLISECONDS;
export const ADMISSION_RUN_BUDGET_MILLISECONDS = 2 * ADMISSION_SETTLEMENT_BUDGET_MILLISECONDS;

export async function withAdmissionBudget<Result>(options: AdmissionOptions, operation: (bounded: AdmissionOptions) => Promise<Result>, budgetMilliseconds = ADMISSION_PROOF_BUDGET_MILLISECONDS): Promise<Result> {
  const clock = options.clock ?? admissionClock;
  const abort = new AbortController();
  const now = clock.now();
  const remaining = options.deadline === undefined ? budgetMilliseconds
    : Math.min(budgetMilliseconds, Math.max(0, options.deadline - now));
  const signal = options.signal === undefined ? abort.signal : AbortSignal.any([options.signal, abort.signal]);
  const deadline = now + remaining;
  if (remaining === 0) abort.abort();
  const cancel = clock.schedule(() => abort.abort(), remaining);
  try { return await operation({ ...options, clock, deadline, signal }); }
  finally { abort.abort(); cancel(); }
}
