/*
 * Routes corpus writes and formats their replies the same way on either machine.
 */
import {matchDocKind} from "@cairn/core";
import {prependTopicWarning} from "./topic-warning.ts";
import {sanitizeFilesystemRefusalMessage, sanitizeFilesystemRefusalValue} from "./errors.ts";
import type {KnowledgeNameReceipt, KnowledgeRecordReceipt} from "@cairn/contract/fleet";

export type CorpusWriteToolName = "aidb_write" | "aidb_update" | "aidb_propose_topic" | "create_handoff" | "knowledge_record" | "knowledge_name_topic";

/** What the canonical machine's publisher reported for a forwarded write. */
export interface ForwardedWrite {
	readonly stagedRelativePath: string;
	readonly promotesTo: string;
	readonly bytesWritten: number;
	readonly contentSha256: string;
	readonly topicWarning?: string;
	readonly baseSha256?: string;
	readonly inPlace?: boolean;
	readonly indexPath?: string;
	readonly supersedes?: string | null;
}

export type ForwardOutcome =
	| {readonly outcome: "local"}
	| {readonly outcome: "written"; readonly written: ForwardedWrite; readonly reply: Record<string, unknown>}
	| {readonly outcome: "knowledge-recorded"; readonly receipt: KnowledgeRecordReceipt; readonly reply: Record<string, unknown>}
	| {readonly outcome: "knowledge-topic-named"; readonly receipt: KnowledgeNameReceipt; readonly reply: Record<string, unknown>}
	| {
			readonly outcome: "failed";
			readonly code: string;
			readonly message: string;
			readonly refusal?: string;
			readonly reply?: Record<string, unknown>;
	  };

/** Called with a write tool's parsed arguments; "local" runs the publisher on this machine. */
export type ForwardWrite = (
	tool: CorpusWriteToolName,
	args: Readonly<Record<string, unknown>>,
) => Promise<ForwardOutcome>;

export function writeSuccessText(result: {
	stagedRelativePath: string;
	bytesWritten: number;
	promotesTo: string;
	contentSha256: string;
	topicWarning?: string | undefined;
}): string {
	const successText = result.stagedRelativePath === result.promotesTo
		? `Published to ${result.promotesTo} (${result.bytesWritten} bytes). sha256=${result.contentSha256}.`
		: `Staged to ${result.stagedRelativePath} (${result.bytesWritten} bytes). ` +
		`Promote to ${result.promotesTo} to make it live. sha256=${result.contentSha256}.`;
	return prependTopicWarning(result.topicWarning, successText);
}

/** A staged path always sits under `_inbox/`; an update that names any other path wrote the live file. */
export function isLiveUpdate(result: {stagedRelativePath: string}): boolean {
	return !result.stagedRelativePath.startsWith("_inbox/");
}

export function updateSuccessText(result: {
	inPlace: boolean;
	stagedRelativePath: string;
	bytesWritten: number;
	promotesTo: string;
	baseSha256: string;
	contentSha256: string;
	topicWarning?: string | undefined;
}): string {
	if (isLiveUpdate(result)) {
		const label = matchDocKind(result.promotesTo)?.id === "handoff" ? "Handoff updated" : "Updated";
		return prependTopicWarning(result.topicWarning,
			`${label} live at ${result.promotesTo} (${result.bytesWritten} bytes). sha256=${result.contentSha256}. base_sha256=${result.baseSha256}.`);
	}
	const successText = result.inPlace
		? `Edited staged doc ${result.stagedRelativePath} in place (${result.bytesWritten} bytes). It remains in the Inbox quarantine for review; promote to apply it (or discard).`
		: `Staged update to ${result.stagedRelativePath} (${result.bytesWritten} bytes), ` +
			`replacing live ${result.promotesTo}. Review the diff in the in-app Inbox and ` +
			`promote to apply it (or discard). base_sha256=${result.baseSha256}.`;
	return prependTopicWarning(result.topicWarning, successText);
}

export function topicProposalSuccessText(result: {
	stagedRelativePath: string; bytesWritten: number; promotesTo: string; contentSha256: string; topicWarning?: string | undefined;
}): string {
	if (result.stagedRelativePath === result.promotesTo) {
		const warning = result.topicWarning === undefined ? "" : `${result.topicWarning}\n\n`;
		return `${warning}Published topic to ${result.promotesTo} (${result.bytesWritten} bytes). sha256=${result.contentSha256}.`;
	}
	return prependTopicWarning(result.topicWarning,
		`Staged new-topic proposal to ${result.stagedRelativePath} (${result.bytesWritten} bytes). ` +
		`Promote it in the Inbox to mint ${result.promotesTo} (or discard).`);
}

export function handoffSuccessText(
	result: {promotesTo: string; bytesWritten: number; supersedes: string | null; indexPath: string; contentSha256: string},
	scope: string,
): string {
	const chain = result.supersedes === null ? "first in its chain" : `superseding ${result.supersedes}`;
	return (
		`Published handoff LIVE to ${result.promotesTo} (${result.bytesWritten} bytes, ${chain}). ` +
		`Repointed ${result.indexPath} head for scope "${scope}". sha256=${result.contentSha256}.`
	);
}

/** The tool result for a forwarded write: the local write's text, plus the wire reply as structured content. */
export function forwardedToolResult(
	outcome: Exclude<ForwardOutcome, {outcome: "local"}>,
	successText: (written: ForwardedWrite) => string,
): {
	isError?: true;
	content: [{type: "text"; text: string}];
	structuredContent: Record<string, unknown>;
} {
	if (outcome.outcome === "written") {
		return {
			content: [{type: "text" as const, text: successText(outcome.written)}],
			structuredContent: outcome.reply,
		};
	}
	if (outcome.outcome === "knowledge-recorded" || outcome.outcome === "knowledge-topic-named") {
		return {content: [{type: "text", text: JSON.stringify(outcome.receipt)}], structuredContent: outcome.reply};
	}
	const label = outcome.refusal === undefined ? outcome.code : `${outcome.code}: ${outcome.refusal}`;
	const message = sanitizeFilesystemRefusalMessage(outcome.message);
	const reply = outcome.reply ?? {code: outcome.code, message};
	const {operationId, ...refusal} = reply;
	const structuredContent = {
		...sanitizeFilesystemRefusalValue(refusal) as Record<string, unknown>,
		...("operationId" in reply ? {operationId} : {}),
	};
	return {
		isError: true,
		content: [{type: "text" as const, text: `[${label}] ${message}`}],
		structuredContent,
	};
}
