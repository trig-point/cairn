/*
 * @cairn/mcp: relative-path sanitization (PURE, no IO).
 *
 * Codex CRITICAL (C27 design §8.1): path handling must defend against `..`
 * escapes, absolute paths, null bytes, mixed separators, percent-encoding, and
 * empty/dot segments BEFORE any filesystem call. This module is the pure first
 * gate; `write.ts` adds the IO-time defenses (realpath/lstat/O_EXCL) that catch
 * TOCTOU symlink swaps a pure check structurally cannot.
 *
 * Input contract: callers pass the path the doc will eventually occupy in the
 * live tree (e.g. `_global/personal/aidb-hub-tauri/2026-05-23-foo-notes.md`).
 * The `_inbox/` prefix is added by `write.ts`, never by the caller: passing a
 * leading `_inbox/` is rejected to keep the mirror invariant unambiguous.
 */
import {WriteError} from "./errors.ts";
import {isKnowledgePath, KNOWLEDGE_PATH_REFUSAL} from "./inbox/knowledge-path.ts";

/** Hard cap on the staged document body (frontmatter + content). 256 KiB is
 *  far past any hand-written AIDB doc; a larger payload is a red flag, not a
 *  legitimate note. */
export const MAX_CONTENT_BYTES = 256 * 1024;

/** A single path segment: lowercase kebab, digits, dot, underscore. Leading
 *  underscore is allowed for the structural dirs (`_global`, `_topics`-style),
 *  but a leading dot (dotfile/dotdir) is not. */
const SEGMENT_RE = /^[a-z0-9_][a-z0-9._-]*$/;

/** The final segment (filename) must be `.md` and otherwise kebab/charset-clean.
 *  No uppercase (AIDB naming rule), no spaces, no exotic Unicode. */
const FILENAME_RE = /^[a-z0-9][a-z0-9._-]*\.md$/;

/**
 * Validate + normalize a caller-supplied relative path. Returns the clean
 * POSIX relative path (no `_inbox/` prefix). Throws `WriteError` on any
 * violation. Does NOT touch the filesystem.
 */
export function sanitizeRelativePath(input: string): string {
	if (typeof input !== "string" || input.length === 0) {
		throw new WriteError("INVALID_PATH", "path is empty");
	}
	if (input.includes("\0")) {
		throw new WriteError("INVALID_PATH", "path contains a null byte");
	}
	// Percent-encoding is a normalization-bypass vector: reject rather than
	// decode (decoding re-opens `..`/`/` smuggling).
	if (/%[0-9a-fA-F]{2}/.test(input)) {
		throw new WriteError("INVALID_PATH", "path contains percent-encoding");
	}
	if (input.includes("\\")) {
		throw new WriteError("INVALID_PATH", "path contains a backslash separator");
	}
	if (input.startsWith("/")) {
		throw new WriteError("INVALID_PATH", "path must be relative, not absolute");
	}
	if (isKnowledgePath(input)) throw new WriteError("INVALID_PATH", KNOWLEDGE_PATH_REFUSAL);
	// Unicode NFC so visually-identical sequences can't fork past the segment RE.
	const segments = input.normalize("NFC").split("/");
	for (const seg of segments) {
		if (seg === "" || seg === "." || seg === "..") {
			throw new WriteError("INVALID_PATH", `illegal path segment: "${seg}"`);
		}
	}
	if (segments[0] === "_inbox") {
		throw new WriteError(
			"INVALID_PATH",
			"do not include the _inbox/ prefix: pass the eventual live-tree path",
		);
	}
	// Topic files are owned by the dedicated topic-writer, never the generic
	// create path (C27 design §8.2 #6).
	if (segments[0] === "_topics") {
		throw new WriteError(
			"INVALID_PATH",
			"_topics/ is written via the dedicated topic-writer, not aidb_write",
		);
	}

	const filename = segments[segments.length - 1];
	const dirs = segments.slice(0, -1);
	for (const dir of dirs) {
		if (!SEGMENT_RE.test(dir)) {
			throw new WriteError("INVALID_PATH", `illegal directory segment: "${dir}"`);
		}
	}
	if (!filename.toLowerCase().endsWith(".md")) {
		throw new WriteError("INVALID_PATH", "only .md files may be written");
	}
	if (!FILENAME_RE.test(filename)) {
		throw new WriteError(
			"INVALID_FILENAME",
			`filename must be lowercase kebab-case ending in .md: "${filename}"`,
		);
	}

	return segments.join("/");
}
