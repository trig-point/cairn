import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GITHUB_PULL_REQUEST_PATH, githubPullRequestRequestSchema, githubPullRequestSchema, normalizeRepositoryKey,
  type GitHubPullRequest, type GitHubPullRequestRefusal, type GitHubPullRequestRequest, type GitHubPullRequestResponse,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { createOperatorLookupHandler, KeptReads, LOOKUP_ANSWER_KEPT_MS } from "./operator-lookup.ts";
import { record, type GitHubMergeReader } from "./tracked-work-github.ts";
import { GITHUB_NO_ACCESS } from "./tracked-work-page.ts";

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

const QUOTA_FAILURES: ReadonlySet<string> = new Set(["points-budget", "request-budget", "rate-limited", "rate-limited-sent"]);

type Fields = Record<string, unknown>;
type Read =
  | Readonly<{ kind: "read"; pullRequest: GitHubPullRequest }>
  | Readonly<{ kind: "no-access" | "not-found" }>
  | Readonly<{ kind: "quota" | "failed"; reason: string }>;

type Reader = Pick<GitHubMergeReader, "keyFor" | "sendCall">;
type Key = Extract<Awaited<ReturnType<Reader["keyFor"]>>, { kind: "ready" }>;

/** Resolves to a reply decided when called, so the caller can check the operator in the same step. */
export type LookUpPullRequest = (asked: GitHubPullRequestRequest) => Promise<() => GitHubPullRequestResponse>;

const refused = (reason: GitHubPullRequestRefusal): GitHubPullRequestResponse => ({ outcome: "refused", reason });

export function createPullRequestLookUp(options: Readonly<{
  /** Undefined where the host has no GitHub reader. */
  reader: Reader | undefined;
  /** Takes a normalized repository key. Asked before any key is read, and again before the reply. */
  allows: (repository: string) => boolean;
  /** Aborts when the host starts stopping. */
  stopping: AbortSignal;
  diagnostics: (message: unknown) => void;
  now?: () => number;
}>): LookUpPullRequest {
  const { reader, allows, stopping, diagnostics } = options;
  const reads = new KeptReads<Read>(LOOKUP_ANSWER_KEPT_MS, options.now);
  return async ({ repository: asked, number }) => {
    const repository = normalizeRepositoryKey(asked);
    if (reader === undefined || stopping.aborted) return () => refused("unavailable");
    if (repository === undefined || !allows(repository)) return () => refused("not-connected");
    const [owner, name] = repository.split("/") as [string, string];
    const key = await reader.keyFor(owner);
    if (key.kind !== "ready") return () => refused(key.reason === GITHUB_NO_ACCESS ? "no-access" : "failed");
    const answer = await reads.read({ holder: owner, context: key.generation }, `${repository}#${number}`, async (signal) => {
      const value = await readPullRequest(reader, key, { owner, name, number }, signal);
      if (value.kind === "failed" && !signal.aborted) diagnostics(`GitHub pull request ${repository}#${number} could not be read: ${value.reason}.`);
      return { value, keep: value.kind === "read" };
    }, stopping);
    return () => {
      if (stopping.aborted) return refused("unavailable");
      if (!allows(repository)) return refused("not-connected");
      if (answer === undefined) return refused("failed");
      const { value, readAt } = answer;
      return value.kind === "read"
        ? { outcome: "read", pullRequest: value.pullRequest, readAt: new Date(readAt).toISOString() }
        : refused(value.kind);
    };
  };
}

/** One call with the repository owner's own key: no other owner is tried and no learned move is followed. */
async function readPullRequest(reader: Reader, key: Key, asked: Readonly<{ owner: string; name: string; number: number }>, signal: AbortSignal): Promise<Read> {
  const { owner, number } = asked;
  const reply = await reader.sendCall(owner, { query: QUERY, variables: { ...asked } }, signal, "status", key);
  if (!("failure" in reply)) return interpretPullRequest(reply.data.repository, reply.errors, `${owner}/${asked.name}`, number);
  if (QUOTA_FAILURES.has(reply.failure)) return { kind: "quota", reason: reply.failure };
  return reply.failure === GITHUB_NO_ACCESS || reply.failure === "http-403" ? { kind: "no-access" } : { kind: "failed", reason: reply.failure };
}

const rollupError = ({ path }: Fields) => Array.isArray(path) && path[1] === "pullRequest" && path[2] === "commits" && path[6] === "statusCheckRollup";

function interpretPullRequest(entry: unknown, errors: readonly Fields[], repository: string, number: number): Read {
  const fail = (reason: string): Read => ({ kind: "failed", reason });
  const others = errors.filter((error) => !rollupError(error));
  const refusedBy = (...types: string[]) => others.some((error) => types.includes(String(error.type)));
  const found = record(entry);
  if (found === undefined) return refusedBy("NOT_FOUND", "FORBIDDEN") ? { kind: "no-access" } : fail("repository-unreadable");
  if (String(found.nameWithOwner).toLowerCase() !== repository) return fail("repository-mismatch");
  if (refusedBy("FORBIDDEN")) return { kind: "no-access" };
  if (found.pullRequest === null && refusedBy("NOT_FOUND")) return { kind: "not-found" };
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
  return parsed.success ? { kind: "read", pullRequest: parsed.data } : fail("malformed-response");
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
