import {
  REVIEW_ACTIVITY_FRESHNESS_MS,
  type ReviewActivity,
  type ReviewCalibration,
  type ReviewCapacityProfile,
  type ReviewCapacityReceipt,
  type ReviewCapacityUpdate,
} from "@cairn/contract/fleet";

type ClockReading = Readonly<{ wallMs: number; monotonicMs: number }>;
export type ReviewCapacityClock = () => ClockReading;
type ReceiverTime = ClockReading & Readonly<{ expiryWallMs: number }>;

export function reviewCapacityClock(clock: ReviewCapacityClock): () => ReceiverTime {
  const initial = clock();
  let wallOffset = initial.wallMs - initial.monotonicMs;
  return () => {
    const now = clock();
    // A resent observation must keep its expiry when the receiver's wall clock moves back.
    wallOffset = Math.max(wallOffset, now.wallMs - now.monotonicMs);
    return { ...now, expiryWallMs: wallOffset + now.monotonicMs };
  };
}

type Unknown = Readonly<{
  kind: "unknown";
  reason: "disconnected" | "awaiting-sample" | "withdrawn" | "invalid" | "future" | "expired" | "incompatible-profile";
}>;
type Current<TValue> = Readonly<{ kind: "current"; value: TValue; receivedAt: number }>;
type Timed<TValue> = Current<TValue> & Readonly<{ deadline: number }>;
type Stored<TValue> = Timed<TValue> | Unknown;

export type ReviewCapacityReading = Readonly<{
  calibration: Current<ReviewCalibration> | Unknown;
  activity: Current<ReviewActivity> | Unknown;
  lastCalibration?: Current<ReviewCalibration>;
}>;

function unknown(reason: Unknown["reason"]): Unknown {
  return { kind: "unknown", reason };
}

export function visibleReviewCalibration(
  calibration: Current<ReviewCalibration> | undefined,
  now: ReceiverTime,
): Current<ReviewCalibration> | undefined {
  return calibration !== undefined && calibration.value.expiresAt > now.expiryWallMs ? calibration : undefined;
}

export function disconnectedReviewCapacity(lastCalibration?: Current<ReviewCalibration>): ReviewCapacityReading {
  return {
    calibration: unknown("disconnected"),
    activity: unknown("disconnected"),
    ...(lastCalibration === undefined ? {} : { lastCalibration }),
  };
}

type ReportedReviewValue = Unknown | Readonly<{
  kind: "current";
  value: number;
  observedAt: number;
  receivedAt: number;
  expiresAt: number;
}>;

export type ReviewCapacityReport = Readonly<{
  source: "review-service";
  maxConcurrentPanels: ReportedReviewValue;
  minStartSpacingMs: ReportedReviewValue;
  activePanelCount: ReportedReviewValue;
}>;

function reportCalibration(calibration: ReviewCapacityReading["calibration"]):
  Pick<ReviewCapacityReport, "maxConcurrentPanels" | "minStartSpacingMs"> {
  if (calibration.kind === "unknown") {
    return { maxConcurrentPanels: calibration, minStartSpacingMs: calibration };
  }
  const timing = {
    kind: calibration.kind,
    observedAt: calibration.value.measuredAt,
    receivedAt: calibration.receivedAt,
    expiresAt: calibration.value.expiresAt,
  };
  return {
    maxConcurrentPanels: { ...timing, value: calibration.value.maxConcurrentPanels },
    minStartSpacingMs: { ...timing, value: calibration.value.minStartSpacingMs },
  };
}

export function reportReviewCapacity(reading: ReviewCapacityReading = disconnectedReviewCapacity()): ReviewCapacityReport {
  const { calibration, activity } = reading;
  return {
    source: "review-service",
    ...reportCalibration(calibration),
    activePanelCount: activity.kind === "current" ? {
      kind: activity.kind,
      value: activity.value.activePanelCount,
      observedAt: activity.value.observedAt,
      receivedAt: activity.receivedAt,
      expiresAt: activity.value.observedAt + REVIEW_ACTIVITY_FRESHNESS_MS,
    } : activity,
  };
}

function timed<TValue>(value: TValue, now: ClockReading, remainingMs: number): Timed<TValue> {
  return { kind: "current", value, receivedAt: now.wallMs, deadline: now.monotonicMs + remainingMs };
}

function reading<TValue>(stored: Stored<TValue>): Current<TValue> | Unknown {
  return stored.kind === "unknown" ? stored : currentReading(stored);
}

function currentReading<TValue>(stored: Timed<TValue>): Current<TValue> {
  return { kind: "current", value: stored.value, receivedAt: stored.receivedAt };
}

export class ReviewCapacityReadings {
  private readonly clock: () => ReceiverTime;
  private lastKnownCalibration: Current<ReviewCalibration> | undefined;
  private calibrationRevision = -1;
  private activityRevision = -1;
  private profile: ReviewCapacityProfile | null = null;
  private calibration: Stored<ReviewCalibration> = unknown("awaiting-sample");
  private activity: Stored<ReviewActivity> = unknown("awaiting-sample");

  public constructor(
    clock: () => ReceiverTime,
    lastCalibration?: Current<ReviewCalibration>,
  ) {
    this.clock = clock;
    this.lastKnownCalibration = lastCalibration;
  }

  public get lastCalibration(): Current<ReviewCalibration> | undefined {
    return visibleReviewCalibration(this.lastKnownCalibration, this.clock());
  }

  public receive(update: ReviewCapacityUpdate): ReviewCapacityReceipt | undefined {
    const now = this.clock();
    const calibrationRevision = this.receiveCalibration(update.calibration, now);
    const activityRevision = this.receiveActivity(update.activity, now);
    if (calibrationRevision === undefined && activityRevision === undefined) return undefined;
    return {
      ...(calibrationRevision === undefined ? {} : { calibrationRevision }),
      ...(activityRevision === undefined ? {} : { activityRevision }),
    };
  }

  public read(): ReviewCapacityReading {
    const now = this.clock();
    this.checkCalibration(now);
    if (this.activity.kind === "current" && now.monotonicMs >= this.activity.deadline) {
      this.activity = unknown("expired");
    }
    return {
      calibration: reading(this.calibration),
      activity: reading(this.activity),
      ...this.diagnosticCalibration(now),
    };
  }

  private receiveCalibration(update: ReviewCapacityUpdate["calibration"], now: ReceiverTime): number | undefined {
    if (update === undefined) return undefined;
    const revision = update.kind === "valid" ? update.value.revision : update.revision;
    if (revision <= this.calibrationRevision) return undefined;
    this.calibrationRevision = revision;
    if (update.kind === "invalid") {
      this.profile = null;
      this.calibration = unknown("invalid");
      return undefined;
    }
    const { profile, measurement } = update.value;
    this.profile = profile;
    if (measurement === null) {
      this.calibration = unknown("withdrawn");
      this.lastKnownCalibration = undefined;
      return revision;
    }
    if (measurement === undefined) {
      this.checkCalibration(now);
      return revision;
    }
    if (measurement.measuredAt > now.wallMs) {
      this.calibration = unknown("future");
      return undefined;
    }
    if (measurement.expiresAt <= now.expiryWallMs) {
      this.calibration = unknown("expired");
      return undefined;
    }
    const accepted = timed(measurement, now, measurement.expiresAt - now.expiryWallMs);
    this.calibration = accepted;
    if (!this.checkCalibration(now)) return undefined;
    this.lastKnownCalibration = currentReading(accepted);
    return revision;
  }

  private checkCalibration(now: ReceiverTime): boolean {
    if (this.calibration.kind !== "current") return false;
    const { value, deadline } = this.calibration;
    if (now.expiryWallMs >= value.expiresAt || now.monotonicMs >= deadline) {
      this.calibration = unknown("expired");
    } else if (this.profile === null || this.profile.workloadVersion !== value.workloadVersion
      || this.profile.rosterVersion !== value.rosterVersion) {
      this.calibration = unknown("incompatible-profile");
    } else {
      return true;
    }
    return false;
  }

  private diagnosticCalibration(now: ReceiverTime): Pick<ReviewCapacityReading, "lastCalibration"> {
    const lastCalibration = visibleReviewCalibration(this.lastKnownCalibration, now);
    return this.calibration.kind === "unknown" && lastCalibration !== undefined ? { lastCalibration } : {};
  }

  private receiveActivity(update: ReviewCapacityUpdate["activity"], now: ReceiverTime): number | undefined {
    if (update === undefined) return undefined;
    const revision = update.kind === "valid" ? update.value.revision : update.revision;
    if (revision <= this.activityRevision) return undefined;
    this.activityRevision = revision;
    if (update.kind === "invalid") {
      this.activity = unknown("invalid");
      return undefined;
    }
    const { observation } = update.value;
    if (observation === null) {
      this.activity = unknown("withdrawn");
      return revision;
    }
    const ageAtArrival = now.expiryWallMs - observation.observedAt;
    if (observation.observedAt > now.wallMs) {
      this.activity = unknown("future");
      return undefined;
    }
    if (ageAtArrival >= REVIEW_ACTIVITY_FRESHNESS_MS) {
      this.activity = unknown("expired");
      return undefined;
    }
    this.activity = timed(observation, now, REVIEW_ACTIVITY_FRESHNESS_MS - ageAtArrival);
    return revision;
  }
}
