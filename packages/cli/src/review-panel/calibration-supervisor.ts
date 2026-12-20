import { setTimeout as delay } from "node:timers/promises";
import type { ReviewAdmission } from "@cairn/critic-harness";

export async function superviseReviewCalibration(
  admission: ReviewAdmission, step: string, stop: AbortSignal, safe: (signal: AbortSignal) => boolean | Promise<boolean>,
): Promise<{ stoppedBy: "requested" | "safety" | "expiry" | "monitor failure"; drainedAt: number; monitorFailure?: string }> {
  let stoppedBy: "requested" | "safety" | "expiry" | "monitor failure" = "requested";
  let monitorFailure: string | undefined;
  try {
    while (!stop.aborted) {
      const sample = new AbortController();
      const signal = AbortSignal.any([stop, sample.signal]);
      const healthy = await Promise.race([safe(signal), delay(2_500, false, { signal })])
        .finally(() => sample.abort());
      if (!healthy) { stoppedBy = "safety"; break; }
      if (!admission.renewCalibration(step)) { stoppedBy = "expiry"; break; }
      admission.observeCalibration(step, false);
      await delay(250, undefined, { signal: stop });
    }
  } catch (error) {
    if (!stop.aborted) {
      stoppedBy = "monitor failure";
      monitorFailure = error instanceof Error ? error.message : "Unknown monitor error";
    }
  }
  admission.stopCalibration(step);
  const drain = AbortSignal.timeout(10_000);
  while (!admission.observeCalibration(step, true)) await delay(250, undefined, { signal: drain });
  const drainedAt = admission.markCalibrationDrained(step);
  return { stoppedBy, drainedAt, ...(monitorFailure !== undefined && { monitorFailure }) };
}
