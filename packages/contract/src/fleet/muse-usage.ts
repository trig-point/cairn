import { z as zod } from "zod";
import { planeWindowSchema, usageTimestampSchema } from "./usage-window.ts";

/** The one owner of how often the plan is read; an older reading is stale. */
export const MUSE_READ_EVERY_MS = 30 * 60_000;

// The tier is the program's own text: bounded, printable, and never an address.
const tier = zod.string().min(1).max(80).regex(/^[^\p{C}\p{Zl}\p{Zp}@]+$/u);
const window = zod.strictObject({ percentUsed: zod.number().min(0).max(100), resetAt: usageTimestampSchema });
const failure = zod.enum(["not-installed", "signed-out", "failed"]);

/** What a machine answers: never an account, and never the program's words. */
export const museReadingSchema = zod.discriminatedUnion("status", [
  zod.strictObject({ status: zod.literal("read"), tier, measuredAt: usageTimestampSchema, fiveHour: window, weekly: window }),
  zod.strictObject({ status: zod.literal("unavailable"), reason: failure }),
]);

export const museUsageSchema = zod.discriminatedUnion("status", [
  zod.strictObject({
    status: zod.literal("read"), tier, machine: zod.string().min(1).max(256), measuredAt: usageTimestampSchema,
    stale: zod.boolean(), fiveHour: planeWindowSchema, weekly: planeWindowSchema,
  }),
  zod.strictObject({ status: zod.literal("unavailable"), reason: zod.enum([...failure.options, "reading", "no-machine"]) }),
]);

export type MuseReading = zod.infer<typeof museReadingSchema>;
export type MuseUsage = zod.infer<typeof museUsageSchema>;
