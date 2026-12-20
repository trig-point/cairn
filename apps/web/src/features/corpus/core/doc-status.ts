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
