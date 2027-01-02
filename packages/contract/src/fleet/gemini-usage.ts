import { z as zod } from "zod";

export const MAX_GEMINI_USAGE_ROWS = 256;

const timestamp = zod.iso.datetime({ precision: 3 }).length(24);
const count = zod.int().min(0);
const counts = zod.strictObject({ success: count, failed: count, recent: zod.strictObject({ success: count, failed: count }) }).nullable();
const failure = zod.enum([
  "authentication-failed", "unreachable", "malformed-response", "missing-etag", "install-record-unavailable", "container-stopped",
  "container-identity-mismatch", "management-secret-unavailable", "management-unavailable", "http-client-error", "http-server-error",
  "unexpected-http-status",
]);
// Every object is strict: the balancer's own names, addresses and words must never fit in a row.
const clearedLocks = zod.strictObject({ count: zod.int().positive(), at: timestamp });
const account = zod.strictObject({
  state: zod.enum(["active", "paused", "sign-in-required", "refused", "off", "unknown"]),
  pausedUntil: timestamp.nullable(),
  counts,
  clearedLocks: clearedLocks.optional(),
});
/** Google is asked for one account's windows this often at most. */
export const GOOGLE_LIMITS_ASK_AGAIN_MS = 30 * 60_000;
/** A window measured this long ago reads as old: one missed question and some room. */
export const GOOGLE_LIMITS_OLD_MS = 45 * 60_000;

const noWindow = zod.strictObject({ status: zod.literal("unavailable"), reason: zod.enum(["refused", "stopped", "failed", "not-understood", "not-asked"]) });
const hostNoWindow = zod.strictObject({ status: zod.literal("unavailable"), reason: zod.enum([...noWindow.shape.reason.options, "reading"]) });
const measured = { percentUsed: zod.int().min(0).max(100), resetAt: timestamp.nullable(), measuredAt: timestamp };
/** As the gateway machine stores it: `after` says a later refusal or unfinished question stopped readings. */
const readingWindow = zod.discriminatedUnion("status", [
  zod.strictObject({ status: zod.literal("read"), ...measured, after: zod.enum(["refused", "stopped"]).nullable() }),
  noWindow,
]);
/** As the host answers, in the form of a Claude or Codex window. */
const usageWindow = zod.discriminatedUnion("status", [
  zod.strictObject({ status: zod.literal("available"), ...measured, stale: zod.boolean() }),
  hostNoWindow,
]);
const accountReading = account.extend({ resetAccountId: zod.string().regex(/^[a-f0-9]{64}$/u).optional(), limits: zod.strictObject({ fiveHour: readingWindow, weekly: readingWindow }).optional() });
const accountUsageRow = account.extend({ fiveHour: usageWindow.optional(), weekly: usageWindow.optional() });
const storedShare = zod.strictObject({ percentUsed: measured.percentUsed, resetAt: measured.resetAt }).nullable();
export const museShareSchema = zod.union([
  zod.strictObject({ percentUsed: measured.percentUsed, resetAt: measured.resetAt }),
  zod.enum(["not-reported", "not-understood"]),
]);
export const museReadingSchema = zod.strictObject({ fiveHour: museShareSchema, weekly: museShareSchema });
export const museUsageReadingSchema = zod.discriminatedUnion("status", [
  museReadingSchema.extend({ status: zod.literal("available"), measuredAt: timestamp }),
  zod.strictObject({ status: zod.literal("not-installed") }),
  zod.strictObject({ status: zod.literal("unavailable"), reason: zod.enum([
    "no-account", "not-asked", "refused", "stopped", "failed", "subscription-inactive", "container-stopped", "helper-unavailable", "moving", "reading",
  ]) }),
]);
export const museUsageSchema = zod.union([
  museUsageReadingSchema.options[0].extend({ stale: zod.strictObject({ fiveHour: zod.boolean(), weekly: zod.boolean() }) }),
  museUsageReadingSchema.options[1],
  museUsageReadingSchema.options[2].extend({ reason: museUsageReadingSchema.options[2].shape.reason.exclude(["reading"]) }),
  zod.strictObject({ status: zod.literal("unavailable"), reason: zod.literal("reading"), limitsReading: zod.literal(true) }),
]);
export type MuseUsage = zod.infer<typeof museUsageSchema>;
export const MUSE_LIMITS_FILE = "muse-limits.json";
export const museCooldownUntilSchema = zod.int().nonnegative();
export const museLimitsFileSchema = zod.union([zod.strictObject({
  version: zod.literal(1),
  until: museCooldownUntilSchema,
  run: zod.strictObject({ containerId: zod.string().regex(/^[a-f0-9]{64}$/u), startedAt: zod.iso.datetime() }),
  status: zod.enum(["pending", "refused", "settled"]),
  account: zod.string().regex(/^[a-f0-9]{64}$/u),
  reading: museReadingSchema.nullable(),
  measuredAt: timestamp.nullable(),
}), zod.strictObject({ version: zod.literal(1), status: zod.literal("moved"), until: museCooldownUntilSchema })]);
const containerMark = zod.strictObject({ containerId: zod.string(), startedAt: zod.string(), account: zod.string() });
/** The gateway machine's own file. Accounts are keyed by a hash of the balancer's file name, which can hold an address. */
export const googleLimitsFileSchema = zod.strictObject({
  version: zod.literal(1),
  accounts: zod.record(zod.string(), zod.strictObject({
    askedAt: timestamp, reading: zod.strictObject({ measuredAt: timestamp, fiveHour: storedShare, weekly: storedShare }).nullable(),
  })),
  pending: containerMark.nullable(),
  refusal: containerMark.nullable(),
});
export type GoogleLimitsFile = zod.infer<typeof googleLimitsFileSchema>;
export const GOOGLE_COOLDOWNS_FILE = "google-cooldowns.json";
const cooldownMark = zod.strictObject({
  slot: zod.string().regex(/^[0-9a-f]{64}$/u),
  retryAt: timestamp.nullable(),
  untilMs: zod.int().nonnegative(),
  firstSeenAt: timestamp,
  clearedAt: timestamp.nullable(),
  status: zod.enum(["seen", "pending", "cleared", "failed"]),
});
export type GoogleCooldownMark = zod.infer<typeof cooldownMark>;
/** Separate from google-limits.json so an older release still parses that strict file on rollback. */
export const googleCooldownsFileSchema = zod.strictObject({
  version: zod.literal(1),
  accounts: zod.record(zod.string(), zod.array(cooldownMark)),
});
export type GoogleCooldownsFile = zod.infer<typeof googleCooldownsFileSchema>;
const key = zod.strictObject({
  fingerprint: zod.string().regex(/^[0-9a-f]{64}$/u),
  state: zod.enum(["active", "pending", "refreshing", "error", "disabled", "unavailable"]).nullable(),
  counts,
});
function list<Row>(row: zod.ZodType<Row>) {
  return zod.discriminatedUnion("status", [
    zod.strictObject({ status: zod.literal("read"), rows: zod.array(row).max(MAX_GEMINI_USAGE_ROWS) }),
    zod.strictObject({ status: zod.literal("not-read"), reason: failure }),
  ]);
}
export const GEMINI_PAUSED_MODEL_FAMILIES = ["neon", "hydrogen", "helium", "flash"] as const;
const pausedModel = zod.strictObject({ family: zod.enum(GEMINI_PAUSED_MODEL_FAMILIES), until: timestamp.nullable() });
export const GEMINI_FAMILY_NAMES = {
  neon: "Neon", hydrogen: "Hydrogen", helium: "Helium", flash: "Flash",
} as const satisfies Readonly<Record<(typeof GEMINI_PAUSED_MODEL_FAMILIES)[number], string>>;
export const geminiListsShape = {
  accounts: list(accountReading), keys: list(key),
  pausedModels: zod.array(pausedModel).max(GEMINI_PAUSED_MODEL_FAMILIES.length).optional(),
};

/** A reading older than this reads as old, on the host. */
export const GEMINI_STALE_MS = 180_000;
const notRead = zod.enum([...failure.options, "reading", "unsupported", "read-failed"]);
/** Each half of the host's reading has its own time, so one that fails neither drops nor renews the other. */
function half<Row>(row: zod.ZodType<Row>) {
  return zod.discriminatedUnion("status", [
    zod.strictObject({ status: zod.literal("read"), rows: zod.array(row).max(MAX_GEMINI_USAGE_ROWS), readAt: timestamp, stale: zod.boolean() }),
    zod.strictObject({ status: zod.literal("not-read"), reason: notRead }),
  ]);
}

export const geminiUsageSchema = zod.discriminatedUnion("status", [
  zod.strictObject({ status: zod.literal("available"), accounts: half(accountUsageRow), keys: half(key),
    pausedModels: zod.array(pausedModel).max(GEMINI_PAUSED_MODEL_FAMILIES.length).optional(), limitsReading: zod.literal(true).optional() }),
  zod.strictObject({ status: zod.literal("unavailable"), reason: notRead, limitsReading: zod.literal(true).optional() }),
  zod.strictObject({ status: zod.literal("not-installed") }),
]);

/** Whether the host is still settling a Gemini limits read for this snapshot. */
export function isGeminiLimitsReading(gemini: GeminiUsage | undefined): boolean {
  return gemini !== undefined && gemini.status !== "not-installed" && gemini.limitsReading === true;
}

export type GeminiUsage = zod.infer<typeof geminiUsageSchema>;
export type GeminiAccountUsage = zod.infer<typeof accountUsageRow>;
export type GeminiAccountReading = zod.infer<typeof accountReading>;
export type GeminiReadingWindow = zod.infer<typeof readingWindow>;
export type GeminiUsageWindow = zod.infer<typeof usageWindow>;
export type GeminiKeyUsage = zod.infer<typeof key>;
export type GeminiPausedModel = zod.infer<typeof pausedModel>;
export type GeminiLists = zod.infer<zod.ZodObject<typeof geminiListsShape>>;
