import {
	isPreTicketStatus,
	isValidSlug,
	parseTopic,
	readFrontmatterStatus,
	serializeTopicFile,
	setFrontmatterStatus,
	stripGateRecords,
	type CorpusDocumentReplacer,
	type PreTicketStatus,
} from "@cairn/core";
import type {InboxEntry} from "./inbox-parser.ts";
import {isKnowledgePath, KNOWLEDGE_PATH_REFUSAL} from "./knowledge-path.ts";
import {assertPromotionCandidateClean, type PromotionSecretScanner} from "./promotion-secret-scan.ts";
import {
	type ResearchAttachmentFingerprint,
	type ResearchClusterReport,
	type ResearchEvidenceReader,
	type ResearchPromotionVerdict,
} from "./research-promotion-gate.ts";
import type {StorageAdapter} from "./storage-adapter.ts";

export type WriteErrorCode =
	| "INVALID_PATH" // absolute, escaping, null byte, bad segment, not .md
	| "INVALID_FILENAME" // basename fails the kebab/charset rule
	| "INVALID_FRONTMATTER" // missing/!untrusted source/trust provenance
	| "CONVENTION_VIOLATION" // recognized doc kind, but breaks its convention rules
	| "CONTENT_TOO_LARGE" // exceeds MAX_CONTENT_BYTES
	| "SECRET_DETECTED" // token-like content, no allow_secrets override
	| "ALREADY_EXISTS" // create-only: target present
	| "STAGED_DOC_CONFLICT"
	| "SYMLINK_IN_PATH" // a path component is a symlink (escape vector)
	| "ESCAPES_INBOX" // resolved path landed outside _inbox/
	| "ESCAPES_ROOT" // CAI-276 direct-to-live publish: resolved path landed outside the AIDB root
	| "NOT_A_HANDOFF" // CAI-276 create_handoff: the doc is not a handoff kind (only handoffs go direct-to-live)
	| "STALE_INDEX" // CAI-276 create_handoff: handoffs/INDEX.md changed between read and rewrite
	| "NOT_FOUND" // C27.4 update: the live doc to edit doesn't exist
	| "PROPOSAL_ON_HANDOFF" // CAI-2554 update: a live handoff update carried topics or status, which only staged docs take
	| "HANDOFF_SUPERSEDED" // CAI-2554 update: the handoff names a successor, so it is sealed history
	| "SECTION_NOT_FOUND" // C27.4 section edit: named heading not present
	| "WOULD_DELETE_BODY" // CAI-379: replace_section on a title H1 would discard the whole document
	| "UNKNOWN_TOPIC" // CAI-294: a proposed topic slug is malformed or has no _topics/ manifest
	| "CORPUS_INCOMPLETE" // topic coverage is incomplete, so topic presence cannot be established
	| "UNKNOWN_STATUS" // CAI-296: a proposed workflow status is not a valid PreTicketStatus
	| "STATUS_CONFLICT" // CAI-296: both a status value and clear_status were passed
	| "INVALID_TOPIC_SLUG" // CAI-302: a proposed NEW-topic slug is not a canonical kebab slug
	| "INVALID_TOPIC_TITLE" // CAI-302: a proposed NEW-topic title is empty
	| "TOPIC_EXISTS" // CAI-302: proposing a slug that already exists: assign to it instead
	| "CORPUS_WRITE_REFUSED" // CAI-1754: this host and root are not the canonical pair
	| "SECRET_SCAN_FAILED"
	| "LIVE_DURABILITY_UNCONFIRMED"
	| "DURABILITY_UNCONFIRMED" // publish name exists, but the directory barrier failed
	| "PUBLISHER_ORPHANED" // parent lifetime pipe reached EOF before publish
	| "DEADLINE_EXCEEDED" // the connector's deadline ran out; nothing was written or the chain was rolled back
	| "IO_ERROR"; // unexpected fs failure

export class WriteError extends Error {
	readonly code: WriteErrorCode;
	constructor(code: WriteErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "WriteError";
		this.code = code;
	}
}

/*
 * CAI-1754 default-deny. A subclass of WriteError rather than a sibling, so the
 * refusal reaches the agent through the channel every other write rejection
 * already uses; a sibling would render as IO_ERROR and hide which check fired.
 */
export type CorpusWriteRefusalCode =
	| "NO_CANONICAL_CONFIG" // this host has no publisher config file, or it is malformed
	| "NOT_CANONICAL_HOST" // hostname does not match canonical.host
	| "ROOT_IS_SNAPSHOT" // the root resolves under <corpusHome>/snapshots/, whatever the config claims
	| "NOT_AUTHORING_ROOT" // the root is not canonical.authoringRoot
	| "SNAPSHOT_MARKER_PRESENT" // a .snapshot.json sits in the root the operator called authoring
	| "ROOT_UNRESOLVABLE" // realpath refused the root, so its identity is unproven
	| "AUTHORING_ROOT_UNRESOLVABLE" // realpath refused the configured authoring root
	| "DESTINATION_IS_SNAPSHOT" // the path about to be written resolves into the snapshot store
	| "DESTINATION_ESCAPES_AUTHORING_ROOT" // it resolves outside the authoring tree
	| "DESTINATION_UNRESOLVABLE" // no ancestor of it exists, so it cannot be placed
	| "DESTINATION_DANGLING_SYMLINK"; // a component is present but does not resolve

/** The prose each refusal carries, so two readers report one vocabulary. */
const CORPUS_WRITE_REFUSAL_REASONS: Readonly<Record<CorpusWriteRefusalCode, string>> = {
	NO_CANONICAL_CONFIG: "no canonical configuration on this host",
	NOT_CANONICAL_HOST: "host is not the canonical host",
	ROOT_IS_SNAPSHOT: "root is an installed snapshot",
	NOT_AUTHORING_ROOT: "root is not the authoring root",
	SNAPSHOT_MARKER_PRESENT: "root carries a snapshot marker",
	ROOT_UNRESOLVABLE: "root cannot be resolved",
	AUTHORING_ROOT_UNRESOLVABLE: "the configured authoring root cannot be resolved",
	DESTINATION_IS_SNAPSHOT: "the write destination is an installed snapshot",
	DESTINATION_ESCAPES_AUTHORING_ROOT: "the write destination escapes the authoring root",
	DESTINATION_UNRESOLVABLE: "the write destination cannot be resolved",
	DESTINATION_DANGLING_SYMLINK: "the write destination passes through a link that does not resolve",
};

export class CorpusWriteRefusedError extends WriteError {
	readonly reason: CorpusWriteRefusalCode;
	constructor(reason: CorpusWriteRefusalCode, detail: string) {
		super("CORPUS_WRITE_REFUSED", `${CORPUS_WRITE_REFUSAL_REASONS[reason]}: ${detail}`);
		this.name = "CorpusWriteRefusedError";
		this.reason = reason;
	}
}

/*
 * Promote / discard actions for the C27.0b Inbox review view + the C27.4 edit
 * flow.
 *
 * Promote moves a staged file out of `_inbox/` to its mirrored live-tree path
 * (`entry.promotesTo`), at which point it becomes indexable. Behavior depends on
 * `entry.op`:
 *   - `create`: NON-clobbering (Codex HIGH): `writeTextNew` (atomic O_EXCL) so a
 *     concurrently-created live doc is never silently overwritten: clean `exists`
 *     preflight for the common case AND the atomic create as the race-proof
 *     backstop; both surface `PromoteCollisionError`.
 *   - `update` (C27.4): intentionally OVERWRITES the existing live doc, but only
 *     after a base-hash stale check (the live doc must still match the
 *     `base_sha256` the edit was derived from, else `PromoteStaleError`).
 *
 * BOTH paths strip the staging-only control keys (`stripStagingControlKeys`)
 * before the live write: `inbox_topics` (CAI-294) rides staged CREATES too,
 * and none of the control keys may leak into the promoted doc.
 *
 * The provenance frontmatter the MCP stamped is carried over (it "survives
 * promotion as an audit trail" per docs/aidb-conventions.md § MCP staging).
 *
 * Ordering is write-then-remove: once the live file exists the promotion has
 * SUCCEEDED, so a failure to delete the staged copy is reported as a partial
 * success (`stagedCleanupFailed`), never a thrown error (Codex MEDIUM): that
 * avoids a "failed" report that then collides on retry while a dup lingers.
 *
 * Logic is injected with the StorageAdapter, the document replacer and the release reporter, so the
 * same code runs in the desktop webview and in the Node publisher (CAI-1902) and unit-tests without
 * either one.
 */

export class PromoteCollisionError extends Error {
	readonly destPath: string;
	constructor(destPath: string) {
		super(`a file already exists at ${destPath}; refusing to overwrite`);
		this.name = "PromoteCollisionError";
		this.destPath = destPath;
	}
}

/**
 * CAI-379: thrown when promoting an UPDATE would replace the live doc with something drastically
 * smaller: i.e. the staged "edit" is a WIPE.
 *
 * This is the guard that catches the whole class, not one trigger. It has already happened twice: a
 * 168KB plan (2026-07-04) and a 188KB scorecard (2026-07-12) were each reduced to ~1.2KB by an
 * `aidb_update` bug, and promote then cheerfully overwrote the live copy with the wreckage. AIDB has
 * no version history, not git-backed, no Time Machine, no snapshots, and the app DB stores status,
 * not bodies. A wipe is FINAL, so promote is the last place it can be stopped.
 *
 * The user can still force it (a genuine "shrink this doc to a stub" is legal, just rare), but it
 * must be a decision, not an accident.
 */
export class PromoteWipeError extends Error {
	readonly destPath: string;
	readonly liveBytes: number;
	readonly stagedBytes: number;
	constructor(destPath: string, liveBytes: number, stagedBytes: number) {
		const pct = Math.round((stagedBytes / liveBytes) * 100);
		super(
			`refusing to promote: this would replace ${destPath} (${liveBytes.toLocaleString()} bytes) ` +
				`with only ${stagedBytes.toLocaleString()} bytes: ${100 - pct}% of the document would be ` +
				`DELETED, and AIDB has no version history to restore it from. If the edit was meant to be ` +
				`additive, it is a wipe: discard it. Promote anyway only if you really do intend to ` +
				`replace the whole document.`,
		);
		this.name = "PromoteWipeError";
		this.destPath = destPath;
		this.liveBytes = liveBytes;
		this.stagedBytes = stagedBytes;
	}
}

/**
 * CAI-379: would promoting `next` over `live` destroy most of the document?
 *
 * Pure, so the threshold is testable and the promote path stays readable. Only guards docs with real
 * content (a short doc legitimately halves; a 188KB one does not). Both real incidents landed at ~0.7%
 * remaining, so 50% is deliberately generous: it exists to catch catastrophes, not to police edits.
 */
export function detectWipe(live: string, next: string): {liveBytes: number; nextBytes: number} | null {
	const liveBytes = live.length;
	const nextBytes = next.length;
	if (liveBytes < WIPE_GUARD_MIN_BYTES) return null;
	if (nextBytes >= liveBytes * WIPE_GUARD_MIN_RATIO) return null;
	return {liveBytes, nextBytes};
}

/** Docs below this are too small for a shrink to be meaningful (a stub legitimately churns). */
const WIPE_GUARD_MIN_BYTES = 2_000;
/** Keep at least this fraction of the doc, or it is a wipe rather than an edit. */
const WIPE_GUARD_MIN_RATIO = 0.5;

/** C27.4: thrown when promoting an UPDATE whose live doc changed since the
 *  edit was staged: the staged diff is against a stale base, so applying it
 *  would silently clobber the newer live edit. The user must regenerate. */
export class PromoteStaleError extends Error {
	readonly destPath: string;
	constructor(destPath: string) {
		super(
			`${destPath} changed since this update was staged; the diff is against a stale ` +
				`version. Discard this entry and regenerate the update.`,
		);
		this.name = "PromoteStaleError";
		this.destPath = destPath;
	}
}

/** Staging-plane control markers stamped by the MCP: the C27.4 update-control
 *  trio, the CAI-294 topic proposal, and the CAI-296 status proposal. Stripped
 *  from every staged doc before it lands in the live tree. */
const STAGING_CONTROL_KEYS = [
	"inbox_op",
	"updates_path",
	"base_sha256",
	"inbox_topics",
	"inbox_status",
	"inbox_status_clear",
];

/**
 * Remove the staging-control keys from a staged doc's leading `---` frontmatter
 * so they don't leak into the promoted live doc. Other provenance (source,
 * staged_at, versions, trust) is kept as the latest-edit audit trail. Pure.
 */
export function stripStagingControlKeys(content: string): string {
	if (!content.startsWith("---\n")) return content;
	const rest = content.slice(4);
	const closeIdx = rest.indexOf("\n---");
	if (closeIdx === -1) return content;
	const block = rest.slice(0, closeIdx);
	const after = rest.slice(closeIdx); // includes the leading "\n---"
	const kept = block.split("\n").filter((line) => {
		const key = line.slice(0, line.indexOf(":")).trim();
		return !STAGING_CONTROL_KEYS.includes(key);
	});
	return `---\n${kept.join("\n")}${after}`;
}

/**
 * Flip the MCP-stamped `trust: untrusted` provenance line to `trust: trusted`
 * within the leading `---` frontmatter block. The MCP always stamps
 * `untrusted` (nothing entering via the agent is trusted until a human acts);
 * promotion IS that human act, so the promoted live doc should read `trusted`.
 * Without this the field is dead weight, and a reader (e.g. Claude Desktop via
 * aidb_get) sees a long-promoted doc still labelled untrusted. Pure; only
 * touches an exact managed `trust: untrusted` line inside the frontmatter.
 */
export function markPromotedTrust(content: string): string {
	if (!content.startsWith("---\n")) return content;
	const rest = content.slice(4);
	const closeIdx = rest.indexOf("\n---");
	if (closeIdx === -1) return content;
	const block = rest.slice(0, closeIdx);
	const after = rest.slice(closeIdx); // includes the leading "\n---"
	return `---\n${block.replace(/^trust:[ \t]*untrusted[ \t]*$/m, "trust: trusted")}${after}`;
}

/** The desktop's status rules, with the result written into the promoted text instead of the app store. */
async function stampProposedStatus(
	entry: InboxEntry,
	content: string,
	nowIso: string,
): Promise<{content: string; outcome: StatusApplyOutcome}> {
	// applyProposedStatus swallows a writer's throw, so a block that cannot take a status fails here, before any write.
	if (entry.clearProposedStatus || entry.proposedStatus !== null) readFrontmatterStatus(content);
	let stamped = content;
	const outcome = await applyProposedStatus(
		entry,
		null,
		nowIso,
		(merged) => {
			stamped = setFrontmatterStatus(content, merged.status);
			return Promise.resolve();
		},
		() => {
			stamped = setFrontmatterStatus(content, null);
			return Promise.resolve();
		},
	);
	assertStatusReadsBack(stamped, outcome);
	return {content: stamped, outcome};
}

/** The report must describe the text about to be written, so any mismatch aborts before the write. */
function assertStatusReadsBack(stamped: string, outcome: StatusApplyOutcome): void {
	const written = readFrontmatterStatus(stamped);
	const agrees = outcome.cleared ? written === null : outcome.applied === null || written === outcome.applied;
	if (!agrees) {
		throw new Error(`the promoted frontmatter reads status ${String(written)}, not the status this promotion would report`);
	}
}

/** sha256 hex of a UTF-8 string: matches the MCP's `createHash("sha256")` over
 *  the same bytes, so the promote-time base-hash comparison lines up. */
async function sha256Hex(text: string): Promise<string> {
	const bytes = new TextEncoder().encode(text);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export interface PromoteResult {
	/** Absolute path the staged file was promoted to. */
	dest: string;
	/** True when the live file was written but the staged copy could not be
	 *  removed: promotion succeeded, but a stale `_inbox/` duplicate remains. */
	stagedCleanupFailed: boolean;
	/** True when the live file was written but the corpus write lock could not be handed back.
	 *  The promotion SUCCEEDED: reporting it as a failure would send the user to a retry that then
	 *  refuses as stale, leaving a promoted document beside a staged copy nothing can promote. */
	lockReleaseFailed?: boolean;
	/** Present only when the caller asked for the status to go into the frontmatter; it landed with the body. */
	status?: StatusApplyOutcome | undefined;
}

interface ResearchPromotionOverrideTargetBase {
	fingerprint: ResearchAttachmentFingerprint;
	clusters: ResearchClusterReport[];
	stagedSha256: string;
}

export type ResearchPromotionOverrideTarget = ResearchPromotionOverrideTargetBase & (
	| {verdictKind: "block"}
	| {
			verdictKind: "unavailable";
			unavailableReason: Extract<ResearchPromotionVerdict, {kind: "unavailable"}>["reason"];
	  }
);

export interface ResearchPromotionOverrideInput {
	identity: string;
	reason: string;
	expected: ResearchPromotionOverrideTarget;
}

export interface PromoteInboxOptions {
	/** Scans the exact text a promotion is about to write. A caller without one is refused. */
	secretScan: PromotionSecretScanner;
	/** The checked overwrite an `update` promotion writes through. No default: an update without one refuses. */
	replacer?: CorpusDocumentReplacer;
	/** Hosts that snapshot the staged file can commit the live write and removal together. */
	stagedWrite?: {
		content: string;
		commit: (write: () => Promise<PromoteResult>) => Promise<PromoteResult>;
		conflict: () => Error;
	};
	/** Where a landed update reports a lock that could not be handed back. */
	reportLockReleaseFailure?: (dest: string, detail: string) => void;
	allowWipe?: boolean;
	/** Write the proposed status into the promoted document's frontmatter, in the same write as the body. */
	proposedStatusInFrontmatter?: boolean;
	researchEvidenceReader?: ResearchEvidenceReader;
	verificationOverride?: ResearchPromotionOverrideInput;
	now?: () => Date;
}

/** No default replacer, so an unconfigured caller refuses rather than overwriting unchecked. */
function requireReplacer(opts: PromoteInboxOptions | undefined): CorpusDocumentReplacer {
	if (opts?.replacer === undefined) throw new Error("promoting an update requires a corpus document replacer");
	return opts.replacer;
}

function joinRoot(aidbRoot: string, rel: string): string {
	return `${aidbRoot.replace(/\/+$/, "")}/${rel}`;
}

function isAlreadyExists(e: unknown): boolean {
	return e instanceof Error && /exists/i.test(e.message);
}

/**
 * Move a staged entry to its live-tree home. Throws `PromoteCollisionError` if
 * the destination already exists; otherwise returns the dest path and whether
 * the staged copy was cleaned up.
 */
export async function promoteInboxEntry(
	storage: StorageAdapter,
	entry: InboxEntry,
	aidbRoot: string,
	/** CAI-379: set only after the user confirms a `PromoteWipeError`: a deliberate whole-doc rewrite
	 *  is legal, just rare. Never default it on; the whole point is that a wipe must be a decision. */
	opts: PromoteInboxOptions,
): Promise<PromoteResult> {
	if (isKnowledgePath(entry.promotesTo)) throw new CorpusWriteRefusedError("DESTINATION_ESCAPES_AUTHORING_ROOT", KNOWLEDGE_PATH_REFUSAL);
	const dest = joinRoot(aidbRoot, entry.promotesTo);
	const rawStaged = opts.stagedWrite?.content ?? await storage.readText(entry.path);
	if (rawStaged === null) throw new Error(`staged file no longer exists: ${entry.path}`);
	const commit = opts.stagedWrite?.commit ?? ((write) => write());

	if (entry.op === "create-topic") {
		// A topic manifest is rebuilt from parsed fields and need not be strict YAML, so it is not stripped.
		return promoteNewTopic(storage, entry, dest, rawStaged, aidbRoot, opts);
	}

	// Legacy gate records must not pad an update past the wipe guard.
	const staged = stripGateRecords(rawStaged);

	if (entry.op === "update") {
		// CAI-278: the checks below run on a snapshot read OUTSIDE the coordinator, and the host repeats
		// the hash comparison under it before writing. A promotion is a one-shot decision the user
		// already reviewed, so it never retries: a stale answer means the document moved and the diff no
		// longer applies, which is the same thing `PromoteStaleError` has always meant.
		//
		// The wipe policy stays here rather than moving into the host with the comparison. `detectWipe`
		// measures with JavaScript `string.length`, which counts UTF-16 code units despite its byte
		// labels, and a Rust byte-length port would move the boundary for any non-ASCII document.
		const live = await storage.readText(dest);
		if (live === null) {
			// The doc to update vanished, so this is stale rather than a create: the diff the user
			// reviewed no longer applies.
			throw new PromoteStaleError(dest);
		}
		const liveSha256 = await sha256Hex(live);
		if (!entry.baseSha256 || liveSha256 !== entry.baseSha256) {
			throw new PromoteStaleError(dest);
		}
		// Strip staging-only control keys, mark trusted, then overwrite the live doc.
		const stamped = await promotedContent(entry, staged, opts);
		const next = stamped.content;
		assertPromotionCandidateClean(opts.secretScan, next, entry.promotesTo, false);
		// CAI-379: the staleness check above proves the live doc has not MOVED; it says nothing about
		// whether this edit DESTROYS it. Promote is the last point at which a wipe can be stopped: after
		// this write the old bytes are gone and nothing can restore them.
		// Both sides are measured without legacy gate records, which the promoted text no longer carries.
		const wipe = opts?.allowWipe ? null : detectWipe(stripGateRecords(live), next);
		if (wipe) throw new PromoteWipeError(dest, wipe.liveBytes, wipe.nextBytes);

		return commit(async () => {
			const outcome = await requireReplacer(opts).replace(aidbRoot, entry.promotesTo, liveSha256, next);
			if (outcome.status === "stale") throw new PromoteStaleError(dest);
			if (outcome.releaseFailed) opts.reportLockReleaseFailure?.(dest, outcome.releaseError ?? "no detail");
			return {
				dest,
				stagedCleanupFailed: await removeStaged(storage, entry.path),
				lockReleaseFailed: outcome.releaseFailed,
				status: stamped.status,
			};
		});
	}

	// create: non-clobbering move into the live tree.
	// Clean fast-path collision for the common case…
	if (await storage.exists(dest)) throw new PromoteCollisionError(dest);
	const stamped = await promotedContent(entry, staged, opts);
	assertPromotionCandidateClean(opts.secretScan, stamped.content, entry.promotesTo, false);
	return commit(async () => {
		await writeNewPromotion(storage, dest, stamped.content);
		return {dest, stagedCleanupFailed: await removeStaged(storage, entry.path), status: stamped.status};
	});
}

/** The live text a promotion writes: control keys stripped, marked trusted, and the status stamped when asked. */
async function promotedContent(
	entry: InboxEntry,
	staged: string,
	opts: PromoteInboxOptions | undefined,
): Promise<{content: string; status: StatusApplyOutcome | undefined}> {
	const content = markPromotedTrust(stripStagingControlKeys(staged));
	if (opts?.proposedStatusInFrontmatter !== true) return {content, status: undefined};
	const nowIso = (opts.now ?? (() => new Date()))().toISOString();
	const stamped = await stampProposedStatus(entry, content, nowIso);
	return {content: stamped.content, status: stamped.outcome};
}

/**
 * CAI-302: mint a NEW topic from a staged `create-topic` proposal. Re-serializes
 * a clean manifest from the parsed staged file via the core topic writer: this
 * drops the MCP provenance / control keys (no stripStagingControlKeys needed) and
 * normalizes the file. Seed docs that don't exist live are dropped so the manifest
 * never carries a dangling `docs:` path. Atomic create-only: never clobbers a
 * topic that was created since the proposal was staged.
 */
async function promoteNewTopic(
	storage: StorageAdapter,
	entry: InboxEntry,
	dest: string,
	staged: string,
	aidbRoot: string,
	opts: PromoteInboxOptions,
): Promise<PromoteResult> {
	const parsed = parseTopic(dest, staged, entry.mtimeMs);
	if (parsed === null) throw new Error(`staged topic manifest is malformed: ${entry.path}`);
	const liveDocs: string[] = [];
	for (const docRel of parsed.docs) {
		if (await storage.exists(joinRoot(aidbRoot, docRel))) liveDocs.push(docRel);
	}
	const clean = serializeTopicFile({title: parsed.title, docs: liveDocs, tickets: parsed.tickets}, parsed.body);
	assertPromotionCandidateClean(opts.secretScan, clean, entry.promotesTo, true);
	if (await storage.exists(dest)) throw new PromoteCollisionError(dest);
	const commit = opts.stagedWrite?.commit ?? ((write) => write());
	return commit(async () => {
		if (opts.stagedWrite !== undefined) {
			const included = new Set(liveDocs);
			for (const docRel of parsed.docs) {
				if (await storage.exists(joinRoot(aidbRoot, docRel)) !== included.has(docRel)) throw opts.stagedWrite.conflict();
			}
		}
		await writeNewPromotion(storage, dest, clean);
		return {dest, stagedCleanupFailed: await removeStaged(storage, entry.path)};
	});
}

async function writeNewPromotion(storage: StorageAdapter, dest: string, content: string): Promise<void> {
	try {
		await storage.writeTextNew(dest, content);
	} catch (error) {
		if (isAlreadyExists(error)) throw new PromoteCollisionError(dest);
		throw error;
	}
}

/** Best-effort staged-file cleanup after a successful promote. Returns true if
 *  the live write succeeded but the staged copy couldn't be removed (a stale
 *  `_inbox/` duplicate lingers): never throws (Codex MEDIUM). */
async function removeStaged(storage: StorageAdapter, path: string): Promise<boolean> {
	try {
		await storage.remove(path);
		return false;
	} catch {
		return true;
	}
}

/** Delete a staged entry. */
export async function discardInboxEntry(storage: StorageAdapter, entry: InboxEntry): Promise<void> {
	await storage.remove(entry.path);
}

export interface TopicApplyOutcome {
	/** Slugs whose membership write landed. */
	applied: string[];
	/** Slugs skipped (non-canonical / not in the live topic index at promote
	 *  time) or whose membership write threw. */
	skipped: string[];
}

/**
 * CAI-294: apply a staged doc's proposed topic memberships after its promote
 * succeeded. Every slug is REVALIDATED here (`isValidSlug` + live-index
 * membership) before `addDocToTopic` may turn it into a `_topics/` path: the
 * staged file is tamperable after the MCP validated it, and a topic can be
 * deleted between staging and promote. A failing slug never throws (the doc is
 * already live); it lands in `skipped` for the caller's toast. Injected
 * `addDocToTopic` so this unit-tests without the store.
 */
export async function applyProposedTopics(
	proposedTopics: string[],
	knownSlugs: ReadonlySet<string>,
	addDocToTopic: (slug: string) => Promise<void>,
): Promise<TopicApplyOutcome> {
	const applied: string[] = [];
	const skipped: string[] = [];
	for (const slug of proposedTopics) {
		if (!isValidSlug(slug) || !knownSlugs.has(slug)) {
			skipped.push(slug);
			continue;
		}
		try {
			await addDocToTopic(slug);
			applied.push(slug);
		} catch {
			skipped.push(slug);
		}
	}
	return {applied, skipped};
}

/** The status row `applyProposedStatus` merges into; with `TicketLink` it is the desktop's `PreTicketEntry`. */
export interface ProposedStatusTarget<TTicket = unknown> {
	status: PreTicketStatus | null;
	targetRepo?: string;
	tickets?: TTicket[];
	tags?: string[];
	updatedAt: string;
}

export interface StatusApplyOutcome {
	/** The status that was set on promote, or null if none was applied. */
	applied: PreTicketStatus | null;
	/** True when a clear-status proposal was applied. */
	cleared: boolean;
}

/**
 * CAI-296: apply a staged doc's proposed workflow status after its promote
 * succeeded. Two writers are injected (so this unit-tests without the store):
 * `setStatus(mergedEntry)` and `clearStatus()`.
 *
 * MERGE, don't overwrite (Codex HIGH, and symmetrically for clear: Sonnet):
 * when a promote lands on a doc that already had a status entry with
 * tickets/tags/targetRepo, BOTH the set and the clear path preserve those:
 *   - set   → spread the new status onto the existing entry ({...existing, status}).
 *   - clear → if the entry carries links/tags, set `status: null` (drops the
 *     pill, keeps the entry) via `setStatus`; only when there is nothing else to
 *     keep does it call the raw `clearStatus`, which REMOVES the whole entry.
 * A minimal {status, updatedAt}, or a blind clearStatus, would wipe the links.
 * For a brand-new doc `existing` is null and the set entry is minimal / clear is
 * a plain removal.
 *
 * The status is REVALIDATED against the enum here (the staged file is tamperable
 * after the MCP validated it). status+clear together is impossible (the MCP
 * rejects it), but if both somehow appear, clear wins and is reported. Never
 * throws: a failed write leaves the doc live (updateStatus self-logs durable
 * failures), so the outcome is best-effort/optimistic.
 */
export async function applyProposedStatus<TTicket>(
	entry: InboxEntry,
	existing: ProposedStatusTarget<TTicket> | null,
	nowIso: string,
	setStatus: (mergedEntry: ProposedStatusTarget<TTicket>) => Promise<void>,
	clearStatus: () => Promise<void>,
): Promise<StatusApplyOutcome> {
	// The whole write is wrapped so the "never throws" contract holds even if an
	// injected writer throws (Devin): the doc is ALREADY live at this point, so a
	// failed status write must not surface as a "Promote failed" toast nor skip
	// the caller's refresh. Today the store writers swallow their own SQLite
	// errors, but this makes the guarantee independent of that. On a throw we
	// report nothing applied: don't claim a change we couldn't persist.
	try {
		if (entry.clearProposedStatus) {
			// Preserve links/tags on clear: null the status but keep the entry when
			// it holds anything else; only fully remove a status-only entry.
			const hasTickets = (existing?.tickets?.length ?? 0) > 0;
			const hasTags = (existing?.tags?.length ?? 0) > 0;
			const hasOtherData = hasTickets || hasTags || Boolean(existing?.targetRepo);
			if (existing && hasOtherData) {
				await setStatus({...existing, status: null, updatedAt: nowIso});
			} else {
				await clearStatus();
			}
			return {applied: null, cleared: true};
		}
		if (entry.proposedStatus && isPreTicketStatus(entry.proposedStatus)) {
			const merged: ProposedStatusTarget<TTicket> = {...(existing ?? {}), status: entry.proposedStatus, updatedAt: nowIso};
			await setStatus(merged);
			return {applied: entry.proposedStatus, cleared: false};
		}
	} catch {
		/* best-effort: the doc is already live; the store writers self-log. */
	}
	return {applied: null, cleared: false};
}
