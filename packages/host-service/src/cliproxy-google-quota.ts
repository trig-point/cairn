/** Google's own two windows, named as its answer names them. An empty name matches nothing. */
const GOOGLE_FIVE_HOUR_WINDOW = { bucketId: "gemini-5h", window: "5h" };
const GOOGLE_WEEK_WINDOW = { bucketId: "gemini-weekly", window: "weekly" };
export type GoogleQuotaWindows = Readonly<Record<"fiveHour" | "weekly", Readonly<{ bucketId: string; window: string }>>>;
const WINDOWS: GoogleQuotaWindows = { fiveHour: GOOGLE_FIVE_HOUR_WINDOW, weekly: GOOGLE_WEEK_WINDOW };

/** What names one account to the balancer and to Google. It never leaves the gateway machine. */
export type GoogleIdentity = Readonly<{ name: string; authIndex: string; project: string }>;
type GoogleShare = Readonly<{ percentUsed: number; resetAt: string | null }>;
/** A null window is one Google's answer did not say in a form that is understood. */
export type GoogleQuota =
  | Readonly<{ kind: "read"; fiveHour: GoogleShare | null; weekly: GoogleShare | null }>
  | Readonly<{ kind: "refused" }> | Readonly<{ kind: "failed" }>;

const FAILED: GoogleQuota = { kind: "failed" };
/** Short printable ASCII without "$", which the balancer would replace in what it sends. */
const PLAIN = /^[\x20-\x23\x25-\x7e]{1,128}$/u;
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/u;

/** The one request the balancer sends to Google for this. Only the account index and project come from outside. */
export function googleQuotaCall(authIndex: string, project: string): Readonly<Record<string, unknown>> {
  if (!PLAIN.test(authIndex) || !PLAIN.test(project)) throw new Error("Invalid Google quota request.");
  return {
    authIndex,
    method: "POST",
    url: "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    header: { Authorization: "Bearer $TOKEN$", "Content-Type": "application/json", "User-Agent": "antigravity/hub/2.23.0 darwin/arm64" },
    data: JSON.stringify({ project }),
  };
}

/** Row by row; null where a field is missing or unfit, or the file name is not the account's alone. */
export function googleIdentities(entries: readonly Readonly<Record<string, unknown>>[]): (GoogleIdentity | null)[] {
  return entries.map(({ name, auth_index: authIndex, project_id: project }) => {
    if (typeof name !== "string" || name === "" || entries.filter((entry) => entry.name === name).length !== 1) return null;
    if (typeof authIndex !== "string" || typeof project !== "string" || !PLAIN.test(authIndex) || !PLAIN.test(project)) return null;
    return { name, authIndex, project };
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parsed(text: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(text)); }
  catch (error) {
    // The parser's own words can quote the text, so only the kind of failure is kept.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function resetTime(value: unknown, remaining: number): string | null | undefined {
  if (value === undefined || value === null) return remaining === 1 ? null : undefined;
  if (typeof value !== "string" || !TIME.test(value)) return undefined;
  const instant = Date.parse(value);
  return Number.isNaN(instant) ? undefined : new Date(instant).toISOString();
}

function matchingBuckets(buckets: readonly Record<string, unknown>[], wanted: GoogleQuotaWindows["weekly"]): Record<string, unknown>[] {
  if (wanted.bucketId === "" || wanted.window === "") return [];
  return buckets.filter((bucket) => bucket.bucketId === wanted.bucketId && bucket.window === wanted.window);
}

function share(found: readonly Record<string, unknown>[]): GoogleShare | null {
  const remaining = found.length === 1 ? found[0]!.remainingFraction : undefined;
  if (typeof remaining !== "number" || !(remaining >= 0 && remaining <= 1)) return null;
  const resetAt = resetTime(found[0]!.resetTime, remaining);
  return resetAt === undefined ? null : { percentUsed: Math.round((1 - remaining) * 100), resetAt };
}

function listOfRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as unknown[]).map(record).filter((entry) => entry !== undefined) : [];
}

/** The balancer's answer to the request above. Only Google's own 401, 403 or 429 is a refusal. */
export function parseGoogleQuota(answer: string, windows: GoogleQuotaWindows = WINDOWS, onDiagnostic?: (message: string) => void): GoogleQuota {
  const outer = parsed(answer);
  const status = outer?.status_code;
  if (status === 401 || status === 403 || status === 429) return { kind: "refused" };
  const inner = status === 200 && typeof outer?.body === "string" ? parsed(outer.body) : undefined;
  if (inner === undefined) return FAILED;
  const buckets = listOfRecords(inner.groups).flatMap((group) => listOfRecords(group.buckets));
  const fiveHour = matchingBuckets(buckets, windows.fiveHour);
  const weekly = matchingBuckets(buckets, windows.weekly);
  if (buckets.length > 0 && fiveHour.length === 0 && weekly.length === 0) {
    onDiagnostic?.("provider accounts: Google quota answer had buckets but none matched");
  }
  return { kind: "read", fiveHour: share(fiveHour), weekly: share(weekly) };
}
