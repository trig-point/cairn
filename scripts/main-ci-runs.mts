/** The workflow whose run on main says whether a commit passed. */
export const CI_WORKFLOW = "ci.yml";

// CI on main starts from a push or from a dispatch; both count, and no other branch or event does.
const MAIN_CI_EVENTS: readonly string[] = ["push", "workflow_dispatch"];

export function isMainCiRun(run: { event: string; head_branch: string | null }): boolean {
  return run.head_branch === "main" && MAIN_CI_EVENTS.includes(run.event);
}
