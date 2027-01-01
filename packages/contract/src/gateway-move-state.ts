import { isAbsolute } from "node:path";
import { z } from "zod";
import { gatewayDockerEndpointSchema, MODEL_BALANCER_IDS } from "./config.ts";
import { recordNumberSchema } from "./fleet/role-number.ts";

const name = z.string().min(1);
const checksum = z.string().regex(/^[0-9a-f]{64}$/u);
const dockerId = checksum;

const gatewayMoveIdentitySchema = z.strictObject({ number: recordNumberSchema, recordAt: z.iso.datetime() });
const stateIdentity = gatewayMoveIdentitySchema.extend({ role: z.literal("gateways"), dockerHost: gatewayDockerEndpointSchema.nullable() });
export type GatewayMoveStateIdentity = Readonly<z.infer<typeof stateIdentity>>;

const heldGateway = z.strictObject({
  id: dockerId, name, restart: name, volume: name, created: z.boolean(),
  wasDown: z.strictObject({ exitCode: z.int(), startedAt: name }).optional(),
  server: z.strictObject({ kind: z.enum(MODEL_BALANCER_IDS), port: z.int().min(1).max(65535) }).optional(),
  stopping: name.optional(), startedAt: name.optional(),
});
const unpackedGateway = z.strictObject({
  complete: z.literal(true).optional(),
  probe: z.strictObject({ name, sourceId: dockerId }).optional(),
  volumes: z.array(z.strictObject({ name, containerId: dockerId, helper: name.optional() })).readonly(),
  files: z.array(z.strictObject({
    path: z.string().refine(isAbsolute), sha256: checksum, previous: z.string().optional(), previousMoveSha256: checksum.optional(),
  })).readonly(),
});
const stagedContainer = z.strictObject({ name, sourceId: dockerId, createdId: dockerId.optional() });
export const gatewayMoveStateSchema = stateIdentity.extend({
  version: z.literal(1),
  held: z.array(heldGateway).readonly().optional(),
  packHelper: z.strictObject({ name, sourceId: dockerId }).optional(),
  unpacked: unpackedGateway.optional(),
  containers: z.array(stagedContainer).readonly().optional(),
});

export type GatewayMoveState = Readonly<z.infer<typeof gatewayMoveStateSchema>>;

const roleMoveSchema = gatewayMoveIdentitySchema.extend({ from: z.string().min(1), to: z.string().min(1) });
export type GatewayRoleMove = Readonly<z.infer<typeof roleMoveSchema>>;

export const gatewayRolePlanSchema = z.strictObject({
  move: roleMoveSchema,
  savedPath: z.string().refine(isAbsolute),
  rollback: z.enum(["restart-pending", "restarted"]).optional(),
  files: z.array(z.strictObject({
    path: z.string().refine(isAbsolute), before: z.string().nullable(), after: z.string().nullable(), mode: z.int().min(0).max(0o777),
  })).readonly(),
});
