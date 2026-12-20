/** The ceiling on the run a caller may ask for; requests keep their own 180 s cap. */
const SESSION_MAX_RUN_MILLISECONDS = 7_200_000;
const SESSION_MIN_GRACE_MILLISECONDS = 4;
const SESSION_MAX_GRACE_MILLISECONDS = 10_000;
const BOOTSTRAP_MILLISECONDS = 30_000;

export type SessionBudget = Readonly<{ runMs: number; callerRemainingMs: number; graceMs: number }>;

function positiveInteger(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${what} must be a positive integer`);
  return value;
}

function checked(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Error("budget arithmetic overflowed");
  return value;
}

function requireGraceLimits(graceMs: number, what: string): void {
  if (graceMs < SESSION_MIN_GRACE_MILLISECONDS || graceMs > SESSION_MAX_GRACE_MILLISECONDS) throw new Error(`${what} is outside its limits`);
}

/** A fractional clock reading gives a deadline rounded down, so earlier, never later. */
function deadline(value: number): number {
  return checked(Math.floor(value));
}

/** Refuses before any process is spawned. */
export function validateSessionBudget(budget: SessionBudget): SessionBudget {
  const runMs = positiveInteger(budget.runMs, "run budget");
  const callerRemainingMs = positiveInteger(budget.callerRemainingMs, "caller budget");
  const graceMs = positiveInteger(budget.graceMs, "grace");
  if (runMs > SESSION_MAX_RUN_MILLISECONDS) throw new Error("run budget is over the limit");
  requireGraceLimits(graceMs, "grace");
  return { runMs, callerRemainingMs, graceMs };
}

/** Time spent before the spawn is charged to the caller, never refunded. */
export function rebaseCallerBudget(inputCallerRemainingMs: number, openOrigin: number, origin: number): number {
  positiveInteger(inputCallerRemainingMs, "caller budget");
  const elapsed = origin - openOrigin;
  if (!(elapsed >= 0)) throw new Error("clock went backwards");
  const rebased = checked(Math.floor(inputCallerRemainingMs - elapsed));
  if (rebased <= 0) throw new Error("caller budget is spent");
  return rebased;
}

export type NodeBounds = Readonly<{ localHardUntil: number; armedUntil: number }>;

export function nodeBounds(origin: number, budget: SessionBudget): NodeBounds {
  const active = Math.min(budget.runMs, budget.callerRemainingMs);
  return { localHardUntil: deadline(origin + active + budget.graceMs), armedUntil: deadline(origin + Math.min(BOOTSTRAP_MILLISECONDS, active)) };
}

export type BudgetTransfer = Readonly<{ runRemaining: number; callerRemaining: number; bootstrapRemaining: number; graceMs: number }>;

/** What is left of each budget at the moment the authenticated transfer is sent. */
export function budgetTransfer(origin: number, now: number, budget: SessionBudget): BudgetTransfer {
  const elapsed = now - origin;
  if (!(elapsed >= 0)) throw new Error("clock went backwards");
  const remaining = (allowance: number): number => positiveInteger(Math.floor(allowance - elapsed), "remaining budget");
  return {
    runRemaining: remaining(budget.runMs),
    callerRemaining: remaining(budget.callerRemainingMs),
    bootstrapRemaining: remaining(Math.min(BOOTSTRAP_MILLISECONDS, budget.runMs, budget.callerRemainingMs)),
    graceMs: budget.graceMs,
  };
}

export type NativeBounds = Readonly<{ callerUntil: number; runUntil: number; bootstrapUntil: number; maxCleanupUntil: number }>;

/** The guardian's derivation from its own tick count; the run cutoff is immutable and never later than the caller's. */
export function nativeBounds(nativeOrigin: number, transfer: BudgetTransfer): NativeBounds {
  const callerUntil = checked(nativeOrigin + transfer.callerRemaining);
  const runUntil = Math.min(checked(nativeOrigin + transfer.runRemaining), callerUntil);
  return {
    callerUntil, runUntil,
    bootstrapUntil: Math.min(checked(nativeOrigin + transfer.bootstrapRemaining), runUntil),
    maxCleanupUntil: checked(runUntil + transfer.graceMs),
  };
}

/** Limits budgetTransfer enforces on every transfer it builds and on transfers read from the wire. Expects safe integers from a decoder. */
export function requireBudgetTransfer(transfer: BudgetTransfer): BudgetTransfer {
  const { runRemaining, callerRemaining, bootstrapRemaining, graceMs } = transfer;
  if (runRemaining > SESSION_MAX_RUN_MILLISECONDS) throw new Error("remaining run budget is over the limit");
  requireGraceLimits(graceMs, "transfer grace");
  if (!(bootstrapRemaining >= 1 && bootstrapRemaining <= Math.min(BOOTSTRAP_MILLISECONDS, runRemaining, callerRemaining))) throw new Error("remaining bootstrap budget is outside its limits");
  return transfer;
}

/** Ordering and limits nativeBounds applies to a valid transfer and to bounds read from the wire. Expects safe integers from a decoder. */
export function requireNativeBounds<Bound extends NativeBounds & Readonly<{ nativeOrigin: number }>>(bound: Bound): Bound {
  const { nativeOrigin, callerUntil, runUntil, bootstrapUntil, maxCleanupUntil } = bound;
  if (!(nativeOrigin < bootstrapUntil && bootstrapUntil <= runUntil && runUntil <= callerUntil)) throw new Error("bounds are out of order");
  if (runUntil - nativeOrigin > SESSION_MAX_RUN_MILLISECONDS) throw new Error("run bound is over the limit");
  if (bootstrapUntil - nativeOrigin > BOOTSTRAP_MILLISECONDS) throw new Error("bootstrap bound is over the limit");
  requireGraceLimits(maxCleanupUntil - runUntil, "cleanup window");
  return bound;
}

/** A cutoff outside the session's window is refused, never clamped into it. */
export function acceptCutoff(cutoff: number, window: Readonly<{ startedAt: number; maxCleanupUntil: number }>): number {
  if (!Number.isSafeInteger(cutoff) || cutoff < window.startedAt || cutoff > window.maxCleanupUntil) throw new Error("cleanup cutoff is outside the run window");
  return cutoff;
}
