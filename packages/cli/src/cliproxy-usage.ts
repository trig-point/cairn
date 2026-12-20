import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { cliproxyHttpReadFailure, cliproxyReadFailure, type CliproxyManagement, type CliproxyReadFailure } from "@cairn/host-service/cliproxy-management";

const RECENT_BUCKETS = 20;
const BUCKET_LABEL = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]-(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u;

type Counts = Readonly<{ success: number; failed: number }>;
type UsageCounts = Counts & Readonly<{ recent: Counts }>;
type CredentialStatus = "active" | "pending" | "refreshing" | "error" | "disabled" | "unavailable";
export type Cooldown = Readonly<{ credentialSeconds: number; modelSeconds: number }>;
type Credential = Readonly<{ status: CredentialStatus; cooldown: Cooldown | null }>;
type Row = Readonly<{ fingerprint: string; counts: UsageCounts | null; credential: Credential | null }>;

export type GeminiUsage =
  | Readonly<{ status: "available"; rows: readonly Row[]; credentialFailure: CliproxyReadFailure | null }>
  | Readonly<{ status: "unavailable"; reason: CliproxyReadFailure | "not-installed" }>;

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

function credentialsByFingerprint(body: unknown): Map<string, Credential> | undefined {
  const credentials = new Map<string, Credential>();
  const duplicates = new Set<string>();
  const files = record(body)?.files;
  if (!Array.isArray(files)) return undefined;
  for (const value of files as unknown[]) {
    const row = record(value);
    if (row === undefined) return undefined;
    if (row.provider !== "gemini" || row.account_type !== "api_key" || typeof row.account !== "string") continue;
    const fingerprint = machineSecretHash(row.account);
    if (credentials.has(fingerprint)) duplicates.add(fingerprint);
    credentials.set(fingerprint, { status: credentialStatus(row), cooldown: cooldown(row.cooldowns) });
  }
  for (const fingerprint of duplicates) credentials.delete(fingerprint);
  return credentials;
}

export async function readCliproxyGeminiUsage(manage: CliproxyManagement,
  readPool: (signal?: AbortSignal) => Promise<readonly string[]>, signal?: AbortSignal): Promise<GeminiUsage> {
  try {
    const pool = await readPool(signal);
    if (pool.length === 0) return { status: "available", rows: [], credentialFailure: null };

    const response = await manage({ method: "GET", path: "/observability/usage/api-keys" }, signal);
    if (response.status !== 200) return { status: "unavailable", reason: cliproxyHttpReadFailure(response.status) };
    const counts = usageByFingerprint(parseJson(response.body));
    if (counts === undefined) return { status: "unavailable", reason: "malformed-response" };

    const listing = await readCredentials(manage, signal);
    const rows = [...pool].sort().map(fingerprint => ({
      fingerprint, counts: counts.get(fingerprint) ?? null, credential: listing.credentials?.get(fingerprint) ?? null,
    }));
    return { status: "available", rows, credentialFailure: listing.failure };
  } catch (error) {
    return { status: "unavailable", reason: cliproxyReadFailure(error) };
  }
}

async function readCredentials(manage: CliproxyManagement, signal?: AbortSignal): Promise<
  | { credentials: Map<string, Credential>; failure: null }
  | { credentials?: never; failure: CliproxyReadFailure }
> {
  try {
    const response = await manage({ method: "GET", path: "/credentials" }, signal);
    if (response.status !== 200) return { failure: cliproxyHttpReadFailure(response.status) };
    const credentials = credentialsByFingerprint(parseJson(response.body));
    return credentials === undefined ? { failure: "malformed-response" } : { credentials, failure: null };
  } catch (error) {
    return { failure: cliproxyReadFailure(error) };
  }
}

function parseJson(body: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}
