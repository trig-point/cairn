import {
  reviewCapacitySampleForWire,
  type ReviewCapacityReceipt,
  type ReviewCapacitySample,
  type ReviewCapacityWireSample,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";

export type ReviewCapacityPublisher = Readonly<{
  credentials?: () => import("@cairn/contract/fleet").ReviewCredentials | undefined;
  sample(): ReviewCapacitySample | undefined;
  admit?(nodeId: string): void;
  close?(): void;
  acknowledge?(receipt: ReviewCapacityReceipt): void;
}>;

type HeartbeatFields = Readonly<{ reviewCapacityProbe?: true; reviewCapacity?: ReviewCapacityWireSample }>;
type SentHeartbeat = Readonly<{ nonce: string; probe: true }> |
  Readonly<{ nonce: string; sample: ReviewCapacityWireSample }>;

export class ReviewCapacityHeartbeat {
  private supported = false;
  private sent: SentHeartbeat | undefined;
  private readonly publisher: ReviewCapacityPublisher;
  private readonly diagnostic: (message: string) => void;

  public constructor(
    publisher: ReviewCapacityPublisher,
    diagnostic: (message: string) => void,
  ) {
    this.publisher = publisher;
    this.diagnostic = diagnostic;
  }

  public fields(nonce: string): HeartbeatFields {
    this.sent = undefined;
    if (!this.supported) {
      this.sent = { nonce, probe: true };
      return { reviewCapacityProbe: true };
    }
    try {
      const raw = this.publisher.sample();
      const sample = reviewCapacitySampleForWire(raw);
      if (sample === undefined) {
        if (raw !== undefined) this.diagnostic("review capacity publisher returned an invalid sample");
        return {};
      }
      this.sent = { nonce, sample };
      return { reviewCapacity: sample };
    } catch {
      this.diagnostic("review capacity sample could not be read");
      return {};
    }
  }

  public acknowledge(frame: Extract<SidecarToConnectorFrame, { type: "connector.heartbeat.ack" }>): void {
    const sent = this.sent;
    if (sent?.nonce !== frame.nonce) return;
    this.sent = undefined;
    if ("probe" in sent) {
      if (frame.reviewCapacitySupported === true) this.supported = true;
      return;
    }
    const receipt = frame.reviewCapacityReceipt;
    if (receipt === undefined) return;
    const { calibration, activity } = sent.sample;
    const calibrationRevision = calibration !== undefined && "profile" in calibration && receipt.calibrationRevision === calibration.revision
      ? receipt.calibrationRevision : undefined;
    const activityRevision = activity !== undefined && "observation" in activity && receipt.activityRevision === activity.revision
      ? receipt.activityRevision : undefined;
    if (calibrationRevision === undefined && activityRevision === undefined) return;
    try {
      this.publisher.acknowledge?.({
        ...(calibrationRevision === undefined ? {} : { calibrationRevision }),
        ...(activityRevision === undefined ? {} : { activityRevision }),
      });
    } catch {
      this.diagnostic("review capacity receipt could not be delivered");
    }
  }
}
