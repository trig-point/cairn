import { z } from "zod";
import { MODEL_BALANCER_IDS } from "../model-balancer-ids.ts";

export const GATEWAY_HEALTH_TTL_MS = 75_000;

const routeHealth = z.strictObject({
  reachable: z.boolean(),
  ageMs: z.number().int().min(0).max(GATEWAY_HEALTH_TTL_MS),
});

const gatewayHealth = z.strictObject({
  binding: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  routes: z.array(z.enum(MODEL_BALANCER_IDS)).max(MODEL_BALANCER_IDS.length).optional(),
  claude: routeHealth.optional(),
  codex: routeHealth.optional(),
  gemini: routeHealth.optional(),
});

export type GatewayHealth = z.infer<typeof gatewayHealth>;

export function parseGatewayHealth(value: unknown): GatewayHealth | undefined {
  const result = gatewayHealth.safeParse(value);
  return result.success ? result.data : undefined;
}
