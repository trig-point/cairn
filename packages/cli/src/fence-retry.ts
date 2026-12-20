import { localResumeReady } from "@cairn/connector";
import type { AdmissionClock } from "./admission-probe.ts";

const FENCE_POLL_MILLISECONDS = 100;
const MAX_FENCE_RETRIES = 2;
export const FENCE_CEILING_MILLISECONDS = 15_000;
export const FENCE_NOT_READY = "Connector fence did not settle";

/** True once the local connector reports a settled fence before the deadline. */
export async function waitForConnectorFence(socketPath: string, key: Buffer, clock: AdmissionClock, deadline: number, signal: AbortSignal): Promise<boolean> {
  const timeout = new AbortController();
  const cancelTimeout = clock.schedule(() => timeout.abort(), Math.max(0, deadline - clock.now()));
  const waiting = AbortSignal.any([signal, timeout.signal]);
  try {
    while (!waiting.aborted && clock.now() < deadline) {
      if (await localResumeReady(socketPath, key, waiting) && !waiting.aborted && clock.now() < deadline) return true;
      const remaining = deadline - clock.now();
      if (remaining > 0) await clock.wait(Math.min(FENCE_POLL_MILLISECONDS, remaining), waiting);
    }
    return false;
  } finally { cancelTimeout(); }
}

/**
 * Runs an attempt the connector may refuse with stale-fence, and repeats it after the fence settles,
 * at most twice and within the budget. Throws FENCE_NOT_READY when the fence never settles.
 */
export async function retryAfterFenceRefusal<Result>(
  socketPath: string, key: Buffer, clock: AdmissionClock, signal: AbortSignal, budgetMilliseconds: number,
  attempt: (signal: AbortSignal) => Promise<Result>, fenceRefused: (result: Result) => boolean,
): Promise<Result> {
  const lastStart = clock.now() + FENCE_CEILING_MILLISECONDS;
  const timeout = new AbortController();
  const cancelTimeout = clock.schedule(() => timeout.abort(), budgetMilliseconds);
  const attempting = AbortSignal.any([signal, timeout.signal]);
  try {
    for (let retries = 0; ; retries++) {
      const result = await attempt(attempting);
      if (!fenceRefused(result) || retries >= MAX_FENCE_RETRIES) return result;
      if (!await waitForConnectorFence(socketPath, key, clock, lastStart, attempting)) throw new Error(FENCE_NOT_READY);
    }
  } finally { cancelTimeout(); }
}
