import { createHash, randomBytes } from "node:crypto";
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
const PLAN_TIMEOUT_MS = 5_000;
const PLAN_REFRESH_MS = 10 * 60_000;
const PLAN_NEW_ACCOUNT_MS = 60_000;
export const TEAMCLAUDE_PLANS_SCRIPT = String.raw`
import { readFileSync } from "node:fs";
const stored = JSON.parse(readFileSync(INPUT.configPath, "utf8")).accounts ?? [];
const secrets = stored.flatMap((account) => [account.accessToken, account.refreshToken, account.apiKey]).filter((secret) => typeof secret === "string" && secret !== "");
const safe = (name) => typeof name === "string" && !secrets.some((secret) => name.includes(secret)) ? name : "";
const rows = stored.filter((account) => !account.provider || account.provider === "anthropic").map((account) => ({
  name: safe(account.name),
  organizationType: typeof account.organizationType === "string" ? account.organizationType : undefined,
  rateLimitTier: typeof account.rateLimitTier === "string" ? account.rateLimitTier : undefined,
  seatTier: typeof account.seatTier === "string" ? account.seatTier : undefined,
}));
process.stdout.write(JSON.stringify({ rows }));
`;
export type StoredClaudePlans = ReadonlyMap<string, AccountPlan>;
export type TeamClaudeContainerCheck = Readonly<{ kind: "ready"; id: string }> | Readonly<{ kind: "stopped" | "read-failed" | "unsupported" | "not-teamclaude" }>;

export function parseJsonReply(text: string): unknown {
  try { return JSON.parse(text) as unknown; }
  catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
}

/** Shared TeamClaude container inspect and image-pin check; usage reads may also accept earlier pins. */
export async function inspectTeamClaudeContainer(
  docker: DockerRunner, signal: AbortSignal, timeoutFor: () => number, allowEarlierPins = false,
): Promise<TeamClaudeContainerCheck> {
  const found = await docker(["container", "inspect", "--format", "{{.Id}} {{.State.Running}} {{.Image}}", MODEL_GATEWAY_CONTAINER_NAMES.claude],
    undefined, Math.max(1, timeoutFor()), signal);
  const [id, running, image] = found.stdout.trim().split(" ");
  // 124 and 127: Docker was killed at its cap or could not be reached, which says nothing about TeamClaude.
  if (found.exitCode === 124 || found.exitCode === 127) return { kind: "read-failed" };
  if (found.exitCode === 0 && running === "false") return { kind: "stopped" };
  if (found.exitCode !== 0 || running !== "true" || !/^[a-f0-9]{64}$/u.test(id ?? "")) return { kind: "not-teamclaude" };
  const digests = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", image!], undefined, Math.max(1, timeoutFor()), signal);
  const list = parseJsonReply(digests.stdout);
  if (digests.exitCode !== 0 || !Array.isArray(list)) return { kind: "read-failed" };
  if (list.includes(MODEL_GATEWAY_IMAGES.claude.repoDigest)) return { kind: "ready", id: id! };
  const earlier = MODEL_GATEWAY_IMAGES.claude.earlier.some((pin) => list.includes(pin.repoDigest));
  return earlier && allowEarlierPins ? { kind: "ready", id: id! } : { kind: earlier ? "unsupported" : "not-teamclaude" };
}

/** Reads only non-secret plan fields from TeamClaude's stored config, joining only unique account names. */
export async function readTeamClaudeStoredPlans(docker: DockerRunner, signal: AbortSignal): Promise<StoredClaudePlans | undefined> {
  const deadline = Date.now() + PLAN_TIMEOUT_MS;
  const container = await inspectTeamClaudeContainer(docker, signal, () => deadline - Date.now(), true);
  if (container.kind !== "ready") return undefined;
  const run = await docker(["exec", "-i", "--user", "1000:1000", container.id, "node", "--input-type=module", "-"],
    `const INPUT = ${JSON.stringify({ configPath: TEAMCLAUDE_CONFIG_PATH })};\n${TEAMCLAUDE_PLANS_SCRIPT}`, PLAN_TIMEOUT_MS, signal);
  const rows = run.exitCode === 0 ? record(parseJsonReply(run.stdout))?.rows : undefined;
  if (!Array.isArray(rows)) return undefined;
  const parsedRows = rows.map(record);
  const counts = countNames(parsedRows);
  return new Map(parsedRows.flatMap((row) => typeof row?.name === "string" && counts.get(row.name) === 1
    ? [[row.name, classifyClaudePlan(row)] as const] : []));
}

function countNames(rows: readonly (Record<string, unknown> | undefined)[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (typeof row?.name === "string" && row.name !== "") counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  }
  return counts;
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

const eligibleAnthropic = (body: unknown) => {
  const upstream = record(body)?.accounts;
  return Array.isArray(upstream) ? upstream.map(record).filter((account): account is Record<string, unknown> =>
    account !== undefined && account.provider === "anthropic" && !isPlaceholderAccount(account) && !isPaidKeyAccount(account)) : [];
};

const accountSetKey = (rows: readonly Record<string, unknown>[]) => createHash("sha256").update(rows.map((account) =>
  JSON.stringify([account.name, account.id, account.accountId, account.accountUuid, account.orgUuid, account.email])).sort().join("\n")).digest("hex");

function missingPlanNames(rows: readonly Record<string, unknown>[]): string[] {
  const counts = countNames(rows);
  return rows.flatMap((account) => classifyClaudePlan(account).kind === "unknown"
    && typeof account.name === "string" && counts.get(account.name) === 1 ? [account.name] : []);
}

export function normalizeTeamClaudeUsage(
  body: unknown, now: number, key?: string, storedPlans?: StoredClaudePlans,
): ProviderUsageUpdate {
  const upstream = record(body)?.accounts;
  const observedAt = timestamp(now);
  if (!Array.isArray(upstream) || typeof observedAt !== "string") return unavailable("invalid-inventory");
  const nameCounts = countNames(upstream.map(record));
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
type PlanCache = { key?: string | undefined; generation: number; plans?: StoredClaudePlans | undefined; lastAttemptAt?: number | undefined; inFlight?: boolean | undefined; failing?: boolean | undefined };
export type TeamClaudePlanCache = Readonly<{ read: StoredPlanReader; state: PlanCache; onDiagnostic?: ((message: string) => void) | undefined }>;

/** Holds stored plan reads outside the opener so cached plans outlive reader reopens. */
export function createTeamClaudePlanCache(read: StoredPlanReader, onDiagnostic?: (message: string) => void): TeamClaudePlanCache {
  return { read, state: { generation: 0 }, onDiagnostic };
}

function reportPlanFailure(cache: TeamClaudePlanCache, cause: string): void {
  if (!cache.state.failing) cache.onDiagnostic?.(`Claude plan read failed (${cause}); keeping previous plans.`);
  cache.state.failing = true;
}

function refreshPlans(cache: TeamClaudePlanCache, started: number): void {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLAN_TIMEOUT_MS * 3);
  timer.unref?.();
  void cache.read(controller.signal).then((next) => {
    if (cache.state.generation !== started) return;
    if (next === undefined) { reportPlanFailure(cache, "read-failed"); return; }
    cache.state.plans = next;
    cache.state.failing = false;
  }, (error: unknown) => {
    if (cache.state.generation === started) reportPlanFailure(cache, error instanceof Error ? error.name : "Error");
  }).finally(() => {
    clearTimeout(timer);
    cache.state.inFlight = false;
  });
}

function readCachedPlans(body: unknown, currentNow: number, storedPlans: TeamClaudePlanCache | undefined): StoredClaudePlans | undefined {
  if (storedPlans === undefined) return undefined;
  const { state } = storedPlans;
  const rows = eligibleAnthropic(body);
  const key = accountSetKey(rows);
  if (key !== state.key) { state.key = key; state.generation += 1; state.plans = undefined; state.lastAttemptAt = undefined; }
  const missing = missingPlanNames(rows);
  if (missing.length === 0 || state.inFlight) return state.plans;
  const elapsed = state.lastAttemptAt === undefined ? Infinity : currentNow - state.lastAttemptAt;
  const hasNew = missing.some((name) => state.plans?.has(name) !== true);
  if (state.lastAttemptAt !== undefined && elapsed < PLAN_REFRESH_MS && !(hasNew && elapsed >= PLAN_NEW_ACCOUNT_MS)) return state.plans;
  state.lastAttemptAt = currentNow;
  state.inFlight = true;
  refreshPlans(storedPlans, state.generation);
  return state.plans;
}

async function requestStatus(
  port: number, key: string | undefined, signal: AbortSignal, now: () => number, storedPlans: TeamClaudePlanCache | undefined,
): Promise<ProviderUsageUpdate> {
  const reply = await withUsageDeadline(signal, (limit) => requestUsageJson({
    port, path: "/teamclaude/status", headers: key === undefined ? {} : { "x-api-key": key },
    maxBytes: MAX_STATUS_BYTES, signal: limit,
  }));
  if (reply.status === 401 || reply.status === 403) return unavailable("authentication-failed");
  if (!reply.ok) return unavailable(reply.reason);
  const currentNow = now();
  return normalizeTeamClaudeUsage(reply.body, currentNow, key, readCachedPlans(reply.body, currentNow, storedPlans));
}

export async function openTeamClaudeUsage(
  { port, keyPath }: NonNullable<LocalProviderUsage["claude"]>,
  signal: AbortSignal,
  now: () => number = Date.now,
  readKey: typeof readPrivateClientKey = readPrivateClientKey,
  storedPlans?: TeamClaudePlanCache,
) {
  if (signal.aborted) return undefined;
  if (keyPath === undefined) {
    return { read: (requestSignal: AbortSignal) => requestStatus(port, undefined, requestSignal, now, storedPlans),
      isCurrent: (checkSignal: AbortSignal) => Promise.resolve(!checkSignal.aborted) };
  }
  const file = await openUsageFile(keyPath, signal, readKey);
  if (file === undefined) return undefined;
  return {
    isCurrent: file.isCurrent,
    async read(requestSignal: AbortSignal): Promise<ProviderUsageUpdate> {
      if (!await file.requireCurrent(requestSignal)) return unavailable("read-failed");
      return await requestStatus(port, file.text, requestSignal, now, storedPlans);
    },
  };
}
