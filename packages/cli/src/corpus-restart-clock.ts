/** Every Cairn deadline reads this clock so tests step it instead of waiting. */
export type RestartClock = Readonly<{ now(): number; after(milliseconds: number, signal?: AbortSignal): Promise<void> }>;
/**
 * Resolves to the work's value, or to "late" once the clock passes the bound. The work is started here and never when the bound
 * is already spent, so no hook or read can begin with nothing left to bound it.
 */
export async function within<Value>(clock: RestartClock, milliseconds: number, start: () => Value | Promise<Value>): Promise<Value | "late"> {
  if (milliseconds <= 0) return "late";
  const timer = new AbortController();
  try { return await Promise.race([Promise.resolve().then(start), clock.after(milliseconds, timer.signal).then(() => "late" as const)]); }
  finally { timer.abort(); }
}
