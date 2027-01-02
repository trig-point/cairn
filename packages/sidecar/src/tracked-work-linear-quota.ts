import { RATE_LIMIT_FALLBACK_MS } from "./tracked-work-limits.ts";

export const HOUR_MS = 60 * 60_000;
/** Half of Linear's 2,500-request hourly limit; the rest stays for other agents on the key. */
export const HOURLY_REQUEST_BUDGET = 1_250;
/** Half of Linear's 3,000,000-point hourly limit, shared by every agent on the key. */
export const POINTS_BUDGET = 1_500_000;
/** The costliest measured detail batch, with class label history (Dec 11): what a send counts for until its reply reports a cost. */
const RESERVED_SEND_POINTS = 5_760;

/** The most requests one read may send. */
export const REQUEST_BUDGET_CEILING = 500;
const SINGLE_RESERVE_REQUESTS = 250;
const POLL_REQUEST_BUDGET = HOURLY_REQUEST_BUDGET - SINGLE_RESERVE_REQUESTS;
const SINGLE_POINTS_BUDGET = POINTS_BUDGET * SINGLE_RESERVE_REQUESTS / HOURLY_REQUEST_BUDGET;
const POLL_POINTS_BUDGET = POINTS_BUDGET - SINGLE_POINTS_BUDGET;
/** The delay each request of a signal's read adds before the next read, which keeps signals under 240 requests an hour. */
export const SIGNAL_REQUEST_PACE_MS = 15_000;

/** The limits this driver and its ledger refuse a send with; a read's own points cap adds its number as `points-budget-<n>`. */
export const BUDGET_REFUSALS: ReadonlySet<string> = new Set(["request-budget", "hourly-request-budget", "hourly-points-budget", "rate-limited"]);
const QUIET_FAILURES: ReadonlySet<string> = new Set([...BUDGET_REFUSALS, "unreachable"]);
/** No budget, a rate limit or no answer from Linear: such a failure says nothing about the stored tickets. */
export const leavesContentUnquestioned = (failure: string | null): boolean => failure !== null && (QUIET_FAILURES.has(failure) || /^points-budget-\d+$/u.test(failure));

/** One send in the hourly ledger; its points are the reserve until `settle` replaces them with the reported cost. */
export type LinearQuotaKind = "poll" | "single";
/** What a single send was for, named in the hourly log so its cost can be told apart. */
export type LinearSingleKind = "ticket" | "plan tickets" | "project links" | "moves" | "other";
export type Spend = { readonly at: number; readonly kind: LinearQuotaKind; readonly detail: LinearSingleKind; points: number };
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

  admit(kind: LinearQuotaKind = "poll", detail: LinearSingleKind | undefined = "other"): Admission {
    const short = this.#short(kind, 1);
    if (short !== null) return { refusal: short };
    const now = this.#now().getTime();
    this.#spends = this.#spends.filter((spend) => spend.at > now - HOUR_MS);
    const spend = { at: now, kind, detail, points: RESERVED_SEND_POINTS };
    this.#spends.push(spend);
    return { spend };
  }

  headroom(): string | null {
    return this.#short("poll", 1);
  }

  #short(kind: LinearQuotaKind, sends: number): string | null {
    const now = this.#now().getTime();
    if (now < this.#retryAt) return "rate-limited";
    const used = this.usedByKind();
    if (used.poll.requests + used.single.requests + sends > HOURLY_REQUEST_BUDGET
      || kind === "poll" && used.poll.requests + sends > POLL_REQUEST_BUDGET
      || kind === "single" && used.single.requests + sends > SINGLE_RESERVE_REQUESTS) return "hourly-request-budget";
    if (used.poll.points + used.single.points + sends * RESERVED_SEND_POINTS > POINTS_BUDGET
      || kind === "poll" && used.poll.points + sends * RESERVED_SEND_POINTS > POLL_POINTS_BUDGET
      || kind === "single" && used.single.points + sends * RESERVED_SEND_POINTS > SINGLE_POINTS_BUDGET) return "hourly-points-budget";
    return null;
  }

  usedByKind(): Readonly<Record<LinearQuotaKind, Readonly<{ requests: number; points: number }>>> {
    const since = this.#now().getTime() - HOUR_MS;
    const totals = { poll: { requests: 0, points: 0 }, single: { requests: 0, points: 0 } };
    for (const spend of this.#spends) {
      if (spend.at <= since) continue;
      totals[spend.kind].requests += 1;
      totals[spend.kind].points += spend.points;
    }
    return totals;
  }

  /** The single share of the last hour by what each send was for. */
  usedSingleByKind(): Readonly<Record<LinearSingleKind, Readonly<{ requests: number; points: number }>>> {
    const since = this.#now().getTime() - HOUR_MS;
    const totals: Record<LinearSingleKind, { requests: number; points: number }> = {
      ticket: { requests: 0, points: 0 }, "plan tickets": { requests: 0, points: 0 },
      "project links": { requests: 0, points: 0 }, moves: { requests: 0, points: 0 }, other: { requests: 0, points: 0 },
    };
    for (const spend of this.#spends) {
      if (spend.at <= since || spend.kind !== "single") continue;
      totals[spend.detail].requests += 1;
      totals[spend.detail].points += spend.points;
    }
    return totals;
  }

  pollingCrowded(): boolean {
    const now = this.#now().getTime();
    const oldest = this.#spends.find((spend) => spend.kind === "poll" && spend.at > now - HOUR_MS);
    if (oldest === undefined) return false;
    const elapsed = Math.max(HOUR_MS / 4, now - oldest.at);
    const poll = this.usedByKind().poll;
    return poll.requests * HOUR_MS >= POLL_REQUEST_BUDGET * elapsed || poll.points * HOUR_MS >= POLL_POINTS_BUDGET * elapsed;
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
