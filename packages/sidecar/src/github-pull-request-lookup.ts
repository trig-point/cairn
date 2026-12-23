import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GITHUB_PULL_REQUEST_PATH, githubPullRequestRequestSchema, githubPullRequestSchema,
  type GitHubPullRequest, type GitHubPullRequestRequest, type GitHubPullRequestResponse,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { createRepositoryLookUp, readRepository, refusedBy, type Fields, type LookUpOptions, type Read } from "./github-lookup.ts";
import { createOperatorLookupHandler } from "./operator-lookup.ts";
import { record } from "./tracked-work-github.ts";

/** Every check run and commit status value GitHub has, and the rollup's own states among them. */
export const CHECK_VERDICTS = {
  SUCCESS: "passed",
  FAILURE: "failed", ERROR: "failed", TIMED_OUT: "failed", CANCELLED: "failed", ACTION_REQUIRED: "failed", STARTUP_FAILURE: "failed", STALE: "failed",
  NEUTRAL: "skipped", SKIPPED: "skipped",
  PENDING: "running", EXPECTED: "running", QUEUED: "running", IN_PROGRESS: "running", WAITING: "running", COMPLETED: "running",
} as const;
type Verdict = (typeof CHECK_VERDICTS)[keyof typeof CHECK_VERDICTS];

const REVIEW_DECISIONS = new Map<unknown, GitHubPullRequest["reviewDecision"]>([
  [null, "none"], ["APPROVED", "approved"], ["CHANGES_REQUESTED", "changes-requested"], ["REVIEW_REQUIRED", "review-required"],
]);

const QUERY = `query PullRequestLookup($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) { number title state isDraft reviewDecision headRefOid
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } } }
  }
}`;

/** Resolves to a reply decided when called, so the caller can check the operator in the same step. */
export type LookUpPullRequest = (asked: GitHubPullRequestRequest) => Promise<() => GitHubPullRequestResponse>;

export function createPullRequestLookUp(options: LookUpOptions): LookUpPullRequest {
  return createRepositoryLookUp<GitHubPullRequestRequest, GitHubPullRequest, GitHubPullRequestResponse>(options, {
    noun: "pull request",
    query: QUERY,
    variables: ({ number }) => ({ number }),
    id: (repository, { number }) => `${repository}#${number}`,
    interpret: (entry, errors, repository, { number }) => interpretPullRequest(entry, errors, repository, number),
    reply: (pullRequest, readAt) => ({ outcome: "read", pullRequest, readAt }),
  });
}

const rollupError = ({ path }: Fields) => Array.isArray(path) && path[1] === "pullRequest" && path[2] === "commits" && path[6] === "statusCheckRollup";

function interpretPullRequest(entry: unknown, errors: readonly Fields[], repository: string, number: number): Read<GitHubPullRequest> {
  const fail = (reason: string): Read<GitHubPullRequest> => ({ kind: "failed", reason });
  const others = errors.filter((error) => !rollupError(error));
  const read = readRepository(entry, others, repository);
  if (read.kind !== "found") return read;
  const { found } = read;
  if (found.pullRequest === null && refusedBy(others, "NOT_FOUND")) return { kind: "not-found" };
  const pull = record(found.pullRequest);
  if (pull === undefined || others.length > 0) return fail("read-error");
  if (pull.number !== number) return fail("number-mismatch");
  const open = pull.isDraft === true ? "draft" : pull.isDraft === false ? "open" : undefined;
  const parsed = githubPullRequestSchema.safeParse({
    title: pull.title,
    state: pull.state === "OPEN" ? open : pull.state === "CLOSED" ? "closed" : pull.state === "MERGED" ? "merged" : undefined,
    checks: others.length < errors.length ? { state: "unknown" } : headChecks(pull),
    reviewDecision: REVIEW_DECISIONS.get(pull.reviewDecision),
  });
  return parsed.success ? { kind: "read", facts: parsed.data } : fail("malformed-response");
}

const verdictOf = (state: unknown): Verdict | undefined =>
  typeof state === "string" && Object.hasOwn(CHECK_VERDICTS, state) ? CHECK_VERDICTS[state as keyof typeof CHECK_VERDICTS] : undefined;

/** The head commit's rollup. Counts appear only when they add up to every check and status in it. */
function headChecks(pull: Fields): unknown {
  const nodes = record(pull.commits)?.nodes;
  const commit = Array.isArray(nodes) && nodes.length === 1 ? record(record(nodes[0])?.commit) : undefined;
  if (commit === undefined || commit.oid !== pull.headRefOid) return { state: "unknown" };
  if (commit.statusCheckRollup === null) return { state: "none" };
  const rollup = record(commit.statusCheckRollup);
  const state = verdictOf(rollup?.state);
  if (state === undefined) return { state: "unknown" };
  const contexts = record(rollup?.contexts);
  const lists = [contexts?.checkRunCountsByState, contexts?.statusContextCountsByState];
  const counts = { passed: 0, failed: 0, skipped: 0, running: 0 };
  let total = 0;
  for (const item of lists.flatMap((list): unknown[] => (Array.isArray(list) ? list : []))) {
    const { state: value, count } = record(item) ?? {};
    const verdict = verdictOf(value);
    if (verdict === undefined) return { state: "unknown" };
    if (typeof count !== "number") return { state };
    counts[verdict] += count;
    total += count;
  }
  return lists.every(Array.isArray) && total === contexts?.totalCount ? { state, counts } : { state };
}

export type PullRequestRoute = Readonly<{ lookUp: LookUpPullRequest; diagnostics: (message: unknown) => void }>;

export function createPullRequestHandler(
  config: CairnConfig["sidecar"],
  route: PullRequestRoute,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return createOperatorLookupHandler(config, {
    path: GITHUB_PULL_REQUEST_PATH,
    name: "GitHub pull request",
    invalid: "Invalid pull request",
    parse: (body) => githubPullRequestRequestSchema.safeParse(body).data,
    lookUp: route.lookUp,
    diagnostics: route.diagnostics,
  }, verifier);
}
