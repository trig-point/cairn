import type { PageMember, ProjectDetail, SummaryDetail, TrackedWorkPage, TrackedWorkSummary } from "@cairn/contract/tracked-work-page";

import { refKey } from "./issuesBottomModel.ts";

/** A summary reads as a page whose Completed rows and PRs are not loaded yet; the sections that page them take the counts from `summary`. */
export function pageFromSummary(page: TrackedWorkPage | TrackedWorkSummary): { page: TrackedWorkPage; summary: SummaryDetail | null } {
  const { selection } = page;
  if (selection.kind !== "project" || !("completed" in selection.detail)) return { page: page as TrackedWorkPage, summary: null };
  const detail: ProjectDetail = { ...selection.detail, keelNotes: { notInKeel: [] }, pullRequests: [], notes: [] };
  return { page: { ...page, selection: { kind: "project", detail } }, summary: selection.detail };
}

/** Adds loaded completed members once each, using the slice row when the summary has no history. */
export function withCompleted(detail: ProjectDetail, loaded: readonly PageMember[]): ProjectDetail {
  if (detail.members === null || loaded.length === 0) return detail;
  const byRef = new Map(detail.members.map((member) => [refKey(member.issueRef), member]));
  for (const member of loaded) {
    const key = refKey(member.issueRef);
    if (byRef.get(key)?.classChanges === undefined) byRef.set(key, member);
  }
  return { ...detail, members: [...byRef.values()] };
}
