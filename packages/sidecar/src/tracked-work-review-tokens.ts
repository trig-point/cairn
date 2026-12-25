import type { Observation, ReviewTokenCounts } from "@cairn/contract/tracked-work";
import { NUMBER_MIN_DURATIONS, REVIEW_TOKENS_MAX_ROWS, type ReviewTokenGap, type ReviewTokenRow, type ReviewTokens, type ReviewTokensList } from "@cairn/contract/tracked-work-page";
import { REVIEW_TOKENS_INTERVAL_MS } from "./tracked-work-limits.ts";

/** A pull request that merged inside the window; `mergedAt` is null when its reads give no one merge time. */
export type MergedPull = Readonly<{ repository: string; number: number; mergedAt: string | null }>;
/** The merged pull requests of the window, and how much of the reads behind them is missing. */
export type MergedWindow = Readonly<{ start: number; merged: readonly MergedPull[]; noAccess: number; notRead: number; incomplete: boolean }>;
type TokenRead = Observation<"review-tokens">;

export const pullKey = ({ repository, number }: Readonly<{ repository: string; number: number }>): string => `${repository.toLowerCase()}#${number}`;

const confirmedTokens = (read: TokenRead) => "latest" in read && read.confirmed?.outcome === "read" ? read.confirmed : null;
const lastReadFailed = (read: TokenRead): boolean => "latest" in read && (read.latest.outcome === "failed" || confirmedTokens(read)?.snapshot.failure !== undefined);

/** The whole window is read again every hour, and at the next tick when a part failed or a merged pull request has no answer. */
export function reviewTokensDue(read: TokenRead, merged: readonly MergedPull[], now: number): boolean {
  if (merged.length === 0) return false;
  const last = confirmedTokens(read);
  if (last === null || lastReadFailed(read) || now - Date.parse(last.startedAt) >= REVIEW_TOKENS_INTERVAL_MS) return true;
  const answered = new Set(last.snapshot.pullRequests.map(pullKey));
  return merged.some((pull) => !answered.has(pullKey(pull)));
}

function gapOf({ rounds, counted, newInput }: ReviewTokenCounts): ReviewTokenGap | null {
  if (rounds === null) return "repository-not-known";
  if (rounds === 0) return "no-round";
  if (counted === 0) return "no-counts";
  return newInput === null ? "no-pool" : null;
}

function rowsOf(read: TokenRead, merged: readonly MergedPull[]): ReviewTokenRow[] {
  const answers = new Map(confirmedTokens(read)?.snapshot.pullRequests.map((counts) => [pullKey(counts), counts]));
  return merged.map(({ repository, number, mergedAt }) => {
    const counts = answers.get(pullKey({ repository, number }));
    return counts === undefined
      ? { repository, number, mergedAt, rounds: null, counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null, gap: "not-read" }
      : { ...counts, repository, mergedAt, gap: gapOf(counts) };
  });
}

/** What the reviews of the window's merged pull requests took, from the stored read only. Undefined before the review store was ever asked. */
export function reviewTokensOf(read: TokenRead, { merged, noAccess: mergeNoAccess, notRead: mergeNotRead, incomplete: mergesIncomplete }: MergedWindow, now: number): ReviewTokens | undefined {
  if (!("latest" in read)) return undefined;
  const rows = rowsOf(read, merged);
  const last = confirmedTokens(read);
  const gaps = Map.groupBy(rows, ({ gap }) => gap);
  const left = (gap: ReviewTokenGap) => gaps.get(gap)?.length ?? 0;
  const sum = (count: (row: ReviewTokenRow) => number) => rows.reduce((total, row) => total + count(row), 0);
  const measured = gaps.get(null) ?? [];
  const old = last === null || now - Date.parse(last.startedAt) > 2 * REVIEW_TOKENS_INTERVAL_MS;
  // A read that answers for none of these pull requests belongs to an earlier window.
  const current = rows.length > left("not-read") ? last : null;
  const runsCounted = sum(({ counted }) => counted);
  const shared = { measured: measured.length, total: rows.length,
    repositoryNotKnown: left("repository-not-known"), noRound: left("no-round"), noCounts: left("no-counts"), noPool: left("no-pool"), notRead: left("not-read"),
    runsCounted, runs: runsCounted + sum(({ uncounted }) => uncounted), unnamedRounds: (current?.snapshot.unnamedRounds ?? []).reduce((total, { rounds }) => total + rounds, 0),
    mergeNoAccess, mergeNotRead, incomplete: mergesIncomplete || (rows.length > 0 && (old || lastReadFailed(read) || left("not-read") > 0)), readAt: current?.readAt ?? null };
  if (measured.length >= NUMBER_MIN_DURATIONS) {
    const lacksCounts = measured.some(({ uncounted }) => uncounted > 0);
    const medianFor = (key: "newInput" | "cachedInput" | "output", atLeast = lacksCounts) => ({ median: medianOf(measured.map((row) => row[key]!)), atLeast });
    return { state: "measured", newInput: medianFor("newInput", lacksCounts || measured.some(({ withoutPool }) => withoutPool > 0)),
      cachedInput: medianFor("cachedInput"), output: medianFor("output"), ...shared };
  }
  if (rows.length === 0) return { state: shared.incomplete || mergeNoAccess + mergeNotRead > 0 ? "not-read" : "none-merged", ...shared };
  return { state: shared.notRead === rows.length ? "not-read" : "too-few", ...shared };
}

export function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((first, second) => first - second);
  return Math.round((sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2);
}

/** The pull requests behind the number, newest merge first, and how many are left out. */
export function reviewTokensList(read: TokenRead, { merged, noAccess, notRead, incomplete }: MergedWindow, now: number): ReviewTokensList {
  const mergedTime = ({ mergedAt }: ReviewTokenRow) => mergedAt === null ? 0 : Date.parse(mergedAt);
  const rows = rowsOf(read, merged).sort((first, second) => mergedTime(second) - mergedTime(first));
  return { readAt: new Date(now).toISOString(), rows: rows.slice(0, REVIEW_TOKENS_MAX_ROWS), leftOut: Math.max(0, rows.length - REVIEW_TOKENS_MAX_ROWS),
    mergesNotRead: incomplete || noAccess + notRead > 0 };
}
