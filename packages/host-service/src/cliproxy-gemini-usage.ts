import { GEMINI_PAUSED_MODEL_FAMILIES, type GeminiAccountReading, type GeminiLists, type GeminiPausedModel } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { GOOGLE_MODEL_NAMES, activeCooldowns, googleAccountOrder, googleAccountPause, googleAccountState, type ActiveCooldown } from "./cliproxy-google.ts";
import { googleIdentities, type GoogleIdentity } from "./cliproxy-google-quota.ts";
import {
  CLIPROXY_GOOGLE_ACCOUNTS_PATH, CLIPROXY_MANAGEMENT_TIMEOUT_MS, cliproxyHttpReadFailure, cliproxyReadFailure, type CliproxyManagement, type CliproxyReadFailure,
} from "./cliproxy-management.ts";

const RECENT_BUCKETS = 20;
const BUCKET_LABEL = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]-(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u;

type Counts = Readonly<{ success: number; failed: number }>;
type UsageCounts = Counts & Readonly<{ recent: Counts }>;
type CredentialStatus = "active" | "pending" | "refreshing" | "error" | "disabled" | "unavailable";
export type Cooldown = Readonly<{ credentialSeconds: number; modelSeconds: number }>;
type Credential = Readonly<{ status: CredentialStatus; cooldown: Cooldown | null }>;
type Row = Readonly<{ fingerprint: string; counts: UsageCounts | null; credential: Credential | null }>;
type Read<Value> = Readonly<{ rows: Value; failure: null }> | Readonly<{ rows: null; failure: CliproxyReadFailure }>;
export type GeminiAccountCooldowns = Readonly<{ cooldowns: readonly ActiveCooldown[]; hasUnrecognized: boolean; uniqueAuthIndex: boolean }>;
type Listing = Readonly<{
  google: Record<string, unknown>[]; accounts: GeminiAccountReading[]; identities: (GoogleIdentity | null)[];
  cooldowns: GeminiAccountCooldowns[]; credentials: Map<string, Credential>;
}>;

/** `identities` stands row by row beside the accounts and never leaves this machine. */
export type GeminiReading = Readonly<{
  accounts: Read<readonly GeminiAccountReading[]>; keys: Read<readonly Row[]>; identities: readonly (GoogleIdentity | null)[];
  cooldowns?: readonly GeminiAccountCooldowns[];
  seenAt?: string;
  pausedModels?: readonly GeminiPausedModel[];
  readPausedModels?: (leftMs?: () => number, clearedIndices?: ReadonlySet<number>) => Promise<readonly GeminiPausedModel[]>;
}>;

const modelFamily = (alias: string): GeminiPausedModel["family"] | undefined =>
  GEMINI_PAUSED_MODEL_FAMILIES.find(family => alias.endsWith(`-${family}`));

// Unknown and error accounts may still answer requests, so keep them in the check.
const canServe = ({ state }: GeminiAccountReading): boolean => state === "active" || state === "paused" || state === "unknown";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usageCounts(value: unknown): UsageCounts | undefined {
  const row = record(value);
  if (!count(row?.success) || !count(row.failed)
    || !Array.isArray(row.recent_requests) || row.recent_requests.length !== RECENT_BUCKETS) return undefined;
  let recentSuccess = 0;
  let recentFailed = 0;
  for (const value of row.recent_requests as unknown[]) {
    const bucket = record(value);
    if (typeof bucket?.time !== "string" || !BUCKET_LABEL.test(bucket.time)
      || !count(bucket.success) || !count(bucket.failed)) return undefined;
    recentSuccess += bucket.success;
    recentFailed += bucket.failed;
  }
  if (recentSuccess > row.success || recentFailed > row.failed) return undefined;
  return { success: row.success, failed: row.failed, recent: { success: recentSuccess, failed: recentFailed } };
}

function usageByFingerprint(body: unknown): Map<string, UsageCounts> | undefined {
  const providers = record(body);
  if (providers === undefined || !Object.values(providers).every(value => record(value) !== undefined)) return undefined;
  const counts = new Map<string, UsageCounts>();
  for (const [composite, value] of Object.entries(record(providers.gemini) ?? {})) {
    const separator = composite.indexOf("|");
    if (separator < 0 || separator === composite.length - 1) return undefined;
    const fingerprint = machineSecretHash(composite.slice(separator + 1));
    const row = usageCounts(value);
    if (row === undefined || counts.has(fingerprint)) return undefined;
    counts.set(fingerprint, row);
  }
  return counts;
}

function credentialStatus(row: Record<string, unknown>): CredentialStatus {
  if (typeof row.disabled !== "boolean" || typeof row.unavailable !== "boolean") return "unavailable";
  if (row.disabled) return "disabled";
  if (row.unavailable) return "unavailable";
  switch (row.status) {
    case "active": return "active";
    case "pending": return "pending";
    case "refreshing": return "refreshing";
    case "error": return "error";
    case "disabled": return "disabled";
    default: return "unavailable";
  }
}

function cooldown(value: unknown): Cooldown | null {
  if (value === undefined || value === null) return { credentialSeconds: 0, modelSeconds: 0 };
  if (!Array.isArray(value)) return null;
  let credentialSeconds = 0;
  let modelSeconds = 0;
  for (const entry of value as unknown[]) {
    const timer = record(entry);
    if (!count(timer?.remaining_seconds)) return null;
    if (timer.remaining_seconds === 0) continue;
    switch (timer.scope) {
      case "credential": credentialSeconds = Math.max(credentialSeconds, timer.remaining_seconds); break;
      case "model": modelSeconds = Math.max(modelSeconds, timer.remaining_seconds); break;
      default: return null;
    }
  }
  return { credentialSeconds, modelSeconds };
}

function accountUsage(entry: Record<string, unknown>, now: number): GeminiAccountReading {
  let state: GeminiAccountReading["state"] = googleAccountState(entry);
  // A missing flag is "unknown", never "fine". A block by Google needs neither.
  if (state !== "refused" && [entry.disabled, entry.requires_sign_in, entry.quota_blocked].some(flag => typeof flag !== "boolean")) state = "unknown";
  const pause = state === "active" ? googleAccountPause(entry, now) : undefined;
  if (pause !== undefined) state = "paused";
  return { state, pausedUntil: pause?.until ?? null, counts: usageCounts(entry) ?? null };
}

function hasUnrecognizedCooldown(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (!Array.isArray(value)) return true;
  return (value as unknown[]).some(entry => {
    const item = record(entry);
    return item === undefined || (item.scope !== "credential" && item.scope !== "model");
  });
}

/** Built field by field: the balancer's names, addresses, raw keys and messages stay here. */
function listingOf(body: unknown, now: number): Listing | undefined {
  const google: Record<string, unknown>[] = [];
  const credentials = new Map<string, Credential>();
  const duplicates = new Set<string>();
  const authIndexCounts = new Map<string, number>();
  const files = record(body)?.files;
  if (!Array.isArray(files)) return undefined;
  for (const value of files as unknown[]) {
    const row = record(value);
    if (row === undefined) return undefined;
    if (typeof row.auth_index === "string" && row.auth_index !== "") {
      authIndexCounts.set(row.auth_index, (authIndexCounts.get(row.auth_index) ?? 0) + 1);
    }
    if (row.provider === "antigravity") google.push(row);
    if (row.provider !== "gemini" || row.account_type !== "api_key" || typeof row.account !== "string") continue;
    const fingerprint = machineSecretHash(row.account);
    if (credentials.has(fingerprint)) duplicates.add(fingerprint);
    credentials.set(fingerprint, { status: credentialStatus(row), cooldown: cooldown(row.cooldowns) });
  }
  for (const fingerprint of duplicates) credentials.delete(fingerprint);
  google.sort(googleAccountOrder);
  const cooldowns = google.map(row => ({
    cooldowns: activeCooldowns(row.cooldowns, now),
    hasUnrecognized: hasUnrecognizedCooldown(row.cooldowns),
    uniqueAuthIndex: typeof row.auth_index === "string" && authIndexCounts.get(row.auth_index) === 1,
  }));
  return { google, accounts: google.map(row => accountUsage(row, now)), identities: googleIdentities(google), cooldowns, credentials };
}

function modelIds(body: string): ReadonlySet<string> | undefined {
  const models = record(parseJson(body))?.models;
  if (!Array.isArray(models)) return undefined;
  const ids = new Set<string>();
  for (const entry of models as unknown[]) {
    const id = record(entry)?.id;
    if (typeof id !== "string" || id === "") return undefined;
    ids.add(id);
  }
  return ids;
}

async function readModels(manage: CliproxyManagement, name: string, signal?: AbortSignal): Promise<Readonly<{ ids: ReadonlySet<string> | undefined; failure: CliproxyReadFailure | null }>> {
  try {
    const response = await manage({ method: "GET", path: `/credentials/models?${new URLSearchParams({ name }).toString()}` }, signal);
    if (response.status !== 200) return { ids: undefined, failure: cliproxyHttpReadFailure(response.status) };
    const ids = modelIds(response.body);
    return ids === undefined ? { ids: undefined, failure: "malformed-response" } : { ids, failure: null };
  } catch (error) {
    return { ids: undefined, failure: cliproxyReadFailure(error) };
  }
}

type OfferedAccount = Readonly<{ account: GeminiAccountReading; cooldowns: ReturnType<typeof activeCooldowns>; models: ReadonlySet<string> }>;

function familyPause(offered: readonly OfferedAccount[], alias: string): number | null | "free" | "none" {
  const inFamily = (id: string) => id === alias || id.startsWith(`${alias}-`);
  const candidates = offered.filter(({ models }) => [...models].some(inFamily));
  if (candidates.length === 0) return "none";
  const blocks: (number | null)[] = [];
  for (const { account, cooldowns, models } of candidates) {
    const names = [...models].filter(inFamily);
    const wideOrQuota = cooldowns.filter(item => item.scope === "credential"
      || (item.modelKey !== null && item.reason === "quota" && inFamily(item.modelKey) && models.has(item.modelKey)));
    const allNamesBlocked = names.map(name => cooldowns.filter(item => item.modelKey === name).map(item => item.untilMs));
    if (wideOrQuota.length > 0) blocks.push(Math.max(...wideOrQuota.map(item => item.untilMs)));
    else if (allNamesBlocked.every(times => times.length > 0)) blocks.push(Math.max(...allNamesBlocked.flat()));
    else if (cooldowns.length === 0 && account.state === "paused") blocks.push(account.pausedUntil === null ? null : Date.parse(account.pausedUntil));
    else return "free";
  }
  return blocks.some(time => time === null) ? null : Math.min(...(blocks as number[]));
}

/** Families no account that could serve them can answer right now, with the earliest return time. */
async function pausedModelFamilies(
  manage: CliproxyManagement, listing: Listing, now: number, signal?: AbortSignal,
  onDiagnostic?: (message: string) => void, leftMs?: () => number, clearedIndices?: ReadonlySet<number>,
): Promise<GeminiPausedModel[]> {
  const active = listing.google.map((row, index) => {
    const cleared = clearedIndices?.has(index) === true;
    const account = cleared && listing.accounts[index]!.state === "paused"
      ? { ...listing.accounts[index]!, state: "active" as const, pausedUntil: null } : listing.accounts[index]!;
    return {
      row: cleared ? { ...row, quota_blocked: false } : row,
      account,
      cooldowns: cleared ? [] : activeCooldowns(row.cooldowns, now),
    };
  }).filter(({ account }) => canServe(account));
  if (!active.some(({ row, cooldowns }) => row.quota_blocked === true || cooldowns.length > 0)) return [];
  const offered: OfferedAccount[] = [];
  for (const { row, account, cooldowns } of active) {
    if (leftMs !== undefined && leftMs() < CLIPROXY_MANAGEMENT_TIMEOUT_MS) {
      onDiagnostic?.("provider accounts: gemini models not read: time-budget");
      return [];
    }
    if (typeof row.name !== "string" || row.name === "") {
      onDiagnostic?.("provider accounts: gemini models not read: malformed-response");
      return [];
    }
    const result = await readModels(manage, row.name, signal);
    if (result.ids === undefined) {
      onDiagnostic?.(`provider accounts: gemini models not read: ${result.failure ?? "malformed-response"}`);
      return [];
    }
    offered.push({ account, cooldowns, models: result.ids });
  }
  const paused: GeminiPausedModel[] = [];
  for (const [alias] of GOOGLE_MODEL_NAMES) {
    const family = modelFamily(alias);
    const result = family === undefined ? "none" : familyPause(offered, alias);
    if (family !== undefined && result !== "free" && result !== "none") {
      paused.push({ family, until: result === null ? null : new Date(result).toISOString() });
    }
  }
  return paused;
}

async function readListing(manage: CliproxyManagement, now: number, signal?: AbortSignal): Promise<Read<Listing>> {
  try {
    const response = await manage({ method: "GET", path: CLIPROXY_GOOGLE_ACCOUNTS_PATH }, signal);
    if (response.status !== 200) return { rows: null, failure: cliproxyHttpReadFailure(response.status) };
    const listing = listingOf(parseJson(response.body), now);
    return listing === undefined ? { rows: null, failure: "malformed-response" } : { rows: listing, failure: null };
  } catch (error) {
    return { rows: null, failure: cliproxyReadFailure(error) };
  }
}

type KeyCounts = Readonly<{ pool: readonly string[]; counts: ReadonlyMap<string, UsageCounts> }>;

async function readKeyCounts(manage: CliproxyManagement,
  readPool: (signal?: AbortSignal) => Promise<readonly string[]>, signal?: AbortSignal): Promise<Read<KeyCounts>> {
  try {
    const pool = await readPool(signal);
    if (pool.length === 0) return { rows: { pool, counts: new Map() }, failure: null };
    const response = await manage({ method: "GET", path: "/observability/usage/api-keys" }, signal);
    if (response.status !== 200) return { rows: null, failure: cliproxyHttpReadFailure(response.status) };
    const counts = usageByFingerprint(parseJson(response.body));
    return counts === undefined ? { rows: null, failure: "malformed-response" } : { rows: { pool, counts }, failure: null };
  } catch (error) {
    return { rows: null, failure: cliproxyReadFailure(error) };
  }
}

/** The Google accounts and the keys of one balancer; either can fail without the other. */
export async function readCliproxyGeminiUsage(manage: CliproxyManagement,
  readPool: (signal?: AbortSignal) => Promise<readonly string[]>, signal?: AbortSignal, now = Date.now(),
  onDiagnostic?: (message: string) => void): Promise<GeminiReading> {
  const counted = await readKeyCounts(manage, readPool, signal);
  const listing = await readListing(manage, now, signal);
  const listingRows = listing.rows;
  return {
    accounts: listingRows === null ? listing : { rows: listingRows.accounts, failure: null },
    identities: listingRows?.identities ?? [],
    ...(listingRows === null ? {} : {
      cooldowns: listingRows.cooldowns,
      seenAt: new Date(now).toISOString(),
      readPausedModels: (leftMs?: () => number, clearedIndices?: ReadonlySet<number>) =>
        pausedModelFamilies(manage, listingRows, now, signal, onDiagnostic, leftMs, clearedIndices),
    }),
    keys: counted.rows === null ? counted : { failure: null, rows: [...counted.rows.pool].sort().map(fingerprint => ({
      fingerprint, counts: counted.rows.counts.get(fingerprint) ?? null, credential: listingRows?.credentials.get(fingerprint) ?? null,
    })) },
  };
}

/** The reading as it may leave the gateway machine. */
export function geminiLists({ accounts, keys, pausedModels }: GeminiReading): GeminiLists {
  return {
    accounts: accounts.rows === null ? { status: "not-read", reason: accounts.failure } : { status: "read", rows: [...accounts.rows] },
    keys: keys.rows === null ? { status: "not-read", reason: keys.failure } : { status: "read",
      rows: keys.rows.map(({ fingerprint, counts, credential }) => ({ fingerprint, counts, state: credential?.status ?? null })) },
    ...(accounts.rows !== null && pausedModels !== undefined && pausedModels.length > 0 ? { pausedModels: [...pausedModels] } : {}),
  };
}

function parseJson(body: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}
