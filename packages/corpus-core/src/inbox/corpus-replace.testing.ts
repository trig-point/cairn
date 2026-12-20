/*
 * A corpus document replacer for tests, and ONLY for tests (CAI-278). Nothing imports this outside a
 * `.test.ts` file; production uses the desktop host command (`apps/tauri/src/integrations/corpus-replace.ts`)
 * or the publisher's locked Node replacer (`inbox-publisher.ts`).
 *
 * It really compares and really writes, against the same file map the recording storage adapter uses,
 * so a test can land a competing write through `beforeCompare` and watch the comparison refuse. What it
 * does NOT model is exclusion: that is a property of SQLite across real processes, measured in
 * packages/corpus-core/src/corpus-write-lock-node.test.ts and in the Rust host's tests.
 */
import {
	canonicalCorpusResource,
	corpusContentSha256,
	CorpusWriteLockError,
	type CorpusDocumentReplacer,
	type CorpusReplaceOutcome,
} from "@cairn/core";

export interface RecordingCorpusDocumentReplacer extends CorpusDocumentReplacer {
	/** Every call in order, so a test can pin what the writer did and in which sequence. */
	readonly events: string[];
	/** Set to make the next replace throw, standing in for a refusal the host reports. */
	refuseWith: CorpusWriteLockError | null;
	/** Runs under simulated ownership, immediately before the comparison. */
	beforeCompare: (() => void) | null;
	/** Set to report a completed write whose coordinator could not be handed back. */
	releaseError: string | null;
}

export function recordingCorpusDocumentReplacer(
	files: Map<string, string>,
	events: string[] = [],
): RecordingCorpusDocumentReplacer {
	const replacer: RecordingCorpusDocumentReplacer = {
		events,
		refuseWith: null,
		beforeCompare: null,
		releaseError: null,
		async replace(root, rootRelativePath, expectedSha256, nextContent): Promise<CorpusReplaceOutcome> {
			const resource = canonicalCorpusResource(rootRelativePath);
			if (replacer.refuseWith) {
				events.push(`refused:${resource}`);
				throw replacer.refuseWith;
			}
			replacer.beforeCompare?.();
			const absolutePath = `${root.replace(/\/+$/, "")}/${resource}`;
			const live = files.get(absolutePath);
			const matches = live !== undefined && (await corpusContentSha256(live)) === expectedSha256;
			if (!matches) {
				events.push(`stale:${resource}`);
				return {status: "stale", resource, releaseFailed: false, releaseError: null};
			}
			files.set(absolutePath, nextContent);
			events.push(`replaced:${resource}`);
			return {
				status: "replaced",
				resource,
				releaseFailed: replacer.releaseError !== null,
				releaseError: replacer.releaseError,
			};
		},
	};
	return replacer;
}
