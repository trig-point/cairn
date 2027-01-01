import { parseReviewSeatId } from "@cairn/contract";
import { pullRequestAgentRecord } from "@cairn/contract/review-history-tools";
import { currentEnvelopeVersion, extractMachineVerdict, isISO8601DateTime, isMuseRefusal, museRefusalStatuses,
  previousReviewEnvelopeVersion, type MuseRefusalStatus, type SeatOutcome } from "@cairn/contract/review-panel";
import type { PanelEnvelope } from "./panel-envelope.ts";

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;
type Status = SeatOutcome["status"];
type Dispatch = {
  readonly bytesArrived: number;
  readonly exitStatus: { readonly kind: "clean"; readonly code: 0 } | { readonly kind: "unknown" };
};
type Liveness =
  | { readonly kind: "live-with-verdict"; readonly dispatch: Dispatch; readonly verdict: string }
  | { readonly kind: "live-with-parse-failure"; readonly dispatch: Dispatch; readonly parseFailure: string }
  | { readonly kind: "unavailable"; readonly dispatch: Dispatch; readonly reason: "no-output" | "unknown-exit" };
type Refusal = { readonly gate: string; readonly precondition: string; readonly state: string; readonly reason: string };

type AdaptedReviewSeatState =
  | { readonly kind: "reviewed"; readonly verdict: string }
  | { readonly kind: "refused" | "unavailable" | MuseRefusalStatus; readonly reason: string }
  | { readonly kind: "under-delivered"; readonly reason: string; readonly announcedCount: number;
      readonly deliveredCount: number; readonly liveness: Liveness };

interface AdaptedReviewSeat {
  readonly seatId: string;
  readonly model: string;
  readonly transcript: string;
  readonly dispatch: Dispatch;
  readonly state: AdaptedReviewSeatState;
  readonly observedModel?: string;
  readonly contributorMode?: boolean;
  readonly toolFailureCount?: number;
}

interface AdaptedReviewEnvelope {
  readonly seats: readonly AdaptedReviewSeat[];
  readonly inventory: {
    readonly reviewed: readonly { kind: "verdict"; seat: string; verdict: string }[];
    readonly refused: readonly { kind: "refusal"; seat: string; refusal: Refusal }[];
    readonly unavailable: readonly { kind: "unavailable"; seat: string; reason: string }[];
  };
  readonly unknownOutcomeFields: readonly { seatId: string; field: string }[];
}

interface ReviewAdapterRejection {
  readonly kind: string;
  readonly reason: string;
  readonly field?: string;
  readonly seat?: string;
  readonly seatIndex?: number;
  readonly receivedVersion?: unknown;
  readonly supportedVersion?: typeof currentEnvelopeVersion;
  readonly announcedCount?: number;
  readonly deliveredCount?: number;
}

export type ReviewAdapterResult =
  | { readonly ok: true; readonly value: AdaptedReviewEnvelope }
  | { readonly ok: false; readonly rejection: ReviewAdapterRejection };

// Looking up an error by identity avoids invoking traps on values thrown by the input.
const evidenceRejections = new WeakMap<object, ReviewAdapterRejection>();

function reject(kind: string, reason: string, details: Omit<ReviewAdapterRejection, "kind" | "reason"> = {}): never {
  const error = new Error(reason);
  evidenceRejections.set(error, { kind, reason, ...details });
  throw error;
}

const own = Object.hasOwn;
const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const boolean = (value: unknown) => typeof value === "boolean";
const nullable = (check: Check): Check => value => value === null || check(value);
const oneOf = (...values: string[]): Check => value => typeof value === "string" && values.includes(value);

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extraFields(record: Fields, allowed: readonly string[]): string[] {
  return Reflect.ownKeys(record).map(String).filter(field => !allowed.includes(field));
}

function checkOwn(record: Fields, name: string, field: string): void {
  if (!own(record, name) && name in record) {
    reject("non-own-property", `'${field}' is inherited; it must be an own property`, { field });
  }
}

const pool = oneOf("dollars", "claude-cap", "codex-cap", "grok-subscription", "gateway-budget", "muse-cap");
const dispositionFields = ["disposition", "dispositionReason", "survivingRequirements"];
const envelopeFields = [
  "targetBranch", "baseRef", "headSha", "treeClean", "panelStatus",
  "billing", "expectedSeats", "selectedSeatIds", "sidecarRunDir", "sidecarErrors", "seats",
] satisfies readonly (keyof PanelEnvelope)[];

function requireFields(record: Fields, fields: readonly string[], path: string, kind: string,
  reason: (name: string, field: string) => string, seat?: string): void {
  for (const name of fields) {
    const field = path ? `${path}.${name}` : name;
    checkOwn(record, name, field);
    if (!own(record, name)) reject(kind, reason(name, field), { field, ...(seat === undefined ? {} : { seat }) });
  }
}

function validateFields(record: Fields, rules: ReadonlyArray<readonly [string, Check, string]>,
  path: string, kind: string, seat?: string): void {
  for (const [name, check, reason] of rules) {
    if (!check(record[name])) {
      reject(kind, reason, { field: path ? `${path}.${name}` : name, ...(seat === undefined ? {} : { seat }) });
    }
  }
}

function list(value: unknown, path: string, kind: string, visit: (entry: unknown, field: string) => void): void {
  if (!Array.isArray(value)) reject(kind, `${path} must be an array`, { field: path });
  for (let index = 0; index < value.length; index += 1) {
    const field = `${path}.${index}`;
    if (!own(value, index)) reject("non-own-property", `'${field}' is inherited; it must be an own property`, { field });
    visit(value[index], field);
  }
}

function validateBilling(value: unknown): void {
  if (!isRecord(value)) reject("invalid-billing-shape", "billing must be an object", { field: "billing" });
  const required = ["detected", "requested", "overridden", "useGateway", "chargedPools", "warnings"];
  const extra = extraFields(value, [...required, "gatewayBaseUrl"])[0];
  if (extra !== undefined) reject("unknown-billing-field", `billing contains unknown field '${extra}'`, { field: `billing.${extra}` });
  requireFields(value, required, "billing", "missing-billing-field", (_, field) => `${field} is required`);
  checkOwn(value, "gatewayBaseUrl", "billing.gatewayBaseUrl");
  const account = oneOf("work", "personal");
  validateFields(value, [
    ["detected", account, "billing.detected must be 'work' or 'personal'"],
    ["requested", account, "billing.requested must be 'work' or 'personal'"],
    ["overridden", boolean, "billing.overridden must be a boolean"],
    ["useGateway", boolean, "billing.useGateway must be a boolean"],
  ], "billing", "invalid-billing-field");
  list(value.chargedPools, "billing.chargedPools", "invalid-billing-field", (entry, field) => {
    if (!nonBlank(entry)) reject("invalid-billing-field", "billing.chargedPools must contain non-empty strings", { field });
  });
  list(value.chargedPools, "billing.chargedPools", "invalid-billing-field", (entry, field) => {
    if (!pool(entry)) reject("invalid-billing-field", `${field} is not a recognized pool`, { field });
  });
  list(value.warnings, "billing.warnings", "invalid-billing-field", (entry, field) => {
    if (!nonBlank(entry)) reject("invalid-billing-field", "billing.warnings must contain non-empty strings", { field });
  });
  if (own(value, "gatewayBaseUrl") && !nonBlank(value.gatewayBaseUrl)) {
    reject("invalid-billing-field", "billing.gatewayBaseUrl must be a non-empty string", { field: "billing.gatewayBaseUrl" });
  }
}

function validateSidecarError(value: unknown, path: string): void {
  if (!isRecord(value)) reject("invalid-envelope-field", "sidecarErrors entries must be objects", { field: path });
  const fields = ["seatId", "reason"];
  const shape = "sidecarErrors entries must contain only seatId and reason";
  for (const name of fields) {
    const field = `${path}.${name}`;
    checkOwn(value, name, field);
    if (!own(value, name)) reject("invalid-envelope-field", shape, { field });
    if (!nonBlank(value[name])) reject("invalid-envelope-field", "sidecarErrors seatId and reason must be non-empty strings", { field });
  }
  const extra = extraFields(value, fields)[0];
  if (extra !== undefined) reject("invalid-envelope-field", shape, { field: `${path}.${extra}` });
}

function describe(value: unknown): string {
  let serialized: string | undefined;
  try { serialized = JSON.stringify(value); } catch { serialized = undefined; }
  try { return serialized ?? String(value); } catch { return "<unreadable thrown value>"; }
}

function describeThrown(value: unknown): string {
  try {
    const message: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "message") : undefined;
    if (nonBlank(message)) return message;
  } catch { return describe(value); }
  return describe(value);
}

function validateEnvelope(value: unknown): Fields {
  if (!isRecord(value)) reject("invalid-envelope-shape", "the review envelope must be a non-null object");
  requireFields(value, ["version"], "", "missing-envelope-field", () => "review envelope must declare 'version' as an own property");
  if (value.version !== currentEnvelopeVersion && value.version !== previousReviewEnvelopeVersion) {
    reject("unsupported-version", `review envelope version ${describe(value.version)} is unsupported; expected version ${currentEnvelopeVersion}`,
      { field: "version", supportedVersion: currentEnvelopeVersion, receivedVersion: value.version });
  }
  // Stored reviews may still carry the retired tool capability field.
  const extra = extraFields(value, ["version", ...envelopeFields, ...dispositionFields, "stopReason", "verdictSeatCount", "filesNotInPatch", "pullRequestAgent", "reviewServiceVersion", "toolCapability"])[0];
  if (extra !== undefined) reject("unknown-envelope-field", `review envelope contains unknown field '${extra}'`, { field: extra });
  requireFields(value, envelopeFields.slice(0, -1), "", "missing-envelope-field",
    name => `review envelope must declare '${name}' as an own property`);
  requireFields(value, ["seats"], "", "missing-seat-array", () => "review envelope must declare seats as an own property");
  if (!Array.isArray(value.seats)) reject("invalid-seat-array", "review envelope seats must be an array", { field: "seats" });
  validateFields(value, [
    ["targetBranch", nonBlank, "targetBranch must be a non-empty string"],
    ["baseRef", nonBlank, "baseRef must be a non-empty string"],
    ["headSha", nullable(nonBlank), "headSha must be null or a non-empty string"],
    ["treeClean", nullable(boolean), "treeClean must be null or a boolean"],
    ["panelStatus", oneOf("passed", "failed"), "panelStatus must be passed or failed"],
    ["expectedSeats", count, "expectedSeats must be a non-negative safe integer"],
    ["sidecarRunDir", nullable(nonBlank), "sidecarRunDir must be null or a non-empty string"],
  ], "", "invalid-envelope-field");
  validateBilling(value.billing);
  checkOwn(value, "verdictSeatCount", "verdictSeatCount");
  if (own(value, "verdictSeatCount") && !count(value.verdictSeatCount)) {
    reject("invalid-envelope-field", "verdictSeatCount must be a non-negative safe integer", { field: "verdictSeatCount" });
  }
  checkOwn(value, "stopReason", "stopReason");
  if (own(value, "stopReason") && !nonBlank(value.stopReason)) {
    reject("invalid-envelope-field", "stopReason must be a non-empty string", { field: "stopReason" });
  }
  checkOwn(value, "reviewServiceVersion", "reviewServiceVersion");
  if (own(value, "reviewServiceVersion") && !nonBlank(value.reviewServiceVersion)) {
    reject("invalid-envelope-field", "reviewServiceVersion must be a non-empty string", { field: "reviewServiceVersion" });
  }
  checkOwn(value, "pullRequestAgent", "pullRequestAgent");
  if (own(value, "pullRequestAgent") && !pullRequestAgentRecord.safeParse(value.pullRequestAgent).success) {
    reject("invalid-envelope-field", "pullRequestAgent is not a known answer", { field: "pullRequestAgent" });
  }
  checkOwn(value, "filesNotInPatch", "filesNotInPatch");
  if (own(value, "filesNotInPatch")) {
    list(value.filesNotInPatch, "filesNotInPatch", "invalid-envelope-field", (entry, field) => {
      if (typeof entry !== "string" || !entry) reject("invalid-envelope-field", "filesNotInPatch must contain non-empty strings", { field });
    });
  }
  list(value.selectedSeatIds, "selectedSeatIds", "invalid-envelope-field", (entry, field) => {
    if (!nonBlank(entry)) reject("invalid-envelope-field", "selectedSeatIds must contain non-empty strings", { field });
  });
  list(value.sidecarErrors, "sidecarErrors", "invalid-envelope-field", validateSidecarError);
  if (dispositionFields.some(field => field in value)) {
    requireFields(value, dispositionFields, "", "missing-envelope-field", name => `disposition group requires own '${name}'`);
    validateFields(value, [
      ["disposition", oneOf("needs-rewrite"), "disposition must be needs-rewrite"],
      ["dispositionReason", nonBlank, "dispositionReason must be a non-empty string"],
      ["survivingRequirements", nonBlank, "survivingRequirements must be a non-empty string"],
    ], "", "invalid-envelope-field");
  }
  return value;
}

function validateUsage(value: unknown, path: string, seat: string): void {
  if (value === null) return;
  if (!isRecord(value)) reject("invalid-usage-shape", `${path} must be null or an object`, { field: path, seat });
  const tokens = value.pool === "dollars" ? count : nullable(count);
  const checks = [
    ["inputTokens", tokens], ["outputTokens", tokens], ["cachedInputTokens", tokens],
    ["reasoningTokens", nullable(count)], ["apiCalls", nullable(count)], ["pool", nullable(pool)],
    ["costUsd", nullable(entry => typeof entry === "number" && Number.isFinite(entry) && entry >= 0)],
    ["rateCardId", nullable(nonBlank)], ["costUnavailable", nullable(nonBlank)],
  ] as const;
  const extra = extraFields(value, checks.map(([name]) => name))[0];
  if (extra !== undefined) reject("unknown-usage-field", `${path} contains unknown field '${extra}'`, { field: `${path}.${extra}`, seat });
  for (const [name, check] of checks) {
    const field = `${path}.${name}`;
    requireFields(value, [name], path, "missing-usage-field", () => `${field} is required`, seat);
    if (!check(value[name])) reject("invalid-usage-field", `${field} has an invalid value`, { field, seat });
  }
}

const statuses: readonly Status[] = ["reviewed", "under_delivered", "unavailable", "harness_error", "no_output", "truncated", "eval_void", "config_error",
  ...museRefusalStatuses];

function validateUnderDelivery(value: Fields, path: string, seat: string): void {
  for (const name of ["announcedCount", "deliveredCount"]) {
    const field = `${path}.${name}`;
    requireFields(value, [name], path, "missing-under-delivery-count", () => `${field} is required`, seat);
    if (!count(value[name])) reject("invalid-under-delivery-count", `${field} must be a non-negative safe integer`, { field, seat });
  }
  const { announcedCount, deliveredCount } = value;
  if (count(announcedCount) && count(deliveredCount) && deliveredCount > announcedCount) {
    reject("invalid-under-delivery-relation", `seat '${seat}' deliveredCount must not exceed announcedCount`, { seat, announcedCount, deliveredCount });
  }
}

function validateOutcome(value: unknown, path: string, seat: string, typedRefusals: boolean): { status: Status; fields: Fields; extra: string[] } {
  if (!isRecord(value)) reject("malformed-seat-outcome", `seat '${seat}' outcome must be an object`, { field: path, seat });
  const missing = (name: string) => `seat '${seat}' outcome must declare '${name}' as an own property`;
  requireFields(value, ["status"], path, "missing-outcome-field", missing, seat);
  const status = statuses.find(candidate => candidate === value.status);
  if (status === undefined || (isMuseRefusal(status) && (!typedRefusals || parseReviewSeatId(seat, "review")?.provider !== "muse"))) {
    reject("invalid-outcome-field", `seat '${seat}' has an invalid outcome status`, { field: `${path}.status`, seat });
  }
  const hasReview = status === "reviewed" || status === "under_delivered";
  if (isMuseRefusal(status) && own(value, "usage")) {
    reject("invalid-outcome-field", `seat '${seat}' cannot report usage for '${status}'`, { field: `${path}.usage`, seat });
  }
  const metered = status !== "unavailable" && status !== "harness_error" && !isMuseRefusal(status);
  const required = ["status", ...(hasReview ? ["text"] : []), ...(status === "reviewed" ? [] : ["reason"]), ...(metered ? ["usage"] : [])];
  const counts = status === "under_delivered" ? ["announcedCount", "deliveredCount"] : [];
  const allowed = [...required, "verdict", "providerFinishReason", ...counts,
    ...(metered || status === "harness_error" ? ["usageError"] : []),
    ...(status === "harness_error" ? ["text"] : []),
    ...(hasReview ? ["observedModel", "contributorMode", "toolFailureCount", "toolCalls"] : [])];
  for (const name of allowed) checkOwn(value, name, `${path}.${name}`);
  requireFields(value, required, path, "missing-outcome-field", missing, seat);
  if (status === "under_delivered") validateUnderDelivery(value, path, seat);
  const checks = [
    ["toolFailureCount", count, "toolFailureCount must be a nonnegative integer"],
    ["toolCalls", (entry: unknown) => isRecord(entry) && Object.values(entry).every(count), `${path}.toolCalls must map tool names to nonnegative integers`],
    ["observedModel", (entry: unknown) => nonBlank(entry) && entry === entry.trim(), `${path}.observedModel must be string`],
    ["contributorMode", boolean, `${path}.contributorMode must be boolean`],
    ...["text", "reason", "usageError"].map(name => [name, nonBlank, `seat '${seat}' outcome '${name}' must be a non-empty string`] as const),
    ["providerFinishReason", nullable(entry => typeof entry === "string"), `seat '${seat}' providerFinishReason must be a string or null`],
    ["verdict", status === "reviewed" ? nullable(oneOf("SHIP", "HOLD")) : (entry: unknown) => entry === null,
      status === "reviewed" ? `seat '${seat}' outcome verdict must be SHIP, HOLD, or null` :
        `seat '${seat}' has a non-reviewed outcome; non-reviewed outcomes require verdict to be absent or null`],
  ] as const;
  validateFields(value, checks.filter(([name]) => allowed.includes(name) && own(value, name)), path, "invalid-outcome-field", seat);
  if (metered) validateUsage(value.usage, `${path}.usage`, seat);
  return { status, fields: value, extra: extraFields(value, allowed) };
}

function parseSeat(value: unknown, seatIndex: number, typedRefusals: boolean) {
  const path = `seats[${seatIndex}]`;
  if (!isRecord(value)) reject("malformed-seat-entry", `${path} must be an object`, { field: path, seatIndex });
  const seat = own(value, "id") && nonBlank(value.id) ? value.id : path;
  const fields = ["id", "displayName", "model", "metered", "startedAt", "durationMs", "durationSource", "timedOut", "outcome", "score"];
  const extra = extraFields(value, [...fields, "voteWeight", "notSetUp"])[0];
  if (extra !== undefined) reject("unknown-seat-field", `seat '${seat}' contains unknown field '${extra}'`, { field: `${path}.${extra}`, seat });
  requireFields(value, fields, path, "missing-seat-field", name => `seat '${seat}' must declare '${name}' as an own property`, seat);
  if (own(value, "voteWeight") && value.voteWeight !== 0) reject("invalid-seat-field", `seat '${seat}' field 'voteWeight' must be 0`, { field: `${path}.voteWeight`, seat });
  if (own(value, "notSetUp") && value.notSetUp !== true) reject("invalid-seat-field", `seat '${seat}' field 'notSetUp' must be true`, { field: `${path}.notSetUp`, seat });
  const measured = value.durationSource === "measured";
  validateFields(value, [
    ...["id", "displayName", "model"].map(name => [name, nonBlank, `seat '${seat}' field '${name}' must be a non-empty string`] as const),
    ["metered", boolean, `seat '${seat}' field 'metered' must be a boolean`],
    ["startedAt", isISO8601DateTime, `seat '${seat}' field 'startedAt' must be an ISO-8601 timestamp`],
    ["durationSource", oneOf("reported", "measured"), `seat '${seat}' field 'durationSource' must be reported or measured`],
    ["durationMs", entry => count(entry) && (measured || entry > 0), `seat '${seat}' field 'durationMs' must be ${measured ? "a non-negative" : "a positive"} safe integer`],
    ["timedOut", boolean, `seat '${seat}' field 'timedOut' must be a boolean`],
  ], path, "invalid-seat-field", seat);
  const scorePath = `${path}.score`;
  const score = value.score;
  if (!isRecord(score)) reject("invalid-score-shape", `${scorePath} must be an object`, { field: scorePath, seat });
  const scoreFields = ["chargesModelQuality", "inModelHitRate", "excludedFromIntegrity", "chargesHarness"];
  const extraScore = extraFields(score, scoreFields)[0];
  if (extraScore !== undefined) reject("unknown-score-field", `${scorePath} contains unknown field '${extraScore}'`, { field: `${scorePath}.${extraScore}`, seat });
  for (const name of scoreFields) {
    const field = `${scorePath}.${name}`;
    requireFields(score, [name], scorePath, "missing-score-field", () => `${field} is required`, seat);
    if (!boolean(score[name])) reject("invalid-score-field", `${field} must be a boolean`, { field, seat });
  }
  return { seatId: seat, model: value.model as string, outcome: validateOutcome(value.outcome, `${path}.outcome`, seat, typedRefusals) };
}

type ParsedSeat = ReturnType<typeof parseSeat>;
function readTranscripts(value: unknown, seats: readonly ParsedSeat[]): string[] {
  if (!isRecord(value)) reject("invalid-transcripts-shape", "transcripts must be a non-null object keyed by seat id");
  const extra = extraFields(value, seats.map(seat => seat.seatId))[0];
  if (extra !== undefined) reject("unknown-transcript-seat", `transcript supplied for unknown seat '${extra}'`, { seat: extra });
  return seats.map(({ seatId, outcome }) => {
    checkOwn(value, seatId, `transcripts.${seatId}`);
    if (!own(value, seatId)) reject("missing-transcript", `transcript is missing for seat '${seatId}'`, { seat: seatId });
    const transcript = value[seatId];
    if (typeof transcript !== "string") reject("invalid-transcript", `transcript for seat '${seatId}' must be a string`, { seat: seatId });
    if (outcome.status === "reviewed" && transcript.length === 0) {
      reject("invalid-transcript", `reviewed transcript for seat '${seatId}' must not be empty`, { seat: seatId });
    }
    return transcript;
  });
}

function verdictRefusal(seatId: string, detail: string): Refusal {
  const seat = seatId.trim();
  return {
    gate: "verdict-extract",
    precondition: `seat '${seat}' must emit exactly one well-formed VERDICT: <value> line`,
    state: "verdict-extract",
    reason: `seat '${seat}' refused: ${detail}`,
  };
}

function readVerdict(seat: ParsedSeat, transcript: string): string | Refusal {
  const { status, fields } = seat.outcome;
  const extraction = extractMachineVerdict(transcript);
  const typed = status === "reviewed" && own(fields, "verdict");
  const typedVerdict = fields.verdict === "SHIP" || fields.verdict === "HOLD" ? fields.verdict : null;
  if (extraction.status === "parsed") {
    if (!typed || typedVerdict === extraction.verdict) return extraction.verdict;
    const label = typedVerdict === null ? "envelope carries no supported SHIP/HOLD verdict" : `typed verdict '${typedVerdict}'`;
    return verdictRefusal(seat.seatId, `${label} but transcript verdict '${extraction.verdict}' disagrees`);
  }
  const detail = extraction.status === "absent" ? "output contained no VERDICT: line"
    : extraction.status === "ambiguous" ? "output contained multiple VERDICT: lines" : "the VERDICT: line was not well formed";
  const refusal = verdictRefusal(seat.seatId, detail);
  return typed && typedVerdict !== null
    ? verdictRefusal(seat.seatId, `typed verdict '${typedVerdict}' could not be corroborated: ${refusal.reason}`)
    : refusal;
}

function resolveSeat(parsed: ParsedSeat, transcript: string) {
  const { seatId, outcome: { status, fields } } = parsed;
  const bytesArrived = Buffer.byteLength(transcript);
  const clean = status === "reviewed" || (status === "under_delivered" && bytesArrived > 0);
  const dispatch: Dispatch = { bytesArrived, exitStatus: clean ? { kind: "clean", code: 0 } : { kind: "unknown" } };
  const reason = own(fields, "reason") && typeof fields.reason === "string" ? fields.reason : undefined;
  const verdict = clean ? readVerdict(parsed, transcript) : undefined;
  const unavailable = bytesArrived === 0 ? "no-output" : "unknown-exit";
  let state: AdaptedReviewSeatState;
  let refusal: Refusal | undefined;
  if (status === "under_delivered") {
    const liveness: Liveness = verdict === undefined ? { kind: "unavailable", dispatch, reason: unavailable }
      : typeof verdict === "string" ? { kind: "live-with-verdict", dispatch, verdict }
      : { kind: "live-with-parse-failure", dispatch, parseFailure: verdict.reason };
    state = { kind: "under-delivered", reason: reason!, announcedCount: fields.announcedCount as number,
      deliveredCount: fields.deliveredCount as number, liveness };
    if (clean) refusal = {
      gate: "seat-outcome", precondition: "a complete reviewed outcome", state: "refused",
      reason: `Seat ${seatId} under-delivered: ${reason}`,
    };
  } else if (verdict === undefined) {
    state = { kind: isMuseRefusal(status) ? status : "unavailable", reason: reason ?? unavailable };
  } else if (typeof verdict === "string") {
    state = { kind: "reviewed", verdict };
  } else {
    state = { kind: "refused", reason: verdict.reason };
    refusal = verdict;
  }
  return { state, dispatch, refusal, unavailable };
}

function adaptSeats(parsedSeats: readonly ParsedSeat[], transcripts: readonly string[]): AdaptedReviewEnvelope {
  const seats: AdaptedReviewSeat[] = [];
  const reviewed: AdaptedReviewEnvelope["inventory"]["reviewed"][number][] = [];
  const refused: AdaptedReviewEnvelope["inventory"]["refused"][number][] = [];
  const unavailable: AdaptedReviewEnvelope["inventory"]["unavailable"][number][] = [];
  const unknownOutcomeFields: AdaptedReviewEnvelope["unknownOutcomeFields"][number][] = [];
  for (const [index, parsed] of parsedSeats.entries()) {
    const { seatId, model, outcome: { status, fields, extra } } = parsed;
    const transcript = transcripts[index]!;
    const resolved = resolveSeat(parsed, transcript);
    const { state, dispatch, refusal } = resolved;
    if (state.kind === "reviewed") reviewed.push({ kind: "verdict", seat: seatId, verdict: state.verdict });
    else if (refusal) refused.push({ kind: "refusal", seat: seatId, refusal });
    else unavailable.push({ kind: "unavailable", seat: seatId,
      reason: state.kind === "unavailable" || isMuseRefusal(state.kind) ? state.reason : resolved.unavailable });
    const hasReview = status === "reviewed" || status === "under_delivered";
    seats.push({ seatId, model, transcript, dispatch, state,
      ...(hasReview && typeof fields.observedModel === "string" ? { observedModel: fields.observedModel } : {}),
      ...(hasReview && typeof fields.contributorMode === "boolean" ? { contributorMode: fields.contributorMode } : {}),
      ...(hasReview && typeof fields.toolFailureCount === "number" ? { toolFailureCount: fields.toolFailureCount } : {}),
    });
    for (const field of extra) unknownOutcomeFields.push({ seatId, field });
  }
  return { seats, inventory: { reviewed, refused, unavailable }, unknownOutcomeFields };
}

export function adaptReviewEnvelope(envelope: unknown, transcripts: unknown): ReviewAdapterResult {
  try {
    const record = validateEnvelope(envelope);
    const rawSeats = record.seats as unknown[];
    const seats: ParsedSeat[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < rawSeats.length; index += 1) {
      const field = `seats[${index}]`;
      if (!own(rawSeats, index)) reject("missing-seat-entry", `review envelope is missing ${field}`, { seatIndex: index, field });
      const seat = parseSeat(rawSeats[index], index, record.version === currentEnvelopeVersion);
      if (seen.has(seat.seatId)) reject("duplicate-seat-id", `seat '${seat.seatId}' appears more than once`, { seat: seat.seatId });
      seen.add(seat.seatId);
      seats.push(seat);
    }
    if (record.expectedSeats !== seats.length) {
      reject("invalid-envelope-field", `expectedSeats ${String(record.expectedSeats)} does not match ${seats.length} seats`, { field: "expectedSeats" });
    }
    const selected = record.selectedSeatIds as string[];
    if (selected.length !== seats.length || seats.some((seat, index) => seat.seatId !== selected[index])) {
      reject("invalid-envelope-field", "selectedSeatIds must match seats exactly and in order", { field: "selectedSeatIds" });
    }
    return { ok: true, value: adaptSeats(seats, readTranscripts(transcripts, seats)) };
  } catch (error: unknown) {
    const rejection = typeof error === "object" && error !== null ? evidenceRejections.get(error) : undefined;
    return { ok: false, rejection: rejection ?? {
      kind: "unreadable-input", reason: `review adapter input could not be read: ${describeThrown(error)}`,
    } };
  }
}
