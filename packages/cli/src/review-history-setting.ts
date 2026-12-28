import { existsSync } from "node:fs";
import { checkReviewHistory, resolveReviewStorePath } from "@cairn/review-store";
import type { CairnConfigInput } from "@cairn/contract/config";

/** Where the connector service looks. The shell's CAIRN_REVIEW_DB doesn't reach that service. */
export const hostReviewHistoryPath = (home: string): string => resolveReviewStorePath({}, home);

/** Why this build can't keep reviews in the file; undefined when it can. */
export function reviewHistoryProblem(databasePath: string): string | undefined {
  if (!existsSync(databasePath)) return `${databasePath} is missing`;
  try { checkReviewHistory(databasePath); return undefined; }
  catch (error) { return `Cairn can't use ${databasePath} (${error instanceof Error ? error.message : String(error)})`; }
}

/** The setting for a host that has none, once its database exists. */
export function hostReviewHistory(nodeId: string, home: string): CairnConfigInput["reviewHistory"] {
  const databasePath = hostReviewHistoryPath(home);
  return reviewHistoryProblem(databasePath) === undefined ? { dataHostNodeId: nodeId, databasePath, serveOnDataHost: true } : undefined;
}
