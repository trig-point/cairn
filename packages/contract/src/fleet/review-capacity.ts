import { z as zod } from "zod";

export const REVIEW_ACTIVITY_FRESHNESS_MS = 30_000;

const revisionSchema = zod.int().nonnegative();
const timestampSchema = zod.int().nonnegative().max(8_640_000_000_000_000);
const versionSchema = zod.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
const profileSchema = zod.strictObject({
  workloadVersion: versionSchema,
  rosterVersion: versionSchema,
});
const measurementSchema = profileSchema.extend({
  maxConcurrentPanels: zod.int().nonnegative(),
  minStartSpacingMs: zod.int().nonnegative(),
  measuredAt: timestampSchema,
  expiresAt: timestampSchema,
  evidenceRef: zod.string().regex(/^[0-9a-f]{64}$/u),
});
const activitySchema = zod.strictObject({
  activePanelCount: zod.int().nonnegative(),
  observedAt: timestampSchema,
});
const calibrationUpdateSchema = zod.strictObject({
  revision: revisionSchema,
  profile: profileSchema.nullable(),
  measurement: measurementSchema.nullable().optional(),
});
const activityUpdateSchema = zod.strictObject({
  revision: revisionSchema,
  observation: activitySchema.nullable(),
});
const sampleEnvelope = zod.strictObject({ calibration: zod.unknown().optional(), activity: zod.unknown().optional() });
const revisionEnvelope = zod.object({ revision: revisionSchema });
const receiptSchema = zod.strictObject({
  calibrationRevision: revisionSchema.optional(),
  activityRevision: revisionSchema.optional(),
});

export type ReviewCapacityProfile = Readonly<zod.infer<typeof profileSchema>>;
export type ReviewCalibration = Readonly<zod.infer<typeof measurementSchema>>;
export type ReviewActivity = Readonly<zod.infer<typeof activitySchema>>;
export type ReviewCapacitySample = Readonly<{
  calibration?: Readonly<zod.infer<typeof calibrationUpdateSchema>>;
  activity?: Readonly<zod.infer<typeof activityUpdateSchema>>;
}>;
type RevisionOnly = Readonly<{ revision: number }>;
export type ReviewCapacityWireSample = Readonly<{
  [Source in keyof ReviewCapacitySample]: ReviewCapacitySample[Source] | RevisionOnly;
}>;
export type ReviewCapacityReceipt = Readonly<zod.infer<typeof receiptSchema>>;

type OrderedUpdate<TValue> = Readonly<{ kind: "valid"; value: TValue }> |
  Readonly<{ kind: "invalid"; revision: number }>;
export type ReviewCapacityUpdate = Readonly<{
  calibration?: OrderedUpdate<NonNullable<ReviewCapacitySample["calibration"]>>;
  activity?: OrderedUpdate<NonNullable<ReviewCapacitySample["activity"]>>;
}>;

export function isReviewCapacityNonce(nonce: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(nonce);
}

function orderedUpdate<TValue>(raw: unknown, schema: zod.ZodType<TValue>): OrderedUpdate<TValue> | undefined {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { kind: "valid", value: parsed.data };
  const ordered = revisionEnvelope.safeParse(raw);
  return ordered.success ? { kind: "invalid", revision: ordered.data.revision } : undefined;
}

export function parseReviewCapacityUpdate(raw: unknown, onDropped?: (fields: readonly string[]) => void): ReviewCapacityUpdate | undefined {
  const envelope = sampleEnvelope.safeParse(raw);
  if (!envelope.success) {
    if (raw !== undefined) onDropped?.(["reviewCapacity: invalid sample"]);
    return undefined;
  }
  const calibration = orderedUpdate(envelope.data.calibration, calibrationUpdateSchema);
  const activity = orderedUpdate(envelope.data.activity, activityUpdateSchema);
  if (envelope.data.calibration !== undefined && calibration?.kind !== "valid") onDropped?.(["reviewCapacity: invalid calibration"]);
  if (envelope.data.activity !== undefined && activity?.kind !== "valid") onDropped?.(["reviewCapacity: invalid activity"]);
  if (calibration === undefined && activity === undefined) return undefined;
  return {
    ...(calibration === undefined ? {} : { calibration }),
    ...(activity === undefined ? {} : { activity }),
  };
}

function sourceForWire<TValue extends RevisionOnly>(source?: OrderedUpdate<TValue>): TValue | RevisionOnly | undefined {
  if (source === undefined) return undefined;
  return source.kind === "valid" ? source.value : { revision: source.revision };
}

export function reviewCapacitySampleForWire(raw: unknown): ReviewCapacityWireSample | undefined {
  const update = parseReviewCapacityUpdate(raw);
  const calibration = sourceForWire(update?.calibration);
  const activity = sourceForWire(update?.activity);
  if (calibration === undefined && activity === undefined) return undefined;
  return {
    ...(calibration === undefined ? {} : { calibration }),
    ...(activity === undefined ? {} : { activity }),
  };
}

export function parseReviewCapacityReceipt(raw: unknown): ReviewCapacityReceipt | undefined {
  const receipt = receiptSchema.safeParse(raw);
  if (!receipt.success || (receipt.data.calibrationRevision === undefined && receipt.data.activityRevision === undefined)) {
    return undefined;
  }
  return receipt.data;
}
