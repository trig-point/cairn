// Generated from the tables of docs/wiki by scripts/generate.mts. Do not edit.
export const CAIRN_GUIDE_TERMS: ReadonlyMap<string, readonly [does: string, page: string]> = new Map<string, readonly [string, string]>([
  ["findings-not-recorded",["The agent hasn't recorded what it decided about the findings.","reviews.md#read-the-count"]],
  ["waiting-on-run",["The lane's turn has ended and a run it started in the background is still going.","tracked-work-states.md#row-states"]],
  ["waits-for-task",["An earlier task in the plan is still open.","tracked-work-states.md#whether-a-lane-may-start"]],
  ["waits-for-event",["The ticket waits for an outside event.","tracked-work-states.md#whether-a-lane-may-start"]],
  ["waits-for-blocker",["Open Linear tickets block this one.","tracked-work-states.md#whether-a-lane-may-start"]],
  ["not-in-plan",["The ticket is in triage, and no plan on the board names it.","tracked-work-states.md#whether-a-lane-may-start"]],
  ["project-not-on-board",["No plan on the board names the ticket, and it has no project or its project is not on the board.","tracked-work-states.md#whether-a-lane-may-start"]],
  ["project-has-no-plan",["The ticket is in triage, and its project has no plan.","tracked-work-states.md#whether-a-lane-may-start"]],
  ["completed-not-merged",["The ticket is done, but its linked pull requests do not show that the work was merged.","tracked-work-states.md#delivery-stages"]],
  ["done-without-pr",["The ticket is done, and Linear lists no pull request for it.","tracked-work-states.md#delivery-stages"]],
]);
