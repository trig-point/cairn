import { holdsKey } from "@cairn/corpus-core/secret-shapes";
import { z } from "zod";
import { digestRef, isDigestRef } from "./packet/digest.ts";
import { IDENTITY_ROLES, VERIFICATION_STEP_KINDS, type PacketIdentities } from "./packet/evidence-class.ts";
import { ingest } from "./packet/ingest.ts";
import { malformed, type NonEvidence } from "./packet/non-evidence.ts";
import { mintPacket, type PacketMintInput } from "./packet/statement.ts";
import { decodeUtf8Strict, encodeUtf8 } from "./packet/text-codec.ts";

export const VERIFICATION_PAYLOAD_TYPE = "cairn.readiness.verification-payload/v1";
const MAX_BYTES = 64 * 1024;
const MAX_ARRAY = 256;
const MAX_DEPTH = 6;
const safeText = (value: string) => !value.includes("\0") && !holdsKey(value) && !/(?:^|\s)[A-Za-z_][A-Za-z_0-9]*=\S/u.test(value);
const text = z.string().min(1).refine(safeText);
const digest = text.refine(isDigestRef);
const count = z.int().nonnegative().refine(value => !Object.is(value, -0));
const texts = z.array(text).max(MAX_ARRAY).readonly();
const subjectSchema = z.strictObject({
  repository: text, pullNumber: count.positive().exactOptional(), headSha: text, baseTip: text, targetBranch: text.exactOptional(),
}).readonly();
const payloadSchema = z.strictObject({
  payloadType: z.literal(VERIFICATION_PAYLOAD_TYPE),
  stepKind: z.enum(VERIFICATION_STEP_KINDS), stepKey: text, claim: text,
  outcome: z.enum(["pass", "fail", "inconclusive"]),
  inconclusiveReasons: z.array(z.enum([
    "timeout", "skipped-required", "zero-selected-tests", "missing-tool", "stale-cache", "inference-only", "unverified-receipt",
    "evidence-missing", "truncated-input", "non-evidence", "scope-mismatch", "weakening-detected", "storage-unreadable",
  ])).max(MAX_ARRAY).readonly(),
  subject: subjectSchema, ruleVersion: count.positive(), harnessDigest: digest,
  scope: z.strictObject({
    riskLevel: text.exactOptional(), panelTier: text.exactOptional(), roundsRun: count.exactOptional(),
    reviewServiceVersion: text.exactOptional(), tools: z.array(z.strictObject({ name: text, version: text }).readonly()).max(MAX_ARRAY).readonly(),
    excludedChecks: texts, excludedPaths: texts, assumptions: texts, notProven: texts,
  }).readonly(),
  replay: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("command"), argv: texts, cwd: text.refine(value =>
      !/^(?:[/\\]|[A-Za-z]:)/u.test(value) && !value.split(/[/\\]/u).includes("..")),
    envKeys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/u).refine(safeText)).max(MAX_ARRAY).readonly() }),
    z.strictObject({ kind: z.literal("host-lookup"), target: text, id: text }),
  ]).readonly(),
  evidenceDigests: z.array(z.strictObject({ label: text, digest }).readonly()).max(MAX_ARRAY).readonly(),
  acknowledgedEvidenceDigest: digest.exactOptional(),
}).readonly();

export type VerificationPayload = z.infer<typeof payloadSchema>;
export type VerificationSubject = VerificationPayload["subject"];
type VerificationMintInput = Pick<PacketMintInput, "identities" | "mintedAt" | "observedAt">;

function canonical(value: unknown): string {
  const parts: string[] = [];
  let size = 0;
  const write = (part: string) => {
    size += Buffer.byteLength(part);
    if (size > MAX_BYTES) throw new TypeError("Verification payload exceeds 64 KiB");
    parts.push(part);
  };
  function visit(item: unknown, depth: number): void {
    if (depth > MAX_DEPTH) throw new TypeError("Verification payload is nested too deeply");
    if (typeof item === "string" && item.length <= MAX_BYTES) {
      write(JSON.stringify(item));
    } else if (typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && !Object.is(item, -0)) {
      write(String(item));
    } else if (Array.isArray(item) && item.length <= MAX_ARRAY) {
      write("[");
      for (let index = 0; index < item.length; index++) {
        if (index > 0) write(",");
        visit(item[index], depth + 1);
      }
      write("]");
    } else if (item !== null && typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      write("{");
      for (const [index, key] of Object.keys(item).sort().entries()) {
        if (index > 0) write(",");
        write(JSON.stringify(key));
        write(":");
        visit(Reflect.get(item, key), depth + 1);
      }
      write("}");
    } else {
      throw new TypeError("Invalid verification payload value");
    }
  }
  visit(value, 0);
  return parts.join("");
}

export function serializeVerificationPayload(payload: VerificationPayload): Uint8Array {
  const bytes = encodeUtf8(canonical(payload));
  parseVerificationPayload(bytes);
  return bytes;
}

function parseVerificationPayload(bytes: Uint8Array): VerificationPayload {
  if (bytes.length > MAX_BYTES) throw new TypeError("Verification payload exceeds 64 KiB");
  const decoded = decodeUtf8Strict(bytes);
  if (!decoded.ok) throw new TypeError("Invalid verification payload encoding");
  const parsed: unknown = JSON.parse(decoded.text);
  const checked = payloadSchema.safeParse(parsed);
  if (!checked.success || (checked.data.acknowledgedEvidenceDigest !== undefined &&
    checked.data.stepKind !== "operator_acknowledgement") || canonical(checked.data) !== decoded.text || encodeUtf8(decoded.text).length !== bytes.length) {
    throw new TypeError("Verification payload is invalid or noncanonical");
  }
  return checked.data;
}

export function mintVerificationPacket(payload: VerificationPayload, input: VerificationMintInput) {
  const payloadBytes = serializeVerificationPayload(payload);
  const payloadDigest = digestRef(payloadBytes);
  if (!Object.values(input.identities).every(safeText)) throw new TypeError("Invalid verification packet identity");
  const packet = mintPacket({ ...input, evidenceClass: payload.stepKind, harnessDigest: payload.harnessDigest, payloadDigest });
  return { ...packet, payloadBytes, payloadDigest, payload: parseVerificationPayload(payloadBytes) };
}

export function verifyVerificationPacket(wireBytes: Uint8Array, payloadBytes: Uint8Array, expectation: {
  subject: VerificationSubject; now: string; expectedPacketDigest?: string;
  harnessDigest?: string; identities?: PacketIdentities;
}) {
  const reject = (detail: string): { accepted: false; nonEvidence: NonEvidence } =>
    ({ accepted: false, nonEvidence: malformed(digestRef(wireBytes), "field-type", detail) });
  let payload: VerificationPayload;
  try {
    payload = parseVerificationPayload(payloadBytes);
  } catch (error) {
    return reject(error instanceof TypeError ? error.message : "Invalid verification payload JSON");
  }
  const result = ingest(wireBytes, {
    subject: { repo: expectation.subject.repository, capability: payload.stepKind },
    harnessDigest: expectation.harnessDigest ?? payload.harnessDigest, now: expectation.now, payloadBytes,
    ...(expectation.expectedPacketDigest === undefined ? {} : { expectedPacketDigest: expectation.expectedPacketDigest }),
  });
  if (!result.accepted) return result;
  const { packetDigest, statement } = result.packet;
  const { subject } = expectation;
  if (statement.evidenceClass !== payload.stepKind || statement.harnessDigest !== payload.harnessDigest ||
    subject.repository !== payload.subject.repository || subject.pullNumber !== payload.subject.pullNumber ||
    subject.headSha !== payload.subject.headSha || subject.baseTip !== payload.subject.baseTip ||
    subject.targetBranch !== payload.subject.targetBranch || !Object.values(statement.identities).every(safeText) ||
    (expectation.identities !== undefined && IDENTITY_ROLES.some(role => expectation.identities?.[role] !== statement.identities[role]))) {
    return reject("Verification packet does not match its envelope or trusted subject and identities");
  }
  return { accepted: true as const, packetDigest, payloadDigest: statement.payloadDigest, statement, payload };
}
