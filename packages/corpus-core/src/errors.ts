/*
 * @cairn/mcp: typed write failures. Every rejection the `aidb_write` tool can
 * produce carries a stable `code` so the caller (desktop Claude) can branch on
 * the reason: notably `SECRET_DETECTED`, which is recoverable via the
 * `allow_secrets` override.
 */

import nodePath from "node:path";

import {NO_CORPUS_CONFIGURED_MESSAGE} from "@cairn/contract";
import {redactSecrets} from "./redact.ts";

export {CorpusWriteRefusedError, WriteError, type CorpusWriteRefusalCode, type WriteErrorCode} from "./inbox/write-errors.ts";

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

export const SHOWN_REASON_LIMIT = 200;
const HOST_PATH_START = /[A-Za-z]:[\\/]|\\\\|(?<![\w./])\/(?=[^\s/])/u;

/** A failure reason as an agent or the page may see it. The caller logs the full text. */
export function shownReason(reason: string): string {
	// A parser error can quote the file it was reading.
	if (/\bJSON\b/u.test(reason)) return "The file is not valid JSON";
	const line = reason.replace(/\s+/gu, " ").trim();
	// Everything from the first path goes: a name with spaces in it can outlast a narrower cut.
	const start = line.search(HOST_PATH_START);
	const cut = start < 0 ? line : `${line.slice(0, start).trimEnd()} [path redacted]`;
	const safe = redactSecrets(sanitizeFilesystemRefusalMessage(cut)).text.slice(0, SHOWN_REASON_LIMIT);
	return safe === "" ? "No reason was given" : safe;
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
