import { z } from "zod";
import { gatewayMoveOpen } from "./fleet/gateway-keys.ts";

export const PROVIDER_ENDPOINTS_PATH = "/settings/provider-endpoints";

/** The host's wait for the gateway, inside the connector's 60 s budget cap: a change is several Docker calls, and can be tried twice. */
export const PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS = 55_000;

/** What an endpoint may be called, its model prefix. */
export const PROVIDER_ENDPOINT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;

const MAX_PROVIDER_ENDPOINTS = 50;
const MAX_ENDPOINT_MODELS = 100;

/** Loose on purpose: a hand-made entry can have any name, and must still be listed and acted on. */
const name = z.string().max(200);
/** Changes whenever the stored entry does, its key included, and carries nothing of it. */
const revision = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const endpoint = z.strictObject({
  name, baseUrl: z.string().max(2048), models: z.array(z.string().max(200)).max(MAX_ENDPOINT_MODELS), enabled: z.boolean(), revision,
});
const reason = z.enum([
  "moving", "gateway-update-open", "not-configured", "unreachable", "unsupported", "read-failed", "container-stopped", "too-large", "busy", "conflict",
  "name-invalid", "name-reserved", "name-taken", "name-is-model", "write-refused", "not-saved",
]);

const balancer = z.literal("endpoints");
export const providerEndpointsRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ balancer, op: z.literal("list") }),
  z.strictObject({ balancer, op: z.literal("rename"), name, revision, newName: z.string().min(1).max(200) }),
  z.strictObject({ balancer, op: z.literal("on"), name, revision }),
  z.strictObject({ balancer, op: z.literal("off"), name, revision }),
  z.strictObject({ balancer, op: z.literal("remove"), name, revision }),
]);
const renameRequest = providerEndpointsRequestSchema.options[1];
/** The arguments of the director's tool, which has no remove. */
export const providerEndpointChangeSchema = renameRequest.omit({ balancer: true })
  .extend({ op: z.enum(["rename", "on", "off"]), newName: renameRequest.shape.newName.optional() });
export type ProviderEndpointChange = z.infer<typeof providerEndpointChangeSchema>;
export const providerEndpointsResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), endpoints: z.array(endpoint).max(MAX_PROVIDER_ENDPOINTS) }),
  z.strictObject({ status: z.literal("unavailable"), reason }),
  z.strictObject({ status: z.literal("done") }),
  z.strictObject({ status: z.literal("changed") }),
  z.strictObject({ status: z.literal("unconfirmed") }),
]);

export type ProviderEndpointsRequest = z.infer<typeof providerEndpointsRequestSchema>;
export type ProviderEndpointsWrite = Exclude<ProviderEndpointsRequest, { op: "list" }>;
export type ProviderEndpointsResult = z.infer<typeof providerEndpointsResultSchema>;
export type ProviderEndpoint = z.infer<typeof endpoint>;
export type ProviderEndpointsUnavailable = z.infer<typeof reason>;

/** What Settings and the director's tool say for each reason. */
export const PROVIDER_ENDPOINTS_REASON_TEXT: Readonly<Record<ProviderEndpointsUnavailable, string>> = {
  moving: "Gateways are moving",
  "gateway-update-open": gatewayMoveOpen("gemini").message,
  "not-configured": "Not configured",
  unreachable: "Gateway machine unreachable",
  unsupported: "Gateway machine needs an update",
  "read-failed": "Read failed",
  "container-stopped": "Gateway is stopped",
  "too-large": "Too many to show",
  busy: "Busy",
  conflict: "Gateway busy, nothing changed",
  "name-invalid": "Use lowercase letters, digits, hyphens",
  "name-reserved": "Name is reserved",
  "name-taken": "Name is taken",
  "name-is-model": "Name matches a model",
  "write-refused": "Refused",
  "not-saved": "Not saved",
};

/** Sends no Authorization header: the route requires a person's browser sign-in. */
export async function requestProviderEndpoints(request: ProviderEndpointsRequest, signal?: AbortSignal): Promise<ProviderEndpointsResult> {
  const response = await fetch(PROVIDER_ENDPOINTS_PATH, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`Provider endpoints request failed (${response.status})`);
  return providerEndpointsResultSchema.parse(await response.json());
}
