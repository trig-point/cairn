/**
 * What the responsive session's measurement has to contain before its latency means anything. Both
 * S3 stages read their quiet leg through here, because a stage that only checks the ceiling accepts
 * the one reading it must never accept: no delivery at all.
 */
export type QuietDeliveryReading = Readonly<{ gaps: readonly number[]; frames: number }>;

export type QuietDeliveryBounds = Readonly<{
  minimumFrames: number;
  heartbeatPeriodMs: number;
  ceilingMs: number;
}>;

export class QuietDeliveryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "QuietDeliveryError";
  }
}

/**
 * Returns the added latency the reading supports, or refuses the reading. An empty gap list makes
 * the maximum negative infinity, which passes any ceiling while proving the session was silent.
 */
export function acceptedQuietLatencyMs(
  stage: string,
  reading: QuietDeliveryReading,
  bounds: QuietDeliveryBounds,
): number {
  if (reading.frames < bounds.minimumFrames) {
    throw new QuietDeliveryError(
      `${stage}: the responsive session delivered ${reading.frames} frames through its window, under the ${bounds.minimumFrames} it must`,
    );
  }
  if (reading.gaps.length === 0) {
    throw new QuietDeliveryError(
      `${stage}: the responsive session produced no arrival gaps, so it has no measurable latency`,
    );
  }
  const addedLatencyMs = Math.max(...reading.gaps) - bounds.heartbeatPeriodMs;
  if (!Number.isFinite(addedLatencyMs)) {
    throw new QuietDeliveryError(
      `${stage}: the responsive session's added latency is not a finite number: ${addedLatencyMs}`,
    );
  }
  if (addedLatencyMs > bounds.ceilingMs) {
    throw new QuietDeliveryError(
      `${stage}: the responsive session's ${addedLatencyMs} ms of added latency crossed the ${bounds.ceilingMs} ms ceiling`,
    );
  }
  return addedLatencyMs;
}
