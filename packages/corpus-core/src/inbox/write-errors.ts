export type WriteErrorCode =
	| "INVALID_PATH" // absolute, escaping, null byte, bad segment, not .md
	| "INVALID_FILENAME" // basename fails the kebab/charset rule
	| "INVALID_FRONTMATTER" // missing/!untrusted source/trust provenance
	| "CONVENTION_VIOLATION" // recognized doc kind, but breaks its convention rules
	| "CONTENT_TOO_LARGE" // exceeds MAX_CONTENT_BYTES
	| "SECRET_DETECTED" // token-like content, no allow_secrets override
	| "ALREADY_EXISTS" // create-only: target present
	| "STAGED_DOC_CONFLICT"
	| "LIVE_DOC_CONFLICT" // a direct update's base is not the live text
	| "EXPECTED_HASH_REQUIRED" // a direct replace named no base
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
	| "HOST_STOPPED" // the host record or a fault says this machine is not the host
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
	HOST_STOPPED: "this machine is not the host",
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
