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
const account = zod.strictObject({
  state: zod.enum(["active", "paused", "sign-in-required", "refused", "off", "unknown"]),
  pausedUntil: timestamp.nullable(),
  counts,
});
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
export const geminiListsShape = { accounts: list(account), keys: list(key) };

export const geminiUsageSchema = zod.discriminatedUnion("status", [
  zod.strictObject({ status: zod.literal("available"), readAt: timestamp, stale: zod.boolean(), ...geminiListsShape }),
  zod.strictObject({
    status: zod.literal("unavailable"),
    reason: zod.enum([...failure.options, "reading", "unsupported", "read-failed"]),
  }),
  zod.strictObject({ status: zod.literal("not-installed") }),
]);

export type GeminiUsage = zod.infer<typeof geminiUsageSchema>;
export type GeminiAccountUsage = zod.infer<typeof account>;
export type GeminiKeyUsage = zod.infer<typeof key>;
export type GeminiLists = Pick<Extract<GeminiUsage, { status: "available" }>, "accounts" | "keys">;
