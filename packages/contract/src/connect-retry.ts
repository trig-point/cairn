/*
 * Retry for a plane client whose connection fails before it sends its request: a Cairn deploy
 * restarts the sidecar for 3 to 5 s, and the first refused connection should not fail the caller.
 * Nothing here retries a request that was sent; each caller decides which results count as unsent.
 */

export const CONNECT_RETRY_BUDGET_MILLISECONDS = 15_000;
/** Per-attempt timeout covering WebSocket upgrade and hello.ack before retrying. */
export const PLANE_DIAL_ATTEMPT_TIMEOUT_MS = 4_000;
/** When `cairn ask` gives up: the connect budget, then the request's own 10 s. */
export const ASK_COMMAND_DEADLINE_MILLISECONDS = CONNECT_RETRY_BUDGET_MILLISECONDS + 10_000;
const FIRST_DELAY_MILLISECONDS = 250;
const MAX_DELAY_MILLISECONDS = 2_000;

const RETRYABLE_ERRNOS: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
]);
const RETRYABLE_UPGRADE_STATUSES: ReadonlySet<number> = new Set([502, 503]);
// 1001 going away, 1006 dropped, 1012 restarting, 1013 still starting.
const RETRYABLE_CLOSE_CODES: ReadonlySet<number> = new Set([1001, 1006, 1012, 1013]);

/** Why a connection ended before its request was sent, in terms safe to print. */
export type ConnectCause =
  | Readonly<{ errno: string }>
  | Readonly<{ status: number }>
  | Readonly<{ close: number }>;

export function describeConnectCause(cause: ConnectCause): string {
  if ("errno" in cause) return cause.errno;
  if ("status" in cause) return `HTTP ${String(cause.status)}`;
  return `close ${String(cause.close)}`;
}

/** The causes a restarting plane or transient network failure produces; anything else is a real failure. */
export function connectCauseRetryable(cause: ConnectCause): boolean {
  if ("errno" in cause) return RETRYABLE_ERRNOS.has(cause.errno);
  if ("status" in cause) return RETRYABLE_UPGRADE_STATUSES.has(cause.status);
  return RETRYABLE_CLOSE_CODES.has(cause.close);
}

export type RetryClock = Readonly<{
  now(): number;
  /** Resolves after the delay, or early when the signal aborts. */
  wait(milliseconds: number, signal: AbortSignal): Promise<void>;
}>;

export const systemRetryClock: RetryClock = {
  now: () => performance.now(),
  wait(milliseconds, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((settle) => {
      const finish = (): void => { clearTimeout(timer); signal.removeEventListener("abort", finish); settle(); };
      const timer = setTimeout(finish, milliseconds);
      signal.addEventListener("abort", finish, { once: true });
    });
  },
};

export type ConnectRetryOptions = Readonly<{
  clock?: RetryClock | undefined;
  signal?: AbortSignal | undefined;
  budgetMilliseconds?: number;
  /** Called before each backoff wait with the cause and the time spent so far. */
  onRetry?: (cause: string, elapsedMilliseconds: number) => void;
}>;

/**
 * Runs the attempt until `retryCause` returns undefined for its result, backing off from 250 ms,
 * doubling up to 2 s. Returns the last result once the budget is spent or the signal aborts.
 */
export async function retryConnect<Result>(
  attempt: () => Promise<Result>, retryCause: (result: Result) => string | undefined, options: ConnectRetryOptions = {},
): Promise<Result> {
  const clock = options.clock ?? systemRetryClock;
  const signal = options.signal ?? new AbortController().signal;
  const budget = options.budgetMilliseconds ?? CONNECT_RETRY_BUDGET_MILLISECONDS;
  const started = clock.now();
  let delay = FIRST_DELAY_MILLISECONDS;
  for (;;) {
    const result = await attempt();
    const cause = retryCause(result);
    const elapsed = clock.now() - started;
    if (cause === undefined || elapsed >= budget || signal.aborted) return result;
    options.onRetry?.(cause, elapsed);
    await clock.wait(Math.min(delay, budget - elapsed), signal);
    if (signal.aborted) return result;
    delay = Math.min(delay * 2, MAX_DELAY_MILLISECONDS);
  }
}
