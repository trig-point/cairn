export type ReviewRoundReceipt = Readonly<{
  version: 1;
  repository: string;
  pr: number;
  round: number;
  checkpoint: number;
  askId: string;
  answeredAt: number;
}>;

export type ReviewRoundWrite = Readonly<{ destination: string; receipt: ReviewRoundReceipt }>;
export type ReviewRoundWriteResult =
  | Readonly<{ state: "saved" | "not-saved" | "unconfirmed"; reason?: never }>
  | Readonly<{ state: "not-saved" | "unconfirmed"; reason: "sync-token-directory"; directoryLevel: number }>
  | Readonly<{ state: "not-saved"; reason: "check-token-directory-config" | "use-owned-private-token-directory" }>;

export function receiptTuple(receipt: ReviewRoundReceipt): readonly number[] {
  return [receipt.checkpoint, receipt.round, receipt.answeredAt];
}

export function reviewRoundObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function integer(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function parseReviewRoundReceipt(value: unknown): ReviewRoundReceipt | undefined {
  const record = reviewRoundObject(value);
  if (record === undefined || Object.keys(record).length !== 7) return undefined;
  const { version, repository, pr, round, checkpoint, askId, answeredAt } = record;
  if (version !== 1 || typeof repository !== "string" || !/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/[a-z0-9_.-]{1,100}$/u.test(repository)
    || !integer(pr, 1) || !integer(round, 1) || !integer(checkpoint, 0, 8.64e15)
    || typeof askId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(askId)
    || !integer(answeredAt, checkpoint + 1, 8.64e15)) return undefined;
  return { version, repository, pr, round, checkpoint, askId, answeredAt };
}

export function validReviewRoundAnswer(receipt: ReviewRoundReceipt, now: number): boolean {
  return Number.isFinite(now) && receipt.answeredAt <= now + 60_000 && now - receipt.answeredAt <= 86_400_000;
}
