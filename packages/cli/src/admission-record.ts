import { isWindowsDrivePath, type ServiceDefinition, type ServiceTarget } from "@cairn/host-service";
import { fleetCrewIdSchema, fleetNodeRoleSchema, fleetRoleMatchesCrew, type FleetNodeRole } from "@cairn/contract/fleet";

export type AdmissionAttempt = {
  attemptId: string;
  nodeId: string;
  secretHash: string;
  role?: FleetNodeRole;
  crew?: string;
  credentialPath: string;
  createdCredential: boolean;
  configPath: string;
  repairPath: string;
  candidatePath: string;
  originalDigest: string;
  candidateDigest: string;
  qualifiedRelease?: { repositoryRoot: string; digest: string };
  service: { target: ServiceTarget; definitions: readonly ServiceDefinition[] };
  baseline: { path: string; generation: number; absentFromBoth: true };
  phase: "intent" | "credential" | "published" | "applied";
  executionId?: string;
  reloadProof?: { pid: number; releaseDigest: string; resultPath: string };
  blocking: boolean;
  refusal?: { kind: string; reason: string };
  resolution?: { kind: "admitted" | "repaired"; generation: number };
};

export function validAdmissionAttempts(value: unknown): value is AdmissionAttempt[] {
  return Array.isArray(value) && value.every(validAttempt) && value.filter((entry: AdmissionAttempt) => entry.blocking).length <= 1 && new Set(value.map((entry: AdmissionAttempt) => entry.attemptId)).size === value.length;
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validHash(value: unknown): boolean { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function validGeneration(value: unknown): boolean { return Number.isSafeInteger(value) && (value as number) >= 0; }
function absolutePath(value: unknown): boolean { return typeof value === "string" && (value.startsWith("/") || isWindowsDrivePath(value)); }
function validAttempt(value: unknown): boolean {
  if (!objectRecord(value) || typeof value.attemptId !== "string" || !/^[a-f0-9-]{36}$/u.test(value.attemptId)) return false;
  if (typeof value.nodeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value.nodeId)) return false;
  if (![value.secretHash, value.originalDigest, value.candidateDigest].every(validHash)) return false;
  const role = fleetNodeRoleSchema.default("member").safeParse(value.role);
  const crew = fleetCrewIdSchema.optional().safeParse(value.crew);
  if (!role.success || !crew.success || !fleetRoleMatchesCrew({ role: role.data, crew: crew.data })) return false;
  if (![value.credentialPath, value.configPath, value.repairPath, value.candidatePath].every(absolutePath)) return false;
  if (typeof value.createdCredential !== "boolean" || typeof value.blocking !== "boolean" || !["intent", "credential", "published", "applied"].includes(String(value.phase))) return false;
  if (value.executionId !== undefined && (typeof value.executionId !== "string" || !/^[a-f0-9-]{36}$/u.test(value.executionId))) return false;
  if (value.reloadProof !== undefined && (!objectRecord(value.reloadProof) || value.executionId === undefined || !Number.isSafeInteger(value.reloadProof.pid) || (value.reloadProof.pid as number) <= 0 || !validHash(value.reloadProof.releaseDigest) || !absolutePath(value.reloadProof.resultPath))) return false;
  if (value.qualifiedRelease !== undefined && (!objectRecord(value.qualifiedRelease) || !absolutePath(value.qualifiedRelease.repositoryRoot) || !validHash(value.qualifiedRelease.digest))) return false;
  return validProof(value) && validHistory(value);
}
function validProof(value: Record<string, unknown>): boolean {
  const service = value.service;
  const baseline = value.baseline;
  if (!objectRecord(service) || !objectRecord(service.target)) return false;
  const launchd = service.target.kind === "launchd" && typeof service.target.label === "string";
  const task = service.target.kind === "windows-task" && typeof service.target.taskName === "string";
  if (!launchd && !task) return false;
  // A launchd job records its plist; a Windows task records its XML and its launcher script.
  if (!Array.isArray(service.definitions) || service.definitions.length !== (launchd ? 1 : 2) || !service.definitions.every((definition: unknown) => objectRecord(definition) && typeof definition.path === "string" && typeof definition.text === "string" && definition.text.length > 0)) return false;
  return objectRecord(baseline) && typeof baseline.path === "string" && absolutePath(baseline.path) && validGeneration(baseline.generation) && baseline.absentFromBoth === true;
}
function validHistory(value: Record<string, unknown>): boolean {
  if (value.refusal !== undefined && (!objectRecord(value.refusal) || typeof value.refusal.kind !== "string" || typeof value.refusal.reason !== "string")) return false;
  if (value.blocking && value.refusal === undefined) return false;
  if (value.resolution !== undefined && (!objectRecord(value.resolution) || !["admitted", "repaired"].includes(String(value.resolution.kind)) || !validGeneration(value.resolution.generation) || value.blocking)) return false;
  return true;
}
