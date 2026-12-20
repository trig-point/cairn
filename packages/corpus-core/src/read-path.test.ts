import {describe, expect, it} from "vitest";
import {ReadError} from "./errors.ts";
import {sanitizeReadPath} from "./read-path.ts";

function code(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		return e instanceof ReadError ? e.code : "OTHER";
	}
	return undefined;
}

describe("sanitizeReadPath", () => {
	it("accepts a normal AIDB-relative .md path", () => {
		expect(sanitizeReadPath("_global/personal/cairn/2026-05-23-foo-notes.md")).toBe(
			"_global/personal/cairn/2026-05-23-foo-notes.md",
		);
	});

	it("allows mixed-case filenames (reads existing files, not creating)", () => {
		expect(sanitizeReadPath("_global/Foo/Bar-Notes.MD")).toBe("_global/Foo/Bar-Notes.MD");
	});

	it("allows reading _topics/ manifests", () => {
		expect(sanitizeReadPath("_topics/billing-regroup.md")).toBe("_topics/billing-regroup.md");
	});

	it("strips a leading ./", () => {
		expect(sanitizeReadPath("./_global/x.md")).toBe("_global/x.md");
	});

	it("REFUSES the _inbox/ quarantine", () => {
		expect(code(() => sanitizeReadPath("_inbox/_global/x.md"))).toBe("IS_INBOX");
	});

	it("rejects traversal, absolute, null, percent, backslash", () => {
		expect(code(() => sanitizeReadPath("../escape.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeReadPath("/etc/passwd.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeReadPath("a\0b.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeReadPath("a%2e%2e/x.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeReadPath("a\\b.md"))).toBe("INVALID_PATH");
	});

	it("rejects non-.md and empty/dot segments", () => {
		expect(code(() => sanitizeReadPath("_global/x.txt"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeReadPath("_global//x.md"))).toBe("INVALID_PATH");
		expect(code(() => sanitizeReadPath(""))).toBe("INVALID_PATH");
	});

	it("rejects a dotdir segment", () => {
		expect(code(() => sanitizeReadPath(".git/config.md"))).toBe("INVALID_PATH");
	});

	it("reserves project reports folders for Markdown", () => {
		const prefix = "_global/personal/cairn/reports";
		expect(code(() => sanitizeReadPath(`${prefix}/fleet-rollout.html`, true))).toBe("INVALID_PATH");
		expect(sanitizeReadPath(`${prefix}/2026-05-23-fleet-rollout-report.md`, true))
			.toBe(`${prefix}/2026-05-23-fleet-rollout-report.md`);
	});
});
