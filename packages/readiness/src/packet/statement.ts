import {digestRef, isDigestRef} from "./digest.ts";
import {
  declarationFor,
  isEvidenceClass,
  isIdentityRole,
  IDENTITY_ROLES,
  type EvidenceClass,
  type IdentityRole,
  type PacketIdentities,
} from "./evidence-class.ts";
import type {MalformedFailureClass} from "./non-evidence.ts";
import {parseStrictJsonObject, type StrictJsonObject} from "./strict-json.ts";
import {encodeUtf8} from "./text-codec.ts";

export const STATEMENT_TYPE = "cairn.readiness.evidence/v1";

export const STATEMENT_FIELD_ORDER = Object.freeze([
  "statementType",
  "evidenceClass",
  "harnessDigest",
  "identities",
  "mintedAt",
  "observedAt",
  "payloadDigest",
] as const);

export interface EvidenceStatement extends PacketMintInput {
  readonly statementType: typeof STATEMENT_TYPE;
}

export interface PacketMintInput {
  readonly evidenceClass: EvidenceClass;
  readonly harnessDigest: string;
  readonly identities: PacketIdentities;
  readonly mintedAt: string;
  readonly observedAt: string;
  readonly payloadDigest: string;
}

export interface MintedPacket {
  readonly wireBytes: Uint8Array;
  readonly packetDigest: string;
  readonly statement: EvidenceStatement;
}

interface StatementFailure {
  readonly ok: false;
  readonly failureClass: MalformedFailureClass;
  readonly detail: string;
}

export type StatementValidation = {readonly ok: true; readonly statement: EvidenceStatement} | StatementFailure;

const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const STATEMENT_FIELDS: ReadonlySet<string> = new Set(STATEMENT_FIELD_ORDER);

function fail(failureClass: MalformedFailureClass, detail: string): StatementFailure {
  return {ok: false, failureClass, detail};
}

export function parseInstant(value: string): number | undefined {
  if (!INSTANT_PATTERN.test(value)) return undefined;
  const epochMs = Date.parse(value);
  if (Number.isNaN(epochMs)) return undefined;
  if (new Date(epochMs).toISOString() !== value) return undefined;
  return epochMs;
}

export function serializeStatementCanonically(statement: EvidenceStatement): string {
  const identityMembers: string[] = [];
  for (const role of IDENTITY_ROLES) {
    const value = statement.identities[role];
    if (value === undefined) continue;
    identityMembers.push(`${JSON.stringify(role)}:${JSON.stringify(value)}`);
  }

  const members = STATEMENT_FIELD_ORDER.map((field) => {
    const value = field === "identities"
      ? `{${identityMembers.join(",")}}`
      : JSON.stringify(statement[field]);
    return `${JSON.stringify(field)}:${value}`;
  });
  return `{${members.join(",")}}`;
}

type StatementField = (typeof STATEMENT_FIELD_ORDER)[number];
type RawStatementFields = Readonly<Record<Exclude<StatementField, "identities">, string>> & {
  readonly identities: StrictJsonObject;
};
type RawFieldsRead = {readonly ok: true; readonly fields: RawStatementFields} | StatementFailure;

function readRawFields(raw: StrictJsonObject): RawFieldsRead {
  for (const key of Object.keys(raw)) {
    if (!STATEMENT_FIELDS.has(key)) return fail("unknown-field", `unknown field ${key}`);
  }
  const identities = raw.identities;
  if (identities === undefined) return fail("missing-field", "missing field identities");
  if (typeof identities === "string") return fail("field-type", "identities must be an object");

  const fields: Partial<Record<StatementField, StrictJsonObject | string>> = {};
  for (const field of STATEMENT_FIELD_ORDER) {
    if (field === "identities") {
      fields[field] = identities;
      continue;
    }
    const value = raw[field];
    if (value === undefined) return fail("missing-field", `missing field ${field}`);
    if (typeof value !== "string") return fail("field-type", `${field} must be a string`);
    fields[field] = value;
  }
  return {ok: true, fields: fields as RawStatementFields};
}

type IdentitiesRead = {readonly ok: true; readonly identities: PacketIdentities} | StatementFailure;

function readIdentities(evidenceClass: EvidenceClass, raw: StrictJsonObject): IdentitiesRead {
  const required = declarationFor(evidenceClass).requiredIdentityRoles;

  for (const key of Object.keys(raw)) {
    if (!isIdentityRole(key) || !required.includes(key)) {
      return fail(
        "unexpected-identity-role",
        `${evidenceClass} does not declare the identity role ${key}`,
      );
    }
  }

  const identities: Partial<Record<IdentityRole, string>> = {};
  for (const role of required) {
    const value = raw[role];
    if (typeof value !== "string" || value.length === 0) {
      return fail("missing-identity-role", `${evidenceClass} requires a non-empty ${role}`);
    }
    identities[role] = value;
  }
  return {ok: true, identities: Object.freeze(identities)};
}

function checkDigestFields(fields: RawStatementFields): StatementFailure | undefined {
  for (const field of ["harnessDigest", "payloadDigest"] as const) {
    if (!isDigestRef(fields[field])) {
      return fail("malformed-digest", `${field} must be a sha256:<64 hex> reference`);
    }
  }
  return undefined;
}

function checkTimestamps(fields: RawStatementFields): StatementFailure | undefined {
  const mintedMs = parseInstant(fields.mintedAt);
  if (mintedMs === undefined) {
    return fail("malformed-timestamp", `mintedAt ${fields.mintedAt} is not a UTC instant`);
  }
  const observedMs = parseInstant(fields.observedAt);
  if (observedMs === undefined) {
    return fail("malformed-timestamp", `observedAt ${fields.observedAt} is not a UTC instant`);
  }
  if (mintedMs < observedMs) {
    return fail(
      "incoherent-timestamps",
      `mintedAt ${fields.mintedAt} precedes observedAt ${fields.observedAt}`,
    );
  }
  return undefined;
}

export function validateStatementObject(raw: StrictJsonObject): StatementValidation {
  const read = readRawFields(raw);
  if (!read.ok) return read;
  const fields = read.fields;

  if (fields.statementType !== STATEMENT_TYPE) {
    return fail("unsupported-statement-type", `unsupported statement type ${fields.statementType}`);
  }
  if (!isEvidenceClass(fields.evidenceClass)) {
    return fail("unknown-evidence-class", `unknown evidence class ${fields.evidenceClass}`);
  }

  const identities = readIdentities(fields.evidenceClass, fields.identities);
  if (!identities.ok) return identities;

  const digestFailure = checkDigestFields(fields);
  if (digestFailure !== undefined) return digestFailure;
  const timestampFailure = checkTimestamps(fields);
  if (timestampFailure !== undefined) return timestampFailure;

  return {
    ok: true,
    statement: Object.freeze({
      ...fields,
      statementType: STATEMENT_TYPE,
      evidenceClass: fields.evidenceClass,
      identities: identities.identities,
    }),
  };
}

export function mintPacket(input: PacketMintInput): MintedPacket {
  for (const role of Object.keys(input.identities)) {
    if (!isIdentityRole(role)) {
      throw new TypeError(`refusing to mint with the unknown identity role ${role}`);
    }
  }

  const text = serializeStatementCanonically({
    statementType: STATEMENT_TYPE,
    evidenceClass: input.evidenceClass,
    harnessDigest: input.harnessDigest,
    identities: input.identities,
    mintedAt: input.mintedAt,
    observedAt: input.observedAt,
    payloadDigest: input.payloadDigest,
  });

  const parsed = parseStrictJsonObject(text);
  if (!parsed.ok) {
    throw new TypeError(`mint produced unreadable bytes: ${parsed.failure}: ${parsed.detail}`);
  }
  const validated = validateStatementObject(parsed.value);
  if (!validated.ok) {
    throw new TypeError(
      `refusing to mint an invalid packet: ${validated.failureClass}: ${validated.detail}`,
    );
  }

  const wireBytes = encodeUtf8(text);
  return Object.freeze({
    wireBytes,
    packetDigest: digestRef(wireBytes),
    statement: validated.statement,
  });
}
