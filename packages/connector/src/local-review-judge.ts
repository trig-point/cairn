import { createHash } from "node:crypto";
import {
  MAX_LOCAL_JUDGE_REPLY_BYTES, parseLocalReviewJudgeReply, REVIEW_HISTORY_ATTEMPT_MS,
  type LocalReviewJudgeReply, type LocalReviewJudgeRequest,
} from "@cairn/contract/fleet";
import type { SubscriptionJudgeResult } from "@cairn/review-store/judge-round";
import type { ReviewJudgeRoundResult } from "@cairn/contract/judge-history";
import {
  JudgeBudgetExhaustedError, JudgeRoundBudget, JudgeRoundTooLargeError, skipJudgeShares, subscriptionJudgeShares, type JudgeClock,
} from "@cairn/critic-harness/judge-execution";
import type { OwnedSocket } from "./uplink/socket.ts";

export const localJudgeBudgetMs = 2 * REVIEW_HISTORY_ATTEMPT_MS;
/** The ceiling for one subscription round; `plan` pulls the end in to what the finding count needs. */
export const subscriptionJudgeResponseMs = 540_000;
const subscriptionJudgeFloorMs = 120_000;
const replayCapacity = 1024;
const cachedReplyBytes = 64 * 1024;
const systemTimer: JudgeClock = {
  now: () => performance.now(),
  setTimeout(callback, delayMilliseconds) {
    const timer = setTimeout(callback, delayMilliseconds);
    timer.unref();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

type UnavailableReason = Extract<LocalReviewJudgeReply, { kind: "judge-unavailable" }>["reason"];
type StopReason = Extract<UnavailableReason, "deadline" | "control-unavailable" | "stopped">;
type Entry = {
  readonly fingerprint: string;
  readonly waiters: Set<(reply: LocalReviewJudgeReply) => void>;
  reply?: LocalReviewJudgeReply;
  wrote?: true;
};
type JudgeLink = OwnedSocket | null;
export type JudgeHistoryWindow = Readonly<{
  budget: JudgeRoundBudget;
  tagged: boolean;
  markWrite: () => void;
}>;
type Active = { link: JudgeLink; budget: JudgeRoundBudget; cancel: (reason: StopReason, remainingMs?: number) => void; settled: Promise<void> };
type Run = (request: LocalReviewJudgeRequest, link: JudgeLink, signal: AbortSignal, window: JudgeHistoryWindow) => Promise<ReviewJudgeRoundResult | SubscriptionJudgeResult | undefined>;

function unavailable(invocationId: string, reason: UnavailableReason): LocalReviewJudgeReply {
  return { kind: "judge-unavailable", invocationId, reason };
}

function boundedReply(invocationId: string, reply: ReviewJudgeRoundResult | SubscriptionJudgeResult): LocalReviewJudgeReply {
  const text = JSON.stringify({ kind: "judge", invocationId, ...("result" in reply ? reply : { result: reply }) });
  if (Buffer.byteLength(text) > MAX_LOCAL_JUDGE_REPLY_BYTES) return unavailable(invocationId, "reply-too-large");
  return parseLocalReviewJudgeReply(text) ?? unavailable(invocationId, "runner-failed");
}

function waitForReply(entry: Entry, signal: AbortSignal): Promise<LocalReviewJudgeReply | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  if (entry.reply !== undefined) return Promise.resolve(entry.reply);
  return new Promise((resolve) => {
    const finish = (reply?: LocalReviewJudgeReply) => {
      entry.waiters.delete(finish);
      signal.removeEventListener("abort", disconnect);
      resolve(reply);
    };
    const disconnect = () => finish();
    entry.waiters.add(finish);
    signal.addEventListener("abort", disconnect, { once: true });
  });
}

export class LocalReviewJudge {
  private readonly entries = new Map<string, Entry>();
  private readonly readyLink: () => JudgeLink | undefined;
  private readonly historyBusy: () => boolean;
  private readonly run: Run;
  private readonly timer: JudgeClock;
  private active: Active | undefined;
  private stopped = false;

  constructor(
    readyLink: () => JudgeLink | undefined, historyBusy: () => boolean, run: Run, timer: JudgeClock = systemTimer,
  ) {
    this.readyLink = readyLink;
    this.historyBusy = historyBusy;
    this.run = run;
    this.timer = timer;
  }

  get busy(): boolean { return this.active !== undefined; }

  /** How long the active round needs after a stop; zero when idle. */
  get stopDrainMs(): number { return this.active?.budget.stopDrainMs ?? 0; }

  request(request: LocalReviewJudgeRequest, waiter: AbortSignal): Promise<LocalReviewJudgeReply | undefined> {
    const { invocationId, arguments: args } = request;
    const refuse = (reason: UnavailableReason) => Promise.resolve(unavailable(invocationId, reason));
    if (this.stopped) return refuse("stopped");
    if (waiter.aborted) return Promise.resolve(undefined);
    const payload = [args.roundKey.trim(), args.repoRoot.trim(), args.skip ?? false, request.credentialRef ?? null, request.subscription ?? null];
    const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const existing = this.entries.get(invocationId);
    if (existing !== undefined) {
      return existing.fingerprint === fingerprint ? waitForReply(existing, waiter) : refuse("conflict");
    }
    if (this.busy || this.historyBusy()) return refuse("busy");
    const link = this.readyLink();
    if (link === undefined) return refuse("control-unavailable");
    // Completed outcomes can still be recovered from the writer after eviction.
    const oldest = this.entries.size >= replayCapacity ? this.entries.keys().next().value : undefined;
    if (oldest !== undefined) this.entries.delete(oldest);
    return this.start(request, waiter, link, fingerprint);
  }

  private start(request: LocalReviewJudgeRequest, waiter: AbortSignal, link: JudgeLink, fingerprint: string) {
    const { invocationId } = request;
    const entry: Entry = { fingerprint, waiters: new Set() };
    const controller = new AbortController();
    const finish = (reply: LocalReviewJudgeReply) => {
      if (entry.reply !== undefined) return;
      entry.reply = reply;
      for (const notify of entry.waiters) notify(reply);
    };
    const tagged = request.subscription === 1;
    const budget = tagged ? new JudgeRoundBudget(this.timer, subscriptionJudgeResponseMs, subscriptionJudgeShares, subscriptionJudgeFloorMs)
      : new JudgeRoundBudget(this.timer, localJudgeBudgetMs, skipJudgeShares);
    const cancel = (reason: StopReason, remainingMs?: number) => {
      if (remainingMs !== undefined) budget.shorten(remainingMs);
      finish(unavailable(invocationId, entry.wrote ? "in-doubt" : reason));
      controller.abort(reason);
    };
    const window: JudgeHistoryWindow = { budget, tagged, markWrite: () => { entry.wrote = true; } };
    const timeout = budget.schedule(budget.replyUntil, () => cancel("deadline"));
    this.entries.set(invocationId, entry);
    const settled = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      if (this.readyLink() !== link) return unavailable(invocationId, "control-unavailable");
      const result = await this.run(request, link, controller.signal, window);
      if (controller.signal.aborted) return;
      if (result === undefined) return unavailable(invocationId, "in-doubt");
      if (this.timer.now() >= budget.replyUntil) return unavailable(invocationId, entry.wrote ? "in-doubt" : "deadline");
      const reply = boundedReply(invocationId, result);
      return entry.wrote && reply.kind === "judge-unavailable" ? unavailable(invocationId, "in-doubt") : reply;
    }).catch((error: unknown) => unavailable(invocationId, entry.wrote ? "in-doubt"
      : error instanceof JudgeRoundTooLargeError ? "round-too-large"
        : error instanceof JudgeBudgetExhaustedError ? "deadline" : "runner-failed")).then((reply) => {
      timeout();
      this.active = undefined;
      if (entry.reply === undefined && reply !== undefined) finish(reply);
      const saved = entry.reply;
      if (tagged || saved?.kind !== "judge" || (saved.result.status !== "skipped" && saved.result.status !== "completed") ||
          Buffer.byteLength(JSON.stringify(saved)) > cachedReplyBytes) this.entries.delete(invocationId);
    });
    this.active = { link, budget, cancel, settled };
    return waitForReply(entry, waiter);
  }

  linkGone(link: JudgeLink): void {
    if (this.active?.link === link) this.active.cancel("control-unavailable");
  }

  stop(remainingMs?: number): Promise<void> | undefined {
    this.stopped = true;
    this.active?.cancel("stopped", remainingMs);
    return this.active?.settled;
  }
}
