import { decideReview, type DecideInput, type ReviewDecision, type ReviewedFile } from "./decide.ts";
import { readRiskMap, readTree, readWorkflows, withModes, type Tree } from "./read-repository.ts";
import { readPullFiles, type GitHubRequest, type PullMissing, type PullReading, type PullTarget } from "./read-pull.ts";
import { scorePull, type RoundHistory } from "./score-pull.ts";
import type { RiskFacts } from "./score.ts";

export type Assessment = ReviewDecision & Readonly<{
  score?: number;
  /** What the score was calculated from. */
  facts?: RiskFacts & Readonly<{ linesNotCounted: boolean; recentRound: boolean }>;
  /** Which part of the pull request could not be read. */
  missing?: PullMissing;
  /** The merge base and pull request that were read, when they were. */
  mergeBaseSha?: string;
  pr?: number;
  /** What failed for each unread input, and each stored round left out of the history. */
  causes: readonly unknown[];
}>;

type Unread = NonNullable<DecideInput["unread"]>[number];

async function attempt<Value>(work: () => Promise<Value>): Promise<{ value: Value } | { cause: unknown }> {
  try {
    return { value: await work() };
  } catch (error) {
    return { cause: error };
  }
}

type Failed = (input: Unread, cause: unknown) => void;
type Pull = Extract<PullReading, { read: true }>;

// The changed files with their modes, and the merge base's tree when it could be read.
async function readTrees(request: GitHubRequest, repository: string, pull: Pull, failed: Failed) {
  const baseRead = await attempt(async () => {
    if (pull.mergeBaseSha === undefined) throw new Error(pull.inBase ? "The commit is already in the base" : "The merge base is not known");
    return readTree(request, repository, pull.mergeBaseSha);
  });
  let files: readonly ReviewedFile[] = pull.files;
  if ("cause" in baseRead) {
    // The map and the workflows are both read from that tree.
    failed("unread-base", baseRead.cause);
    failed("unread-workflows", baseRead.cause);
    return { base: undefined, files };
  }
  const base = baseRead.value;
  const marked = await attempt(async () => withModes(pull.files, base, await readTree(request, repository, pull.headSha)));
  if ("cause" in marked) failed("unread-change", marked.cause);
  else files = marked.value;
  return { base, files };
}

async function readAtBase(request: GitHubRequest, repository: string, base: Tree, failed: Failed) {
  const mapping = await readRiskMap(request, repository, base);
  if ("problem" in mapping) failed(mapping.problem, mapping.cause);
  const read = await attempt(() => readWorkflows(request, repository, base));
  if ("cause" in read) failed("unread-workflows", read.cause);
  return { map: "map" in mapping ? mapping.map : undefined, workflows: "value" in read ? read.value : undefined };
}

/** Reads everything the rules need at the commit and its merge base, and applies them. */
export async function assessReview(
  target: PullTarget & Readonly<{ at: string }>,
  request: GitHubRequest,
  history: RoundHistory,
): Promise<Assessment> {
  const unread: Unread[] = [];
  const causes: unknown[] = [];
  const failed: Failed = (input, cause) => {
    unread.push(input);
    causes.push(cause);
  };
  const pull = Number.isNaN(Date.parse(target.at)) ? { read: false as const, missing: "target" as const }
    : await readPullFiles(target, request);
  if (!pull.read) {
    const causes = ["cause" in pull ? pull.cause : pull.missing];
    return { ...decideReview({ files: [], unread: ["unread-change"] }), missing: pull.missing, causes };
  }

  const { base, files } = await readTrees(request, target.repository, pull, failed);
  const { map, workflows } = base ? await readAtBase(request, target.repository, base, failed) : { map: undefined, workflows: undefined };
  const scored = scorePull(pull, { ...target, earlierNames: map?.earlierNames ?? [] }, history);
  if (!scored.read) failed("unread-store", scored.cause);
  else causes.push(...scored.unstored.map((key) => `Round left out, it replaces a round that is not stored: ${key}`));
  const known = scored.read ? { score: scored.score, recentRound: scored.recentRound } : {};
  return {
    ...decideReview({ files, map, workflows, unread, ...known }),
    ...(scored.read ? { score: scored.score, facts: { ...scored.facts, recentRound: scored.recentRound } } : {}),
    ...(pull.mergeBaseSha === undefined ? {} : { mergeBaseSha: pull.mergeBaseSha }),
    ...(pull.pr === undefined ? {} : { pr: pull.pr }),
    causes,
  };
}
