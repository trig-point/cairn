import { z } from "zod";
import { geminiListsShape, museUsageReadingSchema } from "./fleet/gemini-usage.ts";
import { MAX_PROVIDER_USAGE_ACCOUNTS } from "./fleet/provider-account-usage.ts";
import { GROK_ACCOUNT_NAME } from "./provider-keys.ts";

export const PROVIDER_ACCOUNTS_PATH = "/settings/provider-accounts";

/** Names one account to the connector that listed it, and carries nothing of the upstream id. */
const handle = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const account = z.strictObject({
  handle,
  accountState: z.enum(["active", "sign-in-required", "refused", "off", "unknown"]),
  displayLabel: z.string().max(160).nullable(),
  /** A Google account waiting out its quota; `until` is null when the balancer gives no time. */
  pause: z.strictObject({ until: z.iso.datetime().nullable() }).optional(),
  /** Present on an API key billed per use, which only a request that names it reaches while switched off. */
  paidKey: z.strictObject({ switchedOn: z.boolean() }).optional(),
});
const reason = z.enum([
  "moving", "not-configured", "not-in-gateway", "no-login", "wrong-machine", "port-mismatch", "login-file-unusable", "authentication-failed",
  "read-failed", "container-stopped", "too-large", "invalid-inventory", "unreachable", "unsupported", "not-codex-lb", "not-teamclaude",
  "name-hidden", "unknown-account", "busy", "write-refused",
  "sign-in-not-needed", "unsafe-link", "key-present", "last-account", "paste-refused", "sign-in-expired", "sign-in-denied", "wrong-account", "duplicate-account", "sign-in-failed",
]);

/** The one link and code shape a page shows: codex-lb's device link, as probed on the pinned version. */
export const DEVICE_SIGN_IN_URL = "https://auth.openai.com/codex/device";
export const deviceSignInCode = z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/u);
/** Names one sign-in to the connector that started it; codex-lb's own flow id stays there. */
const attemptId = z.string().regex(/^[A-Za-z0-9_-]{22}$/u);

/** Anthropic's sign-in address with the fields TeamClaude puts in it, so a page links nowhere else and carries nothing else. */
export const claudeSignInUrl = z.string().max(2048).refine((text) => {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  const fields = ["code", "client_id", "response_type", "redirect_uri", "scope", "code_challenge", "code_challenge_method", "state"];
  const names = [...url.searchParams.keys()];
  return url.origin + url.pathname === "https://claude.ai/oauth/authorize" && url.username === "" && url.password === "" && url.hash === ""
    && new Set(names).size === names.length && names.every((name) => fields.includes(name))
    && url.searchParams.get("redirect_uri") === "https://console.anthropic.com/oauth/code/callback"
    && [...url.searchParams].every(([name, value]) => name === "redirect_uri" || /^[A-Za-z0-9_:. -]*$/u.test(value));
});
/** Google's sign-in address as the balancer builds it. Its scopes are addresses, so they hold "/". */
export const googleSignInUrl = z.string().max(2048).refine((text) => {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  const fields = ["access_type", "client_id", "code_challenge", "code_challenge_method", "prompt", "redirect_uri", "response_type", "scope", "state"];
  const names = [...url.searchParams.keys()];
  return url.origin + url.pathname === "https://accounts.google.com/o/oauth2/v2/auth" && url.username === "" && url.password === "" && url.hash === ""
    && new Set(names).size === names.length && names.every((name) => fields.includes(name))
    && url.searchParams.get("redirect_uri") === GOOGLE_REDIRECT_URL
    && [...url.searchParams].every(([name, value]) => name === "redirect_uri"
      || (name === "scope" ? /^[A-Za-z0-9_:./ -]*$/u : /^[A-Za-z0-9_.-]*$/u).test(value));
});
/** Where Google sends the browser after the sign-in. Nothing listens there: the operator pastes the address. */
export const GOOGLE_REDIRECT_URL = "http://localhost:51121/oauth-callback";

/** What the operator pastes: printable ASCII with no space, a whole address at most. */
export const claudeSignInCode = z.string().max(2048).regex(/^[\x21-\x7e]+$/u);

const balancer = z.literal("codex");
// A Google account has no name of the operator's to change.
const renamed = z.enum(["claude", "codex"]);
const either = z.enum(["claude", "codex", "gemini"]);
const existingAccountsRequest = z.discriminatedUnion("op", [
  z.strictObject({ balancer: either, op: z.literal("list") }),
  // Counts and states only. The host sends it for usage.get; the browser route refuses it.
  // `limits` permits one question to Google where the last is old enough.
  z.strictObject({ balancer: z.literal("gemini"), op: z.literal("usage"), limits: z.literal(true).optional(), resetAccountIds: z.literal(true).optional() }),
  z.strictObject({ balancer: z.literal("gemini"), op: z.literal("muse-usage"), limits: z.literal(true) }),
  z.strictObject({ balancer: renamed, op: z.literal("rename"), handle, label: z.string().min(1).max(160) }),
  z.strictObject({ balancer: either, op: z.literal("remove"), handle }),
  z.strictObject({ balancer: either, op: z.literal("add") }),
  z.strictObject({ balancer: either, op: z.literal("sign-in"), handle }),
  // TeamClaude's and the Gemini balancer's sign-ins are finished by the pasted code. Its own operation, so a lost reply never reads as a poll.
  z.strictObject({ balancer: z.enum(["claude", "gemini"]), op: z.literal("sign-in-code"), attemptId, code: claudeSignInCode }),
  z.strictObject({ balancer, op: z.literal("sign-in-status"), attemptId }),
]);
export const providerAccountsRequestSchema = z.union([
  existingAccountsRequest,
  z.strictObject({ balancer: z.literal("gemini"), op: z.literal("list"), account: z.literal(GROK_ACCOUNT_NAME) }),
  z.strictObject({ balancer: z.literal("gemini"), op: z.literal("remove"), handle, account: z.literal(GROK_ACCOUNT_NAME) }),
  z.strictObject({ balancer: z.literal("gemini"), op: z.literal("claim-grok") }),
]);
export const providerAccountsResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), observedAt: z.iso.datetime(), accounts: z.array(account).max(MAX_PROVIDER_USAGE_ACCOUNTS) }),
  z.strictObject({ status: z.literal("unavailable"), reason }),
  z.strictObject({ status: z.literal("grok"), handle, accountState: z.enum(["active", "grok-inactive", "grok-not-claimed",
    "grok-prefix-taken", "grok-guards-unconfirmed"]) }),
  z.strictObject({ status: z.literal("grok-unavailable"), reason: z.enum(["grok-inactive", "grok-identity-missing",
    "grok-prefix-taken", "grok-guards-unconfirmed"]) }),
  // A change is "done" only when a later read shows it. An added account is named by its handle.
  z.strictObject({ status: z.literal("done"), handle: handle.optional() }),
  z.strictObject({ status: z.literal("code"), attemptId, url: z.literal(DEVICE_SIGN_IN_URL), code: deviceSignInCode }),
  z.strictObject({ status: z.literal("pending") }),
  // A refused paste of another account keeps the sign-in waiting, on a new link.
  z.strictObject({ status: z.literal("link"), attemptId, url: z.union([claudeSignInUrl, googleSignInUrl]), wrongAccount: z.boolean() }),
  z.strictObject({ status: z.literal("unconfirmed") }),
  z.strictObject({ status: z.literal("usage"), ...geminiListsShape }),
  z.strictObject({ status: z.literal("muse-usage"), muse: museUsageReadingSchema }),
]);

/** A device code lives this long at most. */
export const DEVICE_SIGN_IN_LONGEST_SECONDS = 60 * 60;

/** Whether a sign-in's poll ended it. Only the flow's own end does: any other answer is asked again. */
export function providerSignInEnded(result: ProviderAccountsResult): boolean {
  if (result.status === "done" || result.status === "unconfirmed") return true;
  return result.status === "unavailable"
    && ["moving", "sign-in-expired", "sign-in-denied", "wrong-account", "duplicate-account", "sign-in-failed"].includes(result.reason);
}

export type ProviderAccountsWrite = Extract<ProviderAccountsRequest, { op: "rename" | "remove" }>;
export type ProviderAccountsSignIn = Extract<ProviderAccountsRequest, { op: "add" | "sign-in" | "sign-in-status" }>;
export type ClaudeAccountsSignIn = Extract<ProviderAccountsRequest, { op: "add" | "sign-in" | "sign-in-code" }>;
export type ProviderAccountsRequest = z.infer<typeof providerAccountsRequestSchema>;
export type ProviderAccountsResult = z.infer<typeof providerAccountsResultSchema>;
export type ProviderAccount = z.infer<typeof account>;
export type ProviderAccountsUnavailable = z.infer<typeof reason>;

/** Sends no Authorization header: the route requires a person's browser sign-in. */
export async function requestProviderAccounts(request: ProviderAccountsRequest, signal?: AbortSignal): Promise<ProviderAccountsResult> {
  const response = await fetch(PROVIDER_ACCOUNTS_PATH, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`Provider accounts request failed (${response.status})`);
  return providerAccountsResultSchema.parse(await response.json());
}
