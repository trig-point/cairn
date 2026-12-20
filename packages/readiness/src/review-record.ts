import type { TrustedExpectation } from "./packet/ingest.ts";

export interface CleanReviewAttestation {
  readonly envelopeHash: string;
  readonly actor: string;
  readonly timestamp: string;
}

export interface FindingsReadinessPacketExpectation extends TrustedExpectation {
  readonly expectedPacketRef: string;
}

export interface FindingsReadinessPacketInput {
  readonly wireBytes: Uint8Array;
}

type InputRejection = {
  readonly ok: false;
  readonly rejection: { readonly kind: string; readonly reason: string; readonly field?: string; readonly path?: string };
};

function reject(kind: string, reason: string, location: { field: string } | { path: string }): InputRejection {
  return { ok: false, rejection: { kind, reason, ...location } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownField(record: Record<string, unknown>, fields: readonly string[], path: string): InputRejection | undefined {
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string") {
      return reject("unknown-field", `${path} contains a non-string field name`, { path });
    }
    if (!fields.includes(key)) {
      return reject("unknown-field", `${path} contains unknown field '${key}'`, { field: `${path}.${key}` });
    }
  }
  return undefined;
}

function missingField(record: Record<string, unknown>, key: string, path: string): InputRejection | undefined {
  if (Object.hasOwn(record, key)) return undefined;
  const field = `${path}.${key}`;
  if (key in record) return reject("non-own-property", `${field} must be an own property`, { field });
  return reject("missing-field", `${field} is required`, { field });
}

function malformedAttestation(field: string, reason: string): InputRejection {
  return reject("malformed-attestation-field", reason, { field });
}

export function parseCleanReviewAttestation(value: unknown):
  | { readonly ok: true; readonly cleanReview: CleanReviewAttestation }
  | InputRejection {
  const path = "findings-input.cleanReview";
  if (!isRecord(value)) return malformedAttestation(path, `${path} must be an object`);
  const fields = ["envelopeHash", "actor", "timestamp"];
  const extraField = unknownField(value, fields, path);
  if (extraField !== undefined) return extraField;
  for (const key of fields) {
    const missing = missingField(value, key, path);
    if (missing !== undefined) return malformedAttestation(`${path}.${key}`, missing.rejection.reason);
  }

  const { envelopeHash, actor, timestamp } = value;
  if (typeof envelopeHash !== "string" || !/^[0-9a-f]{64}$/u.test(envelopeHash)) {
    return malformedAttestation(`${path}.envelopeHash`, `${path}.envelopeHash must be a lowercase SHA-256 hash`);
  }
  if (typeof actor !== "string" || actor.trim().length === 0) {
    return malformedAttestation(`${path}.actor`, `${path}.actor must be a non-blank string`);
  }
  const timestampMs = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  if (typeof timestamp !== "string" || !Number.isFinite(timestampMs) || new Date(timestampMs).toISOString() !== timestamp) {
    return malformedAttestation(`${path}.timestamp`, `${path}.timestamp must be an exact canonical UTC ISO string`);
  }
  return { ok: true, cleanReview: { envelopeHash, actor: actor.trim(), timestamp } };
}

export function parseReadinessPacket(value: unknown):
  | { readonly ok: true; readonly packet: FindingsReadinessPacketInput }
  | InputRejection {
  const path = "findings-input.readinessPacket";
  if (!isRecord(value)) return reject("invalid-readiness-packet", `${path} must be an object`, { field: path });
  const extraField = unknownField(value, ["wireBytesBase64"], path);
  if (extraField !== undefined) return extraField;
  const missing = missingField(value, "wireBytesBase64", path);
  if (missing !== undefined) return missing;

  const field = `${path}.wireBytesBase64`;
  const { wireBytesBase64 } = value;
  if (typeof wireBytesBase64 !== "string") return reject("invalid-base64", `${field} must be a string`, { field });
  const bytes = Buffer.from(wireBytesBase64, "base64");
  if (bytes.toString("base64") !== wireBytesBase64) {
    return reject("invalid-base64", `${field} must be canonical base64`, { field });
  }
  return { ok: true, packet: { wireBytes: Uint8Array.from(bytes) } };
}
