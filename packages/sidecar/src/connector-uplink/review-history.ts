import { randomUUID } from "node:crypto";
import {
  acceptReviewHistoryReply,
  encodeReviewHistoryReply,
  isReviewHistoryControl,
  MAX_REVIEW_HISTORY_IN_FLIGHT,
  parseReviewHistoryConnectorFrame,
  parseReviewHistoryControl,
  prepareReviewHistoryRelay, hostReviewRequest,
  REVIEW_HISTORY_ATTEMPT_MS,
  REVIEW_HISTORY_SERVE_OVERHEAD,
  ReviewHistoryTransfer,
  reviewHistoryDeliveryFailure,
  reviewHistoryOperationId,
  type HostReviewOperation,
  type ReviewHistoryLeg,
  type ReviewHistoryRelay,
  type ReviewHistoryReply,
  type ReviewHistoryResult,
  type ReviewHistoryServeReply,
} from "@cairn/contract/fleet";

import type { HostReviewResult } from "../host-review-reads.ts";
import type { ReviewHistorySender } from "@cairn/contract/fleet";

export type ReviewHistoryControlLeg = ReviewHistoryLeg & { sender: ReviewHistorySender };

type LegState = {
  transfer: ReviewHistoryTransfer;
  lastRequest: number;
  pending?: string;
};

type Pending = {
  requester: ReviewHistoryLeg;
  answer: (result: ReviewHistoryResult, failed: boolean, deadline: number) => void;
  dataHost: ReviewHistoryControlLeg;
  relay: ReviewHistoryRelay;
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  dispatched: boolean;
};

export class ReviewHistoryRouter {
  private readonly legs = new WeakMap<ReviewHistoryLeg, LegState>();
  private readonly pending = new Map<string, Pending>();
  private sendingReplies = 0;

  private readonly dataHostNodeId: string | undefined;
  private readonly currentLeg: (nodeId: string) => ReviewHistoryControlLeg | undefined;

  private readonly updateHeld: (() => boolean) | undefined;

  constructor(dataHostNodeId: string | undefined, currentLeg: (nodeId: string) => ReviewHistoryControlLeg | undefined, updateHeld?: () => boolean) {
    this.updateHeld = updateHeld;
    this.dataHostNodeId = dataHostNodeId;
    this.currentLeg = currentLeg;
  }

  receive(leg: ReviewHistoryControlLeg, part: string): void {
    if (!leg.current || leg.role !== "control") return;
    if (isReviewHistoryControl(part)) {
      this.receiveControl(leg, part);
      return;
    }
    let state = this.legs.get(leg);
    if (state === undefined) {
      state = { transfer: new ReviewHistoryTransfer(undefined, true), lastRequest: 0 };
      this.legs.set(leg, state);
    }
    const received = state.transfer.receiveFrame(part, (id) => {
      const pending = this.pending.get(id);
      return pending?.relay.dataHost === leg && pending.relay.requester.current &&
        pending.relay.frame.largeReply === true && performance.now() < pending.deadline;
    });
    const frame = received === undefined ? undefined : parseReviewHistoryConnectorFrame(received.text, received.replyId);
    if (frame === undefined) return;

    if (frame.type === "connector.review-history.serve.reply") {
      this.receiveReply(leg, frame);
      return;
    }

    const sequence = Number(frame.requestId);
    if (!Number.isSafeInteger(sequence) || String(sequence) !== frame.requestId || sequence <= state.lastRequest) return;
    state.lastRequest = sequence;
    const reply = { requestId: frame.requestId, name: frame.operation.name, operationId: reviewHistoryOperationId(frame.operation) };
    if (this.updateHeld?.() && (frame.operation.name !== "review_query" || this.dataHostNodeId !== leg.nodeId)) {
      void this.reply(leg, reply, reviewHistoryDeliveryFailure(false));
      return;
    }
    if (state.pending !== undefined || this.pending.size + this.sendingReplies >= MAX_REVIEW_HISTORY_IN_FLIGHT) {
      void this.reply(leg, reply, reviewHistoryDeliveryFailure(false));
      return;
    }

    const host = this.dataHostNodeId === undefined ? undefined : this.currentLeg(this.dataHostNodeId);
    const relay = prepareReviewHistoryRelay(frame, randomUUID(), this.dataHostNodeId, leg, host);
    if (relay.outcome !== "forward" || host === undefined) {
      void this.reply(leg, reply, relay.outcome === "forward" ? reviewHistoryDeliveryFailure(false) : relay);
      return;
    }
    state.pending = relay.frame.requestId;
    this.forward(relay, host, (result, failed, deadline) => {
      delete state.pending;
      this.sendingReplies++;
      void this.reply(leg, reply, result, relay.frame.largeReply === true, failed ? undefined : deadline)
        .finally(() => { this.sendingReplies--; });
    });
  }

  /** The host's own reads, on the data host connection with a connector request's reply checks and time limit. */
  readForHost(hostNodeId: string, operation: HostReviewOperation, signal?: AbortSignal): Promise<HostReviewResult> {
    if (this.updateHeld?.()) return Promise.resolve(reviewHistoryDeliveryFailure(false));
    const dataHost = this.dataHostNodeId;
    const host = dataHost === undefined ? undefined : this.currentLeg(dataHost);
    if (dataHost === undefined || host === undefined || signal?.aborted) return Promise.resolve(reviewHistoryDeliveryFailure(false));
    if (this.pending.size + this.sendingReplies >= MAX_REVIEW_HISTORY_IN_FLIGHT) return Promise.resolve({ outcome: "busy" });
    const requester: ReviewHistoryLeg = { nodeId: hostNodeId, role: "control", current: true, protocolVersion: host.protocolVersion };
    const relay = prepareReviewHistoryRelay(hostReviewRequest(randomUUID(), dataHost, operation), randomUUID(), dataHost, requester, host);
    if (relay.outcome !== "forward") return Promise.resolve(relay);
    return new Promise((resolve) => {
      const stop = () => this.fail(relay.frame.requestId);
      signal?.addEventListener("abort", stop, { once: true });
      this.forward(relay, host, (result) => {
        signal?.removeEventListener("abort", stop);
        resolve(result);
      });
    });
  }

  private forward(relay: ReviewHistoryRelay, host: ReviewHistoryControlLeg, answer: Pending["answer"]): void {
    const forwardedId = relay.frame.requestId;
    const deadline = performance.now() + REVIEW_HISTORY_ATTEMPT_MS;
    const timer = setTimeout(() => this.fail(forwardedId), REVIEW_HISTORY_ATTEMPT_MS);
    timer.unref();
    const pending: Pending = { requester: relay.requester, answer, dataHost: host, relay, timer, deadline, dispatched: false };
    this.pending.set(forwardedId, pending);
    void host.sender.send(relay.text, deadline, {
      overhead: relay.frame.largeReply === true ? REVIEW_HISTORY_SERVE_OVERHEAD : 0,
      active: () => relay.requester.current && this.pending.has(forwardedId),
      onFinal: () => { pending.dispatched = true; },
    }).then((sent) => {
      if (!sent) this.fail(forwardedId);
    });
  }

  private receiveReply(leg: ReviewHistoryControlLeg, frame: ReviewHistoryServeReply): void {
    const pending = this.pending.get(frame.requestId);
    if (pending === undefined) return;
    const result = acceptReviewHistoryReply(pending.relay, leg, frame);
    if (result === undefined) return;
    if (performance.now() >= pending.deadline) this.fail(frame.requestId);
    else this.settle(frame.requestId, result);
  }

  private receiveControl(leg: ReviewHistoryControlLeg, part: string): void {
    const control = parseReviewHistoryControl(part);
    if (control === undefined) return;
    if (control.kind === "cancel") {
      const id = this.legs.get(leg)?.pending;
      if (id !== undefined && this.pending.get(id)?.relay.requestId === control.requestId) this.fail(id);
      return;
    }
    const pending = this.pending.get(control.requestId);
    if (pending?.dataHost === leg && pending.dispatched) {
      this.settle(control.requestId, reviewHistoryDeliveryFailure(control.dispatched), true);
    }
  }

  close(leg: ReviewHistoryControlLeg): void {
    const state = this.legs.get(leg);
    state?.transfer.clear();
    if (state?.pending !== undefined) this.fail(state.pending);
    for (const [id, pending] of this.pending) {
      if (pending.relay.dataHost === leg) this.fail(id);
    }
    this.legs.delete(leg);
  }

  private fail(id: string): void {
    this.settle(id, reviewHistoryDeliveryFailure(this.pending.get(id)?.dispatched === true), true);
  }

  private settle(id: string, result: ReviewHistoryResult, failed = false): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    pending.dataHost.sender.discardInactive();
    clearTimeout(pending.timer);
    this.legs.get(pending.dataHost)?.transfer.discardReply(id);
    pending.answer(result, failed, pending.deadline);
  }

  private async reply(
    leg: ReviewHistoryControlLeg,
    fields: Pick<ReviewHistoryReply, "requestId" | "name" | "operationId">,
    result: ReviewHistoryResult,
    largeReply = false,
    deadline = performance.now() + REVIEW_HISTORY_ATTEMPT_MS,
  ): Promise<void> {
    if (!leg.current) return;
    const reply = { type: "connector.review-history.reply", ...fields } as const;
    const encoded = encodeReviewHistoryReply({ ...reply, result }, largeReply);
    if (encoded !== undefined) await leg.sender.send(encoded.text, deadline, { replyId: encoded.replyId });
  }
}
