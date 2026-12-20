import { registryRowUniqueness } from "@cairn/contract/fleet-revocation";
import { fleetCrewIdSchema, fleetNodeRoleSchema, fleetRoleMatchesCrew, type FleetNodeRole, type MachineCredential } from "@cairn/contract/fleet";
import { machineSecretHash, type RegistrySnapshot } from "./registry.ts";

export type MachineRegistryCredentialRow = Readonly<{
  nodeId: string;
  credential: MachineCredential;
  role?: FleetNodeRole | undefined;
  crew?: string | undefined;
}>;

export type ValidatedMachineRegistryRow = Readonly<{
  nodeId: string;
  secretHash: string;
  /** Absent for a member, so a registry with no roles validates to the rows it always did. */
  role?: Exclude<FleetNodeRole, "member">;
  crew?: string;
}>;

export type MachineRegistryValidationOptions = Readonly<{
  /** Off until director and orchestrator nodes can be admitted (CAI-4953). */
  allowManagementRoles?: boolean;
}>;

function roleRefusal(row: MachineRegistryCredentialRow, allowManagementRoles: boolean): string | undefined {
  const role = fleetNodeRoleSchema.safeParse(row.role ?? "member");
  if (!role.success) return `fleet row ${row.nodeId} has an unknown role`;
  if (!fleetCrewIdSchema.optional().safeParse(row.crew).success || !fleetRoleMatchesCrew({ role: role.data, crew: row.crew })) {
    return `fleet row ${row.nodeId} has a crew that does not match its role`;
  }
  return role.data === "member" || allowManagementRoles ? undefined : `fleet row ${row.nodeId} has role ${role.data}, which is turned off`;
}

export function validateMachineRegistry(
  rows: readonly MachineRegistryCredentialRow[],
  previous: RegistrySnapshot,
  { allowManagementRoles = false }: MachineRegistryValidationOptions = {},
): string | readonly ValidatedMachineRegistryRow[] {
  const revoked = new Set(previous.revokedHashes);
  const admittedNodeIdByHash = new Map(
    previous.admitted.map((credential) => [credential.secretHash, credential.nodeId]),
  );
  const checkRow = registryRowUniqueness();
  const validated: ValidatedMachineRegistryRow[] = [];
  for (const row of rows) {
    const refusal = roleRefusal(row, allowManagementRoles);
    if (refusal !== undefined) return refusal;
    const secretHash = machineSecretHash(row.credential.secret);
    const duplicate = checkRow({ nodeId: row.nodeId, secretHash });
    if (duplicate === "node-id") {
      return `fleet row ${row.nodeId} appears twice in the registry`;
    }
    if (row.credential.nodeId !== row.nodeId) {
      return `fleet row ${row.nodeId} names a credential file for ${row.credential.nodeId}`;
    }
    if (duplicate === "admitted-hash") {
      return `fleet row ${row.nodeId} presents a secret another row already uses`;
    }
    if (revoked.has(secretHash)) {
      return `fleet row ${row.nodeId} presents a secret this sidecar has revoked`;
    }
    const admittedElsewhere = admittedNodeIdByHash.get(secretHash);
    if (admittedElsewhere !== undefined && admittedElsewhere !== row.nodeId) {
      return `fleet row ${row.nodeId} presents the secret machine ${admittedElsewhere} is admitted under`;
    }
    validated.push({ nodeId: row.nodeId, secretHash, ...(row.role === undefined || row.role === "member" ? {} : { role: row.role }),
      ...(row.crew === undefined ? {} : { crew: row.crew }) });
  }
  return validated;
}
