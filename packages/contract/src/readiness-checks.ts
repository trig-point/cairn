/** What the readiness ledger says about the required checks of one commit. */

/** The ledger's own checks. It leaves them out of what it judges, or it would wait for itself. */
export const READINESS_CHECK_NAMES = [
  "Tidewaiter readiness",
  "Tidewaiter readiness (trial)",
] as const;

/** In the order that decides when several apply. */
export const REQUIRED_CHECK_ANSWERS = [
  "failed",
  "not-read",
  "running",
  "missing",
  "skipped",
  "neutral",
  "passed",
] as const;
export type RequiredCheckAnswer = (typeof REQUIRED_CHECK_ANSWERS)[number];

export type JudgedCheck = Readonly<{ name: string; app: number | null; answer: RequiredCheckAnswer; reason?: string }>;

export type ReadinessChecks =
  | Readonly<{ answer: "conflict" | "merge-queue" | "nothing-required" }>
  /** `list-not-read`: what the branch requires is unknown. `not-read`: the commit's checks are. */
  | Readonly<{ answer: "list-not-read" | "not-read"; reason: string }>
  | Readonly<{ answer: RequiredCheckAnswer; checks: readonly JudgedCheck[] }>;
