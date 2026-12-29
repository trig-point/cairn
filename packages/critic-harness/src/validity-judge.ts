import type { EvidenceAcquisitionResult, EvidenceCheck, EvidenceRecord } from "./judge-evidence.ts";

import { RULESET_VERSION } from "./judge-identity.ts";
import { hashJudgeIdentity } from "./judge-identity-node.ts";

export { RULESET_VERSION };

const BLOCKER_BAR = `BLOCKER BAR (ruling guards-realistic-fixed-list): a finding blocks only when you name what produces its input or state today, with a citation. Accepted producers:

1. Code in this PR or on main that writes it (file:line).
2. A file, store or machine state where it exists now (path, or the count you found).
3. A user or operator action in the product, including a documented runbook or rollback step (name the step).
4. The product's own processes acting during the operation: a scheduler, the sidecar, a retry.
5. A named outside system doing it: a model reply, a library version, an OS or SDK behaviour, a service or machine being down.
6. If the code under review is error handling or recovery, the error it exists to handle.

These are not producers: a control you built, an injected failure, a stepped clock aimed at a boundary, a crash inside a sub-second gap, hand-made malformed input, and two writers on this single-user system. Report those as non-blocking notes, with one line on where telemetry would catch them. A machine that has not taken a Cairn update yet is never a producer (ruling upgrade-members-not-compat): report no finding that rests only on its old version, not even a missing message asking for the update. Data already on a machine (config, rulings, history, stores) must survive an update, also one that fails or is rolled back. A finding that an update loses such data blocks like any other when it names an accepted producer. Low-severity test, doc and convention findings are queued, not blocking.`;

export interface JudgeFinding {
  readonly id: string;
  readonly summary: string;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly locations: readonly string[];
  readonly reviewRevision: string;
  readonly claimPolarity: "asserts-existence" | "asserts-absence" | "other";
}

export interface JudgeIdentity {
  readonly model: string;
  readonly effort: string;
  readonly pool: "dollars" | "gateway-budget";
}

export interface JudgeModelScorer {
  readonly score: (prompt: string, identity: JudgeIdentity) => Promise<{ readonly content: string }>;
}

export type JudgmentRoute = "publish" | "queue";

type ProducerKind = 1 | 2 | 3 | 4 | 5 | 6;
interface FindingProducer {
  readonly kind: ProducerKind;
  readonly cite: string;
}

export interface FindingJudgment {
  readonly findingId: string;
  readonly judgeVersion: string;
  readonly rulesetVersion: string;
  readonly reasoning: string;
  readonly confidence: number;
  readonly rank: number;
  readonly producer: FindingProducer | null;
  readonly route: JudgmentRoute;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
  readonly recordedAt: string;
}

export interface JudgeRouteRecommendation {
  readonly findingId: string;
  readonly recommendedRoute: JudgmentRoute;
  readonly judgeVersion: string;
  readonly rulesetVersion: string;
}

export interface JudgeRoundDecision {
  readonly judgeVersion: string;
  readonly judgments: readonly FindingJudgment[];
  readonly recommendations: readonly JudgeRouteRecommendation[];
}

interface ModelJudgment {
  readonly reasoning: string;
  readonly confidence: number;
  readonly producer: FindingProducer | null;
  readonly subject: "product" | "test" | "doc" | "convention";
}

export class InvalidScorerOutputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidScorerOutputError";
  }
}

export class EvidenceFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceFailedError";
  }
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function judgeVersionFor(identity: JudgeIdentity, rulesetVersion = RULESET_VERSION): string {
  if (!nonBlank(identity?.model) || !nonBlank(identity.effort) ||
      (identity.pool !== "dollars" && identity.pool !== "gateway-budget")) {
    throw new Error("Expected a resolved judge model, effort and pool");
  }
  if (!nonBlank(rulesetVersion)) throw new Error("Expected a judge ruleset version");
  return hashJudgeIdentity(identity, rulesetVersion);
}

export function buildValidityPrompt(finding: JudgeFinding, record: EvidenceRecord): string {
  const evidence = JSON.stringify({
    evidenceId: record.id,
    revision: record.revision,
    provenance: record.provenance,
    checks: record.checks,
  }, null, 2);
  const prose = JSON.stringify({
    id: finding.id,
    summary: finding.summary,
    severity: finding.severity,
    locations: finding.locations,
  }, null, 2);
  const instruction = [
    "Return only JSON with exactly these keys in this order:",
    '{"reasoning":"evidence-grounded explanation","confidence":0.0,"producer":null,"subject":"product"}',
    "Confidence must be between 0 and 1.",
    BLOCKER_BAR,
    'Return producer as {"kind":1,"cite":"file:line"} using the matching kind from 1 to 6 and its concrete citation.',
    "Return producer null when the finding cites no producer, or when its only evidence is the seat's own control, fixture, test or injected failure. Return a producer only for one of the six kinds with a real citation. Do not invent a producer.",
    'Classify the subject of the finding as "product", "test", "doc", or "convention". A test that demonstrates a product problem does not make the subject a test.',
  ].join("\n");
  return [`VERIFIED EVIDENCE\n${evidence}`, `FINDING PROSE\n${prose}`, instruction].join("\n\n");
}

function closingQuoteIndex(raw: string, start: number): number {
  for (let index = start + 1; index < raw.length; index++) {
    if (raw[index] === "\\") index++;
    else if (raw[index] === '"') return index;
  }
  throw new InvalidScorerOutputError("Unterminated JSON string");
}

function isJsonWhitespace(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\n" || character === "\r";
}

function topLevelJsonKeys(raw: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let index = 0; index < raw.length; index++) {
    const character = raw[index];
    if (character === "{" || character === "[") depth++;
    else if (character === "}" || character === "]") depth--;
    else if (character === '"') {
      const end = closingQuoteIndex(raw, index);
      let after = end + 1;
      while (isJsonWhitespace(raw[after])) after++;
      if (depth === 1 && raw[after] === ":") keys.push(JSON.parse(raw.slice(index, end + 1)) as string);
      index = end;
    }
  }
  return keys;
}

function parseProducer(value: unknown): FindingProducer | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidScorerOutputError("model judgment producer must be an object or null");
  }
  const { kind, cite } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || !nonBlank(cite) ||
      (kind !== 1 && kind !== 2 && kind !== 3 && kind !== 4 && kind !== 5 && kind !== 6)) {
    throw new InvalidScorerOutputError("model judgment producer requires an accepted kind and citation");
  }
  return { kind, cite: cite.trim() };
}

export function parseModelJudgment(raw: unknown): ModelJudgment {
  if (typeof raw !== "string") throw new InvalidScorerOutputError("model judgment must be JSON text");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new InvalidScorerOutputError("model judgment is not valid JSON", { cause: error });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidScorerOutputError("model judgment must be an object");
  }
  // JSON.parse discards duplicate keys before the schema can check them.
  const keys = topLevelJsonKeys(raw);
  if (keys.length !== 4 || !["reasoning", "confidence", "producer", "subject"].every(key => keys.includes(key))) {
    throw new InvalidScorerOutputError("model judgment must contain exactly reasoning, confidence, producer and subject");
  }
  const { reasoning, confidence, producer, subject } = parsed as Record<string, unknown>;
  if (typeof reasoning !== "string" || !reasoning.trim()) {
    throw new InvalidScorerOutputError("model judgment reasoning must be non-empty");
  }
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new InvalidScorerOutputError("model judgment confidence must be a finite number between 0 and 1");
  }
  if (subject !== "product" && subject !== "test" && subject !== "doc" && subject !== "convention") {
    throw new InvalidScorerOutputError("model judgment subject is invalid");
  }
  return { reasoning, confidence, producer: parseProducer(producer), subject };
}

export function collectEvidenceRecords(results: readonly EvidenceAcquisitionResult[]): EvidenceRecord[] {
  return results.map(result => {
    if (result.status === "failed") throw new EvidenceFailedError(result.reason);
    if (result.status !== "recorded") throw new EvidenceFailedError("evidence verifier returned an unknown result state");
    return result.record;
  });
}

function validEvidenceCheck(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const check = value as Partial<EvidenceCheck>;
  if ((check.status !== "present" && check.status !== "absent" && check.status !== "unverifiable") ||
      (check.reason !== null && typeof check.reason !== "string")) return false;
  const validLine = typeof check.line === "number" && Number.isSafeInteger(check.line) && check.line > 0;
  switch (check.kind) {
    case "file": return nonBlank(check.file) && check.line === null && check.symbol === null;
    case "line": return nonBlank(check.file) && validLine && check.symbol === null;
    case "symbol": return (check.file === null || nonBlank(check.file)) &&
      (check.line === null || validLine) && nonBlank(check.symbol);
    default: return false;
  }
}

function validateEvidenceRecord(record: EvidenceRecord, evidenceIds: Set<string>): void {
  const { findingId, id, acquiredAt, provenance, checks } = record;
  if (!nonBlank(id) || !nonBlank(acquiredAt) || !nonBlank(provenance?.tool) || !nonBlank(provenance.verifierVersion)) {
    throw new EvidenceFailedError(`incomplete evidence metadata for finding '${findingId}'`);
  }
  if (evidenceIds.has(id)) throw new EvidenceFailedError(`duplicate evidence ID '${id}'`);
  if (!Array.isArray(checks) || !checks.length) throw new EvidenceFailedError(`zero evidence checks for finding '${findingId}'`);
  for (const check of checks) {
    if (!validEvidenceCheck(check)) throw new EvidenceFailedError(`malformed evidence check for finding '${findingId}'`);
  }
  evidenceIds.add(id);
}

function matchEvidence(findings: readonly JudgeFinding[], records: readonly EvidenceRecord[]) {
  const findingsById = new Map<string, JudgeFinding>();
  for (const finding of findings) {
    if (!nonBlank(finding.id) || !nonBlank(finding.reviewRevision)) {
      throw new EvidenceFailedError("expected a non-empty finding ID and review revision");
    }
    if (findingsById.has(finding.id)) throw new EvidenceFailedError(`duplicate finding ID '${finding.id}'`);
    findingsById.set(finding.id, finding);
  }

  const recordsByFinding = new Map<string, EvidenceRecord>();
  const evidenceIds = new Set<string>();
  for (const record of records) {
    const finding = findingsById.get(record.findingId);
    if (!finding) throw new EvidenceFailedError(`unexpected evidence for finding '${record.findingId}'`);
    if (recordsByFinding.has(record.findingId)) {
      throw new EvidenceFailedError(`duplicate evidence for finding '${record.findingId}'`);
    }
    if (record.revision !== finding.reviewRevision) {
      throw new EvidenceFailedError(`stale evidence for finding '${finding.id}': expected '${finding.reviewRevision}', got '${record.revision}'`);
    }
    validateEvidenceRecord(record, evidenceIds);
    recordsByFinding.set(record.findingId, record);
  }

  return findings.map(finding => {
    const record = recordsByFinding.get(finding.id);
    if (!record) throw new EvidenceFailedError(`missing evidence for finding '${finding.id}'`);
    return { finding, record };
  });
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function contradictsMissingSymbol(finding: JudgeFinding, record: EvidenceRecord): boolean {
  if (finding.claimPolarity !== "asserts-absence") return false;
  const summary = finding.summary.toLowerCase();
  return record.checks.some(check => {
    if (check.kind !== "symbol" || check.status !== "present" || !check.symbol.trim()) return false;
    const symbol = escapeRegex(check.symbol.trim().toLowerCase());
    const symbolFirst = new RegExp(`\\b${symbol}\\b\\s+(?:is\\s+not|isn't|never)\\s+(?:defined|declared)\\b`, "u");
    const missingFirst = new RegExp(`\\b(?:missing|no)\\s+(?:definition|declaration)\\s+(?:for|of)\\s+\\b${symbol}\\b`, "u");
    return symbolFirst.test(summary) || missingFirst.test(summary);
  });
}

function rankFor(finding: JudgeFinding, record: EvidenceRecord, confidence: number, unverifiable: boolean): number {
  const contradictingAbsence = !unverifiable && finding.claimPolarity === "asserts-existence" &&
    record.checks.some(check => check.status === "absent");
  const evidenceWeight = contradictingAbsence ? 2 : 0;
  const confidenceWeight = confidence === 0 ? 2 : confidence < 0.5 ? 1 : 0;
  const severityWeight = finding.severity === "medium" ? 1 : finding.severity === "low" ? 2 : 0;
  return evidenceWeight + confidenceWeight + severityWeight;
}

function judgmentReason(contradiction: boolean, unverifiable: EvidenceCheck | undefined): string {
  if (contradiction) return "present symbol contradicts the finding's missing-entity claim";
  if (unverifiable) return `unverifiable evidence: ${unverifiable.reason ?? unverifiable.kind}`;
  return "verified evidence scored";
}

/** Judges a complete round using caller-verified evidence and a resolved model identity. */
export async function judgeFindings(
  findings: readonly JudgeFinding[],
  evidenceRecords: readonly EvidenceRecord[],
  scorer: JudgeModelScorer,
  identity: JudgeIdentity,
  now: () => string = () => new Date().toISOString(),
): Promise<JudgeRoundDecision> {
  return judgePreparedFindings(planJudgeFindings(findings, evidenceRecords), prompt => scorer.score(prompt, identity), judgeVersionFor(identity), now);
}

function planJudgeFindings(findings: readonly JudgeFinding[], evidenceRecords: readonly EvidenceRecord[]) {
  return matchEvidence(findings, evidenceRecords).map(pair => ({
    ...pair, contradiction: contradictsMissingSymbol(pair.finding, pair.record),
  }));
}

export function planSubscriptionFindings(findings: readonly JudgeFinding[], evidenceRecords: readonly EvidenceRecord[],
  judgeVersion: string) {
  const plan = planJudgeFindings(findings, evidenceRecords);
  return {
    scores: plan.filter(item => !item.contradiction).length,
    execute: (score: (prompt: string) => Promise<{ content: string }>, now: () => string) =>
      judgePreparedFindings(plan, score, judgeVersion, now),
  };
}

async function judgePreparedFindings(plan: ReturnType<typeof planJudgeFindings>,
  score: (prompt: string) => Promise<{ readonly content: string }>, judgeVersion: string, now: () => string): Promise<JudgeRoundDecision> {
  const judgments: FindingJudgment[] = [];
  for (const { finding, record, contradiction } of plan) {
    const { reasoning, confidence, producer, subject } = contradiction
      ? { reasoning: "Verified symbol evidence contradicts the finding's missing-entity claim.", confidence: 0, producer: null, subject: "product" }
      : parseModelJudgment((await score(buildValidityPrompt(finding, record)))?.content);
    const unverifiable = record.checks.find(check => check.status === "unverifiable");
    const lowSeverityReviewSubject = finding.severity === "low" && subject !== "product";
    const citationReason = producer ? `producer ${producer.kind}: ${producer.cite}` : "no producer";
    judgments.push({
      findingId: finding.id,
      judgeVersion,
      rulesetVersion: RULESET_VERSION,
      reasoning,
      confidence,
      rank: rankFor(finding, record, confidence, unverifiable !== undefined),
      producer,
      route: !producer || lowSeverityReviewSubject || unverifiable || confidence === 0 ? "queue" : "publish",
      reason: `${citationReason}; ${judgmentReason(contradiction, unverifiable)}`,
      evidenceIds: [record.id],
      recordedAt: now(),
    });
  }
  const recommendations = judgments.map(({ findingId, route, rulesetVersion }) => ({
    findingId, recommendedRoute: route, judgeVersion, rulesetVersion,
  }));
  return { judgeVersion, judgments, recommendations };
}
