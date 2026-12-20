import {
  laneCalibrationClockSkewMs, laneCalibrationMismatch, laneEvidenceBody, laneEvidenceDigest, verifyLaneEvidence,
  type LaneBenchmarkEvidence, type LaneCalibrationMismatch, type LaneCalibrationRecord,
} from "@cairn/connector";
import type { LaneCalibrationObservation, LaneCalibrationReceipt, LaneCalibrationSample } from "@cairn/contract/fleet";

type Accepted = Readonly<{ digest: string; record: LaneCalibrationRecord }>;
type Unavailable = Readonly<{
  kind: "unavailable";
  reason: LaneCalibrationMismatch | "wrong-node" | "invalid-evidence" | "evidence-unavailable" | "disconnected" | "awaiting-evidence";
  recalibration: boolean;
}>;
export type LaneCalibrationReading = Readonly<{ kind: "current"; record: LaneCalibrationRecord }> | Unavailable;

function unavailable(reason: Unavailable["reason"]): Unavailable {
  return { kind: "unavailable", reason, recalibration: reason === "workload-changed" ||
    reason === "machine-changed" || reason === "runtime-changed" || reason === "expired" };
}

export class LaneCalibrationReadings {
  private accepted: Accepted | undefined;
  private observation: LaneCalibrationObservation | undefined;
  private refusal: Unavailable = unavailable("awaiting-evidence");
  private sequence = 0;
  private rejectedDigest: string | undefined;
  private awaitingEvidence = false;

  private readonly now: () => number;
  private readonly freshForMs: number;
  private observedAt = 0;

  public constructor(freshForMs: number, now = Date.now) {
    this.freshForMs = freshForMs;
    this.now = now;
  }

  public read(): LaneCalibrationReading {
    if (this.awaitingEvidence) return unavailable("awaiting-evidence");
    if (this.observation !== undefined && this.now() - this.observedAt >= this.freshForMs) return unavailable("evidence-unavailable");
    if (this.accepted === undefined || this.observation === undefined) return this.refusal;
    const mismatch = laneCalibrationMismatch(this.accepted.record, this.observation, this.now());
    return mismatch === undefined ? { kind: "current", record: this.accepted.record } : unavailable(mismatch);
  }

  public receive(nodeId: string, nonce: string, sample: LaneCalibrationSample | undefined): LaneCalibrationReceipt | undefined {
    const sequence = Number(nonce);
    if (!Number.isSafeInteger(sequence) || sequence <= this.sequence) return undefined;
    this.sequence = sequence;
    if (sample?.kind !== "evidence") {
      this.accepted = undefined;
      this.rejectedDigest = undefined;
      this.awaitingEvidence = false;
      this.observation = undefined;
      this.refusal = unavailable("evidence-unavailable");
      return undefined;
    }
    const { digest, body } = sample;
    if (body !== undefined && laneEvidenceDigest(body) !== digest) return { digest, outcome: "rejected" };
    this.awaitingEvidence = false;
    if (this.accepted?.digest === digest) return this.acceptObservation(digest, sample.observation);
    if (body === undefined) {
      if (this.rejectedDigest === digest) return { digest, outcome: "rejected" };
      this.awaitingEvidence = true;
      return { digest, outcome: "retry" };
    }
    const reason = this.verify(nodeId, sample.observation, digest, body);
    this.rejectedDigest = reason === undefined ? undefined : digest;
    if (reason === undefined) return this.acceptObservation(digest, sample.observation);
    if (this.read().kind !== "current") this.refusal = unavailable(reason);
    return { digest, outcome: "rejected" };
  }

  private acceptObservation(digest: string, observation: LaneCalibrationObservation): LaneCalibrationReceipt {
    this.observation = observation;
    this.observedAt = this.now();
    return { digest, outcome: "accepted" };
  }

  private verify(nodeId: string, observation: LaneCalibrationObservation, digest: string, body: string): Unavailable["reason"] | undefined {
    try {
      const raw: unknown = JSON.parse(body);
      const result = verifyLaneEvidence(raw, nodeId, observation, this.now(), laneCalibrationClockSkewMs);
      if (result.kind === "refused") return result.reason;
      if (laneEvidenceBody(raw as LaneBenchmarkEvidence, true) !== body ||
        (this.accepted !== undefined && result.record.measuredAt <= this.accepted.record.measuredAt)) return "invalid-evidence";
      this.accepted = { digest, record: result.record };
      return undefined;
    } catch {
      return "invalid-evidence";
    }
  }
}
