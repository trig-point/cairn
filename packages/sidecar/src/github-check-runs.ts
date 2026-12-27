/** Every check run and commit status value GitHub has, and the rollup's own states among them. */
export const CHECK_VERDICTS = {
  SUCCESS: "passed",
  FAILURE: "failed", ERROR: "failed", TIMED_OUT: "failed", CANCELLED: "failed", ACTION_REQUIRED: "failed", STARTUP_FAILURE: "failed", STALE: "failed",
  NEUTRAL: "skipped", SKIPPED: "skipped",
  PENDING: "running", EXPECTED: "running", QUEUED: "running", IN_PROGRESS: "running", WAITING: "running", REQUESTED: "running", COMPLETED: "running",
} as const;
type Verdict = (typeof CHECK_VERDICTS)[keyof typeof CHECK_VERDICTS];

/** The fields both pull request readers select on a commit's `statusCheckRollup`. */
export const CHECK_ROLLUP_FIELDS = `state contexts(first: 100) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } nodes { __typename
  ... on CheckRun { name status conclusion checkSuite { app { slug } workflowRun { databaseId runAttempt event workflow { id } } } }
  ... on StatusContext { context state } } }`;

export type HeadChecks =
  | Readonly<{ state: "none" | "unknown" }>
  | Readonly<{ state: "passed" | "failed" | "running"; counts?: Readonly<Record<Verdict, number>> }>;

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;

const verdictOf = (state: unknown): Verdict | undefined =>
  typeof state === "string" && Object.hasOwn(CHECK_VERDICTS, state) ? CHECK_VERDICTS[state as keyof typeof CHECK_VERDICTS] : undefined;

/** Which check a run belongs to and how new it is, or undefined for a context that cannot be sorted. */
function runOf(context: Fields): Readonly<{ check: string; id: number; attempt: number }> | undefined {
  const suite = fields(context.checkSuite);
  const slug = fields(suite?.app)?.slug;
  const run = fields(suite?.workflowRun);
  const workflow = fields(run?.workflow)?.id;
  const { name } = context;
  const { databaseId: id, runAttempt: attempt, event } = run ?? {};
  if (typeof slug !== "string" || typeof workflow !== "string" || typeof event !== "string" || typeof name !== "string" ||
      typeof id !== "number" || typeof attempt !== "number") return undefined;
  return { check: JSON.stringify([slug, workflow, event, name]), id, attempt };
}

/** A re-run leaves the replaced run on the commit. Jobs of one name within the newest attempt all stay. */
function newestContexts(contexts: readonly Fields[]): Fields[] {
  const sorted = contexts.map((context) => ({ context, run: runOf(context) }));
  const newest = new Map<string, Readonly<{ id: number; attempt: number }>>();
  for (const { run } of sorted) {
    if (run === undefined) continue;
    const seen = newest.get(run.check);
    if (seen === undefined || run.id > seen.id || (run.id === seen.id && run.attempt > seen.attempt)) newest.set(run.check, run);
  }
  return sorted.filter(({ run }) => run === undefined || (newest.get(run.check)?.id === run.id && newest.get(run.check)?.attempt === run.attempt))
    .map(({ context }) => context);
}

/** GitHub refuses a fine-grained key each single check of a private repository, and still gives the state and the counts. */
const isRefusedCheck = ({ type, path }: Fields): boolean =>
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

function countedChecks(contexts: readonly Fields[]): HeadChecks {
  const counts = { passed: 0, failed: 0, skipped: 0, running: 0 };
  for (const context of contexts) {
    const value = context.__typename === "StatusContext" ? context.state : context.status === "COMPLETED" ? context.conclusion : context.status;
    const verdict = verdictOf(value);
    if (verdict === undefined) return { state: "unknown" };
    counts[verdict] += 1;
  }
  return { state: counts.failed > 0 ? "failed" : counts.running > 0 ? "running" : "passed", counts };
}

/** A commit's checks from the newest run of each, since GitHub's combined state also counts the replaced ones. */
export function headChecksOf(statusCheckRollup: unknown, errors: readonly Fields[] = []): HeadChecks {
  if (errors.length > 0) return errors.every(isRefusedCheck) ? combinedChecks(statusCheckRollup) : { state: "unknown" };
  if (statusCheckRollup === null) return { state: "none" };
  const rollup = fields(statusCheckRollup);
  const contexts = fields(rollup?.contexts);
  const nodes = contexts?.nodes;
  if (!Array.isArray(nodes) || typeof contexts?.totalCount !== "number") return { state: "unknown" };
  // An unread run may replace a read one. GitHub's combined state counts more runs, never fewer, so only its success is certain.
  if (contexts.totalCount !== nodes.length) return rollup?.state === "SUCCESS" ? { state: "passed" } : { state: "unknown" };
  if (nodes.length === 0) return { state: "none" };
  const read = nodes.map(fields);
  if (!read.every((context) => context !== undefined)) return { state: "unknown" };
  return countedChecks(newestContexts(read));
}
