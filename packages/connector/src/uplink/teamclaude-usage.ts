import { randomBytes } from "node:crypto";
import { PAID_KEY_PREFIX } from "@cairn/contract";
import type { LocalProviderUsage } from "@cairn/contract/config";
import {
  MAX_PROVIDER_USAGE_ACCOUNTS, PROVIDER_USAGE_VERSION, TEAMCLAUDE_PLACEHOLDER_ACCOUNT,
  type ProviderAccountState, type ProviderUsageAccount, type ProviderUsageUpdate, type ProviderUsageWindow,
} from "@cairn/contract/fleet";
import { readPrivateClientKey } from "../model-gateway/client-key.ts";
import {
  openUsageFile, record, requestUsageJson, sortByDisplayLabel, usageDisplayLabel, withUsageDeadline,
} from "./usage-source.ts";

const MAX_STATUS_BYTES = 2 * 1024 * 1024;
const MAX_MEASUREMENT_SKEW_MS = 30_000;
const header = { provider: "claude", version: PROVIDER_USAGE_VERSION } as const;
const unavailableWindow = { status: "unavailable" } as const;
type Failure = Extract<ProviderUsageUpdate, { status: "unavailable" }>;

const SIGN_IN_CODES = new Set<unknown>(["refresh_rejected", "credential_rejected"]);
const REFUSAL_CODES = new Set<unknown>([
  "verification_required", "account_on_hold", "organization_on_hold", "organization_disabled",
  "restricted_regime_endpoint", "ip_not_in_allowed_range",
]);
const SERVING_STATUSES = new Set<unknown>(["active", "throttled", "exhausted"]);
const HOLD_FIELDS = ["credentialRejectedUntil", "entitlementDeniedUntil", "billingRejectedUntil"] as const;

function accountState(account: Record<string, unknown>): ProviderAccountState {
  if (account.disabled === true) return "off";
  if (account.status === "error") {
    const code = record(account.errorReason)?.code;
    if (SIGN_IN_CODES.has(code)) return "sign-in-required";
    return REFUSAL_CODES.has(code) ? "refused" : "unknown";
  }
  for (const field of HOLD_FIELDS) {
    const until = account[field];
    if (typeof until === "string") return "refused";
    if (until !== undefined && until !== null) return "unknown";
  }
  if (account.cordoned === true) return "off";
  if (account.cordoned !== false && account.cordoned !== undefined) return "unknown";
  return SERVING_STATUSES.has(account.status) ? "active" : "unknown";
}

function unavailable(reason: Failure["reason"]): Failure {
  return { ...header, status: "unavailable", reason };
}

function timestamp(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  return iso.length === 24 ? iso : undefined;
}

export function isPlaceholderAccount(account: Record<string, unknown>): boolean {
  return account.name === TEAMCLAUDE_PLACEHOLDER_ACCOUNT && account.type === "apikey" && account.disabled === true;
}

/** An API key billed per use: nothing that counts subscriptions reads its row, switched on or off. */
export function isPaidKeyAccount(account: Record<string, unknown>): boolean {
  return account.type === "apikey" && typeof account.name === "string" && account.name.startsWith(PAID_KEY_PREFIX)
    // A company account has an upstream of its own, whatever its name.
    && !account.upstream;
}

/** The row that keeps TeamClaude running with no account: it exits on a file with none. Its key is made up. */
export function placeholderAccountRow() {
  return { name: TEAMCLAUDE_PLACEHOLDER_ACCOUNT, type: "apikey", apiKey: `cairn-placeholder-${randomBytes(32).toString("hex")}`, disabled: true };
}

/** One row of TeamClaude's status, as the Usage page and the account list both show it. */
export function teamClaudeAccountRow(account: Record<string, unknown>, now: number) {
  const quota = account.disabled === true ? undefined : record(account.quota);
  return { accountState: accountState(account), fiveHour: window(quota, "unified5h", now), weekly: window(quota, "unified7d", now) };
}

function window(quota: Record<string, unknown> | undefined, field: "unified5h" | "unified7d", now: number): ProviderUsageWindow {
  const usage = quota?.[field];
  const resetAt = timestamp(quota?.[`${field}Reset`]);
  const measuredAt = timestamp(quota?.[`${field}SeenAt`]);
  if (typeof usage !== "number" || !Number.isFinite(usage) || usage < 0 || usage > 1
    || resetAt === undefined || measuredAt === undefined
    || (measuredAt !== null && Date.parse(measuredAt) > now + MAX_MEASUREMENT_SKEW_MS)) return unavailableWindow;
  return { status: "available", percentUsed: usage === 0 ? 0 : usage * 100, resetAt, measuredAt };
}

export function normalizeTeamClaudeUsage(body: unknown, now: number, key?: string): ProviderUsageUpdate {
  const upstream = record(body)?.accounts;
  const observedAt = timestamp(now);
  if (!Array.isArray(upstream) || typeof observedAt !== "string") return unavailable("invalid-inventory");
  const accounts: ProviderUsageAccount[] = [];
  for (const value of upstream) {
    const account = record(value);
    if (account === undefined || typeof account.provider !== "string" || account.provider.trim() === "") {
      return unavailable("invalid-inventory");
    }
    if (account.provider !== "anthropic" || isPlaceholderAccount(account) || isPaidKeyAccount(account)) continue;
    if (typeof account.disabled !== "boolean") return unavailable("invalid-inventory");
    if (accounts.length === MAX_PROVIDER_USAGE_ACCOUNTS) return unavailable("too-large");
    const identities = [account.id, account.accountId, account.accountUuid, account.orgUuid, account.email];
    accounts.push({ provider: header.provider, observedAt, displayLabel: usageDisplayLabel(account.name, identities, [key]),
      ...teamClaudeAccountRow(account, now) });
  }
  sortByDisplayLabel(accounts);
  return { ...header, status: "available", observedAt, accounts };
}

async function requestStatus(port: number, key: string | undefined, signal: AbortSignal, now: () => number): Promise<ProviderUsageUpdate> {
  const reply = await withUsageDeadline(signal, (limit) => requestUsageJson({
    port, path: "/teamclaude/status", headers: key === undefined ? {} : { "x-api-key": key },
    maxBytes: MAX_STATUS_BYTES, signal: limit,
  }));
  if (reply.status === 401 || reply.status === 403) return unavailable("authentication-failed");
  return reply.ok ? normalizeTeamClaudeUsage(reply.body, now(), key) : unavailable(reply.reason);
}

export async function openTeamClaudeUsage(
  { port, keyPath }: NonNullable<LocalProviderUsage["claude"]>,
  signal: AbortSignal,
  now: () => number = Date.now,
  readKey: typeof readPrivateClientKey = readPrivateClientKey,
) {
  if (signal.aborted) return undefined;
  if (keyPath === undefined) {
    return { read: (requestSignal: AbortSignal) => requestStatus(port, undefined, requestSignal, now),
      isCurrent: (checkSignal: AbortSignal) => Promise.resolve(!checkSignal.aborted) };
  }
  const file = await openUsageFile(keyPath, signal, readKey);
  if (file === undefined) return undefined;
  return {
    isCurrent: file.isCurrent,
    async read(requestSignal: AbortSignal): Promise<ProviderUsageUpdate> {
      if (!await file.requireCurrent(requestSignal)) return unavailable("read-failed");
      return await requestStatus(port, file.text, requestSignal, now);
    },
  };
}
