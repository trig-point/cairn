import type { HostReviewOperation, ReviewHistoryResult } from "@cairn/contract/fleet";
import { mergeReviewsReply, type MergeReviewsInput, type ReviewsInput } from "@cairn/contract/review-history-tools";
import { storeFailureSchema } from "@cairn/contract/review-report";
import { sourceSnapshotSchemas, type RefreshResult, type SourceSnapshot } from "@cairn/contract/tracked-work";
import { REVIEW_TOKENS_BATCH } from "./tracked-work-limits.ts";
import { pullKey } from "./tracked-work-review-tokens.ts";
import { withStallSection } from "./event-loop-watch.ts";

/** The host's own reads of the review store, over the data host's connection. */
export type HostReviewResult = ReviewHistoryResult | Readonly<{ outcome: "busy" }>;
export type HostReviewRead = (operation: HostReviewOperation, signal?: AbortSignal) => Promise<HostReviewResult>;

const REASON_CHARACTERS = 120;
const oneLine = (text: string): string => Array.from(text.replaceAll(/\s+/gu, " ").trim()).slice(0, REASON_CHARACTERS).join("");

/** The JSON a review store tool answered, or why there is none. A body that is not JSON is undefined. */
export function reviewStoreAnswer(answer: HostReviewResult): Readonly<{ body: unknown }> | Readonly<{ reason: string }> {
  return withStallSection("review-store-read", () => readReviewStoreAnswer(answer));
}

function readReviewStoreAnswer(answer: HostReviewResult): Readonly<{ body: unknown }> | Readonly<{ reason: string }> {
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
export async function readReviews(read: HostReviewRead, asked: ReviewsInput, now: () => Date, signal?: AbortSignal): Promise<RefreshResult<"reviews">> {
  const answer = reviewStoreAnswer(await read({ name: "host_reviews", arguments: asked }, signal));
  const readAt = now().toISOString();
  if ("reason" in answer) return { outcome: "failed", failure: answer.reason, readAt };
  const snapshot = withStallSection("review-store-read", () => sourceSnapshotSchemas.reviews.safeParse(answer.body));
  return snapshot.success ? { outcome: "read", snapshot: snapshot.data, readAt, sourceChangedAt: null }
    : { outcome: "failed", failure: "the answer cannot be read", readAt };
}

export async function readMergeReview(read: HostReviewRead, asked: MergeReviewsInput["pullRequests"][number], signal: AbortSignal) {
  const answer = await readMergeReviews(read, [asked], signal);
  return "reason" in answer ? answer : { value: answer.value[0]! };
}

export async function readMergeReviews(read: HostReviewRead, pullRequests: MergeReviewsInput["pullRequests"], signal: AbortSignal) {
  const answer = reviewStoreAnswer(await read({ name: "host_merge_reviews", arguments: { pullRequests } }, signal));
  if ("reason" in answer) return answer;
  const parsed = withStallSection("review-store-read", () => mergeReviewsReply.safeParse(answer.body));
  if (!parsed.success || parsed.data.length !== pullRequests.length || !parsed.data.every((item, index) => {
    const asked = pullRequests[index]!;
    return item.repository === asked.repository && item.number === asked.number && item.head === asked.head && item.targetBranch === asked.targetBranch
      && item.mergeBase === asked.mergeBase && item.baseTip === asked.baseTip;
  })) return { reason: "Review store did not identify this pull request and head" };
  return { value: parsed.data };
}

export async function readReviewedRepositories(read: HostReviewRead, signal: AbortSignal): Promise<string[]> {
  const answer = reviewStoreAnswer(await read({ name: "host_reviewed_repositories", arguments: {} }, signal));
  if ("reason" in answer) throw new Error(answer.reason);
  if (!Array.isArray(answer.body) || !answer.body.every((entry: unknown) => typeof entry === "string")) {
    throw new Error("Review store did not return its repositories");
  }
  return answer.body;
}

type TokensSnapshot = SourceSnapshot<"review-tokens">;

function tokensAnswer(answer: HostReviewResult): TokensSnapshot | string {
  const stored = reviewStoreAnswer(answer);
  if ("reason" in stored) return stored.reason;
  const snapshot = withStallSection("review-store-read", () => sourceSnapshotSchemas["review-tokens"].safeParse((stored.body as { tokens?: unknown } | null | undefined)?.tokens));
  return snapshot.success ? snapshot.data : "the answer cannot be read";
}

/** Asks for the review tokens of merged pull requests, one batch after the other. A failed batch keeps what `previous` says about its pull requests. */
export async function readReviewTokens(read: HostReviewRead, asked: NonNullable<ReviewsInput["tokens"]>, previous: TokensSnapshot | null, signal: AbortSignal, now: () => Date,
  firstName: (repository: string) => string = (repository) => repository): Promise<RefreshResult<"review-tokens">> {
  const good: TokensSnapshot[] = [];
  let failure: string | undefined;
  for (let start = 0; start < asked.pullRequests.length && !signal.aborted; start += REVIEW_TOKENS_BATCH) {
    const tokens = { pullRequests: asked.pullRequests.slice(start, start + REVIEW_TOKENS_BATCH), since: asked.since };
    const answer = tokensAnswer(await read({ name: "host_reviews", arguments: { pullRequests: [], tickets: [], tokens } }));
    if (typeof answer === "string") failure ??= answer;
    else good.push(answer);
  }
  const readAt = now().toISOString();
  if (good.length === 0) return { outcome: "failed", failure: failure ?? "stopped", readAt };
  const kept = [...failure === undefined || previous === null ? [] : [previous], ...good];
  const filed = ({ repository, number }: Readonly<{ repository: string; number: number }>) => pullKey({ repository: firstName(repository), number });
  const answers = new Map(kept.flatMap(({ pullRequests }) => pullRequests.map((counts) => [filed(counts), counts])));
  // Batches of one repository each count its unnamed rounds, so they are kept by repository and never added up.
  const unnamed = new Map(kept.flatMap(({ unnamedRounds }) => unnamedRounds.map((entry) => [firstName(entry.repository).toLowerCase(), entry])));
  return { outcome: "read", readAt, sourceChangedAt: null, snapshot: { pullRequests: asked.pullRequests.flatMap((pull) => {
    // A kept count may be under another spelling, and its readers look for the asked one.
    const counts = answers.get(filed(pull));
    return counts === undefined ? [] : [{ ...counts, repository: pull.repository }];
  }),
    unnamedRounds: [...unnamed.values()], ...failure === undefined ? {} : { failure } } };
}
