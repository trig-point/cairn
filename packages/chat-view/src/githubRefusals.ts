import type { GitHubLookupRefusal } from "@cairn/contract";

import type { HoverAnswer } from "./hoverSubject.ts";

const REFUSALS: Readonly<Record<Exclude<GitHubLookupRefusal, "not-found">, string>> = {
  unavailable: "GitHub lookup is not available",
  "not-connected": "Cairn does not know this repository",
  "no-access": "No access to this repository",
  quota: "The GitHub limit is used up",
  failed: "GitHub did not answer",
};
// These say there is nothing there to read, so facts read earlier are no longer shown.
const DROPS_FACTS: ReadonlySet<GitHubLookupRefusal> = new Set(["not-connected", "no-access", "not-found"]);

export function githubRefusal(reason: GitHubLookupRefusal, noun: "pull request" | "commit"): HoverAnswer {
  const problem = reason === "not-found" ? `GitHub does not have this ${noun}` : REFUSALS[reason];
  return { outcome: "refused", problem, dropsFacts: DROPS_FACTS.has(reason) };
}
