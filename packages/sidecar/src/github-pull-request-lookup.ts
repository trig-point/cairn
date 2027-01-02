import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GITHUB_PULL_REQUEST_PATH, githubPullRequestRequestSchema, githubPullRequestSchema,
  type GitHubPullRequest, type GitHubPullRequestRequest, type GitHubPullRequestResponse,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { CHECK_ROLLUP_FIELDS, headChecksOf } from "./github-check-runs.ts";
import { createRepositoryLookUp, readRepository, refusedBy, type Fields, type LookUpOptions, type Read } from "./github-lookup.ts";
import { createOperatorLookupHandler } from "./operator-lookup.ts";
import { record } from "./tracked-work-github.ts";

const REVIEW_DECISIONS = new Map<unknown, GitHubPullRequest["reviewDecision"]>([
  [null, "none"], ["APPROVED", "approved"], ["CHANGES_REQUESTED", "changes-requested"], ["REVIEW_REQUIRED", "review-required"],
]);

const QUERY = `query PullRequestLookup($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    nameWithOwner databaseId
    pullRequest(number: $number) { number title state isDraft reviewDecision headRefOid headRefName
      commits(last: 1) { nodes { commit { oid statusCheckRollup { ${CHECK_ROLLUP_FIELDS} } } } } }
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
    ...typeof pull.headRefName === "string" ? { headBranch: pull.headRefName } : {},
    state: pull.state === "OPEN" ? open : pull.state === "CLOSED" ? "closed" : pull.state === "MERGED" ? "merged" : undefined,
    checks: headChecks(pull, errors.filter(rollupError)),
    reviewDecision: REVIEW_DECISIONS.get(pull.reviewDecision),
  });
  return parsed.success ? { kind: "read", facts: parsed.data } : fail("malformed-response");
}

/** The head commit's checks, as long as the reply is about the pull request's own head. */
function headChecks(pull: Fields, errors: readonly Fields[]): unknown {
  const nodes = record(pull.commits)?.nodes;
  const commit = Array.isArray(nodes) && nodes.length === 1 ? record(record(nodes[0])?.commit) : undefined;
  if (commit === undefined || commit.oid !== pull.headRefOid) return { state: "unknown" };
  // The hover card has no place for why the runs were not read; the board names it.
  const checks = headChecksOf(commit.statusCheckRollup, errors);
  return Object.fromEntries(Object.entries(checks).filter(([key]) => key !== "runsUnread" && key !== "activity" && key !== "wakeResult"));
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
