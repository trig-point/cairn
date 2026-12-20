import { z as zod } from "zod";

export const FLEET_NODE_ROLES = ["member", "director", "orchestrator"] as const;
export const fleetNodeRoleSchema = zod.enum(FLEET_NODE_ROLES);
export const fleetCrewIdSchema = zod.string().trim().min(1);
export type FleetNodeRole = zod.infer<typeof fleetNodeRoleSchema>;

export function fleetRoleMatchesCrew({ role, crew }: { role: FleetNodeRole; crew?: string | undefined }): boolean {
  return (role === "member") === (crew === undefined);
}

export function memberAdmissionRefusal({ role = "member", crew }: { role?: FleetNodeRole | undefined; crew?: string | undefined }) {
  if (role !== "member") return "Only members can join";
  if (!fleetRoleMatchesCrew({ role, crew })) return "Members cannot have a crew";
  return undefined;
}

export function sameFleetAssignment(
  left: { role?: FleetNodeRole | undefined; crew?: string | undefined },
  right: { role?: FleetNodeRole | undefined; crew?: string | undefined },
): boolean {
  return (left.role ?? "member") === (right.role ?? "member") && left.crew === right.crew;
}

/**
 * The plane's own node is `host` whatever its registry row says. `host` is not a node role, so it
 * grants no director or orchestrator standing. Another node takes its row's role, or `member` when
 * the row names none; a node with no row has no role.
 */
export function effectiveFleetRole(
  planeNodeId: string,
  nodeId: string,
  rows: readonly Readonly<{ nodeId: string; role?: FleetNodeRole | undefined }>[],
): FleetNodeRole | "host" | undefined {
  if (nodeId === planeNodeId) return "host";
  const row = rows.find((candidate) => candidate.nodeId === nodeId);
  return row === undefined ? undefined : row.role ?? "member";
}
