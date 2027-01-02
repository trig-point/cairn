import { READINESS_CHECK_NAMES, type RequiredCheckAnswer } from "@cairn/contract";
import type { QueueStep, SourceSnapshot } from "@cairn/contract/tracked-work";

/** Every check run and commit status value GitHub has, and the rollup's own states among them. */
export const CHECK_VERDICTS = {
  SUCCESS: "passed",
  FAILURE: "failed", ERROR: "failed", TIMED_OUT: "failed", CANCELLED: "failed", ACTION_REQUIRED: "failed", STARTUP_FAILURE: "failed", STALE: "failed",
  NEUTRAL: "skipped", SKIPPED: "skipped",
  PENDING: "running", EXPECTED: "running", QUEUED: "running", IN_PROGRESS: "running", WAITING: "running", REQUESTED: "running", COMPLETED: "running",
} as const;
type Verdict = (typeof CHECK_VERDICTS)[keyof typeof CHECK_VERDICTS];
export type CheckConclusion = keyof typeof CHECK_VERDICTS;

/** The fields both pull request readers select on a commit's `statusCheckRollup`. */
const CHECK_CONTEXT_LIMIT = 100;
export const CHECK_ROLLUP_FIELDS = `state contexts(first: ${CHECK_CONTEXT_LIMIT}) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } nodes { __typename
  ... on CheckRun { databaseId name title status conclusion checkSuite { app { slug databaseId } workflowRun { databaseId runAttempt event workflow { id } } } }
  ... on StatusContext { context state } } }`;

type HeadChecks =
  | Readonly<{ state: "none" | "unknown" }>
  | Readonly<{ state: "passed" | "failed" | "running"; counts?: Readonly<Record<Verdict, number>>; runsUnread?: string }>;
type Activity = NonNullable<SourceSnapshot<"pr-status">["checksActivity"]>;
type WakeResult = NonNullable<SourceSnapshot<"pr-status">["wakeResult"]>;

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;

export type WorkflowRunRef = Readonly<{ id: number; attempt: number; workflow: number; event: string }>;
/**
 * A check run of the head commit; `run` only for one that a workflow made. `superseded`: GitHub no longer lists it
 * among the latest jobs of its run.
 */
export type CommitCheckRun = Readonly<{ id: number; name: string; app: number | null; answer: RequiredCheckAnswer; title?: string | null; conclusion?: CheckConclusion; run?: WorkflowRunRef; superseded?: boolean }>;
export type CommitStatus = Readonly<{ name: string; answer: RequiredCheckAnswer }>;

const checkTitle = (value: unknown): Readonly<{ title?: string }> => typeof value === "string" ? { title: value } : {};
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
] as const satisfies readonly (readonly [string, QueueStep])[];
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

export function runRef(id: unknown, attempt: unknown, workflow: unknown, event: unknown): WorkflowRunRef | undefined {
  return typeof id === "number" && typeof attempt === "number" && typeof workflow === "number" && typeof event === "string"
    ? { id, attempt, workflow, event } : undefined;
}

export function queueStateOf(pull: Fields, runs: readonly CommitCheckRun[], unknownTitle?: (title: string) => void): Readonly<{ queue: boolean; inQueue: boolean; step?: QueueStep }> {
  let queue = pull.isMergeQueueEnabled === true || pull.isInMergeQueue === true;
  let inQueue = pull.isInMergeQueue === true;
  let step: QueueStep | undefined;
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

const verdictOf = (state: unknown): Verdict | undefined =>
  typeof state === "string" && Object.hasOwn(CHECK_VERDICTS, state) ? CHECK_VERDICTS[state as keyof typeof CHECK_VERDICTS] : undefined;

/** Which check a run belongs to and how new it is, or undefined for a context that cannot be sorted. */
function runOf(context: Fields): Readonly<{ workflow: string; check: string; id: number; attempt: number }> | undefined {
  const suite = fields(context.checkSuite);
  const slug = fields(suite?.app)?.slug;
  const run = fields(suite?.workflowRun);
  const workflow = fields(run?.workflow)?.id;
  const { name } = context;
  const { databaseId: id, runAttempt: attempt, event } = run ?? {};
  if (typeof slug !== "string" || typeof workflow !== "string" || typeof event !== "string" || typeof name !== "string" ||
      typeof id !== "number" || typeof attempt !== "number") return undefined;
  return { workflow: JSON.stringify([slug, workflow, event]), check: JSON.stringify([id, name]), id, attempt };
}

/** The newest run of each workflow and event. A replaced run's jobs may not exist yet in its successor, so names cannot decide. */
export function newestRunIds(runs: readonly (Readonly<{ workflow: string; id: number }> | undefined)[]): ReadonlySet<number> {
  const newest = new Map<string, number>();
  for (const run of runs) if (run !== undefined) newest.set(run.workflow, Math.max(run.id, newest.get(run.workflow) ?? 0));
  return new Set(newest.values());
}

/** A re-run leaves the replaced attempt on the commit. Jobs of one name within the newest attempt all stay. */
function newestContexts(contexts: readonly Fields[]): Fields[] {
  const sorted = contexts.map((context) => ({ context, run: runOf(context) }));
  const ids = newestRunIds(sorted.map(({ run }) => run));
  const attempts = new Map<string, number>();
  for (const { run } of sorted) {
    if (run !== undefined) attempts.set(run.check, Math.max(run.attempt, attempts.get(run.check) ?? 0));
  }
  return sorted.filter(({ run }) => run === undefined || (ids.has(run.id) && attempts.get(run.check) === run.attempt))
    .map(({ context }) => context);
}

/** GitHub refuses a fine-grained key each single check of a private repository, and still gives the state and the counts. */
export const isRefusedCheck = ({ type, path }: Fields): boolean =>
  type === "FORBIDDEN" && Array.isArray(path) && path[6] === "statusCheckRollup" && path[7] === "contexts" && path[8] === "nodes";

/** GitHub's combined state, and its counts when they add up to every check and status. Replaced runs are in both. */
function combinedChecks(statusCheckRollup: unknown): HeadChecks {
  const rollup = fields(statusCheckRollup);
  const state = verdictOf(rollup?.state);
  if (state === undefined || state === "skipped") return { state: "unknown" };
  const contexts = fields(rollup?.contexts);
  const lists = [contexts?.checkRunCountsByState, contexts?.statusContextCountsByState];
  const counts = { passed: 0, failed: 0, skipped: 0, running: 0 };
  let total = 0;
  for (const item of lists.flatMap((list): unknown[] => (Array.isArray(list) ? list : []))) {
    const { state: value, count } = fields(item) ?? {};
    const verdict = verdictOf(value);
    if (verdict === undefined) return { state: "unknown" };
    if (typeof count !== "number") return { state };
    counts[verdict] += count;
    total += count;
  }
  return lists.every(Array.isArray) && total === contexts?.totalCount ? { state, counts } : { state };
}

const countsFailure = (checks: HeadChecks): boolean =>
  checks.state === "failed" || ("counts" in checks && (checks.counts?.failed ?? 0) > 0);

/** True where only the workflow runs can say whether the failure GitHub counts is a replaced run's. */
export const needsWorkflowRuns = (statusCheckRollup: unknown, observeActivity: boolean): boolean =>
  observeActivity || countsFailure(combinedChecks(statusCheckRollup));

export const workflowRunsWereRead = (answer: unknown): boolean => typeof workflowRunsOf(answer) !== "string";

export function mayChangeUnderTheSameCounts(answer: unknown): boolean {
  const runs = workflowRunsOf(answer);
  if (typeof runs === "string") return false;
  const ids = newestRunIds(runs);
  return runs.some(({ id, verdict }) => ids.has(id) && verdict === "running");
}

function verdictsIn(list: unknown): ReadonlySet<Verdict | undefined> {
  return new Set((Array.isArray(list) ? list : []).map(fields).filter((item) => item?.count !== 0).map((item) => verdictOf(item?.state)));
}

/**
 * Decides a failure GitHub counts from the commit's workflow runs and statuses. It passes only when a replaced run accounts
 * for that failure, so a failing check from outside Actions stays failed.
 */
function refusedChecks(statusCheckRollup: unknown): HeadChecks {
  const combined = combinedChecks(statusCheckRollup);
  if (!countsFailure(combined)) return combined;
  const rollup = fields(statusCheckRollup);
  const contexts = fields(rollup?.contexts);
  const statuses = verdictsIn(contexts?.statusContextCountsByState);
  if (statuses.has("failed")) return { state: "failed" };
  const counted = statuses.has("running") || verdictsIn(contexts?.checkRunCountsByState).has("running");
  const fresh = workflowRunsOf(rollup?.workflowRuns);
  const runs = typeof fresh === "string" ? workflowRunsOf(rollup?.lastWorkflowRuns) : fresh;
  const unread = typeof fresh === "string" ? { runsUnread: fresh } : {};
  const stillFailed: HeadChecks = combined.state === "failed" ? combined : { state: "failed" };
  if (typeof runs === "string") return { ...counted ? { state: "running" as const } : stillFailed, ...unread };
  const ids = newestRunIds(runs);
  const newest = new Set(runs.filter(({ id }) => ids.has(id)).map(({ verdict }) => verdict));
  // A later attempt replaced an earlier one, whose conclusion this answer does not carry.
  const explained = runs.some(({ id, attempt, verdict }) => (ids.has(id) ? attempt > 1 : verdict === "failed"));
  if (newest.has("failed") || !explained) return { ...stillFailed, ...unread };
  return { state: counted || newest.has("running") ? "running" : "passed", ...unread };
}

type WorkflowRun = Readonly<{ workflow: string; id: number; attempt: number; verdict: Verdict }>;

/** GitHub's REST answer for one commit's workflow runs, or why it is not every run of that commit. */
function workflowRunsOf(answer: unknown): readonly WorkflowRun[] | string {
  const { total_count: total, workflow_runs: list, failure } = fields(answer) ?? {};
  if (typeof failure === "string") return failure;
  if (!Array.isArray(list) || typeof total !== "number") return "malformed-response";
  if (total !== list.length) return "too-many-runs";
  const runs: WorkflowRun[] = [];
  for (const item of list) {
    const { id, workflow_id: workflow, event, run_attempt: attempt, status, conclusion } = fields(item) ?? {};
    const verdict = verdictOf(String(status === "completed" ? conclusion : status).toUpperCase());
    if (typeof id !== "number" || typeof workflow !== "number" || typeof event !== "string" || typeof attempt !== "number" || verdict === undefined) return "malformed-response";
    runs.push({ workflow: JSON.stringify([workflow, event]), id, attempt, verdict });
  }
  return runs;
}

const contextVerdict = (context: Fields): Verdict | undefined => verdictOf(context.__typename === "StatusContext"
  ? context.state : context.status === "COMPLETED" ? context.conclusion : context.status);

function relevantCheck(context: Fields): boolean {
  const name = context.__typename === "StatusContext" ? context.context : context.name;
  return typeof name === "string" && !READINESS_CHECK_NAMES.some(own => name === own)
    && !isQueueCheck(name, fields(fields(context.checkSuite)?.app)?.databaseId);
}

const unreadWake = { activity: "unknown", wakeResult: "unknown" } as const;
type WakeChecks = Readonly<{ activity: Activity; wakeResult: WakeResult }>;
function truncatedActivity(combined: HeadChecks): WakeChecks {
  if (!("counts" in combined) || combined.counts?.running !== 0) return unreadWake;
  return { activity: "idle", wakeResult: combined.counts.failed === 0 ? "passed" : "unknown" };
}

function refusedActivity(rollup: Fields | undefined, combined: HeadChecks): WakeChecks {
  const contexts = fields(rollup?.contexts);
  const nodes = contexts?.nodes;
  const total = contexts?.totalCount;
  const runs = workflowRunsOf(rollup?.workflowRuns);
  if (typeof runs === "string") return unreadWake;
  if (Array.isArray(nodes) && typeof total === "number" && total > CHECK_CONTEXT_LIMIT
    && !runs.some(({ verdict }) => verdict === "running")) return truncatedActivity(combined);
  if (!Array.isArray(nodes) || total !== nodes.length) return unreadWake;
  const newest = newestRunIds(runs);
  const named = nodes.map(fields).filter(node => node !== undefined);
  const relevant = countedChecks(newestContexts(named));
  const active = runs.filter(run => newest.has(run.id));
  const wakeResult = relevant.wakeResult === "failed" || active.some(run => run.verdict === "failed") ? "failed"
    : named.length === total ? relevant.wakeResult : "unknown";
  if (relevant.activity === "running" || active.some(run => run.verdict === "running")) return { activity: "running", wakeResult };
  return "counts" in combined && combined.counts?.running === 0 && relevant.activity === "idle" ? { activity: "idle", wakeResult } : unreadWake;
}

function countedChecks(contexts: readonly Fields[]): HeadChecks & WakeChecks {
  const counts = { passed: 0, failed: 0, skipped: 0, running: 0 };
  const relevant = new Set<Verdict>();
  for (const context of contexts) {
    const verdict = contextVerdict(context);
    if (verdict === undefined) return { state: "unknown", ...unreadWake };
    counts[verdict] += 1;
    if (relevantCheck(context)) relevant.add(verdict);
  }
  const board = { state: counts.failed > 0 ? "failed" : counts.running > 0 ? "running" : "passed", counts } as const;
  if (contexts.some(context => typeof (context.__typename === "StatusContext" ? context.context : context.name) !== "string")) return { ...board, ...unreadWake };
  return { ...board,
    activity: relevant.has("running") ? "running" : "idle",
    wakeResult: relevant.has("failed") ? "failed" : relevant.has("running") ? "unknown" : relevant.size > 0 ? "passed" : "none" };
}

/** A commit's checks from the newest run of each workflow, since GitHub's combined state also counts the replaced ones. */
export function headChecksOf(statusCheckRollup: unknown, errors: readonly Fields[] = []): HeadChecks & WakeChecks {
  const rollup = fields(statusCheckRollup);
  if (errors.length > 0) return errors.every(isRefusedCheck)
    ? { ...refusedChecks(statusCheckRollup), ...refusedActivity(rollup, combinedChecks(statusCheckRollup)) }
    : { state: "unknown", ...unreadWake };
  if (statusCheckRollup === null) return { state: "none", activity: "idle", wakeResult: "none" };
  const contexts = fields(rollup?.contexts);
  const nodes = contexts?.nodes;
  if (!Array.isArray(nodes) || typeof contexts?.totalCount !== "number") return { state: "unknown", ...unreadWake };
  // An unread run may replace a read one. GitHub's combined state counts more runs, never fewer, so only its success is certain.
  if (contexts.totalCount !== nodes.length) return { state: rollup?.state === "SUCCESS" ? "passed" : "unknown",
    ...(contexts.totalCount > CHECK_CONTEXT_LIMIT ? truncatedActivity(combinedChecks(rollup)) : unreadWake) };
  if (nodes.length === 0) return { state: "none", activity: "idle", wakeResult: "none" };
  const read = nodes.map(fields);
  if (!read.every((context) => context !== undefined)) return { state: "unknown", ...unreadWake };
  return countedChecks(newestContexts(read));
}
