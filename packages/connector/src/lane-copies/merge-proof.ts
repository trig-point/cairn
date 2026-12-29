import type { MergedPullRequest, MergedPullRequestsResult } from "@cairn/contract/fleet";
import type { CopyGit } from "./git.ts";
import type { LaneCopy } from "./store.ts";

export type MergedPulls = (repository: string, branches: readonly string[], signal: AbortSignal) => Promise<MergedPullRequestsResult>;
/** Fetches a pull request's head into `ref`, for a head the checkout does not have. */
export type FetchPull = (mainCheckout: string, repository: string, number: number, ref: string, signal: AbortSignal) => Promise<void>;

type Proof = Readonly<{ pull: MergedPullRequest; holds: (commit: string) => Promise<boolean> }>;

/** Git answers 1 for "no"; anything else is a failed read. */
const answered = (read: Promise<unknown>): Promise<boolean> => read.then(() => true, (error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === 1) return false;
  throw error;
});

/**
 * The merged pull request that proves this copy's work landed: made after the copy, into its base
 * branch, with every needed commit in its head.
 */
export async function mergedPullHolding(git: CopyGit, dropRef: CopyGit, copy: LaneCopy, pulls: readonly MergedPullRequest[],
  needed: readonly string[], fetchPull: FetchPull, signal: AbortSignal, report?: (line: string, error: unknown) => void): Promise<Proof | undefined> {
  const ref = `refs/cairn-copies/${copy.id}-pull`;
  const clear = async () => {
    try { await dropRef(copy.mainCheckout, ["update-ref", "-d", ref]); }
    catch (error) { report?.(`A lane copy's fetched pull request ref could not be deleted: ${ref}`, error); }
  };
  if (await answered(git(copy.mainCheckout, ["rev-parse", "--verify", "--quiet", ref]))) await clear();
  const made = Date.parse(copy.createdAt);
  for (const pull of pulls.filter(each => each.base === copy.base && Date.parse(each.createdAt) > made)) {
    // Exit 1 of this form means the object is not here.
    if (!await answered(git(copy.mainCheckout, ["rev-parse", "--verify", "--quiet", `${pull.head}^{commit}`]))) {
      try {
        await fetchPull(copy.mainCheckout, copy.repository, pull.number, ref, signal);
        // A head that moved since GitHub named it is not the merged one.
        if ((await git(copy.mainCheckout, ["rev-parse", "--verify", ref])).trim() !== pull.head) continue;
      } finally {
        await clear();
      }
    }
    const holds = (commit: string) => answered(git(copy.mainCheckout, ["merge-base", "--is-ancestor", commit, pull.head]));
    let all = true;
    for (const commit of needed) all &&= await holds(commit);
    if (all) return { pull, holds };
  }
  return undefined;
}
