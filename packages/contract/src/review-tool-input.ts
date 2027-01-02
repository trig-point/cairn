import { z } from "zod";
import { githubRepositoryNameSchema } from "./github-pull-request.ts";
import { pullRequestAuthorshipSchema } from "./pull-request-authorship.ts";
import { approachNoWordSchema, APPROACH_WORDS, noPanelHeadSchema, normalizeTicketKey, REVIEW_COUNT_RESULTS, REVIEW_TOUCHES, sourceSnapshotSchemas } from "./tracked-work.ts";
import { currentEnvelopeVersion, extractMachineVerdict, isISO8601DateTime, museRefusalStatuses, panelSeatVerdict, REVIEW_COMPANY_NAMES, type ReviewCompany } from "./review-panel.ts";
import { parseReviewSeatId, reviewSettingsUsedSchema } from "./review-model-settings.ts";

export const dispositionActions = ["campaign", "elimination", "education_or_lint", "dismiss"] as const;
export const dispositionSeverities = ["concurrency", "authorization", "data-loss", "cross-module"] as const;
const text = z.string().min(1);
const reviewText = text.refine((value) => value.trim() !== "", { message: "Review text must be nonblank" });
const trimmedText = z.string().trim().min(1);
const dateTime = text.refine(isISO8601DateTime, { message: "Expected an ISO-8601 timestamp" });
const commitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const count = z.number().int().nonnegative();
const price = z.number().nonnegative();
const verdict = z.enum(["pass", "block", "skipped", "unavailable", "unresolved", "error", "no-op"]);
const repo = (schema: typeof text) => schema.refine((value) => value !== "__legacy__", {
  message: 'repo "__legacy__" is reserved for legacy disposition migration',
});

const usageFields = z.strictObject({
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cachedInputTokens: count.nullable(),
  reasoningTokens: count.nullable().default(null),
  apiCalls: count.nullable().default(null),
  pool: z.enum(["dollars", "claude-cap", "codex-cap", "grok-subscription", "gateway-budget", "muse-cap"]).nullable().default(null),
  costUsd: price.nullable().default(null),
  rateCardId: text.nullable().default(null),
  costUnavailable: text.nullable().default(null),
});
const usage = usageFields.refine((value) => value.pool !== "dollars" ||
  (value.inputTokens !== null && value.outputTokens !== null && value.cachedInputTokens !== null),
{ message: "dollars usage requires inputTokens, outputTokens and cachedInputTokens" })
  .refine((value) => (value.costUsd === null) === (value.rateCardId === null),
    { message: "costUsd and rateCardId must be supplied together" })
  .refine((value) => value.costUsd === null || (value.pool === "dollars" && value.costUnavailable === null),
    { message: "A priced seat requires dollar billing and no costUnavailable reason" })
  .refine((value) => value.pool === null || value.costUsd !== null || value.costUnavailable !== null,
    { message: "A billed seat requires either costUsd or costUnavailable" });

const provider = { providerFinishReason: z.string().nullable().optional() };
const metered = { usage: usage.nullable(), usageError: text.optional() };
const modelEvidence = {
  observedModel: text.refine((value) => value === value.trim()).optional(),
  contributorMode: z.boolean().optional(),
  toolFailureCount: count.optional(),
};
const nonReviewVerdict = { verdict: z.null().optional() };
const reason = { ...nonReviewVerdict, reason: text, ...provider };
const outcome = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("reviewed"), ...modelEvidence,
    verdict: z.enum(["SHIP", "HOLD"]).nullable().optional(), text: reviewText, ...provider, ...metered,
  }).refine((value) => {
    if (value.verdict === undefined) return true;
    const { verdict: parsed } = extractMachineVerdict(value.text);
    return value.verdict === (parsed === "SHIP" || parsed === "HOLD" ? parsed : null);
  }, { path: ["verdict"], message: "verdict must match the machine verdict extracted from review text" }),
  z.strictObject({ status: z.enum(["unavailable", ...museRefusalStatuses]), ...reason }),
  z.strictObject({ status: z.enum(["no_output", "truncated", "eval_void", "config_error"]), ...reason, ...metered }),
  z.strictObject({
    status: z.literal("under_delivered"), ...modelEvidence, ...nonReviewVerdict, text: reviewText,
    announcedCount: count, deliveredCount: count, reason: text, ...provider, ...metered,
  }).refine((value) => value.deliveredCount <= value.announcedCount, { message: "deliveredCount must not exceed announcedCount" }),
  z.strictObject({ status: z.literal("harness_error"), ...nonReviewVerdict, reason: text,
    text: z.string().optional(), ...provider, usageError: text.optional() }),
]);

const storedRun = { machine: text, runId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u) };

export const roundInput = z.strictObject({
  version: z.number().int().min(1).max(currentEnvelopeVersion).optional(),
  modelSettings: reviewSettingsUsedSchema.optional(),
  correlationId: text,
  repo: repo(text),
  targetRef: text,
  pr: z.number().int().positive().optional(),
  supersedesRoundKey: trimmedText.optional(),
  changedFiles: z.array(z.string()),
  selectedSeatIds: z.array(text).optional(),
  fastSeatIds: z.array(trimmedText).min(1).optional(),
  expectedSeats: count.optional(),
  neonVotes: z.boolean().optional(),
  census: z.array(z.strictObject({
    seatId: text, outcome, inspected: z.array(text),
    askedModel: text.optional(), askedEffort: trimmedText.optional(),
    startedAt: dateTime.optional(), durationMs: count.optional(),
    durationSource: z.enum(["reported", "measured"]).optional(), timedOut: z.boolean().optional(),
    voteWeight: z.union([z.literal(0), z.literal(1)]).optional(),
    costUsd: price.nullable().optional(),
  })).min(1),
  findings: z.array(z.strictObject({
    id: text, summary: text, severity: z.enum(["high", "medium", "low"]),
    locations: z.array(z.string()), foundBy: text, corroboratedBy: z.array(text),
    assessment: z.enum(["accepted", "false_positive", "hallucination", "unadjudicated"]).optional(),
    critical: z.boolean().optional(), touches: z.array(z.enum(REVIEW_TOUCHES)).optional(),
  })),
  verdictsBySeat: z.record(z.string(), verdict).optional(),
  adjudicator: text.optional(),
  warnedFamilyIds: z.array(trimmedText).optional(),
  disposition: z.literal("needs-rewrite").optional(),
  dispositionReason: trimmedText.optional(),
  survivingRequirements: trimmedText.optional(),
  roundVerdict: z.enum(["SHIP", "HOLD"]).optional(),
  /** The stored panel runs this round judged; left out, a correction keeps them, and an empty list clears them. */
  runs: z.array(z.strictObject(storedRun)).max(40).optional(),
  declinedHolds: z.array(z.strictObject({ ...storedRun, reviewer: text, reason: trimmedText })).max(200).optional(),
});

/** The fields of a stored round's findings that carry no text of a review. */
export const storedFindingMarks = z.array(roundInput.shape.findings.element
  .pick({ severity: true, assessment: true, critical: true, touches: true }).strip());
export type FindingMarks = z.output<typeof storedFindingMarks>;

/** How much review does this commit need? Only the recorded answer is given. */
export const riskReadInput = z.strictObject({
  repo: z.string().regex(/^[\w-]+\/(?!\.\.?$)[\w.-]+$/u),
  pr: z.number().int().positive().optional(),
  commit: text,
  // A "." or ".." part would walk the address GitHub is asked at.
  base: text.refine((base) => !base.split("/").some((part) => part === "." || part === ".."), "base is a branch name").optional(),
  baseCommit: z.string().regex(/^[0-9a-f]{40}$/iu).optional(),
  mergeBase: z.string().regex(/^[0-9a-f]{40}$/iu).optional(),
});
export type RiskReadInput = z.output<typeof riskReadInput>;

const riskLevel = z.enum(["none", "quick", "full"]);
/** What review_risk_read answers, as `--panel auto` reads it. A level or state it doesn't know fails the parse. */
export const riskReadReply = z.object({
  state: z.enum(["calculating", "could-not-decide", "answered"]),
  /** The host's switch; false means the full panel, whatever the level. */
  picksPanel: z.boolean(),
  level: riskLevel.optional(), reasons: z.array(text).optional(), mergeBase: text.nullable().optional(),
  /** Judged at the pull request's present head, not at the asked commit. */
  fromHead: z.literal(true).optional(),
  pr: z.number().int().positive().nullable().optional(),
  commit: commitId.optional(), answeredAt: dateTime.optional(),
  quickSeats: z.array(text).min(1).optional(), scoreVersion: count.optional(), rulesVersion: count.optional(),
});
export type RiskReadReply = z.output<typeof riskReadReply>;

/** What the risk service answered before a run's first reviewer started, or why there was no answer. */
export const askedRiskSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("answered"), level: riskLevel, reasons: z.array(text), commit: commitId, answeredAt: dateTime,
    scoreVersion: count, rulesVersion: count,
  }),
  z.strictObject({
    state: z.literal("could-not-decide"), reasons: z.array(text), commit: commitId, answeredAt: dateTime,
    scoreVersion: count.optional(), rulesVersion: count.optional(),
  }),
  z.strictObject({
    state: z.literal("no-answer"), cause: text, commit: commitId, askedAt: dateTime,
  }),
]);
export type AskedRisk = z.output<typeof askedRiskSchema>;

/** Governing pre-round risk ask for a stored review; "unknown" marks a round stored before asks were recorded. */
export const roundRiskSchema = z.discriminatedUnion("state", [
  ...askedRiskSchema.options,
  z.strictObject({ state: z.literal("unknown"), commit: commitId }),
]);
export type RoundRisk = z.output<typeof roundRiskSchema>;

/** Required review size for a risk answer on the change being judged. */
export function requiredReviewLevel(
  answer: Pick<RiskReadReply, "level" | "reasons"> | undefined,
  unverified?: string,
): Readonly<{ required: "none" | "quick" | "full"; reason: string }> {
  if (unverified !== undefined) return { required: "full", reason: unverified };
  if (answer?.level === "full") return { required: "full", reason: "the risk level is full" };
  if (answer?.level === "quick") return { required: "quick", reason: "the risk level is quick" };
  if (answer?.level === "none") {
    if (answer.reasons?.includes("harmless-text")) return { required: "none", reason: "only text changed" };
    if (answer.reasons?.includes("very-low-score")) return { required: "quick", reason: "the risk level is none, and code still gets the quick panel" };
    return { required: "full", reason: "the host gave no recognized reason to skip review" };
  }
  return { required: "full", reason: "the host could not decide" };
}

/** The operator's word that a risk decision was wrong, or taking it back. */
export const riskWrongInput = z.strictObject({
  number: z.number().int().positive().describe("The change's number in the daily report."),
  level: z.enum(["none", "quick", "full"]).optional().describe("What it should have been."),
  words: text.optional().describe("The operator's words."),
  takeBack: z.literal(true).optional(),
}).refine((call) => call.takeBack ? call.level === undefined && call.words === undefined : call.level !== undefined && call.words !== undefined,
  { message: "pass level and words, or takeBack alone" });
export type RiskWrongInput = z.output<typeof riskWrongInput>;

export const queryInput = z.strictObject({
  repo: text.optional(), pr: z.number().int().positive().optional(), roundId: text.optional(),
  roundKey: text.optional(), seat: text.optional(), verdict: verdict.optional(),
  route: z.enum(["publish", "queue", "suppress"]).optional(),
  from: text.optional(), to: text.optional(), limit: z.number().int().min(1).max(500).optional(),
}).refine((filters) => [filters.pr, filters.roundId, filters.roundKey].filter((value) => value !== undefined).length <= 1,
  { message: "pass at most one of pr, roundId, or roundKey" });

const action = z.enum(dispositionActions);
const severity = z.enum(dispositionSeverities);
const optionalPatchText = trimmedText.nullable().optional();
export const dispositionInput = z.strictObject({
  repo: repo(trimmedText), clusterKey: trimmedText, action,
  appliedRemedy: optionalPatchText, failedFixHistory: z.array(trimmedText).nullable().optional(),
  dismissalReason: optionalPatchText, dismissalExpiresAt: dateTime.nullable().optional(),
  severityClass: severity.nullable().optional(), familyLabel: optionalPatchText,
}).refine((value) => value.action === "dismiss"
  ? value.dismissalReason != null && value.dismissalExpiresAt != null
  : value.dismissalReason == null && value.dismissalExpiresAt == null,
{ message: "A dismissal requires a reason and expiry, which are only valid on a dismissal" });

export const dispositionQueryInput = z.strictObject({
  repo: trimmedText.optional(), clusterKey: trimmedText.optional(), action: action.optional(),
  severityClass: severity.optional(), familyLabel: trimmedText.optional(), asOf: dateTime.optional(),
});
export const familyLabelsInput = z.strictObject({});

export const recurrenceInput = z.strictObject({
  repo: trimmedText.optional(),
  from: text.optional(),
  to: text.optional(),
  windowDays: z.number().int().min(1).max(3650).optional(),
}).refine((filters) => filters.from === undefined || filters.windowDays === undefined,
  { message: "from cannot be combined with windowDays" });
export const scorecardInput = z.strictObject({
  repo: text.optional(),
  seat: text.optional(),
  from: text.optional(),
  to: text.optional(),
});

export const reportInput = z.strictObject({ date: z.iso.date().describe("Eastern calendar day, YYYY-MM-DD.") });
export const reportReadInput = reportInput.extend({ data: z.boolean().optional().describe("Also return the figures as JSON.") });
/** What review_report answers, as the MCP tool reads it. */
export const reportReplyText = z.object({ content: z.tuple([z.object({ text: z.string() })]), isError: z.boolean().optional() });
export const reportStoreError = z.object({ code: z.string(), message: z.string() });
export const storedReport = z.looseObject({ markdown: z.string().min(1) });

const NO_TICKET_KEY = "Expected a ticket key such as ABC-12";
/** The tickets one approach check names, each once and in one order, so the same list typed two ways is one request. */
export const approachTickets = z.array(z.string().transform((raw, context) => {
  const key = normalizeTicketKey(raw);
  if (key === undefined) context.addIssue({ code: "custom", message: NO_TICKET_KEY });
  return key ?? z.NEVER;
})).min(1, NO_TICKET_KEY).max(20).transform((keys) => [...new Set(keys)].sort());

const seatId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);
/** A seat's word alone, or a fixed reason for none, so no text of a review can be stored. */
const approachModel = { askedModel: text.optional(), askedEffort: trimmedText.optional(), observedModel: text.optional() };
const approachSeat = z.union([
  z.strictObject({ seatId, ...approachModel, word: z.enum(APPROACH_WORDS),
    requirements: z.union([z.number().int().positive(), z.literal("not-numbered")]).optional() })
    .refine((seat) => seat.requirements === undefined || seat.word === "APPROVE WITH REQUIREMENTS",
      { message: "Invalid requirements: only APPROVE WITH REQUIREMENTS has them" }),
  z.strictObject({ seatId, ...approachModel, noWord: approachNoWordSchema }),
]);
export const approachRecordInput = z.strictObject({
  tickets: approachTickets,
  modelSettings: reviewSettingsUsedSchema.optional(),
  runId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u),
  round: z.enum(["R1", "R2", "R3"]).refine((round) => round === "R2",
    { message: "Only the second round (R2) is stored: in R1 no seat has read the others' findings yet, and R3 chooses between options and approves nothing" }),
  seats: z.array(approachSeat).min(1).max(20)
    .refine((seats) => new Set(seats.map((seat) => seat.seatId)).size === seats.length, { message: "Name each asked seat once" }),
  /** False for a run that was stopped, such as at its time limit; it is never an approval. */
  complete: z.boolean(),
  endedAt: dateTime.transform((value) => new Date(value).toISOString()),
});
export type ApproachRecord = z.output<typeof approachRecordInput>;
/** What the store answers once a check is stored, or was before. */
export const approachRecorded = z.strictObject({
  ok: z.literal(true), status: z.enum(["recorded", "already_recorded"]), runId: text, tickets: z.array(text).min(1),
});
export type ApproachRecorded = z.output<typeof approachRecorded>;

const storedRunId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/u);
const repositoryName = z.string().regex(/^[a-z0-9-]+\/[a-z0-9_.-]+$/u);
/** Why a run is not complete; a complete run has none. */
export const panelStopCodes = ["stopped", "time-limit", "checkout-unverified", "checkout-changed", "results-not-written", "failed"] as const;
export type PanelStopCode = (typeof panelStopCodes)[number];

/** Not strict, so a verdict sent along is dropped: the only verdict kept is the one read from the text. */
const storedSeat = z.object({
  seatId, askedModel: text, askedEffort: trimmedText.optional(), observedModel: text.optional(), cannotRunHere: z.boolean(), votes: z.boolean(),
  status: text, text: z.string(), startedAt: dateTime, durationMs: count,
  /** Runs stored by an older Cairn have none of these. The billing rules of a round's usage are left out: they must not cost the run. */
  reason: text.optional(), durationSource: z.enum(["reported", "measured"]).optional(), timedOut: z.boolean().optional(),
  usage: usageFields.optional(),
}).transform((seat) => ({ ...seat, verdict: panelSeatVerdict(seat.status, seat.text) }));

/** Who worked on the reviewed pull request when the round was asked for. */
export const pullRequestAgentRecord = z.strictObject({
  commit: z.string(), askedAt: z.string(),
  state: z.enum(["worker", "orchestrator", "not-open", "not-known"]),
  repository: z.string().optional(), number: z.number().int().positive().optional(),
  agent: z.string().optional(), machine: z.string().optional(),
  // The ticket through which the agent was found; without it the agent was named.
  ticket: z.string().optional(),
  reason: z.string().optional(),
  authorship: pullRequestAuthorshipSchema.optional(),
});
export type PullRequestAgentRecord = z.output<typeof pullRequestAgentRecord>;

const setUpReviewer = z.strictObject({ seatId, state: z.enum(["set-up", "not-set-up", "unknown", "left-out-for-author"]) })
  .refine(({ seatId, state }) => {
    if (state !== "left-out-for-author") return true;
    const identity = parseReviewSeatId(seatId, "review");
    return identity?.kind === "reviewer" && identity.optionalWithoutVerdict === true;
  }, { path: ["state"], message: "left-out-for-author requires a reviewer whose verdict is optional" });
export type ReviewSetUpAnswer = z.output<typeof setUpReviewer>;
const setUpReviewers = z.array(setUpReviewer).max(100);

export const MAX_PANEL_RUN_SEATS = 40;

export const panelRunInput = z.strictObject({
  reviewServiceVersion: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u).optional(),
  modelSettings: reviewSettingsUsedSchema.optional(),
  fastSeatIds: z.array(trimmedText).min(1).optional(),
  pullRequestAgent: pullRequestAgentRecord.optional(),
  pullRequest: z.strictObject({ repository: repositoryName, number: z.number().int().positive() }).optional(),
  version: z.literal(1), runId: storedRunId, repository: repositoryName, commit: commitId, tree: commitId,
  targetBranch: text, targetCommit: commitId, mergeBase: commitId,
  changedFiles: z.array(z.string()), filesNotInPatch: z.array(z.string()),
  cleanBefore: z.boolean(), cleanAfter: z.boolean(),
  complete: z.boolean(), stopCode: z.enum(panelStopCodes).nullable(),
  brief: z.strictObject({ text: z.string(), bytes: count, sha256: z.string().regex(/^[a-f0-9]{64}$/u) }),
  seats: z.array(storedSeat).min(1).max(MAX_PANEL_RUN_SEATS)
    .refine((seats) => new Set(seats.map((seat) => seat.seatId)).size === seats.length, { message: "Name each seat once" }),
  /** What the calling computer says about every reviewer it knows, chosen for this run or not. */
  setUp: setUpReviewers.optional(),
  setUpAt: dateTime.optional(),
  enabledOnly: z.literal(true).optional(),
  /** What the risk level said and which panel ran for it: code whose level was "none" gets the quick panel. */
  panelChoice: z.strictObject({ panel: z.enum(["quick", "full"]), level: riskLevel, reasons: z.array(text),
    scoreVersion: count, rulesVersion: count }).optional(),
  /** What the risk service answered before this run's first reviewer started, or why no answer arrived. */
  askedRisk: askedRiskSchema.optional(),
}).refine((run) => run.complete === (run.stopCode === null), { message: "Only an incomplete run has a stop code" });
export type PanelRunRecord = z.output<typeof panelRunInput>;
export type PanelRunWrite = z.input<typeof panelRunInput>;
export const panelRunRecorded = z.strictObject({ ok: z.literal(true), status: z.enum(["recorded", "already_recorded"]), runId: text });

/** Asks the host to store that a commit needs no panel. The level and its reasons come from the host's own answer, never from here. */
export const noPanelInput = z.strictObject({ runId: storedRunId, repository: repositoryName, commit: commitId, targetBranch: text,
  mergeBase: commitId, scoreVersion: count, rulesVersion: count, pr: z.number().int().positive().exactOptional() });
export type NoPanelRecord = z.output<typeof noPanelInput>;

/** Whether reviewers of only one company are set up now. `unknown`: no computer has reported. */
export const companiesNowSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("one"), line: z.string() }),
  z.strictObject({ state: z.enum(["none", "several", "unknown", "not-read"]) }),
]);
export type CompaniesNow = z.output<typeof companiesNowSchema>;

/** What setup says about its own computer, so that the answer counts before its next review. `at` is its own time, like a run's. */
export const panelSetUpInput = z.strictObject({ runId: storedRunId, at: dateTime, setUp: setUpReviewers, enabledOnly: z.literal(true).optional() });
export type PanelSetUpRecord = z.output<typeof panelSetUpInput>;

const decidedFinding = {
  summary: trimmedText, severity: z.enum(["high", "medium", "low"]), locations: z.array(text).default([]),
  foundBy: text.describe("The reviewer's name or seat ID, or me for your own finding."), corroboratedBy: z.array(text).default([]),
};
const touches = z.array(z.enum(REVIEW_TOUCHES));
/** What an agent decided about one stored run: the whole list, so what it leaves out is gone. */
export const runDecisionsInput = z.strictObject({
  findings: z.array(z.discriminatedUnion("assessment", [
    z.strictObject({ assessment: z.literal("accepted"), ...decidedFinding, critical: z.boolean(), touches }),
    z.strictObject({ assessment: z.enum(["false_positive", "hallucination"]), ...decidedFinding, reason: trimmedText,
      critical: z.boolean().exactOptional(), touches: touches.exactOptional() }),
  ])).max(500),
  declinedHolds: z.array(z.strictObject({ reviewer: text, reason: trimmedText })).max(40).default([]),
  pr: z.number().int().positive().exactOptional().describe("The pull request; left out, the recorded one stays."),
});
export const findingsRecordInput = runDecisionsInput.extend({
  runId: storedRunId, machine: text.exactOptional().describe("The computer that ran it; this one by default."),
});
export type FindingsRecord = z.output<typeof findingsRecordInput>;

export const panelRunReadInput = z.union([
  // Stored names and commits are lower case, so a caller's capitals are folded on the way in.
  z.strictObject({ repository: z.string().toLowerCase().pipe(repositoryName), commit: z.string().toLowerCase().pipe(commitId), targetBranch: text.optional(), page: z.number().int().min(1).optional() }),
  z.strictObject({ machine: text, runId: storedRunId }),
]);
/** The same two questions as one object, the shape an MCP tool can declare. */
export const panelRunReadToolInput = z.strictObject({
  repository: z.string().optional().describe("owner/name"), commit: z.string().optional().describe("Full commit ID."),
  targetBranch: z.string().optional().describe("Count the runs against this branch; the newest run's by default."),
  page: z.number().int().min(1).optional(), machine: z.string().optional(), runId: z.string().optional(),
});
export type PanelRunRead = z.output<typeof panelRunReadInput>;

/** A stored round's findings in the form the repair check reads. */
export const storedRepairFindings = z.array(roundInput.shape.findings.element
  .pick({ id: true, summary: true, severity: true, locations: true, assessment: true, critical: true, touches: true, foundBy: true })
  .extend({ reason: z.string().optional() }).strip());

/** Holds a merge until somebody answers it: critical, touching something sensitive, or sorted by nobody. */
export function isOpenAndSerious({ assessment, critical, touches }: Pick<z.output<typeof storedRepairFindings>[number], "assessment" | "critical" | "touches">): boolean {
  if (assessment === "false_positive" || assessment === "hallucination") return false;
  return critical !== false || touches === undefined || touches.length > 0;
}

export const repairMoveGrounds = ["old", "not-live", "low"] as const;
export type RepairMoveGround = (typeof repairMoveGrounds)[number];

const repairQuestion = {
  repository: z.string().toLowerCase().pipe(repositoryName), pr: z.number().int().positive(), head: z.string().toLowerCase().pipe(commitId),
  targetBranch: trimmedText,
  headDiff: z.strictObject({ mergeBase: commitId, files: z.array(z.string().min(1)) }).exactOptional(),
  /** Every model that wrote part of the repair by its full name, or "person". */
  authors: z.array(trimmedText).min(1).max(20),
  /** Findings intentionally left out of the repair, each with the ticket tracking it and ground when required. */
  moved: z.array(z.strictObject({ finding: trimmedText, ticket: trimmedText, ground: z.enum(repairMoveGrounds).optional() })).max(200),
};
export const repairStartInput = z.strictObject({ ...repairQuestion, startable: z.array(text).max(20) });
export type RepairStart = z.output<typeof repairStartInput>;
/** What an agent gives the tool that runs `cairn review-repair`. */
export const repairToolInput = z.strictObject({
  repo: z.string().describe("Absolute path of a checkout of the repository."), repository: z.string().describe("owner/name"),
  pr: z.number().int().positive(), head: z.string().describe("Full commit ID of the pull request's head."),
  targetBranch: z.string().optional().describe("Target branch of the pull request (default: main)."),
  authors: z.array(z.string()).min(1).describe('Every model that wrote part of the repair by its full name, or "person".'),
  moved: z.array(z.string()).optional().describe("<finding>=<ticket>[:old|not-live|low] for each finding a ticket has now. Serious findings require a ground."),
  requestId: z.string().describe("8 to 128 lowercase letters or digits. The same ID returns the same run's answer."),
});
export type RepairToolInput = z.output<typeof repairToolInput>;
export const repairRecordInput = z.strictObject({
  ...repairQuestion, reviewed: commitId, reviewDigest: text, basisMergeBase: commitId.exactOptional(), askedModel: text, observedModel: text.optional(),
  text: z.string().min(1).max(256 * 1024),
});
export type RepairRecord = z.output<typeof repairRecordInput>;
export type RepairFinding = Readonly<{
  name: string; commit: string; round: string; id: string; severity: string; places: readonly string[]; summary: string;
  state: "open" | "optional" | "closed"; serious: boolean; reason?: string;
}>;
export type RepairFindingRef = Readonly<{ name: string; commit: string; round: string; id: string }>;
/** What the host gives a command that may start the check. */
export type RepairReady = Readonly<{ result: "ready"; reviewed: string; mergeBase: string; targetBranch: string;
  findings: readonly RepairFinding[]; reviewDigest: string; models: readonly string[] }>;
export type RepairReceipt = RepairRecord & Readonly<{ findings: readonly RepairFindingRef[]; result: "pass" | "fail"; machine: string; receivedAt: string }>;
export type RepairAnswer = Readonly<{ result: "pass" | "fail"; receipt: RepairReceipt }> | Readonly<{ result: "not-needed" }>
  | Readonly<{ result: "not-checked"; cause: string; receipt?: RepairReceipt }> | Readonly<{ result: "not-read"; cause: string }>;

/** The one closing line of a repair check, which must be its last; an answer with two of them decides nothing. */
export function repairClosing(answer: string) {
  const lines = answer.trim().split(/\r?\n/u).map((line) => line.trim());
  const last = lines.at(-1)!;
  if (lines.filter((line) => line.startsWith("REPAIR:")).length !== 1) return undefined;
  if (last === "REPAIR: PASS") return { result: "pass" as const, line: last };
  const [, reason, subject = ""] = /^REPAIR: FAIL (not-fixed|new-fault|unrelated) (\S.*)$/u.exec(last) ?? [];
  if (reason === "not-fixed") return { result: "fail" as const, line: last, finding: subject };
  const file = reason === "new-fault" ? /^(.+):\d+$/u.exec(subject)?.[1] : reason && subject;
  return file ? { result: "fail" as const, line: last, reason, file } : undefined;
}

export const MAX_REVIEWS_PULL_REQUESTS = 1_000;
export const MAX_REVIEWS_TICKETS = 1_000;
export const GITHUB_COMPARE_FILE_LIMIT = 300;
const reviewedPullRequest = z.strictObject({ repository: trimmedText, number: z.number().int().positive() });
/** The host's own read. The sizes of `pullRequests` and `tickets` are checked where they are answered, so a list that is too long gets a named reason. */
export const reviewsInput = z.strictObject({
  /** With a `head`, the answer is the count of that commit's stored reviews. */
  pullRequests: z.array(reviewedPullRequest.extend({ head: commitId.exactOptional(), targetBranch: trimmedText.exactOptional(),
    mergeBase: commitId.exactOptional(), noPanel: noPanelHeadSchema.exactOptional() })),
  tickets: z.array(trimmedText),
  /** Also asks for the seat tokens of these pull requests, and for the rounds since then that name no pull request. The host sends these in batches, so a longer list is refused as invalid input. */
  tokens: z.strictObject({ pullRequests: z.array(reviewedPullRequest).max(MAX_REVIEWS_PULL_REQUESTS), since: z.iso.datetime() }).exactOptional(),
});
export type ReviewsInput = z.infer<typeof reviewsInput>;

const mergePull = reviewedPullRequest.extend({ head: commitId, targetBranch: trimmedText, mergeBase: commitId.exactOptional(),
  baseTip: commitId.exactOptional(), headFiles: z.array(z.string().min(1)).exactOptional() });
export const mergeReviewsInput = z.strictObject({ pullRequests: z.array(mergePull).max(MAX_REVIEWS_PULL_REQUESTS) });
export type MergeReviewsInput = z.infer<typeof mergeReviewsInput>;
const replayCompanies = z.custom<ReviewCompany>((name) => typeof name === "string" && Object.hasOwn(REVIEW_COMPANY_NAMES, name));
const replayMerges = z.array(mergePull.extend({ mergedAt: z.iso.datetime() })).length(50);
export const readinessReplayManifest = z.union([
  z.strictObject({ merges: replayMerges, requiredCompanies: z.array(replayCompanies).optional() }),
  replayMerges.transform((merges) => ({ merges, requiredCompanies: undefined })),
]);

const findingRef = z.object({ commit: text, round: text, id: text });
const mergeFinding = findingRef.extend({
  ...storedRepairFindings.element.omit({ id: true, locations: true, reason: true }).shape,
  places: z.array(z.string()), ticket: text.optional(), ground: z.enum(repairMoveGrounds).optional(),
  declaredWrong: z.object({ by: text.nullable(), reason: text }).optional(),
});
const runRef = z.object(storedRun);
const declinedHold = runRef.extend({ commit: commitId, reviewer: text, reason: text, recordedBy: text.optional() });
const mergeReceipt = repairRecordInput.extend({
  result: z.enum(["pass", "fail"]), findings: z.array(findingRef.extend({ name: text })), machine: text, receivedAt: dateTime,
});
const mergeRepair = z.discriminatedUnion("result", [
  z.object({ result: z.enum(["pass", "fail"]), receipt: mergeReceipt }),
  z.object({ result: z.literal("not-needed") }),
  z.object({ result: z.literal("not-read"), cause: text }),
  z.object({ result: z.literal("not-checked"), cause: text, receipt: mergeReceipt.optional() }),
]);
const reviewFiles = z.array(z.strictObject({ path: text, readers: z.array(text).readonly() })).readonly();
const reviewProof = z.strictObject({
  reviewed: commitId, mergeBase: commitId, version: count,
  runs: z.array(runRef).readonly(), files: reviewFiles, excludedPaths: z.array(text).readonly(),
  reviewServiceVersion: text.exactOptional(),
  aidbReview: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("published"), path: text, sha256: z.string().regex(/^[0-9a-f]{64}$/u), publishedAt: dateTime }),
    z.strictObject({ status: z.literal("failed"), error: z.string(), attemptedAt: dateTime }),
  ]).exactOptional(),
});
export const mergeReviewsReply = z.array(mergePull.extend({
  round: sourceSnapshotSchemas.reviews.shape.pullRequests.element.shape.round,
  headCount: z.object({
    result: z.enum(REVIEW_COUNT_RESULTS), missing: z.array(z.string()),
    size: z.enum(["neither", "quick", "full"]).exactOptional(), fullMissing: z.array(text).readonly().exactOptional(),
    usableCount: count.exactOptional(),
    openHolds: z.array(runRef.extend({ reviewer: text })), unrecordedRuns: z.array(runRef),
    reviewers: z.array(z.object({ reviewer: text, effective: z.enum(["SHIP", "HOLD", "declined"]), reasons: z.array(z.string()) })),
  }),
  proof: reviewProof.exactOptional(),
  basisProof: reviewProof.exactOptional(),
  repair: mergeRepair,
  basis: z.object({ reviewed: commitId, reviewDigest: text.optional(), size: z.enum(["quick", "full"]).exactOptional(),
    usableCount: count.exactOptional(), fullMissing: z.array(text).exactOptional() }).nullable(),
  newerRuns: z.array(runRef.extend({ commit: commitId, at: dateTime })),
  findings: z.array(mergeFinding),
  declinedHolds: z.array(declinedHold),
  risk: z.object({ state: riskReadReply.shape.state, level: riskLevel.optional(), reasons: z.array(text) }).exactOptional(),
  roundRisk: roundRiskSchema.exactOptional(),
}));
export type MergeReview = z.infer<typeof mergeReviewsReply>[number];

/** A rename the host has checked with GitHub, or a former name to take out again. */
export const repositoryLinkInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("link"), githubId: z.int().positive(), from: githubRepositoryNameSchema, to: githubRepositoryNameSchema }),
  z.strictObject({ action: z.literal("forget"), name: githubRepositoryNameSchema }),
]);
export type RepositoryLinkInput = z.infer<typeof repositoryLinkInput>;

export function reviewDateError(filters: Pick<RecurrenceFilters, "from" | "to">): string | undefined {
  const { from, to } = filters;
  if (from !== undefined && !isISO8601DateTime(from)) return "from must be an ISO-8601 timestamp";
  if (to !== undefined && !isISO8601DateTime(to)) return "to must be an ISO-8601 timestamp";
  if (from !== undefined && to !== undefined && Date.parse(from) > Date.parse(to)) return "from must not be later than to";
  return undefined;
}
export { reviewDateError as recurrenceDateError };

const rowTotals = z.strictObject({
  reviews: z.number().int(),
  hits: z.number().int(),
  misses: z.number().int().nullable(),
  falsePositives: z.number().int(),
  hallucinations: z.number().int(),
  unreachable: z.number().int(),
});

export const scorecardVerifyInput = z.strictObject({
  contract: z.strictObject({
    targetPath: text,
    rowLabels: z.array(text),
    blockquoteCount: count,
    totals: z.record(z.string(), rowTotals),
    floor: count,
  }).refine((contract) => contract.rowLabels.every((label) => Object.hasOwn(contract.totals, label)),
    { message: "contract.totals must hold an entry for every row label" })
    .describe("The contract returned by review_scorecard_markdown for the emission just written."),
});

export type RoundFilters = z.infer<typeof queryInput>;
export type DispositionFilters = z.infer<typeof dispositionQueryInput>;
export type RecurrenceFilters = z.infer<typeof recurrenceInput>;
export type RunningTotalsContract = z.infer<typeof scorecardVerifyInput>["contract"];
export type RunningTotalsRow = RunningTotalsContract["totals"][string];

const batchId = z.number().int().positive();
const seatList = z.array(text).optional();
export const backfillInput = z.strictObject({
  apply: z.boolean().optional(),
  sourcePaths: z.array(text).min(1).max(10).optional(),
  supersede: batchId.optional(),
  acceptWidening: seatList,
  acceptDroppedSeats: seatList,
  acceptShortfall: z.array(z.strictObject({ seat: text, reason: trimmedText })).optional(),
  reactivate: batchId.optional(),
  list: z.literal(true).optional(),
  batchId: batchId.optional(),
  limit: z.number().int().positive().max(500).optional(),
  offset: z.number().int().nonnegative().optional(),
}).superRefine((input, context) => {
  for (const message of backfillModeProblems(input)) context.addIssue({ code: "custom", message });
});
export type BackfillInput = z.infer<typeof backfillInput>;

/** Shared mode rule for the fleet wire's operation-ID check and the data host's dispatch. */
export function backfillMode(input: Readonly<Record<string, unknown>>): "list" | "reactivate" | "apply" | "preview" {
  if (input.list === true) return "list";
  if (Object.hasOwn(input, "reactivate") && input.reactivate !== undefined) return "reactivate";
  return input.apply === true ? "apply" : "preview";
}

function backfillModeProblems(input: BackfillInput): string[] {
  const parseFields = [input.sourcePaths, input.supersede, input.acceptWidening, input.acceptDroppedSeats, input.acceptShortfall]
    .some((value) => value !== undefined);
  const paging = input.batchId !== undefined || input.limit !== undefined || input.offset !== undefined;
  const mode = backfillMode(input);
  if (mode === "list") {
    return [
      ...(input.reactivate !== undefined || input.apply !== undefined || parseFields
        ? ["list mode cannot include parse, apply, or reactivate fields"] : []),
      ...((input.limit !== undefined || input.offset !== undefined) && input.batchId === undefined
        ? ["limit and offset require batchId"] : []),
    ];
  }
  if (mode === "reactivate") {
    return [
      ...(input.apply !== true ? ["reactivate requires apply: true"] : []),
      ...(parseFields || paging ? ["reactivate mode cannot include parse or list fields"] : []),
    ];
  }
  return [...(paging ? ["batchId, limit, and offset require list: true"] : []), ...acceptanceProblems(input)];
}

function acceptanceProblems(input: BackfillInput): string[] {
  const problems: string[] = [];
  if (input.acceptWidening !== undefined && input.supersede === undefined) problems.push("acceptWidening requires a supersede");
  if (input.acceptDroppedSeats !== undefined && (!input.apply || input.supersede === undefined)) {
    problems.push("acceptDroppedSeats requires an applying supersede");
  }
  if (input.acceptShortfall !== undefined && input.supersede === undefined) problems.push("acceptShortfall requires a supersede");
  for (const [field, seats] of [["acceptWidening", input.acceptWidening], ["acceptDroppedSeats", input.acceptDroppedSeats],
    ["acceptShortfall", input.acceptShortfall?.map((entry) => entry.seat)]] as const) {
    if (seats !== undefined && new Set(seats).size !== seats.length) problems.push(`${field} must not contain duplicate seats`);
  }
  return problems;
}

export const judgeRoundInput = z.strictObject({ roundKey: trimmedText, repoRoot: trimmedText, skip: z.boolean().optional() });

export const JUDGE_HANDOFF_ENV = "CAIRN_REVIEW_JUDGE_CREDENTIAL_REF";

export function isJudgeCredentialReference(value: string): boolean {
  return /^seat-[A-Za-z0-9]{6}$/u.test(value);
}
