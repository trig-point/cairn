/** What the readiness ledger says about the required checks of one commit. */

/** The ledger's own checks. It leaves them out of what it judges, or it would wait for itself. */
export const READINESS_CHECK_NAMES = [
  "Harborwall readiness",
  "Harborwall readiness (trial)",
] as const;

/**
 * In the order that decides when several apply. GitHub lets a skipped or neutral required check through; this ledger
 * does not, on purpose.
 */
export const REQUIRED_CHECK_ANSWERS = [
  "failed",
  "not-read",
  "timed_out",
  "cancelled",
  "stale",
  "action_required",
  "running",
  "missing",
  "from-queue",
  "skipped",
  "neutral",
  "passed",
] as const;
export type RequiredCheckAnswer = (typeof REQUIRED_CHECK_ANSWERS)[number];

/** True when a required check conclusion represents an epistemic proof deficit rather than pass/wait/fail. */
export function isInconclusiveCheckAnswer(answer: RequiredCheckAnswer): boolean {
  return answer === "not-read" || answer === "skipped" || answer === "neutral"
    || answer === "timed_out" || answer === "cancelled" || answer === "stale" || answer === "action_required";
}

/** `checkRun` and `workflowRun` name the check run that gave the answer; of several with the same answer, the newest one, also for a rerun of an older workflow run. */
export type JudgedCheck = Readonly<{
  name: string;
  app: number | null;
  answer: RequiredCheckAnswer;
  reason?: string;
  checkRun?: number;
  workflowRun?: number;
}>;

export type ReadinessChecks =
  | Readonly<{ answer: "conflict"; checks?: readonly JudgedCheck[]; inQueue?: true; mergeCommitIncomplete?: true; listNotRead?: string }>
  | Readonly<{ answer: "nothing-required"; inQueue?: true; conflictUnknown?: true }>
  /** What the branch requires is unknown. A commit that was not read gives each required check "not-read" instead. */
  | Readonly<{ answer: "list-not-read"; reason: string }>
  | Readonly<{ answer: RequiredCheckAnswer; checks: readonly JudgedCheck[]; inQueue?: true; conflictUnknown?: true; mergeCommitIncomplete?: true }>;
