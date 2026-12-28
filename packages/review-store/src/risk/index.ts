import type { DiffFacts } from "./diff-facts.ts";
import { readPullFiles, type GitHubRequest, type PullMissing, type PullTarget } from "./read-pull.ts";
import type { RiskFacts } from "./score.ts";
import { scorePull, type RoundHistory } from "./score-pull.ts";

export { assessReview } from "./assess.ts";
export type { Assessment } from "./assess.ts";
export { riskCausePasses } from "./daily.ts";
export { decideReview, RISK_RULES } from "./decide.ts";
export type { DecideInput, ReviewDecision, ReviewedFile, ReviewLevel, ReviewReason } from "./decide.ts";
export { generalRiskEntries, parseRiskMap } from "./risk-map.ts";
export type { RiskMap, RiskMapEntry } from "./risk-map.ts";
export { readPullFiles } from "./read-pull.ts";
export type { GitHubRequest, PullMissing, PullReading, PullTarget } from "./read-pull.ts";
export { parseRiskModel, riskScore, SCORE_VERSION } from "./score.ts";
export { botRound } from "./answers.ts";
export type { RiskAnswerKey, StoredRiskAnswer } from "./answers.ts";
export type { RoundHistory } from "./score-pull.ts";
export type { RiskFacts, RiskModel } from "./score.ts";
export type { DiffFacts } from "./diff-facts.ts";
export { PRODUCED } from "./diff-facts.ts";

export type RiskReading =
  | Readonly<{ read: true; headSha: string; facts: RiskFacts & Pick<DiffFacts, "linesNotCounted">; score: number }>
  | Readonly<{ read: false; missing: PullMissing; cause?: unknown }>
  | Readonly<{ read: false; missing: "store"; cause: unknown }>;

/** `at` is the scoring time: only rounds recorded before it are counted. */
export async function readRisk(
  target: PullTarget & Readonly<{
    at: string;
    /** Names this repository's rounds were recorded under before. */
    earlierNames?: readonly string[];
  }>,
  request: GitHubRequest,
  history: RoundHistory,
): Promise<RiskReading> {
  if (Number.isNaN(Date.parse(target.at))) return { read: false, missing: "target" };
  const pull = await readPullFiles(target, request);
  if (!pull.read) return pull;
  const scored = scorePull(pull, target, history);
  if (!scored.read) return scored;
  const { read, facts, score } = scored;
  return { read, headSha: pull.headSha, facts, score };
}
