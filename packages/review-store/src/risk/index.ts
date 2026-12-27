import type { ReviewHistory } from "../types.ts";
import { diffFacts, type DiffFacts } from "./diff-facts.ts";
import { historyFacts } from "./history-facts.ts";
import { readPullFiles, type GitHubRequest, type PullMissing, type PullTarget } from "./read-pull.ts";
import { riskScore, type RiskFacts } from "./score.ts";

export { readPullFiles } from "./read-pull.ts";
export type { GitHubRequest, PullMissing, PullReading, PullTarget } from "./read-pull.ts";
export { parseRiskModel, riskScore } from "./score.ts";
export type { RiskFacts, RiskModel } from "./score.ts";
export type { DiffFacts } from "./diff-facts.ts";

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
  history: Pick<ReviewHistory, "readTransaction">,
): Promise<RiskReading> {
  const at = Date.parse(target.at);
  if (Number.isNaN(at)) return { read: false, missing: "target" };
  const pull = await readPullFiles(target, request);
  if (!pull.read) return pull;
  let recorded: Pick<RiskFacts, "prs30" | "hot60">;
  try {
    recorded = history.readTransaction((read) =>
      historyFacts(read,
      { repository: target.repository, earlierNames: target.earlierNames ?? [], headSha: pull.headSha, pr: pull.pr, at }, pull.files));
  } catch (error) {
    return { read: false, missing: "store", cause: error };
  }
  const facts = { ...diffFacts(pull.files), ...recorded };
  return { read: true, headSha: pull.headSha, facts, score: riskScore(facts) };
}
