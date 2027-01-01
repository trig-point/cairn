import { z } from "zod";
import { isGatewayKeyFingerprint } from "./fleet/gateway-keys.ts";
import { PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_REFUSED, PERSON_CHECK_UNCHANGED } from "./person-check.ts";

export const PROVIDER_KEYS_PATH = "/settings/provider-keys";

/** The host's wait for the gateway, inside the connector's 60 s budget cap. */
export const PROVIDER_KEYS_DEADLINE_MILLISECONDS = 55_000;

/** A provider's API key as the balancer stores it: printable ASCII with no space. */
export const providerKey = z.string().regex(/^[!-~]{16,1024}$/u);

/** With the group a key is Anthropic's, without it another provider's, and no match is neither. */
const providerPrefix = /^sk(?<anthropic>-ant)?-/u;

/** A key for another provider is refused before it is stored. */
export function otherProvidersKey(balancer: "gemini" | "claude" | "codex", key: string): "not-google-key" | "not-anthropic-key" | "not-openai-key" | undefined {
  const match = providerPrefix.exec(key);
  if (balancer === "codex") return match === null || match.groups?.anthropic !== undefined ? "not-openai-key" : undefined;
  if (balancer === "claude") return match?.groups?.anthropic === undefined ? "not-anthropic-key" : undefined;
  return match === null ? undefined : "not-google-key";
}

const fingerprint = z.string().refine(isGatewayKeyFingerprint);
const reason = z.enum([
  "moving", "not-configured", "unreachable", "unsupported", "debug-on", "read-failed", "container-stopped", "already-added", "busy",
  "conflict", "write-refused", PERSON_CHECK_REFUSED, "name-taken", "name-hidden", "not-google-key", "not-anthropic-key", "not-openai-key", "google-account",
]);

/** A paid key's TeamClaude row, or its model prefix in the Gemini balancer: this and the operator's name. No account row passes as one. */
export const PAID_KEY_PREFIX = "paid-";
export const GROK_ACCOUNT_NAME = "grok";
export const GROK_ACCOUNT_PREFIX = PAID_KEY_PREFIX + GROK_ACCOUNT_NAME;
export const paidKeyName = z.string().regex(/^[a-z0-9-]{1,32}$/u);
export const PAID_MODEL_PREFIX = /^paid-[a-z0-9-]{1,32}\//u;
/** The model a person chose: what every reader of a Codex launch or session saves and shows. */
export const unpaidModel = (model: string): string => model.replace(PAID_MODEL_PREFIX, "");
/** The model name that reaches a paid key and no other. */
export const paidModel = (name: string, model: string): string => `${PAID_KEY_PREFIX}${name}/${unpaidModel(model)}`;

export const providerKeysRequestSchema = z.union([
  z.strictObject({ balancer: z.enum(["gemini", "claude"]), op: z.literal("list") }),
  z.strictObject({ balancer: z.literal("gemini"), op: z.literal("add"), key: providerKey }),
  z.strictObject({ balancer: z.literal("claude"), op: z.literal("add"), name: paidKeyName, key: providerKey }),
  // Codex's paid key is kept in the Gemini balancer, which lists and removes it here by name.
  z.strictObject({ balancer: z.literal("codex"), op: z.literal("list") }),
  z.strictObject({ balancer: z.literal("codex"), op: z.literal("add"), name: paidKeyName, key: providerKey }),
  z.strictObject({ balancer: z.literal("codex"), op: z.literal("remove"), name: paidKeyName }),
]);
export const providerKeysResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), fingerprints: z.array(fingerprint).max(200) }),
  z.strictObject({ status: z.literal("unavailable"), reason }),
  // Only a list read after the write says a key was added.
  z.strictObject({ status: z.literal("added"), fingerprint }),
  z.strictObject({ status: z.literal("unconfirmed") }),
  z.strictObject({ status: z.literal("paid"), names: z.array(paidKeyName).max(200) }),
  // Only a list read after the write says a paid key is gone.
  z.strictObject({ status: z.literal("removed") }),
]);

export type ProviderKeysRequest = z.infer<typeof providerKeysRequestSchema>;
export type ProviderKeysResult = z.infer<typeof providerKeysResultSchema>;
export type ProviderKeysUnavailable = z.infer<typeof reason>;

export const PROVIDER_KEYS_REASON_TEXT: Readonly<Record<ProviderKeysUnavailable, string>> = {
  moving: "Gateways are moving",
  "not-configured": "Not configured",
  unreachable: "Gateway machine unreachable",
  unsupported: "Add it on the gateway machine: cairn model-gateway login gemini",
  "debug-on": "Turn off NODE_DEBUG to add keys",
  "read-failed": "Read failed",
  "container-stopped": "Gateway is stopped",
  "already-added": "Already added",
  busy: "Busy",
  conflict: "Not added, try again",
  "write-refused": "Not added",
  [PERSON_CHECK_REFUSED]: PERSON_CHECK_UNCHANGED,
  "name-taken": "Name already used",
  "name-hidden": "Choose another name",
  "not-google-key": "This is not a Google key",
  "not-anthropic-key": "This is not an Anthropic key",
  "google-account": "Remove the Google account first",
  "not-openai-key": "This is not an OpenAI key",
};

/** Sends no Authorization header: the route requires a person's browser sign-in. */
export async function requestProviderKeys(request: ProviderKeysRequest, signal?: AbortSignal, personProof?: string): Promise<ProviderKeysResult & { message?: string }> {
  const headers = { "content-type": "application/json", ...(personProof === undefined ? {} : { [PERSON_CHECK_PROOF_HEADER]: personProof }) };
  const response = await fetch(PROVIDER_KEYS_PATH, {
    method: "POST", headers, body: JSON.stringify(request),
    cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  // A request the host turned away never reached the gateway.
  if (request.op === "add" && (response.status === 400 || response.status === 403)) {
    const reply: unknown = await response.json().catch((error: unknown) => ({ error }));
    const refused = reply !== null && typeof reply === "object" && "reason" in reply && reply.reason === PERSON_CHECK_REFUSED;
    if (!refused) return { status: "unavailable", reason: "write-refused" };
    const message = "message" in reply && typeof reply.message === "string" ? reply.message : undefined;
    return { status: "unavailable", reason: PERSON_CHECK_REFUSED, ...(message === undefined ? {} : { message }) };
  }
  if (!response.ok) throw new Error(`Provider keys request failed (${response.status})`);
  return providerKeysResultSchema.parse(await response.json());
}
