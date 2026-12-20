import { z } from "zod";

export const MAX_LANE_EVIDENCE_BYTES = 1024 * 1024;
const laneDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const runtimeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,127}$/u);
const runtimeIdentity = z.strictObject({ version: runtimeToken, route: laneDigestSchema, model: runtimeToken });
const observation = z.strictObject({
  fingerprint: laneDigestSchema,
  cpuCount: z.number().int().positive(),
  claude: runtimeIdentity,
  codex: runtimeIdentity,
});

export type LaneCalibrationObservation = Readonly<z.infer<typeof observation>>;

const sample = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unavailable") }),
  z.strictObject({
    kind: z.literal("evidence"),
    digest: laneDigestSchema,
    observation,
    body: z.string().max(MAX_LANE_EVIDENCE_BYTES).optional(),
  }),
]);
export type LaneCalibrationSample = Readonly<z.infer<typeof sample>>;

export function parseLaneCalibrationSample(raw: unknown): LaneCalibrationSample | undefined {
  const parsed = sample.safeParse(raw);
  if (!parsed.success) return undefined;
  if (parsed.data.kind === "evidence" && parsed.data.body !== undefined &&
    new TextEncoder().encode(parsed.data.body).length > MAX_LANE_EVIDENCE_BYTES) return undefined;
  return parsed.data;
}

export const laneCalibrationReceiptSchema = z.strictObject({
  digest: laneDigestSchema,
  outcome: z.enum(["accepted", "retry", "rejected"]),
});
export type LaneCalibrationReceipt = Readonly<z.infer<typeof laneCalibrationReceiptSchema>>;
