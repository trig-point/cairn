/** Retry policy for transient HTTP responses and broken gateway connections. */
export const gatewayConnectionBroke = Symbol("gateway connection broke");
export const gatewayConnectionReason = "Gateway connection broke, asked ";

// Cover a brief interruption quickly and a full reconnect within the shared wait allowance.
const CONNECTION_WAITS_MS = [3_000, 6_000, 12_000, 24_000, 48_000, 60_000];

/** HTTP retries for one provider call. The fifth retryable answer in a row is reported, not waited out. */
const MAX_RETRIES_PER_CALL = 4;
/** A provider asking for longer than this is not a blip; report it instead of stalling the seat. */
const MAX_SINGLE_WAIT_MS = 60_000;
/** Total wait across every call the seat makes. */
const MAX_TOTAL_WAIT_MS = 180_000;
/**
 * The caps above bound waiting, not the re-sent calls. A 5xx whose own attempt ran longer than this (a
 * gateway timeout after a long silent call) is reported instead, so retries cannot outlast the seat's budget.
 */
export const MAX_RETRIED_5XX_ATTEMPT_MS = 60_000;

const BACKOFF_BASE_MS = 2_000;
/** Spread applied to a hinted wait so seats sharing one key do not all retry on the same tick. */
const HINT_JITTER_MS = 1_000;

export interface Sleeper {
  random(): number;
  sleep(milliseconds: number): Promise<void>;
}

export const realSleeper: Sleeper = {
  random: () => Math.random(),
  sleep: (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
};

/** Seat-wide tally, shared by every call so the total cap holds and the usage sidecar can report it. */
export class ProviderRetryLedger {
  retries = 0;
  waitedMs = 0;
}

/** `Retry-After` is either delta-seconds or an HTTP date; an unparseable or past value yields null,
 * because a past date means clock skew and says nothing about when the provider will accept a retry. */
function parseRetryAfterHeader(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return dateMs > nowMs ? dateMs - nowMs : null;
}

/** PrimaLabs sends no header, only `... rate limit exceeded (requests). Retry in 18s.` in the message. */
export function parseRetryHintFromBody(body: string): number | null {
  const match = /retry in\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/i.exec(body);
  return match?.[1] === undefined ? null : Math.round(Number(match[1]) * 1000);
}

export interface RetryDecision {
  waitMs: number;
}

export function planRetryWait(input: {
  attempt: number;
  body: string;
  connectionBroken?: boolean;
  deadlineAt?: number | undefined;
  ledger: ProviderRetryLedger;
  nowMs: number;
  retryAfterHeader: string | null;
  sleeper: Sleeper;
}): RetryDecision | null {
  const remainingTotalMs = MAX_TOTAL_WAIT_MS - input.ledger.waitedMs;
  const timeLeft = (input.deadlineAt ?? Infinity) - input.nowMs;
  const ceilingMs = Math.min(MAX_SINGLE_WAIT_MS, remainingTotalMs, Math.ceil(timeLeft) - 1);
  if (input.connectionBroken) {
    const waitMs = CONNECTION_WAITS_MS[input.attempt];
    return waitMs === undefined || waitMs > ceilingMs ? null : { waitMs };
  }
  if (input.attempt >= MAX_RETRIES_PER_CALL) return null;
  const hinted =
    parseRetryAfterHeader(input.retryAfterHeader, input.nowMs) ??
    parseRetryHintFromBody(input.body);
  if (hinted !== null) {
    // The cap judges what the provider asked for; jitter may only spend headroom below it, so a
    // hint at the cap (Retry-After: 60) is still waited out.
    if (hinted > ceilingMs) return null;
    const jitterMs = Math.round(input.sleeper.random() * HINT_JITTER_MS);
    return { waitMs: Math.min(hinted + jitterMs, ceilingMs) };
  }
  const waitMs = Math.round(BACKOFF_BASE_MS * 2 ** input.attempt * (0.5 + input.sleeper.random() / 2));
  if (waitMs > ceilingMs) return null;
  return { waitMs };
}

export interface ProviderRetry {
  deadlineAt?: number | undefined;
  signal?: AbortSignal | undefined;
  activity?: (() => void) | undefined;
  ledger: ProviderRetryLedger;
  now(): number;
  sleeper: Sleeper;
}
