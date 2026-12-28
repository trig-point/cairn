/** Judges each required check of one commit by name. No reads: the facts come in. */
import { READINESS_CHECK_NAMES, REQUIRED_CHECK_ANSWERS, type JudgedCheck, type ReadinessChecks, type RequiredCheckAnswer } from "@cairn/contract";
import { newestRunIds } from "./github-check-runs.ts";
import type { BranchChecks, RequiredCheck } from "./tracked-work-store.ts";

export type WorkflowRunRef = Readonly<{ id: number; attempt: number; workflow: number; event: string }>;
/**
 * A check run of the head commit; `run` only for one that a workflow made. `superseded`: GitHub no longer lists it
 * among the latest jobs of its run.
 */
export type CommitCheckRun = Readonly<{ id: number; name: string; app: number | null; answer: RequiredCheckAnswer; run?: WorkflowRunRef; superseded?: boolean }>;
export type CommitStatus = Readonly<{ name: string; answer: RequiredCheckAnswer }>;

export type CommitFacts = Readonly<{
  runs: readonly CommitCheckRun[];
  statuses: readonly CommitStatus[];
  /** Every workflow run of the head commit, or why they were not read. */
  workflowRuns: readonly (WorkflowRunRef & Readonly<{ ended: boolean }>)[] | Readonly<{ failure: string }>;
  /** Names seen on GitHub's test merge commit, and whether that is all of them. */
  mergeCommit: Readonly<{ names: ReadonlySet<string>; complete: boolean }>;
  conflict: "none" | "conflict" | "unknown";
  mergeQueue: boolean;
}>;

/** Why the commit's checks as a whole were not read, such as GitHub refusing a private repository's. */
export type UnreadCommit = Readonly<{ failure: string }>;

const worst = (answers: readonly JudgedCheck[]): RequiredCheckAnswer =>
  REQUIRED_CHECK_ANSWERS.find((answer) => answers.some((check) => check.answer === answer))!;

const groupOf = ({ app, run }: CommitCheckRun): string => JSON.stringify([app, run?.workflow, run?.event]);

/**
 * `ownApp` is the number of the ledger's own GitHub app, null when there is none. Its two checks are left out by
 * name and app together, so the same name from another app counts like any other.
 */
export function judgeRequiredChecks(required: BranchChecks, commit: CommitFacts | UnreadCommit, ownApp: number | null): ReadinessChecks {
  if (!("failure" in commit)) {
    if (commit.mergeQueue) return { answer: "merge-queue" };
    if (commit.conflict === "conflict") return { answer: "conflict" };
  }
  if ("failure" in required) return { answer: "list-not-read", reason: required.failure };
  const own = (name: string): boolean => ownApp !== null && (READINESS_CHECK_NAMES as readonly string[]).includes(name);
  const wanted = required.checks.filter(({ name, app }) => !(own(name) && (app === null || app === ownApp)));
  if (wanted.length === 0) return { answer: "nothing-required" };
  if ("failure" in commit) return { answer: "not-read", reason: commit.failure };
  if (commit.conflict === "unknown") return { answer: "not-read", reason: "mergeable-unknown" };
  const { workflowRuns } = commit;
  if ("failure" in workflowRuns) return { answer: "not-read", reason: workflowRuns.failure };
  const others = commit.runs.filter(({ name, app }) => !(own(name) && app === ownApp));
  const newest = newestRunIds([...workflowRuns, ...others.flatMap(({ run }) => run ?? [])]
    .map(({ workflow, event, id }) => ({ workflow: JSON.stringify([workflow, event]), id })));
  const going = workflowRuns.some(({ ended }) => !ended);

  /** One answer for each group of runs of one name: an app's, or one workflow and event of it. */
  const judgeGroup = (group: readonly CommitCheckRun[]): RequiredCheckAnswer[] => {
    const known = group[0]!.run;
    if (known === undefined) return group.map(({ answer }) => answer);
    const later = workflowRuns.filter(({ workflow, event }) => workflow === known.workflow && event === known.event);
    const current = later.find(({ id }) => newest.has(id));
    // The newest run the list does not hold is newer than the list: its own checks are all there is to go by.
    const id = current?.id ?? Math.max(...group.map(({ run }) => run!.id));
    const results = group.filter(({ run, superseded }) => run!.id === id && superseded !== true).map(({ answer }) => answer);
    if (results.length > 0) return results;
    return [current !== undefined && !current.ended ? "running" : "missing"];
  };

  const judge = ({ name, app }: RequiredCheck): JudgedCheck => {
    const runs = others.filter((run) => run.name === name && (app === null || run.app === app));
    const statuses = commit.statuses.filter((status) => status.name === name);
    const found: JudgedCheck[] = [
      ...[...Map.groupBy(runs, groupOf).values()].flatMap(judgeGroup).map((answer) => ({ name, app, answer })),
      // A status names no app, so under a rule that names one nobody can say who wrote it.
      ...statuses.map((status): JudgedCheck => app === null ? { name, app, answer: status.answer } : { name, app, answer: "not-read", reason: "status-writer-unknown" }),
    ];
    if (found.length > 0) return found.find((check) => check.answer === worst(found))!;
    if (commit.mergeCommit.names.has(name)) return { name, app, answer: "not-read", reason: "only-on-merge-commit" };
    if (!commit.mergeCommit.complete) return { name, app, answer: "not-read", reason: "merge-commit-incomplete" };
    return { name, app, answer: going ? "running" : "missing" };
  };

  const checks = wanted.map(judge);
  return { answer: worst(checks), checks };
}
