// Who publishes workflow builds and when a build may reach the page; Node built-ins only, so a checkout
// with no node_modules can select a build.
import { BUILD_UPLOADER } from "../packages/contract/src/config-values.ts";

/** Only files this workflow uploads count: it publishes with the workflow's GITHUB_TOKEN. */
export const WORKFLOW_AUTHOR = BUILD_UPLOADER;

export const COMPARISONS = ["ahead", "behind", "identical", "diverged"] as const;
export type Comparison = typeof COMPARISONS[number];
export type PageStep = "deploy" | "not on main" | "already current" | "not newer than the page";

/** `onMain` compares main to the build, `againstPage` compares the page's build to this one (absent before the first deploy). */
export function pageStep(onMain: Comparison, againstPage: Comparison | undefined): PageStep {
  if (onMain !== "behind" && onMain !== "identical") return "not on main";
  if (againstPage === undefined || againstPage === "ahead") return "deploy";
  return againstPage === "identical" ? "already current" : "not newer than the page";
}
