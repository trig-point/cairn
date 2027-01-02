import { z as zod } from "zod";
import { PAID_KEY_PREFIX } from "../provider-keys.ts";
import { accountPlanSchema } from "./account-plan.ts";
import { geminiUsageSchema, museUsageSchema } from "./gemini-usage.ts";

export const PROVIDER_USAGE_VERSION = 2;
export const MAX_PROVIDER_USAGE_ACCOUNTS = 256;
export const MAX_PROVIDER_USAGE_BYTES = 256 * 1024;
export const MAX_USAGE_SNAPSHOT_BYTES = 2 * MAX_PROVIDER_USAGE_BYTES + 256 * 1024;
/** The switched-off API-key row that keeps a TeamClaude with no account running. No list shows it. */
export const TEAMCLAUDE_PLACEHOLDER_ACCOUNT = "cairn-placeholder";
/** The name alone does not make a row the placeholder: a person's own account may carry it. */
export function isPlaceholderAccount(account: Record<string, unknown>): boolean {
  return account.name === TEAMCLAUDE_PLACEHOLDER_ACCOUNT && account.type === "apikey" && account.disabled === true;
}
/** An API key billed per use: nothing that counts subscriptions reads its row, switched on or off. */
export function isPaidKeyAccount(account: Record<string, unknown>): boolean {
  return account.type === "apikey" && typeof account.name === "string" && account.name.startsWith(PAID_KEY_PREFIX)
    // A company account has an upstream of its own, whatever its name.
    && !account.upstream;
}
/** TeamClaude's container has no Cairn modules, so pass the predicates and their constants together. */
export const TEAMCLAUDE_ACCOUNT_PREDICATES_SCRIPT = [
  `const TEAMCLAUDE_PLACEHOLDER_ACCOUNT = ${JSON.stringify(TEAMCLAUDE_PLACEHOLDER_ACCOUNT)};`,
  `const PAID_KEY_PREFIX = ${JSON.stringify(PAID_KEY_PREFIX)};`,
  isPlaceholderAccount.toString(),
  isPaidKeyAccount.toString(),
].join("\n");
export const MAX_USAGE_FRESHNESS_MS = 180_000;
/** A window measured longer ago than this no longer describes the account. */
export const MAX_USAGE_MEASUREMENT_AGE_MS = 15 * 60_000;

const MAX_DISPLAY_LABEL_CHARACTERS = 80;
const MAX_MEASUREMENT_SKEW_MS = 30_000;
const encoder = new TextEncoder();

const providerSchema = zod.enum(["claude", "codex"]);
const timestampSchema = zod.iso.datetime({ precision: 3 }).length(24);
const displayLabelSchema = zod.string().min(1).max(2 * MAX_DISPLAY_LABEL_CHARACTERS).refine((label) => {
  if (label.trim() !== label || /[@\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(label)) return false;
  let characters = 0;
  for (let offset = 0; offset < label.length; characters += 1) {
    const unit = label.charCodeAt(offset);
    offset += unit >= 0xD800 && unit <= 0xDBFF ? 2 : 1;
  }
  return characters <= MAX_DISPLAY_LABEL_CHARACTERS;
}).nullable();

function positiveZero(value: number): number {
  return value === 0 ? 0 : value;
}

const measurementSchema = zod.strictObject({
  status: zod.literal("available"),
  percentUsed: zod.number().min(0).max(100).transform(positiveZero),
  resetAt: timestampSchema.nullable(),
  measuredAt: timestampSchema.nullable(),
});
const unavailableWindowSchema = zod.strictObject({ status: zod.literal("unavailable") });
const sourceWindowSchema = zod.discriminatedUnion("status", [measurementSchema, unavailableWindowSchema]);
const planeWindowSchema = zod.discriminatedUnion("status", [
  measurementSchema.extend({ stale: zod.boolean() }),
  unavailableWindowSchema,
]);

const accountStateSchema = zod.enum(["active", "sign-in-required", "refused", "off", "unknown"]);

const accountSchema = zod.strictObject({
  resetAccountId: zod.string().regex(/^[a-f0-9]{64}$/u).optional(),
  provider: providerSchema,
  displayLabel: displayLabelSchema,
  observedAt: timestampSchema,
  accountState: accountStateSchema,
  plan: accountPlanSchema.optional(),
  fiveHour: sourceWindowSchema,
  weekly: sourceWindowSchema,
});
const planeAccountSchema = accountSchema.extend({
  fiveHour: planeWindowSchema,
  weekly: planeWindowSchema,
});

function boundedAccounts<Row>(row: zod.ZodType<Row>) {
  return zod.custom<unknown[]>((accounts) => Array.isArray(accounts) && accounts.length <= MAX_PROVIDER_USAGE_ACCOUNTS)
    .pipe(zod.array(row));
}

const readFailureSchema = zod.enum(["read-failed", "authentication-failed", "invalid-inventory", "too-large"]);
const providerFailureSchema = zod.enum([
  ...readFailureSchema.options,
  "waiting-for-observation",
  "reader-disabled",
  "disconnected",
  "incompatible",
  "revoked",
  "invalid-update",
  "stale",
]);

const updateHeader = {
  version: zod.literal(PROVIDER_USAGE_VERSION),
  provider: providerSchema,
};
const providerUsageUpdateSchema = zod.discriminatedUnion("status", [
  zod.strictObject({
    ...updateHeader,
    status: zod.literal("available"),
    observedAt: timestampSchema,
    accounts: boundedAccounts(accountSchema),
  }),
  zod.strictObject({ ...updateHeader, status: zod.literal("unavailable"), reason: readFailureSchema }),
]).refine((update) => update.status !== "available" || validInventory(update.provider, update))
  .refine((update) => fitsJsonBudget(JSON.stringify(update), MAX_PROVIDER_USAGE_BYTES));

const providerStateSchema = zod.discriminatedUnion("status", [
  zod.strictObject({
    status: zod.literal("fresh"),
    observedAt: timestampSchema,
    accounts: boundedAccounts(planeAccountSchema),
  }),
  zod.strictObject({
    status: zod.literal("unavailable"),
    reason: providerFailureSchema,
    lastObservedAt: timestampSchema.nullable(),
  }),
  zod.strictObject({ status: zod.literal("unconfigured") }),
]).refine((state) => fitsJsonBudget(JSON.stringify(state), MAX_PROVIDER_USAGE_BYTES));

export const RESET_NEWS_SOURCES = {
  si: { name: "SI Resets", url: "https://si-resets.com/" },
  when: { name: "WhenAIReset", url: "https://whenaireset.com/" },
  posts: { name: "SocialData", url: "https://socialdata.tools/" },
};
export const RESET_PROVIDER_NAMES: Record<ResetProvider, string> = {
  claude: "Claude", codex: "Codex", gemini: "Gemini", musecode: "Muse Code",
};
const resetProviderSchema = zod.enum(["claude", "codex", "gemini", "musecode"]);
export type ResetProvider = zod.infer<typeof resetProviderSchema>;
const resetNewsSchema = zod.strictObject({
  si: zod.enum(["read", "unread"]),
  when: zod.enum(["read", "unread"]),
  posts: zod.enum(["read", "incomplete", "unread", "unpaid", "refused"]).optional(),
  announced: zod.array(resetProviderSchema).max(resetProviderSchema.options.length),
});
export type ResetNewsStatus = zod.infer<typeof resetNewsSchema>;

export function resetNewsText(news: ResetNewsStatus): string {
  if (news.posts === undefined && news.si === "unread" && news.when === "unread") return "Reset news not read";

  const anyRead = news.si === "read" || news.when === "read" || news.posts === "read" || news.posts === "incomplete";
  const parts = [news.announced.length > 0
    ? `${news.announced.map(provider => RESET_PROVIDER_NAMES[provider]).join(", ")} reset announced`
    : anyRead ? "Reset news read" : "Reset news not read"];
  const showUnread = anyRead || news.announced.length > 0;
  if (showUnread && news.si === "unread") parts.push("SI Resets not read");
  if (showUnread && news.when === "unread") parts.push("WhenAIReset not read");
  if (news.posts !== undefined && news.posts !== "read") parts.push(`SocialData ${news.posts === "unread" ? "not read" : news.posts}`);
  return parts.join(" · ");
}

const usageSnapshotSchema = zod.strictObject({
  version: zod.literal(PROVIDER_USAGE_VERSION),
  evaluatedAt: timestampSchema,
  nextFreshnessInMs: zod.int().min(0).max(MAX_USAGE_FRESHNESS_MS).transform(positiveZero).nullable(),
  providers: zod.strictObject({ claude: providerStateSchema, codex: providerStateSchema }),
  gemini: geminiUsageSchema.optional(),
  muse: museUsageSchema.optional(),
  resetNews: resetNewsSchema.optional(),
}).refine(({ providers: { claude, codex }, nextFreshnessInMs }) => {
  const claudeFresh = claude.status === "fresh";
  const codexFresh = codex.status === "fresh";
  return (nextFreshnessInMs !== null) === (claudeFresh || codexFresh)
    && (!claudeFresh || validInventory("claude", claude))
    && (!codexFresh || validInventory("codex", codex));
}).refine((snapshot) => fitsJsonBudget(JSON.stringify(snapshot), MAX_USAGE_SNAPSHOT_BYTES));

export type UsageProvider = zod.infer<typeof providerSchema>;
export type ProviderAccountState = zod.infer<typeof accountStateSchema>;
export type ProviderUsageWindow = zod.infer<typeof sourceWindowSchema>;
export type PlaneUsageWindow = zod.infer<typeof planeWindowSchema>;
export type ProviderUsageAccount = zod.infer<typeof accountSchema>;
export type ProviderUsageUpdate = zod.infer<typeof providerUsageUpdateSchema>;
export type UsageProviderState = zod.infer<typeof providerStateSchema>;
export type UsageSnapshot = zod.infer<typeof usageSnapshotSchema>;

function validInventory(
  provider: UsageProvider,
  inventory: { observedAt: string; accounts: readonly ProviderUsageAccount[] },
): boolean {
  const latestMeasurement = Date.parse(inventory.observedAt) + MAX_MEASUREMENT_SKEW_MS;
  return inventory.accounts.every((account) =>
    account.provider === provider
    && account.observedAt === inventory.observedAt
    && validMeasurement(account.fiveHour, latestMeasurement)
    && validMeasurement(account.weekly, latestMeasurement));
}

function validMeasurement(window: ProviderUsageWindow, latestMeasurement: number): boolean {
  return window.status === "unavailable" || window.measuredAt === null || Date.parse(window.measuredAt) <= latestMeasurement;
}

function fitsJsonBudget(text: string, maximumBytes: number): boolean {
  return text.length <= maximumBytes && encoder.encode(text).byteLength <= maximumBytes;
}

function parse<Value>(value: unknown, schema: zod.ZodType<Value>): Value | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function encode<Value>(value: unknown, schema: zod.ZodType<Value>): string | undefined {
  const parsed = parse(value, schema);
  return parsed === undefined ? undefined : JSON.stringify(parsed);
}

function decode<Value>(text: unknown, maximumBytes: number, schema: zod.ZodType<Value>): Value | undefined {
  if (typeof text !== "string" || !fitsJsonBudget(text, maximumBytes)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parse(value, schema);
}

export function parseProviderUsageUpdate(value: unknown): ProviderUsageUpdate | undefined {
  return parse(value, providerUsageUpdateSchema);
}

export function encodeProviderUsageUpdate(value: unknown): string | undefined {
  return encode(value, providerUsageUpdateSchema);
}

export function decodeProviderUsageUpdate(text: unknown): ProviderUsageUpdate | undefined {
  return decode(text, MAX_PROVIDER_USAGE_BYTES, providerUsageUpdateSchema);
}

export function parseUsageSnapshot(value: unknown): UsageSnapshot | undefined {
  return parse(value, usageSnapshotSchema);
}

export function encodeUsageSnapshot(value: unknown, maximumBytes = MAX_USAGE_SNAPSHOT_BYTES): string | undefined {
  const encoded = encode(value, usageSnapshotSchema);
  return encoded !== undefined && fitsJsonBudget(encoded, maximumBytes) ? encoded : undefined;
}

export function decodeUsageSnapshot(text: unknown): UsageSnapshot | undefined {
  return decode(text, MAX_USAGE_SNAPSHOT_BYTES, usageSnapshotSchema);
}
