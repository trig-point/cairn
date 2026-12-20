import {describe, expect, it} from "vitest";
import {WriteError} from "./errors.ts";
import {sanitizeRelativePath} from "./sanitize.ts";

function code(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		return e instanceof WriteError ? e.code : "OTHER";
	}
	return undefined;
}

describe("sanitizeRelativePath", () => {
	it("accepts a clean live-tree relative path", () => {
		const rel = "_global/personal/aidb-hub-tauri/2026-05-23-foo-notes.md";
		expect(sanitizeRelativePath(rel)).toBe(rel);
	});

	it("accepts a bare filename at the root", () => {
		expect(sanitizeRelativePath("scratch-notes.md")).toBe("scratch-notes.md");
	});

	it("rejects absolute paths", () => {
		expect(code(() => sanitizeRelativePath("/etc/passwd.md"))).toBe("INVALID_PATH");
	});

	it("rejects parent-dir escapes", () => {
		expect(code(() => sanitizeRelativePath("../../../etc/foo.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeRelativePath("_global/../../foo.md"))).toBe("INVALID_PATH");
	});

	it("rejects null bytes", () => {
		expect(code(() => sanitizeRelativePath("foo\0.md"))).toBe("INVALID_PATH");
	});

	it("rejects percent-encoding (normalization bypass)", () => {
		expect(code(() => sanitizeRelativePath("foo%2e%2e/bar.md"))).toBe("INVALID_PATH");
	});

	it("rejects backslash separators", () => {
		expect(code(() => sanitizeRelativePath("foo\\bar.md"))).toBe("INVALID_PATH");
	});

	it("rejects empty / dot segments", () => {
		expect(code(() => sanitizeRelativePath("foo//bar.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeRelativePath("./foo.md"))).toBe("INVALID_PATH");
	});

	it("rejects a caller-supplied _inbox/ prefix", () => {
		expect(code(() => sanitizeRelativePath("_inbox/foo.md"))).toBe("INVALID_PATH");
	});

	it("rejects writes into _topics/ (topic-writer owns those)", () => {
		expect(code(() => sanitizeRelativePath("_topics/billing-sync.md"))).toBe("INVALID_PATH");
	});

	it("rejects non-.md files", () => {
		expect(code(() => sanitizeRelativePath("_global/foo.txt"))).toBe("INVALID_PATH");
	});

	it("rejects uppercase / spaced filenames (kebab rule)", () => {
		expect(code(() => sanitizeRelativePath("_global/Foo.md"))).toBe("INVALID_FILENAME");
		expect(code(() => sanitizeRelativePath("_global/foo bar.md"))).toBe("INVALID_FILENAME");
	});

	it("rejects a dotfile filename", () => {
		expect(code(() => sanitizeRelativePath("_global/.hidden.md"))).toBe("INVALID_FILENAME");
	});

	it("rejects empty input", () => {
		expect(code(() => sanitizeRelativePath(""))).toBe("INVALID_PATH");
	});
});
