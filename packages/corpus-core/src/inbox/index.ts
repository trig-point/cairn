/*
 * The inbox operations as one browser-safe entry point (CAI-1902). The desktop webview imports this
 * module directly, so nothing reachable from here may import a Node builtin or the rest of
 * corpus-core; inbox-browser-safe.test.ts walks the graph and fails on the first one that does.
 */
export {
	applyProposedStatus,
	applyProposedTopics,
	detectWipe,
	discardInboxEntry,
	markPromotedTrust,
	PromoteCollisionError,
	promoteInboxEntry,
	PromoteStaleError,
	PromoteWipeError,
	stripStagingControlKeys,
} from "./inbox-actions.ts";
export type {
	PromoteInboxOptions,
	PromoteResult,
	ProposedStatusTarget,
	ResearchPromotionOverrideInput,
	ResearchPromotionOverrideTarget,
	StatusApplyOutcome,
	TopicApplyOutcome,
} from "./inbox-actions.ts";
export {PromoteSecretDetectedError, PromoteSecretScanFailedError} from "./promotion-secret-scan.ts";
export type {PromotionSecretFinding, PromotionSecretScanner} from "./promotion-secret-scan.ts";
export {inboxDiffRows} from "./inbox-diff.ts";
export type {InboxDiffRow} from "./inbox-diff.ts";
export {isInboxPath, parseInboxEntry, promotesToPath} from "./inbox-parser.ts";
export type {InboxEntry, PathFlavor} from "./inbox-parser.ts";
export {ResearchStoreAbsentError} from "./research-promotion-gate.ts";
export type * from "./research-promotion-gate.ts";
export type {StorageAdapter} from "./storage-adapter.ts";
