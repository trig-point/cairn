import { z } from "zod";
import { MAX_PROVIDER_USAGE_ACCOUNTS } from "./fleet/provider-account-usage.ts";

export const PROVIDER_ACCOUNTS_PATH = "/settings/provider-accounts";

const window = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("available"), percentUsed: z.number().min(0).max(100),
    resetAt: z.iso.datetime().nullable(), measuredAt: z.iso.datetime().nullable(),
  }),
  z.strictObject({ status: z.literal("unavailable") }),
]);
/** Names one account to the connector that listed it, and carries nothing of the upstream id. */
const handle = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const account = z.strictObject({
  handle,
  accountState: z.enum(["active", "sign-in-required", "refused", "off", "unknown"]),
  displayLabel: z.string().max(160).nullable(),
  fiveHour: window,
  weekly: window,
});
const reason = z.enum([
  "not-configured", "wrong-machine", "port-mismatch", "login-file-unusable", "authentication-failed",
  "read-failed", "too-large", "invalid-inventory", "unreachable", "unsupported", "not-codex-lb",
  "name-hidden", "unknown-account", "busy", "write-refused",
]);

const balancer = z.literal("codex");
export const providerAccountsRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ balancer, op: z.literal("list") }),
  z.strictObject({ balancer, op: z.literal("rename"), handle, label: z.string().min(1).max(160) }),
  z.strictObject({ balancer, op: z.literal("remove"), handle }),
]);
export const providerAccountsResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), observedAt: z.iso.datetime(), accounts: z.array(account).max(MAX_PROVIDER_USAGE_ACCOUNTS) }),
  z.strictObject({ status: z.literal("unavailable"), reason }),
  // A change is "done" only when a later read shows it.
  z.strictObject({ status: z.literal("done") }),
  z.strictObject({ status: z.literal("unconfirmed") }),
]);

export type ProviderAccountsWrite = Exclude<ProviderAccountsRequest, { op: "list" }>;
export type ProviderAccountsRequest = z.infer<typeof providerAccountsRequestSchema>;
export type ProviderAccountsResult = z.infer<typeof providerAccountsResultSchema>;
export type ProviderAccount = z.infer<typeof account>;
export type ProviderAccountsUnavailable = z.infer<typeof reason>;

/** Sends no Authorization header: the route takes only a Cloudflare Access operator. */
export async function requestProviderAccounts(request: ProviderAccountsRequest, signal?: AbortSignal): Promise<ProviderAccountsResult> {
  const response = await fetch(PROVIDER_ACCOUNTS_PATH, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`Provider accounts request failed (${response.status})`);
  return providerAccountsResultSchema.parse(await response.json());
}
