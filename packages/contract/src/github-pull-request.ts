import { z } from "zod";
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
const mergeCheckReasonSchema = z.looseObject({ kind: z.string().min(1), missing: z.string().min(1),
  owner: z.enum(["pull-request-agent", "orchestrator", "github-ci"]) });
export const mergeCheckJudgmentSchema = z.looseObject({ answer: z.enum(["may-merge", "waits"]), ruleVersion: z.int().positive(), factsAt: z.iso.datetime(),
  reasons: z.array(mergeCheckReasonSchema) });
export const mergeCheckAnswerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("repository-not-connected") }), z.strictObject({ kind: z.literal("not-read"), reason: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("reading"), repository: githubRepositoryNameSchema, repositoryId: z.int().positive(), pr: githubPullRequestRequestSchema.shape.number,
    state: z.literal("OPEN"), headSha: githubMergeShaSchema, targetBranch: z.string().min(1),
    stops: z.enum(["on", "off", "not-read"]), enforcementSource: z.enum(["github-rule", "cairn-switch", "off", "not-read"]),
    diagnostic: z.string().min(1).optional(), designDecision: z.enum(["none", "blocking", "not-read"]),
    mayMerge: mergeCheckJudgmentSchema, rawReasons: z.array(mergeCheckReasonSchema), keptAnswer: mergeCheckJudgmentSchema.optional(),
  }),
]);
export type MergeCheckAnswer = z.infer<typeof mergeCheckAnswerSchema>;
