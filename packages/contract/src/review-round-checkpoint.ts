import { parseReviewRoundReceipt, reviewRoundObject, type ReviewRoundReceipt } from "./review-round-receipt.ts";

export const REVIEW_ROUND_CHECKPOINT_VERSION = 1;
export const REVIEW_ROUND_RECEIPT_LOOKUP_VERSION = 1;
export const REVIEW_ROUND_DEADLINE_MS = 25_000;

export const REVIEW_ROUND_CHECKPOINT_REFUSALS = [
  "invalid-request", "gate-missing", "gate-failed", "runs-unreadable", "not-review-member", "not-supported", "temporarily-unavailable",
] as const;

type ReviewRoundScope = Readonly<{ repository: string; pr: number }>;
export type ReviewRoundCheckpointRequest = ReviewRoundScope & Readonly<{
  receipt?: Pick<ReviewRoundReceipt, "round" | "checkpoint" | "askId" | "answeredAt"> & Readonly<{ destinationDigest: string }>;
}>;
export type ReviewRoundCheckpointRefusal = Readonly<{
  refused: (typeof REVIEW_ROUND_CHECKPOINT_REFUSALS)[number];
  detail: string;
  cause?: string;
}>;
export type ReviewRoundCheckpointCounters = Readonly<{ round: number; checkpoint: number }>;
export type ReviewRoundCheckpointResult = ReviewRoundCheckpointRefusal | (ReviewRoundCheckpointCounters & Readonly<{
  destinationDigest: string;
  nodeId: string;
  scope?: ReviewRoundScope;
  receiptState?: "saved" | "absent";
}>);

export function parseReviewRoundCheckpointRequest(value: unknown): ReviewRoundCheckpointRequest | undefined {
  const request = reviewRoundObject(value);
  if (request === undefined) return undefined;
  const { repository, pr } = request;
  if (typeof repository === "string" && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/[a-z0-9_.-]{1,100}$/iu.test(repository)
    && typeof pr === "number" && Number.isSafeInteger(pr) && pr > 0) {
    if (request.receipt === undefined) return { repository, pr };
    const receipt = reviewRoundObject(request.receipt);
    const original = parseReviewRoundReceipt({ version: 1, repository, pr, round: receipt?.round, checkpoint: receipt?.checkpoint,
      askId: receipt?.askId, answeredAt: receipt?.answeredAt });
    const destinationDigest = receipt?.destinationDigest;
    if (original !== undefined && typeof destinationDigest === "string" && /^[a-f0-9]{64}$/u.test(destinationDigest)) {
      const { round, checkpoint, askId, answeredAt } = original;
      return { repository, pr, receipt: { round, checkpoint, askId, answeredAt, destinationDigest } };
    }
  }
  return undefined;
}

export function parseReviewRoundCheckpointCounters(value: Record<string, unknown>): ReviewRoundCheckpointCounters | undefined {
  const { round, checkpoint } = value;
  if (typeof round === "number" && Number.isSafeInteger(round) && round >= 1
    && typeof checkpoint === "number" && Number.isSafeInteger(checkpoint) && checkpoint >= 0 && checkpoint <= 8.64e15) return { round, checkpoint };
  return undefined;
}
