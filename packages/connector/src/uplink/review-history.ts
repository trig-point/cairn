import {
  authorizeReviewHistoryServe,
  encodeReviewHistoryFrame,
  encodeReviewHistoryReply,
  parseReviewHistorySidecarFrame,
  REVIEW_HISTORY_ATTEMPT_MS,
  CONNECTOR_PROTOCOL_VERSION,
  MAX_REVIEW_HISTORY_IN_FLIGHT,
  REVIEW_HISTORY_LARGE_REPLY_VERSION,
  REVIEW_HISTORY_SERVE_OVERHEAD,
  requiresJudgeWriter,
  ReviewHistorySender,
  ReviewHistoryTransfer,
  reviewHistoryDeliveryFailure,
  reviewHistoryOperationId,
  type ReviewHistoryOperation,
  type ReviewHistoryResult,
  type ReviewHistoryServe,
} from "@cairn/contract/fleet";
import type { JudgeHistoryWindow } from "../local-review-judge.ts";
import type { OwnedSocket } from "./socket.ts";

export type ReviewHistoryRoute = Readonly<{
  dataHostNodeId: string;
  acceptsJudgeWrites?: true;
  serve?: (request: ReviewHistoryServe, isCurrent?: () => boolean) => Promise<ReviewHistoryResult> | ReviewHistoryResult;
}>;

type Pending = {
  link: OwnedSocket;
  requestId: string;
  operation: ReviewHistoryOperation;
  deadline: number;
  dispatched: boolean;
  settle: (result: ReviewHistoryResult) => void;
};

export class ReviewHistoryClient {
  private readonly transfer = new ReviewHistoryTransfer(undefined, true);
  private readonly senders = new WeakMap<OwnedSocket, ReviewHistorySender>();
  private pending: Pending | undefined;
  private readonly judgeCancelReceipts = new Set<Promise<boolean>>();
  private cancelling = new WeakMap<OwnedSocket, Promise<boolean>>();
  private sequence = 0;
  private readonly admissions = new Set<symbol>();

  private readonly options: ReviewHistoryRoute | undefined;
  private readonly localNodeId: string;
  private readonly isJudgeLink: ((link: OwnedSocket) => boolean) | undefined;

  constructor(options: ReviewHistoryRoute | undefined, localNodeId: string,
    isJudgeLink?: (link: OwnedSocket) => boolean) {
    this.options = options;
    this.localNodeId = localNodeId;
    this.isJudgeLink = isJudgeLink;
  }

  get busy(): boolean {
    return this.pending !== undefined;
  }

  get judgeCancellation(): Promise<boolean> | undefined {
    return this.judgeCancelReceipts.size === 0 ? undefined
      : Promise.all(this.judgeCancelReceipts).then((receipts) => receipts.every((sent) => sent));
  }

  judgeHelloField(): { judgeHistory?: "request" | "serve" } {
    if (this.options === undefined) return {};
    if (this.options.dataHostNodeId !== this.localNodeId) return { judgeHistory: "request" };
    return this.options.acceptsJudgeWrites === true && this.options.serve !== undefined ? { judgeHistory: "serve" } : {};
  }

  call(link: OwnedSocket | undefined, operation: ReviewHistoryOperation, signal?: AbortSignal,
    window?: JudgeHistoryWindow): Promise<ReviewHistoryResult> {
    const cancelling = link === undefined ? undefined : this.cancelling.get(link);
    if (cancelling !== undefined) {
      // The relay serves one request at a time, so a request sent before the cancel lands would be refused.
      return cancelling.then(sent => sent ? this.call(link, operation, signal, window) : reviewHistoryDeliveryFailure(false));
    }
    const started = performance.now();
    const historyUntil = window === undefined ? Infinity : window.budget.historyUntil(operation);
    const deadline = Math.min(started + REVIEW_HISTORY_ATTEMPT_MS, historyUntil);
    if (signal?.aborted || deadline <= started) return Promise.resolve(reviewHistoryDeliveryFailure(false));
    if (this.options === undefined) return Promise.resolve({ outcome: "unavailable", reason: "not-configured" });
    if (requiresJudgeWriter(operation)) {
      if (this.options.dataHostNodeId === this.localNodeId) {
        return Promise.resolve({ outcome: "denied", reason: "operation-denied" });
      }
      // A replacement control leg can acknowledge identity before it acknowledges judge support.
      if (link === undefined || this.isJudgeLink?.(link) !== true) {
        return Promise.resolve(reviewHistoryDeliveryFailure(false));
      }
    }
    if (this.options.dataHostNodeId === this.localNodeId) return this.callLocal(operation);
    if (link === undefined || this.pending !== undefined) return Promise.resolve(reviewHistoryDeliveryFailure(false));
    const requestId = String(++this.sequence);
    const text = encodeReviewHistoryFrame({
      type: "connector.review-history.request", requestId, operation,
      dataHostNodeId: this.options.dataHostNodeId,
    });
    if (text === undefined) return Promise.resolve({ outcome: "unavailable", reason: "request-too-large" });
    return this.sendRequest(link, operation, requestId, text, deadline, signal, window);
  }

  private sendRequest(link: OwnedSocket, operation: ReviewHistoryOperation, requestId: string, text: string,
    deadline: number, signal?: AbortSignal, window?: JudgeHistoryWindow): Promise<ReviewHistoryResult> {
    return new Promise((resolve) => {
      const cancel = () => {
        if (this.pending !== pending) return;
        this.settle(reviewHistoryDeliveryFailure(pending.dispatched));
        if (pending.dispatched && link.outcome.kind === "held" && link.socket.isOpen()) {
          const receipt = this.sender(link).sendCancel(requestId, window?.budget.cancelSignal()).catch(() => false);
          if (signal !== undefined) this.judgeCancelReceipts.add(receipt);
          this.cancelling.set(link, receipt);
          void receipt.then((sent) => {
            this.judgeCancelReceipts.delete(receipt);
            if (this.cancelling.get(link) === receipt) this.cancelling.delete(link);
            if (!sent && window === undefined) link.release("Review history cancellation could not be sent");
          });
        }
      };
      const timer = setTimeout(cancel, Math.ceil(deadline - performance.now()));
      timer.unref();
      const pending: Pending = { link, requestId, operation, deadline, dispatched: false,
        settle: (result) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          resolve(result);
        } };
      this.pending = pending;
      signal?.addEventListener("abort", cancel, { once: true });
      void this.sender(link).send(text, deadline, {
        active: () => this.pending === pending,
        onFinal: () => {
          pending.dispatched = true;
          if (operation.name === "judge.claim" || operation.name === "judge.complete" ||
              operation.name === "judge.fail" || operation.name === "judge.skip") window?.markWrite();
        },
      }).then((sent) => {
        if (!sent) cancel();
      });
    });
  }

  private async callLocal(operation: ReviewHistoryOperation): Promise<ReviewHistoryResult> {
    const serve = this.options?.serve;
    if (serve === undefined) return { outcome: "unavailable", reason: "not-configured" };
    if (this.admissions.size >= MAX_REVIEW_HISTORY_IN_FLIGHT) return reviewHistoryDeliveryFailure(false);
    const admission = Symbol();
    this.admissions.add(admission);
    try {
      return await serve({ type: "connector.review-history.serve", requestId: String(++this.sequence),
        dataHostNodeId: this.localNodeId, callerNodeId: this.localNodeId, largeReply: true, operation });
    } catch {
      return reviewHistoryDeliveryFailure(true);
    } finally {
      this.admissions.delete(admission);
    }
  }

  receive(link: OwnedSocket, part: string): void {
    if (link.outcome.kind !== "held") return;
    const received = this.transfer.receiveFrame(part, (id) => this.pending?.link === link && this.pending.requestId === id &&
      performance.now() < this.pending.deadline, REVIEW_HISTORY_SERVE_OVERHEAD);
    const frame = received === undefined ? undefined : parseReviewHistorySidecarFrame(received.text, received.replyId);
    if (frame === undefined) return;
    if (frame.type === "connector.review-history.serve") {
      void this.serve(link, frame);
      return;
    }
    const pending = this.pending;
    if (pending?.link === link && pending.requestId === frame.requestId &&
        pending.operation.name === frame.name && reviewHistoryOperationId(pending.operation) === frame.operationId) {
      this.settle(performance.now() >= pending.deadline ? reviewHistoryDeliveryFailure(true) : frame.result);
    }
  }

  close(): void {
    this.judgeCancelReceipts.clear();
    this.cancelling = new WeakMap();
    this.admissions.clear();
    this.transfer.clear();
    this.sequence = 0;
    this.settle(reviewHistoryDeliveryFailure(this.pending?.dispatched === true));
  }

  private async serve(link: OwnedSocket, frame: ReviewHistoryServe): Promise<void> {
    const deadline = performance.now() + REVIEW_HISTORY_ATTEMPT_MS;
    const judgeWriter = requiresJudgeWriter(frame.operation);
    const isCurrent = () => this.isJudgeLink?.(link) === true;
    const refusal = authorizeReviewHistoryServe(frame, this.localNodeId, this.options?.dataHostNodeId, {
      current: !judgeWriter || isCurrent(), role: "control", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      judgeHistory: this.options?.acceptsJudgeWrites === true ? "serve" : undefined,
    });
    const reply = { type: "connector.review-history.serve.reply", requestId: frame.requestId,
      name: frame.operation.name, operationId: reviewHistoryOperationId(frame.operation) } as const;
    const largeReply = frame.largeReply === true && CONNECTOR_PROTOCOL_VERSION >= REVIEW_HISTORY_LARGE_REPLY_VERSION;
    if (this.admissions.size >= MAX_REVIEW_HISTORY_IN_FLIGHT) {
      await this.sendFailure(link, frame.requestId, false);
      return;
    }
    const admission = Symbol();
    this.admissions.add(admission);
    let result: ReviewHistoryResult;
    try {
      result = refusal === undefined && this.options?.serve !== undefined
        ? await this.options.serve(frame, judgeWriter ? isCurrent : undefined)
        : refusal ?? { outcome: "unavailable", reason: "not-configured" };
    } catch {
      result = reviewHistoryDeliveryFailure(true);
    }
    try {
      if (!this.admissions.has(admission) || (judgeWriter && refusal === undefined && !isCurrent())) return;
      const encoded = encodeReviewHistoryReply({ ...reply, result }, largeReply);
      const sent = encoded !== undefined && await this.sender(link).send(encoded.text, deadline, {
        replyId: encoded.replyId, active: () => this.admissions.has(admission),
      });
      if (!sent && this.admissions.has(admission)) await this.sendFailure(link, frame.requestId, true);
    } finally {
      this.admissions.delete(admission);
    }
  }

  private async sendFailure(link: OwnedSocket, requestId: string, dispatched: boolean): Promise<void> {
    if (!await this.sender(link).sendFailure(requestId, dispatched)) link.release("Review history control reply could not be sent");
  }

  private sender(link: OwnedSocket): ReviewHistorySender {
    const existing = this.senders.get(link);
    if (existing !== undefined) return existing;
    const sender = new ReviewHistorySender({
      current: () => link.outcome.kind === "held" && link.socket.isOpen(),
      bufferedBytes: () => link.socket.bufferedBytes(),
      send: (part) => link.socket.sendWithReceipt?.(part) ?? Promise.resolve(link.sendChecked(part)),
    });
    this.senders.set(link, sender);
    return sender;
  }

  private settle(result: ReviewHistoryResult): void {
    const pending = this.pending;
    this.pending = undefined;
    if (pending !== undefined) {
      this.transfer.discardReply(pending.requestId);
      this.senders.get(pending.link)?.discardInactive();
    }
    pending?.settle(result);
  }
}
