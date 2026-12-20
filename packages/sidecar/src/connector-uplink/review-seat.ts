import { supportsReviewSeatProtocol, REVIEW_SEAT_BUDGET_MS, REVIEW_SEAT_REPLY, REVIEW_SEAT_SETTLE_MS,
  reviewSeatCancel, reviewSeatClock, reviewSeatPins, reviewSeatRefusal, reviewSeatReply, type ReviewSeatClock, type ReviewSeatPins,
  type ReviewSeatReply, type ReviewSeatRequest, type ReviewSeatRequestError, type ReviewSeatResult, type ReviewSeatStart } from "@cairn/contract/fleet";

type Leg = Readonly<{ nodeId: string; protocolVersion: number }>;
type Receipt = { fingerprint: string; deadline: number; result?: ReviewSeatResult };
type Pending<Control extends Leg> = {
  requester: Control; worker: Control; pins: ReviewSeatPins; receipt: Receipt;
};

export class ReviewSeatRouter<Control extends Leg> {
  private readonly receipts = new Map<string, Receipt>();
  private readonly expiredPins = new Map<string, string>();
  private pending: Pending<Control> | undefined;

  private readonly serviceId: string | undefined;
  private readonly workerId: string | undefined;
  private readonly current: (nodeId: string) => Control | undefined;
  private readonly send: (leg: Control, frame: ReviewSeatReply | ReviewSeatRequest) => boolean;
  private readonly clock: ReviewSeatClock;

  constructor(serviceId: string | undefined, workerId: string | undefined, current: ReviewSeatRouter<Control>["current"],
    send: ReviewSeatRouter<Control>["send"], clock: ReviewSeatClock = reviewSeatClock) {
    this.serviceId = serviceId;
    this.workerId = workerId;
    this.current = current;
    this.send = send;
    this.clock = clock;
  }

  invalidRequest(leg: Control, error: ReviewSeatRequestError): void {
    if (this.current(leg.nodeId) === leg) {
      this.send(leg, reviewSeatReply(error.pins, reviewSeatRefusal(leg.nodeId === this.serviceId ? error.code : "denied")));
    }
  }

  receive(leg: Control, frame: ReviewSeatReply | ReviewSeatRequest): void {
    if (this.current(leg.nodeId) !== leg) return;
    const pending = this.pending;
    const matches = pending !== undefined && frame.requestId === pending.pins.requestId &&
      frame.fingerprint === pending.pins.fingerprint && frame.attempt === pending.pins.attempt;
    if (frame.type === REVIEW_SEAT_REPLY) {
      if (matches && pending.worker === leg && this.current(pending.requester.nodeId) === pending.requester) {
        const expired = this.clock.now() >= pending.receipt.deadline;
        this.finish(pending, expired ? reviewSeatRefusal("expired")
          : frame.result.outcome === "upgrade" ? reviewSeatRefusal("invalid-reply") : frame.result, expired);
      }
      return;
    }
    if (frame.kind === "cancel") {
      if (matches && pending.requester === leg) this.finish(pending, reviewSeatRefusal("canceled"), true);
      return;
    }

    this.start(leg, frame);
  }

  private start(leg: Control, frame: ReviewSeatStart): void {
    const answer = (result: ReviewSeatResult) => { this.send(leg, reviewSeatReply(frame, result)); };
    if (!this.serviceId || !this.workerId || this.serviceId === this.workerId) { answer(reviewSeatRefusal("not-configured")); return; }
    if (leg.nodeId !== this.serviceId) { answer(reviewSeatRefusal("denied")); return; }
    if (!supportsReviewSeatProtocol(leg.protocolVersion)) { answer({ outcome: "upgrade", nodeId: leg.nodeId }); return; }

    const expiredPin = this.expiredPins.get(frame.requestId);
    if (expiredPin !== undefined) { answer(reviewSeatRefusal(expiredPin === frame.fingerprint ? "expired" : "pin-mismatch")); return; }
    const receipt = this.receipts.get(frame.requestId);
    if (receipt !== undefined) {
      answer(receipt.fingerprint !== frame.fingerprint ? reviewSeatRefusal("pin-mismatch")
        : this.clock.now() >= receipt.deadline ? reviewSeatRefusal("expired") : receipt.result ?? reviewSeatRefusal("unconfirmed"));
      return;
    }
    if (this.pending !== undefined) { answer(reviewSeatRefusal("busy")); return; }
    const worker = this.current(this.workerId);
    if (worker === undefined) { answer(reviewSeatRefusal("worker-offline")); return; }
    if (!supportsReviewSeatProtocol(worker.protocolVersion)) { answer({ outcome: "upgrade", nodeId: worker.nodeId }); return; }
    const deadline = this.clock.now() + Math.min(REVIEW_SEAT_BUDGET_MS, frame.budgetMs);
    const budgetMs = Math.floor(deadline - this.clock.now() - REVIEW_SEAT_SETTLE_MS);
    if (budgetMs <= 0) { answer(reviewSeatRefusal("expired")); return; }
    const pins = reviewSeatPins(frame);
    const next = { requester: leg, worker, pins, receipt: { fingerprint: pins.fingerprint, deadline } };
    this.receipts.set(pins.requestId, next.receipt);
    this.pending = next;
    this.clock.after(deadline - this.clock.now(), () => {
      const expired = reviewSeatRefusal("expired");
      if (this.pending === next) this.finish(next, expired, true);
      this.receipts.delete(pins.requestId);
      this.expiredPins.set(pins.requestId, pins.fingerprint);
    });
    if (!this.send(worker, { ...frame, budgetMs })) this.finish(next, reviewSeatRefusal("unconfirmed"), true);
  }

  legGone(leg: Control): void {
    const pending = this.pending;
    if (pending?.requester === leg || pending?.worker === leg) this.finish(pending, reviewSeatRefusal("unconfirmed"), true);
  }

  private finish(pending: Pending<Control>, result: ReviewSeatResult, cancel: boolean): void {
    this.pending = undefined;
    pending.receipt.result = result;
    if (cancel && this.current(pending.worker.nodeId) === pending.worker) this.send(pending.worker, reviewSeatCancel(pending.pins));
    if (this.current(pending.requester.nodeId) === pending.requester) this.send(pending.requester, reviewSeatReply(pending.pins, result));
  }
}
