import type { SeatLaunchRecord, SeatProcessGate } from "@cairn/critic-harness";

// A program's own failure reaches its caller without counting as a refused admission.
function settled(gate: SeatProcessGate, failure: string): SeatProcessGate {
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

/** The gate for a review's own programs; `windowsPreparation` is set on Windows only. */
export function preparationGateFor(gate: SeatProcessGate, windowsPreparation: SeatProcessGate["windowsPreparation"]): SeatProcessGate {
  if (windowsPreparation === undefined) return gate;
  return Object.assign(settled(gate, "Review preparation failed"), { windowsPreparation });
}

export function seatGateFor(gate: SeatProcessGate): SeatProcessGate {
  return process.platform === "win32" ? settled(gate, "Review seat transport failed") : gate;
}
