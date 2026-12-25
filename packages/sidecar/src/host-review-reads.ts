import type { HostReviewOperation, ReviewHistoryResult } from "@cairn/contract/fleet";
import type { ReviewsInput } from "@cairn/contract/review-history-tools";
import { storeFailureSchema } from "@cairn/contract/review-report";
import { sourceSnapshotSchemas, type RefreshResult } from "@cairn/contract/tracked-work";

/** The host's own reads of the review store, over the data host's connection. */
export type HostReviewRead = (operation: HostReviewOperation) => Promise<ReviewHistoryResult>;

const REASON_CHARACTERS = 120;
const oneLine = (text: string): string => Array.from(text.replaceAll(/\s+/gu, " ").trim()).slice(0, REASON_CHARACTERS).join("");

/** The JSON a review store tool answered, or why there is none. A body that is not JSON is undefined. */
export function reviewStoreAnswer(answer: ReviewHistoryResult): Readonly<{ body: unknown }> | Readonly<{ reason: string }> {
  if (answer.outcome !== "tool-result") return { reason: "reason" in answer ? answer.reason : answer.outcome };
  const [content] = answer.result.content;
  const text = typeof content?.text === "string" ? content.text : "";
  let body: unknown;
  // Text that is not JSON is the store's own message, or an unreadable answer; the caller reports both.
  try { body = JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) return { reason: oneLine(String(error)) }; }
  if (answer.result.isError !== true) return { body };
  const failure = storeFailureSchema.safeParse(body);
  return { reason: oneLine(failure.success ? failure.data.message : text) || "the store reported an error" };
}

/** Asks for the last review round of each pull request and the last approach check of each ticket, all in one request. */
export async function readReviews(read: HostReviewRead, asked: ReviewsInput, now: () => Date): Promise<RefreshResult<"reviews">> {
  const answer = reviewStoreAnswer(await read({ name: "host_reviews", arguments: asked }));
  const readAt = now().toISOString();
  if ("reason" in answer) return { outcome: "failed", failure: answer.reason, readAt };
  const snapshot = sourceSnapshotSchemas.reviews.safeParse(answer.body);
  return snapshot.success ? { outcome: "read", snapshot: snapshot.data, readAt, sourceChangedAt: null }
    : { outcome: "failed", failure: "the answer cannot be read", readAt };
}
