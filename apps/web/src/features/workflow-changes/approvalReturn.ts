import { GITHUB_WORKFLOW_PUSH_CALLBACK_PATH } from "@cairn/contract";
import { WORKFLOW_CHANGES_PAGE_PATH } from "@cairn/contract/workflow-change-view";

let arrived: { state: string; code: string | null } | undefined;

if (typeof window !== "undefined" && window.location.pathname === GITHUB_WORKFLOW_PUSH_CALLBACK_PATH) {
  const url = new URL(window.location.href);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (state !== null || code !== null) arrived = { state: state ?? "", code };
  window.history.replaceState(window.history.state, "", arrived === undefined ? WORKFLOW_CHANGES_PAGE_PATH : url.pathname);
}

/** Keep the approval only for this page load. */
export function takeWorkflowApproval(): typeof arrived {
  const approval = arrived;
  arrived = undefined;
  return approval;
}
