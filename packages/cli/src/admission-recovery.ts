import { parseExistingConfig, resolveFleetStatePath, resolveRegistryReloadPaths, resolveConfigFilePath } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { sameFleetAssignment } from "@cairn/contract/fleet";
import type { RegistrySnapshot } from "@cairn/sidecar/registry-install";
import type { AdmissionAttempt } from "./admission-record.ts";
import { AdmissionRefusal, ProtectedFileError, readAdmissionSnapshot, readProtectedText, type AdmissionRefusalReason } from "./admission-files.ts";
import { digest } from "./host-install-record.ts";
import { equalDefinitions, ownedSidecarCommands, type OwnedSidecar } from "./admission-service.ts";

const ADMISSION_HISTORY_LIMITS = "V1 assumes intact reloader history: same-path replacement, reset and catch-up, an older valid restore, non-reloader writes, or temporary config/service diversion to another store and back can erase evidence; an install record whose admissions history was deleted whole is treated as never attempted.";
export type RepairDecision =
  | { kind: "ordinary" }
  | { kind: "unconfirmed"; cause: string; refusal?: AdmissionRefusalReason | undefined }
  | { kind: "classification"; verdict: "admitted" | "never-admitted"; guidance: string[] }
  | { kind: "completion"; resolution: "admitted" | "repaired"; generation: number };
export type RecoveryPorts = {
  inspect: (attempt: AdmissionAttempt) => Promise<OwnedSidecar>;
  readText?: typeof readProtectedText;
  snapshot?: typeof readAdmissionSnapshot;
};

export async function inspectAdmissionRepair(attempt: AdmissionAttempt | undefined, ports: RecoveryPorts, completing = false): Promise<RepairDecision> {
  if (attempt === undefined || !attempt.blocking) return { kind: "ordinary" };
  try { return await inspectBlocked(attempt, ports, completing); }
  catch (error) {
    const refusal = error instanceof AdmissionRefusal || error instanceof ProtectedFileError ? error.refusal : undefined;
    return { kind: "unconfirmed", cause: "repair ownership, document or service evidence unconfirmed; do not restore config or remove credentials", refusal };
  }
}

async function inspectBlocked(attempt: AdmissionAttempt, ports: RecoveryPorts, completing: boolean): Promise<RepairDecision> {
  const service = await ports.inspect(attempt);
  const paths = resolveRegistryReloadPaths(service.environment, attempt.attemptId);
  if (!equalDefinitions(attempt.service.definitions, service.definitions) || attempt.repairPath !== paths.repairPath || attempt.candidatePath !== paths.candidatePath || attempt.configPath !== resolveConfigFilePath(service.environment) || attempt.credentialPath !== resolveHostInstallPaths(service.environment, attempt.nodeId).credentialPath) return unconfirmed("attempt ownership or contained paths changed");
  const read = ports.readText ?? readProtectedText;
  const [original, candidate, current] = await Promise.all([read(attempt.repairPath), read(attempt.candidatePath), read(attempt.configPath)]);
  if (original === undefined || candidate === undefined || current === undefined || digest(original) !== attempt.originalDigest || digest(candidate) !== attempt.candidateDigest) return unconfirmed("repair or candidate copy missing or changed");
  if (!pathsAgree(original, candidate, current, attempt, service)) return unconfirmed("effective store path or owned service definition disagrees; fresh classification required");
  const document = await (ports.snapshot ?? readAdmissionSnapshot)(attempt.baseline.path);
  if (document.kind !== "present") return unconfirmed(`durable snapshot ${document.kind}`, document.protectedError?.refusal);
  const snapshot = document.snapshot;
  const admission = snapshot.admitted.find((entry) => entry.secretHash === attempt.secretHash);
  if (admission !== undefined && admission.nodeId !== attempt.nodeId) return unconfirmed("credential admitted under a different node");
  if (admission !== undefined && !sameFleetAssignment(admission, attempt)) return unconfirmed("admitted role or crew changed");
  if (service.loaded || service.running || !service.processFree) {
    if (service.loaded && service.running && admission !== undefined) return { kind: "completion", resolution: "admitted", generation: snapshot.generation };
    return unconfirmed(`stopped state unconfirmed: service is loaded, running or process inventory is incomplete; do not restore or remove. Stop only the owned sidecar (${ownedSidecarCommands(service.target).stop}) and rerun`);
  }
  if (admission !== undefined) return { kind: "classification", verdict: "admitted", guidance: ["candidate admitted; do not restore config or remove any credential", ownedSidecarCommands(service.target).start(service.definitions[0]!.path), "rerun the same command for fresh locked hello and roster completion"] };
  if (snapshot.revokedHashes.includes(attempt.secretHash)) return unconfirmed("credential was admitted and is now revoked; never-admitted completion is forbidden");
  if (snapshot.generation < attempt.baseline.generation || attempt.baseline.absentFromBoth !== true) return unconfirmed("starting baseline or generation unconfirmed; fresh classification required");
  return neverAdmittedDecision(attempt, current, original, read, snapshot.generation, completing);
}

async function neverAdmittedDecision(attempt: AdmissionAttempt, current: string, original: string, read: typeof readProtectedText, generation: number, completing: boolean): Promise<RepairDecision> {
  const credential = await read(attempt.credentialPath);
  const preserved = !attempt.createdCredential && credential !== undefined && protectedCredentialMatches(credential, attempt);
  if (!attempt.createdCredential && !preserved) return unconfirmed("pre-existing credential missing or changed");
  if (current === original && (attempt.createdCredential ? credential === undefined : preserved)) return { kind: "completion", resolution: "repaired", generation };
  if (completing) return unconfirmed(current !== original ? "config bytes do not equal the protected original" : "credential absence is not confirmed");
  const guidance = ["candidate never admitted within the stated intact-history limit; no repair while the service is loaded", `manually restore ${attempt.configPath} from ${attempt.repairPath}`];
  if (attempt.createdCredential && credential !== undefined && protectedCredentialMatches(credential, attempt)) guidance.push(`remove only the attempt-created credential ${attempt.credentialPath}`);
  else if (attempt.createdCredential && credential !== undefined) return unconfirmed("attempt-created credential ownership changed");
  else if (!attempt.createdCredential) guidance.push("preserve the pre-existing credential; never remove it");
  guidance.push("rerun the same command while unloaded, before bootstrap; completion rechecks the original baseline, path, generation and both hash lists", ADMISSION_HISTORY_LIMITS);
  return { kind: "classification", verdict: "never-admitted", guidance };
}

function unconfirmed(cause: string, refusal?: AdmissionRefusalReason): RepairDecision { return { kind: "unconfirmed", cause: `repair-unconfirmed: ${cause}; do not restore config or remove credentials`, refusal }; }
function pathsAgree(original: string, candidate: string, current: string, attempt: AdmissionAttempt, service: OwnedSidecar): boolean {
  return ([[original, attempt.repairPath], [candidate, attempt.candidatePath], [current, attempt.configPath]] as const).every(([text, path]) =>
    resolveFleetStatePath(parseExistingConfig(text, path).sidecar.fleet?.statePath, service.environment) === attempt.baseline.path);
}
function protectedCredentialMatches(text: string, attempt: AdmissionAttempt): boolean {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || !("nodeId" in value) || !("secret" in value)) return false;
    return value.nodeId === attempt.nodeId && typeof value.secret === "string" && digest(value.secret) === attempt.secretHash;
  } catch { return false; }
}

export function matchingAdmission(snapshot: RegistrySnapshot, attempt: Pick<AdmissionAttempt, "nodeId" | "secretHash" | "role" | "crew">): boolean {
  return snapshot.admitted.some((entry) => entry.nodeId === attempt.nodeId && entry.secretHash === attempt.secretHash && sameFleetAssignment(entry, attempt));
}
