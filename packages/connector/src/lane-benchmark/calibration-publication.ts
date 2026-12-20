import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { MAX_LANE_EVIDENCE_BYTES, type LaneCalibrationObservation, type LaneCalibrationReceipt, type LaneCalibrationSample } from "@cairn/contract/fleet";
import { writeFileDurably } from "../durable-write.ts";
import {
  boundedLaneEvidence, calibrationSample, laneEvidenceBody, laneEvidenceDigest, verifyLaneEvidence, type LaneCalibrationRecord,
} from "./calibration.ts";
import type { LaneBenchmarkEvidence } from "./evidence.ts";

type EvidencePointer = Readonly<{ key: string; hash: string; measuredAt: number }>;
type Publication = Readonly<{ body: string; digest: string }>;
type PublishResult = Readonly<{ kind: "stored"; record: LaneCalibrationRecord }> |
  Readonly<{ kind: "refused"; reason: string }>;

function readBounded(path: string, limit: number): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const bytes = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const length = readSync(descriptor, bytes, size, bytes.length - size, null);
      if (length === 0) return bytes.toString("utf8", 0, size);
      size += length;
    }
    throw new Error("Calibration file exceeds its limit");
  } finally {
    closeSync(descriptor);
  }
}

export class LaneCalibrationPublication {
  private readonly directory: string;
  private readonly nodeId: string;
  private readonly observe: () => LaneCalibrationObservation | undefined;
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private unpublished = false;
  private cached: (Publication & Readonly<{ rawDigest: string }>) | undefined;

  public constructor(
    stateRoot: string, nodeId: string, observe: () => LaneCalibrationObservation | undefined, onDiagnostic: (message: string, error?: unknown) => void,
  ) {
    this.directory = join(stateRoot, "lane-calibration");
    this.nodeId = nodeId;
    this.observe = observe;
    this.onDiagnostic = onDiagnostic;
  }

  private get latestPath(): string { return join(this.directory, "latest.json"); }

  private readLatest(): EvidencePointer | undefined {
    const text = readBounded(this.latestPath, 512);
    if (text === undefined) return undefined;
    const data = JSON.parse(text) as EvidencePointer;
    if (!/^[0-9a-f]{64}$/u.test(data.key) || !/^[0-9a-f]{64}$/u.test(data.hash) || !Number.isSafeInteger(data.measuredAt)) {
      throw new Error("Calibration pointer is invalid");
    }
    return data;
  }

  private runPath(key: string): string { return join(this.directory, key + ".json"); }

  public publish(raw: unknown): PublishResult {
    try {
      const observation = this.observe();
      if (observation === undefined) return { kind: "refused", reason: "observation-unavailable" };
      const text = JSON.stringify(raw);
      if (typeof text !== "string" || !boundedLaneEvidence(text)) return { kind: "refused", reason: "invalid-evidence" };
      const snapshot: unknown = JSON.parse(text);
      const verdict = verifyLaneEvidence(snapshot, this.nodeId, observation, Date.now());
      if (verdict.kind === "refused") return verdict;
      const body = laneEvidenceBody(snapshot as LaneBenchmarkEvidence);
      if (!boundedLaneEvidence(body) ||
        calibrationSample(observation, laneEvidenceDigest(body), body).kind !== "evidence") {
        return { kind: "refused", reason: "invalid-evidence" };
      }
      const key = laneEvidenceDigest(verdict.record.evidenceRunId);
      const hash = laneEvidenceDigest(text);
      const previous = this.readLatest();
      if (previous !== undefined && verdict.record.measuredAt <= previous.measuredAt &&
        (previous.key !== key || previous.hash !== hash)) return { kind: "refused", reason: "stale-evidence" };
      const path = this.runPath(key);
      const stored = readBounded(path, MAX_LANE_EVIDENCE_BYTES);
      if (stored !== undefined && stored !== text) return { kind: "refused", reason: "run-id-conflict" };
      if (!this.write(path, text)) return { kind: "refused", reason: "write-failed" };
      const pointer = { key, hash, measuredAt: verdict.record.measuredAt };
      this.unpublished = !this.write(this.latestPath, JSON.stringify(pointer));
      if (this.unpublished) {
        return { kind: "refused", reason: "write-failed" };
      }
      this.cached = { rawDigest: hash, body, digest: laneEvidenceDigest(body) };
      return { kind: "stored", record: verdict.record };
    } catch (error) {
      this.onDiagnostic("Lane calibration publication failed", error);
      return { kind: "refused", reason: "publication-unavailable" };
    }
  }

  private write(path: string, text: string): boolean {
    const result = writeFileDurably(path, text, 0o600);
    if (!result.written) this.onDiagnostic("Lane calibration write failed", result.error);
    return result.written;
  }

  public current(): (Publication & Readonly<{ observation: LaneCalibrationObservation }>) | undefined {
    if (this.unpublished) return undefined;
    try {
      const latest = this.readLatest();
      const observation = this.observe();
      if (latest === undefined || observation === undefined) return undefined;
      const text = readBounded(this.runPath(latest.key), MAX_LANE_EVIDENCE_BYTES);
      if (text === undefined || laneEvidenceDigest(text) !== latest.hash) return undefined;
      if (this.cached?.rawDigest !== latest.hash) {
        const raw = JSON.parse(text) as LaneBenchmarkEvidence;
        const body = laneEvidenceBody(raw);
        if (!boundedLaneEvidence(body) || !this.write(this.latestPath, JSON.stringify(latest))) return undefined;
        this.cached = { rawDigest: latest.hash, body, digest: laneEvidenceDigest(body) };
      }
      return { ...this.cached, observation };
    } catch (error) {
      this.onDiagnostic("Lane calibration evidence unreadable", error);
      return undefined;
    }
  }
}

export class LaneCalibrationHeartbeat {
  public supported = false;
  private offered: Readonly<{ digest: string; observation: string }> | undefined;
  private attempts = 0;
  private settled = false;

  private readonly publication: LaneCalibrationPublication;

  public constructor(publication: LaneCalibrationPublication) {
    this.publication = publication;
  }

  public sample(): LaneCalibrationSample | undefined {
    if (!this.supported) return undefined;
    const current = this.publication.current();
    if (current === undefined) {
      this.offered = undefined;
      return { kind: "unavailable" };
    }
    const observation = JSON.stringify(current.observation);
    if (this.offered?.digest !== current.digest || this.offered.observation !== observation) {
      this.offered = { digest: current.digest, observation };
      this.attempts = 0;
      this.settled = false;
    }
    const sendEvidence = !this.settled && this.attempts < 3;
    if (sendEvidence) this.attempts += 1;
    return calibrationSample(current.observation, current.digest, sendEvidence ? current.body : undefined);
  }

  public acknowledge(receipt: LaneCalibrationReceipt | undefined): void {
    if (receipt === undefined || receipt.digest !== this.offered?.digest) return;
    if (receipt.outcome === "accepted") this.attempts = 0;
    this.settled = receipt.outcome !== "retry";
  }
}
