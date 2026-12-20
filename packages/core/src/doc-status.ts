/*
 * @cairn/core: the pre-ticket workflow-status vocabulary (CAI-296).
 *
 * Lifted here from the app's status-store.ts so BOTH the Tauri app and the Node
 * MCP server share ONE definition: the MCP validates an agent-proposed status
 * against the same list the app writes to SQLite, with no risk of the two
 * drifting (the feature-slice boundary forbids the Node MCP importing app code).
 *
 * The app keeps its own pipeline/library groupings, `PreTicketEntry`, and the
 * `SourceTag` audit vocabulary: only the status enum itself and its membership
 * check are shared, because those are the pieces the MCP needs.
 */

/** A doc's pre-ticket workflow status. `null` (not modelled here) means promoted
 *  / Jira-tracked with no local pill; see the app's `PreTicketEntry`. */
export type PreTicketStatus =
	| "Idea"
	| "Scoping"
	| "Investigating"
	| "Final Review"
	| "Reference"
	| "Review"
	| "Postmortem"
	| "Guide";

/** Every valid pre-ticket status, in canonical order (pipeline then library).
 *  `readonly` so callers can't mutate the shared list. */
export const ALL_PRE_TICKET_STATUSES: readonly PreTicketStatus[] = [
	"Idea",
	"Scoping",
	"Investigating",
	"Final Review",
	"Reference",
	"Review",
	"Postmortem",
	"Guide",
];

/** Narrowing membership check: the single validation gate the MCP applies to an
 *  agent-proposed status before stamping, and the app re-applies at promote. */
export function isPreTicketStatus(value: string): value is PreTicketStatus {
	return (ALL_PRE_TICKET_STATUSES as readonly string[]).includes(value);
}
