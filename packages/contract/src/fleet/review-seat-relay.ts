import { z as zod } from "zod";
import { isGatewayKeyNodeId } from "./gateway-keys.ts";

export const REVIEW_SEAT_BUDGET_MS = 20 * 60_000;
export const REVIEW_SEAT_SETTLE_MS = 1_000;
export const REVIEW_SEAT_DRAIN_MS = 5_000;
export const MAX_REVIEW_SEAT_FOCUS_BYTES = 128 * 1024;
export const MAX_REVIEW_SEAT_REQUEST_BYTES = 6 * MAX_REVIEW_SEAT_FOCUS_BYTES + 2 * 1024;
export const MAX_REVIEW_SEAT_REPLY_BYTES = 256 * 1024;

export const REVIEW_SEAT_REQUEST = "connector.review-seat.request";
export const REVIEW_SEAT_REPLY = "connector.review-seat.reply";
const identity = {
  requestId: zod.string().regex(/^[a-z0-9][a-z0-9._-]{7,127}:[a-z0-9][a-z0-9._-]{0,79}$/u),
  fingerprint: zod.string().regex(/^[a-f0-9]{64}$/u),
  attempt: zod.uuid(),
};
const commit = zod.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const start = zod.strictObject({
  type: zod.literal(REVIEW_SEAT_REQUEST), kind: zod.literal("start"), ...identity,
  repository: zod.literal("cairn"), pr: zod.int().positive(), head: commit, baseTip: commit, mergeBase: commit,
  baseBranch: zod.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/u),
  focus: zod.string(), budgetMs: zod.int(),
});
const cancel = zod.strictObject({ type: zod.literal(REVIEW_SEAT_REQUEST), kind: zod.literal("cancel"), ...identity });
const refusal = zod.enum(["not-configured", "denied", "busy", "worker-offline", "worker-unavailable", "worker-failed",
  "request-too-large", "reply-too-large", "invalid-request", "invalid-reply", "expired", "canceled", "unconfirmed", "pin-mismatch"]);
const result = zod.union([
  zod.strictObject({ outcome: zod.literal("refused"), code: refusal }),
  zod.strictObject({ outcome: zod.literal("upgrade"), nodeId: zod.string().refine(isGatewayKeyNodeId).optional() }),
  zod.strictObject({ outcome: zod.literal("reviewed"), text: zod.string().min(1) }),
]);
const reply = zod.strictObject({ type: zod.literal(REVIEW_SEAT_REPLY), ...identity, result });
export type ReviewSeatStart = zod.infer<typeof start>;
export type ReviewSeatRequest = ReviewSeatStart | zod.infer<typeof cancel>;
export type ReviewSeatReply = zod.infer<typeof reply>;
export type ReviewSeatResult = zod.infer<typeof result>;
export type ReviewSeatPins = Pick<ReviewSeatStart, keyof typeof identity>;

export function reviewSeatRefusal(code: zod.infer<typeof refusal>): ReviewSeatResult { return { outcome: "refused", code }; }
export function reviewSeatPins(frame: ReviewSeatPins): ReviewSeatPins {
  return { requestId: frame.requestId, fingerprint: frame.fingerprint, attempt: frame.attempt };
}

export function readReviewSeatFrame(text: string, value: Record<string, unknown>): ReviewSeatRequest | ReviewSeatReply {
  const pins = zod.object(identity).safeParse(value);
  if (!pins.success) throw new Error("Invalid review seat identity");
  if (value.type === REVIEW_SEAT_REPLY) {
    const parsed = reply.safeParse(Buffer.byteLength(text) <= MAX_REVIEW_SEAT_REPLY_BYTES ? value : undefined);
    return parsed.success ? parsed.data : reviewSeatReply(pins.data, reviewSeatRefusal(
      Buffer.byteLength(text) > MAX_REVIEW_SEAT_REPLY_BYTES ? "reply-too-large" : "invalid-reply"));
  }
  if (Buffer.byteLength(text) > MAX_REVIEW_SEAT_REQUEST_BYTES ||
      (typeof value.focus === "string" && Buffer.byteLength(value.focus) > MAX_REVIEW_SEAT_FOCUS_BYTES)) {
    throw new ReviewSeatRequestError(pins.data, "request-too-large");
  }
  const parsed = (value.kind === "cancel" ? cancel : start).safeParse(value);
  if (!parsed.success) throw new ReviewSeatRequestError(pins.data, "invalid-request");
  return parsed.data;
}

export class ReviewSeatRequestError extends Error {
  readonly pins: ReviewSeatPins;
  readonly code: "request-too-large" | "invalid-request";

  constructor(pins: ReviewSeatPins, code: ReviewSeatRequestError["code"]) {
    super(code);
    this.pins = pins;
    this.code = code;
  }
}
export function reviewSeatReply(pins: ReviewSeatPins, outcome: ReviewSeatResult): ReviewSeatReply {
  return { type: REVIEW_SEAT_REPLY, ...reviewSeatPins(pins), result: outcome };
}
export function reviewSeatCancel(pins: ReviewSeatPins): ReviewSeatRequest {
  return { type: REVIEW_SEAT_REQUEST, kind: "cancel", ...reviewSeatPins(pins) };
}

export type ReviewSeatClock = Readonly<{ now(): number; after(milliseconds: number, callback: () => void): () => void }>;
export const reviewSeatClock: ReviewSeatClock = {
  now: () => performance.now(),
  after: (milliseconds, callback) => {
    const timer = setTimeout(callback, Math.max(0, Math.ceil(milliseconds)));
    timer.unref();
    return () => clearTimeout(timer);
  },
};
