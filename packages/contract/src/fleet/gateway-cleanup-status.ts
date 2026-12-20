import { z } from "zod";
import { isGatewayKeyNodeId, type GatewayKeysReconcileActionResult } from "./gateway-keys.ts";
import { parseGatewayReconcileResult } from "./uplink-wire.ts";

const nodeId = z.string().refine(isGatewayKeyNodeId);
const instanceSchema = z.object({ pid: z.number().int().positive(), incarnation: z.string().min(1) }).strict();
const statusSchema = instanceSchema.extend({ version: z.literal(1), gatewayNodeId: nodeId,
  generation: z.number().int().positive(), admitted: z.array(nodeId), result: z.unknown(),
}).strict();
export type GatewayCleanupPass = Readonly<{ generation: number; admitted: readonly string[]; result: GatewayKeysReconcileActionResult }>;
export type GatewayCleanupStatus = GatewayCleanupPass & Readonly<{ version: 1; pid: number; incarnation: string; gatewayNodeId: string }>;

export function gatewayCleanupPaths(statePath: string): { instance: string; status: string } {
  return { instance: `${statePath}.gateway-instance.json`, status: `${statePath}.gateway-keys.json` };
}
export function parseGatewayInstance(text: string): { pid: number; incarnation: string } {
  return instanceSchema.parse(JSON.parse(text));
}
export function parseGatewayCleanupStatus(text: string): GatewayCleanupStatus {
  const status = statusSchema.parse(JSON.parse(text));
  if (new Set(status.admitted).size !== status.admitted.length) throw new Error("Duplicate admitted machine");
  return { ...status, result: parseGatewayReconcileResult(status.result) };
}
