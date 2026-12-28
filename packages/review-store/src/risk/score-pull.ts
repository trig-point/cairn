import type { ReviewHistory } from "../types.ts";
import { diffFacts } from "./diff-facts.ts";
import { historyFacts } from "./history-facts.ts";
import type { PullReading } from "./read-pull.ts";
import { riskScore } from "./score.ts";

export type RoundHistory = Pick<ReviewHistory, "readTransaction">;

/** The facts and score of files already read; `at` must be a readable time. */
export function scorePull(
  pull: Extract<PullReading, { read: true }>,
  target: Readonly<{ repository: string; at: string; earlierNames?: readonly string[] }>,
  history: RoundHistory,
) {
  try {
    const { recentRound, unstored, ...recorded } = history.readTransaction((read) => historyFacts(read, {
      repository: target.repository, earlierNames: target.earlierNames ?? [], headSha: pull.headSha, pr: pull.pr,
      at: Date.parse(target.at),
    }, pull.files));
    const facts = { ...diffFacts(pull.files), ...recorded };
    return { read: true as const, facts, score: riskScore(facts), recentRound, unstored };
  } catch (error) {
    return { read: false as const, missing: "store" as const, cause: error };
  }
}
