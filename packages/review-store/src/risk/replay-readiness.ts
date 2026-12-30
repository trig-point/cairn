import type { DatabaseSync } from "node:sqlite";
import { requiredReviewLevel, type MergeReviewsInput } from "@cairn/contract/review-history-tools";
import type { ReviewCompany } from "@cairn/contract/review-panel";
import { readMergeReviews } from "../repair-checks.ts";
import { readRiskAnswers, repositorySpelling } from "./answers.ts";

type Merge = MergeReviewsInput["pullRequests"][number] & Readonly<{ mergedAt: string }>;
const sizeRank = (size: string) => size === "full" ? 2 : size === "quick" ? 1 : 0;

/** Replays only evidence the store held at each merge. The caller opens the copy read-only. */
export function replayReadiness(database: DatabaseSync, merges: readonly Merge[], requiredCompanies: readonly ReviewCompany[] = []) {
  const risks = readRiskAnswers(database);
  const spell = repositorySpelling(database, [...merges.map(({ repository }) => repository), ...risks.map(({ repository }) => repository)]);
  return merges.map(({ mergedAt, ...pull }) => {
    const at = Date.parse(mergedAt);
    const matching = risks.filter((entry) => spell(entry.repository) === spell(pull.repository) && entry.pr === pull.number
      && entry.commit === pull.head && (entry.base === pull.targetBranch || entry.scope === undefined && entry.base === "")
      && entry.mergeBase === pull.mergeBase);
    const eligible = matching.filter((entry) => entry.answer.fromHead !== true && Date.parse(entry.answeredAt) <= at);
    const risk = eligible.find(({ base }) => base === pull.targetBranch) ?? eligible[0];
    const need = requiredReviewLevel(risk === undefined ? undefined : { level: risk.level ?? undefined, reasons: [...risk.answer.reasons] },
      pull.mergeBase === undefined ? "historical merge base is missing" : undefined);
    const review = readMergeReviews(database, { pullRequests: [pull] }, requiredCompanies, mergedAt)[0]!;
    const basisSize = review.repair.result === "pass" && review.newerRuns.length === 0 &&
      (review.headCount.result === "passed" || review.headCount.result === "not-recorded") ? review.basis?.size : undefined;
    const headSize = review.headCount.size;
    const useBasis = sizeRank(basisSize ?? "neither") > sizeRank(headSize ?? "neither");
    const achieved = useBasis ? basisSize : headSize;
    const usableSize = useBasis ? basisSize : review.headCount.result === "passed" ? headSize : undefined;
    const unadjudicated = review.headCount.result === "findings-not-recorded" && usableSize === undefined;
    const hasEvidence = pull.mergeBase !== undefined && !unadjudicated && (need.required === "none" || achieved !== undefined);
    const delta = sizeRank(usableSize ?? "neither") - sizeRank(need.required);
    return {
      ...pull, mergedAt, required: need.required, ...(achieved && { achieved }),
      usableCount: (useBasis ? review.basis?.usableCount : review.headCount.usableCount) ?? 0,
      bucket: !hasEvidence ? "no-data" : delta === 0 ? "exact" : delta > 0 ? "oversized" : "undersized",
      evidence: [need.reason, ...risk?.answer.reasons ?? [], `head review: ${review.headCount.result}`,
        ...(review.repair.result === "not-checked" ? [`historical repair: ${review.repair.cause}`] : []),
        ...review.headCount.fullMissing ?? []],
    };
  });
}
