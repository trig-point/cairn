import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {corpusInboxCapturedFrames} from "../src/features/corpus/inbox-captured-frames.ts";
import type {CorpusInboxEntry} from "../src/features/corpus/inbox-state.ts";
import {
  promoteResultFromReply,
  selectPromotionNotices,
  type PromoteInboxResult,
} from "../src/features/corpus/promotion-notices.ts";

const baseResult: PromoteInboxResult = {
	dest: "/corpus/report.md",
	stagedCleanupFailed: false,
	lockReleaseFailed: false,
	proposalsReported: true,
	topicsApplied: [],
	topicsSkipped: [],
	topicsFailed: [],
	statusApplied: null,
	statusCleared: false,
};

void describe("selectPromotionNotices", () => {
	void it("returns both cleanup warnings when staged removal and lock release fail", () => {
		const notices = selectPromotionNotices(
			{...baseResult, stagedCleanupFailed: true, lockReleaseFailed: true},
		);

		assert.equal(notices.length, 2);
		assert.ok(notices.some((notice) => notice.tone === "warning" && notice.text === "Promoted to report.md, but the staged copy could not be removed. Discard it manually."));
		assert.ok(notices.some((notice) => notice.tone === "warning" && notice.text === "Promoted to report.md, but the corpus write lock could not be released; restart the app to clear it."));
	});
});

function capturedPromoted(name: string) {
	const frame = corpusInboxCapturedFrames[name];
	assert.ok(frame?.type === "corpus.promoted");
	return frame;
}

void describe("promoteResultFromReply", () => {
	void it("maps a reported proposal outcome from a captured reply", () => {
		assert.deepEqual(promoteResultFromReply(capturedPromoted("promotedAppliedProposals")), {
			dest: "_global/personal/cairn/2026-09-27-cai-2086-proposals-smoke.md",
			stagedCleanupFailed: false,
			lockReleaseFailed: false,
			proposalsReported: true,
			topicsApplied: ["cairn-web"],
			topicsSkipped: ["retired-topic"],
			topicsFailed: [],
			statusApplied: "Reference",
			statusCleared: false,
		});
	});

	void it("marks a reply with no proposal outcome as unreported rather than as nothing applied", () => {
		const result = promoteResultFromReply(capturedPromoted("promotedWithProposals"));
		assert.equal(result.proposalsReported, false);
	});
});

void describe("proposal notices", () => {

	const listing = corpusInboxCapturedFrames.listing;
	const entries: readonly CorpusInboxEntry[] = listing?.type === "corpus.inbox.listing" ? listing.entries : [];
	const proposingEntry = entries.find((entry) => entry.proposedTopics.length > 0);
	const quietEntry = entries.find((entry) => entry.proposedTopics.length === 0 && entry.proposedStatus === null && !entry.clearProposedStatus);
	assert.ok(proposingEntry !== undefined && quietEntry !== undefined);
});
