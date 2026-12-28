import { z as zod } from "zod";

export const usageTimestampSchema = zod.iso.datetime({ precision: 3 }).length(24);

export const measurementSchema = zod.strictObject({
  status: zod.literal("available"),
  percentUsed: zod.number().min(0).max(100).transform((value) => value === 0 ? 0 : value),
  resetAt: usageTimestampSchema.nullable(),
  measuredAt: usageTimestampSchema.nullable(),
});
export const unavailableWindowSchema = zod.strictObject({ status: zod.literal("unavailable") });
export const planeWindowSchema = zod.discriminatedUnion("status", [
  measurementSchema.extend({ stale: zod.boolean() }),
  unavailableWindowSchema,
]);
