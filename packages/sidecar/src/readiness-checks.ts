/** Judges each required check of one commit by name. No reads: the facts come in. */
import { READINESS_CHECK_NAMES, REQUIRED_CHECK_ANSWERS, type JudgedCheck, type ReadinessChecks, type RequiredCheckAnswer } from "@cairn/contract";
import { newestRunIds, type CheckConclusion, type CommitCheckRun, type CommitStatus, type WorkflowRunRef } from "./github-check-runs.ts";
export type { CommitCheckRun, CommitStatus, WorkflowRunRef } from "./github-check-runs.ts";
import type { BranchChecks, RequiredCheck } from "./tracked-work-store.ts";

export type CommitFacts = Readonly<{
  runs: readonly CommitCheckRun[];
  statuses: readonly CommitStatus[];
  /** Every workflow run of the head commit, or why they were not read. */
  workflowRuns: readonly (WorkflowRunRef & Readonly<{ ended: boolean }>)[] | Readonly<{ failure: string }>;
  /** What GitHub's test merge commit reports, and whether that is all of it. */
  mergeCommit: Readonly<{ runs: readonly CommitCheckRun[]; statuses: readonly CommitStatus[]; complete: boolean }>;
  conflict: "none" | "conflict" | "unknown";
  queue: boolean;
  inQueue: boolean;
}>;

/** Why the commit's checks as a whole were not read, such as GitHub refusing a private repository's. */
export type UnreadCommit = Readonly<{ failure: string }>;

type RunAnswer = Readonly<{ answer: RequiredCheckAnswer; checkRun?: number; workflowRun?: number; conclusion?: CheckConclusion }>;
type CheckRunEvidence = Readonly<{ id: number; workflow?: number; conclusion?: CheckConclusion }>;
export type ObserveCheckRuns = (check: RequiredCheck, runs: readonly CheckRunEvidence[]) => void;

const worst = (answers: readonly JudgedCheck[]): RequiredCheckAnswer =>
  REQUIRED_CHECK_ANSWERS.find((answer) => answers.some((check) => check.answer === answer))!;

const groupOf = ({ app, run }: CommitCheckRun): string => JSON.stringify([app, run?.workflow, run?.event]);

/** The slug GitHub gives each app id on this commit. An id GitHub names two ways proves neither. */
const slugsOf = (runs: readonly CommitCheckRun[]): ReadonlyMap<number, string> => {
  const slugs = new Map<number, string>();
  const conflicted = new Set<number>();
  for (const { app, appSlug } of runs) {
    if (app === null || appSlug === undefined) continue;
    if (slugs.get(app) !== undefined && slugs.get(app) !== appSlug) conflicted.add(app);
    else slugs.set(app, appSlug);
  }
  for (const app of conflicted) slugs.delete(app);
  return slugs;
};

/** The newest run of each workflow and event, by the key of the two. */
const workflowKey = ({ workflow, event }: WorkflowRunRef): string => JSON.stringify([workflow, event]);

const answerOfRun = (check: CommitCheckRun): RunAnswer => ({
  answer: check.answer,
  checkRun: check.id,
  ...(check.conclusion === undefined ? {} : { conclusion: check.conclusion }),
  ...(check.run === undefined ? {} : { workflowRun: check.run.id }),
});

/** An app's own check runs of one name: GitHub's "latest" keeps the newest, which is the highest id. */
const newestOwnRun = (group: readonly CommitCheckRun[]): RunAnswer[] =>
  [answerOfRun(group.reduce((newest, run) => run.id > newest.id ? run : newest))];

/** One answer for each group of the head's runs of one name: an app's, or one workflow and event of it. */
function headAnswers(runs: readonly CommitCheckRun[], commit: CommitFacts, listed: Extract<CommitFacts["workflowRuns"], readonly unknown[]>): RunAnswer[] {
  // Taken from everything seen, so a run the list does not hold yet still replaces an older one.
  const seen = [...listed, ...commit.runs.flatMap(({ run }) => run ?? [])];
  const newest = newestRunIds(seen.map((run) => ({ workflow: workflowKey(run), id: run.id })));
  return [...Map.groupBy(runs, groupOf).values()].flatMap((group) => {
    const known = group[0]!.run;
    if (known === undefined) return newestOwnRun(group);
    const id = seen.find((run) => workflowKey(run) === workflowKey(known) && newest.has(run.id))!.id;
    const current = group.filter(({ run, superseded }) => run!.id === id && superseded !== true);
    // A rerun of an older run keeps its run id, so only its newer check run ids and its attempt show it.
    const latest = Math.max(...current.map((check) => check.id));
    const rerun = current.length === 0 ? [] : group.filter(({ run, superseded, id: check }) => run!.id !== id && superseded !== true && check > latest);
    const going = listed.some((run) => run.id !== id && workflowKey(run) === workflowKey(known) && run.attempt > 1 && !run.ended);
    const results: RunAnswer[] = [...current, ...rerun].sort((left, right) => right.id - left.id).map(answerOfRun);
    if (results.length === 0) results.push({ answer: listed.find((run) => run.id === id)?.ended === true ? "missing" : "running" });
    return going ? [...results, { answer: "running" }] : results;
  });
}

/** The same for the test merge commit, whose runs the head's run list does not hold. */
function mergeAnswers(runs: readonly CommitCheckRun[]): RunAnswer[] {
  return [...Map.groupBy(runs, groupOf).values()].flatMap((group) => {
    if (group[0]!.run === undefined) return newestOwnRun(group);
    const id = Math.max(...group.map(({ run }) => run!.id));
    return group.filter(({ run }) => run!.id === id).sort((left, right) => right.id - left.id).map(answerOfRun);
  });
}

/** One required check on the head and the test merge commit; undefined if neither reports the name. */
function judgeCheck(check: RequiredCheck, commit: CommitFacts, listed: Extract<CommitFacts["workflowRuns"], readonly unknown[]>,
  observe?: ObserveCheckRuns): JudgedCheck | undefined {
  const { name, app } = check;
  const named = (runs: readonly CommitCheckRun[]) => runs.filter((run) => run.name === name && (app === null || run.app === app));
  // GitHub names a status's writer. Under a rule that names an app, the status counts only when that writer is proven to be the app: by the integration id in its avatar, or by its login matching the slug GitHub gives that app on this commit.
  const ofStatus = (status: CommitStatus, slugs: ReadonlyMap<number, string>): JudgedCheck => {
    const proven = app === null || status.creatorApp === app
      || (app !== null && status.creator !== undefined && slugs.get(app) === status.creator);
    return proven ? { name, app, answer: status.answer } : { name, app, answer: "not-read", reason: "status-writer-unknown" };
  };
  const reported = (answers: readonly RunAnswer[], statuses: readonly CommitStatus[], slugs: ReadonlyMap<number, string>): JudgedCheck[] =>
    [...answers.map(({ answer, checkRun, workflowRun }) => ({ name, app, answer, ...(checkRun === undefined ? {} : { checkRun }),
      ...(workflowRun === undefined ? {} : { workflowRun }) })), ...statuses.filter((status) => status.name === name).map((status) => ofStatus(status, slugs))];
  const headRuns = headAnswers(named(commit.runs), commit, listed);
  const mergeRuns = mergeAnswers(named(commit.mergeCommit.runs));
  observe?.(check, [...headRuns, ...mergeRuns].flatMap(({ checkRun, workflowRun, conclusion }) => checkRun === undefined ? [] : [
    { id: checkRun, ...(workflowRun === undefined ? {} : { workflow: workflowRun }), ...(conclusion === undefined ? {} : { conclusion }) },
  ]));
  const head = reported(headRuns, commit.statuses, slugsOf(commit.runs));
  const merge = reported(mergeRuns, commit.mergeCommit.statuses, slugsOf(commit.mergeCommit.runs));
  if (head.length === 0) {
    if (merge.length > 0) return { name, app, answer: "not-read", reason: "only-on-merge-commit" };
    return commit.mergeCommit.complete ? undefined : { name, app, answer: "not-read", reason: "merge-commit-incomplete" };
  }
  const found = [...head, ...merge];
  if (!commit.mergeCommit.complete) found.push({ name, app, answer: "not-read", reason: "merge-commit-incomplete" });
  return found.find((check) => check.answer === worst(found))!;
}

/** Leaves out what the ledger's own app wrote under the ledger's names. */
function withoutOwn(commit: CommitFacts, own: (name: string) => boolean, ownApp: number | null): CommitFacts {
  const others = (runs: readonly CommitCheckRun[]) => runs.filter(({ name, app }) => !(own(name) && app === ownApp));
  return { ...commit, runs: others(commit.runs), mergeCommit: { ...commit.mergeCommit, runs: others(commit.mergeCommit.runs) } };
}

const markUnknown = (check: JudgedCheck, conflict: CommitFacts["conflict"]): JudgedCheck =>
  conflict === "unknown" && (check.answer === "passed" || check.answer === "missing" || check.answer === "from-queue")
    ? { ...check, answer: "running", reason: "mergeable-unknown" }
    : check;

const queueMark = (inQueue: boolean): Readonly<{ inQueue?: true }> => (inQueue ? { inQueue: true } : {});
const conflictUnknownMark = (conflict: CommitFacts["conflict"]): Readonly<{ conflictUnknown?: true }> =>
  (conflict === "unknown" ? { conflictUnknown: true } : {});
const mergeIncompleteMark = (complete: boolean): Readonly<{ mergeCommitIncomplete?: true }> =>
  (complete ? {} : { mergeCommitIncomplete: true });

const absentAnswerOf = (going: boolean, queue: boolean): RequiredCheckAnswer =>
  going ? "running" : queue ? "from-queue" : "missing";

/**
 * `ownApp` is the number of the ledger's own GitHub app, null when there is none. Its two checks are left out by
 * name and app together, so the same name from another app counts like any other.
 */
export function judgeRequiredChecks(required: BranchChecks, commit: CommitFacts | UnreadCommit, ownApp: number | null, observe?: ObserveCheckRuns): ReadinessChecks {
  if (!("failure" in commit) && commit.conflict === "conflict") return { answer: "conflict" };
  if ("failure" in required) return { answer: "list-not-read", reason: required.failure };
  const own = (name: string): boolean => ownApp !== null && (READINESS_CHECK_NAMES as readonly string[]).includes(name);
  const wanted = required.checks.filter(({ name, app }) => !(own(name) && app === ownApp));
  // An unread commit may have left the branch the list was read for, so an empty list says nothing about it.
  if (wanted.length === 0) {
    return "failure" in commit ? { answer: "list-not-read", reason: commit.failure } : {
      answer: "nothing-required", ...queueMark(commit.inQueue), ...conflictUnknownMark(commit.conflict),
    };
  }
  const unread = (reason: string, inQueue = false, conflict: CommitFacts["conflict"] = "none", complete = true): ReadinessChecks => ({
    answer: "not-read",
    checks: wanted.map(({ name, app }) => ({ name, app, answer: "not-read", reason })),
    ...queueMark(inQueue),
    ...conflictUnknownMark(conflict),
    ...mergeIncompleteMark(complete),
  });
  if ("failure" in commit) return unread(commit.failure);
  const { workflowRuns } = commit;
  if ("failure" in workflowRuns) return unread(workflowRuns.failure, commit.inQueue, commit.conflict, commit.mergeCommit.complete);
  const others = withoutOwn(commit, own, ownApp);
  const absentAnswer = absentAnswerOf(workflowRuns.some(({ ended }) => !ended), commit.queue);
  const checks = wanted.map((check) =>
    markUnknown(judgeCheck(check, others, workflowRuns, observe) ?? { name: check.name, app: check.app, answer: absentAnswer }, commit.conflict));
  return {
    answer: worst(checks), checks, ...queueMark(commit.inQueue),
    ...conflictUnknownMark(commit.conflict), ...mergeIncompleteMark(commit.mergeCommit.complete),
  };
}
