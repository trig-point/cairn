/*
 * CAI-278: the protocol three live-document writers use to take turns.
 *
 * `create_handoff` (Node, in the MCP server), `promoteInboxEntry` and the tag branch of
 * `applyLabelSuggestion` (both in the desktop webview, writing through the Rust host) each read a live
 * document, decide something from what they read, and then write it back. None of them has a
 * conditional-overwrite primitive, so two of them can both pass whatever check they have and the
 * second write silently erases the first, with no error on either side.
 *
 * WHAT THE EXCLUSION IS: a single SQLite database's write lock, taken by `BEGIN IMMEDIATE` and held on
 * one connection for the whole critical section. That lock is per DATABASE, so this first
 * implementation serializes every participating writer against every other one, globally. It is not
 * per-document concurrency. The resource identity below is recorded for diagnosis and for a later
 * per-resource refinement; it is not the key the exclusion is taken on today.
 *
 * WHAT IT DOES NOT COVER: the desktop's `_topics/` manifest writers, `writeAuditMarkdown` and
 * `appendJournalEntry` all still perform an unguarded read-modify-write of a live file. The topic
 * branch of `applyLabelSuggestion` and the desktop promotion's proposed-topic step reach the first of
 * those in the same user gesture as a section this lock does cover. The plane's promotion
 * (`promoteInbox` in corpus-core's inbox-publisher) takes this lock around each manifest it changes.
 *
 * Ownership never expires and is never stolen on a timer. A holder keeps it until it releases or its
 * process dies, at which point the operating system closes the connection and SQLite drops the lock.
 * That is what makes process-death recovery correct without a lease.
 */

/** Under `$HOME`. Deliberately not the research evidence store: a mandatory lock inside that store
 *  would make every ordinary promotion depend on it existing, being writable and matching schema,
 *  which is the opposite of the absent-store and waivable-unreadable-store behaviour CAI-1576 ships. */
export const CORPUS_WRITE_LOCK_RELATIVE_PATH = ".local/state/cairn/corpus-write-lock.db";

/** Test seam. An override that cannot be opened is a refusal, never a fall back to the default. */
export const CORPUS_WRITE_LOCK_DB_ENV = "CAIRN_CORPUS_WRITE_LOCK_DB";

/** How long a competitor waits for the write lock before refusing. Bounds contention: the wait is
 *  finite and the refusal is explicit, so nothing proceeds unlocked and nothing hangs. */
export const CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS = 5_000;

/** One row, holding whatever the current owner last declared. It records who and what for diagnosis;
 *  it is not consulted to decide whether the lock is free, because `BEGIN IMMEDIATE` decides that. */
export const CORPUS_WRITE_LOCK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS corpus_write_lock (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  resource TEXT NOT NULL,
  holder TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL
);
`.trim();

export type CorpusWriteLockFailureCode =
	/** Another writer held the lock for the whole bounded wait. The caller did not write. */
	| "BUSY"
	/** The coordinator itself could not be reached: no database, unwritable, wrong schema, no host. */
	| "UNAVAILABLE"
	/** The resource identity was not a canonical root-relative path. */
	| "INVALID_RESOURCE"
	/** The destination is outside what the host may write, or it resolves out of the corpus. */
	| "FORBIDDEN"
	/** The destination could not be read or written. Never returned for a destination that is absent. */
	| "IO";

/**
 * A refusal to serialize. Callers must let this propagate: proceeding after one is an unguarded write,
 * which is the defect this module exists to prevent.
 */
export class CorpusWriteLockError extends Error {
	readonly code: CorpusWriteLockFailureCode;
	readonly resource: string | null;

	constructor(code: CorpusWriteLockFailureCode, message: string, resource: string | null = null) {
		super(message);
		this.name = "CorpusWriteLockError";
		this.code = code;
		this.resource = resource;
	}
}

/** Ownership of the corpus write lock. Exactly one of `release` or `abandon` must be called. */
export interface CorpusWriteLockHandle {
	readonly resource: string;
	/** Release the lock after the section succeeded. */
	release(): Promise<void>;
	/** Release the lock after the section threw. Never throws, so it cannot mask the original error. */
	abandon(): Promise<void>;
}

export interface CorpusWriteLock {
	/**
	 * Take ownership, or throw `CorpusWriteLockError`. Acquire before the first live read that decides
	 * a write, not before the write itself: the read is where the lost update starts.
	 */
	acquire(resource: string): Promise<CorpusWriteLockHandle>;
}

const RESOURCE_SEGMENT_LIMIT = 4096;

/**
 * Normalize a root-relative AIDB path into the identity recorded with the lock. Rejects anything that
 * could name the same file two ways, or name a file outside the corpus at all.
 */
export function canonicalCorpusResource(rootRelativePath: string): string {
	if (typeof rootRelativePath !== "string" || rootRelativePath.trim() === "") {
		throw new CorpusWriteLockError("INVALID_RESOURCE", "corpus resource is empty");
	}
	const rootRelativePathBytes = new TextEncoder().encode(rootRelativePath).length;
	if (rootRelativePathBytes > RESOURCE_SEGMENT_LIMIT) {
		throw new CorpusWriteLockError("INVALID_RESOURCE", "corpus resource is implausibly long", rootRelativePath);
	}
	const withForwardSlashes = rootRelativePath.replace(/\\/g, "/");
	if (withForwardSlashes.startsWith("/")) {
		throw new CorpusWriteLockError(
			"INVALID_RESOURCE",
			`corpus resource must be root-relative, got the absolute path "${rootRelativePath}"`,
			rootRelativePath,
		);
	}
	const segments: string[] = [];
	for (const segment of withForwardSlashes.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			throw new CorpusWriteLockError(
				"INVALID_RESOURCE",
				`corpus resource "${rootRelativePath}" walks above the corpus root`,
				rootRelativePath,
			);
		}
		segments.push(segment);
	}
	if (segments.length === 0) {
		throw new CorpusWriteLockError("INVALID_RESOURCE", `corpus resource "${rootRelativePath}" names no file`, rootRelativePath);
	}
	return segments.join("/");
}

/**
 * Run `section` while holding the lock, releasing it either way. Callers use this rather than pairing
 * acquire and release themselves, so a section cannot return or throw without giving the lock back.
 *
 * `reportReleaseFailure` runs when the section SUCCEEDED but handing the lock back did not. It has no
 * default: the caller has to choose a channel, because neither obvious shortcut is acceptable.
 * Rethrowing would report a write that already landed as a failure, and for a promotion the retry then
 * refuses as stale, leaving the user with a promoted document and a staged copy that can no longer be
 * promoted. Swallowing it would hide a lock that may still be held.
 */
export async function withCorpusWriteLock<TSectionResult>(
	lock: CorpusWriteLock,
	rootRelativeResource: string,
	section: () => Promise<TSectionResult>,
	reportReleaseFailure: (error: unknown, resource: string) => void,
): Promise<TSectionResult> {
	const resource = canonicalCorpusResource(rootRelativeResource);
	const handle = await lock.acquire(resource);
	let succeeded = false;
	try {
		const value = await section();
		succeeded = true;
		return value;
	} finally {
		if (succeeded) {
			try {
				await handle.release();
			} catch (error) {
				// A reporter that throws would replace the section's completed value with its own error
				// from inside this `finally`, turning a landed write into a failure the caller never made.
				// Requiring a reporter is not the same as the user seeing the outcome, so the channel it
				// writes to still has to reach one.
				try {
					reportReleaseFailure(error, resource);
				} catch {
					/* the release failure is already lost; losing the section's value too is worse */
				}
			}
		} else {
			await handle.abandon();
		}
	}
}

export async function corpusContentSha256(content: string): Promise<string> {
	const bytes = new TextEncoder().encode(content);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export type CorpusReplaceStatus =
	/** The expected hash matched under ownership, and the destination now holds the new content. */
	| "replaced"
	/** The destination no longer matched the expected hash. Nothing was written. */
	| "stale";

export interface CorpusReplaceOutcome {
	readonly status: CorpusReplaceStatus;
	readonly resource: string;
	/** Whether handing the coordinator back failed. Never a reason to treat a `replaced` as a refusal. */
	readonly releaseFailed: boolean;
	readonly releaseError: string | null;
}

/**
 * A checked overwrite of one live document, serialized against the other participating writers.
 *
 * The implementation takes the coordinator, re-reads the destination, compares `expectedSha256`, and
 * writes `nextContent` only on a match. It is NOT an atomic compare-and-swap: an external editor holds
 * no coordinator, so it can still change the file between the comparison and the write.
 */
export interface CorpusDocumentReplacer {
	replace(
		root: string,
		rootRelativePath: string,
		expectedSha256: string,
		nextContent: string,
	): Promise<CorpusReplaceOutcome>;
}
