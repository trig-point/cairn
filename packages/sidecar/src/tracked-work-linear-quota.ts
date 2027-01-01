import { RATE_LIMIT_FALLBACK_MS } from "./tracked-work-limits.ts";

export const HOUR_MS = 60 * 60_000;
/** Half of Linear's 2,500-request hourly limit; the rest stays for other agents on the key. */
export const HOURLY_REQUEST_BUDGET = 1_250;
/** Half of Linear's 3,000,000-point hourly limit, shared by every agent on the key. */
export const POINTS_BUDGET = 1_500_000;
/** The costliest measured detail batch, with class label history (Dec 11): what a send counts for until its reply reports a cost. */
export const RESERVED_SEND_POINTS = 5_760;

/** The most requests one read may send. */
export const REQUEST_BUDGET_CEILING = 500;
/** What each hour keeps for the polls: no early read starts with less left, in requests or the same share of the points. */
export const POLL_RESERVE_REQUESTS = 250;
const POLL_RESERVE_POINTS = POINTS_BUDGET * POLL_RESERVE_REQUESTS / HOURLY_REQUEST_BUDGET;
/** The delay each request of a signal's read adds before the next read, which keeps signals under 240 requests an hour. */
export const SIGNAL_REQUEST_PACE_MS = 15_000;

/** The limits this driver and its ledger refuse a send with; a read's own points cap adds its number as `points-budget-<n>`. */
export const BUDGET_REFUSALS: ReadonlySet<string> = new Set(["request-budget", "hourly-request-budget", "hourly-points-budget", "rate-limited"]);
const QUIET_FAILURES: ReadonlySet<string> = new Set([...BUDGET_REFUSALS, "unreachable"]);
/** No budget, a rate limit or no answer from Linear: such a failure says nothing about the stored tickets. */
export const leavesContentUnquestioned = (failure: string | null): boolean => failure !== null && (QUIET_FAILURES.has(failure) || /^points-budget-\d+$/u.test(failure));

/** One send in the hourly ledger; its points are the reserve until `settle` replaces them with the reported cost. */
export type Spend = { readonly at: number; readonly kind: "poll" | "single"; points: number };
export type Admission = Readonly<{ spend: Spend }> | Readonly<{ refusal: string }>;

/**
 * The request and point ledger and the cooldown for one Linear user's key, shared by every connection's driver because
 * Linear counts the hour per user, not per workspace. A send in flight, or one whose reply gave no cost, stays counted
 * at the reserve.
 */
export class LinearQuota {
  readonly #now: () => Date;
  #spends: Spend[] = [];
  #retryAt = 0;
  #limitStreak = 0;

  constructor(now: () => Date) {
    this.#now = now;
  }

  /**
   * The refusal, or the spend this send now holds. Over the points budget means already past it, as a read's own cap does.
   * `keepReserve` also refuses a send that would leave less than the polls' reserve, for sends that must never crowd out the scheduled reads.
   */
  admit(keepReserve = false): Admission {
    const short = keepReserve ? this.#short(1) : null;
    if (short !== null) return { refusal: short };
    const now = this.#now().getTime();
    if (now < this.#retryAt) return { refusal: "rate-limited" };
    this.#spends = this.#spends.filter((spend) => spend.at > now - HOUR_MS);
    if (this.#spends.length >= HOURLY_REQUEST_BUDGET) return { refusal: "hourly-request-budget" };
    if (this.#spends.reduce((sum, spend) => sum + spend.points, 0) > POINTS_BUDGET) return { refusal: "hourly-points-budget" };
    const spend: Spend = { at: now, kind: keepReserve ? "single" : "poll", points: RESERVED_SEND_POINTS };
    this.#spends.push(spend);
    return { spend };
  }

  /** The limit an early read would exceed with the reserve held back, or null. Changes nothing. */
  headroom(): string | null {
    return this.#short(0);
  }

  #short(sends: number): string | null {
    const now = this.#now().getTime();
    if (now < this.#retryAt) return "rate-limited";
    const { requests, points } = this.used();
    if (requests + sends + POLL_RESERVE_REQUESTS > HOURLY_REQUEST_BUDGET) return "hourly-request-budget";
    return points + sends * RESERVED_SEND_POINTS + POLL_RESERVE_POINTS > POINTS_BUDGET ? "hourly-points-budget" : null;
  }

  /** The last hour's sends, one without a reported cost counted at the reserve. */
  used(): Readonly<{ requests: number; points: number }> {
    const since = this.#now().getTime() - HOUR_MS;
    const live = this.#spends.filter((spend) => spend.at > since);
    return { requests: live.length, points: live.reduce((sum, spend) => sum + spend.points, 0) };
  }

  usedByKind(): Readonly<Record<"poll" | "single", Readonly<{ requests: number; points: number }>>> {
    const since = this.#now().getTime() - HOUR_MS;
    const totals = { poll: { requests: 0, points: 0 }, single: { requests: 0, points: 0 } };
    for (const spend of this.#spends) {
      if (spend.at <= since) continue;
      totals[spend.kind].requests += 1;
      totals[spend.kind].points += spend.points;
    }
    return totals;
  }

  pollingCrowded(): boolean {
    const now = this.#now().getTime();
    const oldest = this.#spends.find((spend) => spend.kind === "poll" && spend.at > now - HOUR_MS);
    if (oldest === undefined) return false;
    const elapsed = Math.max(HOUR_MS / 4, now - oldest.at);
    const poll = this.usedByKind().poll;
    return poll.requests * HOUR_MS >= (HOURLY_REQUEST_BUDGET - POLL_RESERVE_REQUESTS) * elapsed
      || poll.points * HOUR_MS >= (POINTS_BUDGET - POLL_RESERVE_POINTS) * elapsed;
  }

  /** Counts the reply's reported cost in place of the reserve; a reply without one keeps the reserve. */
  settle(spend: Spend, points: number | null): void {
    if (points !== null) spend.points = points;
  }

  /** Waits `retry-after`, or the fallback without one; each limit in a row doubles the wait, up to one hour. */
  coolDown(retryAfterSeconds: number | null): void {
    const base = retryAfterSeconds !== null && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : RATE_LIMIT_FALLBACK_MS;
    this.#retryAt = Math.max(this.#retryAt, this.#now().getTime() + Math.min(base * 2 ** this.#limitStreak, HOUR_MS));
    this.#limitStreak += 1;
  }

  /** A reply that was not limited ends the run of limits. */
  recovered(): void {
    this.#limitStreak = 0;
  }
}
