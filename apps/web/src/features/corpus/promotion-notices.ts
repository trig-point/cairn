import type {CorpusPromotedMessage} from "@cairn/contract";
import type {CorpusInboxEntry} from "./inbox-state.ts";

export interface PromoteInboxResult {
	dest: string;
	stagedCleanupFailed: boolean;
	lockReleaseFailed: boolean;
	/** False when the plane predates applying proposals and so reported nothing about them. */
	proposalsReported: boolean;
	topicsApplied: string[];
	topicsSkipped: string[];
	/** Live topics whose membership write failed after the document landed. */
	topicsFailed: string[];
	statusApplied: string | null;
	statusCleared: boolean;
}

export function promoteResultFromReply(reply: CorpusPromotedMessage): PromoteInboxResult {
	const {proposals} = reply;
	return {
		dest: reply.promotesTo,
		stagedCleanupFailed: reply.stagedCleanupFailed,
		lockReleaseFailed: reply.lockReleaseFailed,
		proposalsReported: proposals !== undefined,
		topicsApplied: [...(proposals?.topicsApplied ?? [])],
		topicsSkipped: [...(proposals?.topicsSkipped ?? [])],
		topicsFailed: [...(proposals?.topicsFailed ?? [])],
		statusApplied: proposals?.statusApplied ?? null,
		statusCleared: proposals?.statusCleared ?? false,
	};
}

export interface PromotionNotice {
	tone: "success" | "warning";
	text: string;
}

export function selectPromotionNotices(
	result: PromoteInboxResult,
): PromotionNotice[] {
	const name = result.dest.slice(result.dest.lastIndexOf("/") + 1);
	const topicsNote =
		result.topicsApplied.length > 0
			? ` Added to topic${result.topicsApplied.length === 1 ? "" : "s"}: ${result.topicsApplied.join(", ")}.`
			: "";
	const statusNote = result.statusApplied
		? ` Status set to ${result.statusApplied}.`
		: result.statusCleared
			? " Status cleared."
			: "";
	const notices: PromotionNotice[] = [];

	if (result.stagedCleanupFailed) {
		notices.push({
			tone: "warning",
			text: `Promoted to ${name}, but the staged copy could not be removed. Discard it manually.${topicsNote}${statusNote}`,
		});
	}
	if (!result.stagedCleanupFailed) {
		notices.push({tone: "success", text: `Promoted to ${name}.${topicsNote}${statusNote}`});
	}

	if (result.lockReleaseFailed) {
		notices.push({
			tone: "warning",
			text: `Promoted to ${name}, but the corpus write lock could not be released; restart the app to clear it.`,
		});
	}

	if (result.topicsSkipped.length > 0) {
		notices.push({
			tone: "warning",
			text: `Topic assignment skipped for: ${result.topicsSkipped.join(", ")} (no live topic by that name); add manually if wanted.`,
		});
	}

	if (result.topicsFailed.length > 0) {
		notices.push({
			tone: "warning",
			text: `Promoted to ${name}, but adding it to ${result.topicsFailed.join(", ")} failed; add it manually.`,
		});
	}

	return notices;
}

/** A plane older than the proposal report says nothing, so an entry that proposed something cannot be confirmed. */
export function selectUnreportedProposalNotice(
	result: PromoteInboxResult,
	entry: CorpusInboxEntry,
): PromotionNotice | null {
	if (result.proposalsReported) return null;
	if (entry.proposedTopics.length === 0 && entry.proposedStatus === null && !entry.clearProposedStatus) return null;
	return {tone: "warning", text: "The plane did not report whether topic and status proposals were applied; check the document"};
}
