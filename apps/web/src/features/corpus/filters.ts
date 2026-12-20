import type {TypeSuffix} from "./core/index.ts";
import type {PreTicketEntry} from "./adapters/status-store.ts";
import {
	PRE_TICKET_LIBRARY_STATES,
	PRE_TICKET_PIPELINE_STATES,
} from "./adapters/status-store.ts";

export type SuffixFilter = TypeSuffix | "all";

/*
 * Status buckets, not specific statuses - see aidb-hub-design-recommendations §3.
 * Per-status filtering would be too fine-grained for triage; you scan for "what
 * needs attention," not "what's at Scoping specifically."
 *
 * - pipeline:    Idea / Scoping / Investigating / Final Review
 * - promoted:    entry exists with status === null (post-Promote, pre-Jira-mirror)
 * - library:     Reference / Review / Postmortem / Guide
 * - unclassified: no entry at all
 */
export type StatusFilter =
	| "all"
	| "pipeline"
	| "promoted"
	| "library"
	| "unclassified";

export const SUFFIX_FILTERS: {value: SuffixFilter; label: string}[] = [
	{value: "all", label: "All"},
	{value: "plan", label: "Plans"},
	{value: "notes", label: "Notes"},
	{value: "investigation", label: "Investigations"},
	{value: "analysis", label: "Analyses"},
	{value: "research", label: "Research"},
	{value: "proposal", label: "Proposals"},
	{value: "guide", label: "Guides"},
	{value: "pr-review", label: "PR reviews"},
	{value: "postmortem", label: "Postmortems"},
	{value: "runbook", label: "Runbooks"},
	{value: "logbook", label: "Logbooks"},
	{value: "orchestration-report", label: "Orchestration reports"},
	{value: "transcript", label: "Transcripts"},
	{value: "incident-live", label: "Incidents"},
	{value: "none", label: "Untyped"},
];

export function entryBucket(entry: PreTicketEntry | null): Exclude<StatusFilter, "all"> {
	if (entry === null) return "unclassified";
	if (entry.status === null) return "promoted";
	if ((PRE_TICKET_PIPELINE_STATES as string[]).includes(entry.status)) return "pipeline";
	if ((PRE_TICKET_LIBRARY_STATES as string[]).includes(entry.status)) return "library";
	return "unclassified";
}
