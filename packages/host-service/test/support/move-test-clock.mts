import type { RetryClock } from "@cairn/contract/connect-retry";
import { PROGRAM_RUN_SEEN_EVERY_MILLISECONDS } from "@cairn/contract/program-run";

export const moveTestClock: RetryClock = { now: () => Date.now(), wait: (milliseconds, signal) => {
  if (milliseconds !== PROGRAM_RUN_SEEN_EVERY_MILLISECONDS || signal.aborted) return Promise.resolve();
  return new Promise(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }); });
} };
