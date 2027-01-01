/** Limits every tracked-work source reader shares, so no reader keeps its own copy. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Tickets in one light Linear request. The refresher begins its stored link reads in the same groups. */
export const LIGHT_BATCH = 25;
export const OPEN_LINKS_INTERVAL_MS = 300_000;
/** Ready tickets far outnumber started ones, and at the started tickets' interval they would use up the hour's link reads. */
export const READY_LINKS_INTERVAL_MS = 6 * OPEN_LINKS_INTERVAL_MS;
/** From the end of one review store read to the next. */
export const REVIEWS_INTERVAL_MS = 300_000;
/** How long an answer about the tokens of merged pull requests counts; whether one is due is looked at every `REVIEWS_INTERVAL_MS`. */
export const REVIEW_TOKENS_INTERVAL_MS = 60 * 60_000;
/**
 * Pull requests in one such request. The store reads a repository's rounds anew for each one, so small ones cost more:
 * for 934 pull requests, 19 requests of 50 took 3.7 s, and 5 of 200 took 1.4 s, none over 0.31 s.
 */
export const REVIEW_TOKENS_BATCH = 200;
/** How long a session without a final token count waits before its machine is asked about it again. */
export const BUILD_TOKENS_INTERVAL_MS = 60 * 60_000;
/** A token count asked for this long after the session's last time on the ticket is final. The hour covers clocks that differ and a sub-agent's late write. */
export const BUILD_TOKENS_FINAL_AFTER_MS = 60 * 60_000;
/** For one request. A machine took 0.7 s for a 450 MB session file, so a full request of 32 such sessions takes about 22 s. */
export const BUILD_TOKENS_DEADLINE_MS = 30_000;
/** From the end of one pass over the board's next steps to the next. */
export const BOARD_PASS_INTERVAL_MS = 60_000;
export const DIRECTOR_SWEEP_INTERVAL_MS = 60 * BOARD_PASS_INTERVAL_MS;
/** Longer than this between two passes, and one was missed. */
export const BOARD_PASS_MISSED_AFTER_MS = 2 * BOARD_PASS_INTERVAL_MS;
/** How long a stop is the answer without a break before it counts; a step and a stop of normal work count on their second pass. */
export const BOARD_STOP_COUNTS_AFTER_MS = 5 * BOARD_PASS_INTERVAL_MS;
/** How often a repository with an open pull request is asked what its target branches require. */
export const REQUIRED_CHECKS_INTERVAL_MS = 60 * 60_000;
/** From one pull-request status poll to the next; the same interval also holds for the ledger's list of open pull requests. */
export const PR_STATUS_INTERVAL_MS = 120_000;
export const PR_STATUS_MAX_AGE_MS = 5 * PR_STATUS_INTERVAL_MS;
/** How often the fleet rows' "in review" answer is re-read from the store. */
export const REVIEW_STAMP_INTERVAL_MS = 30_000;
export const PR_STATUS_MAX_BACKOFF_MS = 1_200_000;
export const PR_STATUS_MAX_FAILURES = 4;
export const STATUS_POINTS_SHARE = 0.2;
/** Repository map reads' share. */
export const MAP_POINTS_SHARE = 0.2;
/** The operator's single lookups; no other read may use this part. With the status and the map share spent too, merge and keel reads still have 50 percent. */
export const LOOKUP_POINTS_SHARE = 0.1;
/** Readiness reads' own share of a token's hourly limit, outside the board's share; background polls leave one percent for asked reads. */
export const READINESS_POINTS_PERCENT = 5;
export const READINESS_BACKGROUND_POINTS_PERCENT = 4;

export function dueOnTick(tickAt: number, lastTickAt: number | undefined, interval: number): boolean {
  return lastTickAt === undefined || tickAt - lastTickAt >= interval;
}
export const RATE_LIMIT_FALLBACK_MS = 15 * 60_000;
export const GITHUB_HOUR_MS = 60 * 60_000;

export function githubLimitEnd(now: number, until: number | null): number {
  return until !== null && Number.isFinite(until) && until > now ? Math.min(until, now + GITHUB_HOUR_MS) : now + RATE_LIMIT_FALLBACK_MS;
}
/** GitHub can report a rate limit by its message alone, on a status a missing right also gets. */
export const namesRateLimit = (message: unknown): boolean => /rate limit/iu.test(String(message));

export async function readGitHubBody(response: Response): Promise<{ body: unknown } | { text: string; parseError: unknown } | { error: unknown }> {
  const result = await response.text().then((text) => ({ text }), (error: unknown) => ({ error }));
  if ("error" in result) return result;
  try {
    return { body: JSON.parse(result.text) as unknown };
  } catch (parseError) {
    return { text: result.text, parseError };
  }
}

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

  /** Latches the read and keeps the later cooldown, with new resets capped at one hour. */
  coolDown(read: GatedRead, until: number | null): void {
    this.latch(read, "rate-limited");
    const now = this.#now().getTime();
    this.#retryAt = Math.max(this.#retryAt, githubLimitEnd(now, until));
  }
}
/** The sweep ticks this many times an interval, so a due poll or link read starts at most one tick late. */
export const SWEEP_TICKS_PER_INTERVAL = 4;
