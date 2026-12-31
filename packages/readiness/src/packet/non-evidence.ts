import type {EvidenceClass} from "./evidence-class.ts";

export const NON_EVIDENCE_STATES = [
  "missing",
  "malformed",
  "stale",
  "superseded_harness",
] as const;

export type NonEvidenceState = (typeof NON_EVIDENCE_STATES)[number];

export type MissingFailureClass = "expected-packet-absent";

export type MalformedFailureClass =
  | "packet-digest-mismatch"
  | "unreadable-bytes"
  | "unparsable-json"
  | "duplicate-json-key"
  | "unsupported-json-value"
  | "excessive-nesting"
  | "unsupported-statement-type"
  | "unknown-field"
  | "missing-field"
  | "field-type"
  | "storage-unreadable"
  | "unknown-evidence-class"
  | "unexpected-identity-role"
  | "missing-identity-role"
  | "malformed-digest"
  | "malformed-timestamp"
  | "incoherent-timestamps"
  | "payload-digest-mismatch";

export type StaleFailureClass = "beyond-class-freshness-window";

export type SupersededHarnessFailureClass = "minted-under-superseded-harness";

export interface MissingEvidence {
  readonly state: "missing";
  readonly expectedPacketRef: string;
  readonly failureClass: MissingFailureClass;
  readonly detail: string;
}

interface RejectedPacket<FailureClass> {
  readonly packetRef: string;
  readonly failureClass: FailureClass;
  readonly detail: string;
}

export interface MalformedEvidence extends RejectedPacket<MalformedFailureClass> {
  readonly state: "malformed";
}

export interface StaleEvidence extends RejectedPacket<StaleFailureClass> {
  readonly state: "stale";
  readonly evidenceClass: EvidenceClass;
  readonly observedAt: string;
  readonly freshnessWindowMs: number;
  readonly ageMs: number;
}

export interface SupersededHarnessEvidence extends RejectedPacket<SupersededHarnessFailureClass> {
  readonly state: "superseded_harness";
  readonly evidenceClass: EvidenceClass;
  readonly packetHarnessDigest: string;
  readonly trustedHarnessDigest: string;
}

export type NonEvidence =
  | MissingEvidence
  | MalformedEvidence
  | StaleEvidence
  | SupersededHarnessEvidence;

export function absent(expectedPacketRef: string, detail: string): MissingEvidence {
  return Object.freeze({
    state: "missing",
    expectedPacketRef,
    failureClass: "expected-packet-absent",
    detail,
  });
}

export function malformed(
  packetRef: string,
  failureClass: MalformedFailureClass,
  detail: string,
): MalformedEvidence {
  return Object.freeze({state: "malformed", packetRef, failureClass, detail});
}

export function stale(
  packetRef: string,
  evidenceClass: EvidenceClass,
  observedAt: string,
  freshnessWindowMs: number,
  ageMs: number,
): StaleEvidence {
  return Object.freeze({
    state: "stale",
    packetRef,
    failureClass: "beyond-class-freshness-window",
    detail: `observed ${observedAt}, ${ageMs}ms old against a ${freshnessWindowMs}ms window for ${evidenceClass}`,
    evidenceClass,
    observedAt,
    freshnessWindowMs,
    ageMs,
  });
}

export function supersededHarness(
  packetRef: string,
  evidenceClass: EvidenceClass,
  packetHarnessDigest: string,
  trustedHarnessDigest: string,
): SupersededHarnessEvidence {
  return Object.freeze({
    state: "superseded_harness",
    packetRef,
    failureClass: "minted-under-superseded-harness",
    detail: `minted under ${packetHarnessDigest}, trusted harness is ${trustedHarnessDigest}`,
    evidenceClass,
    packetHarnessDigest,
    trustedHarnessDigest,
  });
}

export function nonEvidenceRef(nonEvidence: NonEvidence): string {
  return nonEvidence.state === "missing" ? nonEvidence.expectedPacketRef : nonEvidence.packetRef;
}
