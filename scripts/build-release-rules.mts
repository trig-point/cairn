// Which releases count as workflow builds and when a build may reach the page; Node built-ins only, so a checkout
// with no node_modules can select a build.
export type BuildRelease = Readonly<{ tag: string; createdAt: string; author: string }>;

/** Only releases this workflow publishes: a full-SHA build tag created with the workflow's GITHUB_TOKEN. */
export const WORKFLOW_AUTHOR = "github-actions[bot]";
export function isWorkflowBuild(release: BuildRelease): boolean {
  return /^build-[0-9a-f]{40}$/u.test(release.tag) && release.author === WORKFLOW_AUTHOR;
}

export const COMPARISONS = ["ahead", "behind", "identical", "diverged"] as const;
export type Comparison = typeof COMPARISONS[number];
export type PageStep = "deploy" | "not on main" | "already current" | "not newer than the page";

/** `onMain` compares main to the build, `againstPage` compares the page's build to this one (absent before the first deploy). */
export function pageStep(onMain: Comparison, againstPage: Comparison | undefined): PageStep {
  if (onMain !== "behind" && onMain !== "identical") return "not on main";
  if (againstPage === undefined || againstPage === "ahead") return "deploy";
  return againstPage === "identical" ? "already current" : "not newer than the page";
}
