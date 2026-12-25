import type { SeatLaunchRecord, SeatProcessGate } from "@cairn/critic-harness";

/** A program's own failure reaches its caller without counting as a refused admission. */
export function settleWindowsGate(gate: SeatProcessGate, failure: string): SeatProcessGate {
  return async <TResult>(
    start: (record: SeatLaunchRecord) => TResult, role?: "preparation" | "seat",
  ): Promise<Awaited<TResult>> => {
    const result = await gate(async record => {
      try { return { ok: true as const, value: await start(record) }; }
      catch (error) { return { ok: false as const, error }; }
    }, role);
    if (result.ok) return result.value;
    throw result.error instanceof Error ? result.error : new Error(failure, { cause: result.error });
  };
}
