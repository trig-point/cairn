import { createHash } from "node:crypto";
import {
  MAX_LOCAL_JUDGE_REPLY_BYTES, parseLocalReviewJudgeReply, REVIEW_HISTORY_ATTEMPT_MS,
  type LocalReviewJudgeReply, type LocalReviewJudgeRequest,
} from "@cairn/contract/fleet";
import type { SubscriptionJudgeResult } from "@cairn/review-store/judge-round";
import type { LocalReviewJudgeTier } from "@cairn/contract/fleet";
import type { ReviewJudgeRoundResult } from "@cairn/contract/judge-history";
import {
  JudgeBudgetExhaustedError, JudgeRoundBudget, JudgeRoundTooLargeError, ReviewCapacityUnavailable, skipJudgeShares, subscriptionJudgeShares, type JudgeClock,
} from "@cairn/critic-harness/judge-execution";
import type { OwnedSocket } from "./uplink/socket.ts";

export const localJudgeBudgetMs = 2 * REVIEW_HISTORY_ATTEMPT_MS;
/** The ceiling for one subscription round; its start may use time up to it, and the end is pulled in when the start is over. */
export const subscriptionJudgeResponseMs = 540_000;
/** The ceiling for one paid round, which scores each finding with one model call: room for 43 findings at the per-finding reserve. */
export const paidJudgeResponseMs = 900_000;
/** The earliest reply deadline of a subscription or paid round, until the finding count sets the end. */
const judgeReplyFloorMs = 120_000;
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
type RefusalReason = Extract<UnavailableReason, "not-enrolled" | "credential-unavailable">;

/** A judge request the connector refuses before claiming anything, with the reason the CLI names. */
export class LocalJudgeRefusal extends Error {
  override readonly name = "LocalJudgeRefusal";
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}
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
  paid: boolean;
  markWrite: () => void;
}>;
type Active = { link: JudgeLink; budget: JudgeRoundBudget; cancel: (reason: StopReason, remainingMs?: number) => void; settled: Promise<void> };
type RoundOutcome = ReviewJudgeRoundResult | (SubscriptionJudgeResult & { tier?: LocalReviewJudgeTier; replayed?: true });
type Run = (request: LocalReviewJudgeRequest, link: JudgeLink, signal: AbortSignal, window: JudgeHistoryWindow) => Promise<RoundOutcome | undefined>;

function unavailable(invocationId: string, reason: UnavailableReason): LocalReviewJudgeReply {
  return { kind: "judge-unavailable", invocationId, reason };
}

function boundedReply(invocationId: string, reply: RoundOutcome): LocalReviewJudgeReply {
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
  private readonly diagnostic: (line: string) => void;
  private active: Active | undefined;
  private stopped = false;

  constructor(
    readyLink: () => JudgeLink | undefined, historyBusy: () => boolean, run: Run, timer: JudgeClock = systemTimer,
    diagnostic: (line: string) => void = line => { process.stderr.write(`${line}\n`); },
  ) {
    this.diagnostic = diagnostic;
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
    const refuse = (reason: UnavailableReason) => Promise.resolve(this.report(unavailable(invocationId, reason)));
    if (this.stopped) return refuse("stopped");
    if (waiter.aborted) return Promise.resolve(undefined);
    // The owner mints a fresh handoff per launch, so a paid retry matches on being paid, not on its reference.
    const payload = [args.roundKey.trim(), args.repoRoot.trim(), args.skip ?? false, request.credentialRef !== undefined, request.subscription ?? null];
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
    let detail: string | undefined;
    const finish = (reply: LocalReviewJudgeReply) => {
      if (entry.reply !== undefined) return;
      entry.reply = this.report(reply, detail);
      for (const notify of entry.waiters) notify(reply);
    };
    const tagged = request.subscription === 1;
    const paid = request.credentialRef !== undefined && request.arguments.skip !== true;
    const budget = tagged || paid
      ? new JudgeRoundBudget(this.timer, paid ? paidJudgeResponseMs : subscriptionJudgeResponseMs, subscriptionJudgeShares, judgeReplyFloorMs)
      : new JudgeRoundBudget(this.timer, localJudgeBudgetMs, skipJudgeShares);
    const cancel = (reason: StopReason, remainingMs?: number) => {
      if (remainingMs !== undefined) budget.shorten(remainingMs);
      finish(unavailable(invocationId, entry.wrote ? "in-doubt" : reason));
      controller.abort(reason);
    };
    const window: JudgeHistoryWindow = { budget, tagged, paid, markWrite: () => { entry.wrote = true; } };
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
    }).catch((error: unknown) => {
      detail = error instanceof Error ? error.message : String(error);
      return unavailable(invocationId, entry.wrote ? "in-doubt"
        : error instanceof LocalJudgeRefusal ? error.reason
          : error instanceof ReviewCapacityUnavailable ? "busy"
          : error instanceof JudgeRoundTooLargeError ? "round-too-large"
            : error instanceof JudgeBudgetExhaustedError ? "deadline" : "runner-failed");
    }).then((reply) => {
      timeout();
      this.active = undefined;
      if (entry.reply === undefined && reply !== undefined) finish(reply);
      const saved = entry.reply;
      // Only a settled paid run is kept: a terminal receipt or a replay of one. Anything in doubt is read again on retry.
      const replayable = saved?.kind === "judge" && (paid ? saved.receipt !== undefined || saved.replayed === true
        : saved.result.status === "skipped" || saved.result.status === "completed");
      if (tagged || !replayable || Buffer.byteLength(JSON.stringify(saved)) > cachedReplyBytes) this.entries.delete(invocationId);
    });
    this.active = { link, budget, cancel, settled };
    return waitForReply(entry, waiter);
  }

  /** Writes one log line for every judge refusal or failed round, so none ends silently. */
  private report(reply: LocalReviewJudgeReply, detail?: string): LocalReviewJudgeReply {
    if (reply.kind === "judge-unavailable") {
      this.diagnostic(`Review judge ${reply.invocationId}: refused (${reply.reason})${detail === undefined ? "" : `: ${detail}`}`);
    }
    else if (reply.result.ok === false && reply.result.status !== "skipped") {
      this.diagnostic(`Review judge ${reply.invocationId}: ${reply.result.status} (${"code" in reply.result ? reply.result.code : "no code"})`);
    }
    return reply;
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
