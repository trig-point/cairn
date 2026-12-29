import { GITHUB_WORKFLOW_PUSH_CALLBACK_PATH } from "@cairn/contract";

let arrived: { state: string; code: string | null } | undefined;

if (typeof window !== "undefined" && window.location.pathname === GITHUB_WORKFLOW_PUSH_CALLBACK_PATH) {
  const url = new URL(window.location.href);
  arrived = { state: url.searchParams.get("state") ?? "", code: url.searchParams.get("code") };
  window.history.replaceState(window.history.state, "", url.pathname);
}

/** Keep the approval only for this page load. */
export function takeWorkflowApproval(): typeof arrived {
  const approval = arrived;
  arrived = undefined;
  return approval;
}
