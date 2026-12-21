/*
 * @cairn/mcp: relative-path sanitization for READS (PURE, no IO).
 *
 * The read counterpart to sanitize.ts. It is deliberately more permissive than
 * the write sanitizer in two ways and stricter in one:
 *   - permissive: reads target EXISTING files, so mixed-case filenames are
 *     allowed (the write rule forces kebab on creation; we must still be able to
 *     read a doc that predates or sidesteps that rule), and `_topics/` is a
 *     legitimate read target (topic manifests are real corpus for the graph).
 *   - strict: `_inbox/` is REFUSED. Quarantined agent writes are untrusted until
 *     a human promotes them out, so the read surface must never serve them
 *     (mirrors the index's `_inbox` SKIP_DIR; design §5/§8.2 #1).
 *
 * As with the write side this is the pure first gate; read.ts adds the IO-time
 * realpath/lstat containment that catches a TOCTOU symlink swap.
 */
import {detectDocSuffix} from "@cairn/core";
import {ReadError} from "./errors.ts";
import {isKnowledgePath, KNOWLEDGE_PATH_REFUSAL} from "./inbox/knowledge-path.ts";

export const corpusDocumentKind: (relativePath: string) => string = detectDocSuffix;

/** Directory segment: leading `_` allowed (`_global`, `_topics`); leading dot
 *  rejected (dotdirs are not part of the corpus). Case-insensitive: reads
 *  don't enforce the kebab-on-create rule. */
const DIR_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** Filename: any case, ending in `.md`. No leading dot, no spaces/exotic. */
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/i;
const HTML_FILENAME_RE = /^[a-z0-9][a-z0-9._-]*\.html$/u;
const HTML_DIRECTORY_RE = /^[a-z0-9_][a-z0-9._-]*$/u;
const HTML_RESERVED_DIRECTORIES = new Set(["_inbox", "_topics", "node_modules"]);
const MARKDOWN_PROJECT_DIRECTORIES = new Set(["handoffs", "postmortems", "runbooks", "logbooks", "reports", "transcripts", "live"]);

export function isHtmlPath(path: string): boolean {
	return path.endsWith(".html");
}

export function isCorpusHtmlPath(path: string): boolean {
	const segments = path.split("/");
	const directories = segments.slice(0, -1);
	if (directories[0] === "_global" && MARKDOWN_PROJECT_DIRECTORIES.has(directories[3])) return false;
	return path.length <= 4096 && HTML_FILENAME_RE.test(segments.at(-1) ?? "") && directories.every((dir) =>
		HTML_DIRECTORY_RE.test(dir) && !dir.endsWith(".") && !HTML_RESERVED_DIRECTORIES.has(dir));
}

/**
 * Validate + normalize a caller-supplied AIDB-relative read path. Returns the
 * clean POSIX relative path. Throws `ReadError` on any violation. No IO.
 */
export function sanitizeReadPath(input: string, allowHtml = false): string {
	if (typeof input !== "string" || input.length === 0) {
		throw new ReadError("INVALID_PATH", "path is empty");
	}
	if (input.includes("\0")) {
		throw new ReadError("INVALID_PATH", "path contains a null byte");
	}
	// Reject percent-encoding rather than decode: decoding re-opens `..`/`/`
	// smuggling past the segment checks below.
	if (/%[0-9a-fA-F]{2}/.test(input)) {
		throw new ReadError("INVALID_PATH", "path contains percent-encoding");
	}
	if (input.includes("\\")) {
		throw new ReadError("INVALID_PATH", "path contains a backslash separator");
	}
	if (input.startsWith("/")) {
		throw new ReadError("INVALID_PATH", "path must be relative, not absolute");
	}
	// Strip a leading `./`, then NFC-normalize so visually-identical Unicode
	// sequences can't fork past the segment regexes.
	const cleaned = input.replace(/^\.\/+/, "").normalize("NFC");
	if (isKnowledgePath(cleaned)) throw new ReadError("IS_KNOWLEDGE", KNOWLEDGE_PATH_REFUSAL);
	const segments = cleaned.split("/");
	for (const seg of segments) {
		if (seg === "" || seg === "." || seg === "..") {
			throw new ReadError("INVALID_PATH", `illegal path segment: "${seg}"`);
		}
	}
	if (segments[0] === "_inbox") {
		throw new ReadError("IS_INBOX", "_inbox/ is the untrusted staging quarantine and is never served");
	}

	const filename = segments[segments.length - 1];
	const dirs = segments.slice(0, -1);
	if (allowHtml && filename.toLowerCase().endsWith(".html")) {
		if (!isCorpusHtmlPath(cleaned)) throw new ReadError("INVALID_PATH", "Use a lowercase HTML path outside reserved folders");
		return cleaned;
	}
	for (const dir of dirs) {
		if (!DIR_SEGMENT_RE.test(dir)) {
			throw new ReadError("INVALID_PATH", `illegal directory segment: "${dir}"`);
		}
	}
	if (!FILENAME_RE.test(filename)) {
		throw new ReadError("INVALID_PATH", `only .md files may be read: "${filename}"`);
	}

	return segments.join("/");
}
