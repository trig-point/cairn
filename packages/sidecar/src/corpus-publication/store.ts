/*
 * The canonical machine's publication sample, as this sidecar last heard it (CAI-2069). The report
 * lives only on the sidecar the canonical connector's uplink reaches, and only its current control
 * leg speaks for it; a sample belongs to the leg it came from and is dropped when that leg closes.
 */
import { performance } from "node:perf_hooks";
import type {
  CorpusPublicationEvidence,
  CorpusPublicationResult,
  CorpusPublicationState,
} from "@cairn/contract";
import type { HeartbeatCorpusPublication } from "@cairn/contract/fleet";
import { derivePublication, type PublicationNoSampleReason } from "@cairn/corpus-core/publication";

/** What the uplink server tells the store; a leg is an opaque identity. */
export interface CorpusPublicationObserver {
  controlLegPromoted(nodeId: string, leg: object): void;
  legClosed(nodeId: string, leg: object): void;
  heartbeat(nodeId: string, leg: object, field: HeartbeatCorpusPublication | undefined): void;
}

/** What a corpus response reads from the store. */
export interface CorpusPublicationSource {
  canonicalNodeId(): string | undefined;
  publication(): CorpusPublicationState;
  evidence(): CorpusPublicationEvidence;
}

export type CorpusPublicationStoreOptions = Readonly<{
  canonicalNodeId: string | undefined;
  monotonicNowMilliseconds?: () => number;
  onDiagnostic?: (message: string) => void;
}>;

type StoredSample = Readonly<{
  leg: object;
  sampleId: number;
  sampleTimeMilliseconds: number;
  result: CorpusPublicationResult;
}>;

type LastField = "none" | "absent" | "malformed" | "sample";

export class CorpusPublicationStore implements CorpusPublicationObserver, CorpusPublicationSource {
  readonly #canonicalNodeId: string | undefined;
  readonly #now: () => number;
  readonly #onDiagnostic: (message: string) => void;
  #controlLeg: object | undefined;
  #lastField: LastField = "none";
  #sample: StoredSample | undefined;

  public constructor(options: CorpusPublicationStoreOptions) {
    this.#canonicalNodeId = options.canonicalNodeId;
    this.#now = options.monotonicNowMilliseconds ?? (() => performance.now());
    this.#onDiagnostic = options.onDiagnostic ?? (() => undefined);
  }

  /** Runs before the new leg's first accepted field, because a leg is heard only once it is control. */
  public controlLegPromoted(nodeId: string, leg: object): void {
    if (nodeId !== this.#canonicalNodeId) return;
    if (this.#sample !== undefined && this.#sample.leg !== leg) this.#sample = undefined;
    this.#controlLeg = leg;
    this.#lastField = "none";
  }

  public legClosed(nodeId: string, leg: object): void {
    if (nodeId !== this.#canonicalNodeId) return;
    if (this.#sample?.leg === leg) this.#sample = undefined;
    if (this.#controlLeg === leg) {
      this.#controlLeg = undefined;
      this.#lastField = "none";
    }
  }

  public heartbeat(nodeId: string, leg: object, field: HeartbeatCorpusPublication | undefined): void {
    if (nodeId !== this.#canonicalNodeId || leg !== this.#controlLeg) return;
    if (field === undefined) {
      this.#lastField = "absent";
      return;
    }
    if (field.kind === "malformed") {
      this.#lastField = "malformed";
      this.#onDiagnostic(`canonical connector ${nodeId} sent a malformed publication sample: ${field.detail}`);
      return;
    }
    this.#lastField = "sample";
    const { sampleId, sampleAgeMilliseconds, result } = field.sample;
    const stored = this.#sample;
    if (stored !== undefined && sampleId <= stored.sampleId) return;
    this.#sample = { leg, sampleId, sampleTimeMilliseconds: this.#now() - sampleAgeMilliseconds, result };
  }

  public canonicalNodeId(): string | undefined {
    return this.#canonicalNodeId;
  }

  public evidence(): CorpusPublicationEvidence {
    const sample = this.#sample;
    if (sample !== undefined) {
      return {
        kind: "sample",
        sampleId: sample.sampleId,
        sampleAgeMilliseconds: Math.max(0, Math.round(this.#now() - sample.sampleTimeMilliseconds)),
        result: sample.result,
      };
    }
    return { kind: "no-sample", reason: this.#absenceReason() };
  }

  public publication(): CorpusPublicationState {
    const evidence = this.evidence();
    return evidence.kind === "sample"
      ? derivePublication({ kind: "sample", result: evidence.result, ageMilliseconds: evidence.sampleAgeMilliseconds })
      : derivePublication({ kind: "no-sample", reason: this.#absenceReason() });
  }

  #absenceReason(): PublicationNoSampleReason {
    if (this.#canonicalNodeId === undefined) return "no-canonical-machine-configured";
    if (this.#controlLeg === undefined) return "canonical-not-connected";
    if (this.#lastField === "malformed") return "report-malformed";
    if (this.#lastField === "absent") return "canonical-does-not-report";
    return "awaiting-first-report";
  }
}
