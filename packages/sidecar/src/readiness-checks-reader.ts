/** Reads what the judge needs about one commit: every page of its checks and statuses, and its workflow runs. */
import type { ReadinessChecks, RequiredCheckAnswer } from "@cairn/contract";
import { CHECK_VERDICTS, isRefusedCheck } from "./github-check-runs.ts";
import type { GitHubRestReply } from "./github-rest.ts";
import { judgeRequiredChecks, type CommitCheckRun, type CommitFacts, type CommitStatus, type UnreadCommit, type WorkflowRunRef } from "./readiness-checks.ts";
import type { SingleCall, SingleReply } from "./tracked-work-github.ts";
import type { BranchChecks } from "./tracked-work-store.ts";

/** How the reads are sent: the host's GitHub reader and REST requests, or a script's own. */
export type ReadinessSource = Readonly<{
  query(call: SingleCall): Promise<SingleReply>;
  rest(path: string): Promise<GitHubRestReply>;
}>;
export type CommitAddress = Readonly<{ owner: string; name: string; number: number; head: string }>;

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

const CONTEXTS = `pageInfo { hasNextPage endCursor } nodes { __typename
  ... on CheckRun { databaseId name status conclusion checkSuite { app { databaseId } workflowRun { databaseId runAttempt event workflow { databaseId } } } }
  ... on StatusContext { context state } }`;
const QUERY = `query ReadinessChecks($owner: String!, $name: String!, $number: Int!, $after: String) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid mergeable isMergeQueueEnabled
      potentialMergeCommit { statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $after) { ${CONTEXTS} } } } } }
    }
  }
}`;

/** NEUTRAL is an answer of its own here, apart from the skipped it counts as elsewhere. */
function answerOf(state: unknown): RequiredCheckAnswer | undefined {
  if (state === "NEUTRAL") return "neutral";
  return typeof state === "string" && Object.hasOwn(CHECK_VERDICTS, state) ? CHECK_VERDICTS[state as keyof typeof CHECK_VERDICTS] : undefined;
}

/** Adds one page's checks and statuses; false if one of them cannot be read. */
function addContexts(nodes: readonly unknown[], runs: CommitCheckRun[], statuses: CommitStatus[]): boolean {
  for (const node of nodes) {
    const context = fields(node);
    if (context?.__typename === "StatusContext") {
      const answer = answerOf(context.state);
      if (answer === undefined || typeof context.context !== "string") return false;
      statuses.push({ name: context.context, answer });
      continue;
    }
    const answer = answerOf(context?.status === "COMPLETED" ? context.conclusion : context?.status);
    if (answer === undefined || typeof context?.name !== "string" || typeof context.databaseId !== "number") return false;
    const suite = fields(context.checkSuite);
    const app = fields(suite?.app)?.databaseId;
    const made = fields(suite?.workflowRun);
    const run = made === undefined ? undefined : runRef(made.databaseId, made.runAttempt, fields(made.workflow)?.databaseId, made.event);
    if (made !== undefined && run === undefined) return false;
    runs.push({ id: context.databaseId, name: context.name, app: typeof app === "number" ? app : null, answer, ...run === undefined ? {} : { run } });
  }
  return true;
}

function runRef(id: unknown, attempt: unknown, workflow: unknown, event: unknown): WorkflowRunRef | undefined {
  return typeof id === "number" && typeof attempt === "number" && typeof workflow === "number" && typeof event === "string"
    ? { id, attempt, workflow, event } : undefined;
}

async function readWorkflowRuns(source: ReadinessSource, { owner, name, head }: CommitAddress): Promise<CommitFacts["workflowRuns"]> {
  const runs: (WorkflowRunRef & { ended: boolean })[] = [];
  for (let page = 1; ; page++) {
    const reply = await source.rest(`/repos/${owner}/${name}/actions/runs?head_sha=${head}&per_page=100&page=${page}`);
    if ("failure" in reply) return { failure: `runs:${reply.failure}` };
    const body = fields(reply.body);
    const items = list(body?.workflow_runs);
    if (typeof body?.total_count !== "number" || !Array.isArray(body.workflow_runs)) return { failure: "runs:malformed-response" };
    for (const item of items) {
      const run = fields(item);
      const ref = runRef(run?.id, run?.run_attempt, run?.workflow_id, run?.event);
      if (ref === undefined) return { failure: "runs:malformed-response" };
      runs.push({ ...ref, ended: run!.status === "completed" });
    }
    if (runs.length >= body.total_count) return runs;
    if (items.length === 0) return { failure: "runs:incomplete" };
  }
}

/** The check run ids of a run's latest jobs. */
async function readLatestJobs(source: ReadinessSource, { owner, name }: CommitAddress, run: number): Promise<ReadonlySet<number> | UnreadCommit> {
  const jobs = new Set<number>();
  for (let page = 1; ; page++) {
    const reply = await source.rest(`/repos/${owner}/${name}/actions/runs/${run}/jobs?filter=latest&per_page=100&page=${page}`);
    if ("failure" in reply) return { failure: `jobs:${reply.failure}` };
    const body = fields(reply.body);
    const items = list(body?.jobs);
    const ids = items.map((item) => fields(item)?.id).filter((id) => typeof id === "number");
    if (typeof body?.total_count !== "number" || !Array.isArray(body.jobs) || ids.length !== items.length) return { failure: "jobs:malformed-response" };
    for (const id of ids) jobs.add(id);
    if (jobs.size >= body.total_count) return jobs;
    if (items.length === 0) return { failure: "jobs:incomplete" };
  }
}

/**
 * Marks the checks an attempt replaced. A rerun copies each job it didn't run again, old result and old times
 * included, so only the run's latest job list says which check runs belong to its newest attempt.
 */
async function markSuperseded(source: ReadinessSource, address: CommitAddress, runs: readonly CommitCheckRun[], workflowRuns: CommitFacts["workflowRuns"]): Promise<readonly CommitCheckRun[] | UnreadCommit> {
  if ("failure" in workflowRuns) return runs;
  const latest = new Map<number, ReadonlySet<number>>();
  for (const { id, attempt } of workflowRuns) {
    if (attempt === 1 || !runs.some(({ run }) => run?.id === id)) continue;
    const jobs = await readLatestJobs(source, address, id);
    if ("failure" in jobs) return jobs;
    latest.set(id, jobs);
  }
  return runs.map((check) => {
    const jobs = check.run === undefined ? undefined : latest.get(check.run.id);
    return { ...check, superseded: jobs !== undefined && !jobs.has(check.id) };
  });
}

type Head = Readonly<{ pull: Fields; runs: CommitCheckRun[]; statuses: CommitStatus[] }>;

/** Every page of the head commit's checks and statuses, with the pull request they were read under. */
async function readHead(source: ReadinessSource, { owner, name, number, head }: CommitAddress): Promise<Head | UnreadCommit> {
  const runs: CommitCheckRun[] = [];
  const statuses: CommitStatus[] = [];
  let pull: Fields | undefined;
  let after: string | null = null;
  do {
    const reply = await source.query({ query: QUERY, variables: { owner, name, number, after } });
    if ("failure" in reply) return { failure: reply.failure };
    // A private repository's key is given the counts and refused each single check.
    if (reply.errors.some(({ type, path }) => isRefusedCheck({ type, path }) || (type === "FORBIDDEN" && list(path).includes("contexts")))) return { failure: "checks-refused" };
    if (reply.errors.length > 0) return { failure: "read-error" };
    pull = fields(fields(reply.data.repository)?.pullRequest);
    const commit = fields(fields(list(fields(pull?.commits)?.nodes)[0])?.commit);
    if (pull === undefined || commit === undefined) return { failure: "malformed-response" };
    if (pull.headRefOid !== head || commit.oid !== head) return { failure: "head-changed" };
    // No rollup is a commit with no check and no status.
    if (commit.statusCheckRollup === null) break;
    const contexts = fields(fields(commit.statusCheckRollup)?.contexts);
    const info = fields(contexts?.pageInfo);
    if (!Array.isArray(contexts?.nodes) || typeof info?.hasNextPage !== "boolean" || !addContexts(contexts.nodes, runs, statuses)) return { failure: "malformed-response" };
    after = info.hasNextPage ? String(info.endCursor) : null;
  } while (after !== null);
  return { pull, runs, statuses };
}

async function readCommitFacts(source: ReadinessSource, address: CommitAddress): Promise<CommitFacts | UnreadCommit> {
  const read = await readHead(source, address);
  if ("failure" in read) return read;
  const { pull, runs, statuses } = read;
  const merged = fields(fields(fields(pull.potentialMergeCommit)?.statusCheckRollup)?.contexts);
  const workflowRuns = await readWorkflowRuns(source, address);
  const marked = await markSuperseded(source, address, runs, workflowRuns);
  if ("failure" in marked) return marked;
  return {
    runs: marked,
    statuses,
    workflowRuns,
    mergeCommit: {
      names: new Set(list(merged?.nodes).flatMap((node) => {
        const found = fields(node)?.name ?? fields(node)?.context;
        return typeof found === "string" ? [found] : [];
      })),
      complete: fields(merged?.pageInfo)?.hasNextPage !== true,
    },
    conflict: pull.mergeable === "MERGEABLE" ? "none" : pull.mergeable === "CONFLICTING" ? "conflict" : "unknown",
    mergeQueue: pull.isMergeQueueEnabled === true,
  };
}

/** Judges one commit, and reads the newest runs once more before it says "passed". */
export async function readReadinessChecks(source: ReadinessSource, address: CommitAddress, required: BranchChecks, ownApp: number | null): Promise<ReadinessChecks> {
  const commit = await readCommitFacts(source, address);
  const answer = judgeRequiredChecks(required, commit, ownApp);
  if (answer.answer !== "passed" || "failure" in commit) return answer;
  const workflowRuns = await readWorkflowRuns(source, address);
  const marked = await markSuperseded(source, address, commit.runs, workflowRuns);
  return judgeRequiredChecks(required, "failure" in marked ? marked : { ...commit, runs: marked, workflowRuns }, ownApp);
}
