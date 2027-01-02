import { isAbsolute, join } from "node:path";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { gatewayDockerEndpointSchema, MODEL_BALANCER_IDS, withSystemHome, type ConfigEnvironment } from "./config.ts";
import { customCodexImageIdSchema } from "./host-move-view.ts";
import { recordNumberSchema } from "./fleet/role-number.ts";
import { configuredNodeId } from "./host-record.ts";
import { GATEWAY_ROLE_SAVED_FILE } from "./host-state-list.ts";
import { resolveHostInstallPaths } from "./install-config.ts";

export const CLEANUP_GATEWAYS = "--cleanup-gateways";
export const DISCARD_GATEWAY_ROLE_PLAN = "--discard-gateway-role-plan";
export const GATEWAY_ROLE_CLEANUP_COMMAND = `cairn role-move end ${CLEANUP_GATEWAYS}`;
export const GATEWAY_ROLE_DISCARD_COMMAND = `cairn role-move end ${DISCARD_GATEWAY_ROLE_PLAN}`;

export function gatewayRoleSavedPath(environment: ConfigEnvironment): string {
  return join(resolveHostInstallPaths(withSystemHome(environment), "").cairnState, GATEWAY_ROLE_SAVED_FILE);
}

export async function pendingGatewayRolePlan(environment: ConfigEnvironment, machine?: string): Promise<string | undefined> {
  const local = async () => machine ?? await configuredNodeId(environment).catch((error: unknown) => {
    throw new Error(`Could not identify this machine for gateway role cleanup. Run ${GATEWAY_ROLE_CLEANUP_COMMAND} here.`, { cause: error });
  });
  try { await lstat(gatewayRoleSavedPath(environment)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not check the saved gateway role plan on ${await local()}; run ${GATEWAY_ROLE_CLEANUP_COMMAND} there.`, { cause: error });
  }
  return `${await local()} has a saved gateway role plan; run ${GATEWAY_ROLE_CLEANUP_COMMAND} there.`;
}

const name = z.string().min(1);
const checksum = z.string().regex(/^[0-9a-f]{64}$/u);
const dockerId = checksum;
const shortText = z.string().max(8192).refine(text => !text.includes("\0"));
const port = z.int().min(1).max(65535);
export const gatewayPackedManifestSchema = z.strictObject({
  volumes: z.array(z.strictObject({ name: name.max(128), kind: z.enum(MODEL_BALANCER_IDS) })).min(1).max(MODEL_BALANCER_IDS.length),
  files: z.array(z.strictObject({ name: z.enum(["keys", "codexLogins", "codexOperator", "codexGuest"]), sha256: checksum })).max(4),
  values: z.strictObject({ claudeCa: z.string().max(65536).optional(), codexGatewayImage: name.max(512).optional(),
    codexReader: z.boolean(), museCooldownUntil: z.number().optional() }),
  codex: z.strictObject({ version: name.max(256), revisions: z.array(name.max(256)).max(128) }).optional(),
  launch: z.array(z.strictObject({ id: dockerId, pin: name.max(512),
    ports: z.array(z.strictObject({ hostPort: port, containerPort: port })).max(48),
    environment: z.array(z.tuple([z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).max(256), shortText])).max(128),
    command: z.array(shortText).max(128).optional(), entrypoint: shortText.optional(), stopTimeout: z.int().nonnegative().optional(),
  })).min(1).max(MODEL_BALANCER_IDS.length).optional(),
});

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
  manifestSha256: checksum.optional(),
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
  triedImage: z.strictObject({ id: customCodexImageIdSchema, engine: name,
    owned: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/u)).readonly() }).optional(),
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
