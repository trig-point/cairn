import { trackedWorkSamplePage } from "@cairn/contract/tracked-work-page/testing";

export const COMPLETED_REVISION = "completed-revision-001";

export function sampleDetail(project: string) {
  const { selection } = trackedWorkSamplePage(project);
  if (selection.kind !== "project") throw new Error(`No sample project ${project}`);
  return selection.detail;
}

/** The sample project as a summary: open members only, with the counts and revisions its slices continue. */
export function summaryPage(project: string, completed = 3, associations = 3) {
  const { pullRequests, keelNotes, members, ...rest } = sampleDetail(project);
  const detail = {
    ...rest, members: members && members.filter((member) => member.category !== "completed"), notes: [], keelNotes: { notInKeel: keelNotes.notInKeel.length },
    completed: { count: completed, list: { rows: completed, revision: COMPLETED_REVISION }, latest: null },
    pullRequests: { distinct: new Set(pullRequests.map((row) => JSON.stringify(row.prRef))).size, list: { rows: associations, revision: "pull-request-revision1" } },
  };
  return { ...trackedWorkSamplePage(project), selection: { kind: "project" as const, detail } };
}
