import {digestRef, isDigestRef} from "./digest.ts";
import {declarationFor} from "./evidence-class.ts";
import {
  malformed,
  stale,
  supersededHarness,
  type MalformedEvidence,
  type StaleEvidence,
  type SupersededHarnessEvidence,
} from "./non-evidence.ts";
import {parseStrictJsonObject} from "./strict-json.ts";
import {
  parseInstant,
  validateStatementObject,
  type EvidenceStatement,
} from "./statement.ts";
import {decodeUtf8Strict} from "./text-codec.ts";

export interface TrustedSubject {
  readonly repo: string;
  readonly capability: string;
}

export interface TrustedExpectation {
  readonly subject: TrustedSubject;
  readonly harnessDigest: string;
  readonly now: string;
  readonly expectedPacketDigest?: string;
  readonly payloadBytes?: Uint8Array;
}

export interface AttestedPacket {
  readonly packetDigest: string;
  readonly subject: TrustedSubject;
  readonly statement: EvidenceStatement;
}

export type IngestRejection = MalformedEvidence | StaleEvidence | SupersededHarnessEvidence;

export type IngestOutcome =
  | {readonly accepted: true; readonly packet: AttestedPacket}
  | {readonly accepted: false; readonly nonEvidence: IngestRejection};

function assertUsableExpectation(expectation: TrustedExpectation): number {
  if (expectation.subject.repo.length === 0 || expectation.subject.capability.length === 0) {
    throw new RangeError("the trusted expectation must name a repo and a capability");
  }
  if (!isDigestRef(expectation.harnessDigest)) {
    throw new RangeError("the trusted harness digest must be a sha256:<64 hex> reference");
  }
  if (
    expectation.expectedPacketDigest !== undefined &&
    !isDigestRef(expectation.expectedPacketDigest)
  ) {
    throw new RangeError("the expected packet digest must be a sha256:<64 hex> reference");
  }
  const nowMs = parseInstant(expectation.now);
  if (nowMs === undefined) {
    throw new RangeError(`the trusted expectation's now (${expectation.now}) is not a UTC instant`);
  }
  return nowMs;
}

function reject(nonEvidence: IngestRejection): IngestOutcome {
  return {accepted: false, nonEvidence};
}

export function ingest(wireBytes: Uint8Array, expectation: TrustedExpectation): IngestOutcome {
  const nowMs = assertUsableExpectation(expectation);
  // Hash the supplied bytes so the digest still identifies externally serialized packets.
  const packetRef = digestRef(wireBytes);
  if (expectation.expectedPacketDigest !== undefined && expectation.expectedPacketDigest !== packetRef) {
    return reject(malformed(packetRef, "packet-digest-mismatch",
      `expected ${expectation.expectedPacketDigest}, supplied bytes hash to ${packetRef}`));
  }
  const decoded = decodeUtf8Strict(wireBytes);
  if (!decoded.ok) return reject(malformed(packetRef, "unreadable-bytes", decoded.detail));

  const parsed = parseStrictJsonObject(decoded.text);
  if (!parsed.ok) return reject(malformed(packetRef, parsed.failure, parsed.detail));

  const validated = validateStatementObject(parsed.value);
  if (!validated.ok) return reject(malformed(packetRef, validated.failureClass, validated.detail));
  const statement = validated.statement;

  if (expectation.payloadBytes !== undefined) {
    const suppliedDigest = digestRef(expectation.payloadBytes);
    if (suppliedDigest !== statement.payloadDigest) {
      return reject(malformed(packetRef, "payload-digest-mismatch",
        `packet binds ${statement.payloadDigest}, supplied payload hashes to ${suppliedDigest}`));
    }
  }
  const ageMs = nowMs - parseInstant(statement.observedAt)!;
  if (ageMs < 0) {
    return reject(malformed(packetRef, "incoherent-timestamps",
      `observedAt ${statement.observedAt} is later than the trusted now`));
  }
  if (statement.harnessDigest !== expectation.harnessDigest) {
    return reject(supersededHarness(packetRef, statement.evidenceClass,
      statement.harnessDigest, expectation.harnessDigest));
  }
  const {freshnessWindowMs} = declarationFor(statement.evidenceClass);
  if (ageMs > freshnessWindowMs) {
    return reject(stale(packetRef, statement.evidenceClass, statement.observedAt, freshnessWindowMs, ageMs));
  }

  return Object.freeze({
    accepted: true,
    packet: Object.freeze({
      packetDigest: packetRef,
      subject: Object.freeze({...expectation.subject}),
      statement,
    }),
  });
}
