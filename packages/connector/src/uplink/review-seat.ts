import WebSocket from "ws";
import { decodeSocketText, isGatewayKeyNodeId, machineSubprotocols, MEMBER_QUALIFICATION_PATH, parseMemberQualification, REVIEW_SEAT_BUDGET_MS,
  REVIEW_SEAT_DRAIN_MS, REVIEW_SEAT_REPLY, REVIEW_SEAT_SETTLE_MS, reviewSeatCancel, reviewSeatClock, reviewSeatRefusal,
  reviewSeatReply, serializeFrame, type MachineCredential, type ReviewSeatClock, type ReviewSeatPins,
  type ReviewSeatReply, type ReviewSeatRequest, type ReviewSeatResult, type ReviewSeatStart } from "@cairn/contract/fleet";

type Link = { sendChecked(text: string): boolean };
type Pending = { link: Link; pins: ReviewSeatPins; deadline: number; settle(result: ReviewSeatResult, cancel?: boolean): void };
type WorkerResult = Exclude<ReviewSeatResult, { outcome: "upgrade" }>;
export type ReviewSeatWorker = (request: ReviewSeatStart, signal: AbortSignal) => Promise<WorkerResult>;

function matches(pins: ReviewSeatPins, frame: ReviewSeatPins): boolean {
  return pins.requestId === frame.requestId && pins.fingerprint === frame.fingerprint && pins.attempt === frame.attempt;
}

export class ReviewSeatClient {
  private pending: Pending | undefined;
  private active: { link: Link; pins: ReviewSeatPins; stop: AbortController } | undefined;

  private readonly worker: ReviewSeatWorker | undefined;
  private readonly clock: ReviewSeatClock;

  constructor(worker?: ReviewSeatWorker, clock: ReviewSeatClock = reviewSeatClock) {
    this.worker = worker;
    this.clock = clock;
  }

  request(link: Link, frame: ReviewSeatStart, signal: AbortSignal): Promise<ReviewSeatResult> {
    if (signal.aborted) return Promise.resolve(reviewSeatRefusal("canceled"));
    if (this.pending !== undefined) return Promise.resolve(reviewSeatRefusal("busy"));
    const deadline = this.clock.now() + Math.min(frame.budgetMs, REVIEW_SEAT_BUDGET_MS);
    const budgetMs = Math.floor(deadline - this.clock.now() - REVIEW_SEAT_SETTLE_MS);
    if (budgetMs <= 0) return Promise.resolve(reviewSeatRefusal("expired"));
    const text = serializeFrame({ ...frame, budgetMs });
    return new Promise(resolve => {
      const cancel = () => settle(reviewSeatRefusal("canceled"), true);
      const stopTimer = this.clock.after(deadline - this.clock.now(), () => settle(reviewSeatRefusal("expired"), true));
      const settle = (result: ReviewSeatResult, sendCancel = false) => {
        if (this.pending !== pending) return;
        this.pending = undefined;
        stopTimer();
        signal.removeEventListener("abort", cancel);
        if (sendCancel) link.sendChecked(serializeFrame(reviewSeatCancel(frame)));
        resolve(result);
      };
      const pending = { link, pins: frame, deadline, settle };
      this.pending = pending;
      signal.addEventListener("abort", cancel, { once: true });
      if (!link.sendChecked(text)) settle(reviewSeatRefusal("unconfirmed"), true);
    });
  }

  receive(link: Link, frame: ReviewSeatReply | ReviewSeatRequest): void {
    if (frame.type === REVIEW_SEAT_REPLY) {
      const pending = this.pending;
      if (pending?.link === link && matches(pending.pins, frame)) {
        pending.settle(this.clock.now() >= pending.deadline ? reviewSeatRefusal("expired") : frame.result);
      }
    } else if (frame.kind === "cancel") {
      if (this.active?.link === link && matches(this.active.pins, frame)) this.active.stop.abort("canceled");
    } else {
      void this.serve(link, frame);
    }
  }

  linkGone(link: Link): void {
    if (this.pending?.link === link) this.pending.settle(reviewSeatRefusal("unconfirmed"));
    if (this.active?.link === link) this.active.stop.abort("canceled");
  }

  private async serve(link: Link, frame: ReviewSeatStart): Promise<void> {
    const reply = (result: ReviewSeatResult) => link.sendChecked(serializeFrame(reviewSeatReply(frame, result)));
    const deadline = this.clock.now() + Math.min(frame.budgetMs, REVIEW_SEAT_BUDGET_MS);
    const budgetMs = Math.floor(deadline - this.clock.now() - REVIEW_SEAT_DRAIN_MS);
    if (budgetMs <= 0) { reply(reviewSeatRefusal("expired")); return; }
    if (this.worker === undefined) { reply(reviewSeatRefusal("worker-unavailable")); return; }
    if (this.active !== undefined) { reply(reviewSeatRefusal("busy")); return; }

    const stop = new AbortController();
    this.active = { link, pins: frame, stop };
    const stopTimer = this.clock.after(budgetMs, () => stop.abort("expired"));
    let result: WorkerResult;
    try { result = await this.worker({ ...frame, budgetMs }, stop.signal); }
    catch { result = { outcome: "refused", code: "worker-failed" }; }
    finally { stopTimer(); this.active = undefined; }
    if (stop.signal.reason === "canceled" || this.clock.now() >= deadline) return;
    reply(stop.signal.aborted || this.clock.now() >= deadline - REVIEW_SEAT_DRAIN_MS ? reviewSeatRefusal("expired") : result);
  }
}

export async function reviewSeatHubName(uplink: string, credential: MachineCredential, signal: AbortSignal): Promise<string | undefined> {
  const url = new URL(MEMBER_QUALIFICATION_PATH, uplink);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REVIEW_SEAT_SETTLE_MS)]);
  const fallback = isGatewayKeyNodeId(url.hostname) ? url.hostname : undefined;
  if (deadline.aborted) return fallback;
  return new Promise(resolve => {
    const socket = new WebSocket(url, [...machineSubprotocols(credential.secret)], { followRedirects: false, maxPayload: 32_768 });
    const finish = (name = fallback) => {
      deadline.removeEventListener("abort", onAbort);
      resolve(name);
      socket.terminate();
    };
    const onAbort = () => finish();
    socket.on("error", onAbort).once("close", onAbort).once("message", data => {
      try { finish(parseMemberQualification(decodeSocketText(data)).hostNodeId); }
      catch { finish(); }
    });
    // The HTTP request stops owning the socket once the upgrade completes.
    deadline.addEventListener("abort", onAbort, { once: true });
  });
}
