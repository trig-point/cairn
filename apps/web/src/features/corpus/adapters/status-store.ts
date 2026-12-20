import type { PreTicketStatus } from "../core/index.ts";
import type { SourceTag } from "./status-audit.ts";
export type { PreTicketStatus } from "../core/index.ts";
export const PRE_TICKET_PIPELINE_STATES: PreTicketStatus[] = ["Idea", "Scoping", "Investigating", "Final Review"];
export const PRE_TICKET_LIBRARY_STATES: PreTicketStatus[] = ["Reference", "Review", "Postmortem", "Guide"];
type LinkRole = "primary" | "tracks" | "mentions";
export interface TicketLink {
	key: string;
	role: LinkRole;
	addedBy: SourceTag;
}
export interface PreTicketEntry {
	status: PreTicketStatus | null;
	targetRepo?: string | undefined;
	tickets?: TicketLink[] | undefined;
	tags?: string[] | undefined;
	updatedAt: string;
}
export function getPrimaryEpic(entry: PreTicketEntry | null | undefined): string | undefined {
	return entry?.tickets?.find((ticket) => ticket.role === "primary")?.key;
}
export type StatusMap = Record<string, PreTicketEntry>;
export function allKnownTags(map: StatusMap): string[] {
	return [...new Set(Object.values(map).flatMap((entry) => entry.tags ?? []))].sort();
}
