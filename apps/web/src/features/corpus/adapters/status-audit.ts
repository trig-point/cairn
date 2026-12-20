import type { PreTicketStatus } from "../core/index.ts";

export type SourceTag =
	| "manual:aidb-row"
	| "manual:settings"
	| "manual:promote-banner"
	| "manual:promote-pipeline"
	| "manual:ticket-row"
	| "manual:command-palette"
	| "manual:keyboard"
	| "manual:topic-launch"
	| "manual:unknown"
	| "link:promote"
	| "link:demote"
	| "link:remove"
	| "migration:v2"
	| `automation:${string}`;
export interface AuditEntry {
	timestamp: string;
	path: string;
	before: PreTicketStatus | null;
	after: PreTicketStatus | null;
	source: SourceTag;
	note?: string;
	ticketKey?: string;
}
