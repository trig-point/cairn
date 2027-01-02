import { USAGE_REQUEST_DEADLINE_MS, type ProviderAccountsResult } from "@cairn/contract";
import {
  GEMINI_STALE_MS, GOOGLE_LIMITS_OLD_MS, type GeminiAccountReading, type GeminiAccountUsage, type GeminiKeyUsage, type GeminiLists,
  type GeminiPausedModel, type GeminiReadingWindow, type GeminiUsage, type GeminiUsageWindow,
} from "@cairn/contract/fleet";
import type { ReviewCapacityClock } from "./review-capacity.ts";

/** The only requests this sends. Nothing of the usage.get caller goes into them. */
const REQUEST = { balancer: "gemini", op: "usage" } as const;
const LIMITS_REQUEST = { balancer: "gemini", op: "usage", limits: true } as const;
type GeminiUsageRequest = typeof REQUEST | typeof LIMITS_REQUEST;
const READ_AGAIN_MS = 60_000;
const MEASUREMENT_SKEW_MS = 30_000;
const NOT_READ_MS = 15 * 60_000;
const READING_WINDOW: GeminiUsageWindow = { status: "unavailable", reason: "reading" };

type Failure = Extract<GeminiUsage, { status: "unavailable" }>["reason"];
type Half<Row> = { last?: Readonly<{ rows: Row[]; at: number; readAt: string }> | undefined; failure?: Failure | undefined };

const askable = ({ state }: GeminiAccountReading): boolean => state === "active" || state === "paused";

function usageWindow(window: GeminiReadingWindow, now: number): GeminiUsageWindow {
  if (window.status === "unavailable") return window;
  const { percentUsed, resetAt, measuredAt, after } = window;
  const stale = now - Date.parse(measuredAt) >= GOOGLE_LIMITS_OLD_MS || (resetAt !== null && Date.parse(resetAt) <= now);
  if (stale && after !== null) return { status: "unavailable", reason: after };
  return { status: "available", percentUsed, resetAt, measuredAt, stale };
}

function accountWindow(
  window: GeminiReadingWindow | undefined, readingLimits: boolean, canAsk: boolean, now: number,
): GeminiUsageWindow | undefined {
  const shown = window === undefined ? undefined : usageWindow(window, now);
  if (!readingLimits || !canAsk) return shown;
  if (shown === undefined || (shown.status === "unavailable" && shown.reason === "failed")) return READING_WINDOW;
  return shown;
}

function accountRow({ limits, ...row }: GeminiAccountReading, withLimits: boolean, readingLimits: boolean, now: number): GeminiAccountUsage {
  delete row.resetAccountId;
  if (!withLimits) return row;
  const canAsk = askable(row);
  const fiveHour = accountWindow(limits?.fiveHour, readingLimits, canAsk, now);
  const weekly = accountWindow(limits?.weekly, readingLimits, canAsk, now);
  if (fiveHour === undefined && weekly === undefined) return row;
  return { ...row, ...(fiveHour === undefined ? {} : { fiveHour }), ...(weekly === undefined ? {} : { weekly }) };
}

type Options = Readonly<{
  /** Whether the host has a Gemini gateway, and what that machine advertises now. */
  gateway: () => Readonly<{ capabilities: readonly string[] }> | undefined;
  /** Sends the request on; settles with its result, or rejects. */
  dispatch: (request: GeminiUsageRequest) => Promise<ProviderAccountsResult>;
  clock?: ReviewCapacityClock;
  onDiagnostic?: (message: string) => void;
}>;

/** Answers from the cache at once; count reads and limit reads each have their own one-minute clock. */
export function createGeminiUsage({ gateway, dispatch, onDiagnostic = () => undefined,
  clock = () => ({ wallMs: Date.now(), monotonicMs: performance.now() }),
}: Options) {
  const accounts: Half<GeminiAccountReading> = {};
  const keys: Half<GeminiKeyUsage> = {};
  let pausedModels: readonly GeminiPausedModel[] | undefined;
  let notInstalled = false;
  let startedAt: number | undefined;
  let limitsStartedAt: number | undefined;
  let limitsAskedAt: number | undefined;
  let reading = false;
  let inFlight: Promise<void> | undefined;
  let readingLimits = false;
  let limitsQueued = false;

  function take<Row>(half: Half<Row>, list: Readonly<{ status: "read"; rows: Row[] }> | Readonly<{ status: "not-read"; reason: Failure }>): void {
    if (list.status === "not-read") {
      half.failure = list.reason;
      return;
    }
    const { wallMs, monotonicMs } = clock();
    half.last = { rows: list.rows, at: monotonicMs, readAt: new Date(wallMs).toISOString() };
    half.failure = undefined;
  }

  function keep(lists: GeminiLists): void {
    take(accounts, lists.accounts);
    take(keys, lists.keys);
    if (lists.accounts.status === "read") pausedModels = lists.pausedModels;
  }

  async function read(askLimits: boolean): Promise<void> {
    try {
      const result = await dispatch(askLimits ? LIMITS_REQUEST : REQUEST);
      notInstalled = result.status === "unavailable" && (result.reason === "not-configured" || result.reason === "not-in-gateway");
      if (notInstalled) {
        for (const half of [accounts, keys]) Object.assign(half, { last: undefined, failure: undefined });
        pausedModels = undefined;
      } else if (result.status === "usage") {
        keep(result);
      } else {
        accounts.failure = keys.failure = "read-failed";
      }
    } catch (error) {
      onDiagnostic(`gemini usage: read failed (${error instanceof Error ? error.name : "unknown"})`);
      accounts.failure = keys.failure = "read-failed";
    }
  }

  function startRead(askLimits: boolean): void {
    const monotonic = clock().monotonicMs;
    startedAt = monotonic;
    if (askLimits) limitsStartedAt = monotonic;
    reading = true;
    readingLimits = askLimits;
    inFlight = read(askLimits).finally(() => {
      inFlight = undefined;
      reading = false;
      readingLimits = false;
      if (!limitsQueued) return;
      limitsQueued = false;
      const found = gateway();
      // Start the queued limits read only while a caller is still asking.
      const stillAsking = limitsAskedAt !== undefined && clock().monotonicMs - limitsAskedAt < USAGE_REQUEST_DEADLINE_MS;
      if (stillAsking && !notInstalled && found !== undefined && found.capabilities.includes("balancer.accounts")) startRead(true);
    });
  }

  /** `now` is what stands in the way of a newer reading; `hideFailure` keeps limits-reading visible over an earlier error. */
  function view<Row>({ last, failure }: Half<Row>, now: Failure | undefined, hideFailure: boolean) {
    // Asking starts a read, so "reading" must not hide why the last one failed unless limits are being read.
    const why = hideFailure ? "reading" as const : now === "reading" ? failure ?? now : now ?? failure;
    const age = last === undefined ? Infinity : clock().monotonicMs - last.at;
    if (last === undefined || age >= NOT_READ_MS) return { status: "not-read" as const, reason: why ?? "read-failed" as const };
    const stale = age >= GEMINI_STALE_MS || failure !== undefined || (now !== undefined && now !== "reading");
    return { status: "read" as const, rows: last.rows, readAt: last.readAt, stale };
  }

  function answer(now: Failure | undefined, limits: boolean, limitsInFlight: boolean): GeminiUsage {
    const [readHalf, second] = [view(accounts, now, limitsInFlight), view(keys, now, false)];
    const wall = clock().wallMs;
    const first = readHalf.status === "not-read"
      ? readHalf
      : { ...readHalf, rows: readHalf.rows.map(row => accountRow(row, limits, limitsInFlight, wall)) };
    const paused = first.status === "read"
      ? (pausedModels ?? []).filter(({ until }) => until === null || Date.parse(until) > wall) : [];
    const pending = limitsInFlight ? { limitsReading: true as const } : {};
    return first.status === "not-read" && second.status === "not-read"
      ? { status: "unavailable", reason: first.reason, ...pending }
      : { status: "available", accounts: first, keys: second, ...(paused.length > 0 ? { pausedModels: paused } : {}), ...pending };
  }

  const readUsage = ({ limits } = { limits: false }): GeminiUsage => {
    const found = gateway();
    if (found === undefined) return { status: "not-installed" };
    // A machine that is away advertises nothing.
    if (!found.capabilities.includes("balancer.accounts")) return answer(found.capabilities.length === 0 ? "unreachable" : "unsupported", limits, false);
    const monotonic = clock().monotonicMs;
    if (limits) {
      limitsAskedAt = monotonic;
      const limitsDue = limitsStartedAt === undefined || monotonic - limitsStartedAt >= READ_AGAIN_MS;
      if (!readingLimits && !limitsQueued && limitsDue) {
        if (reading) limitsQueued = true;
        else startRead(true);
      }
    } else if (!reading && (startedAt === undefined || monotonic - startedAt >= READ_AGAIN_MS)) {
      startRead(false);
    }
    if (notInstalled) return { status: "not-installed" };
    const limitsInFlight = limits && (readingLimits || limitsQueued);
    return answer(reading ? "reading" : undefined, limits, limitsInFlight);
  };
  return Object.assign(readUsage, {
    cachedResetAccounts(): readonly GeminiAccountReading[] {
      const cached = view(accounts, undefined, false);
      const now = clock().wallMs;
      return cached.status === "read" && !cached.stale ? cached.rows.filter(({ limits }) => {
        const weekly = limits?.weekly;
        if (weekly?.status !== "read") return false;
        const age = now - Date.parse(weekly.measuredAt);
        return age >= -MEASUREMENT_SKEW_MS && age < GOOGLE_LIMITS_OLD_MS
          && (weekly.resetAt === null || Date.parse(weekly.resetAt) > now);
      }) : [];
    },
    async readAccountPresence(): Promise<GeminiUsage> {
      const current = readUsage();
      if (inFlight === undefined) return current;
      await inFlight;
      return readUsage();
    },
  });
}
