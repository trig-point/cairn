/*
 * @cairn/mcp: typed write failures. Every rejection the `aidb_write` tool can
 * produce carries a stable `code` so the caller (desktop Claude) can branch on
 * the reason: notably `SECRET_DETECTED`, which is recoverable via the
 * `allow_secrets` override.
 */

import nodePath from "node:path";

import {NO_CORPUS_CONFIGURED_MESSAGE} from "@cairn/contract";

type PathModule = Pick<typeof nodePath, "relative" | "sep">;

const QUOTED_ABSOLUTE_PATH_IN_MESSAGE = /(^|[\s([{=,;]|:(?!\/\/))(["'`])((?:[A-Za-z]:[\\/]|\\\\|\/)[^\r\n]*?)\2/gu;
const ABSOLUTE_PATH_IN_MESSAGE = /(?:^|[\s("'`[{=,;]|:(?!\/\/))((?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"'`<>|]*(?:[ \t]+(?=[^\s"'`<>|]*[\\/])[^\s"'`<>|]*)*)/gu;
const RAW_DIAGNOSTIC =
	/\b(?:E(?!RROR\b|2E\b)[A-Z0-9]{2,}:|(?:lstat|open|write|read|mkdir|rename|realpath|readdir|stat|unlink|scandir|link|sync) failed:|SyntaxError:|invalid key:)/u;

function redactAbsolutePaths(message: string): string {
	const quotedPathsRedacted = message.replace(
		QUOTED_ABSOLUTE_PATH_IN_MESSAGE,
		(matched, prefix: string, quote: string, candidate: string) => {
			if (!nodePath.posix.isAbsolute(candidate) && !nodePath.win32.isAbsolute(candidate)) return matched;
			return `${prefix}${quote}[path redacted]${quote}`;
		},
	);
	return quotedPathsRedacted.replace(ABSOLUTE_PATH_IN_MESSAGE, (matched, candidate: string) => {
		if (candidate === "/" && !/["'`]/u.test(matched.slice(0, -candidate.length))) return matched;
		if (!nodePath.posix.isAbsolute(candidate) && !nodePath.win32.isAbsolute(candidate)) return matched;
		return `${matched.slice(0, -candidate.length)}[path redacted]`;
	});
}

export function sanitizeFilesystemRefusalMessage(message: string): string {
	// Preserve the fixed reconnect action when formatting a refusal.
	if (message === "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup.") return message;
	const rawDiagnostic = RAW_DIAGNOSTIC.exec(message);
	if (rawDiagnostic === null) return redactAbsolutePaths(message);
	const safePrefix = redactAbsolutePaths(message.slice(0, rawDiagnostic.index).replace(/[\s:]+$/u, ""));
	return safePrefix.length === 0 ? "Filesystem operation failed." : `${safePrefix}: filesystem details redacted.`;
}

export function sanitizeFilesystemRefusalValue(value: unknown): unknown {
	if (typeof value === "string") return sanitizeFilesystemRefusalMessage(value);
	if (Array.isArray(value)) return value.map((item) => sanitizeFilesystemRefusalValue(item));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([fieldName, fieldValue]) => [fieldName, sanitizeFilesystemRefusalValue(fieldValue)]),
	);
}

export function formatCorpusRefusal(code: string, message: string): string {
	return `[${code}] ${sanitizeFilesystemRefusalMessage(message)}`;
}

export function formatWriteRefusal(code: string, message: string): string {
	return formatCorpusRefusal(code, message);
}

interface CorpusCoverageFailureLike {
	path: string;
	operation: string;
	reason: string;
}

export function formatCorpusCoverageFailures(
	failures: readonly CorpusCoverageFailureLike[],
	root: string,
	pathModule: PathModule = nodePath,
): string {
	return failures
		.map((failure) => {
			const relativePath = pathModule.relative(root, failure.path).split(pathModule.sep).join("/");
			const displayPath = relativePath.length > 0 ? relativePath : ".";
			const sanitizedReason = sanitizeFilesystemRefusalMessage(failure.reason.split(root).join("<corpus>"));
			return `[UNAVAILABLE ${failure.operation}] ${displayPath}: ${sanitizedReason}`;
		})
		.join("\n");
}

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
 * Read-side failures (C27.2). Distinct from WriteError: the read tools never
 * create files, so they carry their own closed set of reasons. `IS_INBOX` is
 * the load-bearing one: quarantined writes are NEVER served, so a request that
 * resolves into `_inbox/` is refused, not silently read.
 */
export type ReadErrorCode =
	| "INVALID_PATH" // absolute, escaping, null byte, bad segment, not .md
	| "IS_INBOX" // resolves into _inbox/: untrusted quarantine, never served
	| "IS_KNOWLEDGE"
	| "INVALID_HTML"
	| "HTML_TOO_LARGE"
	| "SECRET_DETECTED"
	| "NOT_FOUND" // no such doc under the AIDB root
	| "SYMLINK_IN_PATH" // a resolved component is a symlink (escape vector)
	| "ESCAPES_ROOT" // resolved path landed outside the AIDB tree
	| "SCHEMA_MISMATCH" // app DB schema version != the version this build reads
	| "DB_UNAVAILABLE" // SQLite absent / locked / unopenable (best-effort surface)
	| "SNAPSHOT_LEASE_UNAVAILABLE" // an immutable snapshot could not be leased
	| "CORPUS_INCOMPLETE" // a read observed missing or unreadable corpus content
	| "READ_ROOT_REFUSED" // this machine's config selects no corpus it may read
	| "NO_CORPUS" // the config loads and names no corpus: a new install's state, not a fault
	| "IO_ERROR"; // unexpected fs failure

export class ReadError extends Error {
	readonly code: ReadErrorCode;
	constructor(code: ReadErrorCode, message: string) {
		super(message);
		this.name = "ReadError";
		this.code = code;
	}
}

/*
 * CAI-2065. Why the read root refused. The text is fixed per reason and never carries a path, a
 * config value, or an OS error message: the config holds secrets and the reply reaches an agent.
 */
export type CorpusReadRefusalCode =
	| "CONFIG_MISSING" // no Cairn config file on this machine
	| "CONFIG_UNREADABLE" // it cannot be located or read
	| "CONFIG_MALFORMED" // it is empty or not JSON
	| "CONFIG_INVALID" // it fails the config schema
	| "AUTHORING_ROOT_INVALID"; // the canonical machine's authoring tree failed verification

const CORPUS_READ_REFUSAL_REASONS: Readonly<Record<CorpusReadRefusalCode, string>> = {
	CONFIG_MISSING: "this machine has no Cairn config file, so it has no corpus to read",
	CONFIG_UNREADABLE: "this machine's Cairn config file cannot be located or read",
	CONFIG_MALFORMED: "this machine's Cairn config file is empty or not valid JSON",
	CONFIG_INVALID: "this machine's Cairn config file fails validation",
	AUTHORING_ROOT_INVALID:
		"this machine is the canonical corpus node, but its authoring tree is missing, is not a directory, or sits inside paths.corpusRoot",
};

export class CorpusReadRefusedError extends ReadError {
	readonly reason: CorpusReadRefusalCode;
	/** `keyPaths` are config key paths (never values), named only for CONFIG_INVALID. */
	constructor(reason: CorpusReadRefusalCode, keyPaths: readonly string[] = []) {
		const keys = keyPaths.length === 0 ? "" : ` (keys: ${keyPaths.join(", ")})`;
		super("READ_ROOT_REFUSED", `read refused, ${reason}: ${CORPUS_READ_REFUSAL_REASONS[reason]}${keys}.`);
		this.name = "CorpusReadRefusedError";
		this.reason = reason;
	}
}

/**
 * CAI-2060. A config that loads but names no corpus.canonicalNodeId has no corpus configured. It is
 * its own code rather than a READ_ROOT_REFUSED reason, so it never reads as a broken config.
 */
export class NoCorpusConfiguredError extends ReadError {
	constructor(message: string = NO_CORPUS_CONFIGURED_MESSAGE) {
		super("NO_CORPUS", message);
		this.name = "NoCorpusConfiguredError";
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
