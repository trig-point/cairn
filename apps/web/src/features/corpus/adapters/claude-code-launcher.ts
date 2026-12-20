import type { TypeSuffix } from "../core/index.ts";
import type { PreTicketStatus } from "./status-store.ts";
type LaunchVariant = "plan-in-repo" | "doc-in-aidb" | "ticket-row" | "topic-launch";
export interface LaunchContext {
	variant: LaunchVariant;
	cwd: string;
	docAbsolutePath?: string | undefined;
	ticketKey?: string | undefined;
	ticketSummary?: string | undefined;
	ticketDescription?: string | undefined;
	suffix?: TypeSuffix | undefined;
	status?: PreTicketStatus | undefined;
	branchName?: string | undefined;
	topicTitle?: string | undefined;
	attachedDocs?: string[] | undefined;
}
export interface LaunchPlan {
	cwd: string;
	prompt: string;
}
function contextVerb(suffix?: TypeSuffix, status?: PreTicketStatus): string {
	if (status) return `help me with its ${status.toLowerCase()} work`;
	if (suffix) return `help me work on this ${suffix}`;
	return "work through it with me";
}
function buildPrompt(context: LaunchContext): string {
	switch (context.variant) {
		case "plan-in-repo":
		case "doc-in-aidb":
			return [
				`I'm working on ${context.docAbsolutePath}. Read it and ${contextVerb(context.suffix, context.status)}.`,
				context.ticketKey ? ` Related Jira ticket: ${context.ticketKey}.` : "",
				context.branchName
					? ` Branch ${context.branchName} exists in this repo for this ticket - checkout when appropriate.`
					: "",
			].join("");
		case "ticket-row":
			return [
				`Implement Jira ticket ${context.ticketKey}: ${context.ticketSummary}.`,
				context.docAbsolutePath ? ` Linked doc: ${context.docAbsolutePath}.` : "",
				context.ticketDescription ? `\n\nDescription:\n\n${context.ticketDescription}` : "",
			].join("");
		case "topic-launch":
			return [
				`Context docs for topic${context.topicTitle ? ` "${context.topicTitle}"` : ""}:`,
				(context.attachedDocs ?? []).map((documentPath) => `- ${documentPath}`).join("\n"),
				"",
				"Continue working on this topic.",
			].join("\n");
	}
}
export function buildLaunchPlan(context: LaunchContext): LaunchPlan {
	return { cwd: context.cwd, prompt: buildPrompt(context) };
}
