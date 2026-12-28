import type { ProviderAccountsResult } from "@cairn/contract";
import {
  GEMINI_STALE_MS, GOOGLE_LIMITS_OLD_MS, type GeminiAccountReading, type GeminiAccountUsage, type GeminiKeyUsage, type GeminiLists,
  type GeminiReadingWindow, type GeminiUsage, type GeminiUsageWindow,
} from "@cairn/contract/fleet";
import type { ReviewCapacityClock } from "./review-capacity.ts";

/** The only request this sends. Nothing of the usage.get caller goes into it. */
const REQUEST = { balancer: "gemini", op: "usage" } as const;
const READ_AGAIN_MS = 60_000;
const NOT_READ_MS = 15 * 60_000;

type Failure = Extract<GeminiUsage, { status: "unavailable" }>["reason"];
type Half<Row> = { last?: Readonly<{ rows: Row[]; at: number; readAt: string }> | undefined; failure?: Failure | undefined };
function usageWindow(window: GeminiReadingWindow, now: number): GeminiUsageWindow {
  if (window.status === "unavailable") return window;
  const { percentUsed, resetAt, measuredAt, after } = window;
  const stale = now - Date.parse(measuredAt) >= GOOGLE_LIMITS_OLD_MS || (resetAt !== null && Date.parse(resetAt) <= now);
  if (stale && after === "refused") return { status: "unavailable", reason: "refused" };
  return { status: "available", percentUsed, resetAt, measuredAt, stale };
}

function accountRow({ limits, ...row }: GeminiAccountReading, withLimits: boolean, now: number): GeminiAccountUsage {
  if (!withLimits || limits === undefined) return row;
  return { ...row, fiveHour: usageWindow(limits.fiveHour, now), weekly: usageWindow(limits.weekly, now) };
}

type Options = Readonly<{
  /** Whether the host has a Gemini gateway, and what that machine advertises now. */
  gateway: () => Readonly<{ capabilities: readonly string[] }> | undefined;
  /** Sends the request on; settles with its result, or rejects. */
  dispatch: (request: typeof REQUEST) => Promise<ProviderAccountsResult>;
  clock?: ReviewCapacityClock;
  onDiagnostic?: (message: string) => void;
}>;

/** Answers from the cache at once; asking starts a read, at most once a minute. */
export function createGeminiUsage({ gateway, dispatch, onDiagnostic = () => undefined,
  clock = () => ({ wallMs: Date.now(), monotonicMs: performance.now() }),
}: Options): (asked?: Readonly<{ limits: boolean }>) => GeminiUsage {
  const accounts: Half<GeminiAccountReading> = {};
  const keys: Half<GeminiKeyUsage> = {};
  let notInstalled = false;
  let startedAt: number | undefined;
  let reading = false;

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
  }

  async function read(): Promise<void> {
    try {
      const result = await dispatch(REQUEST);
      notInstalled = result.status === "unavailable" && (result.reason === "not-configured" || result.reason === "not-in-gateway");
      if (notInstalled) {
        for (const half of [accounts, keys]) Object.assign(half, { last: undefined, failure: undefined });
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

  /** `now` is what stands in the way of a newer reading. */
  function view<Row>({ last, failure }: Half<Row>, now: Failure | undefined) {
    // Asking starts a read, so "reading" must not hide why the last one failed.
    const why = now === "reading" ? failure ?? now : now ?? failure;
    const age = last === undefined ? Infinity : clock().monotonicMs - last.at;
    if (last === undefined || age >= NOT_READ_MS) return { status: "not-read" as const, reason: why ?? "read-failed" as const };
    const stale = age >= GEMINI_STALE_MS || failure !== undefined || (now !== undefined && now !== "reading");
    return { status: "read" as const, rows: last.rows, readAt: last.readAt, stale };
  }

  function answer(now: Failure | undefined, limits: boolean): GeminiUsage {
    const [read, second] = [view(accounts, now), view(keys, now)];
    const first = read.status === "not-read" ? read : { ...read, rows: read.rows.map(row => accountRow(row, limits, clock().wallMs)) };
    return first.status === "not-read" && second.status === "not-read"
      ? { status: "unavailable", reason: first.reason }
      : { status: "available", accounts: first, keys: second };
  }

  return ({ limits } = { limits: false }) => {
    const found = gateway();
    if (found === undefined) return { status: "not-installed" };
    // A machine that is away advertises nothing.
    if (!found.capabilities.includes("balancer.accounts")) return answer(found.capabilities.length === 0 ? "unreachable" : "unsupported", limits);
    if (!reading && (startedAt === undefined || clock().monotonicMs - startedAt >= READ_AGAIN_MS)) {
      startedAt = clock().monotonicMs;
      reading = true;
      void read().finally(() => { reading = false; });
    }
    return notInstalled ? { status: "not-installed" } : answer(reading ? "reading" : undefined, limits);
  };
}
