import { createHash } from "node:crypto";
import { formatJoinComparisonValue, machineNameSchema } from "./fleet/join.ts";
import { fleetCrewIdSchema, fleetNodeRoleSchema, fleetRoleMatchesCrew, type FleetNodeRole } from "./fleet/registry-role.ts";

export function joinComparisonValue(secret: string): string {
  return formatJoinComparisonValue(machineSecretHash(secret));
}

/**
 * One admitted credential as the registry holds it. The generation is what fences a leg: a leg
 * admitted under an earlier generation of the same node id is a leg of a credential since rotated.
 */
export type AdmittedCredential = Readonly<{
  nodeId: string;
  machineName?: string;
  machineNameIsDefault?: true;
  operatorMachineName?: string;
  secretHash: string;
  credentialGeneration: number;
  role?: FleetNodeRole;
  crew?: string;
}>;

/**
 * The whole revocation document, hashes only. The sidecar is its one writer; the CLI and the model
 * relay read it as followers.
 */
export type RegistrySnapshot = Readonly<{
  generation: number;
  admitted: readonly AdmittedCredential[];
  revokedHashes: readonly string[];
}>;

/** A secret is held as its digest, so neither the store nor a diagnostic can carry the secret. */
export function machineSecretHash(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function registryRowUniqueness() {
  const nodeIds = new Set<string>();
  const hashes = new Set<string>();
  return ({ nodeId, secretHash }: Pick<AdmittedCredential, "nodeId" | "secretHash">): "node-id" | "admitted-hash" | undefined => {
    if (nodeIds.has(nodeId)) return "node-id";
    if (hashes.has(secretHash)) return "admitted-hash";
    nodeIds.add(nodeId);
    hashes.add(secretHash);
    return undefined;
  };
}

/** The newest version this build reads; this build's sidecar writes it only to a store that is already v2. */
export const REVOCATION_STATE_VERSION = 2;

export function supportsRevocationStateVersion(version: unknown): version is 1 | 2 {
  return version === 1 || version === 2;
}

export class RevocationStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RevocationStateError";
  }
}

export class RevocationStateUnsupportedVersionError extends RevocationStateError {
  public constructor(version: number) {
    super(`this process does not support fleet state version ${version}`);
    this.name = "RevocationStateUnsupportedVersionError";
  }
}

/**
 * Strict on every field, and on the agreement between them. A document that is truncated, ill-typed,
 * from another version, or internally incoherent throws, and the caller's refusal is what keeps a
 * damaged file from reading as nothing revoked.
 * No excerpt of the file reaches the message: it holds hashes, and a parser that quotes its input
 * would put them in a log line.
 */
export function parseRevocationDocument(
  documentText: string,
  acceptsVersion: (version: number) => boolean = supportsRevocationStateVersion,
): RegistrySnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(documentText) as unknown;
  } catch {
    throw new RevocationStateError("the fleet state document is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RevocationStateError("the fleet state document is not an object");
  }
  const document = parsed as Record<string, unknown>;
  if (!supportsRevocationStateVersion(document.version)) {
    throw new RevocationStateError(
      `the fleet state document declares version ${describeValueType(document.version)}, and this build reads versions up to ${REVOCATION_STATE_VERSION}`,
    );
  }
  if (!acceptsVersion(document.version)) {
    throw new RevocationStateUnsupportedVersionError(document.version);
  }
  if (document.version === 2 && Object.keys(document).some((key) => !revocationDocumentKeys.has(key))) {
    throw new RevocationStateError("the fleet state document has an unrecognized key");
  }
  const generation = document.generation;
  // Strictly below MAX_SAFE_INTEGER, because the next reload adds one and an inexact increment would
  // hand two different documents the same generation.
  if (!isNonNegativeInteger(generation) || generation >= Number.MAX_SAFE_INTEGER) {
    throw new RevocationStateError("the fleet state document has no usable generation");
  }
  const admitted = parseAdmitted(document.admitted, document.version);
  if (document.version === 2) assertUniqueAdmittedRows(admitted);
  const revokedHashes = parseHashes(document.revokedHashes, "revokedHashes");
  for (const credential of admitted) {
    if (credential.credentialGeneration > generation) {
      throw new RevocationStateError(
        "the fleet state document admits a credential from a later generation than the document itself",
      );
    }
  }
  const admittedHashes = new Set(admitted.map((credential) => credential.secretHash));
  for (const revokedHash of revokedHashes) {
    if (admittedHashes.has(revokedHash)) {
      throw new RevocationStateError(
        "the fleet state document holds one secret as both admitted and revoked",
      );
    }
  }
  return { generation, admitted, revokedHashes };
}

function assertUniqueAdmittedRows(admitted: readonly AdmittedCredential[]): void {
  const checkRow = registryRowUniqueness();
  for (const row of admitted) {
    const duplicate = checkRow(row);
    if (duplicate === "node-id") throw new RevocationStateError("the fleet state document has a duplicate node id");
    if (duplicate === "admitted-hash") throw new RevocationStateError("the fleet state document has a duplicate admitted hash");
  }
}

const revocationDocumentKeys = new Set(["version", "generation", "admitted", "revokedHashes"]);
const admittedCredentialKeys = new Set(["nodeId", "secretHash", "credentialGeneration", "role", "crew", "machineName", "machineNameIsDefault", "operatorMachineName"]);

function parseAdmitted(value: unknown, version: 1 | 2): readonly AdmittedCredential[] {
  if (!Array.isArray(value)) {
    throw new RevocationStateError("the fleet state document has no admitted list");
  }
  return value.map((entry: unknown): AdmittedCredential => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new RevocationStateError("the fleet state document has an admitted entry that is not an object");
    }
    const credential = entry as Record<string, unknown>;
    const nodeId = credential.nodeId;
    const secretHash = credential.secretHash;
    const credentialGeneration = credential.credentialGeneration;
    if (typeof nodeId !== "string" || nodeId.length === 0) {
      throw new RevocationStateError("the fleet state document has an admitted entry with no node id");
    }
    if (!isHash(secretHash)) {
      throw new RevocationStateError("the fleet state document has an admitted entry with no usable secret hash");
    }
    if (!isNonNegativeInteger(credentialGeneration)) {
      throw new RevocationStateError("the fleet state document has an admitted entry with no usable generation");
    }
    const name = machineNameSchema.safeParse(credential.machineName);
    const operatorName = credential.operatorMachineName === "" ? "" : machineNameSchema.safeParse(credential.operatorMachineName).data;
    return {
      nodeId, secretHash, credentialGeneration,
      ...(name.success ? { machineName: name.data,
        ...(credential.machineNameIsDefault === true ? { machineNameIsDefault: true as const } : {}) } : {}),
      ...(operatorName === undefined ? {} : { operatorMachineName: operatorName }),
      ...(version === 2 ? parseRoleAndCrew(credential) : {}),
    };
  });
}

function parseRoleAndCrew(credential: Record<string, unknown>): Pick<AdmittedCredential, "role" | "crew"> {
  const role = fleetNodeRoleSchema.safeParse(credential.role);
  const crew = fleetCrewIdSchema.optional().safeParse(credential.crew);
  if (!role.success || !crew.success || !fleetRoleMatchesCrew({ role: role.data, crew: crew.data })
      || Object.keys(credential).some((key) => !admittedCredentialKeys.has(key))) {
    throw new RevocationStateError("the fleet state document has an admitted entry with invalid role, crew or keys");
  }
  return { role: role.data, ...(crew.data === undefined ? {} : { crew: crew.data }) };
}

function parseHashes(value: unknown, fieldName: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new RevocationStateError(`the fleet state document has no ${fieldName} list`);
  }
  return value.map((entry: unknown): string => {
    if (!isHash(entry)) {
      throw new RevocationStateError(`the fleet state document has a ${fieldName} entry that is not a hash`);
    }
    return entry;
  });
}

/** A sha256 digest as the registry writes it, so a truncated hex string is caught here. */
function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** The type, never the value: a field of the state document must not reach a diagnostic. */
function describeValueType(value: unknown): string {
  return value === null ? "null" : typeof value;
}
