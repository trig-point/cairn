import { randomBytes } from "node:crypto";
import type { LocalProviderUsage } from "@cairn/contract/config";
import {
  classifyClaudePlan, MAX_PROVIDER_USAGE_ACCOUNTS, MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES,
  PROVIDER_USAGE_VERSION, TEAMCLAUDE_PLACEHOLDER_ACCOUNT, isPaidKeyAccount, isPlaceholderAccount,
  type AccountPlan, type ProviderAccountState, type ProviderUsageAccount, type ProviderUsageUpdate, type ProviderUsageWindow,
} from "@cairn/contract/fleet";
import { readPrivateClientKey } from "../model-gateway/client-key.ts";
import type { DockerRunner } from "../model-gateway/docker-exec.ts";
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

/** The row that keeps TeamClaude running with no account: it exits on a file with none. Its key is made up. */
export function placeholderAccountRow() {
  return { name: TEAMCLAUDE_PLACEHOLDER_ACCOUNT, type: "apikey", apiKey: `cairn-placeholder-${randomBytes(32).toString("hex")}`, disabled: true };
}

const TEAMCLAUDE_CONFIG_PATH = "/data/teamclaude.json";
const PLAN_READ_TIMEOUT_MS = 5_000;
const TEAMCLAUDE_PLANS_SCRIPT = String.raw`
import { readFileSync } from "node:fs";
const stored = JSON.parse(readFileSync(INPUT.configPath, "utf8")).accounts ?? [];
const secrets = stored.flatMap((account) => [account.accessToken, account.refreshToken, account.apiKey])
  .filter((secret) => typeof secret === "string" && secret !== "");
const safe = (name) => typeof name === "string" && !secrets.some((secret) => name.includes(secret)) ? name : "";
const anthropic = (account) => !account.provider || account.provider === "anthropic";
const rows = stored.filter(anthropic).map((account) => ({
  name: safe(account.name),
  organizationType: typeof account.organizationType === "string" ? account.organizationType : undefined,
  rateLimitTier: typeof account.rateLimitTier === "string" ? account.rateLimitTier : undefined,
  seatTier: typeof account.seatTier === "string" ? account.seatTier : undefined,
}));
process.stdout.write(JSON.stringify({ rows }));
`;

export type StoredClaudePlans = ReadonlyMap<string, AccountPlan>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Reads only non-secret plan fields from TeamClaude's stored config, joining only unique account names. */
export async function readTeamClaudeStoredPlans(docker: DockerRunner, signal: AbortSignal): Promise<StoredClaudePlans | undefined> {
  const found = await docker(["container", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.Image}}", MODEL_GATEWAY_CONTAINER_NAMES.claude],
    undefined, PLAN_READ_TIMEOUT_MS, signal);
  const [id, running, image] = found.stdout.trim().split(" ");
  if (found.exitCode !== 0 || running !== "true" || !/^[a-f0-9]{64}$/u.test(id ?? "")) return undefined;
  const digests = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", image!], undefined, PLAN_READ_TIMEOUT_MS, signal);
  const repoDigests = digests.exitCode === 0 ? parseJson(digests.stdout) : undefined;
  const allowed = [MODEL_GATEWAY_IMAGES.claude.repoDigest, ...MODEL_GATEWAY_IMAGES.claude.earlier.map((pin) => pin.repoDigest)];
  if (!Array.isArray(repoDigests) || !repoDigests.some((digest) => typeof digest === "string" && allowed.includes(digest))) return undefined;
  const run = await docker(["exec", "-i", "--user", "1000:1000", id!, "node", "--input-type=module", "-"],
    `const INPUT = ${JSON.stringify({ configPath: TEAMCLAUDE_CONFIG_PATH })};\n${TEAMCLAUDE_PLANS_SCRIPT}`, PLAN_READ_TIMEOUT_MS, signal);
  const rows = run.exitCode === 0 ? record(parseJson(run.stdout))?.rows : undefined;
  if (!Array.isArray(rows)) return undefined;
  const counts = new Map<string, number>();
  for (const entry of rows) {
    const name = record(entry)?.name;
    if (typeof name === "string" && name !== "") counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const plans = new Map<string, AccountPlan>();
  for (const entry of rows) {
    const row = record(entry);
    const name = row?.name;
    if (typeof name !== "string" || name === "" || counts.get(name) !== 1) continue;
    plans.set(name, classifyClaudePlan({
      organizationType: row?.organizationType, rateLimitTier: row?.rateLimitTier, seatTier: row?.seatTier,
    }));
  }
  return plans;
}

/** One row of TeamClaude's status, as the Usage page and the account list both show it. */
export function teamClaudeAccountRow(account: Record<string, unknown>, now: number, storedPlan?: AccountPlan) {
  const quota = account.disabled === true ? undefined : record(account.quota);
  const fromStatus = classifyClaudePlan({
    organizationType: account.organizationType, rateLimitTier: account.rateLimitTier, seatTier: account.seatTier,
  });
  return {
    accountState: accountState(account),
    plan: fromStatus.kind !== "unknown" ? fromStatus : storedPlan ?? fromStatus,
    fiveHour: window(quota, "unified5h", now),
    weekly: window(quota, "unified7d", now),
  };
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

function needsStoredPlan(body: unknown): boolean {
  const upstream = record(body)?.accounts;
  if (!Array.isArray(upstream)) return false;
  return upstream.some((value) => {
    const account = record(value);
    if (account === undefined || account.provider !== "anthropic" || isPlaceholderAccount(account) || isPaidKeyAccount(account)) return false;
    return classifyClaudePlan({
      organizationType: account.organizationType, rateLimitTier: account.rateLimitTier, seatTier: account.seatTier,
    }).kind === "unknown";
  });
}

export function normalizeTeamClaudeUsage(
  body: unknown, now: number, key?: string, storedPlans?: StoredClaudePlans,
): ProviderUsageUpdate {
  const upstream = record(body)?.accounts;
  const observedAt = timestamp(now);
  if (!Array.isArray(upstream) || typeof observedAt !== "string") return unavailable("invalid-inventory");
  const nameCounts = new Map<string, number>();
  for (const value of upstream) {
    const name = record(value)?.name;
    if (typeof name === "string" && name !== "") nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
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
    const name = account.name;
    const storedPlan = typeof name === "string" && nameCounts.get(name) === 1 ? storedPlans?.get(name) : undefined;
    accounts.push({ provider: header.provider, observedAt, displayLabel: usageDisplayLabel(account.name, identities, [key]),
      ...teamClaudeAccountRow(account, now, storedPlan) });
  }
  sortByDisplayLabel(accounts);
  return { ...header, status: "available", observedAt, accounts };
}

type StoredPlanReader = (signal: AbortSignal) => Promise<StoredClaudePlans | undefined>;

async function requestStatus(
  port: number, key: string | undefined, signal: AbortSignal, now: () => number, readStoredPlans?: StoredPlanReader,
): Promise<ProviderUsageUpdate> {
  const reply = await withUsageDeadline(signal, (limit) => requestUsageJson({
    port, path: "/teamclaude/status", headers: key === undefined ? {} : { "x-api-key": key },
    maxBytes: MAX_STATUS_BYTES, signal: limit,
  }));
  if (reply.status === 401 || reply.status === 403) return unavailable("authentication-failed");
  if (!reply.ok) return unavailable(reply.reason);
  let storedPlans: StoredClaudePlans | undefined;
  if (readStoredPlans !== undefined && needsStoredPlan(reply.body)) {
    try {
      storedPlans = await withUsageDeadline(signal, (limit) => readStoredPlans(limit));
    } catch (error) {
      // A stored-plan read failure must not drop live usage numbers; report them as plan unknown.
      if (signal.aborted) throw error;
      storedPlans = undefined;
    }
  }
  return normalizeTeamClaudeUsage(reply.body, now(), key, storedPlans);
}

export function createTeamClaudeUsageReader(readStoredPlans?: StoredPlanReader) {
  return async (
    { port, keyPath }: NonNullable<LocalProviderUsage["claude"]>,
    signal: AbortSignal,
    now: () => number = Date.now,
    readKey: typeof readPrivateClientKey = readPrivateClientKey,
  ) => {
    if (signal.aborted) return undefined;
    if (keyPath === undefined) {
      return { read: (requestSignal: AbortSignal) => requestStatus(port, undefined, requestSignal, now, readStoredPlans),
        isCurrent: (checkSignal: AbortSignal) => Promise.resolve(!checkSignal.aborted) };
    }
    const file = await openUsageFile(keyPath, signal, readKey);
    if (file === undefined) return undefined;
    return {
      isCurrent: file.isCurrent,
      async read(requestSignal: AbortSignal): Promise<ProviderUsageUpdate> {
        if (!await file.requireCurrent(requestSignal)) return unavailable("read-failed");
        return await requestStatus(port, file.text, requestSignal, now, readStoredPlans);
      },
    };
  };
}

export const openTeamClaudeUsage = createTeamClaudeUsageReader();
