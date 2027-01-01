/** Reads what the judge needs about one commit: every page of its checks and statuses, and its workflow runs. */
import type { ReadinessChecks, RequiredCheckAnswer } from "@cairn/contract";
import { CHECK_VERDICTS, isRefusedCheck, type CheckConclusion } from "./github-check-runs.ts";
import type { GitHubRestReply } from "./github-rest.ts";
import { judgeRequiredChecks, type CommitCheckRun, type CommitFacts, type CommitStatus, type ObserveCheckRuns, type UnreadCommit, type WorkflowRunRef } from "./readiness-checks.ts";
import type { SingleCall, SingleReply } from "./tracked-work-github.ts";
import type { BranchChecks } from "./tracked-work-store.ts";

/** How the reads are sent: the host's GitHub reader and REST requests, or a script's own. */
export type ReadinessSource = Readonly<{
  query(call: SingleCall): Promise<SingleReply>;
  rest(path: string): Promise<GitHubRestReply>;
  /** Waits before re-reading an unknown mergeable state. Resolves false when aborted. */
  wait(milliseconds: number): Promise<boolean>;
}>;
/** `base` is the branch whose required checks the caller read. */
export type CommitAddress = Readonly<{ owner: string; name: string; number: number; head: string; base: string }>;

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const checkTitle = (value: unknown): Readonly<{ title?: string }> => typeof value === "string" ? { title: value } : {};
/** No paged read goes further: past this many pages of 100 the answer is "not read". */
const MAX_PAGES = 20;

export const CONTEXTS = `totalCount pageInfo { hasNextPage endCursor } nodes { __typename
  ... on CheckRun { databaseId name title status conclusion checkSuite { app { databaseId } workflowRun { databaseId runAttempt event workflow { databaseId } } } }
  ... on StatusContext { context state } }`;
const QUERY = `query ReadinessChecks($owner: String!, $name: String!, $number: Int!, $head: String!, $after: String) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    object(expression: $head) { ... on Commit { oid statusCheckRollup { contexts(first: 100, after: $after) { ${CONTEXTS} } } } }
    pullRequest(number: $number) {
      headRefOid baseRefName mergeable isMergeQueueEnabled isInMergeQueue
      potentialMergeCommit { statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } } }
    }
  }
}`;
const MERGEABLE_QUERY = `query ReadinessMergeable($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid baseRefName mergeable
      potentialMergeCommit { statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } } }
    }
  }
}`;
/** External merge queues recognized from their head check run: present means a queue is active, running means in it. */
const QUEUE_CHECKS: readonly Readonly<{ name: string; app: number }>[] = [
  { name: "Mergify Merge Queue", app: 10562 },
];
export const isQueueCheck = (name: unknown, app: unknown): boolean => QUEUE_CHECKS.some((entry) => entry.name === name && entry.app === app);
const QUEUE_TITLES = [
  ["Waiting for a checks slot", "waiting"],
  ["Running merge queue checks", "testing"],
  ["Waiting for the failed checks of", "blocked"],
  ["Checks aborted", "failed"],
  ["Waiting for queue conditions to match", "outside"],
  ["Merge queue is ready", "outside"],
  ["Merged via merge queue", "merged"],
] as const;
const MERGEABLE_RETRY_MS = [1_000, 3_000] as const;

/** NEUTRAL is an answer of its own here, apart from the skipped it counts as elsewhere. */
function answerOf(state: unknown): RequiredCheckAnswer | undefined {
  if (state === "NEUTRAL") return "neutral";
  return typeof state === "string" && Object.hasOwn(CHECK_VERDICTS, state) ? CHECK_VERDICTS[state as keyof typeof CHECK_VERDICTS] : undefined;
}

/** Adds one page's checks and statuses; false if one of them cannot be read. */
export function addContexts(nodes: readonly unknown[], runs: CommitCheckRun[], statuses: CommitStatus[]): boolean {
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
    runs.push({ id: context.databaseId, name: context.name, app: typeof app === "number" ? app : null, answer, ...checkTitle(context.title), ...run === undefined ? {} : { run },
      ...(context.status === "COMPLETED" && { conclusion: context.conclusion as CheckConclusion }) });
  }
  return true;
}

function runRef(id: unknown, attempt: unknown, workflow: unknown, event: unknown): WorkflowRunRef | undefined {
  return typeof id === "number" && typeof attempt === "number" && typeof workflow === "number" && typeof event === "string"
    ? { id, attempt, workflow, event } : undefined;
}

/**
 * Every item of a paged REST list. It counts only when each id was seen once and the total stayed the same over all
 * pages; a list that moved while it was read is read once more.
 */
async function readList(source: ReadinessSource, path: string, key: string, again = true): Promise<readonly Fields[] | UnreadCommit> {
  const items = new Map<number, Fields>();
  let total: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const reply = await source.rest(`${path}&per_page=100&page=${page}`);
    if ("failure" in reply) return reply;
    const body = fields(reply.body);
    const rows = body?.[key];
    if (typeof body?.total_count !== "number" || !Array.isArray(rows)) return { failure: "malformed-response" };
    let moved = total !== undefined && body.total_count !== total;
    total = body.total_count;
    for (const row of rows) {
      const item = fields(row);
      if (typeof item?.id !== "number") return { failure: "malformed-response" };
      moved ||= items.has(item.id);
      items.set(item.id, item);
    }
    if (!moved && items.size === total) return [...items.values()];
    if (moved || rows.length === 0 || items.size > total) return again ? readList(source, path, key, false) : { failure: "incomplete" };
  }
  return { failure: "too-many-pages" };
}

async function readWorkflowRuns(source: ReadinessSource, { owner, name, head }: CommitAddress): Promise<CommitFacts["workflowRuns"]> {
  const items = await readList(source, `/repos/${owner}/${name}/actions/runs?head_sha=${head}`, "workflow_runs");
  if ("failure" in items) return { failure: `runs:${items.failure}` };
  const runs: (WorkflowRunRef & { ended: boolean })[] = [];
  for (const run of items) {
    const ref = runRef(run.id, run.run_attempt, run.workflow_id, run.event);
    if (ref === undefined) return { failure: "runs:malformed-response" };
    runs.push({ ...ref, ended: run.status === "completed" });
  }
  return runs;
}

/** The check run ids of a run's latest jobs. */
async function readLatestJobs(source: ReadinessSource, { owner, name }: CommitAddress, run: number): Promise<ReadonlySet<number> | UnreadCommit> {
  const jobs = await readList(source, `/repos/${owner}/${name}/actions/runs/${run}/jobs?filter=latest`, "jobs");
  return "failure" in jobs ? { failure: `jobs:${jobs.failure}` } : new Set(jobs.map(({ id }) => id as number));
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

/** The next page's cursor, remembered; undefined for one that is no text or was followed before. */
function newCursor(value: unknown, seen: Set<string>): string | undefined {
  if (typeof value !== "string" || seen.has(value)) return undefined;
  seen.add(value);
  return value;
}

/** A private repository's key is given the counts and refused each single check. */
const refusesChecks = ({ type, path }: Fields): boolean => isRefusedCheck({ type, path }) || (type === "FORBIDDEN" && list(path).includes("contexts"));

/** The pull request and its head commit, if it still has that commit and still targets that branch. */
function headCommit(data: Fields, { head, base }: CommitAddress): Readonly<{ pull: Fields; commit: Fields }> | UnreadCommit {
  const repository = fields(data.repository);
  const pull = fields(repository?.pullRequest);
  if (typeof pull?.headRefOid !== "string") return { failure: "malformed-response" };
  if (pull.headRefOid !== head) return { failure: "head-changed" };
  const commit = fields(repository?.object);
  if (commit === undefined) return { failure: "malformed-response" };
  if (commit.oid !== head) return { failure: "head-changed" };
  // Another target branch keeps the head, and the list was read for the old one.
  return pull.baseRefName === base ? { pull, commit } : { failure: "base-changed" };
}

/** One page of the commit's contexts, under the pull request it belongs to. */
async function readPage(source: ReadinessSource, address: CommitAddress, after: string | null): Promise<Readonly<{ pull: Fields; commit: Fields }> | UnreadCommit> {
  const { owner, name, number } = address;
  const reply = await source.query({ query: QUERY, variables: { owner, name, number, head: address.head, after } });
  if ("failure" in reply) return { failure: reply.failure };
  if (reply.errors.some(refusesChecks)) return { failure: "checks-refused" };
  return reply.errors.length > 0 ? { failure: "read-error" } : headCommit(reply.data, address);
}

/** Adds one page of the rollup, and says how long the whole list is and where the next page starts. */
function addPage(rollup: unknown, runs: CommitCheckRun[], statuses: CommitStatus[], cursors: Set<string>): Readonly<{ total: number; after: string | null }> | UnreadCommit {
  const contexts = fields(fields(rollup)?.contexts);
  const info = fields(contexts?.pageInfo);
  const total = contexts?.totalCount;
  if (!Array.isArray(contexts?.nodes) || typeof total !== "number" || typeof info?.hasNextPage !== "boolean") return { failure: "malformed-response" };
  if (!addContexts(contexts.nodes, runs, statuses)) return { failure: "malformed-response" };
  const after = info.hasNextPage ? newCursor(info.endCursor, cursors) : null;
  return after === undefined ? { failure: "malformed-response" } : { total, after };
}

type Head = Readonly<{ pull: Fields; runs: CommitCheckRun[]; statuses: CommitStatus[] }>;

/**
 * Every page of the head commit's checks and statuses, with the pull request they were read under. A list whose count
 * changes between pages is read once more.
 */
async function readHead(source: ReadinessSource, address: CommitAddress, again = true): Promise<Head | UnreadCommit> {
  const runs: CommitCheckRun[] = [];
  const statuses: CommitStatus[] = [];
  let pull: Fields | undefined;
  let after: string | null = null;
  const cursors = new Set<string>();
  let pages = 0;
  let total: number | undefined;
  do {
    if (++pages > MAX_PAGES) return { failure: "too-many-pages" };
    const found = await readPage(source, address, after);
    if ("failure" in found) return found;
    pull = found.pull;
    const { commit } = found;
    // No rollup is a commit with no check and no status.
    if (commit.statusCheckRollup === null && total === undefined) break;
    const page = addPage(commit.statusCheckRollup, runs, statuses, cursors);
    if ("failure" in page) return page;
    if (total !== undefined && total !== page.total) return again ? readHead(source, address, false) : { failure: "incomplete" };
    ({ total, after } = page);
  } while (after !== null);
  if (total !== undefined && (runs.length + statuses.length !== total ||
    new Set(runs.map(({ id }) => id)).size !== runs.length ||
    new Set(statuses.map(({ name }) => name)).size !== statuses.length)) {
    return again ? readHead(source, address, false) : { failure: "incomplete" };
  }
  return { pull, runs, statuses };
}

const mergeableOf = (value: unknown): CommitFacts["conflict"] =>
  value === "MERGEABLE" ? "none" : value === "CONFLICTING" ? "conflict" : "unknown";

export function queueStateOf(pull: Fields, runs: readonly CommitCheckRun[], unknownTitle?: (title: string) => void): Readonly<{ queue: boolean; inQueue: boolean; step?: "waiting" | "testing" | "blocked" | "failed" | "outside" | "merged" }> {
  let queue = pull.isMergeQueueEnabled === true || pull.isInMergeQueue === true;
  let inQueue = pull.isInMergeQueue === true;
  let step: "waiting" | "testing" | "blocked" | "failed" | "outside" | "merged" | undefined;
  for (const entry of QUEUE_CHECKS) {
    const matching = runs.filter((run) => run.name === entry.name && run.app === entry.app);
    if (matching.length === 0) continue;
    queue = true;
    const newest = matching.reduce((latest, run) => run.id > latest.id ? run : latest);
    if (newest.answer === "running") inQueue = true;
    if (typeof newest.title === "string") {
      step = QUEUE_TITLES.find(([prefix]) => newest.title!.startsWith(prefix))?.[1];
      if (step === undefined) unknownTitle?.(newest.title);
      if (newest.answer !== "running" && step === "waiting") step = undefined;
    }
  }
  const githubState = fields(pull.mergeQueueEntry)?.state;
  if (githubState === "AWAITING_CHECKS") step = "testing";
  if (githubState === "UNMERGEABLE") step = "failed";
  return { queue, inQueue, ...(step === undefined ? {} : { step }) };
}

async function readMergeable(source: ReadinessSource, { owner, name, number, head, base }: CommitAddress): Promise<Readonly<{ conflict: CommitFacts["conflict"]; pull: Fields }> | UnreadCommit> {
  const reply = await source.query({ query: MERGEABLE_QUERY, variables: { owner, name, number } });
  if ("failure" in reply) return { failure: reply.failure };
  if (reply.errors.some(refusesChecks)) return { failure: "checks-refused" };
  if (reply.errors.length > 0) return { failure: "read-error" };
  const pull = fields(fields(reply.data.repository)?.pullRequest);
  if (typeof pull?.headRefOid !== "string") return { failure: "malformed-response" };
  if (pull.headRefOid !== head) return { failure: "head-changed" };
  if (pull.baseRefName !== base) return { failure: "base-changed" };
  return { conflict: mergeableOf(pull.mergeable), pull };
}

async function resolveMergeable(source: ReadinessSource, address: CommitAddress, initialPull: Fields): Promise<Readonly<{ conflict: CommitFacts["conflict"]; pull: Fields }> | UnreadCommit> {
  let lastPull = initialPull;
  for (const delay of MERGEABLE_RETRY_MS) {
    if (!(await source.wait(delay))) return { failure: "aborted" };
    const next = await readMergeable(source, address);
    if ("failure" in next) return next;
    lastPull = next.pull;
    if (next.conflict !== "unknown") return next;
  }
  return { conflict: "unknown", pull: lastPull };
}

async function readCommitFacts(source: ReadinessSource, address: CommitAddress, waitOnUnknown: boolean): Promise<CommitFacts | UnreadCommit> {
  const read = await readHead(source, address);
  if ("failure" in read) return read;
  const { pull, runs, statuses } = read;
  // Read the head's workflow runs before any mergeable wait so a job that starts and ends during the wait cannot make older checks look missing.
  const workflowRuns = await readWorkflowRuns(source, address);
  let conflict = mergeableOf(pull.mergeable);
  let mergePull = pull;
  if (conflict === "unknown" && waitOnUnknown) {
    const retried = await resolveMergeable(source, address, pull);
    if ("failure" in retried) return retried;
    conflict = retried.conflict;
    mergePull = retried.pull;
  }
  const merged = fields(fields(fields(mergePull.potentialMergeCommit)?.statusCheckRollup)?.contexts);
  const mergeRuns: CommitCheckRun[] = [];
  const mergeStatuses: CommitStatus[] = [];
  if (!addContexts(list(merged?.nodes), mergeRuns, mergeStatuses)) return { failure: "malformed-response" };
  const marked = await markSuperseded(source, address, runs, workflowRuns);
  const failedJobs = "failure" in marked;
  const checkRuns = failedJobs ? runs : marked;
  const { queue, inQueue } = queueStateOf(pull, checkRuns);
  return {
    runs: checkRuns,
    statuses,
    workflowRuns: failedJobs ? marked : workflowRuns,
    mergeCommit: { runs: mergeRuns, statuses: mergeStatuses, complete: fields(merged?.pageInfo)?.hasNextPage !== true },
    conflict,
    queue,
    inQueue,
  };
}

/** Judges one commit. "Passed" rests on a second full read, whose answer is the answer. */
export async function readReadinessChecks(source: ReadinessSource, address: CommitAddress, required: BranchChecks, ownApp: number | null,
  observe?: ObserveCheckRuns): Promise<ReadinessChecks> {
  const evidence: Parameters<ObserveCheckRuns>[] = [];
  const first = judgeRequiredChecks(required, await readCommitFacts(source, address, true), ownApp, (check, runs) => evidence.push([check, runs]));
  if (first.answer === "passed") return judgeRequiredChecks(required, await readCommitFacts(source, address, false), ownApp, observe);
  if (observe !== undefined) for (const entry of evidence) observe(...entry);
  return first;
}
