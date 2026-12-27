import { decideReview, type DecideInput, type ReviewDecision, type ReviewedFile } from "./decide.ts";
import { readRiskMap, readTree, readWorkflows, withModes } from "./read-repository.ts";
import { readPullFiles, type GitHubRequest, type PullTarget } from "./read-pull.ts";
import { scorePull, type RoundHistory } from "./score-pull.ts";

export type Assessment = ReviewDecision & Readonly<{
  score?: number;
  /** What failed for each unread input. */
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

/** Reads everything the rules need at the commit and its merge base, and applies them. */
export async function assessReview(
  target: PullTarget & Readonly<{ at: string }>,
  request: GitHubRequest,
  history: RoundHistory,
): Promise<Assessment> {
  const unread: Unread[] = [];
  const causes: unknown[] = [];
  const failed = (input: Unread, cause: unknown) => {
    unread.push(input);
    causes.push(cause);
  };
  const pull = Number.isNaN(Date.parse(target.at)) ? { read: false as const, missing: "target" as const }
    : await readPullFiles(target, request);
  if (!pull.read) return { ...decideReview({ files: [], unread: ["unread-change"] }), causes: ["cause" in pull ? pull.cause : pull.missing] };

  const { repository } = target;
  const baseRead = await attempt(async () => {
    if (pull.mergeBaseSha === undefined) throw new Error("The merge base is not known");
    return readTree(request, repository, pull.mergeBaseSha);
  });
  if ("cause" in baseRead) failed("map-unreadable", baseRead.cause);
  const base = "value" in baseRead ? baseRead.value : undefined;
  let files: readonly ReviewedFile[] = pull.files;
  if (base) {
    const marked = await attempt(async () => withModes(pull.files, base, await readTree(request, repository, pull.headSha)));
    if ("cause" in marked) failed("unread-change", marked.cause);
    else files = marked.value;
  }
  const mapping = base && await readRiskMap(request, repository, base);
  if (mapping && "problem" in mapping) failed(mapping.problem, mapping.cause);
  const map = mapping && "map" in mapping ? mapping.map : undefined;
  let workflows: string[] | undefined;
  if (base) {
    const read = await attempt(() => readWorkflows(request, repository, base));
    if ("cause" in read) failed("unread-workflows", read.cause);
    else workflows = read.value;
  }
  const scored = scorePull(pull, { ...target, earlierNames: map?.earlierNames ?? [] }, history);
  if (!scored.read) failed("unread-store", scored.cause);
  const known = scored.read ? { score: scored.score, recentRound: scored.recentRound } : {};
  return { ...decideReview({ files, map, workflows, unread, ...known }), ...(scored.read ? { score: scored.score } : {}), causes };
}
