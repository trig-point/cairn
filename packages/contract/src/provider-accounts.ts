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
  "read-failed", "too-large", "invalid-inventory", "unreachable", "unsupported", "not-codex-lb", "not-teamclaude",
  "name-hidden", "unknown-account", "busy", "write-refused",
  "sign-in-not-needed", "sign-in-expired", "sign-in-denied", "wrong-account", "duplicate-account", "sign-in-failed",
]);

/** The one link and code shape a page shows: codex-lb's device link, as probed on the pinned version. */
export const DEVICE_SIGN_IN_URL = "https://auth.openai.com/codex/device";
export const deviceSignInCode = z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/u);
/** Names one sign-in to the connector that started it; codex-lb's own flow id stays there. */
const attemptId = z.string().regex(/^[A-Za-z0-9_-]{22}$/u);

const balancer = z.literal("codex");
export const providerAccountsRequestSchema = z.discriminatedUnion("op", [
  // TeamClaude's accounts can only be listed so far.
  z.strictObject({ balancer: z.enum(["claude", "codex"]), op: z.literal("list") }),
  z.strictObject({ balancer, op: z.literal("rename"), handle, label: z.string().min(1).max(160) }),
  z.strictObject({ balancer, op: z.literal("remove"), handle }),
  z.strictObject({ balancer, op: z.literal("add") }),
  z.strictObject({ balancer, op: z.literal("sign-in"), handle }),
  z.strictObject({ balancer, op: z.literal("sign-in-status"), attemptId }),
]);
export const providerAccountsResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), observedAt: z.iso.datetime(), accounts: z.array(account).max(MAX_PROVIDER_USAGE_ACCOUNTS) }),
  z.strictObject({ status: z.literal("unavailable"), reason }),
  // A change is "done" only when a later read shows it. An added account is named by its handle.
  z.strictObject({ status: z.literal("done"), handle: handle.optional() }),
  z.strictObject({ status: z.literal("code"), attemptId, url: z.literal(DEVICE_SIGN_IN_URL), code: deviceSignInCode }),
  z.strictObject({ status: z.literal("pending") }),
  z.strictObject({ status: z.literal("unconfirmed") }),
]);

/** A device code lives this long at most. */
export const DEVICE_SIGN_IN_LONGEST_SECONDS = 60 * 60;

/** Whether a sign-in's poll ended it. Only the flow's own end does: any other answer is asked again. */
export function providerSignInEnded(result: ProviderAccountsResult): boolean {
  if (result.status === "done" || result.status === "unconfirmed") return true;
  return result.status === "unavailable"
    && ["sign-in-expired", "sign-in-denied", "wrong-account", "duplicate-account", "sign-in-failed"].includes(result.reason);
}

export type ProviderAccountsWrite = Extract<ProviderAccountsRequest, { op: "rename" | "remove" }>;
export type ProviderAccountsSignIn = Extract<ProviderAccountsRequest, { op: "add" | "sign-in" | "sign-in-status" }>;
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
