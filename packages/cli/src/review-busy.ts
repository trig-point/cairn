import { setTimeout as delay } from "node:timers/promises";
import type { LocalReviewHistoryResult } from "@cairn/connector";
import { admissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";

/** Under the 30 s at which the launcher's round check gives up on the command: STORE_TIMEOUT_MILLISECONDS in agent-config's codex/hooks/review-round-gate.mts. */
const BUSY_BUDGET_MILLISECONDS = 20_000;
const FIRST_PAUSES = [500, 1_000];
const LONGEST_PAUSE = 2_000;
/** A busy store's refusal, quoted as it arrives in the reply. packages/review-store/src/history-path.ts owns the wording. */
const BUSY_STORE = '"Review history lock is busy"';

export type BusyClock = Readonly<{ now: () => number; wait: (milliseconds: number, signal?: AbortSignal) => Promise<unknown> }>;
export const busyClock: BusyClock = { now: () => performance.now(), wait: (milliseconds, signal) => delay(milliseconds, undefined, { signal }) };

function isBusy(reply: LocalReviewHistoryResult | { readonly kind: "config-error" }): boolean {
  if (reply.kind === "local-unavailable") return reply.reason === "busy";
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || !reply.result.result.isError) return false;
  return reply.result.result.content.some(part => typeof part.text === "string" && part.text.includes(BUSY_STORE));
}

/** Asks again while the answer is busy. A busy request was not accepted, so asking again cannot write twice. */
export async function askUntilFree<Reply extends Parameters<typeof isBusy>[0]>(ask: () => Promise<Reply>, clock: BusyClock, signal?: AbortSignal): Promise<Reply> {
  const deadline = clock.now() + BUSY_BUDGET_MILLISECONDS;
  for (let retry = 0; ; retry++) {
    signal?.throwIfAborted();
    const reply = await ask();
    const left = deadline - clock.now();
    if (!isBusy(reply) || left <= 0) return reply;
    await clock.wait(Math.min(FIRST_PAUSES[retry] ?? LONGEST_PAUSE, left), signal);
  }
}

const RETRIED_WHEN_BUSY: ReadonlySet<string> = new Set(["review_query", "review_record", "approach_record", "review_run_record", "review_no_panel_record", "review_findings_record", "review_repair_start", "review_repair_record", "review_run_read", "review_set_up_record", "review_scorecard", "review_report"]);

/** The command's wait for one history request. All tries sit under one progress line, so its seconds cover them. */
export function waitForHistory<Reply extends Parameters<typeof isBusy>[0]>(name: string, ask: () => Promise<Reply>,
  progress: ProgressContext["progress"],
  clock: BusyClock & Parameters<typeof installWait>[2] = { ...admissionClock, ...busyClock }, signal?: AbortSignal) {
  return installWait({ progress, elapsed: true }, "Waiting for review history", clock, async () => {
    if (!RETRIED_WHEN_BUSY.has(name)) return ask();
    const reply = await askUntilFree(ask, clock, signal);
    // A busy store answers with a tool error, which the command would otherwise print as a success.
    return isBusy(reply) ? { kind: "local-unavailable", reason: "busy" } as const : reply;
  });
}
