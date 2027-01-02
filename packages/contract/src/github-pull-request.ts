import { z } from "zod";
import { DESIGN_DECISION_MAX_WORDS_CHARS } from "./design-decision.ts";
import { normalizeRepositoryKey } from "./repository-key.ts";

export const GITHUB_PULL_REQUEST_PATH = "/api/github/pull-request";
export const GITHUB_MERGE_DEADLINE_ENV = "CAIRN_GITHUB_MERGE_DEADLINE_NS";
export const GITHUB_MERGE_EXPIRED_EXIT = 75;
export const GITHUB_MERGE_TIMEOUT_EXIT = 124;
export const GITHUB_MERGE_WINDOW_MS = 30_000;
export const githubMergeShaSchema = z.string().length(40).regex(/^[a-f0-9]{40}$/u);

/** The largest value of GraphQL's 32-bit signed `Int`. */
const GRAPHQL_INT_MAX = 2 ** 31 - 1;

/** `owner/name` only: an address or a `.git` suffix normalizes to something else. */
export const githubRepositoryNameSchema = z.string().refine((value) => normalizeRepositoryKey(value) === value.toLowerCase());

/** Why any GitHub lookup answers with no facts. */
export const githubLookupRefusalSchema = z.enum(["unavailable", "not-connected", "no-access", "not-found", "quota", "failed"]);

export const githubPullRequestRequestSchema = z.strictObject({
  repository: githubRepositoryNameSchema,
  number: z.int().positive().max(GRAPHQL_INT_MAX),
});

const count = z.int().nonnegative();
const checkCountsSchema = z.strictObject({ passed: count, failed: count, skipped: count, running: count });

/** The head commit's checks. `none` means it has none; `unknown` means they could not be read. */
const checksSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.enum(["passed", "failed", "skipped", "running"]), counts: checkCountsSchema.optional() }),
  z.strictObject({ state: z.enum(["none", "unknown"]) }),
]);

export const githubPullRequestSchema = z.strictObject({
  title: z.string().min(1),
  headBranch: z.string().min(1).optional(),
  state: z.enum(["open", "draft", "closed", "merged"]),
  checks: checksSchema,
  reviewDecision: z.enum(["approved", "changes-requested", "review-required", "none"]),
});

export const githubPullRequestResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("read"),
    pullRequest: githubPullRequestSchema,
    /** When GitHub answered; an answer may be kept for a while. */
    readAt: z.iso.datetime(),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: githubLookupRefusalSchema,
  }),
]);

export type GitHubPullRequestRequest = z.infer<typeof githubPullRequestRequestSchema>;
export type GitHubPullRequest = z.infer<typeof githubPullRequestSchema>;
export type GitHubPullRequestResponse = z.infer<typeof githubPullRequestResponseSchema>;
export type GitHubLookupRefusal = z.infer<typeof githubLookupRefusalSchema>;

/** A POST, so following a link or loading an image never spends GitHub quota. */
export async function requestGitHubPullRequest({ repository, number, accessToken, signal }: GitHubPullRequestRequest & Readonly<{
  accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<GitHubPullRequestResponse> {
  const headers = new Headers({ "content-type": "application/json" });
  if (accessToken !== undefined) headers.set("authorization", `Bearer ${accessToken}`);
  const response = await fetch(GITHUB_PULL_REQUEST_PATH, {
    method: "POST", headers, body: JSON.stringify({ repository, number }), cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`GitHub pull request lookup failed (${response.status})`);
  return githubPullRequestResponseSchema.parse(await response.json());
}
export async function pullTitleBodyDigest(title: unknown, body: unknown): Promise<string | undefined> {
  if (typeof title !== "string" || (typeof body !== "string" && body !== null)) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([title, body ?? ""])));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
const decisionText = z.string().max(DESIGN_DECISION_MAX_WORDS_CHARS);
const mergeCheckReasonSchema = z.looseObject({ kind: z.string().min(1), missing: z.string().min(1),
  owner: z.enum(["pull-request-agent", "orchestrator", "github-ci"]),
  decisionId: z.string().min(1).optional(), decisionDate: z.string().min(1).optional(), decisionWords: decisionText.optional(),
  line: decisionText.min(1).optional(), chose: decisionText.optional(), proposal: decisionText.optional(),
  evidenceHash: z.string().min(1).optional(), cause: decisionText.min(1).optional(),
}).refine((reason) => {
  if (reason.kind === "design-decision-not-read") return reason.cause !== undefined;
  return reason.kind !== "design-decision" || [reason.decisionId, reason.decisionDate, reason.decisionWords, reason.line, reason.evidenceHash]
    .every((part) => part !== undefined);
}, "Missing design decision evidence");
const scopeValue = <Value extends z.ZodType>(value: Value) => z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("observed"), value }), z.strictObject({ state: z.enum(["unavailable", "inapplicable"]) }),
]);
const scopeShort = z.string().min(1).max(128);
const scopeLong = z.string().min(1).max(512);
export const verdictScopeSchema = z.strictObject({
  riskLevel: scopeValue(z.enum(["none", "quick", "full"])), panelTier: scopeValue(z.enum(["none", "quick", "full"])),
  roundsRun: scopeValue(z.int().nonnegative()), reviewServiceVersion: scopeValue(scopeShort),
  tools: z.array(z.strictObject({ name: scopeShort, version: scopeShort })).max(32).readonly(),
  excludedChecks: z.array(z.string().min(1).max(256)).max(64).readonly(),
  excludedPaths: z.array(scopeLong).max(128).readonly(), assumptions: z.array(scopeLong).max(64).readonly(), notProven: z.array(scopeLong).max(64).readonly(),
});
export type VerdictScope = z.infer<typeof verdictScopeSchema>;
const HOST_STEP_KINDS = ["review_round", "test_step", "risk_check", "repair_check", "design_decision_check"] as const;
const packetBase = { packetDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u), outcome: z.enum(["pass", "fail", "inconclusive"]), observedAt: z.iso.datetime().exactOptional() };
const packetSummarySchema = z.strictObject({ stepKind: z.enum([...HOST_STEP_KINDS, "adapter_verification", "operator_acknowledgement", "repo_recon_receipt", "research_fanout_receipt"]), ...packetBase });
export type PacketSummary = z.infer<typeof packetSummarySchema>;
export const packetSummariesSchema = z.array(packetSummarySchema).max(32).readonly();
export type PacketSummaries = z.infer<typeof packetSummariesSchema>;
export const mergeCheckJudgmentSchema = z.looseObject({
  answer: z.enum(["may-merge", "waits", "inconclusive"]), ruleVersion: z.int().positive(), factsAt: z.iso.datetime(),
  reasons: z.array(mergeCheckReasonSchema), scope: verdictScopeSchema.optional(), packets: packetSummariesSchema.optional(),
}).refine((judgment) => judgment.scope !== undefined || (judgment.answer !== "may-merge" && judgment.ruleVersion < 5),
  "Verdict scope is required for v5 or positive merge verdicts");
export const pullVerificationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("recorded"), packets: z.array(z.strictObject({ stepKind: z.enum(HOST_STEP_KINDS), ...packetBase })).min(4).max(5).readonly(),
    checkAppUnknown: z.literal(true).exactOptional() }).refine(({ packets, checkAppUnknown }) => packets.length === (checkAppUnknown ? 4 : 5)),
  z.strictObject({ kind: z.enum(["storage-unreadable", "evidence-unavailable"]) }),
]);
export type PullVerification = z.infer<typeof pullVerificationSchema>;
export const mergeCheckAnswerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("repository-not-connected") }), z.strictObject({ kind: z.literal("not-read"), reason: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("reading"), repository: githubRepositoryNameSchema, repositoryId: z.int().positive(), pr: githubPullRequestRequestSchema.shape.number,
    state: z.literal("OPEN"), headSha: githubMergeShaSchema, targetBranch: z.string().min(1),
    stops: z.enum(["on", "off", "not-read"]), enforcementSource: z.enum(["github-rule", "cairn-switch", "off", "not-read"]),
    diagnostic: z.string().min(1).optional(), designDecision: z.enum(["none", "blocking", "not-read"]),
    designDecisionExcludedFiles: z.array(z.string().min(1)).optional(), designDecisionAdvisories: z.array(z.string().min(1)).optional(),
    baseTip: githubMergeShaSchema.optional(), titleBodyDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    mayMerge: mergeCheckJudgmentSchema, rawReasons: z.array(mergeCheckReasonSchema), keptAnswer: mergeCheckJudgmentSchema.optional(),
    verification: pullVerificationSchema.exactOptional(),
  }),
]);
export type MergeCheckAnswer = z.infer<typeof mergeCheckAnswerSchema>;
