import { z as zod } from "zod";

export const fleetNodeRoleSchema = zod.enum(["member", "director", "orchestrator"]);
export const fleetCrewIdSchema = zod.string().trim().min(1);
export type FleetNodeRole = zod.infer<typeof fleetNodeRoleSchema>;

export function fleetRoleMatchesCrew({ role, crew }: { role: FleetNodeRole; crew?: string | undefined }): boolean {
  return (role === "member") === (crew === undefined);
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
