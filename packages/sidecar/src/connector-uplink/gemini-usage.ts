import type { ProviderAccountsResult } from "@cairn/contract";
import type { GeminiLists, GeminiUsage } from "@cairn/contract/fleet";
import type { ReviewCapacityClock } from "./review-capacity.ts";

const READ_AGAIN_MS = 60_000;
/** The only request this sends. Nothing of the usage.get caller goes into it. */
const REQUEST = { balancer: "gemini", op: "usage" } as const;
/** Inside usage.get's 5 s, with the rest left for the way there and back. */
const WAIT_MS = 2_500;
const STALE_MS = 180_000;
const NOT_READ_MS = 15 * 60_000;

type Failure = Extract<GeminiUsage, { status: "unavailable" }>["reason"];
type Options = Readonly<{
  /** Whether the host has a Gemini gateway, and what that machine advertises now. */
  gateway: () => Readonly<{ capabilities: readonly string[] }> | undefined;
  /** Sends the request on; settles with its result, or rejects. */
  dispatch: (request: typeof REQUEST) => Promise<ProviderAccountsResult>;
  clock?: ReviewCapacityClock;
  onDiagnostic?: (message: string) => void;
  /** Calls `expired` after the wait; returns how to cancel it. */
  after?: (milliseconds: number, expired: () => void) => () => void;
}>;

/** Read only when somebody asks for usage, and at most once a minute. */
export function createGeminiUsage({ gateway, dispatch, onDiagnostic = () => undefined,
  clock = () => ({ wallMs: Date.now(), monotonicMs: performance.now() }),
  after = (milliseconds, expired) => {
    const timer = setTimeout(expired, milliseconds);
    return () => clearTimeout(timer);
  },
}: Options): () => Promise<GeminiUsage> {
  let last: (GeminiLists & { readAt: string; at: number }) | undefined;
  let failure: Failure | undefined;
  let notInstalled = false;
  let startedAt: number | undefined;
  let reading: Promise<void> | undefined;

  async function read(): Promise<void> {
    try {
      const result = await dispatch(REQUEST);
      notInstalled = result.status === "unavailable" && result.reason === "not-configured";
      if (notInstalled) {
        last = undefined;
        failure = undefined;
      } else if (result.status !== "usage") {
        failure = "read-failed";
      } else if (result.accounts.status === "not-read" && result.keys.status === "not-read") {
        failure = result.accounts.reason;
      } else {
        const { wallMs, monotonicMs } = clock();
        last = { accounts: result.accounts, keys: result.keys, readAt: new Date(wallMs).toISOString(), at: monotonicMs };
        failure = undefined;
      }
    } catch (error) {
      onDiagnostic(`gemini usage: read failed (${error instanceof Error ? error.name : "unknown"})`);
      failure = "read-failed";
    }
  }

  /** `now` is what stands in the way of a newer reading, when something does. */
  function view(now: Failure | undefined): GeminiUsage {
    const why = now ?? failure;
    const age = last === undefined ? Infinity : clock().monotonicMs - last.at;
    if (last === undefined || age >= NOT_READ_MS) return { status: "unavailable", reason: why ?? "read-failed" };
    const { accounts, keys, readAt } = last;
    return { status: "available", readAt, stale: age >= STALE_MS || failure !== undefined || (why !== undefined && why !== "reading"),
      accounts, keys };
  }

  return async () => {
    const found = gateway();
    if (found === undefined) return { status: "not-installed" };
    // A machine that is away advertises nothing at all; it is answered without a wait.
    if (!found.capabilities.includes("balancer.accounts")) return view(found.capabilities.length === 0 ? "unreachable" : "unsupported");
    if (reading === undefined && (startedAt === undefined || clock().monotonicMs - startedAt >= READ_AGAIN_MS)) {
      startedAt = clock().monotonicMs;
      reading = read().finally(() => { reading = undefined; });
    }
    if (reading !== undefined) {
      const waited = Promise.withResolvers<void>();
      const cancel = after(WAIT_MS, waited.resolve);
      await Promise.race([reading, waited.promise]);
      cancel();
    }
    return notInstalled ? { status: "not-installed" } : view(reading === undefined ? undefined : "reading");
  };
}
