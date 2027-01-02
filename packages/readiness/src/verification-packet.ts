import { holdsKey } from "@cairn/corpus-core/secret-shapes";
import { Ajv, type JTDSchemaType } from "ajv/dist/jtd.js";
import { digestRef, isDigestRef } from "./packet/digest.ts";
import { IDENTITY_ROLES, VERIFICATION_STEP_KINDS, type PacketIdentities } from "./packet/evidence-class.ts";
import { ingest } from "./packet/ingest.ts";
import { malformed, type NonEvidence } from "./packet/non-evidence.ts";
import { mintPacket, type PacketMintInput } from "./packet/statement.ts";
import { decodeUtf8Strict, encodeUtf8 } from "./packet/text-codec.ts";

export const VERIFICATION_PAYLOAD_TYPE = "cairn.readiness.verification-payload/v1";
export const REAL_RUN_COMMAND_NOT_PROVEN = "the host saw only this machine's message";
export const REAL_RUN_EXCEPTION_REASON = "real-run-exception";
const MAX_BYTES = 64 * 1024;
const MAX_ARRAY = 256;
const MAX_DEPTH = 6;
const safeNoKey = (value: string) => !value.includes("\0") && !holdsKey(value);
const safeText = (value: string) => safeNoKey(value) && !/(?:^|[^A-Za-z_0-9-])[A-Za-z_][A-Za-z_0-9]*=\S/u.test(value);
const repoRelative = (path: string) =>
  !/^(?:[/\\]|[A-Za-z]:)/u.test(path) && !path.includes("\0") && !path.split(/[/\\]/u).includes("..");
const INCONCLUSIVE_REASONS = [
  "timeout", "skipped-required", "zero-selected-tests", "missing-tool", "stale-cache", "inference-only", "unverified-receipt",
  "evidence-missing", "truncated-input", "non-evidence", "scope-mismatch", "weakening-detected", "storage-unreadable",
  REAL_RUN_EXCEPTION_REASON,
] as const;

export type VerificationSubject = Readonly<{
  repository: string; pullNumber?: number; headSha: string; baseTip: string; targetBranch?: string;
}>;
export type RealRunSource =
  | Readonly<{ kind: "github"; workflowRepository: string; workflowFile: string; runId: number; attempt: number;
      job?: string; step?: string; testedCommit: string; changesWorkflow: boolean }>
  | Readonly<{ kind: "command"; machine: string; argv: readonly string[]; expectedText?: string; exitCode: number;
      outputTail?: string; outputMissingReason?: string; system: string; homeSet: boolean; ghSignedIn: boolean }>
  | Readonly<{ kind: "exception"; who: string; role: string; reason: string }>;
type HostFacts =
  | Readonly<{ kind: "review_round"; reviewed: string; mergeBase: string; countVersion: number;
      result: string; runs: readonly Readonly<{ machine: string; runId: string }>[];
      files: readonly Readonly<{ path: string; readers: readonly string[] }>[] }>
  | Readonly<{ kind: "test_step"; result: string; checks: readonly Readonly<{
      name: string; app?: number; answer: string;
      runs: readonly Readonly<{ id: number; workflow?: number; conclusion?: string }>[] }>[] }>
  | Readonly<{ kind: "risk_check"; risk: string; panel: string; lines?: number; limit?: number }>
  | Readonly<{ kind: "repair_check"; result: string; reviewed?: string; machine?: string; receivedAt?: string }>
  | Readonly<{ kind: "design_decision_check"; result: string; decisionsHash?: string }>
  | Readonly<{ kind: "real_run"; source: RealRunSource }>;

export type VerificationPayload = Readonly<{
  payloadType: typeof VERIFICATION_PAYLOAD_TYPE;
  stepKind: (typeof VERIFICATION_STEP_KINDS)[number];
  stepKey: string;
  claim: string;
  outcome: "pass" | "fail" | "inconclusive";
  inconclusiveReasons: readonly (typeof INCONCLUSIVE_REASONS)[number][];
  subject: VerificationSubject;
  ruleVersion: number;
  harnessDigest: string;
  scope: Readonly<{
    riskLevel?: string; panelTier?: string; roundsRun?: number; reviewServiceVersion?: string;
    tools: readonly Readonly<{ name: string; version: string }>[];
    excludedChecks: readonly string[]; excludedPaths: readonly string[];
    assumptions: readonly string[]; notProven: readonly string[];
  }>;
  replay: Readonly<{ kind: "command"; argv: readonly string[]; cwd: string; envKeys: readonly string[] }>
    | Readonly<{ kind: "host-lookup"; target: string; id: string }>;
  evidenceDigests: readonly Readonly<{ label: string; digest: string }>[];
  hostFacts?: HostFacts;
  acknowledgedEvidenceDigest?: string;
}>;

const text = { type: "string" } as const;
const number = { type: "float64" } as const;
const flag = { type: "boolean" } as const;
const texts = { elements: text };
const schema: JTDSchemaType<VerificationPayload> = {
  properties: {
    payloadType: { enum: [VERIFICATION_PAYLOAD_TYPE] },
    stepKind: { enum: [...VERIFICATION_STEP_KINDS] }, stepKey: text, claim: text,
    outcome: { enum: ["pass", "fail", "inconclusive"] },
    inconclusiveReasons: { elements: { enum: [...INCONCLUSIVE_REASONS] } },
    subject: {
      properties: { repository: text, headSha: text, baseTip: text },
      optionalProperties: { pullNumber: number, targetBranch: text },
    },
    ruleVersion: number, harnessDigest: text,
    scope: {
      properties: {
        tools: { elements: { properties: { name: text, version: text } } },
        excludedChecks: texts, excludedPaths: texts, assumptions: texts, notProven: texts,
      },
      optionalProperties: { riskLevel: text, panelTier: text, roundsRun: number, reviewServiceVersion: text },
    },
    replay: {
      discriminator: "kind",
      mapping: {
        command: { properties: { argv: texts, cwd: text, envKeys: texts } },
        "host-lookup": { properties: { target: text, id: text } },
      },
    },
    evidenceDigests: { elements: { properties: { label: text, digest: text } } },
  },
  optionalProperties: { acknowledgedEvidenceDigest: text, hostFacts: {
    discriminator: "kind", mapping: {
      review_round: { properties: { reviewed: text, mergeBase: text, countVersion: number, result: text,
        runs: { elements: { properties: { machine: text, runId: text } } },
        files: { elements: { properties: { path: text, readers: texts } } } } },
      test_step: { properties: { result: text, checks: { elements: { properties: {
        name: text, answer: text, runs: { elements: { properties: { id: number }, optionalProperties: { workflow: number, conclusion: text } } },
      }, optionalProperties: { app: number } } } } },
      risk_check: { properties: { risk: text, panel: text }, optionalProperties: { lines: number, limit: number } },
      repair_check: { properties: { result: text }, optionalProperties: { reviewed: text, machine: text, receivedAt: text } },
      design_decision_check: { properties: { result: text }, optionalProperties: { decisionsHash: text } },
      real_run: { properties: { source: { discriminator: "kind", mapping: {
        github: {
          properties: { workflowRepository: text, workflowFile: text, runId: number, attempt: number, testedCommit: text, changesWorkflow: flag },
          optionalProperties: { job: text, step: text },
        },
        command: {
          properties: { machine: text, argv: texts, exitCode: number, system: text, homeSet: flag, ghSignedIn: flag },
          optionalProperties: { expectedText: text, outputTail: text, outputMissingReason: text },
        },
        exception: { properties: { who: text, role: text, reason: text } },
      } } } },
    },
  } },
};
const checkShape = new Ajv({ ownProperties: true }).compile(schema);
type VerificationMintInput = Pick<PacketMintInput, "identities" | "mintedAt" | "observedAt">;
const REAL_RUN_ASSIGN_FIELDS = new Set(["argv", "expectedText", "outputTail"]);
type CanonicalBranch = "root" | "replay" | "hostFacts" | "source" | "other";

function childBranch(branch: CanonicalBranch, key: string, item: object): CanonicalBranch {
  if (branch === "root" && (key === "replay" || key === "hostFacts")) return key;
  if (branch === "hostFacts" && key === "source" && Reflect.get(item, "kind") === "real_run") return "source";
  return "other";
}

// Real command outputs and flags often contain NAME=value pairs; secret-key scanning still applies.
function allowsAssignValue(isRealRun: boolean, branch: CanonicalBranch, key: string, item: object): boolean {
  if (!isRealRun || Reflect.get(item, "kind") !== "command") return false;
  return (branch === "replay" && key === "argv") || (branch === "source" && REAL_RUN_ASSIGN_FIELDS.has(key));
}

function canonical(value: unknown): string {
  const parts: string[] = [];
  let size = 0;
  const write = (part: string) => {
    size += Buffer.byteLength(part);
    if (size > MAX_BYTES) throw new TypeError("Verification payload exceeds 64 KiB");
    parts.push(part);
  };
  const isRealRun = value !== null && typeof value === "object" && Reflect.get(value, "stepKind") === "real_run";
  function visit(item: unknown, depth: number, allowAssign: boolean, branch: CanonicalBranch): void {
    if (depth > MAX_DEPTH) throw new TypeError("Verification payload is nested too deeply");
    if (typeof item === "string" && item.length > 0 && item.length <= MAX_BYTES && (allowAssign ? safeNoKey(item) : safeText(item))) {
      write(JSON.stringify(item));
    } else if (typeof item === "boolean") {
      write(item ? "true" : "false");
    } else if (typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && !Object.is(item, -0)) {
      write(String(item));
    } else if (Array.isArray(item) && item.length <= MAX_ARRAY) {
      write("[");
      item.forEach((element, index) => { if (index > 0) write(","); visit(element, depth + 1, allowAssign, "other"); });
      write("]");
    } else if (item !== null && typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype) {
      write("{");
      Object.keys(item).sort().forEach((key, index) => {
        if (index > 0) write(",");
        write(JSON.stringify(key));
        write(":");
        visit(Reflect.get(item, key), depth + 1, allowsAssignValue(isRealRun, branch, key, item), childBranch(branch, key, item));
      });
      write("}");
    } else {
      throw new TypeError("Invalid verification payload value");
    }
  }
  visit(value, 0, false, "root");
  return parts.join("");
}

function validRealRun(payload: VerificationPayload): boolean {
  if (payload.stepKind !== "real_run") return !payload.inconclusiveReasons.includes(REAL_RUN_EXCEPTION_REASON);
  const { subject, hostFacts, outcome, inconclusiveReasons, scope } = payload;
  if (subject.targetBranch !== undefined || subject.pullNumber === undefined ||
    subject.repository !== subject.repository.toLowerCase() || hostFacts?.kind !== "real_run") return false;
  const { source } = hostFacts;
  if (source.kind === "github") {
    return source.runId >= 1 && source.attempt >= 1 && repoRelative(source.workflowFile) &&
      !inconclusiveReasons.includes(REAL_RUN_EXCEPTION_REASON);
  }
  if (source.kind === "command") {
    return source.argv.length > 0 && (source.outputTail === undefined) !== (source.outputMissingReason === undefined) &&
      scope.notProven.includes(REAL_RUN_COMMAND_NOT_PROVEN) && !inconclusiveReasons.includes(REAL_RUN_EXCEPTION_REASON);
  }
  return outcome === "inconclusive" && inconclusiveReasons.includes(REAL_RUN_EXCEPTION_REASON);
}

function serializeVerificationPayload(payload: VerificationPayload): Uint8Array {
  const bytes = encodeUtf8(canonical(payload));
  parseVerificationPayload(bytes);
  return bytes;
}

function parseVerificationPayload(bytes: Uint8Array): VerificationPayload {
  if (bytes.length > MAX_BYTES) throw new TypeError("Verification payload exceeds 64 KiB");
  const decoded = decodeUtf8Strict(bytes);
  if (!decoded.ok) throw new TypeError("Invalid verification payload encoding");
  const parsed: unknown = JSON.parse(decoded.text);
  if (!checkShape(parsed) || canonical(parsed) !== decoded.text || encodeUtf8(decoded.text).length !== bytes.length) {
    throw new TypeError("Verification payload is invalid or noncanonical");
  }
  const { replay, ruleVersion, subject, harnessDigest, evidenceDigests, acknowledgedEvidenceDigest } = parsed;
  if (ruleVersion < 1 || (subject.pullNumber !== undefined && subject.pullNumber < 1) ||
    !isDigestRef(harnessDigest) || !evidenceDigests.every(evidence => isDigestRef(evidence.digest)) ||
    (parsed.hostFacts !== undefined && parsed.hostFacts.kind !== parsed.stepKind) ||
    (parsed.hostFacts?.kind === "review_round" && !parsed.hostFacts.files.every(({ path }) => repoRelative(path))) ||
    (acknowledgedEvidenceDigest !== undefined &&
      (parsed.stepKind !== "operator_acknowledgement" || !isDigestRef(acknowledgedEvidenceDigest))) ||
    !parsed.scope.excludedPaths.every(repoRelative) ||
    !validRealRun(parsed) ||
    (replay.kind === "command" && (!repoRelative(replay.cwd) || !replay.envKeys.every(key => /^[A-Za-z_][A-Za-z_0-9]*$/u.test(key))))) {
    throw new TypeError("Invalid verification payload fields");
  }
  return parsed;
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
