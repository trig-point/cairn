// Modelled on the connector's shutdown budget (packages/connector/src/shutdown.ts): a bounded drain
// inside a hard deadline that ends the process even when a close step never settles.

/** How long shutdown waits for in-flight asks, spawns and reports before closing everything else. */
export const SIDECAR_DRAIN_MS = 5_000;
// Matches the connector's ceiling and stays below launchd's 20 s ExitTimeOut.
export const SIDECAR_SHUTDOWN_HARD_MS = 10_000;
/** How long a browser socket gets to answer the 1012 close before it is cut; drain, this timeout and the 2 seconds for going machine checks fit the hard deadline. */
export const SIDECAR_CLOSE_HANDSHAKE_MS = 2_000;

/** Schedules a callback and returns its cancel; tests pass a stepped clock. */
export type ShutdownTimer = (callback: () => void, delayMs: number) => () => void;

const realShutdownTimer: ShutdownTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  handle.unref();
  return () => clearTimeout(handle);
};

export type DrainOutcome = "drained" | "timed-out";

type DrainableRouter<TContext> = Readonly<{ drain(pending: (context: TContext) => boolean): Promise<void> }>;
type DrainableReports<TContext> = Readonly<{ pendingFrom(context: TContext): boolean; whenIdle(): Promise<void> }>;

/**
 * Router frames first, then the report queue: a frame still running during the router drain can
 * queue a report, so the queue is only empty once the router has settled.
 */
export function drainRouterThenReports<TContext>(router: DrainableRouter<TContext>, reports: DrainableReports<TContext>): Promise<void> {
  return router.drain((context) => reports.pendingFrom(context)).then(() => reports.whenIdle());
}

/** Waits for `work` to settle, or for the drain window to pass, whichever comes first. */
export async function drainWithin(
  work: Promise<unknown>,
  timer: ShutdownTimer = realShutdownTimer,
  delayMs = SIDECAR_DRAIN_MS,
): Promise<DrainOutcome> {
  let cancel: (() => void) | undefined;
  const expired = new Promise<DrainOutcome>((resolve) => {
    cancel = timer(() => resolve("timed-out"), delayMs);
  });
  const settled = work.then(() => "drained" as const, () => "drained" as const);
  try {
    return await Promise.race([settled, expired]);
  } finally {
    cancel?.();
  }
}

/**
 * Arms the forced exit; bin.ts arms it on the first signal only. The returned cancel is for tests;
 * a process that closes cleanly exits on its own because the real timer is unreferenced.
 */
export function armShutdownDeadline(
  exit: (code: number) => void,
  report: (line: string) => void,
  timer: ShutdownTimer = realShutdownTimer,
  delayMs = SIDECAR_SHUTDOWN_HARD_MS,
): () => void {
  return timer(() => {
    try { report(`cairn-sidecar: shutdown deadline passed after ${String(delayMs)} ms; exiting\n`); } catch { /* exit still owns the deadline */ }
    exit(1);
  }, delayMs);
}
