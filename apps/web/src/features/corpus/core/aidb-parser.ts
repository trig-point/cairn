export type TypeSuffix =
	| "plan"
	| "notes"
	| "investigation"
	| "analysis"
	| "research"
	| "proposal"
	| "guide"
	| "pr-review"
	| "postmortem"
	| "runbook"
	| "logbook"
	| "orchestration-report"
	| "transcript"
	| "incident-live"
	| "none";

export interface ParsedDoc {
	path: string;
	basename: string;
	h1: string | null;
	suffix: TypeSuffix;
	jiraKeys: string[];
	mtimeMs: number;
}
