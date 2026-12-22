/** Limits every tracked-work source reader shares, so no reader keeps its own copy. */
export const REQUEST_TIMEOUT_MS = 30_000;
export const PR_STATUS_INTERVAL_MS = 120_000;
export const STATUS_POINTS_SHARE = 0.2;
/** Repository map reads' share. With this and the status share spent, merge and keel reads still have the other 60 percent. */
export const MAP_POINTS_SHARE = 0.2;
export const RATE_LIMIT_FALLBACK_MS = 15 * 60_000;
/** GitHub's minimum wait after a secondary rate limit: https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api */
export const SECONDARY_LIMIT_MINIMUM_MS = 60_000;

/** One read's latched refusal: once set, no later send of that read passes the gate. */
export type GatedRead = { refusal: string | null };

/**
 * The one check every send of a reader passes. A refusal or limit branch only sets the gate's state, by latching a
 * refusal on the read or starting the cooldown; the next send reads that state here and goes no further.
 */
export class SendGate {
  readonly #now: () => Date;
  #retryAt = 0;

  constructor(now: () => Date) {
    this.#now = now;
  }

  /** The read's latched refusal, else the cooldown, else the caller's budget; whichever refuses latches the read. */
  admit(read: GatedRead, overBudget: () => string | null): string | null {
    read.refusal ??= this.#now().getTime() < this.#retryAt ? "rate-limited" : overBudget();
    return read.refusal;
  }

  latch(read: GatedRead, reason: string): void {
    read.refusal ??= reason;
  }

  /** Latches the read and waits until `until`, or for the fallback when the source gave no time or a time already past. */
  coolDown(read: GatedRead, until: number | null): void {
    this.latch(read, "rate-limited");
    const now = this.#now().getTime();
    this.#retryAt = until !== null && until > now ? until : now + RATE_LIMIT_FALLBACK_MS;
  }
}
/** The sweep ticks this many times an interval, so a due poll or link read starts at most one tick late. */
export const SWEEP_TICKS_PER_INTERVAL = 4;
